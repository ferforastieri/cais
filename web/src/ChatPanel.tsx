import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'

import {
  createChatSession,
  deleteChatSession,
  friendlyError,
  getChatConfig,
  getChatSession,
  replyChatPermission,
  saveChatConfig,
  stopChatTurn,
  streamChat,
  testChatHarness,
  type ChatConfig,
  type ChatMessage,
  type ChatSession,
} from './api'
import { DialogPanel } from './DialogPanel'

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

type ToolEvent = {
  status: string
  tool?: string
  input?: unknown
  result?: unknown
  call_id?: string
}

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
    if (value.event === 'tool') {
      return { kind: 'tool', value: value as ToolEvent }
    }
  } catch {
    return null
  }
  return null
}

function compact(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  return text.length > 280 ? `${text.slice(0, 280)}…` : text
}

/// Mostra o payload recebido do harness sem reescrever o conteúdo. O servidor
/// já limita cada campo antes de encaminhar.
function payloadText(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function readSse(
  response: Response,
  signal: AbortSignal,
  onEvent: (value: Record<string, unknown>) => void,
): Promise<void> {
  return (async () => {
    const reader = response.body?.getReader()
    if (!reader) {
      throw new Error('streaming indisponível')
    }
    const decoder = new TextDecoder()
    let buffer = ''
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const chunk = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data:')) {
            continue
          }
          const raw = line.slice(5).trim()
          if (!raw) {
            continue
          }
          try {
            const event = JSON.parse(raw) as Record<string, unknown>
            onEvent(event)
            // `done` é o último evento do turno. Encerrar aqui libera a aba
            // mesmo se o harness ou o servidor demorarem a fechar o socket.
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
  })()
}

function resourcesText(value: unknown): string {
  if (value === null || value === undefined || value === '') {
    return 'sem recurso informado'
  }
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map((item) => payloadText(item)).join('\n') : 'sem recurso informado'
  }
  return payloadText(value)
}

function rawPermission(value: PermissionEvent): string {
  if (value.raw !== undefined && value.raw !== null) {
    return payloadText(value.raw)
  }
  return payloadText({
    action: value.action,
    resources: value.resources,
    metadata: value.metadata,
    source: value.source,
  })
}

function PermissionDetails({ value }: { value: PermissionEvent }) {
  return (
    <div className="mt-2 space-y-1">
      <p className="break-all font-mono text-[10px]">request: {value.request_id}</p>
      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded border border-cais-line bg-cais-panel p-2 font-mono text-[10px]">
        {rawPermission(value)}
      </pre>
      {value.truncated && (
        <p className="rounded border border-cais-danger/40 bg-cais-danger-soft p-1 text-[10px] text-cais-danger-ink">
          Payload truncado pelo servidor
          {value.truncated_fields?.length
            ? ` nos campos: ${value.truncated_fields.join(', ')}`
            : ''}
          . O que aparece acima é exatamente o que o Cais recebeu.
        </p>
      )}
    </div>
  )
}

function CardView({ card }: { card: LiveCard }) {
  if (card.kind === 'tool') {
    return (
      <div className="rounded border border-cais-line bg-cais-panel-2 p-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">Ferramenta</span>
          <span className="font-mono text-cais-muted">{card.value.tool ?? card.value.call_id ?? '—'}</span>
          <span className="cais-badge">{card.value.status}</span>
        </div>
        {(card.value.input !== undefined || card.value.result !== undefined) && (
          <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap break-all font-mono text-[10px] text-cais-muted">
            {compact(card.value.input ?? card.value.result)}
          </pre>
        )}
      </div>
    )
  }

  const value = card.value
  return (
    <div className="rounded border border-cais-warn/60 bg-cais-warn-soft p-2 text-xs text-cais-warn-ink">
      <p className="font-semibold">Permissão pedida: {value.action}</p>
      <p className="mt-1 whitespace-pre-wrap break-all font-mono text-[10px]">
        {resourcesText(value.resources)}
      </p>
      {value.metadata !== undefined && (
        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[10px]">
          {payloadText(value.metadata)}
        </pre>
      )}
      {value.source !== undefined && (
        <p className="mt-1 whitespace-pre-wrap break-all font-mono text-[10px]">
          origem: {payloadText(value.source)}
        </p>
      )}
      <PermissionDetails value={value} />
    </div>
  )
}

