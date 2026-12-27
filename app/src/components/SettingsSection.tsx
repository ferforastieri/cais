import { Ionicons } from '@expo/vector-icons'
import { Image } from 'expo-image'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  addRootSetting,
  changeUserPassword,
  checkHealth,
  createUser,
  deleteUser,
  friendlyError,
  getRootSettings,
  listUsers,
  removeRootSetting,
  type Device,
  type ManagedUser,
  type RootSetting,
  type UpdateStatus,
} from '../api'
import {
  clearCloudflareAccess,
  loadCloudflareAccess,
  sameOrigin,
  saveCloudflareAccess,
} from '../cloudflareAccess'
import { useAppTheme } from '../ThemeProvider'
import { pickWallpaperImage } from '../wallpaper'
import { formatRelative } from '../format'
import { initials } from '../fileMeta'
import { updateStatusLabel } from '../updateStatus'
import { radii, spacing, fonts, type AppColors } from '../theme'
import {
  Card,
  Divider,
  Field,
  GhostButton,
  ModalPanel,
  Notice,
  PasswordField,
  Pill,
  PrimaryButton,
  SectionTitle,
} from './ui'
import type { AuthConfig } from '../types'

type Props = {
  config: AuthConfig
  currentDevice: Device | null
  desktop: boolean
  pushMessage: string | null
  pushBusy: boolean
  onEnablePush: () => void
  onRootsChanged: () => void | Promise<void>
  onRenameDevice: (name: string) => Promise<void>
  onLogout: () => void
  onUsersChanged: () => void
  updateStatus: UpdateStatus | null
  updateLoaded: boolean
}

function platformText(platform: string): string {
  if (platform === 'android') return 'Android'
  if (platform === 'ios') return 'iOS'
  if (platform === 'web') return 'Navegador'
  return platform
}

function userDevicesText(devices: ManagedUser['devices']): string {
  if (devices.length === 0) return 'Sem aparelho conectado'
  if (devices.length === 1) {
    const device = devices[0]!
    return `${device.name} · ${platformText(device.platform)} · visto ${formatRelative(device.last_seen_ms)}`
  }
  return `${devices.length} aparelhos · ${devices.map((device) => device.name).join(', ')}`
}

