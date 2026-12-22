import { Ionicons } from '@expo/vector-icons'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import {
  createChatSession,
  deleteChatSession,
  friendlyError,
  getChatConfig,
  getChatSession,
  replyChatPermission,
  stopChatTurn,
  streamChat,
  type ChatConfig,
  type ChatMessage,
  type ChatSession,
} from '../api'
import { useAppTheme } from '../ThemeProvider'
import { radii, spacing, type AppColors } from '../theme'
import { Card, GhostButton, Notice, Pill, PrimaryButton, SectionHeader, Spinner } from './ui'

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

function payloadText(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function compact(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  return text.length > 280 ? `${text.slice(0, 280)}…` : text
}

function resourcesText(value: unknown): string {
  if (value === null || value === undefined || value === '') return 'sem recurso informado'
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map((item) => payloadText(item)).join('\n') : 'sem recurso informado'
  }
  return payloadText(value)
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

export function ChatSection({
  root,
  path,
  onOpenAgent,
}: {
  root: string
  path: string
  onOpenAgent: () => void
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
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

  useEffect(() => {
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
        setFailure(configValue.last_error)
      })
      .catch((error) => {
        if (active) setFailure(friendlyError(error, 'não foi possível carregar o chat'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
      abortRef.current?.abort()
      if (pollRef.current) clearTimeout(pollRef.current)
    }
  }, [path, root])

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
      setFailure(refreshed.last_error)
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
              setFailure(refreshedConfig.last_error)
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
      setFailure(friendlyError(error, 'não foi possível responder a permissão'))
    }
  }

  async function sendMessage() {
    const text = input.trim()
    if (!text || sending || session?.active) return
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
      if (!current) throw new Error('o harness não devolveu uma sessão')
      turnSessionId = current.id
      setMessages((previous) => [
        ...previous,
        {
          id: -Date.now(),
          session_id: current!.id,
          role: 'user',
          content: text,
          created_at_ms: Date.now(),
        },
      ])
      const response = await streamChat({ root, path, text }, controller.signal)
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string }
        throw new Error(payload.error ?? `falha HTTP ${response.status}`)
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
          setFailure(typeof value.message === 'string' ? value.message : 'o turno falhou')
        } else if (event === 'done' && typeof value.error === 'string') {
          setFailure(value.error)
        }
      })
    } catch (error) {
      if (!controller.signal.aborted) {
        setFailure(friendlyError(error, 'falha ao conversar com o harness'))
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
            setFailure(refreshed.last_error)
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
      setFailure(friendlyError(error, 'não foi possível parar o turno'))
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
      setFailure(friendlyError(error, 'não foi possível apagar o histórico'))
    }
  }

  async function loadOlder() {
    const first = messages[0]
    if (!first || loadingOlder) return
    setLoadingOlder(true)
    try {
      await loadSession(first.id)
    } catch (error) {
      setFailure(friendlyError(error, 'não foi possível carregar o histórico'))
    } finally {
      setLoadingOlder(false)
    }
  }

  const needsConfig = !config?.harness_url
  const harnessDown = Boolean(config?.last_error) || Boolean(failure)

  return (
    <View style={styles.root}>
      <SectionHeader
        title="Chat"
        subtitle={`${root}:${path || '/'}`}
        right={
          <View style={styles.headerActions}>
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
        <Notice
          tone="warning"
          icon="warning-outline"
          text="O chat roda no harness externo. As ferramentas nativas dele não passam pelo escopo de raízes, read_only, globs ou lixeira do Cais. Use o MCP para trabalho com arquivos escopado; o chat serve para conversar e pedir permissão a cada ação."
        />
        {confirmingDelete ? (
          <Notice
            tone="error"
            icon="trash-outline"
            text="Apagar esta conversa? O histórico local e a sessão no harness serão removidos. As raízes e os arquivos não são tocados."
            action={
              <View style={{ flexDirection: 'row', gap: 4 }}>
                <GhostButton title="Apagar" tone="danger" compact onPress={() => void deleteHistory()} />
                <GhostButton title="Cancelar" compact onPress={() => setConfirmingDelete(false)} />
              </View>
            }
          />
        ) : null}
        {harnessDown ? <Notice tone="error" text={`Harness indisponível. ${failure ?? config?.last_error ?? ''}`} /> : null}

        {needsConfig ? (
          <Card style={{ gap: 10 }}>
            <Text style={styles.cardTitle}>Harness não instalado</Text>
            <Text style={styles.muted}>
              O Cais baixa e inicia o harness no servidor, sem URL e sem token. Abra a instalação do agente para começar.
            </Text>
            <PrimaryButton title="Abrir instalação do agente" icon="terminal-outline" onPress={onOpenAgent} />
          </Card>
        ) : loading ? (
          <Spinner label="Carregando conversa…" />
        ) : (
          <ScrollView
            ref={scrollRef}
            style={{ flex: 1 }}
            contentContainerStyle={{ gap: 8, paddingBottom: 12 }}
            onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: false })}
            keyboardShouldPersistTaps="handled"
          >
            <Text style={styles.muted}>
              {session ? session.title : 'primeira mensagem cria a sessão'}
              {session?.active ? ' · turno em andamento' : ''}
            </Text>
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
                    <Text style={styles.bubbleRole}>{user ? 'VOCÊ' : 'HARNESS'}</Text>
                    <Text style={[styles.bubbleText, { color: colors.ink }]} selectable>
                      {message.content}
                    </Text>
                  </View>
                )
              }
              if (message.role === 'error') {
                return <Notice key={message.id} text={message.content} tone="error" />
              }
              if (message.role === 'system') {
                try {
                  const value = JSON.parse(message.content) as { event?: string; reply?: string; message?: string }
                  if (value.event === 'permission_reply') {
                    return (
                      <Text key={message.id} style={styles.muted}>
                        Permissão respondida: {value.reply}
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
                <Text style={styles.bubbleRole}>HARNESS</Text>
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

        {!needsConfig ? (
          <View style={[styles.composer, { borderTopColor: colors.line }]}>
            <TextInput
              value={input}
              onChangeText={setInput}
              multiline
              maxLength={16000}
              placeholder="Peça algo sobre esta pasta…"
              placeholderTextColor={colors.faint}
              style={[styles.chatInput, { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink }]}
            />
            <View style={styles.composerRow}>
              <Text style={styles.hint}>O turno pode pedir permissão para ferramentas.</Text>
              <PrimaryButton
                title={sending || session?.active ? 'Aguardando…' : 'Enviar'}
                icon="send-outline"
                compact
                loading={sending || Boolean(session?.active)}
                disabled={sending || Boolean(session?.active) || !input.trim()}
                onPress={() => void sendMessage()}
              />
            </View>
          </View>
        ) : null}
      </View>
    </View>
  )
}

function CardView({ card }: { card: LiveCard }) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  if (card.kind === 'tool') {
    return (
      <View style={[styles.toolCard, { borderColor: colors.line, backgroundColor: colors.panel2 }]}>
        <View style={styles.toolHead}>
          <Text style={[styles.toolTitle, { color: colors.ink }]}>Ferramenta</Text>
          <Text style={[styles.toolName, { color: colors.muted }]}>
            {card.value.tool ?? card.value.call_id ?? '—'}
          </Text>
          <Pill label={card.value.status} />
        </View>
        {card.value.input !== undefined || card.value.result !== undefined ? (
          <Text style={[styles.code, { color: colors.muted }]}>
            {compact(card.value.input ?? card.value.result)}
          </Text>
        ) : null}
      </View>
    )
  }
  const value = card.value
  return (
    <View style={[styles.toolCard, { borderColor: colors.warning, backgroundColor: colors.warningSoft }]}>
      <Text style={[styles.toolTitle, { color: colors.warningInk }]}>
        Permissão pedida: {value.action}
      </Text>
      <Text style={[styles.code, { color: colors.warningInk }]}>{resourcesText(value.resources)}</Text>
      {value.metadata !== undefined ? (
        <Text style={[styles.code, { color: colors.warningInk }]}>{payloadText(value.metadata)}</Text>
      ) : null}
      {value.raw !== undefined ? (
        <Text style={[styles.code, { color: colors.warningInk }]}>{payloadText(value.raw)}</Text>
      ) : null}
      {value.truncated ? (
        <Text style={[styles.code, { color: colors.dangerInk }]}>
          Payload truncado pelo servidor
          {value.truncated_fields?.length ? ` nos campos: ${value.truncated_fields.join(', ')}` : ''}. O que aparece acima é exatamente o que o Cais recebeu.
        </Text>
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
  async function answer(reply: 'once' | 'always' | 'reject') {
    setBusy(reply)
    try {
      await onAnswer(value.request_id, reply, editing || note.trim() ? note.trim() : undefined)
    } finally {
      setBusy(null)
    }
  }
  return (
    <View style={[styles.toolCard, { borderColor: colors.warning, backgroundColor: colors.warningSoft }]}>
      <Text style={[styles.toolTitle, { color: colors.warningInk }]}>
        Permissão pedida: {value.action}
      </Text>
      <Text style={[styles.code, { color: colors.warningInk }]}>{resourcesText(value.resources)}</Text>
      {editing ? (
        <TextInput
          value={note}
          onChangeText={onNote}
          placeholder="Mensagem para o harness (opcional)"
          placeholderTextColor={colors.faint}
          multiline
          style={[styles.chatInput, { backgroundColor: colors.panel, borderColor: colors.line, color: colors.ink }]}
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
          onPress={() => {
            setEditing(true)
            if (!note.trim()) void answer('always')
          }}
        />
        <GhostButton
          title={editing ? 'Enviar com nota' : 'Adicionar nota'}
          compact
          onPress={() => {
            if (editing) void answer('always')
            else setEditing(true)
          }}
        />
        <GhostButton title="Rejeitar" compact tone="danger" loading={busy === 'reject'} onPress={() => void answer('reject')} />
      </View>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    content: { flex: 1, paddingHorizontal: spacing.md, gap: 10 },
    headerActions: { flexDirection: 'row', gap: 4 },
    cardTitle: { color: colors.ink, fontSize: 15, fontWeight: '800' },
    muted: { color: colors.muted, fontSize: 12, lineHeight: 17 },
    bubble: { borderWidth: 1, borderRadius: radii.md, padding: 10, marginRight: 24 },
    userBubble: { marginRight: 0, marginLeft: 24 },
    bubbleRole: { color: colors.muted, fontSize: 10, fontWeight: '800', letterSpacing: 0.6, marginBottom: 4 },
    bubbleText: { fontSize: 13.5, lineHeight: 20 },
    toolCard: { borderWidth: 1, borderRadius: radii.md, padding: 10, gap: 6 },
    toolHead: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
    toolTitle: { fontSize: 12.5, fontWeight: '800' },
    toolName: { fontFamily: 'monospace', fontSize: 11.5 },
    code: { fontFamily: 'monospace', fontSize: 11.5, lineHeight: 17 },
    composer: { borderTopWidth: 1, paddingTop: 10, gap: 8, paddingBottom: 8 },
    chatInput: {
      borderWidth: 1,
      borderRadius: radii.md,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 13.5,
      minHeight: 72,
      textAlignVertical: 'top',
    },
    composerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    hint: { color: colors.faint, fontSize: 11, flex: 1 },
    permissionActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' },
  })
}
