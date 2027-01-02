import { ScrollView, StyleSheet, Text, View } from 'react-native'
import { radii, spacing, fonts } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import type { DownloadFeedback, LocalInboxItem, OutboxJob, ShareFile, Transfer, TransferTarget } from '../types'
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
}: Props) {
  const { colors } = useAppTheme()
  return (
    <ScrollView
      testID="transfer-scroll"
      style={styles.scroll}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
    >
      <View style={styles.section}>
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
      <View testID="transfer-history-column"
        style={[styles.section, styles.history, { borderColor: colors.line }]}>
        <Text style={[styles.historyTitle, { color: colors.ink }]}>Histórico</Text>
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
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, padding: spacing.md, gap: 14 },
  scroll: { flex: 1, borderRadius: radii.lg, overflow: 'hidden' },
  section: { minWidth: 0, gap: 10 },
  history: { borderTopWidth: 1, paddingTop: 12 },
  historyTitle: { fontSize: 16, fontFamily: fonts.extraBold, letterSpacing: -0.2 },
})
