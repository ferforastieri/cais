import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import App from './App'

describe('App', () => {
  it('apresenta a fundação do Cais', () => {
    render(<App />)

    expect(screen.getByRole('heading', { level: 1, name: 'Cais' })).toBeInTheDocument()
    expect(screen.getByText('Fundação do projeto')).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Próximos painéis' })).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
  })
})
