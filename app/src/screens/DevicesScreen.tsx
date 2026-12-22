import { Ionicons } from '@expo/vector-icons'
import { useEffect, useMemo, useState } from 'react'
import { ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  Card,
  Field,
  GhostButton,
  Notice,
  Pill,
  PrimaryButton,
  ScreenHeader,
  SectionTitle,
} from '../components/ui'
import { formatRelative, platformLabel } from '../format'
import { radii, spacing, type AppColors } from '../theme'
import type { AuthConfig, Device } from '../types'
import { useAppTheme } from '../ThemeProvider'

type Props = {
  config: AuthConfig
  devices: Device[]
  refreshing: boolean
  onRefresh: () => void
  onRename: (name: string) => Promise<void>
  onPushUnavailable?: string | null
}

export function DevicesScreen({
  config,
  devices,
  refreshing,
  onRefresh,
  onRename,
  onPushUnavailable,
}: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])

  const [name, setName] = useState(config.deviceName)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    setName(config.deviceName)
  }, [config.deviceName])

  const current = devices.find((device) => device.current) ?? null
  const others = devices.filter((device) => !device.current)
  const canSave = name.trim().length > 0 && name.trim() !== config.deviceName

  async function save() {
    if (!canSave || saving) return
    setSaving(true)
    setSaved(false)
    try {
      await onRename(name.trim())
      setSaved(true)
      setTimeout(() => setSaved(false), 2500)
    } finally {
      setSaving(false)
    }
  }

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Aparelhos"
        subtitle="Quem pode trocar arquivos com você"
        right={
          <GhostButton
            icon="refresh-outline"
            onPress={onRefresh}
            disabled={refreshing}
            compact
            tone="accent"
          />
        }
      />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.block}>
          <SectionTitle title="Este aparelho" />
          <Card style={styles.currentCard}>
            <View style={styles.currentHeader}>
              <View style={styles.icon}>
                <Ionicons name="phone-portrait-outline" size={22} color={colors.accentInk} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.deviceName}>{current?.name ?? config.deviceName}</Text>
                <Text style={styles.meta}>
                  {platformLabel(current?.platform ?? 'android')} · você está usando este agora
                </Text>
              </View>
            </View>
            <Field
              label="Nome exibido nos outros aparelhos"
              value={name}
              onChangeText={(value) => {
                setName(value)
                setSaved(false)
              }}
              maxLength={64}
              placeholder="Meu celular"
            />
            <PrimaryButton
              title={saved ? 'Nome salvo' : 'Salvar nome'}
              icon={saved ? 'checkmark-outline' : 'pencil-outline'}
              onPress={() => void save()}
              disabled={!canSave}
              loading={saving}
            />
          </Card>
        </View>

        {onPushUnavailable ? (
          <Notice text={onPushUnavailable} tone="info" icon="notifications-off-outline" />
        ) : null}

        <View style={styles.block}>
          <SectionTitle
            title="Outros aparelhos"
            right={<Text style={styles.count}>{others.length}</Text>}
          />
          {others.length === 0 ? (
            <Card style={styles.noDevice}>
              <Ionicons name="phone-portrait-outline" size={26} color={colors.accent} />
              <Text style={styles.noDeviceTitle}>Só este aparelho por enquanto</Text>
              <Text style={styles.noDeviceText}>
                Abra o app em outro celular ou computador e entre com a mesma conta neste servidor.
                O aparelho aparece aqui e você poderá enviar arquivos para ele.
              </Text>
            </Card>
          ) : (
            <View style={styles.list}>
              {others.map((device) => (
                <Card key={device.id} style={styles.deviceRow}>
                  <View style={styles.iconSoft}>
                    <Ionicons
                      name={
                        device.platform === 'ios'
                          ? 'phone-portrait-outline'
                          : device.platform === 'web'
                            ? 'desktop-outline'
                            : 'phone-portrait-outline'
                      }
                      size={20}
                      color={colors.accent}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.deviceName}>{device.name}</Text>
                    <Text style={styles.meta}>
                      {platformLabel(device.platform)} · visto {formatRelative(device.last_seen_ms)}
                    </Text>
                  </View>
                  <Pill
                    label={device.push_enabled ? 'Push ativo' : 'Sem push'}
                    tone={device.push_enabled ? 'success' : 'neutral'}
                    icon={device.push_enabled ? 'notifications-outline' : 'notifications-off-outline'}
                  />
                </Card>
              ))}
            </View>
          )}
        </View>

        <Notice
          icon="arrow-forward-circle-outline"
          text="Para trocar um arquivo, compartilhe-o de qualquer app e escolha Cais, ou use a aba Enviar. O destino precisa ter o Cais instalado e já ter entrado neste servidor."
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
  currentCard: { gap: 14 },
  currentHeader: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: {
    width: 48,
    height: 48,
    borderRadius: 16,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconSoft: {
    width: 42,
    height: 42,
    borderRadius: 14,
    backgroundColor: colors.accentSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deviceName: { color: colors.ink, fontSize: 15, fontWeight: '800' },
  meta: { color: colors.muted, fontSize: 12, marginTop: 3 },
  count: { color: colors.muted, fontSize: 13, fontWeight: '700' },
  noDevice: { alignItems: 'center', gap: 8, paddingVertical: spacing.lg },
  noDeviceTitle: { color: colors.ink, fontSize: 15.5, fontWeight: '800' },
  noDeviceText: { color: colors.muted, fontSize: 13, lineHeight: 19, textAlign: 'center' },
  list: { gap: 10 },
  deviceRow: { flexDirection: 'row', alignItems: 'center', gap: 11, padding: 13 },
  })
}

