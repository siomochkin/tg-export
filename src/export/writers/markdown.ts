import crypto from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  ChatKind,
  ExportedEntity,
  ExportedMedia,
  ExportedMessage,
  ExportedReaction,
  ExportedReplyMarkup,
  ExportedSender,
  ExportedTopic,
} from '../schema.js'
import type { ExportWriterPayload } from './json.js'
import { deduplicateAndSortMessages } from './jsonl.js'

type SupportedMdKind =
  | 'blockquote'
  | 'pre'
  | 'text_link'
  | 'spoiler'
  | 'bold'
  | 'italic'
  | 'strikethrough'
  | 'underline'
  | 'code'

interface NormalizedEntity {
  kind: SupportedMdKind
  start: number
  end: number
  priority: number
  url?: string
  language?: string
}

interface FormatNode {
  kind: 'root' | SupportedMdKind
  start: number
  end: number
  entity?: NormalizedEntity
  children: FormatNode[]
}

const KIND_PRIORITY: Record<SupportedMdKind, number> = {
  blockquote: 0,
  pre: 1,
  text_link: 2,
  spoiler: 3,
  bold: 4,
  italic: 5,
  strikethrough: 6,
  underline: 7,
  code: 8,
}

function normalizeKind(kind: string): SupportedMdKind | null {
  switch (kind) {
    case 'blockquote':
    case 'pre':
    case 'text_link':
    case 'spoiler':
    case 'bold':
    case 'italic':
    case 'strikethrough':
    case 'underline':
    case 'code':
      return kind
    case 'strike':
      return 'strikethrough'
    default:
      return null
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function compareNormalizedEntities(
  a: NormalizedEntity,
  b: NormalizedEntity,
): number {
  if (a.start !== b.start) return a.start - b.start
  if (a.end !== b.end) return b.end - a.end
  return a.priority - b.priority
}

function insertSorted(
  queue: NormalizedEntity[],
  item: NormalizedEntity,
): void {
  let lo = 0
  let hi = queue.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const cur = queue[mid]
    if (cur && compareNormalizedEntities(cur, item) <= 0) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  queue.splice(lo, 0, item)
}

function buildFormatTree(
  text: string,
  entities: ExportedEntity[],
): FormatNode {
  const normalized: NormalizedEntity[] = []
  const len = text.length

  for (const raw of entities) {
    const kind = normalizeKind(raw.kind)
    if (!kind) continue
    if (!Number.isFinite(raw.offset) || !Number.isFinite(raw.length)) continue
    if (raw.length <= 0) continue

    let start = Math.max(0, Math.min(len, Math.trunc(raw.offset)))
    let end = Math.max(0, Math.min(len, Math.trunc(raw.offset + raw.length)))
    if (end <= start) continue

    // Keep UTF-16 surrogate pairs intact
    if (
      start > 0 &&
      start < len &&
      isLowSurrogate(text.charCodeAt(start)) &&
      isHighSurrogate(text.charCodeAt(start - 1))
    ) {
      start -= 1
    }
    if (
      end > 0 &&
      end < len &&
      isLowSurrogate(text.charCodeAt(end)) &&
      isHighSurrogate(text.charCodeAt(end - 1))
    ) {
      end += 1
    }
    if (end <= start) continue

    normalized.push({
      kind,
      start,
      end,
      priority: KIND_PRIORITY[kind],
      url: raw.url,
      language: raw.language,
    })
  }

  normalized.sort(compareNormalizedEntities)

  const root: FormatNode = {
    kind: 'root',
    start: 0,
    end: len,
    children: [],
  }

  const stack: FormatNode[] = [root]
  // Reverse-ordered queue or index-backed sorted queue
  const queue = normalized.slice()

  while (queue.length > 0) {
    const entity = queue.shift()
    if (!entity) break

    while (stack.length > 1) {
      const top = stack[stack.length - 1]
      if (!top || top.end > entity.start) break
      stack.pop()
    }

    const parent = stack[stack.length - 1]
    if (!parent) continue

    // Verbatim nodes (pre, code) do not contain nested markdown formatting
    if (parent.kind === 'pre' || parent.kind === 'code') {
      if (entity.end > parent.end) {
        insertSorted(queue, { ...entity, start: parent.end })
      }
      continue
    }

    // Avoid redundant nested markers of the exact same kind
    const sameKindAncestor = stack.find((node) => node.kind === entity.kind)
    if (sameKindAncestor) {
      if (entity.end > sameKindAncestor.end) {
        insertSorted(queue, { ...entity, start: sameKindAncestor.end })
      }
      continue
    }

    // If partially overlapping parent, split at parent.end
    if (entity.end > parent.end) {
      const headEnd = parent.end
      if (entity.end > headEnd) {
        insertSorted(queue, { ...entity, start: headEnd })
      }
      if (headEnd > entity.start) {
        const headEntity: NormalizedEntity = { ...entity, end: headEnd }
        const node: FormatNode = {
          kind: headEntity.kind,
          start: headEntity.start,
          end: headEntity.end,
          entity: headEntity,
          children: [],
        }
        parent.children.push(node)
        stack.push(node)
      }
      continue
    }

    const node: FormatNode = {
      kind: entity.kind,
      start: entity.start,
      end: entity.end,
      entity,
      children: [],
    }
    parent.children.push(node)
    stack.push(node)
  }

  return root
}

function longestBacktickRun(value: string): number {
  let max = 0
  let cur = 0
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '`') {
      cur += 1
      if (cur > max) max = cur
    } else {
      cur = 0
    }
  }
  return max
}

