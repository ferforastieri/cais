import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { UploadQueue, type UploadTask } from './UploadQueue'

function task(overrides: Partial<UploadTask> = {}): UploadTask {
  return {
    id: '1',
    root: 'dados',
    path: 'foto.jpg',
    name: 'foto.jpg',
    size: 10,
    uploaded: 10,
    status: 'done',
    source: 'camera',
    type: 'image/jpeg',
    ...overrides,
  }
}

describe('UploadQueue', () => {
  it('mostra a origem, o tipo e o aviso de EXIF para a câmera', () => {
    render(<UploadQueue tasks={[task()]} onClearFinished={() => undefined} />)
    expect(screen.getByText('câmera')).toBeInTheDocument()
    expect(screen.getByText('image/jpeg')).toBeInTheDocument()
    expect(screen.getByText('EXIF/GPS não removidos')).toBeInTheDocument()
  })

  it('mostra o motivo quando o servidor recusa o arquivo', () => {
    render(
      <UploadQueue
        tasks={[
          task({
            status: 'error',
            source: 'files',
            type: 'text/plain',
            error: 'extensão não permitida',
          }),
        ]}
        onClearFinished={() => undefined}
      />,
    )
    expect(screen.getByText('extensão não permitida')).toBeInTheDocument()
    expect(screen.getByText('arquivo')).toBeInTheDocument()
    expect(screen.getByText('text/plain')).toBeInTheDocument()
  })
})
