import { useMemo } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  Card,
  EmptyState,
  GhostButton,
  Notice,
  Pill,
  PrimaryButton,
  ProgressBar,
  ScreenHeader,
  SectionTitle,
} from '../components/ui'
import { formatBytes, formatRelative, platformLabel } from '../format'
import { radii, spacing, type AppColors } from '../theme'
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
  refreshing: boolean
  onSelectTarget: (id: string) => void
  onPickFiles: () => void
  onRemoveFile: (id: string) => void
  onSend: () => void
  onCancelJob: (id: string) => void
  onRetryJob: (id: string) => void
  onRefresh: () => void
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

function transferLabel(status: string): { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' } {
  switch (status) {
    case 'uploading':
      return { label: 'Enviando ao servidor', tone: 'accent' }
    case 'ready':
      return { label: 'Aguardando o outro aparelho', tone: 'warning' }
    case 'received':
      return { label: 'Recebido', tone: 'success' }
    case 'canceled':
      return { label: 'Cancelado', tone: 'neutral' }
    case 'expired':
      return { label: 'Expirado', tone: 'danger' }
    default:
      return { label: status, tone: 'neutral' }
  }
}

export function SendScreen({
  devices,
  jobs,
  transfers,
  draftFiles,
  targetId,
  picking,
  sending,
  refreshing,
  onSelectTarget,
  onPickFiles,
  onRemoveFile,
  onSend,
  onCancelJob,
  onRetryJob,
  onRefresh,
}: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])

  const targets = devices.filter((device) => !device.current)
  const selectedTarget = targets.find((device) => device.id === targetId) ?? null
  const activeJobs = jobs.filter((job) => ['queued', 'uploading', 'waiting'].includes(job.status))
  const finishedJobs = jobs
    .filter((job) => !['queued', 'uploading', 'waiting'].includes(job.status))
    .slice(0, 12)
  const sentTransfers = transfers.filter((transfer) => transfer.role === 'sent').slice(0, 12)

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Enviar"
        subtitle="Mande arquivos para outro aparelho com o Cais"
        right={
          <GhostButton
            icon={refreshing ? 'sync-outline' : 'refresh-outline'}
            onPress={onRefresh}
            compact
            tone="accent"
          />
        }
      />
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.block}>
          <SectionTitle
            title="Arquivos"
            right={
              <GhostButton
                title={picking ? 'Abrindo…' : 'Escolher'}
                icon="add-circle-outline"
                onPress={onPickFiles}
                disabled={picking || sending}
                compact
                tone="accent"
              />
            }
          />
          {draftFiles.length === 0 ? (
            <Card style={styles.pickCard}>
              <View style={styles.pickIcon}>
                <Ionicons name="cloud-upload-outline" size={28} color={colors.accent} />
              </View>
              <Text style={styles.pickTitle}>O que você quer enviar?</Text>
              <Text style={styles.pickText}>
                Escolha um ou mais arquivos ou compartilhe de outro app direto para o Cais. Eles
                vão para o aparelho que você selecionar abaixo.
              </Text>
              <PrimaryButton
                title="Escolher arquivos"
                icon="folder-open-outline"
                onPress={onPickFiles}
                loading={picking}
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
                  <View style={{ flex: 1 }}>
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
            </View>
          )}
        </View>

        <View style={styles.block}>
          <SectionTitle title="Para qual aparelho?" />
          {targets.length === 0 ? (
            <Card>
              <Text style={styles.noDeviceTitle}>Nenhum outro aparelho encontrado</Text>
              <Text style={styles.noDeviceText}>
                Instale o Cais e entre com a mesma conta em outro celular ou computador. Ele
                aparece aqui para receber arquivos.
              </Text>
              <GhostButton
                title="Atualizar aparelhos"
                icon="refresh-outline"
                onPress={onRefresh}
                tone="accent"
              />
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
                    <View style={styles.deviceTop}>
                      <View
                        style={[styles.deviceIcon, selected && styles.deviceIconSelected]}
                      >
                        <Ionicons
                          name={
                            device.platform === 'ios'
                              ? 'phone-portrait-outline'
                              : device.platform === 'web'
                                ? 'desktop-outline'
                                : 'phone-portrait-outline'
                          }
                          size={20}
                          color={selected ? colors.accentInk : colors.accent}
                        />
                      </View>
                      {selected ? (
                        <Ionicons name="checkmark-circle" size={20} color={colors.accent} />
                      ) : null}
                    </View>
                    <Text style={styles.deviceName} numberOfLines={1}>
                      {device.name}
                    </Text>
                    <Text style={styles.deviceMeta}>
                      {platformLabel(device.platform)} · {formatRelative(device.last_seen_ms)}
                    </Text>
                  </Pressable>
                )
              })}
            </ScrollView>
          )}
        </View>

        {draftFiles.length > 0 ? (
          <View style={styles.block}>
            <PrimaryButton
              title={
                selectedTarget
                  ? `Enviar para ${selectedTarget.name}`
                  : 'Selecione um aparelho de destino'
              }
              icon="paper-plane-outline"
              tone="coral"
              onPress={onSend}
              disabled={!selectedTarget}
              loading={sending}
            />
            <Notice
              icon="moon-outline"
              text="Pode fechar o app depois de enviar. No Android o envio continua em segundo plano, com notificação de progresso e retomada automática."
            />
          </View>
        ) : null}

        {activeJobs.length > 0 ? (
          <View style={styles.block}>
            <SectionTitle title="Enviando agora" />
            <View style={styles.jobList}>
              {activeJobs.map((job) => (
                <Card key={job.id} style={styles.jobCard}>
                  <View style={styles.jobHeader}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.jobName} numberOfLines={1}>
                        {job.fileName}
                      </Text>
                      <Text style={styles.jobMeta}>
                        para {job.targetName} · {formatBytes(job.bytesSent)} de{' '}
                        {formatBytes(job.size)}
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
            <SectionTitle title="Envios recentes" />
            <View style={styles.jobList}>
              {finishedJobs.map((job) => (
                <Card key={job.id} style={styles.jobCard}>
                  <View style={styles.jobHeader}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.jobName} numberOfLines={1}>
                        {job.fileName}
                      </Text>
                      <Text style={styles.jobMeta}>
                        para {job.targetName} · {formatBytes(job.size)}
                      </Text>
                    </View>
                    {job.status === 'failed' || job.status === 'cancelled' ? (
                      <GhostButton
                        icon="refresh-outline"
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
            <SectionTitle title="Histórico no servidor" />
            <View style={styles.jobList}>
              {sentTransfers.map((transfer) => {
                const state = transferLabel(transfer.status)
                return (
                  <Card key={transfer.id} style={styles.historyRow}>
                    <View style={styles.fileIcon}>
                      <Ionicons name="paper-plane-outline" size={18} color={colors.coral} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.jobName} numberOfLines={1}>
                        {transfer.file_name}
                      </Text>
                      <Text style={styles.jobMeta}>
                        para {transfer.target_name} · {formatBytes(transfer.size)}
                      </Text>
                    </View>
                    <Pill label={state.label} tone={state.tone} />
                  </Card>
                )
              })}
            </View>
          </View>
        ) : null}

        {jobs.length === 0 && sentTransfers.length === 0 && draftFiles.length === 0 ? (
          <EmptyState
            icon="paper-plane-outline"
            title="Nada enviado ainda"
            description="Compartilhe um arquivo de qualquer app e escolha Cais, ou toque em Escolher arquivos."
          />
        ) : null}
      </ScrollView>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
  root: { flex: 1 },
  content: { paddingHorizontal: spacing.md, paddingBottom: 120, gap: spacing.lg },
  block: { gap: 8 },
  pickCard: { alignItems: 'center', gap: 8, paddingVertical: spacing.lg },
  pickIcon: {
    width: 58,
    height: 58,
    borderRadius: 20,
    backgroundColor: colors.accentSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pickTitle: { color: colors.ink, fontSize: 17, fontWeight: '800' },
  pickText: { color: colors.muted, fontSize: 13, lineHeight: 19, textAlign: 'center' },
  pickButton: { alignSelf: 'stretch', marginTop: 6 },
  fileList: { gap: 8 },
  fileRow: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12 },
  fileIcon: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: colors.accentSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fileName: { color: colors.ink, fontSize: 14, fontWeight: '700' },
  fileMeta: { color: colors.muted, fontSize: 12, marginTop: 2 },
  noDeviceTitle: { color: colors.ink, fontSize: 15, fontWeight: '700', marginBottom: 4 },
  noDeviceText: { color: colors.muted, fontSize: 13, lineHeight: 19, marginBottom: 8 },
  deviceList: { gap: 10, paddingVertical: 2, paddingRight: 6 },
  deviceCard: {
    width: 168,
    backgroundColor: colors.panel,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.line,
    padding: 14,
    gap: 4,
  },
  deviceCardSelected: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  deviceTop: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 6 },
  deviceIcon: {
    width: 36,
    height: 36,
    borderRadius: 12,
    backgroundColor: colors.accentSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deviceIconSelected: { backgroundColor: colors.accent },
  deviceName: { color: colors.ink, fontSize: 14, fontWeight: '800' },
  deviceMeta: { color: colors.muted, fontSize: 11.5 },
  jobList: { gap: 8 },
  jobCard: { gap: 10, padding: 14 },
  jobHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  jobName: { color: colors.ink, fontSize: 14, fontWeight: '700' },
  jobMeta: { color: colors.muted, fontSize: 12, marginTop: 2 },
  jobFooter: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  jobError: { color: colors.danger, fontSize: 12, flex: 1 },
  historyRow: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12 },
  })
}

