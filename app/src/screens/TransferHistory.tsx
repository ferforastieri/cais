import { useMemo } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { DownloadStatus, EmptyState, GhostButton, IconButton, Notice, Pill, ProgressBar } from '../components/ui'
import { formatBytes, formatRelative } from '../format'
import { control, fonts, type AppColors } from '../theme'
import { isWindowsDesktop } from '../desktop'
import { useAppTheme } from '../ThemeProvider'
import type { DownloadFeedback, LocalInboxItem, OutboxJob, ReceivedBatch, ReceivedDownload, Transfer } from '../types'

type IconName = keyof typeof Ionicons.glyphMap

type Props = {
  desktop: boolean
  currentUsername: string
  jobs: OutboxJob[]
  transfers: Transfer[]
  inboxItems: LocalInboxItem[]
  inboxSyncing: boolean
  inboxError: string | null
  transfersError: string | null
  transferHistoryComplete: boolean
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

type HistoryEntry =
  | { kind: 'day'; key: string; time: number; downloads: ReceivedDownload[] }
  | { kind: 'job'; key: string; time: number; job: OutboxJob }
  | { kind: 'sent'; key: string; time: number; transfer: Transfer }
  | { kind: 'received'; key: string; time: number; transfer: Transfer; item: LocalInboxItem | null }
  | { kind: 'local'; key: string; time: number; item: LocalInboxItem }

const ACTIVE_JOB_STATUSES: OutboxJob['status'][] = ['queued', 'uploading', 'waiting']

function fileIcon(name: string, mime: string): IconName {
  const type = (mime || '').toLowerCase()
  if (type.startsWith('image/')) return 'image-outline'
  if (type.startsWith('video/')) return 'videocam-outline'
  if (type.startsWith('audio/')) return 'musical-notes-outline'
  if (type.includes('pdf')) return 'document-text-outline'
  const ext = name.toLowerCase().split('.').pop() || ''
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'svg', 'bmp', 'tif', 'tiff'].includes(ext)) {
    return 'image-outline'
  }
  if (['mp4', 'mov', 'webm', 'mkv', 'avi', 'wmv', 'm4v'].includes(ext)) return 'videocam-outline'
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

function receivedState(status: string): {
  label: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  icon: IconName
} {
  switch (status) {
    case 'ready':
      return { label: 'Disponível', tone: 'accent', icon: 'cloud-download-outline' }
    case 'received':
      return { label: 'Recebido', tone: 'success', icon: 'checkmark-circle-outline' }
    case 'canceled':
      return { label: 'Cancelado', tone: 'neutral', icon: 'close-circle-outline' }
    default:
      return { label: 'Expirado', tone: 'danger', icon: 'time-outline' }
  }
}

function availableOnServer(transfer: Transfer): boolean {
  return (transfer.status === 'ready' || transfer.status === 'received') &&
    transfer.expires_at_ms > Date.now()
}

function receivedTime(transfer: Transfer, cached?: LocalInboxItem): number {
  return (
    transfer.completed_at_ms ??
    cached?.availableAtMs ??
    transfer.received_at_ms ??
    transfer.updated_at_ms ??
    transfer.created_at_ms
  )
}

