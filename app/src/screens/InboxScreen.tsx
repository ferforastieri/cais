import { useMemo } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  Card,
  EmptyState,
  GhostButton,
  Notice,
  Pill,
  ScreenHeader,
  SectionTitle,
} from '../components/ui'
import { formatBytes, formatRelative } from '../format'
import { radii, spacing, type AppColors } from '../theme'
import type { LocalInboxItem, Transfer } from '../types'
import { useAppTheme } from '../ThemeProvider'

type Props = {
  items: LocalInboxItem[]
  pending: Transfer[]
  syncing: boolean
  error: string | null
  onSync: () => void
  onOpen: (item: LocalInboxItem) => void
  onShare: (item: LocalInboxItem) => void
  onSaveDownloads: (item: LocalInboxItem) => void
  onRemove: (item: LocalInboxItem) => void
}

function iconForMime(mime: string): keyof typeof Ionicons.glyphMap {
  if (mime.startsWith('image/')) return 'image-outline'
  if (mime.startsWith('video/')) return 'videocam-outline'
  if (mime.startsWith('audio/')) return 'musical-notes-outline'
  if (mime.includes('pdf')) return 'document-text-outline'
  return 'document-attach-outline'
}

export function InboxScreen({
  items,
  pending,
  syncing,
  error,
  onSync,
  onOpen,
  onShare,
  onSaveDownloads,
  onRemove,
}: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])

  const empty = items.length === 0 && pending.length === 0
  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Recebidos"
        subtitle="Arquivos que chegaram de outro Cais"
        right={
          <GhostButton
            icon="refresh-outline"
            onPress={onSync}
            disabled={syncing}
            compact
            tone="accent"
          />
        }
      />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {error ? <Notice text={error} tone="error" icon="alert-circle-outline" /> : null}

        {pending.length > 0 ? (
          <View style={styles.block}>
            <SectionTitle title="Chegando do servidor" />
            <View style={styles.list}>
              {pending.map((transfer) => (
                <Card key={transfer.id} style={styles.pendingCard}>
                  <View style={styles.iconBox}>
                    <Ionicons
                      name={iconForMime(transfer.mime_type)}
                      size={20}
                      color={colors.accent}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.fileName} numberOfLines={1}>
                      {transfer.file_name}
                    </Text>
                    <Text style={styles.meta}>
                      de {transfer.sender_name} · {formatBytes(transfer.size)}
                    </Text>
                  </View>
                  <Pill
                    label={syncing ? 'Baixando…' : 'Pendente'}
                    tone="accent"
                    icon="cloud-download-outline"
                  />
                </Card>
              ))}
            </View>
          </View>
        ) : null}

        {items.length > 0 ? (
          <View style={styles.block}>
            <SectionTitle title="No aparelho" />
            <View style={styles.list}>
              {items.map((item) => (
                <Card key={item.transferId} style={styles.itemCard}>
                  <View style={styles.itemTop}>
                    <View style={styles.iconBox}>
                      <Ionicons
                        name={iconForMime(item.mimeType)}
                        size={21}
                        color={colors.accent}
                      />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.fileName} numberOfLines={1}>
                        {item.fileName}
                      </Text>
                      <Text style={styles.meta}>
                        de {item.senderName} · {formatBytes(item.size)} ·{' '}
                        {formatRelative(item.receivedAtMs)}
                      </Text>
                    </View>
                    <GhostButton
                      icon="trash-outline"
                      tone="danger"
                      compact
                      onPress={() => onRemove(item)}
                    />
                  </View>
                  {item.savedToDownloadsUri ? (
                    <View style={styles.savedRow}>
                      <Pill label="Salvo em Downloads/Cais" tone="success" icon="checkmark-circle" />
                    </View>
                  ) : null}
                  <View style={styles.actions}>
                    <GhostButton
                      title="Abrir"
                      icon="eye-outline"
                      tone="accent"
                      onPress={() => onOpen(item)}
                    />
                    <GhostButton
                      title="Compartilhar"
                      icon="share-social-outline"
                      onPress={() => onShare(item)}
                    />
                    <GhostButton
                      title="Downloads"
                      icon="download-outline"
                      onPress={() => onSaveDownloads(item)}
                    />
                  </View>
                </Card>
              ))}
            </View>
          </View>
        ) : null}

        {empty ? (
          <EmptyState
            icon="file-tray-outline"
            title="Nenhum arquivo recebido"
            description="Quando outro aparelho com o Cais enviar algo para este aparelho, o arquivo aparece aqui. Com notificações ativas, ele é baixado ainda em segundo plano."
            action={
              <GhostButton
                title="Verificar agora"
                icon="refresh-outline"
                tone="accent"
                onPress={onSync}
              />
            }
          />
        ) : null}

        <Notice
          icon="information-circle-outline"
          text="Os arquivos recebidos ficam no armazenamento privado do Cais. Use Abrir para visualizar, Compartilhar para mandar a outro app ou Downloads para salvar na pasta pública do Android."
        />
      </ScrollView>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
  root: { flex: 1 },
  content: { paddingHorizontal: spacing.md, paddingBottom: 120, gap: spacing.lg },
  block: { gap: 8 },
  list: { gap: 10 },
  pendingCard: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 13 },
  itemCard: { gap: 12, padding: 14 },
  itemTop: { flexDirection: 'row', alignItems: 'center', gap: 11 },
  iconBox: {
    width: 42,
    height: 42,
    borderRadius: 14,
    backgroundColor: colors.accentSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fileName: { color: colors.ink, fontSize: 14.5, fontWeight: '800' },
  meta: { color: colors.muted, fontSize: 12, marginTop: 3 },
  savedRow: { flexDirection: 'row' },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 4,
    borderTopWidth: 1,
    borderTopColor: colors.line,
    paddingTop: 8,
  },
  })
}