function findPendingPermission(
  messages: ChatMessage[],
  active: boolean,
  answeredRequests: Set<string>,
): { messageId: number; card: LiveCard & { kind: 'permission' } } | null {
  if (!active) {
    return null
  }
  const replied = new Set<string>()
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role === 'system') {
      try {
        const value = JSON.parse(message.content) as {
          event?: string
          request_id?: string
        }
        if (value.event === 'permission_reply' && typeof value.request_id === 'string') {
          replied.add(value.request_id)
        }
      } catch {
        // Confirmação antiga em texto puro não identifica a permissão.
      }
      continue
    }
    if (message.role !== 'permission') {
      continue
    }
    const card = parseCard(message.content)
    if (card?.kind !== 'permission') {
      return null
    }
    if (replied.has(card.value.request_id) || answeredRequests.has(card.value.request_id)) {
      continue
    }
    return { messageId: message.id, card }
  }
  return null
}

export function ChatPanel({
  root,
  path,
  onClose,
}: {
  root: string
  path: string
  onClose: () => void
}) {
  const [config, setConfig] = useState<ChatConfig | null>(null)
  const [configDraft, setConfigDraft] = useState('')
  const [editingConfig, setEditingConfig] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<string | null>(null)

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
  const [answeredRequests, setAnsweredRequests] = useState<Set<string>>(() => new Set())
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const sessionRef = useRef<ChatSession | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const pollRef = useRef<number | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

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

  useEffect(() => {
    let active = true
    Promise.all([getChatConfig(), getChatSession(root, path)])
      .then(([configValue, sessionValue]) => {
        if (!active) {
          return
        }
        setConfig(configValue)
        setConfigDraft(configValue.harness_url)
        setSession(sessionValue.session)
        sessionRef.current = sessionValue.session
        setMessages(sessionValue.messages)
        setHasMore(sessionValue.has_more)
        setFailure(configValue.last_error)
      })
      .catch((error) => {
        if (active) {
          setFailure(friendlyError(error, 'não foi possível carregar o chat'))
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false)
        }
      })
    return () => {
      active = false
      abortRef.current?.abort()
      if (pollRef.current !== null) {
        window.clearTimeout(pollRef.current)
        pollRef.current = null
      }
    }
  }, [path, root])

  useEffect(() => {
    bottomRef.current?.scrollIntoView?.({ block: 'end' })
  }, [messages, streaming, live])

  const pendingPermission = findPendingPermission(messages, session?.active ?? false, answeredRequests)

  async function testConnection(): Promise<void> {
    setTesting(true)
    setTestResult(null)
    try {
      const result = await testChatHarness(configDraft)
      setTestResult(result.ok ? 'conexão ok' : (result.error ?? 'harness sem resposta'))
    } catch (error) {
      setTestResult(friendlyError(error, 'falha ao testar o harness'))
    } finally {
      setTesting(false)
    }
  }

  async function saveConfiguration(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setTesting(true)
    setTestResult(null)
    try {
      const saved = await saveChatConfig(configDraft)
      setConfig(saved)
      setConfigDraft(saved.harness_url)
      setFailure(saved.last_error)
      setEditingConfig(false)
      setTestResult(saved.last_error ? saved.last_error : 'conexão ok')
    } catch (error) {
      setTestResult(friendlyError(error, 'não foi possível salvar a URL'))
    } finally {
      setTesting(false)
    }
  }

  async function sendMessage(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const text = input.trim()
    if (!text || sending || session?.active) {
      return
    }

    const controller = new AbortController()
    let turnSessionId: string | null = null
    abortRef.current?.abort()
    abortRef.current = controller
    setSending(true)
    setFailure(null)
    setStreaming('')
    setLive([])
    setInput('')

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
      if (!current) {
        throw new Error('o harness não devolveu uma sessão')
      }
      turnSessionId = current.id

      const optimistic: ChatMessage = {
        id: -Date.now(),
        session_id: turnSessionId,
        role: 'user',
        content: text,
        created_at_ms: Date.now(),
      }
      setMessages((previous) => [...previous, optimistic])

      const response = await streamChat({ root, path, text }, controller.signal)
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as {
          error?: string
        }
        throw new Error(payload.error ?? `falha HTTP ${response.status}`)
      }

      await readSse(response, controller.signal, (value) => {
        const event = typeof value.event === 'string' ? value.event : ''
        if (event === 'delta' && typeof value.text === 'string') {
          setStreaming((previous) => previous + value.text)
        } else if (event === 'tool') {
          setLive((previous) => [...previous, { kind: 'tool', value: value as ToolEvent }])
        } else if (event === 'permission' && typeof value.request_id === 'string') {
          const requestId = value.request_id
          setLive((previous) => [
            ...previous,
            {
              kind: 'permission',
              value: {
                request_id: requestId,
                action: typeof value.action === 'string' ? value.action : 'ferramenta',
                resources: value.resources,
                metadata: value.metadata,
                source: value.source,
                raw: value.raw,
                truncated: value.truncated === true,
                truncated_fields: Array.isArray(value.truncated_fields)
                  ? value.truncated_fields.filter(
                      (item): item is string => typeof item === 'string',
                    )
                  : [],
              },
            },
          ])
        } else if (event === 'error') {
          setFailure(typeof value.message === 'string' ? value.message : 'o turno falhou')
        } else if (event === 'done' && typeof value.error === 'string') {
          setFailure(value.error)
        }
      })
    } catch (error) {
      if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
        return
      }
      setFailure(friendlyError(error, 'falha ao conversar com o harness'))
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
            setConfigDraft(refreshed.harness_url)
            setFailure(refreshed.last_error)
          }
        } catch {
          // O erro principal já está visível; a lista tenta de novo no próximo envio.
        }
      }
    }
  }

  async function stopTurn(): Promise<void> {
    const current = sessionRef.current
    if (!current) {
      return
    }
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
      setFailure(friendlyError(error, 'não foi possível parar o turno'))
    } finally {
      setStopping(false)
    }
  }

  async function deleteHistory(): Promise<void> {
    const current = sessionRef.current
    abortRef.current?.abort()
    abortRef.current = null
    try {
      if (current) {
        await deleteChatSession(current.id)
      }
      setSession(null)
      sessionRef.current = null
      setMessages([])
      setHasMore(false)
      setLive([])
      setStreaming('')
      setFailure(null)
      setAnsweredRequests(new Set())
      setConfirmingDelete(false)
    } catch (error) {
      setFailure(friendlyError(error, 'não foi possível apagar o histórico'))
    }
  }

  /// Depois de responder uma permissão, o harness pode demorar a fechar o
  /// turno. Relê a sessão enquanto `active` para liberar o painel.
  async function refreshUntilIdle(sessionId: string): Promise<void> {
    if (pollRef.current !== null) {
      return
    }
    const deadline = Date.now() + 30 * 60_000
    let delay = 500
    const tick = async (): Promise<void> => {
      pollRef.current = null
      if (sessionRef.current?.id !== sessionId) {
        return
      }
      try {
        const payload = await getChatSession(root, path)
        if (sessionRef.current?.id !== sessionId) {
          return
        }
        setSession(payload.session)
        sessionRef.current = payload.session
        setMessages(payload.messages)
        setHasMore(payload.has_more)
        if (!payload.session?.active) {
          setSending(false)
          setStreaming('')
          setLive([])
          const refreshed = await getChatConfig()
          setConfig(refreshed)
          setConfigDraft(refreshed.harness_url)
          setFailure(refreshed.last_error)
          return
        }
      } catch {
        // O próximo tick tenta de novo; o teto de 30 min evita loop infinito.
      }
      if (Date.now() < deadline) {
        pollRef.current = window.setTimeout(() => void tick(), delay)
        delay = Math.min(delay * 2, 5_000)
      }
    }
    pollRef.current = window.setTimeout(() => void tick(), delay)
  }

  async function loadOlder(): Promise<void> {
    const first = messages[0]
    if (!first || loadingOlder) {
      return
    }
    setLoadingOlder(true)
    try {
      await loadSession(first.id)
    } catch (error) {
      setFailure(friendlyError(error, 'não foi possível carregar o histórico'))
    } finally {
      setLoadingOlder(false)
    }
  }

  async function answerPermission(
    requestId: string,
    reply: 'once' | 'always' | 'reject',
    message?: string,
  ): Promise<void> {
    const current = sessionRef.current
    if (!current) {
      return
    }
    try {
      await replyChatPermission(current.id, requestId, reply, message)
      setAnsweredRequests((previous) => new Set(previous).add(requestId))
      setLive((previous) =>
        previous.filter(
          (card) => card.kind !== 'permission' || card.value.request_id !== requestId,
        ),
      )
      await loadSession()
      const refreshed = await getChatConfig()
      setConfig(refreshed)
      setConfigDraft(refreshed.harness_url)
      setFailure(refreshed.last_error)
      if (sessionRef.current?.active) {
        void refreshUntilIdle(current.id)
      } else {
        setSending(false)
        setStreaming('')
        setLive([])
      }
    } catch (error) {
      setFailure(friendlyError(error, 'não foi possível responder a permissão'))
    }
  }

  const needsConfig = !config?.harness_url || editingConfig
  const harnessDown = Boolean(config?.last_error) || Boolean(failure)

  return (
    <div
      className="cais-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <DialogPanel className="cais-drawer" role="dialog" aria-modal="true" aria-label="Chat com o harness">
        <header className="cais-drawer-head">
          <span className="cais-kicker">Chat</span>
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-cais-muted">
            {root}:{path || '/'}
          </span>
          <button type="button" className="cais-small-button" onClick={onClose}>
            Fechar
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-3 text-sm">
          <p className="mb-3 rounded border border-cais-warn/60 bg-cais-warn-soft p-2 text-[11px] leading-relaxed text-cais-warn-ink">
            <strong>O chat roda no harness externo.</strong> As ferramentas nativas dele não passam
            pelo escopo de raízes, read_only, globs ou lixeira do Cais. Use o MCP para trabalho com
            arquivos escopado; o chat serve para conversar e pedir permissão a cada ação.
          </p>
          {confirmingDelete && (
            <div
              role="alertdialog"
              aria-label="Apagar histórico do chat"
              className="mb-3 rounded border border-cais-danger/60 bg-cais-panel p-2 text-xs"
            >
              <p className="font-semibold">Apagar esta conversa?</p>
              <p className="mt-1">
                O histórico local e a sessão no harness serão removidos. As raízes e os arquivos
                não são tocados.
              </p>
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  className="cais-small-button cais-small-danger"
                  onClick={() => void deleteHistory()}
                >
                  Apagar
                </button>
                <button
                  type="button"
                  className="cais-small-button"
                  onClick={() => setConfirmingDelete(false)}
                >
                  Cancelar
                </button>
              </div>
            </div>
          )}
          {harnessDown && (
            <p role="alert" className="cais-inline-error mb-3">
              <strong>Harness indisponível.</strong> {failure ?? config?.last_error}
            </p>
          )}

          {needsConfig && (
            <section className="mb-3 border border-cais-line p-3">
              <h3 className="font-semibold">Conectar o harness</h3>
              <p className="mt-1 text-xs text-cais-muted">
                Informe a URL do <code className="font-mono">opencode serve</code>. O Cais não guarda chave
                de modelo; a credencial fica no harness.
              </p>
              <form className="mt-2 flex flex-col gap-2" onSubmit={(event) => void saveConfiguration(event)}>
                <label className="flex flex-col gap-1 text-xs font-semibold">
                  URL
                  <input
                    required
                    value={configDraft}
                    onChange={(event) => setConfigDraft(event.target.value)}
                    placeholder="http://127.0.0.1:4096"
                    className="h-9 border border-cais-line bg-cais-panel-2 px-2 font-normal"
                  />
                </label>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="cais-small-button"
                    disabled={testing || !configDraft.trim()}
                    onClick={() => void testConnection()}
                  >
                    {testing ? 'Testando…' : 'Testar conexão'}
                  </button>
                  <button
                    type="submit"
                    disabled={testing || !configDraft.trim()}
                    className="h-8 bg-cais-accent px-3 text-xs font-semibold text-cais-accent-ink disabled:opacity-50"
                  >
                    Salvar
                  </button>
                  {config?.harness_url && (
                    <button
                      type="button"
                      className="cais-small-button"
                      onClick={() => setEditingConfig(false)}
                    >
                      Cancelar
                    </button>
                  )}
                </div>
                {testResult && <p role="status" className="text-xs text-cais-muted">{testResult}</p>}
              </form>
            </section>
          )}

          {!needsConfig && (
            <>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-cais-line pb-2">
                <span className="truncate text-xs text-cais-muted">
                  {session ? session.title : 'primeira mensagem cria a sessão'}
                  {session?.active ? ' · turno em andamento' : ''}
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    className="cais-small-button"
                    onClick={() => setEditingConfig(true)}
                  >
                    Configurar
                  </button>
                  <button
                    type="button"
                    className="cais-small-button"
                    disabled={!session}
                    onClick={() => setConfirmingDelete(true)}
                  >
                    Apagar histórico
                  </button>
                  {(sending || session?.active) && (
                    <button
                      type="button"
                      className="cais-small-button"
                      disabled={stopping}
                      onClick={() => void stopTurn()}
                    >
                      {stopping ? 'Parando…' : 'Parar'}
                    </button>
                  )}
                </div>
              </div>

              {loading ? (
                <p className="text-xs text-cais-muted">Carregando conversa…</p>
              ) : (
                <div className="space-y-2" aria-live="polite">
                  {hasMore && (
                    <button
                      type="button"
                      className="cais-small-button"
                      disabled={loadingOlder}
                      onClick={() => void loadOlder()}
                    >
                      {loadingOlder ? 'Carregando…' : 'Carregar mensagens anteriores'}
                    </button>
                  )}
                  {messages.map((message) => {
                    if (message.role === 'user' || message.role === 'assistant') {
                      return (
                        <div
                          key={message.id}
                          className={
                            message.role === 'user'
                              ? 'ml-6 rounded border border-cais-accent/40 bg-cais-accent-soft p-2 text-cais-ink'
                              : 'mr-6 rounded border border-cais-line bg-cais-panel-2 p-2'
                          }
                        >
                          <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-cais-muted">
                            {message.role === 'user' ? 'você' : 'harness'}
                          </p>
                          <p className="whitespace-pre-wrap break-words">{message.content}</p>
                        </div>
                      )
                    }
                    if (message.role === 'error') {
                      return (
                        <p key={message.id} className="cais-inline-error">
                          {message.content}
                        </p>
                      )
                    }
                    if (message.role === 'system') {
                      try {
                        const value = JSON.parse(message.content) as {
                          event?: string
                          reply?: string
                          message?: string
                        }
                        if (value.event === 'permission_reply') {
                          return (
                            <p key={message.id} className="text-[11px] text-cais-muted">
                              Permissão respondida: {value.reply}
                              {value.message ? ` — ${value.message}` : ''}
                            </p>
                          )
                        }
                      } catch {
                        // Conteúdo antigo sem JSON fica fora do histórico.
                      }
                      return null
                    }
                    const card = parseCard(message.content)
                    if (card) {
                      if (
                        card.kind === 'permission' &&
                        pendingPermission?.messageId === message.id
                      ) {
                        return (
                          <PermissionCard
                            key={message.id}
                            value={card.value}
                            onAnswer={answerPermission}
                          />
                        )
                      }
                      return <CardView key={message.id} card={card} />
                    }
                    return null
                  })}

                  {streaming && (
                    <div className="mr-6 rounded border border-cais-line bg-cais-panel p-2">
                      <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-cais-muted">
                        harness
                      </p>
                      <p className="whitespace-pre-wrap break-words">{streaming}</p>
                    </div>
                  )}

                  {live.map((card, index) =>
                    card.kind === 'permission' ? (
                      <PermissionCard
                        key={`live-${card.value.request_id}-${index}`}
                        value={card.value}
                        onAnswer={answerPermission}
                      />
                    ) : (
                      <CardView key={`live-tool-${index}`} card={card} />
                    ),
                  )}
                  <div ref={bottomRef} />
                </div>
              )}
            </>
          )}
        </div>

        {!needsConfig && (
          <form
            className="border-t border-cais-line p-2"
            onSubmit={(event) => void sendMessage(event)}
          >
            <label className="sr-only" htmlFor="chat-input">
              Mensagem para o harness
            </label>
            <textarea
              id="chat-input"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              rows={3}
              maxLength={16000}
              placeholder="Peça algo sobre esta pasta…"
              className="w-full resize-none border border-cais-line bg-cais-panel-2 px-2 py-1 text-sm"
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  event.currentTarget.form?.requestSubmit()
                }
              }}
            />
            <div className="mt-1 flex items-center justify-between gap-2">
              <span className="text-[10px] text-cais-muted">Enter envia; Shift+Enter quebra linha</span>
              <button
                type="submit"
                disabled={sending || session?.active || !input.trim()}
                className="h-8 bg-cais-accent px-3 text-xs font-semibold text-cais-accent-ink disabled:opacity-50"
              >
                {sending || session?.active ? 'Aguardando…' : 'Enviar'}
              </button>
            </div>
          </form>
        )}
      </DialogPanel>
    </div>
  )
}

