import fs from 'node:fs/promises'
import path from 'node:path'
import type { ExportFormat } from '../schema.js'
import { writeExportHtml } from './html.js'
import { type ExportWriterPayload, writeMessagesJson } from './json.js'
import { deduplicateAndSortMessages, rewriteCanonicalJsonl } from './jsonl.js'
import { writeExportMarkdown } from './markdown.js'

export * from './jsonl.js'
export * from './json.js'
export * from './markdown.js'
export * from './html.js'

export async function writeSelectedFormats(
  groupDir: string,
  formats: ExportFormat[],
  payload: ExportWriterPayload,
): Promise<string[]> {
  await fs.mkdir(groupDir, { recursive: true })

  const canonicalMessages = deduplicateAndSortMessages(payload.messages)
  const canonicalPayload: ExportWriterPayload = {
    ...payload,
    messages: canonicalMessages,
  }

  const seen = new Set<ExportFormat>()
  const writtenPaths: string[] = []

  for (const format of formats) {
    if (seen.has(format)) continue
    seen.add(format)

    switch (format) {
      case 'jsonl': {
        const filePath = path.join(groupDir, 'messages.jsonl')
        await rewriteCanonicalJsonl(filePath, canonicalMessages)
        writtenPaths.push(filePath)
        break
      }
      case 'json': {
        const filePath = path.join(groupDir, 'messages.json')
        await writeMessagesJson(filePath, canonicalPayload)
        writtenPaths.push(filePath)
        break
      }
      case 'md': {
        const filePath = path.join(groupDir, 'export.md')
        await writeExportMarkdown(filePath, canonicalPayload)
        writtenPaths.push(filePath)
        break
      }
      case 'html': {
        const filePath = path.join(groupDir, 'export.html')
        await writeExportHtml(filePath, canonicalPayload)
        writtenPaths.push(filePath)
        break
      }
    }
  }

  return writtenPaths
}