function formatInlineCode(raw: string): string {
  const ticks = '`'.repeat(longestBacktickRun(raw) + 1)
  const needsPadding =
    raw.startsWith('`') ||
    raw.endsWith('`') ||
    (raw.startsWith(' ') && raw.endsWith(' ') && raw.trim().length > 0)
  return needsPadding ? `${ticks} ${raw} ${ticks}` : `${ticks}${raw}${ticks}`
}

function formatCodeFence(raw: string, language?: string): string {
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(raw) + 1))
  const safeLang = (language ?? '').trim().replace(/[\r\n`\s]+/g, '')
  const body = raw.endsWith('\n') ? raw : `${raw}\n`
  return `${fence}${safeLang}\n${body}${fence}`
}

function wrapInlineMarker(inner: string, open: string, close: string): string {
  if (!inner || inner.trim().length === 0) {
    return inner
  }
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)
  if (!match) {
    return `${open}${inner}${close}`
  }
  const lead = match[1] ?? ''
  const core = match[2] ?? ''
  const trail = match[3] ?? ''
  if (!core) {
    return inner
  }

  // CommonMark inline emphasis cannot cross blank lines; wrap per paragraph
  if (core.includes('\n\n')) {
    const parts = core.split(/(\n{2,})/)
    const wrapped = parts
      .map((part, idx) => {
        if (idx % 2 === 1) return part
        return wrapInlineMarker(part, open, close)
      })
      .join('')
    return `${lead}${wrapped}${trail}`
  }

  return `${lead}${open}${core}${close}${trail}`
}

function sanitizeMarkdownUrl(rawUrl?: string): string | null {
  if (!rawUrl) return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  let normalized: string
  if (/^(https?:|mailto:|tg:)/i.test(trimmed)) {
    normalized = trimmed
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return null
  } else if (/^[\w.-]+\.[a-z]{2,}(\/|$|\?|#)/i.test(trimmed)) {
    normalized = `https://${trimmed}`
  } else {
    return null
  }
  return normalized
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\s+/g, '%20')
}

function escapeMdLinkLabel(value: string): string {
  return value.replace(/([[\]])/g, '\\$1')
}

function encodeRelativeMdPath(relPath: string): string {
  const posix = relPath.replace(/\\/g, '/')
  return posix
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment)
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29'),
    )
    .join('/')
}

function isBlockNode(kind: FormatNode['kind']): boolean {
  return kind === 'pre' || kind === 'blockquote'
}

function renderNode(text: string, node: FormatNode): string {
  if (node.kind === 'code') {
    return formatInlineCode(text.slice(node.start, node.end))
  }
  if (node.kind === 'pre') {
    return formatCodeFence(
      text.slice(node.start, node.end),
      node.entity?.language,
    )
  }

  let inner = ''
  let cursor = node.start
  for (const child of node.children) {
    if (child.start > cursor) {
      inner += text.slice(cursor, child.start)
    }
    const renderedChild = renderNode(text, child)
    if (isBlockNode(child.kind)) {
      if (inner.length > 0 && !inner.endsWith('\n')) {
        inner += '\n'
      }
      inner += renderedChild
      const nextSlice = text.slice(child.end, node.end)
      if (nextSlice.length > 0 && !nextSlice.startsWith('\n')) {
        inner += '\n'
      }
    } else {
      inner += renderedChild
    }
    cursor = child.end
  }
  if (cursor < node.end) {
    inner += text.slice(cursor, node.end)
  }

  switch (node.kind) {
    case 'root':
      return inner
    case 'bold':
      return wrapInlineMarker(inner, '**', '**')
    case 'italic':
      return wrapInlineMarker(inner, '*', '*')
    case 'strikethrough':
      return wrapInlineMarker(inner, '~~', '~~')
    case 'spoiler':
      return wrapInlineMarker(inner, '||', '||')
    case 'underline':
      return wrapInlineMarker(inner, '<u>', '</u>')
    case 'text_link': {
      const safeUrl = sanitizeMarkdownUrl(node.entity?.url)
      if (!safeUrl || inner.trim().length === 0) {
        return inner
      }
      const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)
      const lead = match?.[1] ?? ''
      const core = match?.[2] ?? inner
      const trail = match?.[3] ?? ''
      const escapedLabel = escapeMdLinkLabel(core)
      return `${lead}[${escapedLabel}](${safeUrl})${trail}`
    }
    case 'blockquote':
      return inner
        .split('\n')
        .map((line) => (line.length > 0 ? `> ${line}` : '>'))
        .join('\n')
  }
}

export function renderMessageTextMarkdown(
  text: string,
  entities: ExportedEntity[],
): string {
  if (!text) return ''
  if (!entities || entities.length === 0) return text
  const tree = buildFormatTree(text, entities)
  return renderNode(text, tree)
}

function formatChatKindBadge(kind: ChatKind): string {
  switch (kind) {
    case 'private':
      return 'Private'
    case 'saved':
      return 'Saved Messages'
    case 'bot':
      return 'Bot'
    case 'channel':
      return 'Channel'
    case 'monoforum':
      return 'Channel DM'
    case 'group':
      return 'Group'
    case 'supergroup':
      return 'Supergroup'
    case 'forum':
      return 'Forum'
    case 'gigagroup':
      return 'Gigagroup'
  }
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
}

