import { useVideoPlayer, VideoView } from 'expo-video'
import { useEffect, useState } from 'react'
import { Platform, View } from 'react-native'
import { apiUrl, authHeaders, serverFetch } from '../api'
import { GhostButton, Notice, Spinner } from './ui'

const SLOW_RESPONSE_MS = 15_000
const BLOB_LIMIT_BYTES = 64 * 1024 * 1024

type Props = { path: string; size: number }

export function VideoPreview(props: Props) {
  const [attempt, retry] = useState(0)
  return <Attempt key={attempt} {...props} retry={() => retry(attempt + 1)} />
}

function Attempt({ path, size, retry }: Props & { retry: () => void }) {
  const [uri, setUri] = useState(Platform.OS === 'web' ? '' : apiUrl(path))
  const [error, setError] = useState('')
  const [waiting, setWaiting] = useState(true)

  useEffect(() => {
    if (!waiting || error) return
    const timer = setTimeout(
      () => setError('O vídeo demorou para responder. Confira a conexão e tente novamente.'),
      SLOW_RESPONSE_MS,
    )
    return () => clearTimeout(timer)
  }, [waiting, error])

  useEffect(() => {
    if (Platform.OS !== 'web' || error) return
    let cancelled = false
    let cleanup: () => void = () => undefined
    const url = apiUrl(path)
    const sameOrigin = new URL(url, location.href).origin === location.origin

    const startWorker = (worker: ServiceWorker) => {
      // Only this tab can authorize the specific preview while it is mounted.
      const route = '/__cais_video/' + crypto.randomUUID()
      const respond = (event: MessageEvent) => {
        if (event.source === navigator.serviceWorker.controller && event.data?.preview === route) {
          event.ports[0]?.postMessage({ path, headers: authHeaders() })
        }
      }
      navigator.serviceWorker.addEventListener('message', respond)
      cleanup = () => {
        navigator.serviceWorker.removeEventListener('message', respond)
        worker.postMessage({ type: 'STOP_VIDEO', preview: route })
      }
      setUri(route)
    }

    const startBlob = () => {
      // Legacy HTTP contexts cannot intercept video requests to add a Bearer header.
      if (size > BLOB_LIMIT_BYTES) {
        setError(
          sameOrigin
            ? 'Não foi possível ativar a reprodução por trechos agora. Recarregue a página ou use Baixar.'
            : 'Para reproduzir vídeos grandes, abra o Cais no mesmo endereço HTTPS do servidor ou use Baixar.',
        )
        return
      }
      const controller = new AbortController()
      let local = ''
      serverFetch(url, { headers: authHeaders(), signal: controller.signal })
        .then((response) => {
          if (!response.ok) throw new Error()
          return response.blob()
        })
        .then((blob) => {
          if (controller.signal.aborted) return
          local = URL.createObjectURL(blob)
          setUri(local)
        })
        .catch((error) => {
          if (!controller.signal.aborted) {
            setError(
              error instanceof Error && error.message && !/failed to fetch|network/i.test(error.message)
                ? error.message
                : 'Falha ao carregar o vídeo.',
            )
          }
        })
      cleanup = () => {
        controller.abort()
        if (local) URL.revokeObjectURL(local)
      }
    }

    const boot = async () => {
      if (sameOrigin && 'serviceWorker' in navigator) {
        const container = navigator.serviceWorker
        const registration = await container.getRegistration().catch(() => undefined)
        if (cancelled) return
        if (registration) {
          await Promise.race([
            container.ready.catch(() => null),
            new Promise((resolve) => setTimeout(resolve, 1200)),
          ])
          if (cancelled) return
          if (!container.controller) {
            await new Promise<void>((resolve) => {
              const done = () => {
                container.removeEventListener('controllerchange', done)
                clearTimeout(timer)
                resolve()
              }
              const timer = setTimeout(done, 800)
              container.addEventListener('controllerchange', done)
              cleanup = () => {
                clearTimeout(timer)
                container.removeEventListener('controllerchange', done)
              }
            })
          }
          if (cancelled) return
          const worker = container.controller
          if (worker) {
            startWorker(worker)
            return
          }
        }
      }
      startBlob()
    }
    void boot()
    return () => {
      cancelled = true
      cleanup()
    }
  }, [path, size, error])

  if (error) {
    return (
      <Notice
        tone="error"
        text={error}
        action={<GhostButton title="Tentar novamente" onPress={retry} />}
      />
    )
  }
  return (
    <View style={{ flex: 1, minHeight: 300 }}>
      {waiting && <Spinner label="Carregando vídeo…" />}
      {uri && <Player uri={uri} onWaiting={setWaiting} onError={setError} />}
    </View>
  )
}

function Player({
  uri,
  onWaiting,
  onError,
}: {
  uri: string
  onWaiting: (waiting: boolean) => void
  onError: (error: string) => void
}) {
  const player = useVideoPlayer(
    {
      uri,
      contentType: 'progressive',
      headers: Platform.OS === 'web' ? undefined : authHeaders(),
    },
    (instance) => {
      if (Platform.OS === 'android') {
        instance.bufferOptions = {
          minBufferForPlayback: 0.75,
          preferredForwardBufferDuration: 15,
          maxBufferBytes: 32 * 1024 * 1024,
        }
      }
    },
  )

  useEffect(() => {
    function update(status: string) {
      if (status === 'error') {
        onError(
          'Não foi possível reproduzir. Verifique a conexão ou baixe o vídeo para abrir em outro app.',
        )
      }
      onWaiting(status !== 'readyToPlay')
    }
    const listener = player.addListener('statusChange', ({ status }) => update(status))
    update(player.status)
    return () => listener.remove()
  }, [player, onWaiting, onError])

  return (
    <VideoView
      player={player}
      style={{ flex: 1, minHeight: 260 }}
      nativeControls
      contentFit="contain"
    />
  )
}