export function SettingsSection({
  config,
  currentDevice,
  desktop,
  pushMessage,
  pushBusy,
  onEnablePush,
  onRootsChanged,
  onRenameDevice,
  onLogout,
  onUsersChanged,
  updateStatus,
  updateLoaded,
}: Props) {
  const { colors, wallpaper, setWallpaper } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const isAdmin = config.role === 'admin'
  const pushEnabled = Boolean(currentDevice?.push_enabled)

  const [roots, setRoots] = useState<RootSetting[]>([])
  const [loadingRoots, setLoadingRoots] = useState(true)
  const [rootsBusy, setRootsBusy] = useState(false)
  const [rootFailure, setRootFailure] = useState<string | null>(null)
  const [rootName, setRootName] = useState('')
  const [rootPath, setRootPath] = useState('')
  const [wallpaperBusy, setWallpaperBusy] = useState(false)
  const [wallpaperError, setWallpaperError] = useState<string | null>(null)

  const [users, setUsers] = useState<ManagedUser[]>([])
  const [usersLoading, setUsersLoading] = useState(true)
  const [usersBusy, setUsersBusy] = useState(false)
  const [usersError, setUsersError] = useState<string | null>(null)
  const [usersFeedback, setUsersFeedback] = useState<string | null>(null)

  const [createOpen, setCreateOpen] = useState(false)
  const [newUsername, setNewUsername] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [newPasswordConfirm, setNewPasswordConfirm] = useState('')
  const [createError, setCreateError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  const [passwordTarget, setPasswordTarget] = useState<ManagedUser | null>(null)
  const [targetPassword, setTargetPassword] = useState('')
  const [targetPasswordConfirm, setTargetPasswordConfirm] = useState('')
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [savingPassword, setSavingPassword] = useState(false)

  const [deleteTarget, setDeleteTarget] = useState<ManagedUser | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  const [renameOpen, setRenameOpen] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [logoutConfirm, setLogoutConfirm] = useState(false)

  const [hasAccessToken, setHasAccessToken] = useState(false)
  const [accessModalOpen, setAccessModalOpen] = useState(false)
  const [accessTokenInput, setAccessTokenInput] = useState('')
  const [accessError, setAccessError] = useState<string | null>(null)
  const [accessBusy, setAccessBusy] = useState<'save' | 'test' | null>(null)
  const [accessNotice, setAccessNotice] = useState<{
    tone: 'success' | 'error' | 'warning' | 'info'
    text: string
  } | null>(null)
  const [removeAccessOpen, setRemoveAccessOpen] = useState(false)
  const [removingAccess, setRemovingAccess] = useState(false)

  const loadAccessState = useCallback(async () => {
    if (Platform.OS === 'web') {
      setHasAccessToken(false)
      return
    }
    const access = await loadCloudflareAccess()
    setHasAccessToken(Boolean(access && sameOrigin(access.baseUrl, config.serverUrl)))
  }, [config.serverUrl])

  useEffect(() => {
    void loadAccessState()
  }, [loadAccessState])

  function openAccessModal() {
    setAccessTokenInput('')
    setAccessError(null)
    setAccessNotice(null)
    setAccessModalOpen(true)
  }

  async function handleSaveAccess() {
    if (accessBusy) return
    const token = accessTokenInput.trim()
    if (!token) {
      setAccessError('Informe o Token do Cloudflare Access.')
      return
    }
    setAccessBusy('save')
    setAccessError(null)
    setAccessNotice(null)
    try {
      await checkHealth(config.serverUrl, token)
      await saveCloudflareAccess({ baseUrl: config.serverUrl, token })
      setHasAccessToken(true)
      setAccessTokenInput('')
      setAccessModalOpen(false)
      setAccessNotice({
        tone: 'success',
        text: 'Token do Cloudflare Access salvo e aceito pelo servidor.',
      })
    } catch (error) {
      setAccessError(friendlyError(error, 'Não foi possível validar o token.'))
    } finally {
      setAccessBusy(null)
    }
  }

  async function handleTestAccess() {
    if (accessBusy) return
    setAccessBusy('test')
    setAccessNotice(null)
    try {
      const access = await loadCloudflareAccess()
      if (!access || !sameOrigin(access.baseUrl, config.serverUrl)) {
        throw new Error('Nenhum token do Cloudflare Access configurado para este servidor.')
      }
      await checkHealth(config.serverUrl, access.token)
      setAccessNotice({ tone: 'success', text: 'Cloudflare Access aceitou o token.' })
    } catch (error) {
      setAccessNotice({
        tone: 'error',
        text: friendlyError(error, 'Não foi possível testar o token.'),
      })
    } finally {
      setAccessBusy(null)
    }
  }

  async function confirmRemoveAccess() {
    if (removingAccess) return
    setRemovingAccess(true)
    try {
      await clearCloudflareAccess()
      setHasAccessToken(false)
      setAccessTokenInput('')
      setAccessModalOpen(false)
      setRemoveAccessOpen(false)
      setAccessNotice({ tone: 'success', text: 'Token do Cloudflare Access removido.' })
    } finally {
      setRemovingAccess(false)
    }
  }

  const loadRoots = useCallback(async () => {
    if (!isAdmin) {
      setLoadingRoots(false)
      return
    }
    try {
      const payload = await getRootSettings()
      setRoots(payload.roots)
      setRootFailure(null)
    } catch (error) {
      setRootFailure(friendlyError(error, 'não foi possível carregar as pastas permitidas'))
    } finally {
      setLoadingRoots(false)
    }
  }, [isAdmin])

  const loadUsers = useCallback(async () => {
    if (!isAdmin) {
      setUsersLoading(false)
      return
    }
    try {
      setUsers(await listUsers())
      setUsersError(null)
    } catch (error) {
      setUsersError(friendlyError(error, 'não foi possível carregar os usuários'))
    } finally {
      setUsersLoading(false)
    }
  }, [isAdmin])

  useEffect(() => {
    void loadRoots()
    void loadUsers()
  }, [loadRoots, loadUsers])

  useEffect(() => {
    if (!isAdmin) return
    const timer = setInterval(() => {
      void loadUsers()
    }, 10_000)
    return () => clearInterval(timer)
  }, [isAdmin, loadUsers])

  async function runRootAction(action: () => Promise<void>) {
    if (rootsBusy) return
    setRootsBusy(true)
    setRootFailure(null)
    try {
      await action()
      await onRootsChanged()
      await loadRoots()
    } catch (error) {
      setRootFailure(friendlyError(error, 'não foi possível salvar as pastas permitidas'))
    } finally {
      setRootsBusy(false)
    }
  }

  async function addRoot() {
    const target = rootPath.trim()
    if (!target) {
      setRootFailure('informe o caminho da pasta')
      return
    }
    await runRootAction(async () => {
      const payload = await addRootSetting({
        name: rootName.trim() || undefined,
        path: target,
      })
      setRoots(payload.roots)
      setRootName('')
      setRootPath('')
    })
  }

  async function changeWallpaper() {
    if (wallpaperBusy) return
    setWallpaperBusy(true)
    setWallpaperError(null)
    try {
      const uri = await pickWallpaperImage()
      if (!uri) return
      await setWallpaper(uri)
    } catch (failure) {
      setWallpaperError(friendlyError(failure, 'Não foi possível usar essa imagem como fundo.'))
    } finally {
      setWallpaperBusy(false)
    }
  }

  async function restoreDefaultWallpaper() {
    if (wallpaperBusy) return
    setWallpaperBusy(true)
    setWallpaperError(null)
    try {
      await setWallpaper(null)
    } catch (failure) {
      setWallpaperError(friendlyError(failure, 'Não foi possível restaurar o fundo padrão.'))
    } finally {
      setWallpaperBusy(false)
    }
  }

  function openCreateUser() {
    setNewUsername('')
    setNewPassword('')
    setNewPasswordConfirm('')
    setCreateError(null)
    setCreateOpen(true)
  }

  async function submitCreateUser() {
    const username = newUsername.trim()
    if (username.length < 3) {
      setCreateError('O usuário precisa ter entre 3 e 32 caracteres.')
      return
    }
    if (newPassword.length < 12) {
      setCreateError('A senha precisa ter pelo menos 12 caracteres.')
      return
    }
    if (newPassword !== newPasswordConfirm) {
      setCreateError('As duas senhas precisam ser iguais.')
      return
    }
    if (creating) return
    setCreating(true)
    setCreateError(null)
    try {
      const created = await createUser({ username, password: newPassword })
      setCreateOpen(false)
      setUsersFeedback(`Usuário ${created.username} criado.`)
      setUsersError(null)
      await loadUsers()
      onUsersChanged()
    } catch (failure) {
      setCreateError(friendlyError(failure, 'Não foi possível criar o usuário agora.'))
    } finally {
      setCreating(false)
    }
  }

  function openPasswordModal(user: ManagedUser) {
    setPasswordTarget(user)
    setTargetPassword('')
    setTargetPasswordConfirm('')
    setPasswordError(null)
  }

  async function submitPasswordChange() {
    if (!passwordTarget) return
    if (targetPassword.length < 12) {
      setPasswordError('A senha precisa ter pelo menos 12 caracteres.')
      return
    }
    if (targetPassword !== targetPasswordConfirm) {
      setPasswordError('As duas senhas precisam ser iguais.')
      return
    }
    if (savingPassword) return
    setSavingPassword(true)
    setPasswordError(null)
    try {
      await changeUserPassword(passwordTarget.id, targetPassword)
      setUsersFeedback(`Senha de ${passwordTarget.username} alterada.`)
      setPasswordTarget(null)
      setUsersError(null)
      await loadUsers()
      onUsersChanged()
    } catch (failure) {
      setPasswordError(friendlyError(failure, 'Não foi possível alterar a senha agora.'))
    } finally {
      setSavingPassword(false)
    }
  }

  async function confirmDeleteUser() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await deleteUser(deleteTarget.id)
      setUsersFeedback(`Usuário ${deleteTarget.username} excluído.`)
      setDeleteTarget(null)
      setUsersError(null)
      await loadUsers()
      onUsersChanged()
    } catch (failure) {
      setDeleteError(friendlyError(failure, 'Não foi possível excluir o usuário agora.'))
    } finally {
      setDeleting(false)
    }
  }

  function openRenameDevice() {
    setRenameValue(config.deviceName)
    setRenameError(null)
    setRenameOpen(true)
  }

  async function submitRenameDevice() {
    const name = renameValue.trim()
    if (!name) {
      setRenameError('Informe um nome para o aparelho.')
      return
    }
    if (name.length > 64) {
      setRenameError('O nome do aparelho precisa ter no máximo 64 caracteres.')
      return
    }
    if (/[/\\]/.test(name)) {
      setRenameError('O nome do aparelho não pode ter barras.')
      return
    }
    if (renaming) return
    if (name === config.deviceName) {
      setRenameOpen(false)
      return
    }
    setRenaming(true)
    setRenameError(null)
    try {
      await onRenameDevice(name)
      setRenameOpen(false)
    } catch (failure) {
      setRenameError(friendlyError(failure, 'Não foi possível salvar o nome do aparelho agora.'))
    } finally {
      setRenaming(false)
    }
  }

  return (
    <View style={styles.root}>
      <ScrollView
        testID="profile-scroll"
        style={styles.scroll}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
      >
        <Card style={{ gap: 12 }}>
          <View style={styles.profileHead}>
            <View style={[styles.avatar, { backgroundColor: colors.accentSoft }]}>
              <Text style={[styles.avatarText, { color: colors.accent }]}>
                {initials(config.username)}
              </Text>
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
              <Text style={[styles.profileName, { color: colors.ink }]} numberOfLines={1}>
                {config.username}
              </Text>
              <View style={styles.inlineRow}>
                <Pill
                  label={isAdmin ? 'Administrador' : 'Conta comum'}
                  tone={isAdmin ? 'accent' : 'neutral'}
                  icon={isAdmin ? 'shield-checkmark-outline' : 'person-outline'}
                />
                <Text style={[styles.helpText, { color: colors.muted }]} numberOfLines={1}>
                  {config.deviceName}
                </Text>
              </View>
            </View>
          </View>
          <Divider />
          <View style={styles.deviceInfoRow}>
            <Ionicons name="phone-portrait-outline" size={18} color={colors.accent} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={[styles.label, { color: colors.muted }]}>Aparelho</Text>
              <Text style={[styles.infoValue, { color: colors.ink }]} numberOfLines={2}>
                {config.deviceName}
              </Text>
            </View>
            <GhostButton
              title="Renomear"
              icon="pencil-outline"
              compact
              onPress={openRenameDevice}
            />
          </View>
        </Card>

        <View style={styles.block}>
          <SectionTitle title="Aparência" icon="color-palette-outline" />
          <Card style={{ gap: 12 }}>
            <Text style={[styles.cardTitle, { color: colors.ink }]}>Imagem de fundo</Text>
            <View style={styles.wallpaperRow}>
              <Image
                testID="wallpaper-preview"
                source={wallpaper ? { uri: wallpaper } : require('../../assets/nuvem.jpg')}
                style={[styles.wallpaperThumb, { borderColor: colors.line }]}
                contentFit="cover"
              />
              <View style={{ flex: 1, minWidth: 0, gap: 8 }}>
                <Text style={[styles.wallpaperStatus, { color: colors.ink }]}>
                  {wallpaper ? 'Imagem personalizada' : 'Imagem padrão Nuvem'}
                </Text>
                <View style={styles.wallpaperActions}>
                  <GhostButton
                    title={
                      wallpaperBusy
                        ? 'Preparando…'
                        : wallpaper
                          ? 'Trocar imagem'
                          : 'Escolher imagem'
                    }
                    icon="image-outline"
                    tone="accent"
                    compact
                    loading={wallpaperBusy}
                    disabled={wallpaperBusy}
                    onPress={() => void changeWallpaper()}
                  />
                  {wallpaper ? (
                    <GhostButton
                      title="Usar padrão"
                      icon="refresh-outline"
                      compact
                      disabled={wallpaperBusy}
                      onPress={() => void restoreDefaultWallpaper()}
                    />
                  ) : null}
                </View>
              </View>
            </View>
            {wallpaperError ? (
              <Notice text={wallpaperError} tone="error" icon="alert-circle-outline" />
            ) : null}
          </Card>
        </View>

        {isAdmin ? (
          <View style={styles.block}>
            <SectionTitle
              title="Usuários"
              icon="people-outline"
              right={
                <GhostButton
                  title="Novo usuário"
                  icon="add-circle-outline"
                  tone="accent"
                  compact
                  onPress={openCreateUser}
                />
              }
            />
            <Card style={{ gap: 12 }}>
              {usersError ? <Notice text={usersError} tone="error" /> : null}
              {usersFeedback ? (
                <Notice
                  text={usersFeedback}
                  tone="success"
                  icon="checkmark-circle-outline"
                />
              ) : null}
              {usersLoading ? (
                <Text style={[styles.helpText, { color: colors.muted }]}>
                  Carregando usuários…
                </Text>
              ) : users.length === 0 ? (
                <Notice text="Nenhum usuário encontrado." />
              ) : (
                users.map((user, index) => (
                  <View key={user.id}>
                    {index > 0 ? <Divider /> : null}
                    <View style={[styles.userRow, desktop && styles.userRowDesktop]}>
                      <View style={styles.userTop}>
                        <View style={[styles.userAvatar, { backgroundColor: colors.accentSoft }]}>
                          <Text style={[styles.userAvatarText, { color: colors.accent }]}>
                            {initials(user.username)}
                          </Text>
                        </View>
                        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                          <View style={styles.inlineRow}>
                            <Text style={[styles.userName, { color: colors.ink }]} numberOfLines={1}>
                              {user.username}
                            </Text>
                            {user.current ? <Pill label="você" tone="accent" /> : null}
                            <Pill
                              label={user.role === 'admin' ? 'Administrador' : 'Conta comum'}
                              tone={user.role === 'admin' ? 'accent' : 'neutral'}
                            />
                          </View>
                          <Text style={[styles.userDevice, { color: colors.muted }]} numberOfLines={2}>
                            {userDevicesText(user.devices)}
                          </Text>
                        </View>
                      </View>
                      <View style={styles.userActions}>
                        <GhostButton
                          title="Alterar senha"
                          icon="key-outline"
                          compact
                          onPress={() => openPasswordModal(user)}
                        />
                        {!user.current ? (
                          <GhostButton
                            title="Excluir"
                            icon="trash-outline"
                            tone="danger"
                            compact
                            onPress={() => {
                              setDeleteError(null)
                              setDeleteTarget(user)
                            }}
                          />
                        ) : null}
                      </View>
                    </View>
                  </View>
                ))
              )}
            </Card>
          </View>
        ) : null}

        {isAdmin ? (
          <View style={styles.block}>
            <SectionTitle title="Pastas permitidas" icon="folder-open-outline" />
            <Card style={{ gap: 12 }}>
              {rootFailure ? <Notice text={rootFailure} tone="error" /> : null}
              {loadingRoots ? (
                <Text style={[styles.helpText, { color: colors.muted }]}>
                  Carregando pastas permitidas…
                </Text>
              ) : roots.length === 0 ? (
                <Notice text="Nenhuma pasta permitida. Adicione um caminho abaixo, por exemplo / ou /home." />
              ) : (
                roots.map((root) => (
                  <View key={root.name} style={[styles.rootRow, { borderColor: colors.line }]}>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={[styles.rootName, { color: colors.ink }]}>{root.name}</Text>
                      <Text style={[styles.rootPath, { color: colors.muted }]} numberOfLines={1}>
                        {root.path}
                      </Text>
                    </View>
                    <View style={styles.rootActions}>
                      <GhostButton
                        title="Remover"
                        tone="danger"
                        compact
                        disabled={rootsBusy}
                        onPress={() =>
                          void runRootAction(async () => {
                            await removeRootSetting(root.name)
                            setRoots((previous) =>
                              previous.filter((item) => item.name !== root.name),
                            )
                          })
                        }
                      />
                    </View>
                  </View>
                ))
              )}
              <Divider />
              <Text style={[styles.cardTitle, { color: colors.ink }]}>Adicionar pasta</Text>
              <Field
                label="Nome"
                value={rootName}
                onChangeText={setRootName}
                placeholder="Ex.: Sistema"
                maxLength={64}
              />
              <Field
                label="Caminho da pasta"
                value={rootPath}
                onChangeText={setRootPath}
                placeholder="/ ou /home/usuario/Documentos"
                autoCapitalize="none"
                autoCorrect={false}
              />
              <PrimaryButton
                title={rootsBusy ? 'Salvando…' : 'Adicionar pasta'}
                icon="add-circle-outline"
                onPress={() => void addRoot()}
                loading={rootsBusy}
                disabled={!rootPath.trim()}
              />
            </Card>
          </View>
        ) : null}

        <View style={styles.block}>
          <SectionTitle title="Notificações" icon="notifications-outline" />
          <Card style={{ gap: 12 }}>
            <View style={styles.pushHeader}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.cardTitle, { color: colors.ink }]}>
                  Notificações de arquivos recebidos
                </Text>
              </View>
              <Pill
                label={pushEnabled ? 'Ativo' : 'Inativo'}
                tone={pushEnabled ? 'success' : 'neutral'}
              />
            </View>
            {pushMessage ? <Notice text={pushMessage} /> : null}
            {!pushEnabled ? (
              <PrimaryButton
                title={pushBusy ? 'Ativando…' : 'Ativar notificações'}
                icon="notifications-outline"
                onPress={onEnablePush}
                loading={pushBusy}
              />
            ) : null}
          </Card>
        </View>

        {isAdmin ? (
          <View style={styles.block}>
            <SectionTitle title="Atualizações" icon="cloud-download-outline" />
            <Card style={{ gap: 10 }}>
              {!updateLoaded ? (
                <Text style={[styles.helpText, { color: colors.muted }]}>
                  Lendo o estado da atualização…
                </Text>
              ) : !updateStatus ? (
                <Notice
                  tone="error"
                  text="Não foi possível ler o estado. O timer de atualização pode não estar instalado; rode `cais doctor` no servidor."
                />
              ) : (
                <>
                  {(
                    [
                      ['Versão atual', updateStatus.current_version],
                      [
                        'Situação',
                        updateStatus.enabled
                          ? updateStatusLabel(updateStatus.last_status)
                          : 'desativada no config',
                      ],
                      ['Versão disponível', updateStatus.available_version ?? 'n/d'],
                      ['Última checagem', formatMoment(updateStatus.last_check_ms)],
                      ['Última aplicação', formatMoment(updateStatus.last_apply_ms)],
                    ] as Array<[string, string]>
                  ).map(([label, value]) => (
                    <View key={label} style={styles.updateRow}>
                      <Text style={[styles.label, { color: colors.muted }]}>{label}</Text>
                      <Text style={[styles.updateValue, { color: colors.ink }]} selectable>
                        {value}
                      </Text>
                    </View>
                  ))}
                  {updateStatus.last_error ? (
                    <Notice text={updateStatus.last_error} tone="error" />
                  ) : null}
                </>
              )}
            </Card>
          </View>
        ) : null}

        {Platform.OS !== 'web' ? (
          <View style={styles.block}>
            <SectionTitle title="Cloudflare Access" icon="shield-checkmark-outline" />
            <Card style={{ gap: 12 }}>
              <View style={styles.accessHeader}>
                <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                  <Text style={[styles.cardTitle, { color: colors.ink }]}>Token de serviço</Text>
                  <Text style={[styles.helpText, { color: colors.muted }]}>
                    {hasAccessToken
                      ? 'Token guardado no cofre seguro deste aparelho para este servidor.'
                      : 'Sem token. Necessário apenas fora da rede local, quando o servidor está atrás do Cloudflare Access.'}
                  </Text>
                </View>
                <Pill
                  label={hasAccessToken ? 'Configurado' : 'Sem token'}
                  tone={hasAccessToken ? 'success' : 'neutral'}
                />
              </View>
              {accessNotice ? <Notice text={accessNotice.text} tone={accessNotice.tone} /> : null}
              <View style={styles.accessActions}>
                <GhostButton
                  title={accessBusy === 'test' ? 'Testando…' : 'Testar'}
                  icon="shield-checkmark-outline"
                  compact
                  loading={accessBusy === 'test'}
                  disabled={Boolean(accessBusy) || removingAccess || !hasAccessToken}
                  onPress={() => void handleTestAccess()}
                />
                <GhostButton
                  title={hasAccessToken ? 'Trocar token' : 'Configurar token'}
                  icon="key-outline"
                  compact
                  tone="accent"
                  disabled={Boolean(accessBusy) || removingAccess}
                  onPress={openAccessModal}
                />
                {hasAccessToken ? (
                  <GhostButton
                    title="Remover"
                    icon="trash-outline"
                    compact
                    tone="danger"
                    disabled={Boolean(accessBusy) || removingAccess}
                    onPress={() => setRemoveAccessOpen(true)}
                  />
                ) : null}
              </View>
              <Text style={[styles.helpText, { color: colors.muted }]}>
                O token só é enviado para este servidor. No navegador, o acesso ao Cloudflare é feito
                pelo login da página e nenhum token fica guardado.
              </Text>
            </Card>
          </View>
        ) : (
          <View style={styles.block}>
            <SectionTitle title="Cloudflare Access" icon="shield-checkmark-outline" />
            <Card style={{ gap: 8 }}>
              <Text style={[styles.helpText, { color: colors.muted }]}>
                No navegador, o acesso ao Cloudflare é feito pelo login da própria página. O Cais não
                guarda token do Access no navegador; a sessão fica no cookie do Cloudflare.
              </Text>
            </Card>
          </View>
        )}

        <View style={styles.block}>
          <SectionTitle title="Este aparelho" icon="log-out-outline" />
          <Card style={{ gap: 12 }}>
            <PrimaryButton
              title="Sair deste aparelho"
              icon="log-out-outline"
              tone="danger"
              onPress={() => setLogoutConfirm(true)}
            />
          </Card>
        </View>
      </ScrollView>

      <ModalPanel
        visible={createOpen}
        title="Novo usuário"
        subtitle="Conta comum, sem administração de pastas ou usuários"
        onClose={() => {
          if (!creating) setCreateOpen(false)
        }}
        compact
        footer={
          <>
            <GhostButton
              title="Cancelar"
              onPress={() => setCreateOpen(false)}
              disabled={creating}
            />
            <PrimaryButton
              title={creating ? 'Criando…' : 'Criar usuário'}
              icon="person-add-outline"
              compact
              loading={creating}
              disabled={!newUsername.trim() || !newPassword}
              onPress={() => void submitCreateUser()}
            />
          </>
        }
      >
        <Field
          label="Nome de usuário"
          value={newUsername}
          onChangeText={(value) => {
            setNewUsername(value)
            if (createError) setCreateError(null)
          }}
          placeholder="Ex.: maria"
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={32}
          autoFocus
        />
        <PasswordField
          label="Senha"
          value={newPassword}
          onChangeText={(value) => {
            setNewPassword(value)
            if (createError) setCreateError(null)
          }}
          placeholder="Mínimo de 12 caracteres"
          textContentType="newPassword"
        />
        <PasswordField
          label="Confirmar senha"
          value={newPasswordConfirm}
          onChangeText={(value) => {
            setNewPasswordConfirm(value)
            if (createError) setCreateError(null)
          }}
          placeholder="Repita a senha"
          textContentType="newPassword"
          onSubmitEditing={() => void submitCreateUser()}
        />
        {createError ? <Notice text={createError} tone="error" /> : null}
      </ModalPanel>

      <ModalPanel
        visible={Boolean(passwordTarget)}
        title={passwordTarget ? `Alterar senha de ${passwordTarget.username}` : 'Alterar senha'}
        subtitle={
          passwordTarget?.current
            ? 'Você continua conectado neste aparelho'
            : 'O usuário precisará entrar de novo com a nova senha'
        }
        onClose={() => {
          if (!savingPassword) setPasswordTarget(null)
        }}
        compact
        footer={
          <>
            <GhostButton
              title="Cancelar"
              onPress={() => setPasswordTarget(null)}
              disabled={savingPassword}
            />
            <PrimaryButton
              title={savingPassword ? 'Salvando…' : 'Salvar senha'}
              icon="checkmark-outline"
              compact
              loading={savingPassword}
              disabled={!targetPassword}
              onPress={() => void submitPasswordChange()}
            />
          </>
        }
      >
        <PasswordField
          label="Nova senha"
          value={targetPassword}
          onChangeText={(value) => {
            setTargetPassword(value)
            if (passwordError) setPasswordError(null)
          }}
          placeholder="Nova senha (mínimo 12)"
          textContentType="newPassword"
          autoFocus
        />
        <PasswordField
          label="Confirmar nova senha"
          value={targetPasswordConfirm}
          onChangeText={(value) => {
            setTargetPasswordConfirm(value)
            if (passwordError) setPasswordError(null)
          }}
          placeholder="Repita a nova senha"
          textContentType="newPassword"
          onSubmitEditing={() => void submitPasswordChange()}
        />
        {passwordError ? <Notice text={passwordError} tone="error" /> : null}
      </ModalPanel>

      <ModalPanel
        visible={Boolean(deleteTarget)}
        title="Excluir usuário?"
        subtitle={deleteTarget?.username}
        onClose={() => {
          if (!deleting) setDeleteTarget(null)
        }}
        compact
        footer={
          <>
            <GhostButton
              title="Cancelar"
              onPress={() => setDeleteTarget(null)}
              disabled={deleting}
            />
            <PrimaryButton
              title={deleting ? 'Excluindo…' : 'Excluir usuário'}
              icon="trash-outline"
              tone="danger"
              compact
              loading={deleting}
              onPress={() => void confirmDeleteUser()}
            />
          </>
        }
      >
        <Notice
          tone="warning"
          icon="warning-outline"
          text={`${deleteTarget?.username ?? 'Este usuário'} perde o acesso e os aparelhos são desconectados. Os arquivos do servidor não são apagados.`}
        />
        {deleteError ? <Notice text={deleteError} tone="error" /> : null}
      </ModalPanel>

      <ModalPanel
        visible={renameOpen}
        title="Nome do aparelho"
        subtitle="Como este aparelho aparece nos envios"
        onClose={() => {
          if (!renaming) setRenameOpen(false)
        }}
        compact
        footer={
          <>
            <GhostButton
              title="Cancelar"
              onPress={() => setRenameOpen(false)}
              disabled={renaming}
            />
            <PrimaryButton
              title={renaming ? 'Salvando…' : 'Salvar nome'}
              icon="checkmark-outline"
              compact
              loading={renaming}
              disabled={!renameValue.trim()}
              onPress={() => void submitRenameDevice()}
            />
          </>
        }
      >
        <Field
          label="Nome deste aparelho"
          value={renameValue}
          onChangeText={(value) => {
            setRenameValue(value)
            if (renameError) setRenameError(null)
          }}
          placeholder="Ex.: Notebook do trabalho"
          maxLength={64}
          autoFocus
          error={renameError}
          onSubmitEditing={() => void submitRenameDevice()}
        />
      </ModalPanel>

      <ModalPanel
        visible={accessModalOpen}
        title="Cloudflare Access"
        subtitle="Token de serviço"
        onClose={() => {
          if (!accessBusy) setAccessModalOpen(false)
        }}
        compact
        footer={
          <>
            <GhostButton
              title="Cancelar"
              onPress={() => setAccessModalOpen(false)}
              disabled={Boolean(accessBusy)}
            />
            <PrimaryButton
              title={accessBusy === 'save' ? 'Testando…' : 'Salvar e testar'}
              icon="shield-checkmark-outline"
              compact
              loading={accessBusy === 'save'}
              disabled={Boolean(accessBusy) || !accessTokenInput.trim()}
              onPress={() => void handleSaveAccess()}
            />
          </>
        }
      >
        <Text style={[styles.helpText, { color: colors.muted }]}>
          Cole as duas linhas do Service Token, com CF-Access-Client-Id e CF-Access-Client-Secret, ou
          o par client-id:client-secret. O valor fica no cofre seguro do aparelho e só é enviado
          para este servidor.
        </Text>
        <Field
          label="Token do Cloudflare Access"
          placeholder="CF-Access-Client-Id: ..."
          value={accessTokenInput}
          onChangeText={(value) => {
            setAccessTokenInput(value)
            if (accessError) setAccessError(null)
          }}
          multiline
          numberOfLines={3}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          editable={!accessBusy}
          error={accessError}
          style={{ marginTop: 4 }}
        />
      </ModalPanel>

      <ModalPanel
        visible={removeAccessOpen}
        title="Remover token?"
        subtitle="Cloudflare Access"
        onClose={() => {
          if (!removingAccess) setRemoveAccessOpen(false)
        }}
        compact
        footer={
          <>
            <GhostButton
              title="Cancelar"
              onPress={() => setRemoveAccessOpen(false)}
              disabled={removingAccess}
            />
            <PrimaryButton
              title={removingAccess ? 'Removendo…' : 'Remover token'}
              icon="trash-outline"
              tone="danger"
              compact
              loading={removingAccess}
              onPress={() => void confirmRemoveAccess()}
            />
          </>
        }
      >
        <Notice
          tone="warning"
          icon="warning-outline"
          text="Sem o token, o app deixa de acessar este servidor fora da rede local quando ele está protegido pelo Cloudflare Access. Dentro da LAN o acesso continua."
        />
      </ModalPanel>

      <ModalPanel
        visible={logoutConfirm}
        title="Sair deste aparelho?"
        onClose={() => setLogoutConfirm(false)}
        compact
        footer={
          <>
            <GhostButton title="Cancelar" onPress={() => setLogoutConfirm(false)} />
            <PrimaryButton
              title="Sair"
              icon="log-out-outline"
              tone="danger"
              compact
              onPress={() => {
                setLogoutConfirm(false)
                onLogout()
              }}
            />
          </>
        }
      >
        <Notice
          icon="phone-portrait-outline"
          text="O aparelho deixa de receber envios. Os arquivos já baixados continuam no aparelho."
        />
      </ModalPanel>
    </View>
  )
}

