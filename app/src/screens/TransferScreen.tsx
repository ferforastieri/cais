import { useEffect, useMemo, useRef, useState } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import type { HostInstance } from 'react-native'
import {
  Field,
  GhostButton,
  IconButton,
  ModalPanel,
  PrimaryButton,
} from '../components/ui'
import { friendlyError } from '../api'
import { radii, spacing, fonts, type AppColors } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import type { AuthConfig, Device, LocalInboxItem, OutboxJob, ShareFile, Transfer } from '../types'
import { attachTreeDropTarget, type TreeFileDragPayload } from '../webDrag'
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
  desktop: boolean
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
  onDropTreeFile: (file: TreeFileDragPayload) => void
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
  desktop,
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
  onDropTreeFile,
}: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const currentName = devices.find((device) => device.current)?.name ?? config.deviceName
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const dropRef = useRef<HostInstance>(null)
  const dropCallback = useRef(onDropTreeFile)
  dropCallback.current = onDropTreeFile

  useEffect(() => {
    if (!desktop || Platform.OS !== 'web') return
    return attachTreeDropTarget(dropRef.current, {
      onActiveChange: setDragActive,
      onDrop: (payload) => dropCallback.current(payload),
    })
  }, [desktop])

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
    <View ref={dropRef} testID="transfer-drop-zone" style={styles.root}>
      <ScrollView
        contentContainerStyle={[styles.content, desktop && styles.contentDesktop]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.deviceRow}>
          <Text style={styles.deviceName} numberOfLines={1}>
            {`Este aparelho · ${currentName}`}
          </Text>
          <IconButton
            icon="pencil-outline"
            label={`Alterar nome do aparelho: ${currentName}`}
            color="white"
            onPress={openRename}
          />
        </View>
        <View style={[styles.columns, desktop && styles.columnsDesktop]}>
          <View style={[styles.column, desktop && styles.sendColumn]}>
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
            testID="transfer-inbox-column"
            style={[
              styles.inboxCard,
              { backgroundColor: colors.panel + 'f2', borderColor: colors.line },
              desktop && styles.inboxColumn,
            ]}
          >
            <View style={styles.inboxHeader}>
              <Text style={[styles.inboxTitle, { color: colors.ink }]}>Recebidos</Text>
              <View style={[styles.inboxBadge, { backgroundColor: colors.accentSoft }]}>
                <Ionicons name="file-tray-outline" size={18} color={colors.accent} />
              </View>
            </View>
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

      {dragActive ? (
        <View
          pointerEvents="none"
          testID="transfer-drop-overlay"
          style={[
            styles.dropOverlay,
            { borderColor: colors.accent, backgroundColor: colors.accentSoft },
          ]}
        >
          <Ionicons name="cloud-download-outline" size={30} color={colors.accent} />
          <Text style={[styles.dropTitle, { color: colors.accent }]}>
            Solte para adicionar à transferência
          </Text>
        </View>
      ) : null}

      <ModalPanel
        visible={renameOpen}
        title="Nome do aparelho"
        subtitle="Como este aparelho aparece nos envios"
        onClose={closeRename}
        compact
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
          Até 64 caracteres, sem barras. O novo nome aparece no topo desta tela e no seu perfil.
        </Text>
      </ModalPanel>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    content: {
      paddingHorizontal: 12,
      paddingTop: 4,
      paddingBottom: 120,
      gap: 10,
    },
    contentDesktop: {
      paddingHorizontal: 0,
      paddingTop: 0,
      paddingBottom: spacing.xl,
    },
    deviceRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      minHeight: 36,
      paddingLeft: 4,
    },
    deviceName: { flex: 1, fontSize: 13.5, fontFamily: fonts.extraBold, color: 'white' },
    columns: { gap: 14 },
    columnsDesktop: { flexDirection: 'row', alignItems: 'flex-start', gap: 20 },
    column: { minWidth: 0, gap: 14 },
    sendColumn: { flex: 1.1 },
    inboxColumn: { flex: 0.9 },
    inboxCard: {
      minWidth: 0,
      borderWidth: 1,
      borderRadius: radii.lg,
      padding: spacing.md,
      gap: 12,
    },
    inboxHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    inboxTitle: { flex: 1, fontSize: 16, fontFamily: fonts.extraBold, letterSpacing: -0.2 },
    inboxBadge: {
      width: 38,
      height: 38,
      borderRadius: 19,
      alignItems: 'center',
      justifyContent: 'center',
    },
    dropOverlay: {
      position: 'absolute',
      top: 8,
      right: 8,
      bottom: 8,
      left: 8,
      borderWidth: 2,
      borderStyle: 'dashed',
      borderRadius: radii.lg,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      zIndex: 20,
    },
    dropTitle: { fontSize: 15, fontFamily: fonts.extraBold, textAlign: 'center' },
    renameHint: { fontSize: 12, lineHeight: 17 },
  })
}