function formatFileSize(bytes?: number | null): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) {
    return ''
  }
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = bytes / 1024
  let unitIdx = 0
  while (size >= 1024 && unitIdx < units.length - 1) {
    size /= 1024
    unitIdx += 1
  }
  return `${size.toFixed(size >= 100 ? 0 : 1)} ${units[unitIdx]}`
}

function formatDuration(seconds?: number | null): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
    return ''
  }
  const total = Math.max(0, Math.round(seconds))
  const hours = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${mins}:${String(secs).padStart(2, '0')}`
}

function extractIsoDate(msg: ExportedMessage): string {
  if (msg.date && /^\d{4}-\d{2}-\d{2}/.test(msg.date)) {
    return msg.date
  }
  return new Date(msg.dateUnix * 1000).toISOString()
}

function getMessageDay(msg: ExportedMessage): string {
  return extractIsoDate(msg).slice(0, 10)
}

function getMessageTime(msg: ExportedMessage): string {
  const iso = extractIsoDate(msg)
  const match = /T(\d{2}:\d{2}:\d{2})/.exec(iso)
  return match?.[1] ?? '00:00:00'
}

function summarizeMediaLabel(media: ExportedMedia): string {
  switch (media.type) {
    case 'photo':
      return 'Photo'
    case 'video':
      return 'Video'
    case 'animation':
      return 'GIF'
    case 'video_note':
      return 'Video note'
    case 'voice':
      return 'Voice message'
    case 'audio':
      return media.title ? `Audio: ${media.title}` : 'Audio'
    case 'sticker':
      return media.emoji ? `Sticker ${media.emoji}` : 'Sticker'
    case 'document':
      return media.fileName ? `File: ${media.fileName}` : 'Document'
    case 'poll':
      return media.poll ? `Poll: ${media.poll.question}` : 'Poll'
    case 'location':
      return 'Location'
    case 'live_location':
      return 'Live location'
    case 'venue':
      return media.location?.title ? `Venue: ${media.location.title}` : 'Venue'
    case 'contact':
      return media.contact
        ? `Contact: ${media.contact.firstName} ${media.contact.lastName}`.trim()
        : 'Contact'
    case 'webpage':
      return media.webpage?.title ?? media.webpage?.displayUrl ?? 'Webpage'
    case 'dice':
      return media.dice ? `${media.dice.emoji} (${media.dice.value})` : 'Dice'
    case 'todo':
      return media.todo ? `Todo: ${media.todo.title}` : 'Todo list'
    case 'game':
      return media.game ? `Game: ${media.game.title}` : 'Game'
    case 'invoice':
      return media.invoice ? `Invoice: ${media.invoice.title}` : 'Invoice'
    case 'story':
      return 'Story'
    case 'paid':
      return 'Paid media'
    default:
      return 'Media'
  }
}

function formatMediaStatusNote(
  label: string,
  media: ExportedMedia,
): string {
  const details: string[] = []
  if (media.fileName) details.push(media.fileName)
  const sizeStr = formatFileSize(media.fileSize)
  if (sizeStr) details.push(sizeStr)
  const statusText =
    media.downloadStatus === 'failed'
      ? `download failed${media.downloadError ? `: ${media.downloadError}` : ''}`
      : media.downloadStatus === 'skipped'
        ? `skipped${media.downloadError ? `: ${media.downloadError}` : ''}`
        : 'not downloaded'
  const detailSuffix = details.length > 0 ? ` (${details.join(', ')})` : ''
  return `*[${label}${detailSuffix} — ${statusText}]*`
}

function renderMediaMarkdown(media: ExportedMedia): string {
  const localPath = media.localPath ? encodeRelativeMdPath(media.localPath) : null
  const downloaded = media.downloadStatus === 'downloaded' && localPath !== null

  switch (media.type) {
    case 'photo': {
      if (!downloaded || !localPath) {
        return formatMediaStatusNote('Photo', media)
      }
      const alt = media.hasSpoiler ? 'photo (spoiler)' : 'photo'
      return `![${alt}](${localPath})`
    }

    case 'video':
    case 'animation':
    case 'video_note': {
      const kindLabel =
        media.type === 'animation'
          ? 'Animation (GIF)'
          : media.type === 'video_note'
            ? 'Video note'
            : 'Video'
      if (!downloaded || !localPath) {
        return formatMediaStatusNote(kindLabel, media)
      }
      const meta: string[] = []
      if (media.fileName) meta.push(media.fileName)
      const dur = formatDuration(media.duration)
      if (dur) meta.push(dur)
      const size = formatFileSize(media.fileSize)
      if (size) meta.push(size)
      const label = meta.length > 0 ? `${kindLabel}: ${meta.join(' · ')}` : kindLabel
      return `[${escapeMdLinkLabel(label)}](${localPath})`
    }

    case 'voice': {
      if (!downloaded || !localPath) {
        return formatMediaStatusNote('Voice message', media)
      }
      const meta: string[] = []
      const dur = formatDuration(media.duration)
      if (dur) meta.push(dur)
      const size = formatFileSize(media.fileSize)
      if (size) meta.push(size)
      const label =
        meta.length > 0 ? `Voice message (${meta.join(' · ')})` : 'Voice message'
      return `[${label}](${localPath})`
    }

    case 'audio': {
      if (!downloaded || !localPath) {
        return formatMediaStatusNote('Audio', media)
      }
      const trackName =
        media.performer && media.title
          ? `${media.performer} — ${media.title}`
          : (media.title ?? media.fileName ?? 'Audio')
      const meta: string[] = []
      const dur = formatDuration(media.duration)
      if (dur) meta.push(dur)
      const size = formatFileSize(media.fileSize)
      if (size) meta.push(size)
      const suffix = meta.length > 0 ? ` (${meta.join(' · ')})` : ''
      return `[Audio: ${escapeMdLinkLabel(trackName)}${suffix}](${localPath})`
    }

    case 'sticker': {
      const emojiSuffix = media.emoji ? ` ${media.emoji}` : ''
      if (!downloaded || !localPath) {
        return formatMediaStatusNote(`Sticker${emojiSuffix}`, media)
      }
      const lower = (media.localPath ?? '').toLowerCase()
      const isImage =
        lower.endsWith('.webp') ||
        lower.endsWith('.png') ||
        lower.endsWith('.jpg') ||
        lower.endsWith('.jpeg') ||
        lower.endsWith('.gif')
      if (isImage) {
        return `![Sticker${emojiSuffix}](${localPath})`
      }
      return `[Sticker${emojiSuffix}](${localPath})`
    }

    case 'document': {
      if (!downloaded || !localPath) {
        return formatMediaStatusNote('Document', media)
      }
      const name = media.fileName ?? 'Document'
      const meta: string[] = []
      if (media.mimeType) meta.push(media.mimeType)
      const size = formatFileSize(media.fileSize)
      if (size) meta.push(size)
      const suffix = meta.length > 0 ? ` (${meta.join(', ')})` : ''
      return `[Document: ${escapeMdLinkLabel(name)}${suffix}](${localPath})`
    }

    case 'poll': {
      if (!media.poll) return '*[Poll]*'
      const poll = media.poll
      const flags: string[] = []
      if (poll.isQuiz) flags.push('Quiz')
      if (poll.isMultiple) flags.push('Multiple choice')
      if (poll.isPublic) flags.push('Public')
      if (poll.isClosed) flags.push('Closed')
      const flagText = flags.length > 0 ? ` _(${flags.join(', ')})_` : ''
      const lines: string[] = [
        `**Poll:** ${poll.question}${flagText}`,
      ]
      for (const ans of poll.answers) {
        const pct =
          poll.totalVoters > 0
            ? Math.round((ans.voters / poll.totalVoters) * 100)
            : 0
        const mark = ans.correct ? '✅ ' : ans.chosen ? '✓ ' : ''
        lines.push(
          `- ${mark}${ans.text} — ${ans.voters} vote${ans.voters === 1 ? '' : 's'} (${pct}%)`,
        )
      }
      lines.push(
        `_Total votes: ${poll.totalVoters.toLocaleString('en-US')}_`,
      )
      if (poll.solution) {
        lines.push(`> *Explanation:* ${poll.solution}`)
      }
      return lines.join('\n')
    }

    case 'location':
    case 'live_location':
    case 'venue': {
      if (!media.location) return `*[${summarizeMediaLabel(media)}]*`
      const loc = media.location
      const lat = loc.latitude.toFixed(6)
      const lng = loc.longitude.toFixed(6)
      const gmaps = `https://maps.google.com/?q=${loc.latitude},${loc.longitude}`
      const osm = `https://www.openstreetmap.org/?mlat=${loc.latitude}&mlon=${loc.longitude}#map=16/${loc.latitude}/${loc.longitude}`
      const lines: string[] = []
      if (media.type === 'venue' && loc.title) {
        lines.push(`**Venue:** ${loc.title}${loc.address ? ` — ${loc.address}` : ''}`)
      } else if (media.type === 'live_location') {
        const periodInfo = loc.period ? ` (${formatDuration(loc.period)})` : ''
        lines.push(`**Live Location${periodInfo}**`)
      } else {
        lines.push('**Location**')
      }
      lines.push(
        `Coordinates: \`${lat}, ${lng}\` · [OpenStreetMap](${osm}) · [Google Maps](${gmaps})`,
      )
      return lines.join('\n')
    }

    case 'contact': {
      if (!media.contact) return '*[Contact]*'
      const c = media.contact
      const name = `${c.firstName} ${c.lastName}`.trim() || 'Unknown contact'
      const phone = c.phoneNumber ? ` · \`${c.phoneNumber}\`` : ''
      const uid = c.userId ? ` · User ID \`${c.userId}\`` : ''
      return `**Contact:** ${name}${phone}${uid}`
    }

    case 'webpage': {
      if (!media.webpage) return '*[Webpage preview]*'
      const wp = media.webpage
      const safeUrl = sanitizeMarkdownUrl(wp.url)
      const header = wp.siteName ? `**${wp.siteName}**` : '**Webpage**'
      const titleLine = wp.title
        ? safeUrl
          ? `[${escapeMdLinkLabel(wp.title)}](${safeUrl})`
          : wp.title
        : safeUrl
          ? `[${escapeMdLinkLabel(wp.displayUrl)}](${safeUrl})`
          : wp.displayUrl
      const lines: string[] = [`> ${header}: ${titleLine}`]
      if (wp.description) {
        for (const line of wp.description.split('\n')) {
          lines.push(line ? `> ${line}` : '>')
        }
      }
      return lines.join('\n')
    }

    case 'dice': {
      if (!media.dice) return '*[Dice]*'
      return `${media.dice.emoji} Rolled: **${media.dice.value}**`
    }

    case 'todo': {
      if (!media.todo) return '*[Todo list]*'
      const lines: string[] = [`**Todo:** ${media.todo.title}`]
      for (const item of media.todo.items) {
        lines.push(`- [${item.isCompleted ? 'x' : ' '}] ${item.text}`)
      }
      return lines.join('\n')
    }

    case 'game': {
      if (!media.game) return '*[Game]*'
      const desc = media.game.description ? ` — ${media.game.description}` : ''
      return `**Game:** ${media.game.title}${desc} (\`${media.game.shortName}\`)`
    }

    case 'invoice': {
      if (!media.invoice) return '*[Invoice]*'
      const inv = media.invoice
      const testBadge = inv.isTest ? ' [Test]' : ''
      const desc = inv.description ? ` — ${inv.description}` : ''
      return `**Invoice${testBadge}:** ${inv.title} (${inv.amount} ${inv.currency})${desc}`
    }

    case 'story': {
      if (!media.story) return '*[Story]*'
      const mention = media.story.isMention ? ' (mention)' : ''
      const peer =
        media.story.peerId !== null ? ` from peer \`${media.story.peerId}\`` : ''
      return `*[Story #${media.story.storyId}${peer}${mention}]*`
    }

    case 'paid': {
      if (!media.paid) return '*[Paid media]*'
      return `*[Paid media: ${media.paid.itemsCount} item${media.paid.itemsCount === 1 ? '' : 's'} · ${media.paid.priceStars} stars]*`
    }

    default:
      return '*[Unsupported media]*'
  }
}

