import { StyleSheet, ScrollView, View } from 'react-native'
import { SectionHeader, SectionTitle } from '../components/ui'
import { spacing } from '../theme'
import type { AuthConfig, Device, LocalInboxItem, OutboxJob, ShareFile, Transfer } from '../types'
import { DevicesPanel } from './DevicesScreen'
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
  inboxItems: LocalInboxItem[]
  inboxPending: Transfer[]
  inboxSyncing: boolean
  inboxError: string | null
  pushMessage: string | null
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
  inboxItems,
  inboxPending,
  inboxSyncing,
  inboxError,
  pushMessage,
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
  return (
    <View style={styles.root}>
      <SectionHeader
        title="Transferir"
        subtitle="Envie, receba e gerencie seus aparelhos"
        icon="swap-horizontal-outline"
      />
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.group}>
          <View style={styles.groupHead}>
            <SectionTitle title="Enviar" icon="paper-plane-outline" />
          </View>
          <SendPanel
            devices={devices}
            jobs={jobs}
            transfers={transfers}
            draftFiles={draftFiles}
            targetId={targetId}
            picking={picking}
            sending={sending}
            onSelectTarget={onSelectTarget}
            onPickFiles={onPickFiles}
            onRemoveFile={onRemoveFile}
            onSend={onSend}
            onCancelJob={onCancelJob}
            onRetryJob={onRetryJob}
          />
        </View>
        <View style={styles.group}>
          <View style={styles.groupHead}>
            <SectionTitle title="Recebidos" icon="file-tray-outline" />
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
        <View style={styles.group}>
          <View style={styles.groupHead}>
            <SectionTitle title="Aparelhos" icon="phone-portrait-outline" />
          </View>
          <DevicesPanel
            config={config}
            devices={devices}
            onRename={onRename}
            onPushUnavailable={pushMessage}
          />
        </View>
      </ScrollView>
    </View>
  )
}

function makeStyles() {
  return StyleSheet.create({
    root: { flex: 1 },
    content: { paddingBottom: 120, gap: spacing.lg },
    group: { gap: spacing.xs },
    groupHead: { paddingHorizontal: spacing.md, paddingTop: spacing.sm },
  })
}

const styles = makeStyles()
