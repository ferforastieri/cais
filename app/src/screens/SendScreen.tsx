import { useMemo } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { StyleSheet, Text, View } from 'react-native'
import { GhostButton, IconButton, Notice, Pill, PrimaryButton, ProgressBar, Select } from '../components/ui'
import { formatBytes } from '../format'
import { radii, spacing, fonts, type AppColors } from '../theme'
import type { Device, OutboxJob, ShareFile, Transfer } from '../types'
import { useAppTheme } from '../ThemeProvider'

type IconName = keyof typeof Ionicons.glyphMap

type Props = {
  devices: Device[]
  jobs: OutboxJob[]
  transfers: Transfer[]
  draftFiles: ShareFile[]
  targetId: string | null
  picking: boolean
  sending: boolean
  sendError: string | null
  onSelectTarget: (id: string) => void
  onPickFiles: () => void
  onRemoveFile: (id: string) => void
  onSend: () => void
  onCancelJob: (id: string) => void
  onRetryJob: (id: string) => void
  showHistory?: boolean
  currentDeviceName?: string
  onEditDeviceName?: () => void
}

function jobTone(status: OutboxJob['status']) {
  if (status === 'completed') return 'success' as const
  if (status === 'failed') return 'danger' as const
  if (status === 'waiting') return 'warning' as const
  if (status === 'uploading') return 'accent' as const
  return 'neutral' as const
}

function jobLabel(job: OutboxJob): string {
  switch (job.status) {
    case 'queued':
      return 'Na fila'
    case 'uploading':
      return `Enviando ${job.size > 0 ? Math.round((job.bytesSent / job.size) * 100) : 0}%`
    case 'waiting':
      return 'Aguardando conexão'
    case 'completed':
      return 'Enviado'
    case 'failed':
      return 'Falhou'
    case 'cancelled':
      return 'Cancelado'
    default:
      return job.status
  }
}

type TransferState = {
  label: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  icon: IconName
}

function transferLabel(status: string): TransferState {
  switch (status) {
    case 'uploading':
      return { label: 'Enviando', tone: 'accent', icon: 'cloud-upload-outline' }
    case 'ready':
      return { label: 'Aguardando', tone: 'warning', icon: 'time-outline' }
    case 'received':
      return { label: 'Entregue', tone: 'success', icon: 'checkmark-circle-outline' }
    case 'canceled':
      return { label: 'Cancelado', tone: 'neutral', icon: 'close-circle-outline' }
    case 'expired':
      return { label: 'Expirado', tone: 'danger', icon: 'alert-circle-outline' }
    default:
      return { label: status, tone: 'neutral', icon: 'information-circle-outline' }
  }
}

function fileIcon(name: string, mime: string): IconName {
  const type = (mime || '').toLowerCase()
  if (type.startsWith('image/')) return 'image-outline'
  if (type.startsWith('video/')) return 'videocam-outline'
  if (type.startsWith('audio/')) return 'musical-notes-outline'
  if (type.includes('pdf')) return 'document-text-outline'
  const ext = name.toLowerCase().split('.').pop() || ''
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'svg', 'bmp'].includes(ext)) return 'image-outline'
  if (['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'].includes(ext)) return 'videocam-outline'
  if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return 'musical-notes-outline'
  if (['md', 'txt', 'json', 'csv', 'log', 'xml'].includes(ext)) return 'document-text-outline'
  return 'document-attach-outline'
}

function deviceIcon(platform?: string): IconName {
  if (platform === 'android' || platform === 'ios') return 'phone-portrait-outline'
  if (platform === 'web') return 'desktop-outline'
  return 'hardware-chip-outline'
}

