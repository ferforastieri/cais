import { ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native'
import { Pill, SectionHeader, SectionTitle } from '../components/ui'
import { spacing } from '../theme'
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
  onOpenInbox,
  onShareInbox,
  onSaveDownloads,
  onRemoveInbox,
}: Props) {
  const { width } = useWindowDimensions()
  const desktop = width >= 1000
  const currentName = devices.find((device) => device.current)?.name ?? config.deviceName

  return (
    <View style={styles.root}>
      <SectionHeader title="Transferir" icon="swap-horizontal-outline" />
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.topRow}>
          <SectionTitle title="Enviar" icon="paper-plane-outline" />
          <Pill label={`Este aparelho · ${currentName}`} icon="phone-portrait-outline" />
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
          <View style={[styles.column, styles.inboxColumn]}>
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
    </View>
  )
}

function makeStyles() {
  return StyleSheet.create({
    root: { flex: 1 },
    content: { paddingHorizontal: spacing.md, paddingBottom: 120, gap: spacing.sm },
    topRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: spacing.xs,
    },
    columns: { gap: spacing.lg },
    columnsDesktop: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.lg },
    column: { minWidth: 0 },
    sendColumn: { flex: 1.15 },
    inboxColumn: { flex: 0.85 },
  })
}

const styles = makeStyles()
