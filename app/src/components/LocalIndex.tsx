import { useEffect, useState } from 'react'
import { Text, View } from 'react-native'
import { getJson, sendJson, friendlyError } from '../api'
import { useAppTheme } from '../ThemeProvider'
import { fonts } from '../theme'
import { Notice, GhostButton, PrimaryButton, Spinner } from './ui'

type Status = {
  sources: { name: string }[]
  job: null | {
    name: string
    phase: string
    processed: number
    updated: number
    errors: number
    skipped: number
  }
}
export function LocalIndex() {
  const { colors } = useAppTheme()
  const [status, setStatus] = useState<Status>()
  const [name, choose] = useState('')
  const [error, fail] = useState('')
  const [revision, refresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const active = status?.job?.phase === 'indexando'
  const selected = active || !name ? status?.job?.name : name
  const source = status?.sources.find((s) => s.name === selected) ?? status?.sources[0]
  const job = source?.name === status?.job?.name ? status?.job : null
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let retry = 1000
    async function load() {
      try {
        const value = await getJson<Status>('/api/photos/sources', controller.signal)
        if (controller.signal.aborted) return
        fail('')
        retry = 1000
        setStatus(value)
        if (value.job?.phase === 'indexando') {
          choose(value.job.name)
          timer = setTimeout(load, 900)
        }
      } catch (e) {
        if (!controller.signal.aborted)
          timer = setTimeout(load, (retry = Math.min(60000, retry * 2)))
        if (!controller.signal.aborted)
          fail(friendlyError(e, 'Não foi possível consultar as pastas.'))
      }
    }
    void load()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [revision])
  async function run() {
    if (!source) return
    fail('')
    setBusy(true)
    try {
      await sendJson(
        '/api/photos/scan',
        active ? 'DELETE' : 'POST',
        active ? undefined : { name: source.name },
      )
      refresh((n) => n + 1)
    } catch (e) {
      fail(friendlyError(e, 'Não foi possível iniciar a operação.'))
    } finally {
      setBusy(false)
    }
  }
  if (!source) return null
  return (
    <View testID="local-index" style={{ gap: 8 }}>
      <Text style={{ color: colors.ink, fontFamily: fonts.bold, fontSize: 18 }}>
        Pastas privadas do servidor
      </Text>
      <Text style={{ color: colors.muted }}>
        A indexação inclui em Fotos as imagens e os vídeos da pasta escolhida, sem mover os
        originais.
      </Text>
      {error ? (
        <Notice
          tone="error"
          text={error}
          action={
            <GhostButton
              title="Tentar novamente"
              onPress={() => {
                fail('')
                refresh((n) => n + 1)
              }}
            />
          }
        />
      ) : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
        {status?.sources.map((s) => (
          <GhostButton
            key={s.name}
            disabled={active}
            title={s.name}
            tone={source?.name === s.name ? 'accent' : 'neutral'}
            icon={source?.name === s.name ? 'checkmark-circle' : 'folder-outline'}
            onPress={() => {
              choose(s.name)
            }}
          />
        ))}
      </View>
      {job ? (
        <View testID="index-result" accessibilityLiveRegion="polite" style={{ gap: 6 }}>
          <Text style={{ color: colors.ink, fontFamily: fonts.bold }}>
            {job.name} · {job.phase}
          </Text>
          {active ? <Spinner /> : null}
          <Text style={{ color: colors.muted }}>
            {job.processed} examinados · {job.updated} novos ou alterados
          </Text>
          <Text style={{ color: job.errors ? colors.danger : colors.muted }}>
            {job.skipped} ignorados · {job.errors} erros
          </Text>
          {job.errors > 0 ? (
            <Notice tone="warning" text="Confira a montagem e as permissões de leitura da pasta." />
          ) : null}
        </View>
      ) : null}
      <PrimaryButton
        loading={busy}
        title={active ? 'Interromper' : 'Indexar biblioteca'}
        icon={active ? 'stop-circle-outline' : 'folder-open-outline'}
        onPress={() => void run()}
      />
    </View>
  )
}
