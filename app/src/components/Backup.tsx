import { scheduled, observeSchedule } from '../background'
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react'
import { Ionicons } from '@expo/vector-icons'

import {
  useWindowDimensions,
  TextInput,
  Platform,
  Text,
  View,
  Switch,
} from 'react-native'
import { getJson } from '../api'
import {
  observe,
  onSelection,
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
import { Card, GhostButton, IconButton, Notice } from './ui'

export const BackupNavigation = createContext<() => void>(() => {})
export function BackupShortcut({ config }: { config: AuthConfig }) {
  const launch = useContext(BackupNavigation)
  const state = useSyncExternalStore(observe, () => snapshot(config))
  const [active, setActive] = useState(false)
  useEffect(() => {
    let revision = 0
    function refresh() {
      const current = ++revision
      void options(config).then(
        (prefs) => { if (current === revision) setActive(prefs.active) },
        () => { if (current === revision) setActive(false) },
      )
    }
    refresh()
    const unsubscribe = onSelection(refresh)
    return () => {
      revision++
      unsubscribe()
    }
  }, [config])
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
    <IconButton
      icon="cloud-upload-outline"
      label={'Backup automático, ' + status}
      color="white"
      onPress={launch}
    />
  )
}

export function Backup({ config, onBack }: { config: AuthConfig; onBack: () => void }) {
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
        padding: wide ? 16 : 8,
        gap: 10,
      }}
    >
      <View style={{ ...row, justifyContent: 'flex-start', minHeight: 48 }}>
        <GhostButton title="Voltar" icon="arrow-back-outline" onPress={onBack} />
        <Text accessibilityRole="header" style={[title, { flex: 1, fontSize: wide ? 26 : 18 }]}>
          Backup automático
        </Text>
      </View>
      {error ? <Notice tone="error" text={error} /> : null}
      <Text style={muted}>
        {Platform.OS === 'web'
          ? 'O Cais copia fotos e vídeos das pastas escolhidas neste dispositivo para o espaço privado da sua conta no servidor.'
          : 'O Cais copia fotos e vídeos dos álbuns escolhidos neste aparelho para o espaço privado da sua conta no servidor.'}
      </Text>
      {!supported ? (
        <Notice text="Use o aplicativo ou um navegador com seletor de pastas." />
      ) : !prefs ? (
        !error ? (
          <Text style={muted}>Consultando destino…</Text>
        ) : null
      ) : !available ? (
        <Notice
          text={config.role === 'admin'
            ? 'Destino indisponível. Confira no servidor do Cais se há um destino de backup configurado para sua conta, se o volume está montado e se o Cais pode gravar nele.'
            : 'Destino indisponível. Peça ao administrador do Cais que verifique o destino de backup da sua conta.'}
        />
      ) : (
        <View
          style={{
            flexDirection: wide ? 'row' : 'column',
            gap: 10,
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
                {issue ? (
                  <GhostButton
                    title={'Tentar de novo'}
                    disabled={state.running}
                    onPress={() => void syncBackup(config, true)}
                  />
                ) : null}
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
                  Escolha {Platform.OS === 'web' ? 'as pastas' : 'os álbuns'} em Selecionar e ative o backup.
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
