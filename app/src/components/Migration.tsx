import { useEffect, useState } from 'react'
import { Text, View } from 'react-native'
import { getJson, sendJson, friendlyError } from '../api'
import { useAppTheme } from '../ThemeProvider'
import { fonts } from '../theme'
import { Card, Field, Notice, GhostButton, PrimaryButton, Spinner } from './ui'

type Status = {
  sources: {
    name: string
    immich: boolean
    ready: boolean
    done: boolean
    hidden: number
    pending?: { id: number; path: string }
  }[]
  job: null | {
    name: string
    phase: string
    processed: number
    updated: number
    errors: number
    skipped: number
    matched: number
    unmatched: number
  }
}
export function Migration() {
  const { colors } = useAppTheme()
  const [status, setStatus] = useState<Status>()
  const [name, choose] = useState('')
  const [key, setKey] = useState('')
  const [error, fail] = useState('')
  const [revision, refresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const active = status?.job?.phase === 'indexando' || status?.job?.phase === 'sincronizando'
  const selected = active || !name ? status?.job?.name : name
  const source = status?.sources.find((s) => s.name === selected) ?? status?.sources[0]
  const job = source?.name === status?.job?.name ? status?.job : null
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const value = await getJson<Status>('/api/photos/sources', controller.signal)
        if (controller.signal.aborted) return
        setStatus(value)
        if (value.job && ['indexando', 'sincronizando'].includes(value.job.phase)) {
          choose(value.job.name)
          setKey('')
        }
        if (['indexando', 'sincronizando'].includes(value.job?.phase ?? ''))
          timer = setTimeout(load, 900)
      } catch (e) {
        if (!controller.signal.aborted)
          fail(friendlyError(e, 'Não foi possível consultar a migração.'))
      }
    }
    void load()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [revision])
  const [confirm, ask] = useState('')
  async function decide(body: object) {
    setBusy(true)
    try {
      await sendJson('/api/photos/scan', 'POST', { name: source?.name, ...body })
      ask('')
      setKey('')
      refresh((n) => n + 1)
    } catch (e) {
      fail(friendlyError(e, 'Não foi possível confirmar.'))
    } finally {
      setBusy(false)
    }
  }
  async function run() {
    if (!source) return
    fail('')
    setBusy(true)
    setKey('')
    try {
      await sendJson(
        '/api/photos/scan',
        active ? 'DELETE' : 'POST',
        active ? undefined : { name: source.name, key: source.immich && key ? key : undefined },
      )
      refresh((n) => n + 1)
    } catch (e) {
      fail(friendlyError(e, 'Não foi possível iniciar a operação.'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card testID="migration">
      <Text style={{ color: colors.ink, fontFamily: fonts.bold, fontSize: 18 }}>
        Migrar fotos e vídeos
      </Text>
      <Text style={{ color: colors.muted }}>
        Os originais ficam no HD. O Cais lê apenas as pastas privadas vinculadas à sua conta pelo
        administrador.
      </Text>
      {error ? (
        <Notice
          tone="error"
          text={error}
          action={
            <GhostButton
              title="Atualizar"
              onPress={() => {
                fail('')
                refresh((n) => n + 1)
              }}
            />
          }
        />
      ) : null}
      {!status && !error ? <Spinner /> : null}
      {status && !source ? (
        <Notice text="Nenhuma origem privada configurada. Peça ao administrador para vincular uma pasta no cais.toml." />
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
              setKey('')
              choose(s.name)
            }}
          />
        ))}
      </View>
      {source?.immich && !active ? (
        <>
          <Field
            label="Chave de leitura do Immich"
            secureTextEntry
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect={false}
            value={key}
            onChangeText={setKey}
            placeholder="Opcional após a primeira importação"
          />
          <Text style={{ color: colors.muted }}>
            Contrato Immich 2.5.6. A chave vale só para esta execução. Sem ela, itens novos ou
            alterados ficam indisponíveis até confirmar a visibilidade no Immich. Revogações no
            Immich não se propagam. O titular gerencia o acesso em Álbuns no Cais.
          </Text>
        </>
      ) : null}
      {job ? (
        <View testID="migration-result" accessibilityLiveRegion="polite" style={{ gap: 6 }}>
          <Text style={{ color: colors.ink, fontFamily: fonts.bold }}>
            {job.name} · {job.phase}
          </Text>
          {active ? <Spinner /> : null}
          <Text style={{ color: colors.muted }}>
            {job.processed} examinados · {job.updated} novos ou alterados · {job.matched} associados
            ao Immich
          </Text>
          <Text style={{ color: job.errors ? colors.danger : colors.muted }}>
            {job.skipped} ignorados · {job.unmatched} sem correspondência · {job.errors} erros
          </Text>
          {job.errors > 0 ? (
            <Notice
              tone="warning"
              text="Confira a montagem, as permissões de leitura e, se aplicável, a conexão e a chave do Immich. Retome para revisar os itens pendentes."
            />
          ) : null}
        </View>
      ) : null}
      {source && !active ? (
        <View style={{ gap: 8 }}>
          <Text style={{ color: colors.muted }}>
            {source.hidden ?? 0} indisponíveis, incluindo ocultos e não associados. A migração
            mantém uma única cópia no HD.
          </Text>
          {source.done ? (
            <Text style={{ color: colors.ink }}>
              Migração finalizada. O Cais funciona sem Immich. Indexe novamente para revisar mídias
              novas ou substituídas.
            </Text>
          ) : null}
          {source.pending ? (
            <>
              <Text style={{ color: colors.ink }}>
                Revisar original privado · {source.pending.path}
              </Text>
              <GhostButton
                disabled={busy}
                title="Confirmar como meu"
                onPress={() => void decide({ review: source.pending?.id, approve: true })}
              />
              <GhostButton
                disabled={busy}
                title="Manter oculto"
                onPress={() => void decide({ review: source.pending?.id, approve: false })}
              />
            </>
          ) : null}
          {source.immich && source.ready ? (
            confirm === source.name ? (
              <>
                <Notice
                  tone="warning"
                  text="Confira álbuns e pendências. Itens não confirmados permanecerão ocultos. Esta ação encerra a sincronização com o Immich."
                />
                <PrimaryButton
                  disabled={busy}
                  title="Confirmar e usar só o Cais"
                  onPress={() => void decide({ finish: true })}
                />
                <GhostButton title="Cancelar" onPress={() => ask('')} />
              </>
            ) : (
              <GhostButton title="Finalizar migração" onPress={() => ask(source.name)} />
            )
          ) : null}
        </View>
      ) : null}
      {source ? (
        <PrimaryButton
          loading={busy}
          title={
            active
              ? 'Interromper'
              : job && job.phase !== 'concluído'
                ? 'Retomar'
                : 'Indexar biblioteca'
          }
          icon={active ? 'stop-circle-outline' : 'sync-outline'}
          onPress={() => void run()}
        />
      ) : null}
    </Card>
  )
}