function renderReactionsMarkdown(reactions: ExportedReaction[]): string {
  const parts = reactions.map((r) => {
    const icon = r.isPaid
      ? '⭐'
      : (r.emoji ?? (r.customEmojiId ? `[emoji:${r.customEmojiId}]` : '✨'))
    const selfMark = r.chosenBySelf ? ' (you)' : ''
    return `${icon} ${r.count}${selfMark}`
  })
  return `Reactions: ${parts.join(' · ')}`
}

function renderReplyMarkupMarkdown(
  markup?: ExportedReplyMarkup | null,
): string {
  if (!markup || !Array.isArray(markup.rows) || markup.rows.length === 0) {
    return ''
  }
  const renderedRows: string[] = []
  for (const row of markup.rows) {
    if (!Array.isArray(row) || row.length === 0) continue
    const buttons = row.map((btn) => {
      const rawLabel = (btn.text || btn.type || 'Button')
        .replace(/\r?\n/g, ' ')
        .trim()
      const escapedLabel = escapeMdLinkLabel(rawLabel || 'Button')
      const safeUrl = sanitizeMarkdownUrl(btn.url)
      if (safeUrl) {
        return `[${escapedLabel}](${safeUrl})`
      }
      return `[${escapedLabel}]`
    })
    if (buttons.length > 0) {
      renderedRows.push(buttons.join(' · '))
    }
  }
  if (renderedRows.length === 0) return ''
  return renderedRows
    .map((rowStr, idx) => (idx === 0 ? `> Buttons: ${rowStr}` : `> ${rowStr}`))
    .join('\n')
}

