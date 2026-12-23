import { useMemo } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  Card,
  GhostButton,
  Notice,
  Pill,
  PrimaryButton,
  ProgressBar,
  SectionTitle,
} from '../components/ui'
import { formatBytes, formatRelative, platformLabel } from '../format'
import { radii, spacing, fonts, type AppColors } from '../theme'
import type { Device, OutboxJob, ShareFile, Transfer } from '../types'
import { useAppTheme } from '../ThemeProvider'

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
  icon: keyof typeof Ionicons.glyphMap
}

function transferLabel(status: string): TransferState {
  switch (status) {
    case 'uploading':
      return { label: 'Enviando', tone: 'accent', icon: 'cloud-upload-outline' }
    case 'ready':
      return { label: 'Aguardando o aparelho', tone: 'warning', icon: 'time-outline' }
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

  return (
    <View style={styles.content}>
      {sendError ? (
        <Notice tone="error" icon="alert-circle-outline" text={sendError} />
      ) : null}

      {draftFiles.length === 0 ? (
        <Card style={styles.pickCard}>
          <View style={styles.pickIcon}>
            <Ionicons name="cloud-upload-outline" size={26} color={colors.accent} />
          </View>
          <Text style={styles.pickTitle}>Escolha arquivos para enviar</Text>
          <PrimaryButton
            title={picking ? 'Abrindo…' : 'Escolher arquivos'}
            icon="folder-open-outline"
            onPress={onPickFiles}
            loading={picking}
            disabled={sending}
            style={styles.pickButton}
          />
        </Card>
      ) : (
        <View style={styles.fileList}>
          {draftFiles.map((file) => (
            <Card key={file.id} style={styles.fileRow}>
              <View style={styles.fileIcon}>
                <Ionicons name="document-text-outline" size={20} color={colors.accent} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.fileName} numberOfLines={1}>
                  {file.name}
                </Text>
                <Text style={styles.fileMeta}>
                  {formatBytes(file.size)} · {file.mimeType || 'arquivo'}
                </Text>
              </View>
              <GhostButton
                icon="close-circle-outline"
                onPress={() => onRemoveFile(file.id)}
                disabled={sending}
                compact
                tone="danger"
              />
            </Card>
          ))}
          <GhostButton
            title={picking ? 'Abrindo…' : 'Adicionar arquivos'}
            icon="add-circle-outline"
            tone="accent"
            compact
            onPress={onPickFiles}
            disabled={picking || sending}
            style={styles.addFiles}
          />
        </View>
      )}

      <View style={styles.block}>
        <SectionTitle title="Para qual aparelho?" icon="phone-portrait-outline" />
        {targets.length === 0 ? (
          <Card>
            <Text style={styles.noDeviceTitle}>Nenhum outro aparelho conectado</Text>
            <Text style={styles.noDeviceText}>
              Entre com a mesma conta em outro aparelho para enviar.
            </Text>
          </Card>
        ) : (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.deviceList}
          >
            {targets.map((device) => {
              const selected = device.id === targetId
              return (
                <Pressable
                  key={device.id}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  onPress={() => onSelectTarget(device.id)}
                  style={[styles.deviceCard, selected && styles.deviceCardSelected]}
                >
                  <View style={[styles.deviceIcon, selected && styles.deviceIconSelected]}>
                    <Ionicons
                      name={device.platform === 'web' ? 'desktop-outline' : 'phone-portrait-outline'}
                      size={18}
                      color={selected ? colors.accentInk : colors.accent}
                    />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.deviceName} numberOfLines={1}>
                      {device.name}
                    </Text>
                    <Text style={styles.deviceMeta} numberOfLines={1}>
                      {platformLabel(device.platform)} · {formatRelative(device.last_seen_ms)}
                    </Text>
                  </View>
                  {selected ? (
                    <Ionicons name="checkmark-circle" size={18} color={colors.accent} />
                  ) : null}
                </Pressable>
              )
            })}
          </ScrollView>
        )}
      </View>

      {draftFiles.length > 0 ? (
        <PrimaryButton
          title={selectedTarget ? `Enviar para ${selectedTarget.name}` : 'Escolha um aparelho'}
          icon="paper-plane-outline"
          tone="coral"
          onPress={onSend}
          disabled={!selectedTarget || sending}
          loading={sending}
        />
      ) : null}

      {activeJobs.length > 0 ? (
        <View style={styles.block}>
          <SectionTitle title="Enviando agora" icon="cloud-upload-outline" />
          <View style={styles.jobList}>
            {activeJobs.map((job) => (
              <Card key={job.id} style={styles.jobCard}>
                <View style={styles.jobHeader}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.jobName} numberOfLines={1}>
                      {job.fileName}
                    </Text>
                    <Text style={styles.jobMeta}>
                      para {job.targetName} · {formatBytes(job.bytesSent)} de {formatBytes(job.size)}
                    </Text>
                  </View>
                  <GhostButton
                    icon="stop-circle-outline"
                    title="Cancelar"
                    tone="danger"
                    compact
                    onPress={() => onCancelJob(job.id)}
                  />
                </View>
                <ProgressBar value={job.size > 0 ? job.bytesSent / job.size : 0} />
                <View style={styles.jobFooter}>
                  <Pill label={jobLabel(job)} tone={jobTone(job.status)} />
                  {job.error ? (
                    <Text style={styles.jobError} numberOfLines={2}>
                      {job.error}
                    </Text>
                  ) : null}
                </View>
              </Card>
            ))}
          </View>
        </View>
      ) : null}

      {finishedJobs.length > 0 ? (
        <View style={styles.block}>
          <SectionTitle title="Envios recentes" icon="time-outline" />
          <View style={styles.jobList}>
            {finishedJobs.map((job) => (
              <Card key={job.id} style={styles.jobCard}>
                <View style={styles.jobHeader}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.jobName} numberOfLines={1}>
                      {job.fileName}
                    </Text>
                    <Text style={styles.jobMeta}>
                      para {job.targetName} · {formatBytes(job.size)}
                    </Text>
                  </View>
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
                <View style={styles.jobFooter}>
                  <Pill label={jobLabel(job)} tone={jobTone(job.status)} />
                  {job.error ? (
                    <Text style={styles.jobError} numberOfLines={2}>
                      {job.error}
                    </Text>
                  ) : null}
                </View>
              </Card>
            ))}
          </View>
        </View>
      ) : null}

      {sentTransfers.length > 0 ? (
        <View style={styles.block}>
          <SectionTitle title="Histórico no servidor" icon="server-outline" />
          <View style={styles.jobList}>
            {sentTransfers.map((transfer) => {
              const state = transferLabel(transfer.status)
              return (
                <Card key={transfer.id} style={styles.historyRow}>
                  <View style={styles.fileIcon}>
                    <Ionicons name="paper-plane-outline" size={18} color={colors.coral} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.jobName} numberOfLines={1}>
                      {transfer.file_name}
                    </Text>
                    <Text style={styles.jobMeta}>
                      para {transfer.target_name} · {formatBytes(transfer.size)}
                    </Text>
                  </View>
                  <Pill label={state.label} tone={state.tone} icon={state.icon} />
                </Card>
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
    content: { paddingBottom: 4, gap: spacing.lg },
    block: { gap: 8 },
    pickCard: { alignItems: 'center', gap: 8, paddingVertical: spacing.lg },
    pickIcon: {
      width: 52,
      height: 52,
      borderRadius: 18,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    pickTitle: { color: colors.ink, fontSize: 15.5, fontFamily: fonts.extraBold },
    pickButton: { alignSelf: 'stretch', marginTop: 6 },
    fileList: { gap: 8 },
    fileRow: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12 },
    fileIcon: {
      width: 36,
      height: 36,
      borderRadius: 11,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    addFiles: { alignSelf: 'flex-start' },
    fileName: { color: colors.ink, fontSize: 14, fontFamily: fonts.bold },
    fileMeta: { color: colors.muted, fontSize: 12, marginTop: 2 },
    noDeviceTitle: { color: colors.ink, fontSize: 14.5, fontFamily: fonts.bold, marginBottom: 4 },
    noDeviceText: { color: colors.muted, fontSize: 12.5, lineHeight: 18 },
    deviceList: { gap: 8, paddingVertical: 2, paddingRight: 6 },
    deviceCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minWidth: 190,
      maxWidth: 250,
      backgroundColor: colors.panel,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.line,
      paddingHorizontal: 12,
      paddingVertical: 10,
    },
    deviceCardSelected: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
    deviceIcon: {
      width: 34,
      height: 34,
      borderRadius: 11,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    deviceIconSelected: { backgroundColor: colors.accent },
    deviceName: { color: colors.ink, fontSize: 13.5, fontFamily: fonts.extraBold },
    deviceMeta: { color: colors.muted, fontSize: 11, marginTop: 2 },
    jobList: { gap: 8, width: '100%', maxWidth: 620 },
    jobCard: { gap: 10, padding: 13 },
    jobHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    jobName: { color: colors.ink, fontSize: 14, fontFamily: fonts.bold },
    jobMeta: { color: colors.muted, fontSize: 12, marginTop: 2 },
    jobFooter: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
    jobError: { color: colors.danger, fontSize: 12, flex: 1 },
    historyRow: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12 },
  })
}