export function SendPanel({
  devices,
  jobs,
  transfers,
  draftFiles,
  targetId,
  picking,
  sending,
  sendError,
  onSelectTarget,
  onPickFiles,
  onRemoveFile,
  onSend,
  onCancelJob,
  onRetryJob,
  showHistory = true,
  currentDeviceName,
  onEditDeviceName,
}: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])

  const targets = devices.filter((device) => !device.current)
  const selectedTarget = targets.find((device) => device.id === targetId) ?? null
  const activeJobs = jobs.filter((job) => ['queued', 'uploading', 'waiting'].includes(job.status))
  const finishedJobs = jobs
    .filter((job) => !['queued', 'uploading', 'waiting'].includes(job.status))
    .slice(0, 8)
  const jobIds = new Set(jobs.map((job) => job.id))
  const sentTransfers = transfers
    .filter((transfer) => transfer.role === 'sent' && !jobIds.has(transfer.id))
    .slice(0, 8)
  const activeSize = activeJobs.reduce((total, job) => total + Math.max(0, job.size), 0)
  const activeSent = activeJobs.reduce(
    (total, job) => total + Math.max(0, Math.min(job.bytesSent, job.size)),
    0,
  )
  const activePercent = activeSize > 0 ? Math.round((activeSent / activeSize) * 100) : 0
  const activeDevice = activeJobs[0]
    ? (devices.find((device) => device.id === activeJobs[0]?.targetDeviceId) ?? null)
    : null
  const focusDevice = activeJobs.length > 0 ? activeDevice : selectedTarget
  const focusName = focusDevice?.name ?? (activeJobs[0]?.targetName || 'Escolha um aparelho')
  const focusStatus =
    activeJobs.length > 0
      ? `${activeJobs.some((job) => job.status === 'uploading') ? 'Enviando' : activeJobs.some((job) => job.status === 'waiting') ? 'Aguardando conexão' : 'Na fila'} · ${activeJobs.length} ${activeJobs.length === 1 ? 'arquivo' : 'arquivos'}`
      : draftFiles.length > 0
        ? `Pronto para enviar · ${draftFiles.length} ${draftFiles.length === 1 ? 'arquivo' : 'arquivos'}`
        : 'Nenhum envio em andamento'

  return (
    <View style={styles.root}>
      <View
        testID="send-panel-card"
        style={[
          styles.card,
          { backgroundColor: colors.panel + 'f2', borderColor: colors.line },
        ]}
      >
        <View style={styles.cardHeader}>
          <Text style={[styles.cardTitle, { color: colors.ink }]}>Envio em andamento</Text>
          <View style={[styles.headerBadge, { backgroundColor: colors.accentSoft }]}>
            <Ionicons
              name={activeJobs.length > 0 ? 'cloud-upload-outline' : 'paper-plane-outline'}
              size={18}
              color={colors.accent}
            />
          </View>
        </View>

        {currentDeviceName && onEditDeviceName ? (
          <View
            testID="send-current-device"
            style={[
              styles.currentDevice,
              { backgroundColor: colors.panel2, borderColor: colors.line },
            ]}
          >
            <Ionicons name="phone-portrait-outline" size={17} color={colors.accent} />
            <Text style={[styles.currentDeviceText, { color: colors.ink }]} numberOfLines={1}>
              {`Este aparelho · ${currentDeviceName}`}
            </Text>
            <IconButton
              compact
              icon="pencil-outline"
              label={`Alterar nome do aparelho: ${currentDeviceName}`}
              tone="accent"
              onPress={onEditDeviceName}
            />
          </View>
        ) : null}

        {sendError ? (
          <Notice tone="error" icon="alert-circle-outline" text={sendError} />
        ) : null}

        <View style={styles.targetRow}>
          <View style={[styles.deviceBadge, { backgroundColor: colors.accentSoft }]}>
            <Ionicons name={deviceIcon(focusDevice?.platform)} size={21} color={colors.accent} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={[styles.targetName, { color: colors.ink }]} numberOfLines={1}>
              {focusName}
            </Text>
            <Text style={[styles.targetStatus, { color: colors.muted }]} numberOfLines={1}>
              {focusStatus}
            </Text>
          </View>
          {activeJobs.length > 0 ? (
            <Text style={[styles.percent, { color: colors.accent }]}>{activePercent}%</Text>
          ) : null}
        </View>

        {activeJobs.length > 0 ? (
          <View style={styles.progressBlock}>
            <ProgressBar value={activeSize > 0 ? activeSent / activeSize : 0} />
            <View style={styles.progressMetaRow}>
              <Text style={[styles.progressMeta, { color: colors.muted }]}>
                {formatBytes(activeSent)} de {formatBytes(activeSize)}
              </Text>
              <Text style={[styles.progressMeta, { color: colors.muted }]}>
                {activeJobs.length} {activeJobs.length === 1 ? 'arquivo' : 'arquivos'}
              </Text>
            </View>
          </View>
        ) : null}

        {targets.length === 0 ? (
          <Notice
            icon="people-outline"
            text="Nenhum outro aparelho conectado. Crie uma conta em Perfil → Usuários e entre com ela em outro aparelho."
          />
        ) : (
          <Select
            label="Para qual aparelho enviar?"
            value={targetId}
            options={targets.map((device) => ({
              value: device.id,
              label: `${device.username} · ${device.name}`,
            }))}
            onChange={onSelectTarget}
            placeholder="Escolha um aparelho"
          />
        )}

        {activeJobs.length + draftFiles.length > 0 ? (
          <View style={[styles.fileList, { borderTopColor: colors.line }]}>
            {activeJobs.map((job) => (
              <View key={job.id} style={[styles.fileRow, { borderBottomColor: colors.line }]}>
                <View style={[styles.fileBadge, { backgroundColor: colors.accentSoft }]}>
                  <Ionicons
                    name={fileIcon(job.fileName, job.mimeType)}
                    size={19}
                    color={colors.accent}
                  />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={[styles.fileName, { color: colors.ink }]} numberOfLines={1}>
                    {job.fileName}
                  </Text>
                  <Text style={[styles.fileMeta, { color: colors.muted }]} numberOfLines={1}>
                    {formatBytes(job.size)} · {jobLabel(job)}
                  </Text>
                  {job.error ? (
                    <Text style={[styles.jobError, { color: colors.danger }]} numberOfLines={2}>
                      {job.error}
                    </Text>
                  ) : null}
                </View>
                <GhostButton
                  icon="stop-circle-outline"
                  title="Cancelar"
                  tone="danger"
                  compact
                  onPress={() => onCancelJob(job.id)}
                />
              </View>
            ))}
            {draftFiles.map((file) => (
              <View key={file.id} style={[styles.fileRow, { borderBottomColor: colors.line }]}>
                <View style={[styles.fileBadge, { backgroundColor: colors.accentSoft }]}>
                  <Ionicons
                    name={fileIcon(file.name, file.mimeType)}
                    size={19}
                    color={colors.accent}
                  />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={[styles.fileName, { color: colors.ink }]} numberOfLines={1}>
                    {file.name}
                  </Text>
                  <Text style={[styles.fileMeta, { color: colors.muted }]} numberOfLines={1}>
                    {formatBytes(file.size)} · pronto para enviar
                  </Text>
                </View>
                <GhostButton
                  icon="close-circle-outline"
                  accessibilityLabel={`Remover ${file.name}`}
                  tone="danger"
                  compact
                  disabled={sending}
                  onPress={() => onRemoveFile(file.id)}
                />
              </View>
            ))}
          </View>
        ) : (
          <Text style={[styles.emptyText, { color: colors.muted }]}>
            Escolha arquivos para enviar a outro aparelho. O progresso e a opção de cancelar
            aparecem aqui.
          </Text>
        )}

        {draftFiles.length > 0 ? (
          <GhostButton
            icon="add-circle-outline"
            title={picking ? 'Abrindo…' : 'Adicionar arquivos'}
            tone="accent"
            compact
            loading={picking}
            disabled={sending}
            onPress={onPickFiles}
            style={styles.addFiles}
          />
        ) : null}

        {draftFiles.length > 0 ? (
          <PrimaryButton
            title={selectedTarget ? `Enviar para ${selectedTarget.username}` : 'Escolha um aparelho'}
            icon="paper-plane-outline"
            onPress={onSend}
            disabled={!selectedTarget || sending}
            loading={sending}
          />
        ) : (
          <PrimaryButton
            title={picking ? 'Abrindo…' : 'Novo envio'}
            icon="add-outline"
            onPress={onPickFiles}
            loading={picking}
            disabled={sending}
          />
        )}
      </View>

      {showHistory && finishedJobs.length > 0 ? (
        <View
          style={[
            styles.card,
            { backgroundColor: colors.panel + 'f2', borderColor: colors.line },
          ]}
        >
          <View style={styles.cardHeader}>
            <Text style={[styles.cardTitle, { color: colors.ink }]}>Envios recentes</Text>
            <View style={[styles.headerBadge, { backgroundColor: colors.accentSoft }]}>
              <Ionicons name="time-outline" size={18} color={colors.accent} />
            </View>
          </View>
          <View style={[styles.fileList, { borderTopColor: colors.line }]}>
            {finishedJobs.map((job) => (
              <View key={job.id} style={[styles.fileRow, { borderBottomColor: colors.line }]}>
                <View style={[styles.fileBadge, { backgroundColor: colors.accentSoft }]}>
                  <Ionicons
                    name={fileIcon(job.fileName, job.mimeType)}
                    size={19}
                    color={colors.accent}
                  />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={[styles.fileName, { color: colors.ink }]} numberOfLines={1}>
                    {job.fileName}
                  </Text>
                  <Text style={[styles.fileMeta, { color: colors.muted }]} numberOfLines={1}>
                    para {job.targetName} · {formatBytes(job.size)}
                  </Text>
                  {job.error ? (
                    <Text style={[styles.jobError, { color: colors.danger }]} numberOfLines={2}>
                      {job.error}
                    </Text>
                  ) : null}
                </View>
                <View style={styles.rowSide}>
                  <Pill label={jobLabel(job)} tone={jobTone(job.status)} />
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
            ))}
          </View>
        </View>
      ) : null}

      {showHistory && sentTransfers.length > 0 ? (
        <View
          style={[
            styles.card,
            { backgroundColor: colors.panel + 'f2', borderColor: colors.line },
          ]}
        >
          <View style={styles.cardHeader}>
            <Text style={[styles.cardTitle, { color: colors.ink }]}>Histórico no servidor</Text>
            <View style={[styles.headerBadge, { backgroundColor: colors.accentSoft }]}>
              <Ionicons name="server-outline" size={18} color={colors.accent} />
            </View>
          </View>
          <View style={[styles.fileList, { borderTopColor: colors.line }]}>
            {sentTransfers.map((transfer) => {
              const state = transferLabel(transfer.status)
              return (
                <View
                  key={transfer.id}
                  style={[styles.fileRow, { borderBottomColor: colors.line }]}
                >
                  <View style={[styles.fileBadge, { backgroundColor: colors.accentSoft }]}>
                    <Ionicons
                      name={fileIcon(transfer.file_name, transfer.mime_type)}
                      size={19}
                      color={colors.accent}
                    />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[styles.fileName, { color: colors.ink }]} numberOfLines={1}>
                      {transfer.file_name}
                    </Text>
                    <Text style={[styles.fileMeta, { color: colors.muted }]} numberOfLines={1}>
                      para {transfer.target_name} · {formatBytes(transfer.size)}
                    </Text>
                    {transfer.status === 'uploading' && transfer.size > 0 ? (
                      <View style={{ marginTop: 8 }}>
                        <ProgressBar value={transfer.offset / transfer.size} />
                      </View>
                    ) : null}
                  </View>
                  <Pill label={state.label} tone={state.tone} />
                </View>
              )
            })}
          </View>
        </View>
      ) : null}
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { gap: 14, minWidth: 0 },
    card: {
      borderWidth: 1,
      borderRadius: radii.lg,
      padding: spacing.md,
      gap: 12,
    },
    cardHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    cardTitle: { flex: 1, fontSize: 16, fontFamily: fonts.extraBold, letterSpacing: -0.2 },
    headerBadge: {
      width: 38,
      height: 38,
      borderRadius: 19,
      alignItems: 'center',
      justifyContent: 'center',
    },
    currentDevice: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      minHeight: 44,
      borderWidth: 1,
      borderRadius: 22,
      paddingLeft: 12,
      paddingRight: 2,
    },
    currentDeviceText: { flex: 1, fontSize: 12.5, fontFamily: fonts.bold },
    targetRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    deviceBadge: {
      width: 44,
      height: 44,
      borderRadius: 22,
      alignItems: 'center',
      justifyContent: 'center',
    },
    targetName: { fontSize: 15.5, fontFamily: fonts.extraBold },
    targetStatus: { fontSize: 12, marginTop: 2 },
    percent: { fontSize: 14, fontFamily: fonts.extraBold },
    progressBlock: { gap: 6 },
    progressMetaRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
    progressMeta: { fontSize: 11.5, fontFamily: fonts.semiBold },
    fileList: { borderTopWidth: 1 },
    fileRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 10,
      borderBottomWidth: 1,
    },
    fileBadge: {
      width: 38,
      height: 38,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
    },
    fileName: { fontSize: 13.5, fontFamily: fonts.bold },
    fileMeta: { fontSize: 11.5, marginTop: 2 },
    jobError: { fontSize: 11.5, marginTop: 3 },
    rowSide: { alignItems: 'flex-end', gap: 2 },
    emptyText: { fontSize: 12.5, lineHeight: 18 },
    addFiles: { alignSelf: 'flex-start' },
  })
}
