export type AppSection = 'home' | 'files' | 'transfer' | 'profile'
export type FilesMode = 'browse' | 'trash'

export type AndroidBackState = {
  searchOpen: boolean
  section: AppSection
  filesMode: FilesMode
  folderPath: string
}

export type AndroidBackAction =
  | { type: 'close-search' }
  | { type: 'files-browse' }
  | { type: 'parent-folder'; path: string }
  | { type: 'home' }
  | { type: 'exit' }

/**
 * Decide a reação do botão físico de voltar do Android.
 * A busca do topo fecha primeiro; em Arquivos, a Lixeira volta para a lista e
 * uma pasta volta para a pasta pai; nas demais abas volta para Início. Só em
 * Início, sem nada aberto, devolve `exit` para o Android fechar o app.
 */
export function resolveAndroidBack(state: AndroidBackState): AndroidBackAction {
  if (state.searchOpen) return { type: 'close-search' }
  if (state.section === 'files') {
    if (state.filesMode === 'trash') return { type: 'files-browse' }
    if (state.folderPath) {
      const parent = state.folderPath.split('/').filter(Boolean).slice(0, -1).join('/')
      return { type: 'parent-folder', path: parent }
    }
    return { type: 'home' }
  }
  if (state.section !== 'home') return { type: 'home' }
  return { type: 'exit' }
}