function formatMoment(milliseconds: number): string {
  if (!milliseconds) return 'nunca'
  return new Date(milliseconds).toLocaleString('pt-BR')
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    scroll: { flex: 1, borderRadius: radii.lg, overflow: 'hidden' },
    content: {
      paddingHorizontal: spacing.md,
      paddingTop: spacing.md,
      paddingBottom: spacing.md,
      gap: 20,
      width: '100%',
    },
    block: { gap: 6 },
    cardTitle: { fontSize: 14, fontFamily: fonts.extraBold },
    helpText: { fontSize: 12.5, lineHeight: 18 },
    profileHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    avatar: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
    avatarText: { fontSize: 16, fontFamily: fonts.extraBold },
    profileName: { fontSize: 18, fontFamily: fonts.extraBold },
    inlineRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
    deviceInfoRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    label: { fontSize: 11.5, fontFamily: fonts.bold, letterSpacing: 0.3 },
    infoValue: { fontSize: 14, marginTop: 2, lineHeight: 19 },
    userRow: { gap: 8, paddingTop: 4 },
    userRowDesktop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    userTop: { flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 },
    userAvatar: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
    userAvatarText: { fontSize: 12, fontFamily: fonts.extraBold },
    userName: { fontSize: 14.5, fontFamily: fonts.extraBold },
    userDevice: { fontSize: 12 },
    userActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 4, flexShrink: 0 },
    rootRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 8,
      borderBottomWidth: 1,
      paddingBottom: 10,
    },
    rootName: { fontSize: 14, fontFamily: fonts.extraBold },
    rootPath: { fontSize: 12, fontFamily: 'monospace', marginTop: 2 },
    rootActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
    wallpaperRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    wallpaperThumb: { width: 92, height: 58, borderRadius: 12, borderWidth: 1 },
    wallpaperStatus: { fontSize: 13, fontFamily: fonts.bold },
    wallpaperActions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 4,
    },
    pushHeader: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
    accessHeader: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
    accessActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
    updateRow: { gap: 2, paddingBottom: 8, borderBottomWidth: 1, borderBottomColor: colors.line },
    updateValue: { fontSize: 14, fontFamily: 'monospace' },
  })
}
