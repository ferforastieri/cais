export function safeDisplayName(value: string): string {
  return Array.from(value)
    .map((character) => {
      const code = character.codePointAt(0) ?? 0
      const control = code < 0x20 || (code >= 0x7f && code <= 0x9f)
      const bidi =
        code === 0x061c ||
        code === 0x200b ||
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        code === 0x2060 ||
        (code >= 0x2066 && code <= 0x2069) ||
        code === 0xfeff
      return control || bidi
        ? `\\u{${code.toString(16).padStart(4, '0')}}`
        : character
    })
    .join('')
}
