import * as Clipboard from 'expo-clipboard'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import {
  createMcpToken,
  friendlyError,
  getJson,
  listMcpAudit,
  listMcpTokens,
  revokeMcpToken,
  type CreatedMcpToken,
  type McpAuditItem,
  type McpToken,
  type RootInfo,
} from '../api'
import { formatDate } from '../fileMeta'
import { useAppTheme } from '../ThemeProvider'
import { radii, spacing, type AppColors } from '../theme'
import { CheckboxRow, GhostButton, Notice, Pill, PrimaryButton, SectionHeader } from './ui'

const ALL_OPERATIONS = ['read', 'write', 'delete', 'move', 'copy', 'mkdir', 'search', 'trash'] as const

function tokenState(token: McpToken): { label: string; tone: 'success' | 'neutral' | 'danger' } {
  if (token.revoked_at_ms) return { label: 'revogado', tone: 'danger' }
  if (token.expires_at_ms <= Date.now()) return { label: 'expirado', tone: 'danger' }
  return { label: 'ativo', tone: 'success' }
}

export function McpSection() {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [roots, setRoots] = useState<RootInfo[]>([])
  const [tokens, setTokens] = useState<McpToken[]>([])
  const [audit, setAudit] = useState<McpAuditItem[]>([])
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<string | null>(null)
  const [newToken, setNewToken] = useState<CreatedMcpToken | null>(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState('')
  const [selectedRoots, setSelectedRoots] = useState<string[]>([])
  const [operations, setOperations] = useState<string[]>(['read'])
  const [globs, setGlobs] = useState('')
  const [expiresHours, setExpiresHours] = useState('24')
  const [maxKiB, setMaxKiB] = useState('1024')
  const [ratePerMinute, setRatePerMinute] = useState('60')

  const refresh = useCallback(async () => {
    try {
      const [tokenResult, auditResult] = await Promise.all([listMcpTokens(), listMcpAudit(20)])
      setTokens(tokenResult.tokens)
      setAudit(auditResult.items)
      setFailure(null)
    } catch (error) {
      setFailure(friendlyError(error, 'falha ao carregar tokens MCP'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    getJson<{ roots: RootInfo[] }>('/api/roots')
      .then((payload) => {
        setRoots(payload.roots)
        setSelectedRoots((previous) =>
          previous.length > 0 ? previous : payload.roots.map((root) => root.name),
        )
      })
      .catch(() => undefined)
    void refresh()
  }, [refresh])

  function toggle(list: string[], value: string, set: (next: string[]) => void) {
    set(list.includes(value) ? list.filter((item) => item !== value) : [...list, value])
  }

  async function submit() {
    if (busy) return
    if (!name.trim()) {
      setFailure('informe um nome para o token')
      return
    }
    if (selectedRoots.length === 0) {
      setFailure('escolha pelo menos uma raiz permitida')
      return
    }
    setBusy(true)
    setFailure(null)
    try {
      const created = await createMcpToken({
        name: name.trim(),
        roots: selectedRoots,
        operations,
        denied_globs: globs
          .split(/[,\n]/)
          .map((value) => value.trim())
          .filter(Boolean),
        expires_hours: Math.max(1, Number(expiresHours) || 24),
        max_bytes: Math.max(1, Number(maxKiB) || 1024) * 1024,
        rate_per_minute: Math.max(1, Number(ratePerMinute) || 60),
      })
      setNewToken(created)
      setName('')
      setGlobs('')
      await refresh()
    } catch (error) {
      setFailure(friendlyError(error, 'falha ao criar token'))
    } finally {
      setBusy(false)
    }
  }

  async function revoke(id: string) {
    setFailure(null)
    try {
      await revokeMcpToken(id)
      await refresh()
    } catch (error) {
      setFailure(friendlyError(error, 'falha ao revogar token'))
    }
  }

  return (
    <View style={styles.root}>
      <SectionHeader
        title="MCP"
        subtitle="Tokens com escopo, taxa e auditoria"
        right={<GhostButton icon="refresh-outline" tone="accent" compact onPress={() => void refresh()} />}
      />
      <ScrollView contentContainerStyle={styles.content}>
        {failure ? <Notice text={failure} tone="error" /> : null}
        {newToken ? (
          <Notice
            tone="success"
            icon="key-outline"
            text={`Token "${newToken.info.name}" criado. Copie agora: ${newToken.token}`}
            action={
              <View style={{ flexDirection: 'row', gap: 4 }}>
                <GhostButton
                  title={copied ? 'Copiado' : 'Copiar'}
                  icon="copy-outline"
                  compact
                  tone="accent"
                  onPress={() => {
                    void Clipboard.setStringAsync(newToken.token)
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1500)
                  }}
                />
                <GhostButton icon="close-outline" compact onPress={() => setNewToken(null)} />
              </View>
            }
          />
        ) : null}

        <View style={[styles.card, { backgroundColor: colors.panel, borderColor: colors.line }]}>
          <Text style={styles.cardTitle}>Novo token</Text>
          <Text style={styles.label}>Nome</Text>
          <TextInput
            value={name}
            onChangeText={setName}
            placeholder="Ex.: agente local"
            placeholderTextColor={colors.faint}
            style={[styles.input, { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink }]}
          />
          <Text style={styles.label}>Raízes permitidas</Text>
          {roots.map((root) => (
            <CheckboxRow
              key={root.name}
              checked={selectedRoots.includes(root.name)}
              label={root.name}
              onChange={() => toggle(selectedRoots, root.name, setSelectedRoots)}
            />
          ))}
          <Text style={styles.label}>Operações</Text>
          {ALL_OPERATIONS.map((operation) => (
            <CheckboxRow
              key={operation}
              checked={operations.includes(operation)}
              label={operation}
              onChange={() => toggle(operations, operation, setOperations)}
            />
          ))}
          <Text style={styles.label}>Globs negados (um por linha ou vírgula)</Text>
          <TextInput
            value={globs}
            onChangeText={setGlobs}
            placeholder="**/.env, **/node_modules/**"
            placeholderTextColor={colors.faint}
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.input, { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink }]}
          />
          <View style={styles.grid3}>
            <View style={styles.gridItem}>
              <Text style={styles.label}>Horas</Text>
              <TextInput
                value={expiresHours}
                onChangeText={setExpiresHours}
                keyboardType="number-pad"
                style={[styles.input, { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink }]}
              />
            </View>
            <View style={styles.gridItem}>
              <Text style={styles.label}>Máx. KiB</Text>
              <TextInput
                value={maxKiB}
                onChangeText={setMaxKiB}
                keyboardType="number-pad"
                style={[styles.input, { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink }]}
              />
            </View>
            <View style={styles.gridItem}>
              <Text style={styles.label}>Req/min</Text>
              <TextInput
                value={ratePerMinute}
                onChangeText={setRatePerMinute}
                keyboardType="number-pad"
                style={[styles.input, { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink }]}
              />
            </View>
          </View>
          <PrimaryButton title="Criar token" icon="key-outline" onPress={() => void submit()} loading={busy} />
        </View>

        <Text style={styles.sectionTitle}>Tokens</Text>
        {loading ? <Notice text="Carregando tokens…" /> : null}
        {tokens.map((token) => {
          const state = tokenState(token)
          return (
            <View key={token.id} style={[styles.tokenCard, { backgroundColor: colors.panel, borderColor: colors.line }]}>
              <View style={styles.tokenHead}>
                <Text style={styles.cardTitle} numberOfLines={1}>{token.name}</Text>
                <Pill label={state.label} tone={state.tone} />
              </View>
              <Text style={styles.meta}>
                {token.roots.join(', ') || 'sem raízes'} · {token.operations.join('+') || 'sem operações'}
              </Text>
              <Text style={styles.meta}>
                {token.rate_per_minute} req/min · {(token.max_bytes / 1024).toFixed(0)} KiB · expira:{' '}
                {formatDate(token.expires_at_ms)} · último uso: {token.last_used_ms ? formatDate(token.last_used_ms) : 'nunca'}
              </Text>
              {token.denied_globs.length > 0 ? (
                <Text style={styles.meta}>Globs negados: {token.denied_globs.join(', ')}</Text>
              ) : null}
              {!token.revoked_at_ms && token.expires_at_ms > Date.now() ? (
                <GhostButton
                  title="Revogar"
                  icon="ban-outline"
                  tone="danger"
                  compact
                  style={{ alignSelf: 'flex-start' }}
                  onPress={() => void revoke(token.id)}
                />
              ) : null}
            </View>
          )
        })}
        {!loading && tokens.length === 0 ? <Notice text="Nenhum token MCP criado." /> : null}

        <Text style={styles.sectionTitle}>Auditoria recente</Text>
        {audit.length === 0 ? (
          <Notice text="Nenhuma chamada MCP registrada ainda." />
        ) : (
          audit.map((item) => (
            <View key={item.id} style={[styles.auditRow, { borderColor: colors.line }]}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.meta} numberOfLines={1}>
                  {formatDate(item.created_at_ms)} · {item.tool} · {item.result}
                </Text>
                <Text style={styles.meta} numberOfLines={1}>
                  {item.token_name} · {item.root_name}:{item.path || '/'} · {item.duration_ms} ms
                </Text>
              </View>
              {item.error_code ? <Pill label={item.error_code} tone="danger" /> : null}
            </View>
          ))
        )}
      </ScrollView>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    content: { paddingHorizontal: spacing.md, paddingBottom: 40, gap: 10 },
    card: { borderWidth: 1, borderRadius: radii.lg, padding: spacing.md, gap: 8 },
    tokenCard: { borderWidth: 1, borderRadius: radii.lg, padding: spacing.md, gap: 6 },
    tokenHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    cardTitle: { color: colors.ink, fontSize: 14.5, fontWeight: '800', flexShrink: 1 },
    sectionTitle: { color: colors.muted, fontSize: 12, fontWeight: '800', letterSpacing: 0.7, textTransform: 'uppercase', marginTop: 8 },
    label: { color: colors.muted, fontSize: 12, fontWeight: '700' },
    input: { borderWidth: 1, borderRadius: radii.md, paddingHorizontal: 12, paddingVertical: 9, fontSize: 14 },
    meta: { color: colors.muted, fontSize: 12, lineHeight: 17 },
    grid3: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    gridItem: { flex: 1, minWidth: 92, gap: 4 },
    auditRow: { flexDirection: 'row', alignItems: 'center', gap: 8, borderBottomWidth: 1, paddingVertical: 8 },
  })
}