function renderChannelPostFooterMarkdown(msg: ExportedMessage): string {
  const metricParts: string[] = []
  if (msg.views !== null && msg.views !== undefined) {
    metricParts.push(`Views: ${msg.views.toLocaleString('en-US')}`)
  }
  if (msg.forwards !== null && msg.forwards !== undefined) {
    metricParts.push(`Forwards: ${msg.forwards.toLocaleString('en-US')}`)
  }
  const commentsTotal =
    msg.comments && msg.comments.length > 0
      ? Math.max(msg.comments.length, msg.repliesCount ?? 0)
      : (msg.repliesCount ?? 0)
  if (commentsTotal > 0) {
    metricParts.push(`Comments: ${commentsTotal.toLocaleString('en-US')}`)
  }
  const sig = msg.authorSignature?.replace(/\r?\n/g, ' ').trim()
    ? `— ${msg.authorSignature.replace(/\r?\n/g, ' ').trim()}`
    : ''
  if (metricParts.length > 0 && sig) {
    return `_${metricParts.join(' · ')}_ ${sig}`
  }
  if (metricParts.length > 0) {
    return `_${metricParts.join(' · ')}_`
  }
  return sig
}

function formatPhoneNumber(phone?: string | null): string | null {
  const trimmed = phone?.trim()
  if (!trimmed) return null
  return trimmed.startsWith('+') ? trimmed : `+${trimmed}`
}

