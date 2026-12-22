import { useMemo } from 'react'
import { ScrollView, StyleSheet, Text, View } from 'react-native'
import type { UpdateStatus } from '../api'
import { useAppTheme } from '../ThemeProvider'
import { spacing, type AppColors } from '../theme'
import { formatMoment, updateStatusLabel } from '../updateStatus'
import { Card, GhostButton, Notice, PrimaryButton, SectionHeader } from './ui'

export function UpdatesSection({
  status,
  loaded,
  onRefresh,
}: {
  status: UpdateStatus | null
  loaded: boolean
  onRefresh: () => void
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const rows: Array<[string, string]> = status
    ? [
        ['Versão atual', status.current_version],
        ['Situação', status.enabled ? updateStatusLabel(status.last_status) : 'desativada no config'],
        ['Versão disponível', status.available_version ?? 'n/d'],
        ['Última checagem', formatMoment(status.last_check_ms)],
        ['Última aplicação', formatMoment(status.last_apply_ms)],
      ]
    : []
  return (
    <View style={styles.root}>
      <SectionHeader
        title="Atualizações"
        subtitle="Assinada com Ed25519 e rollback"
        right={<GhostButton title="Atualizar" icon="refresh-outline" tone="accent" compact onPress={onRefresh} />}
      />
      <ScrollView contentContainerStyle={styles.content}>
        {!loaded ? (
          <Notice text="Lendo o estado da atualização…" />
        ) : !status ? (
          <Notice
            tone="error"
            text="Não foi possível ler o estado. O timer de atualização pode não estar instalado; rode `cais doctor` no servidor."
          />
        ) : (
          <>
            <Card style={{ gap: 10 }}>
              {rows.map(([label, value]) => (
                <View key={label} style={styles.row}>
                  <Text style={styles.label}>{label}</Text>
                  <Text style={styles.value} selectable>
                    {value}
                  </Text>
                </View>
              ))}
            </Card>
            {status.last_error ? <Notice text={status.last_error} tone="error" /> : null}
            <Notice
              text="A checagem roda a cada 15 minutos e instala a release mais nova assim que ela aparece. O download, a verificação da assinatura e a troca do binário são feitos por um processo root do systemd; esta tela só mostra o estado."
            />
            <PrimaryButton title="Atualizar estado" icon="refresh-outline" onPress={onRefresh} />
          </>
        )}
      </ScrollView>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    content: { paddingHorizontal: spacing.md, paddingBottom: 40, gap: 12 },
    row: { gap: 2, paddingBottom: 8, borderBottomWidth: 1, borderBottomColor: colors.line },
    label: { color: colors.muted, fontSize: 11.5, fontWeight: '700' },
    value: { color: colors.ink, fontSize: 14, fontFamily: 'monospace' },
  })
}
