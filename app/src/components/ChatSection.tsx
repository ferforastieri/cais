import { Ionicons } from '@expo/vector-icons'
import { Image } from 'expo-image'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type TextInputKeyPressEvent,
} from 'react-native'
import {
  createChatSession,
  deleteChatSession,
  getAgentAuth,
  getAgentStatus,
  getChatConfig,
  getChatModels,
  getChatSession,
  installAgentHarness,
  replyChatPermission,
  saveChatConfig,
  saveChatModel,
  stopChatTurn,
  streamChat,
  type AgentAuthState,
  type AgentStatus,
  type ChatConfig,
  type ChatMessage,
  type ChatModel,
  type ChatSession,
} from '../api'
import { pickChatImages } from '../chatAttachments'
import { formatBytes } from '../format'
import { useAppTheme } from '../ThemeProvider'
import { radii, spacing, fonts, type AppColors } from '../theme'
import { AgentLoginPanel } from './AgentLoginPanel'
import {
  Card,
  GhostButton,
  IconButton,
  ModalPanel,
  Notice,
  Pill,
  PrimaryButton,
  SectionHeader,
  Spinner,
} from './ui'

const MAX_CHAT_IMAGES = 4
const MAX_CHAT_IMAGE_BYTES = 4 * 1024 * 1024
const MAX_CHAT_ATTACHMENT_BYTES = 12 * 1024 * 1024
const PROVIDER_LABELS: Record<string, string> = {
  opencode: 'OpenCode',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
}

type DraftAttachment = {
  id: string
  name: string
  mime: string
  size: number
  data: string
  previewUri: string
}

type PermissionEvent = {
  request_id: string
  action: string
  resources: unknown
  metadata?: unknown
  source?: unknown
  raw?: unknown
  truncated?: boolean
  truncated_fields?: string[]
}
type ToolEvent = { status: string; tool?: string; input?: unknown; result?: unknown; call_id?: string }
type LiveCard = { kind: 'tool'; value: ToolEvent } | { kind: 'permission'; value: PermissionEvent }

function parseCard(content: string): LiveCard | null {
  try {
    const value = JSON.parse(content) as Record<string, unknown>
    if (value.event === 'permission' && typeof value.request_id === 'string') {
      return {
        kind: 'permission',
        value: {
          request_id: value.request_id,
          action: typeof value.action === 'string' ? value.action : 'ferramenta',
          resources: value.resources,
          metadata: value.metadata,
          source: value.source,
          raw: value.raw,
          truncated: value.truncated === true,
          truncated_fields: Array.isArray(value.truncated_fields)
            ? value.truncated_fields.filter((item): item is string => typeof item === 'string')
            : [],
        },
      }
    }
    if (value.event === 'tool') return { kind: 'tool', value: value as ToolEvent }
  } catch {
    return null
  }
  return null
}

function friendlyChatError(
  raw: unknown,
  fallback = 'Não foi possível concluir agora. Tente novamente em instantes.',
): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return fallback
  const technical =
    /\bHTTP\s*\d{3}\b|https?:\/\/|econn|fetch failed|network request failed|timeout|socket|harness|opencode|payload|stream|sse|sqlite|\b(?:400|401|403|404|408|409|429|500|502|503|504)\b/i
  if (!technical.test(text)) return text
  if (/\b401\b|\b403\b|unauthor|forbidden/i.test(text)) {
    return 'O provedor de IA recusou a autenticação. Confira a chave em Entrar no agente.'
  }
  if (/\b429\b|muitas|rate limit/i.test(text)) {
    return 'Muitas mensagens em pouco tempo. Aguarde um pouco e tente de novo.'
  }
  if (/timeout|tempo esgotado|demorou/i.test(text)) {
    return 'O agente demorou para responder. Tente novamente.'
  }
  return fallback
}

function chatError(error: unknown, fallback: string): string {
  if (error instanceof Error) return friendlyChatError(error.message, fallback)
  return fallback
}

function simpleResourceText(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    const parts = value
      .map(simpleResourceText)
      .filter((item): item is string => Boolean(item))
    return parts.length > 0 ? parts.join(' · ') : null
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    for (const key of ['path', 'file', 'filePath', 'filepath', 'pattern', 'query', 'url', 'name', 'target']) {
      const item = obj[key]
      if (typeof item === 'string' && item.trim()) return item.trim()
    }
    if (typeof obj.command === 'string') return 'no servidor'
  }
  return null
}

function permissionActionLabel(action: string): string {
  const normalized = action.toLowerCase().replace(/[_-]+/g, '')
  const labels: Record<string, string> = {
    bash: 'executar um comando',
    execute: 'executar um comando',
    shell: 'executar um comando',
    edit: 'editar um arquivo',
    write: 'criar ou alterar um arquivo',
    read: 'ler um arquivo',
    glob: 'procurar arquivos',
    grep: 'pesquisar conteúdo',
    list: 'listar arquivos',
    webfetch: 'acessar a internet',
    fetch: 'acessar a internet',
    externaldirectory: 'acessar uma pasta fora do Cais',
    task: 'delegar uma tarefa ao agente',
    todowrite: 'organizar as tarefas',
  }
  return labels[normalized] ?? 'usar uma ferramenta'
}

function toolNameLabel(name: string): string {
  const cleaned = name.trim()
  if (!cleaned) return 'Usando ferramenta'
  const normalized = cleaned.toLowerCase().replace(/[_-]+/g, '')
  const labels: Record<string, string> = {
    bash: 'Executando comando',
    shell: 'Executando comando',
    read: 'Lendo arquivo',
    write: 'Alterando arquivo',
    edit: 'Editando arquivo',
    glob: 'Procurando arquivos',
    grep: 'Pesquisando conteúdo',
    list: 'Listando arquivos',
    webfetch: 'Acessando a internet',
    fetch: 'Acessando a internet',
    task: 'Organizando tarefa',
    todowrite: 'Organizando tarefas',
  }
  if (labels[normalized]) return labels[normalized]!
  if (normalized.startsWith('mcp')) return 'Usando ferramenta do Cais'
  return `Usando ${cleaned}`
}

