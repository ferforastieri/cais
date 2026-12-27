import { useMemo } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { StyleSheet, Text, View } from 'react-native'
import { EmptyState, GhostButton, Notice, Pill, ProgressBar } from '../components/ui'
import { formatBytes, formatRelative } from '../format'
import { control, fonts, type AppColors } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import type { LocalInboxItem, OutboxJob, Transfer } from '../types'

type IconName = keyof typeof Ionicons.glyphMap

type Props = {
  desktop: boolean
  jobs: OutboxJob[]
  transfers: Transfer[]
  inboxItems: LocalInboxItem[]
  inboxPending: Transfer[]
  inboxSyncing: boolean
  inboxError: string | null
  transfersError: string | null
  onRetryJob: (id: string) => void
  onOpenInbox: (item: LocalInboxItem) => void
  onShareInbox: (item: LocalInboxItem) => void
  onSaveDownloads: (item: LocalInboxItem) => void
  onRemoveInbox: (item: LocalInboxItem) => void
}

type HistoryEntry =
  | { kind: 'job'; key: string; time: number; job: OutboxJob }
  | { kind: 'sent'; key: string; time: number; transfer: Transfer }
  | { kind: 'received'; key: string; time: number; item: LocalInboxItem }
  | { kind: 'pending'; key: string; time: number; transfer: Transfer }

const ACTIVE_JOB_STATUSES: OutboxJob['status'][] = ['queued', 'uploading', 'waiting']

function fileIcon(name: string, mime: string): IconName {
  const type = (mime || '').toLowerCase()
  if (type.startsWith('image/')) return 'image-outline'
  if (type.startsWith('video/')) return 'videocam-outline'
  if (type.startsWith('audio/')) return 'musical-notes-outline'
  if (type.includes('pdf')) return 'document-text-outline'
  const ext = name.toLowerCase().split('.').pop() || ''
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'svg', 'bmp'].includes(ext)) {
    return 'image-outline'
  }
  if (['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'].includes(ext)) return 'videocam-outline'
  if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return 'musical-notes-outline'
  if (['md', 'txt', 'json', 'csv', 'log', 'xml'].includes(ext)) {
    return 'document-text-outline'
  }
  return 'document-attach-outline'
}

function jobState(job: OutboxJob): {
  label: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
} {
  switch (job.status) {
    case 'completed':
      return { label: 'Enviado', tone: 'success' }
    case 'failed':
      return { label: 'Falhou', tone: 'danger' }
    case 'cancelled':
      return { label: 'Cancelado', tone: 'neutral' }
    case 'waiting':
      return { label: 'Aguardando', tone: 'warning' }
    default:
      return { label: job.status, tone: 'neutral' }
  }
}

function transferState(status: string): {
  label: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
} {
  switch (status) {
    case 'uploading':
      return { label: 'Enviando', tone: 'accent' }
    case 'ready':
      return { label: 'Aguardando', tone: 'warning' }
    case 'received':
      return { label: 'Entregue', tone: 'success' }
    case 'canceled':
      return { label: 'Cancelado', tone: 'neutral' }
    case 'expired':
      return { label: 'Expirado', tone: 'danger' }
    default:
      return { label: status, tone: 'neutral' }
  }
}

function pendingSince(transfer: Transfer): number {
  return transfer.updated_at_ms || transfer.created_at_ms || transfer.expires_at_ms
}

