const TEXT_PATTERN =
  /\.(txt|md|markdown|json|ya?ml|toml|ini|cfg|conf|csv|tsv|log|rs|ts|tsx|js|jsx|css|html?|xml|sh|py|go|java|sql)$/i

/** Extensões que o editor trata como texto simples. */
export function isTextLike(name: string): boolean {
  return TEXT_PATTERN.test(name)
}
