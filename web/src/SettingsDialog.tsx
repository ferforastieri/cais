import { useEffect, useRef, useState, type FormEvent } from 'react'

import {
  addRootSetting,
  friendlyError,
  getRootSettings,
  removeRootSetting,
  updateRootSetting,
  type RootSetting,
} from './api'
import { DialogPanel } from './DialogPanel'

type SettingsDialogProps = {
  onClose: () => void
  onChanged: () => void | Promise<void>
}

export function SettingsDialog({ onClose, onChanged }: SettingsDialogProps) {
  const [roots, setRoots] = useState<RootSetting[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [path, setPath] = useState('')
  const [readOnly, setReadOnly] = useState(false)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let active = true
    getRootSettings()
      .then((payload) => {
        if (active) {
          setRoots(payload.roots)
        }
      })
      .catch((error) => {
        if (active) {
          setFailure(friendlyError(error, 'não foi possível carregar as pastas permitidas'))
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false)
        }
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  useEffect(() => {
    if (!loading) {
      closeRef.current?.focus()
    }
  }, [loading])

  async function run(action: () => Promise<void>): Promise<void> {
    if (busy) {
      return
    }
    setBusy(true)
    setFailure(null)
    try {
      await action()
      await onChanged()
    } catch (error) {
      setFailure(friendlyError(error, 'não foi possível salvar as pastas permitidas'))
    } finally {
      setBusy(false)
    }
  }

  async function addRoot(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const target = path.trim()
    if (!target) {
      setFailure('informe o caminho da pasta')
      return
    }
    await run(async () => {
      const payload = await addRootSetting({
        name: name.trim() || undefined,
        path: target,
        read_only: readOnly,
      })
      setRoots(payload.roots)
      setName('')
      setPath('')
      setReadOnly(false)
    })
  }

  async function toggleReadOnly(root: RootSetting): Promise<void> {
    await run(async () => {
      const payload = await updateRootSetting(root.name, { read_only: !root.read_only })
      setRoots(payload.roots)
    })
  }

  async function removeRoot(root: RootSetting): Promise<void> {
    await run(async () => {
      await removeRootSetting(root.name)
      setRoots((previous) => previous.filter((item) => item.name !== root.name))
    })
  }

  return (
    <div
      className="ws-scrim ws-open"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <DialogPanel
        className="ws-settings-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ws-settings-title"
      >
        <header className="ws-agent-head">
          <div className="ws-agent-mark" aria-hidden="true">
            <img src="/favicon.svg" alt="" />
          </div>
          <div>
            <h2 id="ws-settings-title">Pastas permitidas</h2>
            <p>O Cais acessa somente as pastas listadas aqui. Use / para ver o servidor inteiro.</p>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="ws-icon-btn"
            aria-label="Fechar"
            onClick={onClose}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="m6 6 12 12M18 6 6 18" strokeLinecap="round" />
            </svg>
          </button>
        </header>

        <div className="ws-settings-body">
          {loading ? (
            <p className="ws-settings-empty">Carregando pastas permitidas…</p>
          ) : roots.length === 0 ? (
            <p className="ws-settings-empty">
              Nenhuma pasta permitida. Adicione um caminho abaixo, por exemplo / ou /home.
            </p>
          ) : (
            <ul className="ws-settings-list" aria-label="Pastas permitidas">
              {roots.map((root) => (
                <li key={root.name} className="ws-settings-row">
                  <div className="ws-settings-info">
                    <strong>{root.name}</strong>
                    {root.read_only && <span className="ws-settings-badge">somente leitura</span>}
                    <code>{root.path}</code>
                  </div>
                  <div className="ws-settings-actions">
                    <button
                      type="button"
                      className="ws-ghost-btn"
                      disabled={busy}
                      onClick={() => void toggleReadOnly(root)}
                    >
                      {root.read_only ? 'Permitir escrita' : 'Somente leitura'}
                    </button>
                    <button
                      type="button"
                      className="ws-ghost-btn ws-danger-btn"
                      disabled={busy}
                      onClick={() => void removeRoot(root)}
                    >
                      Remover
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <form className="ws-settings-form" onSubmit={(event) => void addRoot(event)}>
            <h3>Adicionar pasta</h3>
            <div className="ws-settings-fields">
              <label>
                Nome
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Ex.: Sistema"
                  maxLength={64}
                />
              </label>
              <label>
                Caminho da pasta
                <input
                  value={path}
                  onChange={(event) => setPath(event.target.value)}
                  placeholder="/ ou /home/usuario/Documentos"
                  required
                  spellCheck={false}
                />
              </label>
            </div>
            <label className="ws-settings-check">
              <input
                type="checkbox"
                checked={readOnly}
                onChange={(event) => setReadOnly(event.target.checked)}
              />
              Somente leitura (sem editar, enviar ou apagar)
            </label>
            <div className="ws-settings-submit">
              <button
                type="submit"
                className="ws-primary-btn"
                disabled={busy || !path.trim()}
              >
                {busy ? 'Salvando…' : 'Adicionar pasta'}
              </button>
              <span className="ws-settings-hint">
                Pastas novas entram com leitura, escrita e exclusão liberadas.
              </span>
            </div>
          </form>

          {failure && (
            <p role="alert" className="ws-agent-error ws-settings-error">
              {failure}
            </p>
          )}
        </div>

        <div className="ws-agent-foot">
          <span className="ws-status-dot ws-connected" />
          <span>Arquivos apagados vão para a lixeira e podem ser restaurados.</span>
          <button type="button" className="ws-ghost-btn" onClick={onClose}>
            Concluir
          </button>
        </div>
      </DialogPanel>
    </div>
  )
}