function renderCommentsMarkdown(
  comments: ExportedMessage[],
  parentMsg: ExportedMessage,
  senders: Record<string, ExportedSender>,
): string {
  if (comments.length === 0) return ''
  const commentById = new Map<number, ExportedMessage>()
  for (const c of comments) {
    commentById.set(c.id, c)
  }

  const blocks: string[] = [`#### Comments (${comments.length})`]

  for (const comment of comments) {
    const cDay = getMessageDay(comment)
    const cTime = getMessageTime(comment)
    if (comment.isService) {
      const summary =
        comment.action?.summary ||
        comment.text ||
        `Service action (${comment.action?.type ?? 'unknown'})`
      blocks.push(`> *${cDay} ${cTime}* — *${summary.replace(/\r?\n/g, ' ')}*`)
      continue
    }

    const cSender = senders[comment.senderKey]
    const cHeader = formatSenderHeader(comment, cSender)
    const editTag = comment.editDate ? ' _(edited)_' : ''
    const cLines: string[] = [
      `${cHeader} · \`${cDay} ${cTime}\`${editTag} · \`#${comment.id}\``,
    ]

    if (comment.replyTo) {
      const reply = comment.replyTo
      const quoteTrimmed = reply.quoteText?.trim() ?? ''
      const isImplicitParentReply =
        reply.origin === 'same_chat' &&
        !reply.isQuote &&
        !quoteTrimmed &&
        (reply.threadId === null ||
          reply.messageId === reply.threadId ||
          reply.messageId === parentMsg.id ||
          reply.messageId === comment.parentPostId)

      if (!isImplicitParentReply) {
        const repliedComment =
          reply.messageId !== null ? commentById.get(reply.messageId) : undefined
        const targetAuthor =
          reply.senderName ||
          (repliedComment
            ? (senders[repliedComment.senderKey]?.displayName ||
              repliedComment.senderName)
            : null)

        let targetLabel = ''
        if (targetAuthor && reply.messageId !== null) {
          targetLabel = `**${targetAuthor}** (\`#${reply.messageId}\`)`
        } else if (targetAuthor) {
          targetLabel = `**${targetAuthor}**`
        } else if (reply.messageId !== null) {
          targetLabel = `\`#${reply.messageId}\``
        } else if (reply.origin === 'other_chat') {
          targetLabel = 'another chat'
        } else if (reply.origin === 'private') {
          targetLabel = 'a private message'
        }

        if (targetLabel || quoteTrimmed) {
          const quotePart = quoteTrimmed
            ? `: “${quoteTrimmed.replace(/\r?\n/g, ' ').slice(0, 120)}”`
            : ''
          const prefix = targetLabel
            ? `*↩ Replying to ${targetLabel}*`
            : '*↩ Quote*'
          cLines.push(`${prefix}${quotePart}`)
        }
      }
    }

    if (comment.text && comment.text.length > 0) {
      cLines.push('')
      cLines.push(renderMessageTextMarkdown(comment.text, comment.entities))
    }

    if (comment.media) {
      cLines.push('')
      cLines.push(renderMediaMarkdown(comment.media))
    }

    if (comment.reactions.length > 0) {
      cLines.push('')
      cLines.push(renderReactionsMarkdown(comment.reactions))
    }

    const cMarkup = renderReplyMarkupMarkdown(comment.replyMarkup)
    if (cMarkup) {
      cLines.push('')
      cLines.push(cMarkup)
    }

    const indented = cLines
      .join('\n')
      .split('\n')
      .map((line) => (line.length > 0 ? `> ${line}` : '>'))
      .join('\n')
    blocks.push(indented)
  }

  return blocks.join('\n\n')
}

function buildExcerpt(msg: ExportedMessage): string {
  const singleLine = msg.text.replace(/\s+/g, ' ').trim()
  if (singleLine) {
    return singleLine.length > 140 ? `${singleLine.slice(0, 137)}...` : singleLine
  }
  if (msg.media) {
    return `[${summarizeMediaLabel(msg.media)}]`
  }
  if (msg.action?.summary) {
    return msg.action.summary
  }
  return ''
}

function formatSenderHeader(
  msg: ExportedMessage,
  sender: ExportedSender | undefined,
  opts?: { omitSignature?: boolean },
): string {
  const name = sender?.displayName || msg.senderName || 'Unknown'
  const badges: string[] = []
  if (msg.fromSelf || sender?.isSelf) {
    badges.push('(You)')
  }
  if (sender?.username) {
    badges.push(`(@${sender.username})`)
  }
  const rank = msg.fromRank ?? sender?.memberTitle ?? null
  if (rank) {
    badges.push(`[${rank}]`)
  }
  if (msg.authorSignature && !opts?.omitSignature) {
    badges.push(`_(sig: ${msg.authorSignature})_`)
  }
  return `**${name}**${badges.length > 0 ? ` ${badges.join(' ')}` : ''}`
}

async function writeChunk(
  stream: fsSync.WriteStream,
  chunk: string,
): Promise<void> {
  if (!stream.write(chunk, 'utf8')) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        stream.off('error', onError)
        resolve()
      }
      const onError = (err: Error) => {
        stream.off('drain', onDrain)
        reject(err)
      }
      stream.once('drain', onDrain)
      stream.once('error', onError)
    })
  }
}

async function closeWriteStream(stream: fsSync.WriteStream): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onFinish = () => {
      stream.off('error', onError)
      resolve()
    }
    const onError = (err: Error) => {
      stream.off('finish', onFinish)
      reject(err)
    }
    stream.once('finish', onFinish)
    stream.once('error', onError)
    stream.end()
  })
}

