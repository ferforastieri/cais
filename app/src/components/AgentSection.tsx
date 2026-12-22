import { useEffect, useMemo, useRef, useState } from 'react'
import { ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  getAgentStatus,
  installAgentHarness,
  saveChatConfig,
  type AgentStatus,
} from '../api'
import { useAppTheme } from '../ThemeProvider'
import { radii, spacing, type AppColors } from '../theme'
import { Card, GhostButton, Notice, Pill, PrimaryButton, SectionHeader } from './ui'

function operationLabel(status: AgentStatus | null): string {
  if (status?.operation === 'mcp') return 'Configurando MCP…'
  return status?.harness_installed ? 'Iniciando…' : 'Instalando…'
}

export function AgentSection({ onOpenChat }: { onOpenChat: () => void }) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [status, setStatus] = useState<AgentStatus | null>(null)
  const [phase, setPhase] = useState<'loading' | 'idle' | 'connected'>('loading')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    getAgentStatus()
      .then(async (next) => {
        if (!mounted.current) return
        setStatus(next)
        if (!next.harness_running) {
          setPhase('idle')
          return
        }
        if (!next.configured) {
          try {
            await saveChatConfig(next.harness_url)
          } catch (error) {
            if (mounted.current) {
              setFailure(error instanceof Error ? error.message : 'falha ao conectar o harness')
            }
            setPhase('idle')
            return
          }
        }
        if (mounted.current) setPhase('connected')
      })
      .catch(() => {
        if (mounted.current) setPhase('idle')
      })
    return () => {
      mounted.current = false
    }
  }, [])

  async function refresh(): Promise<AgentStatus> {
    const next = await getAgentStatus()
    setStatus(next)
    return next
  }

  async function watch() {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      if (!mounted.current) return
      const next = await refresh()
      if (next.phase !== 'working') {
        if (next.phase === 'error') {
          setFailure(next.message ?? 'a instalação falhou')
          return
        }
        if (next.harness_running) {
          if (!next.configured) await saveChatConfig(next.harness_url)
          setPhase('connected')
        }
        return
      }
    }
    setFailure('a instalação está demorando mais que o esperado; confira o log do harness')
  }

  async function startAgent() {
    if (busy) return
    setBusy(true)
    setFailure(null)
    setStatus((current) => (current ? { ...current, phase: 'working', operation: 'harness' } : current))
    try {
      await installAgentHarness()
      await watch()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'falha ao iniciar o agente')
    } finally {
      setBusy(false)
    }
  }

  const working = busy || status?.phase === 'working'
  const connected = phase === 'connected' || Boolean(status?.harness_running)
  const running = status?.harness_running ?? false
  const mcpReady = Boolean(status?.mcp_installed && status.mcp_configured)

  return (
    <View style={styles.root}>
      <SectionHeader title="Agente" subtitle="Instalado junto do Cais, com MCP integrado" />
      <ScrollView contentContainerStyle={styles.content}>
        <Card style={{ gap: 14 }}>
          <View style={styles.stepHead}>
            <View style={styles.stepNum}>
              <Text style={styles.stepNumText}>1</Text>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.stepTitle}>Agente com MCP integrado</Text>
              <Text style={styles.stepText}>
                O Cais instala e inicia o agente no servidor, junto do projeto, já com o MCP do
                Cais configurado para as pastas permitidas. Nada é instalado nas pastas abertas.
              </Text>
            </View>
          </View>
          {mcpReady ? (
            <Pill label="MCP integrado e pronto" tone="success" icon="checkmark-circle-outline" />
          ) : null}
          <PrimaryButton
            title={running ? (mcpReady ? 'Agente em execução' : 'Em execução') : working ? operationLabel(status) : 'Iniciar agente'}
            icon={running ? 'checkmark-outline' : 'play-outline'}
            onPress={() => void startAgent()}
            disabled={running || working || phase === 'loading'}
            loading={working && !running}
          />
        </Card>

        <Card style={{ gap: 14 }}>
          <View style={styles.stepHead}>
            <View style={styles.stepNum}>
              <Text style={styles.stepNumText}>2</Text>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.stepTitle}>Conversar com o agente</Text>
              <Text style={styles.stepText}>
                O chat abre na pasta atual e usa o MCP do Cais para ler, mover e apagar com
                auditoria.
              </Text>
            </View>
          </View>
          <GhostButton
            title="Abrir chat"
            icon="chatbubbles-outline"
            tone="accent"
            onPress={onOpenChat}
          />
        </Card>

        {failure ? <Notice text={failure} tone="error" /> : null}
        {!failure && status?.phase === 'idle' && status.message ? <Notice text={status.message} /> : null}
        <Notice
          tone={connected ? 'success' : 'info'}
          icon={connected ? 'radio-button-on-outline' : 'radio-button-off-outline'}
          text={
            connected
              ? `Conectado em ${status?.harness_url ?? '127.0.0.1:4096'}`
              : working
                ? operationLabel(status)
                : 'Nenhum agente conectado'
          }
        />
      </ScrollView>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    content: { paddingHorizontal: spacing.md, paddingBottom: 40, gap: 12 },
    stepHead: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
    stepNum: {
      width: 28,
      height: 28,
      borderRadius: radii.pill,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    stepNumText: { color: colors.accent, fontWeight: '900', fontSize: 13 },
    stepTitle: { color: colors.ink, fontSize: 15, fontWeight: '800' },
    stepText: { color: colors.muted, fontSize: 12.5, lineHeight: 18, marginTop: 4 },
  })
}
