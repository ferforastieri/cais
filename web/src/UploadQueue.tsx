import { formatSize } from './api'
import { safeDisplayName } from './display'

export type UploadTask = {
  id: string
  root: string
  path: string
  name: string
  size: number
  uploaded: number
  status: 'queued' | 'uploading' | 'done' | 'error'
  error?: string
  source?: 'files' | 'camera'
  type?: string
}

export function UploadQueue({
  tasks,
  onClearFinished,
}: {
  tasks: UploadTask[]
  onClearFinished: () => void
}) {
  if (tasks.length === 0) {
    return null
  }

  const finished = tasks.filter((task) => task.status === 'done' || task.status === 'error').length

  return (
    <section
      aria-label="Fila de transferência"
      className="rounded-lg border border-cais-line bg-cais-panel p-3"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Transferências</h2>
        {finished > 0 && (
          <button
            type="button"
            onClick={onClearFinished}
            className="cais-small-button"
          >
            Limpar concluídas
          </button>
        )}
      </div>
      <ul className="space-y-2">
        {tasks.map((task) => {
          const percent = task.size === 0 ? 100 : Math.floor((task.uploaded / task.size) * 100)
          return (
            <li key={task.id} data-upload-task={task.id}>
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <span className="min-w-0 truncate font-mono" title={safeDisplayName(task.path)}>
                  {safeDisplayName(task.path)}
                </span>
                <span className={task.status === 'error' ? 'text-cais-danger-ink' : 'text-cais-ink/65'}>
                  {task.status === 'queued' && 'na fila'}
                  {task.status === 'uploading' && `${percent}% de ${formatSize(task.size)}`}
                  {task.status === 'done' && 'concluído'}
                  {task.status === 'error' && (task.error ?? 'falhou')}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-[10px] text-cais-muted">
                <span>{task.source === 'camera' ? 'câmera' : 'arquivo'}</span>
                {task.type && <span>{task.type}</span>}
                {task.source === 'camera' && <span>EXIF/GPS não removidos</span>}
              </div>
              <div
                role="progressbar"
                aria-label={`Progresso de ${safeDisplayName(task.name)}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="mt-1 h-1.5 overflow-hidden rounded bg-cais-line/70"
              >
                <div
                  className={`h-full rounded ${task.status === 'error' ? 'bg-cais-danger' : 'bg-cais-accent'}`}
                  style={{ width: `${task.status === 'done' ? 100 : percent}%` }}
                />
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