function toolStatusInfo(status: string): {
  label: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
} {
  const normalized = status.toLowerCase()
  if (['completed', 'success', 'done', 'ok'].includes(normalized)) {
    return { label: 'Concluído', tone: 'success' }
  }
  if (['error', 'failed', 'failure'].includes(normalized)) {
    return { label: 'Não concluído', tone: 'danger' }
  }
  if (['pending', 'queued', 'running', 'in_progress', 'started'].includes(normalized)) {
    return { label: 'Em andamento', tone: 'accent' }
  }
  return { label: 'Ferramenta', tone: 'neutral' }
}

async function readSse(
  response: Response,
  signal: AbortSignal,
  onEvent: (value: Record<string, unknown>) => void,
): Promise<void> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('streaming indisponível')
  const decoder = new TextDecoder()
  let buffer = ''
  while (!signal.aborted) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let boundary = buffer.indexOf('\n\n')
    while (boundary >= 0) {
      const chunk = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data:')) continue
        const raw = line.slice(5).trim()
        if (!raw) continue
        try {
          const event = JSON.parse(raw) as Record<string, unknown>
          onEvent(event)
          if (event.event === 'done' || signal.aborted) {
            await reader.cancel().catch(() => undefined)
            return
          }
        } catch {
          // Evento desconhecido não derruba o stream.
        }
      }
      boundary = buffer.indexOf('\n\n')
    }
  }
}

function findPendingPermission(
  messages: ChatMessage[],
  active: boolean,
  answered: Set<string>,
): { messageId: number; card: PermissionEvent } | null {
  if (!active) return null
  const replied = new Set<string>()
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message) continue
    if (message.role === 'system') {
      try {
        const value = JSON.parse(message.content) as { event?: string; request_id?: string }
        if (value.event === 'permission_reply' && typeof value.request_id === 'string') {
          replied.add(value.request_id)
        }
      } catch {
        // Confirmação antiga sem JSON.
      }
      continue
    }
    if (message.role !== 'permission') continue
    const card = parseCard(message.content)
    if (card?.kind !== 'permission') return null
    if (replied.has(card.value.request_id) || answered.has(card.value.request_id)) continue
    return { messageId: message.id, card: card.value }
  }
  return null
}

