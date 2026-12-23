import { useMemo, useState } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native'
import {
  Field,
  GhostButton,
  ModalPanel,
  PrimaryButton,
  SectionHeader,
  SectionTitle,
} from '../components/ui'
import { friendlyError } from '../api'
import { fonts, radii, spacing, type AppColors } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import type { AuthConfig, Device, LocalInboxItem, OutboxJob, ShareFile, Transfer } from '../types'
import { InboxPanel } from './InboxScreen'
import { SendPanel } from './SendScreen'

type Props = {
  config: AuthConfig
  devices: Device[]
  jobs: OutboxJob[]
  transfers: Transfer[]
  draftFiles: ShareFile[]
  targetId: string | null
  picking: boolean
  sending: boolean
  sendError: string | null
  inboxItems: LocalInboxItem[]
  inboxPending: Transfer[]
  inboxSyncing: boolean
  inboxError: string | null
  onSelectTarget: (id: string) => void
  onPickFiles: () => void
  onRemoveFile: (id: string) => void
  onSend: () => void
  onCancelJob: (id: string) => void
  onRetryJob: (id: string) => void
  onRename: (name: string) => Promise<void>
  onOpenInbox: (item: LocalInboxItem) => void
  onShareInbox: (item: LocalInboxItem) => void
  onSaveDownloads: (item: LocalInboxItem) => void
  onRemoveInbox: (item: LocalInboxItem) => void
}

export function TransferScreen({
  config,
  devices,
  jobs,
  transfers,
  draftFiles,
  targetId,
  picking,
  sending,
  sendError,
  inboxItems,
  inboxPending,
  inboxSyncing,
  inboxError,
  onSelectTarget,
  onPickFiles,
  onRemoveFile,
  onSend,
  onCancelJob,
  onRetryJob,
  onRename,
  onOpenInbox,
  onShareInbox,
  onSaveDownloads,
  onRemoveInbox,
}: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const { width } = useWindowDimensions()
  const desktop = width >= 1000
  const currentName = devices.find((device) => device.current)?.name ?? config.deviceName
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)

  function openRename() {
    setRenameValue(currentName)
    setRenameError(null)
    setRenameOpen(true)
  }

  function closeRename() {
    if (renaming) return
    setRenameOpen(false)
    setRenameError(null)
  }

  async function submitRename() {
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
    if (renaming || name === currentName) {
      if (name === currentName) setRenameOpen(false)
      return
    }
    setRenaming(true)
    setRenameError(null)
    try {
      await onRename(name)
      setRenameOpen(false)
    } catch (failure) {
      setRenameError(friendlyError(failure, 'Não foi possível salvar o nome do aparelho agora.'))
    } finally {
      setRenaming(false)
    }
  }

  return (
    <View style={styles.root}>
      <SectionHeader title="Transferir" icon="swap-horizontal-outline" />
      <ScrollView
        contentContainerStyle={[styles.content, desktop && styles.contentDesktop]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View
          style={[
            styles.topBar,
            { backgroundColor: colors.panel, borderColor: colors.line },
          ]}
        >
          <View style={styles.topTitle}>
            <View style={[styles.topIcon, { backgroundColor: colors.accentSoft }]}>
              <Ionicons name="paper-plane-outline" size={17} color={colors.accent} />
            </View>
            <Text style={[styles.topTitleText, { color: colors.ink }]}>Enviar</Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Alterar nome do aparelho: ${currentName}`}
            onPress={openRename}
            style={({ pressed }) => [
              styles.deviceChip,
              {
                backgroundColor: colors.panel2,
                borderColor: colors.line,
                opacity: pressed ? 0.72 : 1,
              },
            ]}
          >
            <Ionicons name="phone-portrait-outline" size={15} color={colors.accent} />
            <View style={styles.deviceChipText}>
              <Text style={[styles.deviceCaption, { color: colors.muted }]} numberOfLines={1}>
                Este aparelho
              </Text>
              <Text style={[styles.deviceName, { color: colors.ink }]} numberOfLines={1}>
                {currentName}
              </Text>
            </View>
            <Ionicons name="pencil-outline" size={14} color={colors.muted} />
          </Pressable>
        </View>

        <View style={[styles.columns, desktop && styles.columnsDesktop]}>
          <View style={[styles.column, styles.sendColumn]}>
            <SendPanel
              devices={devices}
              jobs={jobs}
              transfers={transfers}
              draftFiles={draftFiles}
              targetId={targetId}
              picking={picking}
              sending={sending}
              sendError={sendError}
              onSelectTarget={onSelectTarget}
              onPickFiles={onPickFiles}
              onRemoveFile={onRemoveFile}
              onSend={onSend}
              onCancelJob={onCancelJob}
              onRetryJob={onRetryJob}
            />
          </View>
          <View
            style={[
              styles.column,
              styles.inboxColumn,
              desktop && styles.inboxColumnDesktop,
              desktop && { borderLeftColor: colors.line },
            ]}
          >
            <SectionTitle title="Recebidos" icon="file-tray-outline" />
            <InboxPanel
              items={inboxItems}
              pending={inboxPending}
              syncing={inboxSyncing}
              error={inboxError}
              onOpen={onOpenInbox}
              onShare={onShareInbox}
              onSaveDownloads={onSaveDownloads}
              onRemove={onRemoveInbox}
            />
          </View>
        </View>
      </ScrollView>

      <ModalPanel
        visible={renameOpen}
        title="Nome do aparelho"
        subtitle="Como este aparelho aparece nos envios"
        onClose={closeRename}
        footer={
          <>
            <GhostButton title="Cancelar" onPress={closeRename} disabled={renaming} />
            <PrimaryButton
              title={renaming ? 'Salvando…' : 'Salvar nome'}
              icon="checkmark-outline"
              compact
              loading={renaming}
              disabled={!renameValue.trim()}
              onPress={() => void submitRename()}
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
          onSubmitEditing={() => void submitRename()}
        />
        <Text style={[styles.renameHint, { color: colors.muted }]}>
          Até 64 caracteres, sem barras. O novo nome aparece no topo desta tela.
        </Text>
      </ModalPanel>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    content: {
      paddingHorizontal: spacing.md,
      paddingTop: spacing.xs,
      paddingBottom: 120,
      gap: spacing.lg,
    },
    contentDesktop: { paddingBottom: spacing.xl, gap: spacing.xl },
    topBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      borderWidth: 1,
      borderRadius: radii.lg,
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    topTitle: { flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0 },
    topIcon: {
      width: 36,
      height: 36,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
    },
    topTitleText: { fontSize: 16, fontFamily: fonts.extraBold, letterSpacing: -0.2 },
    deviceChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      borderWidth: 1,
      borderRadius: radii.md,
      paddingHorizontal: 10,
      paddingVertical: 7,
      minWidth: 0,
      flexShrink: 1,
      maxWidth: '68%',
    },
    deviceChipText: { minWidth: 0, flexShrink: 1 },
    deviceCaption: { fontSize: 10, fontFamily: fonts.bold, letterSpacing: 0.4, textTransform: 'uppercase' },
    deviceName: { fontSize: 13.5, fontFamily: fonts.extraBold, marginTop: 1 },
    columns: { gap: 28 },
    columnsDesktop: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xl },
    column: { minWidth: 0 },
    sendColumn: { flex: 1.15 },
    inboxColumn: { flex: 0.85 },
    inboxColumnDesktop: { borderLeftWidth: 1, paddingLeft: spacing.xl },
    renameHint: { fontSize: 12, lineHeight: 17 },
  })
}
