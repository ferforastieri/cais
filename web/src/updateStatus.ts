import { useCallback, useEffect, useState } from 'react'

import { getJson, type UpdateStatus } from './api'

/// Estados em que a última tentativa deixou o servidor em risco ou sem
/// atualização. `sem_release` e `outside_window` não são falhas de segurança.
const FAILURE_STATUSES = new Set([
  'check_failed',
  'download_falhou',
  'manifesto_invalido',
  'assinatura_invalida',
  'arquitetura_invalida',
  'hash_invalido',
  'aplicacao_falhou',
  'rolled_back',
  'rollback_failed',
  'sem_permissao',
  'sem_systemd',
  'diretorio_inseguro',
  'estado_invalido',
  'snapshot_falhou',
  'reconciliacao_falhou',
  'rollback_falhou',
  'espaco_insuficiente',
])

export function updateFailureMessage(status: UpdateStatus | null): string | null {
  if (!status || !FAILURE_STATUSES.has(status.last_status)) {
    return null
  }

  switch (status.last_status) {
    case 'check_failed':
      return 'não foi possível consultar a release.'
    case 'download_falhou':
      return 'não foi possível baixar a release.'
    case 'manifesto_invalido':
      return 'o manifesto da release é inválido; nada foi instalado.'
    case 'assinatura_invalida':
      return 'a assinatura do manifesto não confere; nada foi instalado.'
    case 'arquitetura_invalida':
      return 'o manifesto é de outra arquitetura; nada foi instalado.'
    case 'hash_invalido':
      return 'o SHA-256 do binário não confere; nada foi instalado.'
    case 'aplicacao_falhou':
      return 'não foi possível instalar o binário novo.'
    case 'rolled_back':
      return 'a versão nova não passou no health check e o binário anterior foi restaurado.'
    case 'rollback_failed':
      return 'a versão nova falhou e o rollback também falhou; verifique o serviço no servidor.'
    case 'sem_permissao':
      return 'o processo de atualização não tinha permissão para trocar o binário.'
    case 'sem_systemd':
      return 'o systemd não está disponível para reiniciar o serviço.'
    case 'diretorio_inseguro':
      return 'o diretório do binário ou do estado tem permissão insegura.'
    case 'estado_invalido':
      return 'não foi possível ler o estado da atualização.'
    case 'snapshot_falhou':
      return 'não foi possível tirar o snapshot do banco; nada foi instalado.'
    case 'reconciliacao_falhou':
      return 'o serviço ficou em uma versão diferente do binário; reinicie e verifique.'
    case 'rollback_falhou':
      return 'o rollback do banco falhou; verifique o serviço e o banco no servidor.'
    case 'espaco_insuficiente':
      return 'não há espaço para o snapshot e o rollback; a atualização não começou.'
    default:
      return status.last_error ?? 'a atualização falhou.'
  }
}

export function updateStatusLabel(status: string): string {
  switch (status) {
    case 'never':
      return 'nenhuma checagem ainda'
    case 'up_to_date':
      return 'em dia'
    case 'update_available':
      return 'atualização disponível'
    case 'applied':
      return 'atualizada com sucesso'
    case 'rolled_back':
      return 'revertida para a versão anterior'
    case 'rollback_failed':
      return 'falhou sem rollback'
    case 'sem_release':
      return 'nenhuma release publicada'
    case 'check_failed':
      return 'falha ao consultar a release'
    case 'download_falhou':
      return 'falha no download'
    case 'manifesto_invalido':
      return 'manifesto inválido'
    case 'assinatura_invalida':
      return 'assinatura inválida'
    case 'arquitetura_invalida':
      return 'arquitetura incompatível'
    case 'hash_invalido':
      return 'hash do binário inválido'
    case 'aplicacao_falhou':
      return 'falha ao instalar'
    case 'sem_permissao':
      return 'sem permissão'
    case 'sem_systemd':
      return 'systemd indisponível'
    case 'diretorio_inseguro':
      return 'diretório inseguro'
    case 'estado_invalido':
      return 'estado ilegível'
    case 'snapshot_falhou':
      return 'falha no snapshot do banco'
    case 'reconciliacao_falhou':
      return 'reconciliação falhou'
    case 'rollback_falhou':
      return 'rollback do banco falhou'
    case 'espaco_insuficiente':
      return 'espaço insuficiente'
    case 'desativada':
      return 'desativada'
    default:
      return 'estado desconhecido'
  }
}

export function formatMoment(milliseconds: number): string {
  if (!milliseconds) {
    return 'nunca'
  }
  return new Date(milliseconds).toLocaleString('pt-BR')
}

export function useUpdateStatus(): {
  status: UpdateStatus | null
  loaded: boolean
  failure: string | null
  refresh: () => void
} {
  const [status, setStatus] = useState<UpdateStatus | null>(null)
  const [loaded, setLoaded] = useState(false)

  const refresh = useCallback(() => {
    getJson<UpdateStatus>('/api/update/status')
      .then((payload) => {
        setStatus(payload)
        setLoaded(true)
      })
      .catch(() => {
        setStatus(null)
        setLoaded(true)
      })
  }, [])

  useEffect(() => {
    refresh()
    const timer = window.setInterval(refresh, 60_000)
    return () => window.clearInterval(timer)
  }, [refresh])

  return { status, loaded, failure: updateFailureMessage(status), refresh }
}