export function ChatSection({ root, path }: { root: string; path: string }) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const { width } = useWindowDimensions()
  const narrowComposer = width < 560
  const [config, setConfig] = useState<ChatConfig | null>(null)
  const [session, setSession] = useState<ChatSession | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [streaming, setStreaming] = useState('')
  const [live, setLive] = useState<LiveCard[]>([])
  const [failure, setFailure] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [hasMore, setHasMore] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [answered, setAnswered] = useState<Set<string>>(() => new Set())
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [permissionNote, setPermissionNote] = useState('')
  const [agentChecked, setAgentChecked] = useState(false)
  const [agentReady, setAgentReady] = useState(false)
  const [agentStatus, setAgentStatus] = useState<AgentStatus | null>(null)
  const [agentBusy, setAgentBusy] = useState(false)
  const [agentError, setAgentError] = useState<string | null>(null)
  const [authState, setAuthState] = useState<AgentAuthState | null>(null)
  const [authLoading, setAuthLoading] = useState(false)
  const [loginOpen, setLoginOpen] = useState(false)
  const [loginNotice, setLoginNotice] = useState<string | null>(null)
  const [chatReload, setChatReload] = useState(0)
  const [attachments, setAttachments] = useState<DraftAttachment[]>([])
  const [pickingImages, setPickingImages] = useState(false)
  const [models, setModels] = useState<ChatModel[]>([])
  const [selectedModel, setSelectedModel] = useState<ChatModel | null>(null)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [modelOpen, setModelOpen] = useState(false)
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const sessionRef = useRef<ChatSession | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const scrollRef = useRef<any>(null)

  const loadSession = useCallback(
    async (beforeId?: number) => {
      const payload = await getChatSession(root, path, beforeId)
      if (beforeId) {
        setMessages((previous) => [...payload.messages, ...previous])
      } else {
        setSession(payload.session)
        sessionRef.current = payload.session
        setMessages(payload.messages)
      }
      setHasMore(payload.has_more)
      return payload
    },
    [path, root],
  )

  const refreshAuth = useCallback(async () => {
    setAuthLoading(true)
    try {
      const next = await getAgentAuth()
      setAuthState(next)
      return next
    } catch (error) {
      setAgentError(chatError(error, 'Não foi possível verificar seu login agora.'))
      return null
    } finally {
      setAuthLoading(false)
    }
  }, [])

  const loadModels = useCallback(async () => {
    setModelsLoading(true)
    setModelsError(null)
    try {
      const payload = await getChatModels()
      setModels(payload.models)
      setSelectedModel(payload.selected)
    } catch (error) {
      setModelsError(chatError(error, 'Não foi possível carregar os modelos agora.'))
    } finally {
      setModelsLoading(false)
    }
  }, [])

  const handleAuthenticated = useCallback(async () => {
    const next = await refreshAuth()
    if (next?.authenticated) {
      setLoginNotice('Login concluído. O agente já pode conversar com você.')
      setLoginOpen(false)
      setChatReload((value) => value + 1)
    }
  }, [refreshAuth])

  useEffect(() => {
    let active = true
    setAgentChecked(false)
    setAgentReady(false)
    setAgentStatus(null)
    setAuthState(null)
    setAgentError(null)
    setLoginNotice(null)
    setLoginOpen(false)
    void (async () => {
      try {
        const next = await getAgentStatus()
        if (!active) return
        setAgentStatus(next)
        if (!next.harness_running) return
        if (!next.configured || !next.mcp_configured || !next.mcp_installed) {
          try {
            await installAgentHarness()
            await watchAgentInstall()
          } catch (error) {
            if (active) setAgentError(chatError(error, 'Não foi possível configurar o agente agora.'))
          }
          return
        }
        setAgentReady(true)
        const auth = await refreshAuth()
        if (active && auth?.authenticated) setChatReload((value) => value + 1)
      } catch (error) {
        if (active) setAgentError(chatError(error, 'Não foi possível verificar o agente agora.'))
      } finally {
        if (active) setAgentChecked(true)
      }
    })()
    return () => {
      active = false
    }
  }, [refreshAuth])

  async function watchAgentInstall() {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      const next = await getAgentStatus()
      setAgentStatus(next)
      if (next.phase !== 'working') {
        if (next.phase === 'error') {
          setAgentError('Não foi possível preparar o agente. Tente novamente.')
          return
        }
        if (!next.harness_running) {
          setAgentError('O agente não iniciou depois da preparação. Tente novamente.')
          return
        }
        if (!next.configured) {
          try {
            await saveChatConfig(next.harness_url)
          } catch (error) {
            setAgentError(chatError(error, 'Não foi possível conectar o agente agora.'))
            return
          }
        }
        setAgentReady(true)
        setAgentError(null)
        const auth = await refreshAuth()
        if (auth?.authenticated) setChatReload((value) => value + 1)
        return
      }
    }
    setAgentError('A preparação do agente está demorando mais que o esperado. Tente novamente.')
  }

  async function installAgent() {
    if (agentBusy) return
    setAgentBusy(true)
    setAgentError(null)
    setAgentStatus((current) =>
      current ? { ...current, phase: 'working', operation: 'harness' } : current,
    )
    try {
      await installAgentHarness()
      await watchAgentInstall()
    } catch (error) {
      setAgentError(chatError(error, 'Não foi possível instalar o agente agora.'))
    } finally {
      setAgentBusy(false)
    }
  }

  useEffect(() => {
    if (!agentReady || !authState?.authenticated) return
    let active = true
    setLoading(true)
    setFailure(null)
    Promise.all([getChatConfig(), getChatSession(root, path)])
      .then(([configValue, sessionValue]) => {
        if (!active) return
        setConfig(configValue)
        setSession(sessionValue.session)
        sessionRef.current = sessionValue.session
        setMessages(sessionValue.messages)
        setHasMore(sessionValue.has_more)
        setFailure(null)
      })
      .catch((error) => {
        if (active) setFailure(chatError(error, 'Não foi possível carregar o chat agora.'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
      abortRef.current?.abort()
      if (pollRef.current) clearTimeout(pollRef.current)
    }
  }, [agentReady, authState?.authenticated, chatReload, path, root])

  useEffect(() => {
    if (!agentReady || authState) return
    const timer = setInterval(() => {
      getAgentAuth()
        .then((next) => setAuthState(next))
        .catch(() => undefined)
    }, 5000)
    return () => clearInterval(timer)
  }, [agentReady, authState])

  useEffect(() => {
    if (!agentReady || !authState?.authenticated) return
    void loadModels()
  }, [agentReady, authState?.authenticated, loadModels])

  const agentUnavailable = Boolean(config?.last_error)

  useEffect(() => {
    if (!agentReady || !authState?.authenticated || !agentUnavailable) return
    let active = true
    const timer = setInterval(() => {
      Promise.all([getChatConfig(), getChatSession(root, path)])
        .then(([cfg, sess]) => {
          if (!active) return
          setConfig(cfg)
          if (!cfg.last_error) {
            setFailure(null)
            setSession(sess.session)
            sessionRef.current = sess.session
            setMessages(sess.messages)
            setHasMore(sess.has_more)
          }
        })
        .catch(() => undefined)
    }, 5000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [agentReady, agentUnavailable, authState?.authenticated, path, root])

  const pendingPermission = findPendingPermission(messages, session?.active ?? false, answered)

  async function answerPermission(
    requestId: string,
    reply: 'once' | 'always' | 'reject',
    message?: string,
  ) {
    const current = sessionRef.current
    if (!current) return
    try {
      await replyChatPermission(current.id, requestId, reply, message)
      setAnswered((previous) => new Set(previous).add(requestId))
      setLive((previous) => previous.filter((card) => card.kind !== 'permission' || card.value.request_id !== requestId))
      await loadSession()
      const refreshed = await getChatConfig()
      setConfig(refreshed)
      if (sessionRef.current?.active) {
        const deadline = Date.now() + 30 * 60_000
        let delay = 500
        const tick = async () => {
          pollRef.current = null
          if (sessionRef.current?.id !== current.id || Date.now() > deadline) return
          try {
            const payload = await getChatSession(root, path)
            setSession(payload.session)
            sessionRef.current = payload.session
            setMessages(payload.messages)
            setHasMore(payload.has_more)
            if (!payload.session?.active) {
              setSending(false)
              setStreaming('')
              setLive([])
              const refreshedConfig = await getChatConfig()
              setConfig(refreshedConfig)
              return
            }
          } catch {
            // Próximo tick tenta de novo.
          }
          pollRef.current = setTimeout(() => void tick(), delay)
          delay = Math.min(delay * 2, 5000)
        }
        pollRef.current = setTimeout(() => void tick(), delay)
      } else {
        setSending(false)
        setStreaming('')
        setLive([])
      }
    } catch (error) {
      setFailure(chatError(error, 'Não foi possível responder à permissão agora.'))
    }
  }

  async function pickAttachments() {
    if (pickingImages || sending || session?.active) return
    const remaining = MAX_CHAT_IMAGES - attachments.length
    if (remaining <= 0) {
      setFailure(`Você pode anexar no máximo ${MAX_CHAT_IMAGES} imagens por mensagem.`)
      return
    }
    setPickingImages(true)
    setFailure(null)
    try {
      const picked = await pickChatImages(remaining)
      if (picked.length === 0) return
      if (attachments.length + picked.length > MAX_CHAT_IMAGES) {
        throw new Error(`Você pode anexar no máximo ${MAX_CHAT_IMAGES} imagens por mensagem.`)
      }
      let total = attachments.reduce((sum, item) => sum + item.size, 0)
      const additions: DraftAttachment[] = []
      for (const [index, item] of picked.entries()) {
        const size = item.size || Math.floor((item.data.length * 3) / 4)
        if (size > MAX_CHAT_IMAGE_BYTES) {
          throw new Error(`A imagem ${item.name} passa de 4 MiB.`)
        }
        total += size
        if (total > MAX_CHAT_ATTACHMENT_BYTES) {
          throw new Error('As imagens somam mais de 12 MiB. Escolha arquivos menores.')
        }
        additions.push({
          id: `img-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 6)}`,
          name: item.name,
          mime: item.mime,
          size,
          data: item.data,
          previewUri: item.previewUri,
        })
      }
      setAttachments((previous) => [...previous, ...additions])
    } catch (error) {
      setFailure(
        error instanceof Error && error.message
          ? error.message
          : 'Não foi possível anexar a imagem agora.',
      )
    } finally {
      setPickingImages(false)
    }
  }

  async function chooseModel(model: ChatModel | null) {
    if (savingModel) return
    setSavingModel(model ? `${model.provider_id}:${model.id}` : 'auto')
    setModelsError(null)
    try {
      await saveChatModel(
        model ? { id: model.id, provider_id: model.provider_id } : null,
      )
      setSelectedModel(model)
      setModelOpen(false)
    } catch (error) {
      setModelsError(chatError(error, 'Não foi possível salvar o modelo agora.'))
    } finally {
      setSavingModel(null)
    }
  }

  function handleComposerKeyPress(event: TextInputKeyPressEvent) {
    if (Platform.OS !== 'web') return
    const webEvent = event as unknown as {
      key?: string
      shiftKey?: boolean
      isComposing?: boolean
      preventDefault?: () => void
      nativeEvent?: {
        key?: string
        shiftKey?: boolean
        isComposing?: boolean
        keyCode?: number
      }
    }
    const key = webEvent.nativeEvent?.key ?? webEvent.key
    const shift = webEvent.nativeEvent?.shiftKey ?? webEvent.shiftKey ?? false
    const composing =
      webEvent.nativeEvent?.isComposing === true || webEvent.nativeEvent?.keyCode === 229
    if (key === 'Enter' && !shift) {
      webEvent.preventDefault?.()
      if (!composing) void sendMessage()
    }
  }

  async function sendMessage() {
    const text = input.trim()
    const outgoing = attachments
    if ((!text && outgoing.length === 0) || sending || session?.active) return
    const controller = new AbortController()
    let turnSessionId: string | null = null
    abortRef.current?.abort()
    abortRef.current = controller
    setSending(true)
    setFailure(null)
    setStreaming('')
    setLive([])
    setInput('')
    setAttachments([])
    try {
      let current = sessionRef.current
      if (!current) {
        const created = await createChatSession(root, path)
        current = created.session
        setSession(created.session)
        sessionRef.current = created.session
        setMessages(created.messages)
        setHasMore(created.has_more)
      }
      if (!current) throw new Error('Não foi possível iniciar a conversa agora.')
      turnSessionId = current.id
      setMessages((previous) => [
        ...previous,
        {
          id: -Date.now(),
          session_id: current!.id,
          role: 'user',
          content: text,
          created_at_ms: Date.now(),
          attachments: outgoing.map((item) => ({
            name: item.name,
            mime: item.mime,
            size: item.size,
          })),
        },
      ])
      const response = await streamChat(
        {
          root,
          path,
          text,
          files:
            outgoing.length > 0
              ? outgoing.map((item) => ({
                  name: item.name,
                  mime: item.mime,
                  data: item.data,
                }))
              : undefined,
        },
        controller.signal,
      )
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string }
        if (response.status === 401 || response.status === 403) {
          throw new Error('O provedor de IA recusou a autenticação. Confira a chave em Entrar no agente.')
        }
        if (response.status === 429) {
          throw new Error('Muitas mensagens em pouco tempo. Aguarde um pouco e tente de novo.')
        }
        throw new Error(
          friendlyChatError(payload.error, 'Não foi possível enviar a mensagem agora. Tente novamente.'),
        )
      }
      await readSse(response, controller.signal, (value) => {
        const event = typeof value.event === 'string' ? value.event : ''
        if (event === 'delta' && typeof value.text === 'string') {
          setStreaming((previous) => previous + value.text)
        } else if (event === 'tool') {
          setLive((previous) => [...previous, { kind: 'tool', value: value as ToolEvent }])
        } else if (event === 'permission' && typeof value.request_id === 'string') {
          setLive((previous) => [
            ...previous,
            {
              kind: 'permission',
              value: {
                request_id: String(value.request_id),
                action: typeof value.action === 'string' ? value.action : 'ferramenta',
                resources: value.resources,
                metadata: value.metadata,
                source: value.source,
                raw: value.raw,
                truncated: value.truncated === true,
                truncated_fields: Array.isArray(value.truncated_fields)
                  ? value.truncated_fields.filter((item): item is string => typeof item === 'string')
                  : [],
              },
            },
          ])
        } else if (event === 'error') {
          setFailure(friendlyChatError(value.message, 'Não foi possível concluir a resposta agora.'))
        } else if (event === 'done' && typeof value.error === 'string') {
          setFailure(friendlyChatError(value.error, 'Não foi possível concluir a resposta agora.'))
        }
      })
    } catch (error) {
      if (!controller.signal.aborted) {
        setFailure(chatError(error, 'Não foi possível conversar com o agente agora. Tente novamente.'))
      }
    } finally {
      if (!controller.signal.aborted) {
        setSending(false)
        setStreaming('')
        setLive([])
        try {
          if (!turnSessionId || sessionRef.current?.id === turnSessionId) {
            await loadSession()
            const refreshed = await getChatConfig()
            setConfig(refreshed)
                }
        } catch {
          // O erro principal já está visível.
        }
      }
    }
  }

  async function stopTurn() {
    const current = sessionRef.current
    if (!current) return
    setStopping(true)
    abortRef.current?.abort()
    abortRef.current = null
    try {
      await stopChatTurn(current.id)
      setSending(false)
      setStreaming('')
      setLive([])
      await loadSession()
    } catch (error) {
      setFailure(chatError(error, 'Não foi possível parar a resposta agora.'))
    } finally {
      setStopping(false)
    }
  }

  async function deleteHistory() {
    const current = sessionRef.current
    abortRef.current?.abort()
    abortRef.current = null
    try {
      if (current) await deleteChatSession(current.id)
      setSession(null)
      sessionRef.current = null
      setMessages([])
      setHasMore(false)
      setLive([])
      setStreaming('')
      setFailure(null)
      setAnswered(new Set())
      setConfirmingDelete(false)
    } catch (error) {
      setFailure(chatError(error, 'Não foi possível apagar a conversa agora.'))
    }
  }

  async function loadOlder() {
    const first = messages[0]
    if (!first || loadingOlder) return
    setLoadingOlder(true)
    try {
      await loadSession(first.id)
    } catch (error) {
      setFailure(chatError(error, 'Não foi possível carregar as mensagens anteriores agora.'))
    } finally {
      setLoadingOlder(false)
    }
  }

  const mcpReady = Boolean(agentStatus?.mcp_installed && agentStatus.mcp_configured)
  const modelLabel = selectedModel?.name?.trim() || 'Modelo automático'
  const working = agentBusy || agentStatus?.phase === 'working'
  const installLabel = working
    ? agentStatus?.operation === 'mcp'
      ? 'Configurando acesso…'
      : agentStatus?.harness_installed
        ? 'Iniciando…'
        : 'Instalando…'
    : agentStatus?.harness_installed
      ? 'Iniciar agente'
      : 'Instalar e conectar'

  if (!agentChecked) {
    return (
      <View style={styles.root}>
        <SectionHeader title="Chat" subtitle="Converse com o agente sobre esta pasta" icon="chatbubbles-outline" />
        <Spinner label="Verificando agente…" />
      </View>
    )
  }

  if (!agentReady) {
    return (
      <View style={styles.root}>
        <SectionHeader title="Chat" subtitle="Converse com o agente sobre esta pasta" icon="chatbubbles-outline" />
        <ScrollView contentContainerStyle={styles.setupContent} keyboardShouldPersistTaps="handled">
          <Card style={{ gap: 14 }}>
            <View style={styles.setupHead}>
              <View style={styles.setupIcon}>
                <Ionicons name="terminal-outline" size={20} color={colors.accent} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.cardTitle}>Agente do Cais</Text>
                <Text style={styles.muted}>
                  O Cais prepara o agente no servidor com acesso às pastas permitidas, inclusive
                  para editar quando você permitir. Nada é instalado nas suas pastas.
                </Text>
              </View>
            </View>
            {mcpReady ? (
              <Pill label="Acesso às pastas pronto" tone="success" icon="checkmark-circle-outline" />
            ) : null}
            <PrimaryButton
              title={installLabel}
              icon={working ? 'sync-outline' : 'cloud-download-outline'}
              onPress={() => void installAgent()}
              disabled={working}
              loading={working}
            />
          </Card>
          {agentError ? <Notice tone="error" text={agentError} /> : null}
          <Card style={{ gap: 8 }}>
            <Text style={styles.cardTitle}>O que acontece depois</Text>
            <Text style={styles.muted}>1. O agente é preparado no servidor.</Text>
            <Text style={styles.muted}>
              2. O acesso às suas pastas é configurado automaticamente.
            </Text>
            <Text style={styles.muted}>
              3. Você entra com seu provedor de IA e o chat fica pronto nesta pasta.
            </Text>
          </Card>
        </ScrollView>
      </View>
    )
  }

  if (authLoading && !authState) {
    return (
      <View style={styles.root}>
        <SectionHeader title="Chat" subtitle="Converse com o agente sobre esta pasta" icon="chatbubbles-outline" />
        <Spinner label="Verificando login do agente…" />
      </View>
    )
  }

  if (!authState || !authState.authenticated) {
    return (
      <View style={styles.root}>
        <SectionHeader title="Chat" subtitle="Converse com o agente sobre esta pasta" icon="chatbubbles-outline" />
        <ScrollView contentContainerStyle={styles.setupContent} keyboardShouldPersistTaps="handled">
          <Card style={{ gap: 10 }}>
            <View style={styles.setupHead}>
              <View style={[styles.setupIcon, { backgroundColor: colors.successSoft }]}>
                <Ionicons name="checkmark-circle-outline" size={20} color={colors.success} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.cardTitle}>Tudo pronto</Text>
                <Text style={styles.muted}>
                  O agente já está conectado às suas pastas.
                </Text>
              </View>
            </View>
            {mcpReady ? (
              <Pill label="Acesso às pastas pronto" tone="success" icon="checkmark-circle-outline" />
            ) : null}
          </Card>
          <Card style={{ gap: 12 }}>
            <Text style={styles.cardTitle}>Entrar no agente</Text>
            {authLoading ? <Spinner label="Verificando login…" /> : null}
            {authState ? (
              <AgentLoginPanel auth={authState} onAuthenticated={handleAuthenticated} />
            ) : (
              <Spinner label="Verificando login…" />
            )}
          </Card>
          {agentError ? <Notice tone="error" text={agentError} /> : null}
          {loginNotice ? <Notice tone="success" text={loginNotice} /> : null}
        </ScrollView>
      </View>
    )
  }

  return (
    <View style={styles.root}>
      <SectionHeader
        title="Chat"
        subtitle="Converse com o agente sobre esta pasta"
        icon="chatbubbles-outline"
        right={
          <View style={styles.headerActions}>
            <IconButton
              icon="key-outline"
              label="Trocar conta do agente"
              onPress={() => setLoginOpen(true)}
            />
            <GhostButton
              icon="trash-outline"
              tone="danger"
              compact
              disabled={!session}
              onPress={() => setConfirmingDelete(true)}
            />
            {(sending || session?.active) && (
              <GhostButton
                title={stopping ? 'Parando…' : 'Parar'}
                icon="stop-outline"
                tone="danger"
                compact
                disabled={stopping}
                onPress={() => void stopTurn()}
              />
            )}
          </View>
        }
      />
      <View style={styles.content}>
        {confirmingDelete ? (
          <Notice
            tone="error"
            icon="trash-outline"
            text="Apagar esta conversa? As mensagens serão removidas. Seus arquivos não serão apagados."
            action={
              <View style={{ flexDirection: 'row', gap: 4 }}>
                <GhostButton title="Apagar" tone="danger" compact onPress={() => void deleteHistory()} />
                <GhostButton title="Cancelar" compact onPress={() => setConfirmingDelete(false)} />
              </View>
            }
          />
        ) : null}
        {agentUnavailable ? (
          <Notice
            tone="error"
            icon="cloud-offline-outline"
            text="O agente está indisponível no momento. Vou tentar reconectar automaticamente."
          />
        ) : null}
        {failure && !agentUnavailable ? (
          <Notice tone="error" icon="alert-circle-outline" text={failure} />
        ) : null}

        {loading ? (
          <Spinner label="Carregando conversa…" />
        ) : (
          <ScrollView
            ref={scrollRef}
            style={{ flex: 1 }}
            contentContainerStyle={{ gap: 8, paddingBottom: 12 }}
            onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: false })}
            keyboardShouldPersistTaps="handled"
          >
            {session?.active ? (
              <Text style={styles.muted}>Respondendo…</Text>
            ) : null}
            {messages.length === 0 && !streaming && live.length === 0 ? (
              <View style={styles.chatEmpty}>
                <View style={styles.chatEmptyIcon}>
                  <Ionicons name="chatbubbles-outline" size={26} color={colors.accent} />
                </View>
                <Text style={styles.chatEmptyTitle}>Como posso ajudar?</Text>
                <Text style={styles.chatEmptyText}>
                  Pergunte sobre os arquivos desta pasta e anexe imagens quando precisar.
                </Text>
              </View>
            ) : null}
            {hasMore ? (
              <GhostButton
                title={loadingOlder ? 'Carregando…' : 'Carregar mensagens anteriores'}
                compact
                disabled={loadingOlder}
                onPress={() => void loadOlder()}
              />
            ) : null}
            {messages.map((message) => {
              if (message.role === 'user' || message.role === 'assistant') {
                const user = message.role === 'user'
                return (
                  <View
                    key={message.id}
                    style={[
                      styles.bubble,
                      user && styles.userBubble,
                      { borderColor: user ? colors.accent : colors.line, backgroundColor: user ? colors.accentSoft : colors.panel2 },
                    ]}
                  >
                    <Text style={styles.bubbleRole}>{user ? 'VOCÊ' : 'AGENTE'}</Text>
                    {message.content ? (
                      <Text style={[styles.bubbleText, { color: colors.ink }]} selectable>
                        {message.content}
                      </Text>
                    ) : null}
                    {message.attachments && message.attachments.length > 0 ? (
                      <View style={styles.bubbleAttachments}>
                        {message.attachments.map((attachment, index) => (
                          <View
                            key={`${message.id}-att-${index}`}
                            style={[
                              styles.bubbleAttachment,
                              { backgroundColor: colors.panel, borderColor: colors.line },
                            ]}
                          >
                            <Ionicons name="image-outline" size={14} color={colors.accent} />
                            <Text
                              style={[styles.bubbleAttachmentName, { color: colors.ink }]}
                              numberOfLines={1}
                            >
                              {attachment.name}
                            </Text>
                            <Text style={[styles.bubbleAttachmentMeta, { color: colors.muted }]}>
                              {formatBytes(attachment.size)}
                            </Text>
                          </View>
                        ))}
                      </View>
                    ) : null}
                  </View>
                )
              }
              if (message.role === 'error') {
                return (
                  <Notice
                    key={message.id}
                    text={friendlyChatError(message.content, 'Não foi possível concluir esta etapa.')}
                    tone="error"
                  />
                )
              }
              if (message.role === 'system') {
                try {
                  const value = JSON.parse(message.content) as { event?: string; reply?: string; message?: string }
                  if (value.event === 'permission_reply') {
                    const replyLabel =
                      value.reply === 'once'
                        ? 'permitida uma vez'
                        : value.reply === 'always'
                          ? 'permitida sempre'
                          : value.reply === 'reject'
                            ? 'recusada'
                            : 'respondida'
                    return (
                      <Text key={message.id} style={styles.muted}>
                        Permissão {replyLabel}
                        {value.message ? ` — ${value.message}` : ''}
                      </Text>
                    )
                  }
                } catch {
                  // Conteúdo antigo sem JSON.
                }
                return null
              }
              const card = parseCard(message.content)
              if (!card) return null
              if (card.kind === 'permission') {
                if (pendingPermission?.messageId === message.id) {
                  return (
                    <PermissionCard
                      key={message.id}
                      value={card.value}
                      note={permissionNote}
                      onNote={setPermissionNote}
                      onAnswer={answerPermission}
                    />
                  )
                }
                return <CardView key={message.id} card={card} />
              }
              return <CardView key={message.id} card={card} />
            })}
            {streaming ? (
              <View style={[styles.bubble, { borderColor: colors.line, backgroundColor: colors.panel }]}>
                <Text style={styles.bubbleRole}>AGENTE</Text>
                <Text style={[styles.bubbleText, { color: colors.ink }]}>{streaming}</Text>
              </View>
            ) : null}
            {live.map((card, index) =>
              card.kind === 'permission' ? (
                <PermissionCard
                  key={`live-${card.value.request_id}-${index}`}
                  value={card.value}
                  note={permissionNote}
                  onNote={setPermissionNote}
                  onAnswer={answerPermission}
                />
              ) : (
                <CardView key={`live-tool-${index}`} card={card} />
              ),
            )}
          </ScrollView>
        )}

        <View style={[styles.composer, { borderTopColor: colors.line }]}>
          {attachments.length > 0 ? (
            <View style={styles.attachmentList}>
              {attachments.map((attachment) => (
                <View
                  key={attachment.id}
                  style={[
                    styles.attachmentChip,
                    { backgroundColor: colors.panel2, borderColor: colors.line },
                  ]}
                >
                  <Image
                    source={{ uri: attachment.previewUri }}
                    style={styles.attachmentThumb}
                    contentFit="cover"
                    accessibilityLabel={`Prévia de ${attachment.name}`}
                  />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={[styles.attachmentName, { color: colors.ink }]}
                      numberOfLines={1}
                    >
                      {attachment.name}
                    </Text>
                    <Text style={[styles.attachmentMeta, { color: colors.muted }]}>
                      {formatBytes(attachment.size)}
                    </Text>
                  </View>
                  <IconButton
                    icon="close-circle"
                    label={`Remover ${attachment.name}`}
                    tone="danger"
                    disabled={sending}
                    onPress={() =>
                      setAttachments((previous) =>
                        previous.filter((item) => item.id !== attachment.id),
                      )
                    }
                  />
                </View>
              ))}
            </View>
          ) : null}
          <View
            style={[
              styles.composerBar,
              { backgroundColor: colors.panel2, borderColor: colors.line },
            ]}
          >
            <View style={styles.composerIcon}>
              <IconButton
                icon="image-outline"
                label="Anexar imagem"
                tone="accent"
                disabled={
                  pickingImages ||
                  sending ||
                  Boolean(session?.active) ||
                  attachments.length >= MAX_CHAT_IMAGES
                }
                onPress={() => void pickAttachments()}
              />
            </View>
            <TextInput
              value={input}
              onChangeText={setInput}
              multiline
              maxLength={16000}
              placeholder={narrowComposer ? 'Peça algo…' : 'Peça algo sobre esta pasta…'}
              placeholderTextColor={colors.faint}
              style={[styles.chatInput, { color: colors.ink }]}
              onKeyPress={handleComposerKeyPress}
              submitBehavior={Platform.OS === 'web' ? undefined : 'submit'}
              onSubmitEditing={() => {
                if (Platform.OS !== 'web') void sendMessage()
              }}
              blurOnSubmit={Platform.OS === 'web' ? undefined : false}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Modelo do agente: ${modelLabel}`}
              onPress={() => {
                setModelOpen(true)
                if (!models.length || modelsError) void loadModels()
              }}
              style={({ pressed }) => [
                styles.modelChip,
                narrowComposer && styles.modelChipNarrow,
                {
                  backgroundColor: colors.panel,
                  borderColor: colors.line,
                  opacity: pressed ? 0.7 : 1,
                },
              ]}
            >
              <Ionicons name="cube-outline" size={15} color={colors.accent} />
              {!narrowComposer ? (
                <Text
                  style={[styles.modelChipText, { color: colors.ink }]}
                  numberOfLines={1}
                >
                  {modelLabel}
                </Text>
              ) : null}
              <Ionicons name="chevron-down" size={13} color={colors.muted} />
            </Pressable>
            {narrowComposer ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={sending || session?.active ? 'Aguardando…' : 'Enviar'}
                accessibilityState={{
                  disabled:
                    sending ||
                    Boolean(session?.active) ||
                    (!input.trim() && attachments.length === 0),
                  busy: sending || Boolean(session?.active),
                }}
                onPress={() => void sendMessage()}
                disabled={
                  sending ||
                  Boolean(session?.active) ||
                  (!input.trim() && attachments.length === 0)
                }
                style={({ pressed }) => [
                  styles.sendIconButton,
                  {
                    backgroundColor: colors.accent,
                    opacity:
                      sending ||
                      Boolean(session?.active) ||
                      (!input.trim() && attachments.length === 0)
                        ? 0.45
                        : pressed
                          ? 0.8
                          : 1,
                  },
                ]}
              >
                {sending || session?.active ? (
                  <ActivityIndicator size="small" color={colors.accentInk} />
                ) : (
                  <Ionicons name="send-outline" size={17} color={colors.accentInk} />
                )}
              </Pressable>
            ) : (
              <PrimaryButton
                title={sending || session?.active ? 'Aguardando…' : 'Enviar'}
                icon="send-outline"
                compact
                loading={sending || Boolean(session?.active)}
                disabled={
                  sending ||
                  Boolean(session?.active) ||
                  (!input.trim() && attachments.length === 0)
                }
                onPress={() => void sendMessage()}
              />
            )}
          </View>
        </View>
      </View>
      <ModalPanel
        visible={loginOpen}
        title="Conectar o agente"
        subtitle="Escolha o provedor e entre para usar o chat"
        onClose={() => setLoginOpen(false)}
      >
        {authState ? (
          <AgentLoginPanel auth={authState} onAuthenticated={handleAuthenticated} />
        ) : (
          <Spinner label="Carregando…" />
        )}
      </ModalPanel>
      <ModalPanel
        visible={modelOpen}
        title="Modelo do agente"
        subtitle="A escolha vale para todas as conversas"
        onClose={() => setModelOpen(false)}
      >
        {modelsError ? <Notice tone="error" icon="alert-circle-outline" text={modelsError} /> : null}
        {modelsLoading ? (
          <Spinner label="Carregando modelos…" />
        ) : (
          <View style={{ gap: 8 }}>
            <ModelOption
              title="Automático"
              description="O Cais escolhe um modelo disponível para você"
              selected={!selectedModel}
              busy={savingModel === 'auto'}
              onPress={() => void chooseModel(null)}
            />
            {models.map((model) => {
              const key = `${model.provider_id}:${model.id}`
              const active =
                selectedModel?.id === model.id && selectedModel?.provider_id === model.provider_id
              return (
                <ModelOption
                  key={key}
                  title={model.name}
                  description={`${PROVIDER_LABELS[model.provider_id] ?? model.provider_id} · ${model.id}`}
                  selected={active}
                  busy={savingModel === key}
                  onPress={() => void chooseModel(model)}
                />
              )
            })}
            {models.length === 0 && !modelsError ? (
              <Notice
                tone="info"
                icon="information-circle-outline"
                text="Nenhum modelo disponível agora. Entre em um provedor para ver os modelos."
              />
            ) : null}
          </View>
        )}
      </ModalPanel>
    </View>
  )
}

function ModelOption({
  title,
  description,
  selected,
  busy,
  onPress,
}: {
  title: string
  description: string
  selected: boolean
  busy: boolean
  onPress: () => void
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected, disabled: busy }}
      onPress={onPress}
      disabled={busy}
      style={({ pressed }) => [
        styles.modelOption,
        {
          borderColor: selected ? colors.accent : colors.line,
          backgroundColor: selected ? colors.accentSoft : colors.panel2,
          opacity: busy ? 0.55 : pressed ? 0.75 : 1,
        },
      ]}
    >
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={[styles.modelOptionTitle, { color: colors.ink }]} numberOfLines={1}>
          {title}
        </Text>
        <Text
          style={[styles.modelOptionDescription, { color: colors.muted }]}
          numberOfLines={1}
        >
          {description}
        </Text>
      </View>
      {busy ? (
        <ActivityIndicator size="small" color={colors.accent} />
      ) : selected ? (
        <Ionicons name="checkmark-circle" size={20} color={colors.accent} />
      ) : null}
    </Pressable>
  )
}

function CardView({ card }: { card: LiveCard }) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  if (card.kind === 'tool') {
    const status = toolStatusInfo(card.value.status)
    return (
      <View
        style={[
          styles.toolCard,
          styles.toolRow,
          { borderColor: colors.line, backgroundColor: colors.panel2 },
        ]}
      >
        <Ionicons name="construct-outline" size={15} color={colors.muted} />
        <Text style={[styles.toolTitle, { color: colors.ink, flex: 1 }]} numberOfLines={1}>
          {toolNameLabel(card.value.tool ?? '')}
        </Text>
        <Pill label={status.label} tone={status.tone} />
      </View>
    )
  }
  const value = card.value
  const resources = simpleResourceText(value.resources)
  return (
    <View
      style={[
        styles.toolCard,
        { borderColor: colors.warning, backgroundColor: colors.warningSoft },
      ]}
    >
      <Text style={[styles.toolTitle, { color: colors.warningInk }]}>
        O agente pediu permissão para {permissionActionLabel(value.action)}.
      </Text>
      {resources ? (
        <Text style={[styles.permissionResource, { color: colors.warningInk }]}>{resources}</Text>
      ) : null}
    </View>
  )
}

function PermissionCard({
  value,
  note,
  onNote,
  onAnswer,
}: {
  value: PermissionEvent
  note: string
  onNote: (value: string) => void
  onAnswer: (requestId: string, reply: 'once' | 'always' | 'reject', message?: string) => Promise<void>
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [busy, setBusy] = useState<'once' | 'always' | 'reject' | null>(null)
  const [editing, setEditing] = useState(false)
  const resources = simpleResourceText(value.resources)
  async function answer(reply: 'once' | 'always' | 'reject') {
    setBusy(reply)
    try {
      await onAnswer(value.request_id, reply, editing || note.trim() ? note.trim() : undefined)
    } finally {
      setBusy(null)
    }
  }
  return (
    <View
      style={[
        styles.toolCard,
        { borderColor: colors.warning, backgroundColor: colors.warningSoft },
      ]}
    >
      <Text style={[styles.toolTitle, { color: colors.warningInk }]}>
        O agente precisa da sua permissão para {permissionActionLabel(value.action)}.
      </Text>
      {resources ? (
        <Text style={[styles.permissionResource, { color: colors.warningInk }]}>{resources}</Text>
      ) : null}
      {editing ? (
        <TextInput
          value={note}
          onChangeText={onNote}
          placeholder="Observação (opcional)"
          placeholderTextColor={colors.faint}
          multiline
          style={[
            styles.chatInput,
            { backgroundColor: colors.panel, borderColor: colors.line, color: colors.ink },
          ]}
        />
      ) : null}
      <View style={styles.permissionActions}>
        <PrimaryButton
          title={busy === 'once' ? 'Enviando…' : 'Permitir uma vez'}
          compact
          loading={busy === 'once'}
          onPress={() => void answer('once')}
        />
        <GhostButton
          title="Permitir sempre"
          compact
          tone="accent"
          loading={busy === 'always'}
          onPress={() => void answer('always')}
        />
        <GhostButton
          title="Rejeitar"
          compact
          tone="danger"
          loading={busy === 'reject'}
          onPress={() => void answer('reject')}
        />
        <GhostButton
          title={editing ? 'Ocultar observação' : 'Adicionar observação'}
          compact
          onPress={() => setEditing((current) => !current)}
        />
      </View>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    content: { flex: 1, paddingHorizontal: spacing.md, gap: 10 },
    setupContent: { paddingHorizontal: spacing.md, paddingBottom: 40, gap: 12 },
    setupHead: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
    setupIcon: {
      width: 34,
      height: 34,
      borderRadius: radii.pill,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    headerActions: { flexDirection: 'row', gap: 4 },
    cardTitle: { color: colors.ink, fontSize: 15, fontFamily: fonts.extraBold },
    muted: { color: colors.muted, fontSize: 12, lineHeight: 17 },
    bubble: { borderWidth: 1, borderRadius: radii.md, padding: 10, marginRight: 24 },
    userBubble: { marginRight: 0, marginLeft: 24 },
    bubbleRole: { color: colors.muted, fontSize: 10, fontFamily: fonts.extraBold, letterSpacing: 0.6, marginBottom: 4 },
    bubbleText: { fontSize: 13.5, lineHeight: 20 },
    bubbleAttachments: { gap: 4, marginTop: 4 },
    bubbleAttachment: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      borderWidth: 1,
      borderRadius: radii.sm,
      paddingHorizontal: 8,
      paddingVertical: 5,
    },
    bubbleAttachmentName: { flex: 1, fontSize: 12, fontFamily: fonts.bold },
    bubbleAttachmentMeta: { fontSize: 11 },
    toolCard: { borderWidth: 1, borderRadius: radii.md, padding: 10, gap: 6 },
    toolRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8 },
    toolTitle: { fontSize: 12.5, fontFamily: fonts.extraBold },
    permissionResource: { fontSize: 12.5, lineHeight: 18 },
    chatEmpty: { alignItems: 'center', gap: 8, paddingHorizontal: spacing.lg, paddingVertical: spacing.xl },
    chatEmptyIcon: {
      width: 56,
      height: 56,
      borderRadius: 20,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    chatEmptyTitle: { color: colors.ink, fontSize: 17, fontFamily: fonts.extraBold, textAlign: 'center' },
    chatEmptyText: { color: colors.muted, fontSize: 13, lineHeight: 19, textAlign: 'center' },
    composer: { borderTopWidth: 1, paddingTop: 10, gap: 8, paddingBottom: 8 },
    attachmentList: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    attachmentChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      borderWidth: 1,
      borderRadius: radii.md,
      padding: 6,
      minWidth: 170,
      flexGrow: 1,
      flexBasis: 200,
    },
    attachmentThumb: { width: 36, height: 36, borderRadius: radii.sm, backgroundColor: colors.surface },
    attachmentName: { fontSize: 12.5, fontFamily: fonts.bold },
    attachmentMeta: { fontSize: 11, marginTop: 2 },
    composerBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      borderWidth: 1,
      borderRadius: radii.lg,
      paddingHorizontal: 5,
      paddingVertical: 4,
    },
    composerIcon: { width: 38, height: 38, flexShrink: 0 },
    chatInput: {
      flex: 1,
      minWidth: 0,
      minHeight: 38,
      maxHeight: 38,
      paddingHorizontal: 4,
      paddingVertical: 8,
      fontSize: 13.5,
      lineHeight: 18,
      textAlignVertical: 'center',
      outlineStyle: 'none',
    } as object,
    modelChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      borderWidth: 1,
      borderRadius: radii.pill,
      paddingHorizontal: 9,
      paddingVertical: 6,
      maxWidth: 190,
      minWidth: 0,
      flexShrink: 1,
    },
    modelChipNarrow: { maxWidth: 92, paddingHorizontal: 7 },
    modelChipText: { fontSize: 12, fontFamily: fonts.bold, flexShrink: 1 },
    sendIconButton: {
      width: 38,
      height: 38,
      borderRadius: radii.sm,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    modelOption: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      borderWidth: 1,
      borderRadius: radii.md,
      paddingHorizontal: 12,
      paddingVertical: 11,
    },
    modelOptionTitle: { fontSize: 13.5, fontFamily: fonts.extraBold },
    modelOptionDescription: { fontSize: 11.5, marginTop: 2 },
    permissionActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' },
  })
}
