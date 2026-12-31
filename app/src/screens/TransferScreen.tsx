import { useEffect, useMemo, useRef, useState } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import type { HostInstance } from 'react-native'
import { control, radii, spacing, fonts, type AppColors } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import type { DownloadFeedback, LocalInboxItem, OutboxJob, ShareFile, Transfer, TransferTarget } from '../types'
import { attachTreeDropTarget, type TreeFileDragPayload } from '../webDrag'
import { SendPanel } from './SendScreen'
import type { ReceivedBatch, ReceivedDownload } from '../types'
import { TransferHistoryPanel } from './TransferHistory'

type Props = {
  targets: TransferTarget[]
  jobs: OutboxJob[]
  transfers: Transfer[]
  draftFiles: ShareFile[]
  targetUserId: number | null
  picking: boolean
  sending: boolean
  sendError: string | null
  inboxItems: LocalInboxItem[]
  inboxSyncing: boolean
  inboxError: string | null
  transfersError: string | null
  transferHistoryComplete: boolean
  desktop: boolean
  currentUsername: string
  onSelectTarget: (id: number) => void
  onPickFiles: () => void
  onRemoveFile: (id: string) => void
  onSend: () => void
  onCancelJob: (id: string) => void
  onRetryJob: (id: string) => void
  getDownloadFeedback: (id: string) => DownloadFeedback | undefined
  onDownloadTransfer: (transfer: Transfer) => void
  onShareTransfer: (transfer: Transfer) => void
  onOpenTransfer: (transfer: Transfer) => void
  receivedBatch: ReceivedBatch | null
  onDownloadDay: (day: string, items: ReceivedDownload[], retry: boolean) => void
  onCancelDay: () => void
  onDownloadInbox: (item: LocalInboxItem) => void
  onOpenInbox: (item: LocalInboxItem) => void
  onShareInbox: (item: LocalInboxItem) => void
  onDropTreeFile: (file: TreeFileDragPayload) => void
}

export function TransferScreen({
  targets,
  jobs,
  transfers,
  draftFiles,
  targetUserId,
  picking,
  sending,
  sendError,
  inboxItems,
  inboxSyncing,
  inboxError,
  transfersError,
  transferHistoryComplete,
  desktop,
  currentUsername,
  onSelectTarget,
  onPickFiles,
  onRemoveFile,
  onSend,
  onCancelJob,
  onRetryJob,
  getDownloadFeedback,
  onDownloadTransfer,
  onShareTransfer,
  onOpenTransfer,
  receivedBatch,
  onDownloadDay,
  onCancelDay,
  onDownloadInbox,
  onOpenInbox,
  onShareInbox,
  onDropTreeFile,
}: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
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

  return (
    <View ref={dropRef} testID="transfer-drop-zone" style={styles.root}>
      <ScrollView
        testID="transfer-scroll"
        style={styles.scroll}
        contentContainerStyle={[styles.content, desktop && styles.contentDesktop]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <View style={[styles.columns, desktop && styles.columnsDesktop]}>
          <View style={[styles.column, desktop && styles.sendColumn]}>
            <SendPanel
              targets={targets}
              jobs={jobs}
              draftFiles={draftFiles}
              targetUserId={targetUserId}
              picking={picking}
              sending={sending}
              sendError={sendError}
              onSelectTarget={onSelectTarget}
              onPickFiles={onPickFiles}
              onRemoveFile={onRemoveFile}
              onSend={onSend}
              onCancelJob={onCancelJob}
            />
          </View>
          <View
            testID="transfer-history-column"
            style={[
              styles.historyCard,
              desktop && styles.historyCardDesktop,
              { backgroundColor: colors.panel + 'f2', borderColor: colors.line },
              desktop && styles.historyColumn,
            ]}
          >
            <View style={styles.historyHeader}>
              <Text style={[styles.historyTitle, { color: colors.ink }]}>Histórico</Text>
              <View style={[styles.historyBadge, { backgroundColor: colors.accentSoft }]}>
                <Ionicons name="time-outline" size={18} color={colors.accent} />
              </View>
            </View>
            <TransferHistoryPanel
              desktop={desktop}
              currentUsername={currentUsername}
              jobs={jobs}
              transfers={transfers}
              inboxItems={inboxItems}
              inboxSyncing={inboxSyncing}
              inboxError={inboxError}
              transfersError={transfersError}
              transferHistoryComplete={transferHistoryComplete}
              onRetryJob={onRetryJob}
              getDownloadFeedback={getDownloadFeedback}
              onDownloadTransfer={onDownloadTransfer}
              onShareTransfer={onShareTransfer}
              onOpenTransfer={onOpenTransfer}
              receivedBatch={receivedBatch}
              onDownloadDay={onDownloadDay}
              onCancelDay={onCancelDay}
              onDownloadInbox={onDownloadInbox}
              onOpenInbox={onOpenInbox}
              onShareInbox={onShareInbox}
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

    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    scroll: { flex: 1, borderRadius: radii.lg, overflow: 'hidden' },
    content: {
      paddingHorizontal: 12,
      paddingTop: 4,
      paddingBottom: 4,
      gap: 10,
    },
    contentDesktop: {
      paddingHorizontal: 0,
      paddingTop: 0,
      paddingBottom: spacing.xl,
    },
    columns: { gap: 14 },
    columnsDesktop: { flexDirection: 'row', alignItems: 'flex-start', gap: 20 },
    column: { minWidth: 0, gap: 14 },
    sendColumn: { flex: 1.1 },
    historyColumn: { flex: 1.15 },
    historyCard: {
      minWidth: 0,
      borderWidth: 1,
      borderRadius: radii.lg,
      padding: spacing.md,
      gap: 12,
    },
    historyCardDesktop: { padding: 12, gap: 10 },
    historyHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    historyTitle: { flex: 1, fontSize: 16, fontFamily: fonts.extraBold, letterSpacing: -0.2 },
    historyBadge: {
      width: control.height,
      height: control.height,
      borderRadius: control.radius,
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
  })
}