export function TransferHistoryPanel({
  desktop,
  currentUsername,
  jobs,
  transfers,
  inboxItems,
  inboxSyncing,
  inboxError,
  transfersError,
  transferHistoryComplete,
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
  const styles = useMemo(() => makeStyles(colors), [colors])
  const iconSize = desktop ? 17 : 19

  const entries = useMemo<HistoryEntry[]>(() => {
    const finishedJobs = jobs.filter((job) => !ACTIVE_JOB_STATUSES.includes(job.status))
    const jobIds = new Set(jobs.map((job) => job.id))
    const sentTransfers = transfers.filter(
      (transfer) => transfer.role === 'sent' && !jobIds.has(transfer.id),
    )
    const localByTransfer = new Map(inboxItems.map((item) => [item.transferId, item]))
    const receivedTransfers = transfers.filter((transfer) => transfer.role === 'received')
    const serverReceivedIds = new Set(receivedTransfers.map((transfer) => transfer.id))
    const localOnly = inboxItems.filter((item) => !serverReceivedIds.has(item.transferId))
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
      ...receivedTransfers.map((transfer) => ({
        kind: 'received' as const,
        key: `received-${transfer.id}`,
        time: receivedTime(transfer, localByTransfer.get(transfer.id)),
        transfer,
        item: localByTransfer.get(transfer.id) ?? null,
      })),
      ...localOnly.map((item) => ({
        kind: 'local' as const,
        key: `local-${item.transferId}`,
        time: item.availableAtMs ?? item.receivedAtMs,
        item,
      })),
    ]
    merged.sort((left, right) => right.time - left.time)
    if (Platform.OS === 'ios') return merged
    const byDay = new Map<string, Extract<HistoryEntry, { kind: 'local' | 'received' }>[]>()
    const remaining: HistoryEntry[] = []
    for (const entry of merged) {
      if (entry.kind !== 'local' &&
          !(entry.kind === 'received' && (entry.item || availableOnServer(entry.transfer)))) {
        remaining.push(entry)
        continue
      }
      const day = new Date(entry.time).toDateString()
      const group = byDay.get(day) ?? []
      group.push(entry)
      byDay.set(day, group)
    }
    return [...Array.from(byDay, ([key, group]): HistoryEntry[] => [
      { kind: 'day', key: `received-day-${key}`, time: group[0]!.time, downloads: group.map((entry): ReceivedDownload => {
        if (entry.kind === 'local') return { id: entry.item.transferId, item: entry.item }
        if (entry.item && !availableOnServer(entry.transfer)) {
          return { id: entry.item.transferId, item: entry.item }
        }
        return { id: entry.transfer.id, transfer: entry.transfer }
      }) },
      ...group,
    ]).flat(), ...remaining]
  }, [inboxItems, jobs, transfers])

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
            if (entry.kind === 'day') {
              const batch = receivedBatch?.day === entry.key ? receivedBatch : null
              const canBatch = Platform.OS === 'android' || isWindowsDesktop
              return (
                <View key={entry.key} testID={entry.key} style={{ paddingVertical: 10, paddingHorizontal: 12 }}>
                  <Text style={{ color: colors.ink, fontFamily: fonts.bold }}>
                    {new Date(entry.time).toLocaleDateString('pt-BR', { dateStyle: 'long' })}
                  </Text>
                  <Text style={{ color: colors.muted }}>
                    {entry.downloads.length} {entry.downloads.length === 1 ? 'arquivo recebido' : 'arquivos recebidos'}
                  </Text>
                  {canBatch ? <GhostButton
                    title="Baixar todos"
                    icon="download-outline"
                    disabled={receivedBatch?.running || !transferHistoryComplete}
                    onPress={() => onDownloadDay(entry.key, entry.downloads, false)}
                  /> : null}
                  {batch ? <>
                    <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>
                      {batch.done} de {batch.total} gravados{batch.failed.length ? ` · ${batch.failed.length} ${batch.failed.length === 1 ? 'falhou' : 'falharam'}` : ''}
                      {batch.canceled.length ? ` · ${batch.canceled.length} ${batch.canceled.length === 1 ? 'cancelado' : 'cancelados'}` : ''}
                    </Text>
                    <ProgressBar value={batch.done / batch.total} />
                    {!batch.running && (batch.failed.length || batch.canceled.length) ? <GhostButton
                      title={batch.canceled.length ? 'Retomar pendentes' : 'Tentar novamente as falhas'}
                      disabled={!transferHistoryComplete}
                      onPress={() => onDownloadDay(entry.key, entry.downloads, true)}
                    /> : null}
                    {batch.running ? <GhostButton title="Cancelar lote" onPress={onCancelDay} /> : null}
                  </> : null}
                </View>
              )
            }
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
                    {state.tone === 'success' ? (
                      <View accessible accessibilityRole="image" accessibilityLabel={state.label}>
                        <Ionicons name="checkmark-circle-outline" size={20} color={colors.success} />
                      </View>
                    ) : <Pill label={state.label} tone={state.tone} />}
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
              const ownTarget = transfer.target_name === currentUsername
              const actionable =
                ownTarget && (transfer.status === 'ready' || transfer.status === 'received')
              const row = (
                <View style={[styles.rowTop, desktop && styles.rowTopDesktop]}>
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
                      para {ownTarget ? `${transfer.target_name} (você)` : transfer.target_name} ·{' '}
                      {formatBytes(transfer.size)} ·{' '}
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
                    {state.tone === 'success' ? (
                      <View accessible accessibilityRole="image" accessibilityLabel={state.label}>
                        <Ionicons name="checkmark-circle-outline" size={20} color={colors.success} />
                      </View>
                    ) : <Pill label={state.label} tone={state.tone} />}
                  </View>
                </View>
              )
              if (!actionable) {
                return (
                  <View
                    key={entry.key}
                    testID={`history-row-${entry.key}`}
                    style={[styles.row, desktop && styles.rowDesktop, borderStyle]}
                  >
                    {row}
                  </View>
                )
              }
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
                  {row}
                  <DownloadStatus feedback={getDownloadFeedback(transfer.id)} />
                  <View
                    style={[
                      styles.actions,
                      desktop && styles.actionsDesktop,
                      { borderTopColor: colors.line },
                    ]}
                  >
                    {Platform.OS !== 'ios' ? (
                      <GhostButton
                        title={getDownloadFeedback(transfer.id)?.tone === 'error' ? 'Tentar baixar novamente' : 'Baixar'}
                        icon="download-outline"
                        tone="accent"
                        disabled={getDownloadFeedback(transfer.id)?.tone === 'progress'}
                        compact
                        onPress={() => onDownloadTransfer(transfer)}
                      />
                    ) : null}
                    <GhostButton
                      title="Compartilhar"
                      icon="share-social-outline"
                      compact
                      onPress={() => onShareTransfer(transfer)}
                    />
                    {Platform.OS !== 'web' ? (
                      <GhostButton
                        title="Abrir"
                        icon="eye-outline"
                        compact
                        onPress={() => onOpenTransfer(transfer)}
                      />
                    ) : null}
                  </View>
                </View>
              )
            }
            const transfer = entry.kind === 'received' ? entry.transfer : null
            const item = entry.item
            const remote = transfer && availableOnServer(transfer) ? transfer : null
            const id = transfer?.id ?? item!.transferId
            const name = transfer?.file_name ?? item!.fileName
            const sender = transfer?.sender_name ?? item!.senderName
            const size = transfer?.size ?? item!.size
            const status = item ? 'received' : remote?.status ?? (
              transfer?.status === 'canceled' ? 'canceled' : 'expired'
            )
            const state = receivedState(status)
            const feedback = getDownloadFeedback(id)
            const open = Platform.OS === 'web' ? undefined : remote
              ? () => onOpenTransfer(remote)
              : item ? () => onOpenInbox(item) : undefined
            const download = remote ? () => onDownloadTransfer(remote)
              : item ? () => onDownloadInbox(item) : undefined
            const share = remote ? () => onShareTransfer(remote)
              : item ? () => onShareInbox(item) : undefined
            const title = (
              <Text
                style={[styles.fileName, desktop && styles.fileNameDesktop, { color: colors.ink }]}
                numberOfLines={2}
              >
                {name}
              </Text>
            )
            return (
              <View
                key={entry.key}
                testID={`history-row-${entry.key}`}
                style={[styles.receivedRow, desktop && styles.receivedRowDesktop, borderStyle]}
              >
                <View style={[styles.rowTop, desktop && styles.rowTopDesktop]}>
                  <View style={styles.main}>
                    {open ? <Pressable accessibilityRole="button" accessibilityLabel={`Abrir ${name}`} onPress={open}>
                      {title}
                    </Pressable> : title}
                    <Text
                      style={[styles.meta, desktop && styles.metaDesktop, { color: colors.muted }]}
                      numberOfLines={1}
                    >
                      {sender} · {formatBytes(size)} · {formatRelative(entry.time)}
                    </Text>
                  </View>
                  <View style={styles.receivedActions}>
                    <Ionicons
                      name={state.icon}
                      size={19}
                      color={state.tone === 'success' ? colors.success :
                        state.tone === 'accent' ? colors.accent : colors.dangerInk}
                      accessible
                      accessibilityRole="image"
                      accessibilityLabel={state.label}
                    />
                    {Platform.OS !== 'ios' && download ? <IconButton
                      icon={feedback?.tone === 'error' ? 'refresh-outline' : 'download-outline'}
                      label={feedback?.tone === 'error' ? 'Tentar baixar novamente' : 'Baixar'}
                      tone="accent"
                      disabled={feedback?.tone === 'progress'}
                      onPress={download}
                    /> : null}
                    {share ? <IconButton icon="share-social-outline" label="Compartilhar" onPress={share} /> : null}
                  </View>
                </View>
                <DownloadStatus feedback={feedback} />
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
      flexShrink: 0,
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
    receivedActions: { flexDirection: 'row', alignItems: 'center', gap: 3, flexShrink: 0 },
    actions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 6,
      borderTopWidth: 1,
      paddingTop: 8,
      minWidth: 0,
    },
    actionsDesktop: { paddingTop: 6 },
  })
}