export function PermissionCard({
  value,
  onAnswer,
}: {
  value: PermissionEvent
  onAnswer: (requestId: string, reply: 'once' | 'always' | 'reject', message?: string) => Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [confirmingAlways, setConfirmingAlways] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)

  async function answer(reply: 'once' | 'always' | 'reject', message?: string): Promise<void> {
    setBusy(true)
    try {
      await onAnswer(value.request_id, reply, message)
      setConfirmingAlways(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded border border-cais-warn/70 bg-cais-warn-soft p-2 text-xs text-cais-warn-ink">
      <p className="font-semibold">Permissão pedida: {value.action}</p>
      <p className="mt-1 whitespace-pre-wrap break-all font-mono text-[10px]">
        {resourcesText(value.resources)}
      </p>
      {value.metadata !== undefined && (
        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[10px]">
          {payloadText(value.metadata)}
        </pre>
      )}
      {value.source !== undefined && (
        <p className="mt-1 whitespace-pre-wrap break-all font-mono text-[10px]">
          origem: {payloadText(value.source)}
        </p>
      )}
      <PermissionDetails value={value} />
      {editing && (
        <>
          <textarea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            rows={2}
            placeholder="orientação para o harness"
            className="mt-2 w-full border border-cais-line bg-cais-panel px-2 py-1 font-normal text-cais-ink"
          />
          <p className="mt-1 text-[10px]">
            Editar adiciona uma orientação à resposta. Não altera a ação pedida pelo harness.
          </p>
        </>
      )}
      {confirmingAlways ? (
        <div
          role="alertdialog"
          aria-label="Confirmar permissão sempre"
          className="mt-2 rounded border border-cais-danger/60 bg-cais-panel p-2 text-cais-ink"
        >
          <p className="font-semibold">Permitir sempre nesta sessão?</p>
          <p className="mt-1 text-[11px]">
            O harness poderá repetir <strong>{value.action}</strong> em{' '}
            {resourcesText(value.resources).replace(/\n/g, ', ')} sem pedir permissão de novo
            enquanto esta sessão estiver aberta.
          </p>
          <p className="mt-1 text-[11px]">
            O escopo externo do Cais não se aplica: a ferramenta nativa roda com o usuário do
            harness. Confirme só se o payload acima está correto.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              className="cais-small-button cais-small-danger"
              disabled={busy}
              onClick={() => void answer('always', editing ? note : undefined)}
            >
              Confirmar sempre
            </button>
            <button
              type="button"
              className="cais-small-button"
              disabled={busy}
              onClick={() => setConfirmingAlways(false)}
            >
              Cancelar
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            className="cais-small-button"
            disabled={busy}
            onClick={() => void answer('once', editing ? note : undefined)}
          >
            {editing ? 'Aprovar com orientação' : 'Aprovar'}
          </button>
          <button
            type="button"
            className="cais-small-button"
            disabled={busy}
            onClick={() => setConfirmingAlways(true)}
          >
            Sempre
          </button>
          <button
            type="button"
            className="cais-small-button"
            disabled={busy}
            onClick={() => setEditing((value) => !value)}
          >
            {editing ? 'Cancelar edição' : 'Editar'}
          </button>
          <button
            type="button"
            className="cais-small-button"
            disabled={busy}
            onClick={() => void answer('reject', editing ? note : undefined)}
          >
            Recusar
          </button>
        </div>
      )}
    </div>
  )
}