export function TransferHistoryPanel({
  desktop,
  jobs,
  transfers,
  inboxItems,
  inboxPending,
  inboxSyncing,
  inboxError,
  transfersError,
  onRetryJob,
  onOpenInbox,
  onShareInbox,
  onSaveDownloads,
  onRemoveInbox,
}: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const iconSize = desktop ? 17 : 19

  const entries = useMemo<HistoryEntry[]>(() => {
    const finishedJobs = jobs.filter((job) => !ACTIVE_JOB_STATUSES.includes(job.status))
    const jobIds = new Set(jobs.map((job) => job.id))
    const sentTransfers = transfers.filter(
      (transfer) => transfer.role === 'sent' && !jobIds.has(transfer.id),
    )
    const receivedIds = new Set(inboxItems.map((item) => item.transferId))
    const pending = inboxPending.filter((transfer) => !receivedIds.has(transfer.id))
    const merged: HistoryEntry[] = [
      ...finishedJobs.map((job) => ({
        kind: 'job' as const,
        key: `job-${job.id}`,
        time: job.completedAt ?? job.updatedAt ?? job.createdAt,
        job,
      })),
      ...sentTransfers.map((transfer) => ({
        kind: 'sent' as const,
        key: `sent-${transfer.id}`,
        time: transfer.updated_at_ms || transfer.created_at_ms,
        transfer,
      })),
      ...inboxItems.map((item) => ({
        kind: 'received' as const,
        key: `received-${item.transferId}`,
        time: item.receivedAtMs,
        item,
      })),
      ...pending.map((transfer) => ({
        kind: 'pending' as const,
        key: `pending-${transfer.id}`,
        time: pendingSince(transfer),
        transfer,
      })),
    ]
    return merged.sort((left, right) => right.time - left.time)
  }, [inboxItems, inboxPending, jobs, transfers])

  return (
    <View
      testID="transfer-history-list"
      style={[styles.content, desktop && styles.contentDesktop]}
    >
      {transfersError ? (
        <Notice
          tone="error"
          icon="cloud-offline-outline"
          text={`Histórico do servidor: ${transfersError}`}
        />
      ) : null}
      {inboxError ? (
        <Notice
          tone="error"
          icon="alert-circle-outline"
          text={`Recebidos: ${inboxError}`}
        />
      ) : null}
      {inboxSyncing ? (
        <Text style={[styles.syncing, { color: colors.muted }]}>Sincronizando recebidos…</Text>
      ) : null}

      {entries.length === 0 ? (
        <EmptyState
          icon="file-tray-outline"
          title="Nenhuma transferência ainda"
          description="Envios e arquivos recebidos aparecem aqui como histórico."
        />
      ) : (
        <View>
          {entries.map((entry, index) => {
            const borderStyle =
              index < entries.length - 1 ? { borderBottomWidth: 1, borderBottomColor: colors.line } : null
            if (entry.kind === 'job') {
              const { job } = entry
              const state = jobState(job)
              const when = job.completedAt ?? job.updatedAt ?? job.createdAt
              return (
                <View
                  key={entry.key}
                  testID={`history-row-${entry.key}`}
                  style={[styles.row, desktop && styles.rowDesktop, borderStyle]}
                >
                  <View
                    style={[
                      styles.fileBadge,
                      desktop && styles.fileBadgeDesktop,
                      { backgroundColor: colors.accentSoft },
                    ]}
                  >
                    <Ionicons
                      name={fileIcon(job.fileName, job.mimeType)}
                      size={iconSize}
                      color={colors.accent}
                    />
                  </View>
                  <View style={styles.main}>
                    <Text
                      style={[
                        styles.fileName,
                        desktop && styles.fileNameDesktop,
                        { color: colors.ink },
                      ]}
                      numberOfLines={1}
                    >
                      {job.fileName}
                    </Text>
                    <Text
                      style={[
                        styles.meta,
                        desktop && styles.metaDesktop,
                        { color: colors.muted },
                      ]}
                      numberOfLines={2}
                    >
                      para {job.targetName} · {formatBytes(job.size)} · {formatRelative(when)}
                    </Text>
                    {job.error ? (
                      <Text style={[styles.errorText, { color: colors.danger }]}>{job.error}</Text>
                    ) : null}
                  </View>
                  <View style={styles.side}>
                    <Pill label={state.label} tone={state.tone} />
                    {job.status === 'failed' || job.status === 'cancelled' ? (
                      <GhostButton
                        icon="arrow-undo-outline"
                        title="Tentar"
                        tone="accent"
                        compact
                        onPress={() => onRetryJob(job.id)}
                      />
                    ) : null}
                  </View>
                </View>
              )
            }
            if (entry.kind === 'sent') {
              const { transfer } = entry
              const state = transferState(transfer.status)
              return (
                <View
                  key={entry.key}
                  testID={`history-row-${entry.key}`}
                  style={[styles.row, desktop && styles.rowDesktop, borderStyle]}
                >
                  <View
                    style={[
                      styles.fileBadge,
                      desktop && styles.fileBadgeDesktop,
                      { backgroundColor: colors.accentSoft },
                    ]}
                  >
                    <Ionicons
                      name={fileIcon(transfer.file_name, transfer.mime_type)}
                      size={iconSize}
                      color={colors.accent}
                    />
                  </View>
                  <View style={styles.main}>
                    <Text
                      style={[
                        styles.fileName,
                        desktop && styles.fileNameDesktop,
                        { color: colors.ink },
                      ]}
                      numberOfLines={1}
                    >
                      {transfer.file_name}
                    </Text>
                    <Text
                      style={[
                        styles.meta,
                        desktop && styles.metaDesktop,
                        { color: colors.muted },
                      ]}
                      numberOfLines={2}
                    >
                      para {transfer.target_name} · {formatBytes(transfer.size)} ·{' '}
                      {formatRelative(transfer.updated_at_ms || transfer.created_at_ms)}
                    </Text>
                    {transfer.status === 'uploading' && transfer.size > 0 ? (
                      <View style={{ marginTop: 7 }}>
                        <ProgressBar value={transfer.offset / transfer.size} />
                      </View>
                    ) : null}
                    {transfer.status === 'expired' ? (
                      <Text style={[styles.errorText, { color: colors.danger }]}>
                        Expirou antes de ser recebido.
                      </Text>
                    ) : null}
                  </View>
                  <View style={styles.side}>
                    <Pill label={state.label} tone={state.tone} />
                  </View>
                </View>
              )
            }
            if (entry.kind === 'pending') {
              const { transfer } = entry
              return (
                <View
                  key={entry.key}
                  testID={`history-row-${entry.key}`}
                  style={[styles.row, desktop && styles.rowDesktop, borderStyle]}
                >
                  <View
                    style={[
                      styles.fileBadge,
                      desktop && styles.fileBadgeDesktop,
                      { backgroundColor: colors.accentSoft },
                    ]}
                  >
                    <Ionicons
                      name={fileIcon(transfer.file_name, transfer.mime_type)}
                      size={iconSize}
                      color={colors.accent}
                    />
                  </View>
                  <View style={styles.main}>
                    <Text
                      style={[
                        styles.fileName,
                        desktop && styles.fileNameDesktop,
                        { color: colors.ink },
                      ]}
                      numberOfLines={1}
                    >
                      {transfer.file_name}
                    </Text>
                    <Text
                      style={[
                        styles.meta,
                        desktop && styles.metaDesktop,
                        { color: colors.muted },
                      ]}
                      numberOfLines={2}
                    >
                      recebendo de {transfer.sender_name} · {formatBytes(transfer.size)} ·{' '}
                      {formatRelative(pendingSince(transfer))}
                    </Text>
                  </View>
                  <View style={styles.side}>
                    <Pill
                      label={inboxSyncing ? 'Baixando…' : 'Pendente'}
                      tone="accent"
                      icon="cloud-download-outline"
                    />
                  </View>
                </View>
              )
            }
            const { item } = entry
            return (
              <View
                key={entry.key}
                testID={`history-row-${entry.key}`}
                style={[
                  styles.receivedRow,
                  desktop && styles.receivedRowDesktop,
                  borderStyle,
                ]}
              >
                <View style={[styles.rowTop, desktop && styles.rowTopDesktop]}>
                  <View
                    style={[
                      styles.fileBadge,
                      desktop && styles.fileBadgeDesktop,
                      { backgroundColor: colors.accentSoft },
                    ]}
                  >
                    <Ionicons
                      name={fileIcon(item.fileName, item.mimeType)}
                      size={iconSize}
                      color={colors.accent}
                    />
                  </View>
                  <View style={styles.main}>
                    <Text
                      style={[
                        styles.fileName,
                        desktop && styles.fileNameDesktop,
                        { color: colors.ink },
                      ]}
                      numberOfLines={1}
                    >
                      {item.fileName}
                    </Text>
                    <Text
                      style={[
                        styles.meta,
                        desktop && styles.metaDesktop,
                        { color: colors.muted },
                      ]}
                      numberOfLines={2}
                    >
                      recebido de {item.senderName} · {formatBytes(item.size)} ·{' '}
                      {formatRelative(item.receivedAtMs)}
                    </Text>
                    {item.savedToDownloadsUri ? (
                      <View style={{ marginTop: 5, flexDirection: 'row' }}>
                        <Pill
                          label="Salvo em Downloads/Cais"
                          tone="success"
                          icon="checkmark-circle"
                        />
                      </View>
                    ) : null}
                  </View>
                  <View style={styles.side}>
                    <Pill label="Recebido" tone="success" icon="checkmark-circle-outline" />
                    <GhostButton
                      icon="trash-outline"
                      accessibilityLabel={`Remover ${item.fileName}`}
                      tone="danger"
                      compact
                      onPress={() => onRemoveInbox(item)}
                    />
                  </View>
                </View>
                <View
                  style={[
                    styles.actions,
                    desktop && styles.actionsDesktop,
                    { borderTopColor: colors.line },
                  ]}
                >
                  <GhostButton
                    title="Abrir"
                    icon="eye-outline"
                    tone="accent"
                    compact
                    onPress={() => onOpenInbox(item)}
                  />
                  <GhostButton
                    title="Compartilhar"
                    icon="share-social-outline"
                    compact
                    onPress={() => onShareInbox(item)}
                  />
                  <GhostButton
                    title="Downloads"
                    icon="download-outline"
                    compact
                    onPress={() => onSaveDownloads(item)}
                  />
                </View>
              </View>
            )
          })}
        </View>
      )}
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    content: { gap: 12 },
    contentDesktop: { gap: 10 },
    syncing: { fontSize: 11.5 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 11,
    },
    rowDesktop: { gap: 9, paddingVertical: 8 },
    receivedRow: { gap: 9, paddingVertical: 11 },
    receivedRowDesktop: { gap: 7, paddingVertical: 8 },
    rowTop: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    rowTopDesktop: { gap: 9 },
    main: { flex: 1, minWidth: 0 },
    fileBadge: {
      width: control.height,
      height: control.height,
      borderRadius: control.radius,
      alignItems: 'center',
      justifyContent: 'center',
    },
    fileBadgeDesktop: {
      width: control.height,
      height: control.height,
      borderRadius: control.radius,
    },
    fileName: { fontSize: 13.5, fontFamily: fonts.bold },
    fileNameDesktop: { fontSize: 13 },
    meta: { fontSize: 11.5, marginTop: 2, lineHeight: 16 },
    metaDesktop: { fontSize: 11, marginTop: 1, lineHeight: 15 },
    errorText: { fontSize: 11.5, marginTop: 3, lineHeight: 16, fontFamily: fonts.semiBold },
    side: { alignItems: 'flex-end', gap: 3, flexShrink: 0 },
    actions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 4,
      borderTopWidth: 1,
      paddingTop: 8,
      marginLeft: 48,
    },
    actionsDesktop: { paddingTop: 6, marginLeft: 43 },
  })
}
