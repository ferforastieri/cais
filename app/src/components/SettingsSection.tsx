import { Ionicons } from '@expo/vector-icons'
import Constants from 'expo-constants'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import {
  addRootSetting,
  friendlyError,
  getRootSettings,
  removeRootSetting,
  updateRootSetting,
  type Device,
  type RootSetting,
} from '../api'
import { useAppTheme } from '../ThemeProvider'
import { radii, spacing, type AppColors } from '../theme'
import {
  Card,
  CheckboxRow,
  Divider,
  GhostButton,
  Notice,
  Pill,
  PrimaryButton,
  SectionHeader,
  SectionTitle,
} from './ui'
import type { AuthConfig } from '../types'

export function SettingsSection({
  config,
  currentDevice,
  pushMessage,
  pushBusy,
  onEnablePush,
  onLogout,
  onSyncNow,
  onRootsChanged,
}: {
  config: AuthConfig
  currentDevice: Device | null
  pushMessage: string | null
  pushBusy: boolean
  onEnablePush: () => void
  onLogout: () => void
  onSyncNow: () => void
  onRootsChanged: () => void | Promise<void>
}) {
  const { colors, mode, toggleTheme } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [roots, setRoots] = useState<RootSetting[]>([])
  const [loadingRoots, setLoadingRoots] = useState(true)
  const [busy, setBusy] = useState(false)
  const [rootFailure, setRootFailure] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [path, setPath] = useState('')
  const [readOnly, setReadOnly] = useState(false)
  const version = Constants.expoConfig?.version ?? '0.1.6'
  const pushEnabled = Boolean(currentDevice?.push_enabled)

  const loadRoots = useCallback(async () => {
    try {
      const payload = await getRootSettings()
      setRoots(payload.roots)
      setRootFailure(null)
    } catch (error) {
      setRootFailure(friendlyError(error, 'não foi possível carregar as pastas permitidas'))
    } finally {
      setLoadingRoots(false)
    }
  }, [])

  useEffect(() => {
    void loadRoots()
  }, [loadRoots])

  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setRootFailure(null)
    try {
      await action()
      await onRootsChanged()
      await loadRoots()
    } catch (error) {
      setRootFailure(friendlyError(error, 'não foi possível salvar as pastas permitidas'))
    } finally {
      setBusy(false)
    }
  }

  async function addRoot() {
    const target = path.trim()
    if (!target) {
      setRootFailure('informe o caminho da pasta')
      return
    }
    await run(async () => {
      const payload = await addRootSetting({
        name: name.trim() || undefined,
        path: target,
        read_only: readOnly,
      })
      setRoots(payload.roots)
      setName('')
      setPath('')
      setReadOnly(false)
    })
  }

  return (
    <View style={styles.root}>
      <SectionHeader title="Ajustes" subtitle="Pastas permitidas, aparelho, tema e segundo plano" />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.block}>
          <SectionTitle title="Pastas permitidas" />
          <Card style={{ gap: 12 }}>
            <Text style={styles.helpText}>
              O Cais acessa somente as pastas listadas aqui. Use / para ver o servidor inteiro.
            </Text>
            {rootFailure ? <Notice text={rootFailure} tone="error" /> : null}
            {loadingRoots ? (
              <Text style={styles.helpText}>Carregando pastas permitidas…</Text>
            ) : roots.length === 0 ? (
              <Notice text="Nenhuma pasta permitida. Adicione um caminho abaixo, por exemplo / ou /home." />
            ) : (
              roots.map((root) => (
                <View key={root.name} style={[styles.rootRow, { borderColor: colors.line }]}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <View style={styles.rootHead}>
                      <Text style={styles.rootName}>{root.name}</Text>
                      {root.read_only ? <Pill label="somente leitura" tone="warning" /> : null}
                    </View>
                    <Text style={styles.rootPath} numberOfLines={1}>
                      {root.path}
                    </Text>
                  </View>
                  <View style={styles.rootActions}>
                    <GhostButton
                      title={root.read_only ? 'Permitir escrita' : 'Somente leitura'}
                      compact
                      disabled={busy}
                      onPress={() =>
                        void run(async () => {
                          const payload = await updateRootSetting(root.name, {
                            read_only: !root.read_only,
                          })
                          setRoots(payload.roots)
                        })
                      }
                    />
                    <GhostButton
                      title="Remover"
                      tone="danger"
                      compact
                      disabled={busy}
                      onPress={() =>
                        void run(async () => {
                          await removeRootSetting(root.name)
                          setRoots((previous) => previous.filter((item) => item.name !== root.name))
                        })
                      }
                    />
                  </View>
                </View>
              ))
            )}
            <Divider />
            <Text style={styles.cardTitle}>Adicionar pasta</Text>
            <View style={styles.field}>
              <Text style={styles.label}>Nome</Text>
              <TextInput
                value={name}
                onChangeText={setName}
                placeholder="Ex.: Sistema"
                placeholderTextColor={colors.faint}
                maxLength={64}
                style={[styles.input, { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink }]}
              />
            </View>
            <View style={styles.field}>
              <Text style={styles.label}>Caminho da pasta</Text>
              <TextInput
                value={path}
                onChangeText={setPath}
                placeholder="/ ou /home/usuario/Documentos"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
                style={[styles.input, { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink }]}
              />
            </View>
            <CheckboxRow
              checked={readOnly}
              label="Somente leitura (sem editar, enviar ou apagar)"
              onChange={setReadOnly}
            />
            <PrimaryButton
              title={busy ? 'Salvando…' : 'Adicionar pasta'}
              icon="add-circle-outline"
              onPress={() => void addRoot()}
              loading={busy}
              disabled={!path.trim()}
            />
          </Card>
        </View>

        <View style={styles.block}>
          <SectionTitle title="Conexão e aparelho" />
          <Card style={{ gap: 12 }}>
            <InfoRow icon="server-outline" label="Servidor" value={config.serverUrl} />
            <Divider />
            <InfoRow icon="person-outline" label="Conta" value={config.username} />
            <Divider />
            <InfoRow
              icon="phone-portrait-outline"
              label="Aparelho"
              value={`${config.deviceName} · ${config.deviceId.slice(0, 8)}…`}
            />
            <Divider />
            <InfoRow icon="information-circle-outline" label="Versão do Cais" value={version} />
            <Divider />
            <View style={styles.themeRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.label}>Tema</Text>
                <Text style={styles.helpText}>
                  {mode === 'dark' ? 'Escuro' : 'Claro'} · vale para todo o app
                </Text>
              </View>
              <GhostButton
                title={mode === 'dark' ? 'Usar tema claro' : 'Usar tema escuro'}
                icon={mode === 'dark' ? 'sunny-outline' : 'moon-outline'}
                tone="accent"
                compact
                onPress={toggleTheme}
              />
            </View>
          </Card>
        </View>

        <View style={styles.block}>
          <SectionTitle title="Notificações e segundo plano" />
          <Card style={{ gap: 12 }}>
            <View style={styles.pushHeader}>
              <View style={{ flex: 1 }}>
                <Text style={styles.cardTitle}>Notificações de arquivos recebidos</Text>
                <Text style={styles.helpText}>
                  Com push ativo, o aparelho é avisado quando um arquivo chega e pode baixá-lo em
                  segundo plano.
                </Text>
              </View>
              <Pill label={pushEnabled ? 'Ativo' : 'Inativo'} tone={pushEnabled ? 'success' : 'neutral'} />
            </View>
            {pushMessage ? <Notice text={pushMessage} /> : null}
            <PrimaryButton
              title={pushEnabled ? 'Atualizar notificações' : 'Ativar notificações'}
              icon="notifications-outline"
              onPress={onEnablePush}
              loading={pushBusy}
            />
            <Divider />
            <Text style={styles.cardTitle}>Como o envio continua com o app fechado</Text>
            <Text style={styles.helpText}>
              No Android, o envio roda em um serviço de primeiro plano com progresso na barra de
              notificações. Se a rede cair, ele espera e retoma do último bloco confirmado pelo
              servidor. Fechar o app ou remover a tarefa dos recentes não interrompe o envio;
              reiniciar o aparelho ou “forçar parada” interrompe e o envio pode ser retomado na aba
              Enviar.
            </Text>
            <Text style={styles.helpText}>
              No recebimento, o servidor guarda o arquivo e avisa o aparelho por push (com FCM/APNs
              configurados no Expo) ou na próxima sincronização periódica. O iOS limita execução em
              segundo plano quando o app é encerrado pelo sistema.
            </Text>
            <GhostButton
              title="Sincronizar recebidos agora"
              icon="sync-outline"
              tone="accent"
              onPress={onSyncNow}
            />
          </Card>
        </View>

        <Card style={{ gap: 10 }}>
          <Text style={styles.helpText}>
            O Cais é um navegador de arquivos self-hosted. Este app usa o servidor Cais para
            conectar seus aparelhos; nenhum arquivo passa por terceiros, apenas pelo seu servidor
            (e pelo Expo Push Service para o aviso, quando configurado).
          </Text>
        </Card>

        <PrimaryButton
          title="Sair deste aparelho"
          icon="log-out-outline"
          tone="danger"
          onPress={onLogout}
        />
      </ScrollView>
    </View>
  )
}