export async function writeExportMarkdown(
  filePath: string,
  payload: ExportWriterPayload,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })

  const messages = deduplicateAndSortMessages(payload.messages)
  const { chat, topics, senders, manifest } = payload
  const exportedAt = manifest?.exportedAt ?? new Date().toISOString()

  const topicMap = new Map<number, ExportedTopic>()
  for (const topic of topics) {
    topicMap.set(topic.id, topic)
  }

  const topicCounts = new Map<number, number>()
  const messageLookup = new Map<string, ExportedMessage>()
  let ownerCount = 0
  let migratedCount = 0
  let totalComments = 0

  for (const msg of messages) {
    messageLookup.set(`${msg.sourceChatId}:${msg.id}`, msg)
    if (msg.fromSelf) ownerCount += 1
    if (msg.isFromMigratedGroup) migratedCount += 1
    if (msg.comments && msg.comments.length > 0) {
      totalComments += msg.comments.length
    }
    if (msg.topicId !== null) {
      topicCounts.set(msg.topicId, (topicCounts.get(msg.topicId) ?? 0) + 1)
    }
  }

  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
  const tmpPath = `${filePath}.tmp.${suffix}`
  const stream = fsSync.createWriteStream(tmpPath, { encoding: 'utf8' })
  let streamError: Error | null = null
  stream.on('error', (err) => {
    streamError = err
  })

  try {
    // 1. Chat header
    const headerLines: string[] = []
    const displayTitle =
      chat.title || (chat.kind === 'saved' ? 'Saved Messages' : `Chat ${chat.id}`)
    headerLines.push(`# ${displayTitle}`)
    headerLines.push('')

    const kindBadge = formatChatKindBadge(chat.kind)
    const metaBadges = [`\`${kindBadge}\``]
    if (chat.isVerified) metaBadges.push('`Verified`')
    if (chat.isBot && chat.kind !== 'bot') metaBadges.push('`Bot`')
    if (chat.isSupport) metaBadges.push('`Support`')
    if (chat.isPremium) metaBadges.push('`Premium`')
    if (chat.isDeleted) metaBadges.push('`Deleted Account`')
    if (chat.isBlocked) metaBadges.push('`Blocked`')
    if (chat.isArchived) metaBadges.push('`Archived`')
    if (chat.hasContentProtection) metaBadges.push('`Protected Content`')

    headerLines.push(`- **Type:** ${metaBadges.join(' ')}`)
    if (chat.username) {
      const extraUsernames = chat.usernames.filter((u) => u !== chat.username)
      const extraText =
        extraUsernames.length > 0
          ? ` (also ${extraUsernames.map((u) => `@${u}`).join(', ')})`
          : ''
      headerLines.push(`- **Username:** @${chat.username}${extraText}`)
    }
    const formattedPhone = formatPhoneNumber(chat.phoneNumber)
    if (formattedPhone) {
      headerLines.push(`- **Phone:** ${formattedPhone}`)
    }
    if (chat.membersCount !== null) {
      const countLabel =
        chat.kind === 'channel' ? 'Subscribers' : 'Members'
      headerLines.push(
        `- **${countLabel}:** ${chat.membersCount.toLocaleString('en-US')}`,
      )
    }
    headerLines.push(`- **Chat ID:** \`${chat.id}\``)
    headerLines.push(`- **Exported:** ${exportedAt}`)
    const msgNotes: string[] = []
    if (ownerCount > 0 && chat.kind !== 'saved') {
      msgNotes.push(`${ownerCount.toLocaleString('en-US')} by you`)
    }
    if (migratedCount > 0) {
      msgNotes.push(`${migratedCount.toLocaleString('en-US')} migrated`)
    }
    const msgNoteSuffix =
      msgNotes.length > 0 ? ` (${msgNotes.join(', ')})` : ''
    headerLines.push(
      `- **Total Messages:** ${messages.length.toLocaleString('en-US')}${msgNoteSuffix}`,
    )
    if (totalComments > 0) {
      headerLines.push(
        `- **Comments:** ${totalComments.toLocaleString('en-US')}`,
      )
    }
    if (chat.linkedChat) {
      const linkedUser = chat.linkedChat.username
        ? ` (@${chat.linkedChat.username})`
        : ''
      const linkedLabel =
        chat.kind === 'channel' ? 'Linked discussion' : 'Linked Chat'
      headerLines.push(
        `- **${linkedLabel}:** ${chat.linkedChat.title}${linkedUser}`,
      )
    }
    if (chat.migratedFrom) {
      const migTitle = chat.migratedFrom.title
        ? `${chat.migratedFrom.title} (`
        : '('
      headerLines.push(
        `- **Migrated From:** ${migTitle}ID \`${chat.migratedFrom.chatId}\`)`,
      )
    }

    if (chat.description && chat.description.trim().length > 0) {
      headerLines.push('')
      for (const descLine of chat.description.trim().split('\n')) {
        headerLines.push(descLine ? `> ${descLine}` : '>')
      }
    }

    headerLines.push('')

    // 2. Topics summary table (if forum / topics exist)
    if (topics.length > 0) {
      headerLines.push('## Topics')
      headerLines.push('')
      headerLines.push('| ID | Topic | Messages | Status |')
      headerLines.push('| --- | --- | ---: | --- |')
      const sortedTopics = [...topics].sort((a, b) => {
        if (a.isGeneral !== b.isGeneral) return a.isGeneral ? -1 : 1
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1
        return a.id - b.id
      })
      for (const topic of sortedTopics) {
        const count = topicCounts.get(topic.id) ?? 0
        const statuses: string[] = []
        if (topic.isGeneral) statuses.push('General')
        if (topic.isPinned) statuses.push('Pinned')
        statuses.push(topic.isClosed ? 'Closed' : 'Open')
        headerLines.push(
          `| \`#${topic.id}\` | ${escapeTableCell(topic.title)} | ${count.toLocaleString('en-US')} | ${statuses.join(', ')} |`,
        )
      }
      headerLines.push('')
    }

    headerLines.push('---')
    headerLines.push('')
    await writeChunk(stream, headerLines.join('\n'))

    // 3. Messages grouped by day
    let currentDay: string | null = null
    let buffer: string[] = []
    const flushThreshold = 200

    if (messages.length === 0) {
      await writeChunk(stream, '_No messages exported._\n')
    }

    for (const msg of messages) {
      if (streamError) throw streamError

      const day = getMessageDay(msg)
      if (day !== currentDay) {
        currentDay = day
        buffer.push(`## ${day}\n`)
      }

      const time = getMessageTime(msg)
      const topic = msg.topicId !== null ? topicMap.get(msg.topicId) : undefined
      const topicBadge =
        topics.length > 0 && msg.topicId !== null
          ? ` \`[${topic ? topic.title : `Topic #${msg.topicId}`}]\``
          : ''
      const savedSourceLabel =
        msg.savedPeerName?.replace(/\r?\n/g, ' ').trim() ||
        (msg.savedPeerId !== null && msg.savedPeerId !== undefined
          ? `Chat ${msg.savedPeerId}`
          : null)
      const savedSourceBadge = savedSourceLabel
        ? ` ${formatInlineCode(`[Saved from: ${savedSourceLabel}]`)}`
        : ''

      if (msg.isService) {
        const summary =
          msg.action?.summary ||
          msg.text ||
          `Service action (${msg.action?.type ?? 'unknown'})`
        const migTag = msg.isFromMigratedGroup ? ' `[Migrated]`' : ''
        buffer.push(
          `*${time}*${topicBadge}${savedSourceBadge}${migTag} — *${summary.replace(/\r?\n/g, ' ')}*\n`,
        )
      } else {
        const isChannelPost = Boolean(
          msg.isChannelPost ?? chat.kind === 'channel',
        )
        const sender = senders[msg.senderKey]
        const senderStr = formatSenderHeader(msg, sender, {
          omitSignature: isChannelPost,
        })
        const flags: string[] = []
        if (msg.isPinned) flags.push('📌')
        if (msg.editDate) flags.push('_(edited)_')
        if (msg.isFromMigratedGroup) flags.push('`[Migrated]`')
        const flagStr = flags.length > 0 ? ` ${flags.join(' ')}` : ''

        const msgLines: string[] = []
        msgLines.push(
          `${senderStr} · \`${time}\`${topicBadge}${savedSourceBadge}${flagStr} · \`#${msg.id}\``,
        )

        // Forward banner
        if (msg.forward) {
          const fwdDate = msg.forward.date
            ? msg.forward.date.slice(0, 10)
            : new Date(msg.forward.dateUnix * 1000).toISOString().slice(0, 10)
          const sig = msg.forward.signature
            ? ` (${msg.forward.signature})`
            : ''
          msgLines.push(
            `> *Forwarded from **${msg.forward.senderName}**${sig} on ${fwdDate}*`,
          )
        }

        // Reply reference + quote block
        if (msg.replyTo) {
          const reply = msg.replyTo
          const targetMsg =
            reply.origin === 'same_chat' && reply.messageId !== null
              ? (messageLookup.get(`${msg.sourceChatId}:${reply.messageId}`) ??
                messageLookup.get(`${chat.id}:${reply.messageId}`))
              : undefined

          const targetSender =
            reply.senderName ??
            (targetMsg
              ? (senders[targetMsg.senderKey]?.displayName ??
                targetMsg.senderName)
              : null)

          let replyHeader = '> ↩ *Replying'
          if (targetSender) {
            replyHeader += ` to **${targetSender}**`
          }
          if (reply.messageId !== null) {
            replyHeader += ` (\`#${reply.messageId}\`)`
          } else if (reply.origin === 'other_chat') {
            replyHeader += ' to another chat'
          } else if (reply.origin === 'private') {
            replyHeader += ' to a private message'
          }
          replyHeader += '*'
          msgLines.push(replyHeader)

          if (reply.quoteText && reply.quoteText.trim().length > 0) {
            const renderedQuote = renderMessageTextMarkdown(
              reply.quoteText,
              reply.quoteEntities,
            )
            for (const qLine of renderedQuote.split('\n')) {
              msgLines.push(qLine ? `> ${qLine}` : '>')
            }
          } else if (targetMsg) {
            const excerpt = buildExcerpt(targetMsg)
            if (excerpt) {
              msgLines.push(`> ${excerpt}`)
            }
          }
        }

        // Message body text
        if (msg.text && msg.text.length > 0) {
          msgLines.push('')
          msgLines.push(renderMessageTextMarkdown(msg.text, msg.entities))
        }

        // Media attachment
        if (msg.media) {
          msgLines.push('')
          msgLines.push(renderMediaMarkdown(msg.media))
        }

        // Reactions
        if (msg.reactions.length > 0) {
          msgLines.push('')
          msgLines.push(renderReactionsMarkdown(msg.reactions))
        }

        // Inline keyboard / reply markup buttons
        const replyMarkupMd = renderReplyMarkupMarkdown(msg.replyMarkup)
        if (replyMarkupMd) {
          msgLines.push('')
          msgLines.push(replyMarkupMd)
        }

        // Channel post metadata footer
        if (isChannelPost) {
          const postFooter = renderChannelPostFooterMarkdown(msg)
          if (postFooter) {
            msgLines.push('')
            msgLines.push(postFooter)
          }
        }

        // Inline channel comments
        if (msg.comments && msg.comments.length > 0) {
          msgLines.push('')
          msgLines.push(renderCommentsMarkdown(msg.comments, msg, senders))
        }

        buffer.push(`${msgLines.join('\n')}\n`)
      }

      if (buffer.length >= flushThreshold) {
        await writeChunk(stream, `${buffer.join('\n')}\n`)
        buffer = []
      }
    }

    if (buffer.length > 0) {
      if (streamError) throw streamError
      await writeChunk(stream, `${buffer.join('\n')}\n`)
    }

    if (streamError) throw streamError
    await closeWriteStream(stream)
    if (streamError) throw streamError
    await fs.rename(tmpPath, filePath)
  } catch (err) {
    stream.destroy()
    await fs.rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }
}
