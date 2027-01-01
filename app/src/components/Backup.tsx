import { scheduled, observeSchedule } from '../background'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { SafeAreaView } from 'react-native-safe-area-context'
import {
  Modal,
  ScrollView,
  useWindowDimensions,
  Pressable,
  TextInput,
  Platform,
  Text,
  View,
  Switch,
} from 'react-native'
import { getJson } from '../api'
import {
  observe,
  options,
  save,
  scope,
  snapshot,
  syncBackup,
  type Folder,
  type Options,
} from '../backup'
import { chooseFolders, supported } from '../backupFolders'
import { isWindowsDesktop } from '../desktop'
import type { AuthConfig } from '../types'
import { useAppTheme } from '../ThemeProvider'
import { fonts } from '../theme'
import { Card, GhostButton, Notice } from './ui'

export function BackupEntry({
  config,
  compact = false,
}: {
  config: AuthConfig
  compact?: boolean
}) {
  const [open, setOpen] = useState(false)
  const { colors } = useAppTheme()
  const state = useSyncExternalStore(observe, () => snapshot(config))
  const [active, setActive] = useState(false)
  useEffect(() => {
    let live = true
    void options(config)
      .then((o) => {
        if (live) setActive(o.active)
      })
      .catch(() => setActive(false))
    return () => {
      live = false
    }
  }, [config, open])
  const status = state.running
    ? 'Verificando'
    : !active
      ? 'Desativado'
      : state.errors.length
        ? 'Atenção'
        : state.incomplete
          ? 'Parcial'
          : 'Ativado'
  return (
    <>
      {compact ? (
        <Pressable
          testID="photos-backup"
          accessibilityRole="button"
          accessibilityLabel={'Backup automático, ' + status}
          onPress={() => setOpen(true)}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            minHeight: 44,
            paddingHorizontal: 8,
          }}
        >
          <Ionicons name="cloud-upload-outline" color={colors.accent} size={21} />
          <Text style={{ color: colors.accent, fontFamily: fonts.semiBold, fontSize: 12 }}>
            {status}
          </Text>
        </Pressable>
      ) : (
        <GhostButton
          title="Backup automático"
          icon="cloud-upload-outline"
          onPress={() => setOpen(true)}
        />
      )}
      {open ? (
        <Modal visible onRequestClose={() => setOpen(false)}>
          <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
            <ScrollView keyboardShouldPersistTaps="handled">
              <Backup config={config} onBack={() => setOpen(false)} />
            </ScrollView>
          </SafeAreaView>
        </Modal>
      ) : null}
    </>
  )
}
function Backup({ config, onBack }: { config: AuthConfig; onBack: () => void }) {
  const registered = useSyncExternalStore(observeSchedule, scheduled)
  const { colors } = useAppTheme()
  const [prefs, set] = useState<Options>()
  const [available, enable] = useState(false)
  const [error, fail] = useState('')
  const [albums, show] = useState<Folder[]>([])
  const [details, expand] = useState(false)
  const state = useSyncExternalStore(observe, () => snapshot(config))
  const title = { color: colors.ink, fontFamily: fonts.bold, fontSize: 18 }
  const muted = { color: colors.muted }
  const row = {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  } as const
  useEffect(() => {
    let alive = true
    void Promise.all([
      options(config),
      getJson<{ owner: number; enabled: boolean }>('/api/photos/backup'),
    ])
      .then(([o, info]) => {
        if (!alive) return
        if (!o.active && o.folders.length) void syncBackup(config, true)
        enable(info.enabled)
        set(
          o.owner === info.owner
            ? o
            : { owner: info.owner, active: false, folders: [], mobile: false },
        )
      })
      .catch(() => fail('Não foi possível consultar o destino.'))
    return () => {
      alive = false
    }
  }, [config])
  function update(o: Options) {
    fail('')
    set(o)
    void save(config, o)
      .then(() => {
        if (!o.active) void syncBackup(config, true)
      })
      .catch(() => fail('Não foi possível salvar as preferências.'))
  }
  async function select() {
    try {
      const list = await chooseFolders(scope(config))
      if (Platform.OS !== 'web') {
        show(list)
        if (!list.length) fail('Nenhum álbum disponível. Confira a permissão de mídia.')
      } else if (prefs && list.length)
        update({
          ...prefs,
          folders: [
            ...prefs.folders,
            ...list.filter((f) => !prefs.folders.some((x) => x.id === f.id)),
          ],
        })
    } catch {
      fail('Seleção cancelada ou acesso indisponível.')
    }
  }
  const wide = useWindowDimensions().width >= 840
  const [query, filter] = useState('')
  const [limit, more] = useState(8)
  const selected = prefs?.folders ?? []
  const matches = (f: Folder) => f.name.toLowerCase().includes(query.trim().toLowerCase())
  const visible = selected.filter(matches)
  const choices = albums.filter(matches)
  const issue = state.errors[0] ?? ''
  const done =
    prefs?.active &&
    state.checked &&
    !state.running &&
    !state.incomplete &&
    !issue &&
    state.total > 0 &&
    state.saved === state.total
  const status = state.running
    ? 'Verificando… ' + state.current
    : !prefs?.active
      ? selected.length
        ? 'Pausado'
        : 'Desativado'
      : issue.includes('Wi-Fi')
        ? 'Aguardando Wi-Fi'
        : issue
          ? 'Backup incompleto'
          : state.incomplete
            ? 'Verificação parcial'
            : done
              ? 'Backup confirmado'
              : state.checked && !state.total
                ? 'Nenhuma mídia encontrada'
                : 'Aguardando verificação'
  const tint = issue ? colors.warning : done ? colors.success : colors.accent
  const heading = { ...title, fontSize: 16 }
  return (
    <View
      testID="backup"
      style={{
        width: '100%',
        maxWidth: 1080,
        alignSelf: 'center',
        padding: wide ? 32 : 14,
        gap: 16,
      }}
    >
      <View style={{ ...row, justifyContent: 'flex-start', minHeight: 48 }}>
        <GhostButton title="Voltar" icon="arrow-back-outline" onPress={onBack} />
        <Text accessibilityRole="header" style={[title, { flex: 1, fontSize: wide ? 26 : 18 }]}>
          Backup automático
        </Text>
      </View>
      {error ? <Notice tone="error" text={error} /> : null}
      {!supported ? (
        <Notice text="Use o aplicativo ou um navegador com seletor de pastas." />
      ) : !prefs ? (
        !error ? (
          <Text style={muted}>Consultando destino…</Text>
        ) : null
      ) : !available ? (
        <Notice text="Peça ao administrador um destino privado de backup." />
      ) : (
        <View
          style={{
            flexDirection: wide ? 'row' : 'column',
            gap: 16,
            alignItems: wide ? 'flex-start' : 'stretch',
          }}
        >
          <View style={{ gap: 14, flex: wide ? 1.2 : undefined }}>
            <Card style={{ gap: 14, padding: 16 }}>
              <View style={row}>
                <Ionicons
                  name={done ? 'cloud-done-outline' : 'cloud-upload-outline'}
                  size={30}
                  color={tint}
                />
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={heading}>Ativar backup</Text>
                  <Text
                    accessibilityLiveRegion="polite"
                    style={{ color: tint, fontFamily: fonts.medium }}
                  >
                    {status}
                  </Text>
                </View>
                <Switch
                  accessibilityLabel="Ativar backup"
                  disabled={!selected.length}
                  value={prefs.active}
                  onValueChange={(active) => update({ ...prefs, active })}
                />
              </View>
              <View
                accessibilityRole="progressbar"
                accessibilityLabel="Backup confirmado"
                accessibilityValue={{ min: 0, max: Math.max(1, state.total), now: state.saved }}
                style={{
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: colors.line,
                  overflow: 'hidden',
                }}
              >
                <View
                  style={{
                    height: 6,
                    backgroundColor: colors.accent,
                    width: ((100 * state.saved) / Math.max(1, state.total) + '%') as `${number}%`,
                  }}
                />
              </View>

              <View style={row}>
                {['Total', 'Confirmados', 'Restantes'].map((label, i) => (
                  <View key={label} style={{ flex: 1, alignItems: 'center', gap: 4 }}>
                    <Text
                      adjustsFontSizeToFit
                      numberOfLines={1}
                      style={[
                        title,
                        { fontSize: wide ? 28 : 22, color: i === 1 ? colors.success : colors.ink },
                      ]}
                    >
                      {[state.total, state.saved, state.total - state.saved][i]}
                    </Text>
                    <Text style={[muted, { fontSize: wide ? 14 : 12 }]}>{label}</Text>
                  </View>
                ))}
              </View>
              <Text style={[muted, { fontSize: 13 }]}>
                {state.checked
                  ? 'Última verificação · ' + new Date(state.checked).toLocaleString('pt-BR')
                  : 'Nenhuma verificação concluída'}
              </Text>
              {state.incomplete ? (
                <Text style={muted}>Inventário parcial. Contagens dos itens conhecidos.</Text>
              ) : null}
              {state.errors.length ? <Notice tone="warning" text={state.errors[0] ?? ''} /> : null}
              <View style={row}>
                <GhostButton
                  title={details ? 'Ocultar detalhes' : 'Ver detalhes'}
                  onPress={() => expand(!details)}
                />
                <GhostButton
                  title={state.errors.length ? 'Tentar de novo' : 'Verificar'}
                  disabled={state.running}
                  onPress={() => void syncBackup(config, true)}
                />
              </View>

              {details ? (
                <View style={{ gap: 8 }}>
                  <Text style={heading}>
                    {issue ? 'Falhas recentes' : done ? 'Sem pendências' : 'Itens pendentes'}
                  </Text>
                  {(issue ? state.errors.slice(1) : (state.pendingNames ?? [])).map((label, i) => (
                    <Text key={i} style={muted}>
                      {label}
                    </Text>
                  ))}
                  <Text style={muted}>
                    {done
                      ? 'O Cais verificou os arquivos no HD.'
                      : 'Até oito itens por vez. Confira o acesso às pastas e tente novamente.'}
                  </Text>
                </View>
              ) : null}
            </Card>
          </View>
          <View style={{ gap: 14, flex: wide ? 1 : undefined }}>
            <Card style={{ gap: 12, padding: 16 }}>
              <View style={row}>
                <Text style={[heading, { flex: 1 }]}>
                  {Platform.OS === 'web' ? 'Pastas' : 'Álbuns'} · {selected.length}
                </Text>
                <GhostButton title="Selecionar" icon="add" onPress={() => void select()} />
              </View>
              {!selected.length ? (
                <Text style={muted}>
                  Selecione onde buscar fotos e vídeos para ativar o backup.
                </Text>
              ) : null}
              {selected.length + albums.length > 8 || query ? (
                <TextInput
                  accessibilityLabel="Filtrar pastas e álbuns"
                  placeholder="Filtrar por nome"
                  placeholderTextColor={colors.muted}
                  value={query}
                  onChangeText={(v) => {
                    filter(v)
                    more(8)
                  }}
                  style={{
                    padding: 12,
                    backgroundColor: colors.bg,
                    color: colors.ink,
                    borderRadius: 10,
                  }}
                />
              ) : null}
              {choices.slice(0, limit).map((a) => (
                <GhostButton
                  key={a.id}
                  title={a.name}
                  disabled={prefs.folders.some((f) => f.id === a.id)}
                  onPress={() => update({ ...prefs, folders: [...prefs.folders, a] })}
                />
              ))}
              {albums.length ? (
                <GhostButton title="Concluir seleção" onPress={() => show([])} />
              ) : null}
              {visible.slice(0, limit).map((f) => (
                <View
                  style={{ ...row, minHeight: 44, borderTopWidth: 1, borderColor: colors.line }}
                  key={f.id}
                >
                  <Ionicons name="folder-outline" size={20} color={colors.accent} />
                  <Text style={{ flex: 1, color: colors.ink }}>{f.name}</Text>
                  <GhostButton
                    title="Remover"
                    onPress={() => {
                      const folders = prefs.folders.filter((x) => x.id !== f.id)
                      update({ ...prefs, folders, active: prefs.active && folders.length > 0 })
                    }}
                  />
                </View>
              ))}

              {Math.max(choices.length, visible.length) > limit ? (
                <GhostButton title="Mostrar mais" onPress={() => more(limit + 8)} />
              ) : null}
              <Text style={muted}>
                As subpastas são incluídas. Remover da seleção ou apagar no aparelho mantém a cópia
                no Cais.
              </Text>
            </Card>
            <View style={{ gap: 8, paddingHorizontal: 8 }}>
              <Text style={heading}>Envio automático</Text>
              {Platform.OS !== 'web' ? (
                <View style={row}>
                  <Text style={{ color: colors.ink }}>Permitir dados móveis</Text>
                  <Switch
                    accessibilityLabel="Permitir dados móveis"
                    value={prefs.mobile}
                    onValueChange={(mobile) => update({ ...prefs, mobile })}
                  />
                </View>
              ) : null}
              <Text style={muted}>
                {Platform.OS !== 'web'
                  ? 'O sistema decide quando executar em segundo plano. Permita acesso aos álbuns. Após forçar o encerramento, reabra o Cais.'
                  : isWindowsDesktop
                    ? 'Mantenha o Cais aberto ou minimizado.'
                    : 'Mantenha esta aba aberta e a permissão de leitura. A rede é gerenciada pelo navegador.'}
              </Text>
              {Platform.OS !== 'web' && !registered ? (
                <Notice
                  tone="warning"
                  text="Agendamento indisponível. Abra o Cais para verificar os álbuns e confira as restrições de bateria."
                />
              ) : null}
            </View>
          </View>
        </View>
      )}
    </View>
  )
}