function InfoRow({
  icon,
  label,
  value,
}: {
  icon: keyof typeof Ionicons.glyphMap
  label: string
  value: string
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  return (
    <View style={styles.infoRow}>
      <Ionicons name={icon} size={18} color={colors.accent} style={{ marginTop: 2 }} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.label}>{label}</Text>
        <Text style={styles.infoValue} selectable>
          {value}
        </Text>
      </View>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    content: { paddingHorizontal: spacing.md, paddingBottom: 40, gap: 16 },
    block: { gap: 6 },
    cardTitle: { color: colors.ink, fontSize: 14, fontWeight: '800' },
    helpText: { color: colors.muted, fontSize: 12.5, lineHeight: 18 },
    rootRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, borderBottomWidth: 1, paddingBottom: 10 },
    rootHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    rootName: { color: colors.ink, fontSize: 14, fontWeight: '800' },
    rootPath: { color: colors.muted, fontSize: 12, fontFamily: 'monospace', marginTop: 2 },
    rootActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
    field: { gap: 5 },
    label: { color: colors.muted, fontSize: 11.5, fontWeight: '700', letterSpacing: 0.3 },
    input: { borderWidth: 1, borderRadius: radii.md, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14 },
    infoRow: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
    infoValue: { color: colors.ink, fontSize: 14, marginTop: 2, lineHeight: 19 },
    themeRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    pushHeader: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
  })
}
