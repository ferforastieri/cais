import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { UpdateStatus } from './api'
import { UpdateAlert, UpdateDrawer } from './UpdatePanel'
import { updateFailureMessage, updateStatusLabel } from './updateStatus'

function status(overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    enabled: true,
    interval_hours: 24,
    maintenance_window: '03:00-05:00',
    current_version: '0.1.1',
    last_check_ms: 1_700_000_000_000,
    last_attempt_ms: 1_700_000_000_000,
    last_apply_ms: 0,
    last_error_ms: 0,
    last_status: 'up_to_date',
    available_version: null,
    last_error: null,
    ...overrides,
  }
}

describe('UpdatePanel', () => {
  it('destaca assinatura inválida e abre os detalhes', () => {
    const onOpen = vi.fn()
    const saved = status({
      last_status: 'assinatura_invalida',
      available_version: '0.2.0',
      last_error: 'a assinatura Ed25519 do manifesto não confere',
    })

    render(
      <>
        <UpdateAlert failure={updateFailureMessage(saved)} onOpen={onOpen} />
        <UpdateDrawer status={saved} loaded onClose={vi.fn()} onRefresh={vi.fn()} />
      </>,
    )

    expect(screen.getByRole('alert')).toHaveTextContent('assinatura')
    expect(screen.getByText('assinatura inválida')).toBeInTheDocument()
    expect(screen.getByText('a assinatura Ed25519 do manifesto não confere')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Detalhes' }))
    expect(onOpen).toHaveBeenCalledOnce()
  })

  it('explica rollback e mantém a versão anterior visível', () => {
    const saved = status({
      last_status: 'rolled_back',
      available_version: '0.2.0',
      last_error: 'o serviço não respondeu ao health check',
    })

    render(<UpdateDrawer status={saved} loaded onClose={vi.fn()} onRefresh={vi.fn()} />)

    expect(screen.getByText('revertida para a versão anterior')).toBeInTheDocument()
    expect(screen.getByText('0.2.0')).toBeInTheDocument()
    expect(screen.getByText('o serviço não respondeu ao health check')).toBeInTheDocument()
  })

  it('destaca arquitetura incompatível', () => {
    const saved = status({ last_status: 'arquitetura_invalida' })
    expect(updateFailureMessage(saved)).toContain('arquitetura')
    expect(updateStatusLabel('arquitetura_invalida')).toBe('arquitetura incompatível')
  })

  it('trata falhas de snapshot, reconciliação e rollback como alerta', () => {
    for (const [statusCode, label] of [
      ['snapshot_falhou', 'falha no snapshot do banco'],
      ['reconciliacao_falhou', 'reconciliação falhou'],
      ['rollback_falhou', 'rollback do banco falhou'],
      ['espaco_insuficiente', 'espaço insuficiente'],
    ] as const) {
      const saved = status({ last_status: statusCode })
      expect(updateFailureMessage(saved)).not.toBeNull()
      expect(updateStatusLabel(statusCode)).toBe(label)
    }
  })

  it('não trata release ausente ou versão em dia como falha', () => {
    expect(updateFailureMessage(status())).toBeNull()
    expect(updateFailureMessage(status({ last_status: 'sem_release' }))).toBeNull()
    expect(updateFailureMessage(status({ last_status: 'never' }))).toBeNull()
    expect(updateStatusLabel('sem_release')).toBe('nenhuma release publicada')
  })

  it('mostra estado indisponível quando o endpoint não responde', () => {
    render(
      <UpdateDrawer
        status={null}
        loaded
        onClose={vi.fn()}
        onRefresh={vi.fn()}
      />,
    )

    expect(screen.getByRole('alert')).toHaveTextContent('Não foi possível ler o estado')
  })
})
