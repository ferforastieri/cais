import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { UploadSource } from './api'

const WORD_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export function isWordDocument(name: string): boolean {
  return /\.docx$/i.test(name)
}

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function extractDocxText(bytes: Uint8Array): string {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes)
  } catch {
    throw new Error('o arquivo não parece ser um DOCX válido')
  }
  const document = files['word/document.xml']
  if (!document) throw new Error('o DOCX não contém word/document.xml')
  const xml = strFromU8(document)
  const paragraphs = xml
    .split(/<w:p(?:\s[^>]*)?>/)
    .slice(1)
    .map((chunk) => {
      const body = chunk.split(/<\/w:p>/)[0] ?? chunk
      let line = ''
      const tokens = /<w:(?:t|instrText)(?:\s[^>]*)?>([\s\S]*?)<\/w:(?:t|instrText)>|<w:tab\s*\/>|<w:br\s*\/>/g
      let match: RegExpExecArray | null
      while ((match = tokens.exec(body))) {
        if (match[1] !== undefined) line += decodeXml(match[1])
        else if (match[0].startsWith('<w:tab')) line += '\t'
        else line += '\n'
      }
      return line
    })
  return paragraphs.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
}

export function createDocxBytes(text: string): Uint8Array {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const paragraphs = lines
    .map((line) => {
      if (!line) return '<w:p/>'
      return `<w:p><w:r><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r></w:p>`
    })
    .join('')
  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:body>${paragraphs}` +
    `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>` +
    `<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/>` +
    `</w:sectPr></w:body></w:document>`
  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `</Types>`
  const rootRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
    `</Relationships>`
  return zipSync(
    {
      '[Content_Types].xml': strToU8(contentTypes),
      '_rels/.rels': strToU8(rootRels),
      'word/document.xml': strToU8(documentXml),
    },
    { level: 6 },
  )
}

export function uploadSourceFromBytes(name: string, type: string, bytes: Uint8Array): UploadSource {
  const blob = new Blob([bytes as unknown as BlobPart], { type })
  return {
    name,
    size: bytes.byteLength,
    type,
    lastModified: Date.now(),
    async slice(start, end) {
      return blob.slice(start, end, type)
    },
  }
}

export function wordUploadSource(name: string, text: string): UploadSource {
  return uploadSourceFromBytes(name, WORD_MIME, createDocxBytes(text))
}
