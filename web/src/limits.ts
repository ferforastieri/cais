/** Acima destes limites o arquivo abre em leitura simples, sem edição. */
export const EDITOR_MAX_LINES = 2_000
export const EDITOR_MAX_BYTES = 256 * 1024

/** Linhas por requisição no leitor paginado de arquivos grandes. */
export const READER_WINDOW_LINES = 200

export function isLargeText(file: { size: number; total_lines: number }): boolean {
  return file.size > EDITOR_MAX_BYTES || file.total_lines > EDITOR_MAX_LINES
}
