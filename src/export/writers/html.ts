import crypto from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  ChatKind,
  ExportedChat,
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

const STATIC_RENDER_LIMIT = 2000

const AVATAR_COLORS = [
  '#e17076',
  '#faa774',
  '#a695e7',
  '#7bc862',
  '#6ec9cb',
  '#65aadd',
  '#ee7aae',
  '#7c8ce0',
] as const

type SupportedHtmlKind =
  | 'blockquote'
  | 'pre'
  | 'text_link'
  | 'url'
  | 'email'
  | 'phone_number'
  | 'spoiler'
  | 'bold'
  | 'italic'
  | 'underline'
  | 'strikethrough'
  | 'code'
  | 'mention'
  | 'text_mention'
  | 'hashtag'
  | 'cashtag'
  | 'bot_command'
  | 'emoji'
  | 'date_time'

interface NormalizedHtmlEntity {
  kind: SupportedHtmlKind
  start: number
  end: number
  priority: number
  url?: string
  userId?: number
  language?: string
  emojiId?: string
  collapsible?: boolean
  date?: string
}

interface HtmlFormatNode {
  kind: 'root' | SupportedHtmlKind
  start: number
  end: number
  entity?: NormalizedHtmlEntity
  children: HtmlFormatNode[]
}

interface LightboxPhotoItem {
  src: string
  caption: string
  sender: string
  date: string
  msgDomId: string
}

const HTML_KIND_PRIORITY: Record<SupportedHtmlKind, number> = {
  blockquote: 0,
  pre: 1,
  text_link: 2,
  url: 2,
  email: 2,
  phone_number: 2,
  spoiler: 3,
  bold: 4,
  italic: 5,
  underline: 6,
  strikethrough: 7,
  mention: 8,
  text_mention: 8,
  hashtag: 8,
  cashtag: 8,
  bot_command: 8,
  date_time: 8,
  emoji: 9,
  code: 10,
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function sanitizeHref(rawUrl?: string): string | null {
  if (!rawUrl) return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  if (/^(https?:|mailto:|tg:|tel:)/i.test(trimmed)) {
    return trimmed
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return null
  }
  if (/^[\w.-]+\.[a-z]{2,}(\/|$|\?|#)/i.test(trimmed)) {
    return `https://${trimmed}`
  }
  return null
}

function toRelativeMediaUrl(localPath?: string | null): string | null {
  if (!localPath) return null
  const posix = localPath.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '')
  if (!posix) return null
  const segments = posix.split('/').filter((s) => s.length > 0 && s !== '.')
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    return null
  }
  return `./${segments.map((s) => encodeURIComponent(s)).join('/')}`
}

function hashColor(key: string): string {
  let hash = 0
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0
  }
  const idx = Math.abs(hash) % AVATAR_COLORS.length
  return AVATAR_COLORS[idx] ?? '#65aadd'
}

function getInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  const firstWord = words[0] ?? ''
  const firstChar = Array.from(firstWord)[0] ?? '?'
  if (words.length === 1) {
    return firstChar.toUpperCase()
  }
  const lastWord = words[words.length - 1] ?? ''
  const lastChar = Array.from(lastWord)[0] ?? ''
  return `${firstChar}${lastChar}`.toUpperCase()
}

function formatChatKind(kind: ChatKind): string {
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

function getMessageTimeShort(msg: ExportedMessage): string {
  const iso = extractIsoDate(msg)
  const match = /T(\d{2}:\d{2})/.exec(iso)
  return match?.[1] ?? '00:00'
}

function formatReadableDay(day: string): string {
  const parsed = new Date(`${day}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime())) return day
  return parsed.toLocaleDateString('en-US', {
    weekday: 'short',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

function normalizeHtmlKind(kind: string): SupportedHtmlKind | null {
  switch (kind) {
    case 'blockquote':
    case 'pre':
    case 'text_link':
    case 'url':
    case 'email':
    case 'phone_number':
    case 'spoiler':
    case 'bold':
    case 'italic':
    case 'underline':
    case 'strikethrough':
    case 'code':
    case 'mention':
    case 'text_mention':
    case 'hashtag':
    case 'cashtag':
    case 'bot_command':
    case 'emoji':
    case 'date_time':
      return kind
    case 'strike':
      return 'strikethrough'
    case 'custom_emoji':
      return 'emoji'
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

function compareHtmlEntities(
  a: NormalizedHtmlEntity,
  b: NormalizedHtmlEntity,
): number {
  if (a.start !== b.start) return a.start - b.start
  if (a.end !== b.end) return b.end - a.end
  return a.priority - b.priority
}

function insertSortedHtmlEntity(
  queue: NormalizedHtmlEntity[],
  item: NormalizedHtmlEntity,
): void {
  let lo = 0
  let hi = queue.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const cur = queue[mid]
    if (cur && compareHtmlEntities(cur, item) <= 0) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  queue.splice(lo, 0, item)
}

function buildHtmlFormatTree(
  text: string,
  entities: ExportedEntity[],
): HtmlFormatNode {
  const normalized: NormalizedHtmlEntity[] = []
  const len = text.length

  for (const raw of entities) {
    const kind = normalizeHtmlKind(raw.kind)
    if (!kind) continue
    if (!Number.isFinite(raw.offset) || !Number.isFinite(raw.length)) continue
    if (raw.length <= 0) continue

    let start = Math.max(0, Math.min(len, Math.trunc(raw.offset)))
    let end = Math.max(0, Math.min(len, Math.trunc(raw.offset + raw.length)))
    if (end <= start) continue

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
      priority: HTML_KIND_PRIORITY[kind],
      url: raw.url,
      userId: raw.userId,
      language: raw.language,
      emojiId: raw.emojiId,
      collapsible: raw.collapsible,
      date: raw.date,
    })
  }

  normalized.sort(compareHtmlEntities)

  const root: HtmlFormatNode = {
    kind: 'root',
    start: 0,
    end: len,
    children: [],
  }
  const stack: HtmlFormatNode[] = [root]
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

    if (parent.kind === 'pre' || parent.kind === 'code') {
      if (entity.end > parent.end) {
        insertSortedHtmlEntity(queue, { ...entity, start: parent.end })
      }
      continue
    }

    const sameKindAncestor = stack.find((node) => node.kind === entity.kind)
    if (sameKindAncestor) {
      if (entity.end > sameKindAncestor.end) {
        insertSortedHtmlEntity(queue, {
          ...entity,
          start: sameKindAncestor.end,
        })
      }
      continue
    }

    if (entity.end > parent.end) {
      const headEnd = parent.end
      if (entity.end > headEnd) {
        insertSortedHtmlEntity(queue, { ...entity, start: headEnd })
      }
      if (headEnd > entity.start) {
        const headEntity: NormalizedHtmlEntity = { ...entity, end: headEnd }
        const node: HtmlFormatNode = {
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

    const node: HtmlFormatNode = {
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

function escapeTextWithBreaks(value: string): string {
  return escapeHtml(value).replace(/\r?\n/g, '<br>')
}

function renderHtmlFormatNode(text: string, node: HtmlFormatNode): string {
  if (node.kind === 'pre') {
    const raw = text.slice(node.start, node.end)
    const lang = (node.entity?.language ?? '').trim()
    const langBadge = lang
      ? `<span class="code-lang">${escapeHtml(lang)}</span>`
      : ''
    const langClass = lang
      ? ` class="language-${escapeHtml(lang.replace(/[^a-zA-Z0-9_-]/g, ''))}"`
      : ''
    return `<pre class="code-block">${langBadge}<code${langClass}>${escapeHtml(raw)}</code></pre>`
  }
  if (node.kind === 'code') {
    return `<code class="inline-code">${escapeHtml(text.slice(node.start, node.end))}</code>`
  }

  let inner = ''
  let cursor = node.start
  for (const child of node.children) {
    if (child.start > cursor) {
      inner += escapeTextWithBreaks(text.slice(cursor, child.start))
    }
    inner += renderHtmlFormatNode(text, child)
    cursor = child.end
  }
  if (cursor < node.end) {
    inner += escapeTextWithBreaks(text.slice(cursor, node.end))
  }

  switch (node.kind) {
    case 'root':
      return inner
    case 'bold':
      return `<strong>${inner}</strong>`
    case 'italic':
      return `<em>${inner}</em>`
    case 'underline':
      return `<u>${inner}</u>`
    case 'strikethrough':
      return `<s>${inner}</s>`
    case 'spoiler':
      return `<span class="spoiler" tabindex="0" role="button" title="Click to reveal spoiler">${inner}</span>`
    case 'blockquote': {
      const collapsibleClass = node.entity?.collapsible
        ? ' tg-quote-collapsible'
        : ''
      return `<blockquote class="tg-quote${collapsibleClass}">${inner}</blockquote>`
    }
    case 'text_link': {
      const href = sanitizeHref(node.entity?.url)
      if (!href) return inner
      return `<a class="msg-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`
    }
    case 'url': {
      const rawUrl = text.slice(node.start, node.end)
      const href = sanitizeHref(rawUrl)
      if (!href) return inner
      return `<a class="msg-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`
    }
    case 'email': {
      const email = text.slice(node.start, node.end).trim()
      const safeMailto = encodeURI(email).replace(/[?#&]/g, (ch) =>
        encodeURIComponent(ch),
      )
      return `<a class="msg-link" href="mailto:${escapeHtml(safeMailto)}">${inner}</a>`
    }
    case 'phone_number': {
      const tel = text.slice(node.start, node.end).replace(/[^+\d]/g, '')
      if (!tel) return inner
      return `<a class="msg-link" href="tel:${escapeHtml(tel)}">${inner}</a>`
    }
    case 'mention':
      return `<span class="entity-mention">${inner}</span>`
    case 'text_mention': {
      const uid = node.entity?.userId
      const title = uid !== undefined ? ` title="User ID: ${uid}"` : ''
      return `<span class="entity-mention"${title}>${inner}</span>`
    }
    case 'hashtag':
    case 'cashtag':
    case 'bot_command':
      return `<span class="entity-tag">${inner}</span>`
    case 'emoji':
      return `<span class="entity-emoji">${inner}</span>`
    case 'date_time': {
      const dt = node.entity?.date
      if (dt) {
        return `<time class="entity-datetime" datetime="${escapeHtml(dt)}" title="${escapeHtml(dt)}">${inner}</time>`
      }
      return `<span class="entity-datetime">${inner}</span>`
    }
  }
}

function renderMessageTextHtml(
  text: string,
  entities: ExportedEntity[],
): string {
  if (!text) return ''
  if (!entities || entities.length === 0) {
    return escapeTextWithBreaks(text)
  }
  const tree = buildHtmlFormatTree(text, entities)
  return renderHtmlFormatNode(text, tree)
}

function summarizeMediaShort(media: ExportedMedia): string {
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
      return media.fileName ? `Document: ${media.fileName}` : 'Document'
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
      return media.dice ? `${media.dice.emoji} ${media.dice.value}` : 'Dice'
    case 'todo':
      return media.todo ? `Todo: ${media.todo.title}` : 'Todo'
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

function renderMediaUnavailableHtml(label: string, media: ExportedMedia): string {
  const details: string[] = []
  if (media.fileName) details.push(media.fileName)
  if (media.mimeType) details.push(media.mimeType)
  const size = formatFileSize(media.fileSize)
  if (size) details.push(size)
  const isFailed = media.downloadStatus === 'failed'
  const statusBadge = isFailed ? 'Download failed' : 'Skipped'
  const statusClass = isFailed ? 'media-status-failed' : 'media-status-skipped'
  const errHtml = media.downloadError
    ? `<div class="media-missing-reason">${escapeHtml(media.downloadError)}</div>`
    : ''
  const metaHtml =
    details.length > 0
      ? `<div class="media-missing-meta">${escapeHtml(details.join(' · '))}</div>`
      : ''
  return `<div class="media-missing ${statusClass}"><div class="media-missing-head"><span class="media-missing-label">${escapeHtml(label)}</span><span class="media-missing-badge">${statusBadge}</span></div>${metaHtml}${errHtml}</div>`
}

function wrapMediaSpoilerHtml(innerHtml: string, hasSpoiler?: boolean): string {
  if (!hasSpoiler) return innerHtml
  return `<div class="media-spoiler-wrap" tabindex="0" role="button" title="Click to reveal spoiler"><div class="media-spoiler-content">${innerHtml}</div><div class="media-spoiler-overlay">Spoiler · Click to reveal</div></div>`
}

function renderMediaHtml(
  media: ExportedMedia,
  msgDomId: string,
  photoIndex: number | null,
): string {
  const relUrl = toRelativeMediaUrl(media.localPath)
  const downloaded = media.downloadStatus === 'downloaded' && relUrl !== null

  switch (media.type) {
    case 'photo': {
      if (!downloaded || !relUrl) {
        return renderMediaUnavailableHtml('Photo', media)
      }
      const idxAttr =
        photoIndex !== null ? ` data-lightbox-index="${photoIndex}"` : ''
      const imgHtml = `<img class="media-photo" src="${escapeHtml(relUrl)}" loading="lazy" alt="Photo"${idxAttr} data-msg-id="${escapeHtml(msgDomId)}">`
      return `<div class="media-block">${wrapMediaSpoilerHtml(imgHtml, media.hasSpoiler)}</div>`
    }

    case 'video': {
      if (!downloaded || !relUrl) {
        return renderMediaUnavailableHtml('Video', media)
      }
      const meta: string[] = []
      if (media.fileName) meta.push(media.fileName)
      const dur = formatDuration(media.duration)
      if (dur) meta.push(dur)
      const size = formatFileSize(media.fileSize)
      if (size) meta.push(size)
      const vidHtml = `<video class="media-video" controls preload="metadata" src="${escapeHtml(relUrl)}"></video>`
      const caption =
        meta.length > 0
          ? `<div class="media-caption-bar"><span>${escapeHtml(meta.join(' · '))}</span><a class="media-dl-link" href="${escapeHtml(relUrl)}" download>Download</a></div>`
          : ''
      return `<div class="media-block">${wrapMediaSpoilerHtml(vidHtml, media.hasSpoiler)}${caption}</div>`
    }

    case 'animation': {
      if (!downloaded || !relUrl) {
        return renderMediaUnavailableHtml('Animation (GIF)', media)
      }
      const vidHtml = `<div class="gif-wrap"><video class="media-video media-gif" controls autoplay loop muted playsinline preload="metadata" src="${escapeHtml(relUrl)}"></video><span class="gif-badge">GIF</span></div>`
      return `<div class="media-block">${wrapMediaSpoilerHtml(vidHtml, media.hasSpoiler)}</div>`
    }

    case 'video_note': {
      if (!downloaded || !relUrl) {
        return renderMediaUnavailableHtml('Video note', media)
      }
      const dur = formatDuration(media.duration)
      const durHtml = dur
        ? `<div class="media-sub-note">Video note · ${escapeHtml(dur)}</div>`
        : ''
      return `<div class="media-block media-video-note-wrap"><video class="media-video-note" controls preload="metadata" playsinline src="${escapeHtml(relUrl)}"></video>${durHtml}</div>`
    }

    case 'voice': {
      if (!downloaded || !relUrl) {
        return renderMediaUnavailableHtml('Voice message', media)
      }
      const meta: string[] = ['Voice message']
      const dur = formatDuration(media.duration)
      if (dur) meta.push(dur)
      const size = formatFileSize(media.fileSize)
      if (size) meta.push(size)
      return `<div class="media-block media-audio-card"><div class="media-audio-title">🎤 ${escapeHtml(meta.join(' · '))}</div><audio class="media-audio" controls preload="metadata" src="${escapeHtml(relUrl)}"></audio></div>`
    }

    case 'audio': {
      if (!downloaded || !relUrl) {
        return renderMediaUnavailableHtml('Audio', media)
      }
      const title =
        media.performer && media.title
          ? `${media.performer} — ${media.title}`
          : (media.title ?? media.fileName ?? 'Audio track')
      const meta: string[] = []
      const dur = formatDuration(media.duration)
      if (dur) meta.push(dur)
      const size = formatFileSize(media.fileSize)
      if (size) meta.push(size)
      const metaHtml =
        meta.length > 0
          ? `<div class="media-audio-meta">${escapeHtml(meta.join(' · '))} · <a class="media-dl-link" href="${escapeHtml(relUrl)}" download>Download</a></div>`
          : ''
      return `<div class="media-block media-audio-card"><div class="media-audio-title">🎵 ${escapeHtml(title)}</div>${metaHtml}<audio class="media-audio" controls preload="metadata" src="${escapeHtml(relUrl)}"></audio></div>`
    }

    case 'sticker': {
      const emojiLabel = media.emoji
        ? `<span class="sticker-emoji">${escapeHtml(media.emoji)}</span>`
        : ''
      if (!downloaded || !relUrl) {
        return renderMediaUnavailableHtml(
          media.emoji ? `Sticker ${media.emoji}` : 'Sticker',
          media,
        )
      }
      const lower = (media.localPath ?? '').toLowerCase()
      if (lower.endsWith('.webm') || lower.endsWith('.mp4')) {
        return `<div class="media-block media-sticker-wrap"><video class="media-sticker" autoplay loop muted playsinline src="${escapeHtml(relUrl)}"></video>${emojiLabel}</div>`
      }
      if (
        lower.endsWith('.webp') ||
        lower.endsWith('.png') ||
        lower.endsWith('.jpg') ||
        lower.endsWith('.jpeg') ||
        lower.endsWith('.gif')
      ) {
        return `<div class="media-block media-sticker-wrap"><img class="media-sticker" loading="lazy" src="${escapeHtml(relUrl)}" alt="Sticker ${escapeHtml(media.emoji ?? '')}">${emojiLabel}</div>`
      }
      const fileName = media.fileName ?? 'Animated sticker'
      return `<div class="media-block doc-card"><div class="doc-icon">🎭</div><div class="doc-info"><div class="doc-name">${escapeHtml(fileName)} ${emojiLabel}</div><div class="doc-meta">${escapeHtml(media.mimeType ?? 'application/x-tgsticker')}</div></div><a class="doc-dl" href="${escapeHtml(relUrl)}" download>Save</a></div>`
    }

    case 'document': {
      if (!downloaded || !relUrl) {
        return renderMediaUnavailableHtml('Document', media)
      }
      const name = media.fileName ?? 'Document'
      const meta: string[] = []
      if (media.mimeType) meta.push(media.mimeType)
      const size = formatFileSize(media.fileSize)
      if (size) meta.push(size)
      return `<div class="media-block doc-card"><div class="doc-icon">📄</div><div class="doc-info"><div class="doc-name">${escapeHtml(name)}</div><div class="doc-meta">${escapeHtml(meta.join(' · ') || 'Attachment')}</div></div><a class="doc-dl" href="${escapeHtml(relUrl)}" download>Download</a></div>`
    }

    case 'poll': {
      if (!media.poll) return '<div class="media-card">Poll</div>'
      const poll = media.poll
      const tags: string[] = []
      tags.push(poll.isQuiz ? 'Quiz' : 'Poll')
      if (poll.isMultiple) tags.push('Multiple answers')
      if (poll.isPublic) tags.push('Public')
      if (poll.isClosed) tags.push('Closed')
      const optsHtml = poll.answers
        .map((ans) => {
          const rawPct =
            poll.totalVoters > 0
              ? Math.round((ans.voters / poll.totalVoters) * 100)
              : 0
          const pct = Math.max(0, Math.min(100, rawPct))
          const cls = ans.correct
            ? ' poll-opt-correct'
            : ans.chosen
              ? ' poll-opt-chosen'
              : ''
          const check = ans.correct ? '✅ ' : ans.chosen ? '✓ ' : ''
          return `<div class="poll-opt${cls}"><div class="poll-opt-bar" style="width:${pct}%"></div><div class="poll-opt-row"><span class="poll-opt-text">${check}${escapeHtml(ans.text)}</span><span class="poll-opt-stat">${pct}% (${ans.voters.toLocaleString('en-US')})</span></div></div>`
        })
        .join('')
      const solutionHtml = poll.solution
        ? `<div class="poll-solution">💡 ${escapeHtml(poll.solution)}</div>`
        : ''
      return `<div class="media-block media-card poll-card"><div class="poll-type">${escapeHtml(tags.join(' · '))}</div><div class="poll-question">${escapeHtml(poll.question)}</div><div class="poll-options">${optsHtml}</div>${solutionHtml}<div class="poll-footer">${poll.totalVoters.toLocaleString('en-US')} total vote${poll.totalVoters === 1 ? '' : 's'}</div></div>`
    }

    case 'location':
    case 'live_location':
    case 'venue': {
      if (!media.location) {
        return `<div class="media-block media-card">${escapeHtml(summarizeMediaShort(media))}</div>`
      }
      const loc = media.location
      const lat = loc.latitude.toFixed(6)
      const lng = loc.longitude.toFixed(6)
      const gmaps = `https://maps.google.com/?q=${encodeURIComponent(`${loc.latitude},${loc.longitude}`)}`
      const osm = `https://www.openstreetmap.org/?mlat=${encodeURIComponent(String(loc.latitude))}&mlon=${encodeURIComponent(String(loc.longitude))}#map=16/${encodeURIComponent(String(loc.latitude))}/${encodeURIComponent(String(loc.longitude))}`
      const heading =
        media.type === 'venue' && loc.title
          ? loc.title
          : media.type === 'live_location'
            ? 'Live Location'
            : 'Location'
      const addrHtml = loc.address
        ? `<div class="card-sub">${escapeHtml(loc.address)}</div>`
        : ''
      const liveMeta =
        media.type === 'live_location' && loc.period
          ? `<div class="card-sub">Duration: ${escapeHtml(formatDuration(loc.period))}</div>`
          : ''
      return `<div class="media-block media-card location-card"><div class="card-title">📍 ${escapeHtml(heading)}</div>${addrHtml}${liveMeta}<div class="card-coords">${escapeHtml(lat)}, ${escapeHtml(lng)}</div><div class="card-links"><a class="msg-link" href="${escapeHtml(osm)}" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> · <a class="msg-link" href="${escapeHtml(gmaps)}" target="_blank" rel="noopener noreferrer">Google Maps</a></div></div>`
    }

    case 'contact': {
      if (!media.contact) return '<div class="media-block media-card">Contact</div>'
      const c = media.contact
      const name = `${c.firstName} ${c.lastName}`.trim() || 'Contact'
      const telClean = c.phoneNumber.replace(/[^+\d]/g, '')
      const phoneHtml = c.phoneNumber
        ? telClean
          ? `<a class="msg-link" href="tel:${escapeHtml(telClean)}">${escapeHtml(c.phoneNumber)}</a>`
          : escapeHtml(c.phoneNumber)
        : ''
      const uidHtml = c.userId ? ` · ID ${c.userId}` : ''
      return `<div class="media-block media-card contact-card"><div class="avatar avatar-sm" style="background:${hashColor(`contact:${name}`)}">${escapeHtml(getInitials(name))}</div><div class="contact-info"><div class="card-title">${escapeHtml(name)}</div><div class="card-sub">${phoneHtml}${uidHtml}</div></div></div>`
    }

    case 'webpage': {
      if (!media.webpage) return ''
      const wp = media.webpage
      const safeUrl = sanitizeHref(wp.url)
      const siteHtml = wp.siteName
        ? `<div class="webpage-site">${escapeHtml(wp.siteName)}</div>`
        : ''
      const titleText = wp.title ?? wp.displayUrl
      const titleHtml = safeUrl
        ? `<a class="webpage-title" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(titleText)}</a>`
        : `<div class="webpage-title">${escapeHtml(titleText)}</div>`
      const descHtml = wp.description
        ? `<div class="webpage-desc">${escapeTextWithBreaks(wp.description)}</div>`
        : ''
      const urlHtml = `<div class="webpage-url">${escapeHtml(wp.displayUrl)}</div>`
      return `<div class="media-block webpage-card">${siteHtml}${titleHtml}${descHtml}${urlHtml}</div>`
    }

    case 'dice': {
      if (!media.dice) return '<div class="media-block media-card">🎲 Dice</div>'
      return `<div class="media-block media-card dice-card"><span class="dice-emoji">${escapeHtml(media.dice.emoji)}</span><span class="dice-val">Rolled <strong>${media.dice.value}</strong></span></div>`
    }

    case 'todo': {
      if (!media.todo) return '<div class="media-block media-card">Checklist</div>'
      const itemsHtml = media.todo.items
        .map(
          (item) =>
            `<li class="todo-item${item.isCompleted ? ' todo-done' : ''}"><span class="todo-box">${item.isCompleted ? '☑' : '☐'}</span><span>${escapeHtml(item.text)}</span></li>`,
        )
        .join('')
      return `<div class="media-block media-card todo-card"><div class="card-title">📋 ${escapeHtml(media.todo.title)}</div><ul class="todo-list">${itemsHtml}</ul></div>`
    }

    case 'game': {
      if (!media.game) return '<div class="media-block media-card">🎮 Game</div>'
      const desc = media.game.description
        ? `<div class="card-sub">${escapeHtml(media.game.description)}</div>`
        : ''
      return `<div class="media-block media-card"><div class="card-title">🎮 ${escapeHtml(media.game.title)}</div>${desc}<div class="card-meta">${escapeHtml(media.game.shortName)}</div></div>`
    }

    case 'invoice': {
      if (!media.invoice) {
        return '<div class="media-block media-card">💳 Invoice</div>'
      }
      const inv = media.invoice
      const testTag = inv.isTest ? ' <span class="mini-badge">Test</span>' : ''
      const desc = inv.description
        ? `<div class="card-sub">${escapeHtml(inv.description)}</div>`
        : ''
      return `<div class="media-block media-card"><div class="card-title">💳 ${escapeHtml(inv.title)}${testTag}</div>${desc}<div class="card-amount">${escapeHtml(inv.amount)} ${escapeHtml(inv.currency)}</div></div>`
    }

    case 'story': {
      if (!media.story) return '<div class="media-block media-card">Story</div>'
      const mention = media.story.isMention ? ' (Mention)' : ''
      const peer =
        media.story.peerId !== null ? ` · Peer ${media.story.peerId}` : ''
      return `<div class="media-block media-card"><div class="card-title">⭕ Story #${media.story.storyId}${mention}</div><div class="card-sub">Telegram Story${escapeHtml(peer)}</div></div>`
    }

    case 'paid': {
      if (!media.paid) {
        return '<div class="media-block media-card">⭐ Paid media</div>'
      }
      return `<div class="media-block media-card"><div class="card-title">⭐ Paid Media</div><div class="card-sub">${media.paid.itemsCount} item${media.paid.itemsCount === 1 ? '' : 's'} · ${escapeHtml(media.paid.priceStars)} Stars</div></div>`
    }

    default:
      return '<div class="media-block media-card"><div class="card-sub">Unsupported media</div></div>'
  }
}

function renderReactionsHtml(reactions: ExportedReaction[]): string {
  if (reactions.length === 0) return ''
  const badges = reactions
    .map((r) => {
      const icon = r.isPaid
        ? '⭐'
        : (r.emoji ?? '✨')
      const selfClass = r.chosenBySelf ? ' reaction-self' : ''
      const title = r.chosenBySelf ? ' title="You reacted"' : ''
      return `<span class="reaction-pill${selfClass}"${title}><span class="reaction-emoji">${escapeHtml(icon)}</span><span class="reaction-count">${r.count.toLocaleString('en-US')}</span></span>`
    })
    .join('')
  return `<div class="reactions-row">${badges}</div>`
}

function renderReplyMarkupHtml(markup?: ExportedReplyMarkup | null): string {
  if (!markup || !Array.isArray(markup.rows) || markup.rows.length === 0) {
    return ''
  }
  const rowsHtml: string[] = []
  for (const row of markup.rows) {
    if (!Array.isArray(row) || row.length === 0) continue
    const btnsHtml = row
      .map((btn) => {
        const label = (btn.text || btn.type || 'Button')
          .replace(/\r?\n/g, ' ')
          .trim() || 'Button'
        const safeUrl = sanitizeHref(btn.url)
        if (safeUrl) {
          return `<a class="markup-btn markup-btn-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(safeUrl)}">${escapeHtml(label)}<span class="markup-btn-ext" aria-hidden="true">↗</span></a>`
        }
        const titleAttr = btn.type ? ` title="${escapeHtml(btn.type)}"` : ''
        return `<span class="markup-btn"${titleAttr}>${escapeHtml(label)}</span>`
      })
      .join('')
    if (btnsHtml) {
      rowsHtml.push(`<div class="reply-markup-row">${btnsHtml}</div>`)
    }
  }
  if (rowsHtml.length === 0) return ''
  return `<div class="reply-markup" data-markup-kind="${escapeHtml(markup.kind)}">${rowsHtml.join('')}</div>`
}

function collectMarkupSearchText(markup?: ExportedReplyMarkup | null): string {
  if (!markup || !Array.isArray(markup.rows) || markup.rows.length === 0) {
    return ''
  }
  const parts: string[] = []
  for (const row of markup.rows) {
    if (!Array.isArray(row)) continue
    for (const btn of row) {
      if (btn.text) parts.push(btn.text)
    }
  }
  return parts.join(' ')
}

function collectCommentsSearchText(
  comments: ExportedMessage[] | undefined,
  senders: Record<string, ExportedSender>,
): string {
  if (!comments || comments.length === 0) return ''
  const parts: string[] = []
  for (const c of comments) {
    const s = senders[c.senderKey]
    const sName = s?.displayName || c.senderName || ''
    if (sName) parts.push(sName)
    if (s?.username) parts.push(`@${s.username}`)
    if (c.text) parts.push(c.text)
    if (c.action?.summary) parts.push(c.action.summary)
    if (c.media?.fileName) parts.push(c.media.fileName)
    if (c.media?.poll?.question) parts.push(c.media.poll.question)
    if (c.media?.webpage?.title) parts.push(c.media.webpage.title)
    if (c.media?.location?.title) parts.push(c.media.location.title)
    const markupText = collectMarkupSearchText(c.replyMarkup)
    if (markupText) parts.push(markupText)
  }
  return parts.filter(Boolean).join(' ').toLowerCase()
}

function formatPhoneNumber(phone?: string | null): string | null {
  const trimmed = phone?.trim()
  if (!trimmed) return null
  return trimmed.startsWith('+') ? trimmed : `+${trimmed}`
}

function renderSavedMessagesAvatarHtml(sizeClass: string): string {
  return `<div class="avatar ${sizeClass} avatar-saved" aria-hidden="true" title="Saved Messages"><svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" aria-hidden="true"><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z"/></svg></div>`
}

function renderCommentsThreadHtml(
  comments: ExportedMessage[] | undefined,
  parentMsg: ExportedMessage,
  senders: Record<string, ExportedSender>,
  photoIndexMap: Map<string, number>,
  commentsSearchText: string,
): string {
  if (!comments || comments.length === 0) return ''
  const commentById = new Map<number, ExportedMessage>()
  for (const c of comments) {
    commentById.set(c.id, c)
  }

  const count = comments.length
  const summaryLabel = `${count.toLocaleString('en-US')} ${count === 1 ? 'comment' : 'comments'}`

  const itemsHtml = comments
    .map((c) => {
      const cDomId = `comment-${parentMsg.sourceChatId}-${parentMsg.id}-${c.sourceChatId}-${c.id}`
      const cIso = extractIsoDate(c)
      const cDay = cIso.slice(0, 10)
      const cTime = getMessageTimeShort(c)
      const cSender = senders[c.senderKey]
      const cName = cSender?.displayName || c.senderName || 'Unknown'
      const cIsSelf = Boolean(c.fromSelf || cSender?.isSelf)

      if (c.isService) {
        const sum =
          c.action?.summary ||
          c.text ||
          `Service action (${c.action?.type ?? 'event'})`
        return `<div class="comment-item comment-service" id="${escapeHtml(cDomId)}"><div class="comment-body"><span class="comment-service-text">${escapeHtml(sum)}</span></div><time class="comment-time" datetime="${escapeHtml(cIso)}" title="${escapeHtml(cIso)}">${escapeHtml(cDay)} ${escapeHtml(cTime)}</time></div>`
      }

      const avatarHtml = renderAvatarHtml(
        cSender?.avatarPath ?? null,
        cName,
        c.senderKey,
        'avatar-sm',
      )
      const nameColor = cIsSelf ? '' : ` style="color:${hashColor(c.senderKey)}"`
      const selfBadge = cIsSelf ? '<span class="self-badge">You</span>' : ''
      const userHtml = cSender?.username
        ? `<span class="sender-username">@${escapeHtml(cSender.username)}</span>`
        : ''
      const roleLabel =
        c.fromRank ??
        cSender?.memberTitle ??
        (cSender?.isBot
          ? 'Bot'
          : cSender?.memberStatus === 'creator'
            ? 'Owner'
            : cSender?.memberStatus === 'admin'
              ? 'Admin'
              : null)
      const roleHtml = roleLabel
        ? `<span class="role-pill">${escapeHtml(roleLabel)}</span>`
        : ''
      const editedHtml = c.editDate
        ? `<span class="msg-edited" title="Edited ${escapeHtml(c.editDate)}">edited</span>`
        : ''

      let replyNoteHtml = ''
      if (c.replyTo) {
        const reply = c.replyTo
        const quoteTrimmed = reply.quoteText?.trim() ?? ''
        const isImplicitParentReply =
          reply.origin === 'same_chat' &&
          !reply.isQuote &&
          !quoteTrimmed &&
          (reply.threadId === null ||
            reply.messageId === reply.threadId ||
            reply.messageId === parentMsg.id ||
            reply.messageId === c.parentPostId)

        if (!isImplicitParentReply) {
          const repliedComment =
            reply.messageId !== null
              ? commentById.get(reply.messageId)
              : undefined
          const targetAuthor =
            reply.senderName ||
            (repliedComment
              ? (senders[repliedComment.senderKey]?.displayName ||
                repliedComment.senderName)
              : null)

          let targetLabel = ''
          if (targetAuthor && reply.messageId !== null) {
            targetLabel = `${targetAuthor} (#${reply.messageId})`
          } else if (targetAuthor) {
            targetLabel = targetAuthor
          } else if (reply.messageId !== null) {
            targetLabel = `#${reply.messageId}`
          } else if (reply.origin === 'other_chat') {
            targetLabel = 'Another chat'
          } else if (reply.origin === 'private') {
            targetLabel = 'Private message'
          }

          if (targetLabel || quoteTrimmed) {
            const quoteSnippet = quoteTrimmed
              ? `${targetLabel ? ': ' : ''}“${quoteTrimmed.slice(0, 90)}”`
              : ''
            replyNoteHtml = `<div class="comment-reply">↩ ${escapeHtml(targetLabel)}${escapeHtml(quoteSnippet)}</div>`
          }
        }
      }

      const cPhotoIdx = photoIndexMap.get(cDomId) ?? null
      const cMediaHtml = c.media
        ? renderMediaHtml(c.media, cDomId, cPhotoIdx)
        : ''
      const cTextHtml =
        c.text && c.text.length > 0
          ? `<div class="comment-text">${renderMessageTextHtml(c.text, c.entities)}</div>`
          : ''
      const cReactHtml = renderReactionsHtml(c.reactions)
      const cMarkupHtml = renderReplyMarkupHtml(c.replyMarkup)

      return `<div class="comment-item${cIsSelf ? ' comment-self' : ''}" id="${escapeHtml(cDomId)}"><div class="comment-avatar">${avatarHtml}</div><div class="comment-body"><div class="comment-header"><span class="sender-name"${nameColor}>${escapeHtml(cName)}</span>${selfBadge}${userHtml}${roleHtml}${editedHtml}<time class="comment-time" datetime="${escapeHtml(cIso)}" title="${escapeHtml(cIso)}">${escapeHtml(cDay)} ${escapeHtml(cTime)}</time></div>${replyNoteHtml}${cMediaHtml}${cTextHtml}${cReactHtml}${cMarkupHtml}</div></div>`
    })
    .join('')

  return `<details class="comments-thread" data-comments-search="${escapeHtml(commentsSearchText)}"><summary class="comments-summary">💬 ${summaryLabel}</summary><div class="comments-list">${itemsHtml}</div></details>`
}

function buildPlainExcerpt(msg: ExportedMessage): string {
  const clean = msg.text.replace(/\s+/g, ' ').trim()
  if (clean) {
    return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean
  }
  if (msg.media) {
    return summarizeMediaShort(msg.media)
  }
  if (msg.action?.summary) {
    return msg.action.summary
  }
  return ''
}

function renderAvatarHtml(
  avatarPath: string | null,
  displayName: string,
  colorKey: string,
  sizeClass: string,
): string {
  const rel = toRelativeMediaUrl(avatarPath)
  if (rel) {
    return `<img class="avatar ${sizeClass}" src="${escapeHtml(rel)}" loading="lazy" alt="${escapeHtml(displayName)}">`
  }
  const color = hashColor(colorKey)
  const initials = getInitials(displayName)
  return `<div class="avatar ${sizeClass} avatar-initials" style="background:${color}" aria-hidden="true">${escapeHtml(initials)}</div>`
}

function renderStaticMessageHtml(
  msg: ExportedMessage,
  chat: ExportedChat,
  senders: Record<string, ExportedSender>,
  topicMap: Map<number, ExportedTopic>,
  messageLookup: Map<string, ExportedMessage>,
  photoIndexMap: Map<string, number>,
): string {
  const domId = `msg-${msg.sourceChatId}-${msg.id}`
  const day = getMessageDay(msg)
  const timeShort = getMessageTimeShort(msg)
  const fullIso = extractIsoDate(msg)
  const sender = senders[msg.senderKey]
  const senderName = sender?.displayName || msg.senderName || 'Unknown'
  const topic = msg.topicId !== null ? topicMap.get(msg.topicId) : undefined
  const savedSourceLabel =
    msg.savedPeerName?.replace(/\r?\n/g, ' ').trim() ||
    (msg.savedPeerId !== null && msg.savedPeerId !== undefined
      ? `Chat ${msg.savedPeerId}`
      : null)
  const commentsSearchText = collectCommentsSearchText(msg.comments, senders)

  const searchParts = [
    senderName,
    sender?.username ? `@${sender.username}` : '',
    msg.authorSignature ?? '',
    savedSourceLabel ?? '',
    msg.text,
    msg.action?.summary ?? '',
    msg.media?.fileName ?? '',
    msg.media?.poll?.question ?? '',
    msg.media?.webpage?.title ?? '',
    msg.media?.location?.title ?? '',
    topic?.title ?? '',
    collectMarkupSearchText(msg.replyMarkup),
    commentsSearchText,
  ]
  const searchAttr = searchParts.filter(Boolean).join(' ').toLowerCase()

  const isSelf = msg.fromSelf || Boolean(sender?.isSelf)
  const dataAttrs =
    `id="${escapeHtml(domId)}"` +
    ` data-sender="${escapeHtml(msg.senderKey)}"` +
    ` data-topic="${msg.topicId !== null ? String(msg.topicId) : ''}"` +
    ` data-source="${msg.savedPeerId !== null && msg.savedPeerId !== undefined ? String(msg.savedPeerId) : ''}"` +
    ` data-self="${isSelf ? '1' : '0'}"` +
    ` data-media="${msg.media ? '1' : '0'}"` +
    ` data-day="${escapeHtml(day)}"` +
    ` data-search="${escapeHtml(searchAttr)}"`

  if (msg.isService) {
    const summary =
      msg.action?.summary ||
      msg.text ||
      `Service action (${msg.action?.type ?? 'event'})`
    const topicPill = topic
      ? `<span class="topic-chip-inline">${escapeHtml(topic.title)}</span> `
      : ''
    const savedPill = savedSourceLabel
      ? `<span class="saved-source-pill">Saved from: ${escapeHtml(savedSourceLabel)}</span> `
      : ''
    const migPill = msg.isFromMigratedGroup
      ? ' <span class="mini-badge">Migrated</span>'
      : ''
    return `<div class="msg-row msg-service-row" ${dataAttrs}><div class="service-pill">${topicPill}${savedPill}<span>${escapeHtml(summary)}</span>${migPill} <time class="service-time" datetime="${escapeHtml(fullIso)}" title="${escapeHtml(fullIso)}">${escapeHtml(timeShort)}</time></div></div>`
  }

  const isChannelPost = Boolean(msg.isChannelPost ?? chat.kind === 'channel')
  const rowCls = isChannelPost
    ? 'msg-row msg-channel-post'
    : isSelf
      ? 'msg-row msg-self'
      : 'msg-row msg-other'

  const avatarPathForMsg = isChannelPost
    ? (sender?.avatarPath ?? (chat.kind === 'channel' ? chat.avatarPath : null))
    : (sender?.avatarPath ?? null)
  const avatarHtml =
    isChannelPost || !isSelf
      ? `<div class="msg-avatar-col">${renderAvatarHtml(avatarPathForMsg, senderName, msg.senderKey, 'avatar-md')}</div>`
      : ''

  // Sender header
  const showSelfBadge = isSelf && !isChannelPost
  const nameColor = isChannelPost
    ? ' style="color:var(--accent)"'
    : isSelf
      ? ''
      : ` style="color:${hashColor(msg.senderKey)}"`
  const selfBadge = showSelfBadge ? '<span class="self-badge">You</span>' : ''
  const usernameHtml = sender?.username
    ? `<span class="sender-username">@${escapeHtml(sender.username)}</span>`
    : ''
  const roleLabel = isChannelPost
    ? (msg.fromRank ?? null)
    : (msg.fromRank ??
      sender?.memberTitle ??
      (sender?.isBot
        ? 'Bot'
        : sender?.memberStatus === 'creator'
          ? 'Owner'
          : sender?.memberStatus === 'admin'
            ? 'Admin'
            : null))
  const roleHtml = roleLabel
    ? `<span class="role-pill">${escapeHtml(roleLabel)}</span>`
    : ''
  const topicBadgeHtml = topic
    ? `<span class="topic-chip-inline">${escapeHtml(topic.title)}</span>`
    : ''
  const migBadgeHtml = msg.isFromMigratedGroup
    ? '<span class="mini-badge">Migrated</span>'
    : ''

  const senderHeaderHtml = `<div class="msg-header"><span class="sender-name"${nameColor}>${escapeHtml(senderName)}</span>${selfBadge}${usernameHtml}${roleHtml}${topicBadgeHtml}${migBadgeHtml}</div>`

  // Saved Messages / Monoforum source pill
  const savedSourceHtml = savedSourceLabel
    ? `<div class="saved-source-banner"><span class="saved-source-pill">Saved from: ${escapeHtml(savedSourceLabel)}</span></div>`
    : ''

  // Forward header
  let forwardHtml = ''
  if (msg.forward) {
    const fwdDate = msg.forward.date
      ? msg.forward.date.slice(0, 10)
      : new Date(msg.forward.dateUnix * 1000).toISOString().slice(0, 10)
    const sig = msg.forward.signature ? ` (${msg.forward.signature})` : ''
    forwardHtml = `<div class="forward-banner">↪ Forwarded from <strong>${escapeHtml(msg.forward.senderName)}</strong>${escapeHtml(sig)} · ${escapeHtml(fwdDate)}</div>`
  }

  // Reply preview
  let replyHtml = ''
  if (msg.replyTo) {
    const reply = msg.replyTo
    const targetMsg =
      reply.origin === 'same_chat' && reply.messageId !== null
        ? (messageLookup.get(`${msg.sourceChatId}:${reply.messageId}`) ??
          messageLookup.get(`${chat.id}:${reply.messageId}`))
        : undefined
    const targetDomId = targetMsg
      ? `msg-${targetMsg.sourceChatId}-${targetMsg.id}`
      : reply.origin === 'same_chat' && reply.messageId !== null
        ? `msg-${msg.sourceChatId}-${reply.messageId}`
        : null
    const targetSender =
      reply.senderName ??
      (targetMsg
        ? (senders[targetMsg.senderKey]?.displayName ?? targetMsg.senderName)
        : reply.origin === 'other_chat'
          ? 'Another chat'
          : reply.origin === 'private'
            ? 'Private message'
            : `Message #${reply.messageId ?? '?'}`)

    const quoteBody =
      reply.quoteText && reply.quoteText.trim().length > 0
        ? escapeTextWithBreaks(reply.quoteText)
        : targetMsg
          ? escapeHtml(buildPlainExcerpt(targetMsg))
          : ''

    const replyAttrs = targetDomId
      ? ` class="reply-preview reply-clickable" role="button" tabindex="0" data-reply-target="${escapeHtml(targetDomId)}"`
      : ' class="reply-preview"'
    replyHtml = `<div${replyAttrs}><div class="reply-author">${escapeHtml(targetSender)}${reply.isQuote ? ' <span class="reply-quote-tag">Quote</span>' : ''}</div>${quoteBody ? `<div class="reply-excerpt">${quoteBody}</div>` : ''}</div>`
  }

  // Media
  const photoIdx = photoIndexMap.get(domId) ?? null
  const mediaHtml = msg.media
    ? renderMediaHtml(msg.media, domId, photoIdx)
    : ''

  // Text
  const textHtml =
    msg.text && msg.text.length > 0
      ? `<div class="msg-text">${renderMessageTextHtml(msg.text, msg.entities)}</div>`
      : ''

  // Reactions
  const reactionsHtml = renderReactionsHtml(msg.reactions)

  // Footer
  const pinnedHtml = msg.isPinned
    ? '<span class="msg-pinned" title="Pinned message">📌</span>'
    : ''
  const editedHtml = msg.editDate
    ? `<span class="msg-edited" title="Edited ${escapeHtml(msg.editDate)}">edited</span>`
    : ''

  let footerHtml: string
  if (isChannelPost) {
    const metrics: string[] = []
    if (msg.views !== null && msg.views !== undefined) {
      metrics.push(
        `<span class="post-metric" title="Views">👁 ${msg.views.toLocaleString('en-US')}</span>`,
      )
    }
    if (msg.forwards !== null && msg.forwards !== undefined) {
      metrics.push(
        `<span class="post-metric" title="Forwards">↗ ${msg.forwards.toLocaleString('en-US')}</span>`,
      )
    }
    const commentsTotal =
      msg.comments && msg.comments.length > 0
        ? Math.max(msg.comments.length, msg.repliesCount ?? 0)
        : (msg.repliesCount ?? 0)
    if (commentsTotal > 0) {
      metrics.push(
        `<span class="post-metric" title="Comments">💬 ${commentsTotal.toLocaleString('en-US')}</span>`,
      )
    }
    if (msg.authorSignature?.trim()) {
      metrics.push(
        `<span class="msg-sig" title="Author signature">— ${escapeHtml(msg.authorSignature.trim())}</span>`,
      )
    }
    const leftHtml =
      metrics.length > 0
        ? `<span class="post-metrics">${metrics.join('')}</span>`
        : ''
    const rightHtml = `<span class="msg-footer-right">${pinnedHtml}${editedHtml}<time class="msg-time" datetime="${escapeHtml(fullIso)}" title="${escapeHtml(fullIso)}">${escapeHtml(timeShort)}</time><a class="msg-anchor" href="#${escapeHtml(domId)}" title="Message #${msg.id}">#${msg.id}</a></span>`
    footerHtml = `<div class="msg-footer channel-post-footer">${leftHtml}${rightHtml}</div>`
  } else {
    const sigHtml = msg.authorSignature
      ? `<span class="msg-sig">${escapeHtml(msg.authorSignature)}</span>`
      : ''
    footerHtml = `<div class="msg-footer">${sigHtml}${pinnedHtml}${editedHtml}<time class="msg-time" datetime="${escapeHtml(fullIso)}" title="${escapeHtml(fullIso)}">${escapeHtml(timeShort)}</time><a class="msg-anchor" href="#${escapeHtml(domId)}" title="Message #${msg.id}">#${msg.id}</a></div>`
  }

  // Reply markup buttons & inline channel comments beneath the bubble
  const replyMarkupHtml = renderReplyMarkupHtml(msg.replyMarkup)
  const commentsHtml = renderCommentsThreadHtml(
    msg.comments,
    msg,
    senders,
    photoIndexMap,
    commentsSearchText,
  )

  return `<article class="${rowCls}" ${dataAttrs}>${avatarHtml}<div class="msg-col"><div class="msg-bubble">${senderHeaderHtml}${savedSourceHtml}${forwardHtml}${replyHtml}${mediaHtml}${textHtml}${reactionsHtml}${footerHtml}</div>${replyMarkupHtml}${commentsHtml}</div></article>`
}

function buildStylesheet(): string {
  return `:root {
  --bg-page: #e7ebf0;
  --bg-surface: #ffffff;
  --bg-toolbar: rgba(255, 255, 255, 0.94);
  --bg-bubble-other: #ffffff;
  --bg-bubble-self: #effdde;
  --bg-pill: rgba(15, 23, 42, 0.08);
  --bg-date: rgba(15, 23, 42, 0.56);
  --bg-card: rgba(15, 23, 42, 0.04);
  --bg-code: #f3f5f8;
  --bg-reply: rgba(51, 144, 236, 0.09);
  --bg-reply-self: rgba(67, 160, 71, 0.13);
  --border-subtle: rgba(15, 23, 42, 0.1);
  --text-primary: #141923;
  --text-secondary: #5c6773;
  --text-muted: #7a8694;
  --text-date: #ffffff;
  --accent: #3390ec;
  --accent-soft: rgba(51, 144, 236, 0.14);
  --accent-self: #43a047;
  --danger: #d93025;
  --warn: #b06000;
  --shadow-bubble: 0 1px 2px rgba(15, 23, 42, 0.08);
  --shadow-header: 0 1px 4px rgba(15, 23, 42, 0.06);
}
[data-theme="dark"] {
  --bg-page: #0e1621;
  --bg-surface: #17212b;
  --bg-toolbar: rgba(23, 33, 43, 0.95);
  --bg-bubble-other: #182533;
  --bg-bubble-self: #2b5278;
  --bg-pill: rgba(255, 255, 255, 0.08);
  --bg-date: rgba(24, 37, 51, 0.88);
  --bg-card: rgba(255, 255, 255, 0.05);
  --bg-code: #0f1822;
  --bg-reply: rgba(100, 181, 246, 0.12);
  --bg-reply-self: rgba(255, 255, 255, 0.12);
  --border-subtle: rgba(255, 255, 255, 0.09);
  --text-primary: #eef2f6;
  --text-secondary: #9fb0c2;
  --text-muted: #7f91a4;
  --text-date: #e5eef7;
  --accent: #64b5f6;
  --accent-soft: rgba(100, 181, 246, 0.18);
  --accent-self: #81c784;
  --danger: #f28b82;
  --warn: #fdd663;
  --shadow-bubble: 0 1px 3px rgba(0, 0, 0, 0.28);
  --shadow-header: 0 2px 8px rgba(0, 0, 0, 0.3);
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, Cantarell, "Helvetica Neue", sans-serif;
  background: var(--bg-page);
  color: var(--text-primary);
  line-height: 1.48;
  -webkit-font-smoothing: antialiased;
}
.app-shell {
  max-width: 980px;
  margin: 0 auto;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}
.chat-header {
  background: var(--bg-surface);
  border-bottom: 1px solid var(--border-subtle);
  padding: 18px 20px 14px;
  box-shadow: var(--shadow-header);
}
.header-top {
  display: flex;
  align-items: flex-start;
  gap: 14px;
}
.header-main {
  flex: 1;
  min-width: 0;
}
.header-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.chat-title {
  margin: 0;
  font-size: 1.3rem;
  font-weight: 700;
  word-break: break-word;
}
.kind-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 0.72rem;
  font-weight: 600;
  background: var(--accent-soft);
  color: var(--accent);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.kind-badge.kind-bot {
  background: rgba(166, 149, 231, 0.2);
  color: #7c63d6;
}
[data-theme="dark"] .kind-badge.kind-bot {
  color: #c2b4f7;
}
.mini-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 6px;
  font-size: 0.68rem;
  font-weight: 600;
  background: var(--bg-pill);
  color: var(--text-secondary);
}
.badge-verified {
  background: var(--accent-soft);
  color: var(--accent);
}
.badge-linked {
  border: 1px solid var(--border-subtle);
  color: var(--text-primary);
}
.header-meta {
  margin-top: 4px;
  font-size: 0.86rem;
  color: var(--text-secondary);
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
}
.chat-desc {
  margin: 8px 0 0;
  font-size: 0.88rem;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}
.stats-bar {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  flex-wrap: wrap;
  gap: 8px 18px;
  font-size: 0.82rem;
  color: var(--text-secondary);
}
.stat-item strong {
  color: var(--text-primary);
  font-weight: 600;
}
.theme-btn {
  flex-shrink: 0;
  border: 1px solid var(--border-subtle);
  background: var(--bg-card);
  color: var(--text-primary);
  border-radius: 10px;
  padding: 7px 12px;
  font-size: 0.84rem;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.theme-btn:hover { background: var(--bg-pill); }
.avatar {
  border-radius: 50%;
  object-fit: cover;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  color: #ffffff;
  user-select: none;
}
.avatar-lg { width: 54px; height: 54px; font-size: 1.25rem; }
.avatar-md { width: 38px; height: 38px; font-size: 0.9rem; }
.avatar-sm { width: 32px; height: 32px; font-size: 0.8rem; }
.avatar-saved {
  background: linear-gradient(135deg, #3390ec, #58b4ff);
  color: #ffffff;
}

.toolbar {
  position: sticky;
  top: 0;
  z-index: 40;
  background: var(--bg-toolbar);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border-subtle);
  padding: 10px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.toolbar-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.search-box {
  position: relative;
  flex: 1 1 220px;
  min-width: 180px;
}
.search-input {
  width: 100%;
  padding: 8px 30px 8px 12px;
  border-radius: 10px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 0.9rem;
  outline: none;
}
.search-input:focus { border-color: var(--accent); }
.search-clear {
  position: absolute;
  right: 6px;
  top: 50%;
  transform: translateY(-50%);
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 1rem;
  cursor: pointer;
  padding: 2px 6px;
  display: none;
}
.search-clear.visible { display: inline-block; }
.filter-select {
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 0.85rem;
  max-width: 240px;
}
.tool-chip {
  padding: 7px 11px;
  border-radius: 10px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 0.82rem;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.tool-chip:hover { background: var(--bg-pill); }
.tool-chip.active {
  background: var(--accent);
  color: #ffffff;
  border-color: var(--accent);
}
.toolbar-status-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 0.8rem;
  color: var(--text-secondary);
}
.topic-pills {
  display: flex;
  flex-wrap: nowrap;
  overflow-x: auto;
  gap: 6px;
  padding-bottom: 2px;
}
.topic-pill {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 0.78rem;
  cursor: pointer;
  white-space: nowrap;
}
.topic-pill:hover { background: var(--bg-pill); color: var(--text-primary); }
.topic-pill.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
}
.jump-btns {
  display: inline-flex;
  gap: 6px;
}

.chat-stream {
  flex: 1;
  padding: 14px 16px 40px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.date-divider {
  position: sticky;
  top: 112px;
  z-index: 10;
  align-self: center;
  margin: 10px 0 4px;
  padding: 4px 13px;
  border-radius: 999px;
  background: var(--bg-date);
  color: var(--text-date);
  font-size: 0.76rem;
  font-weight: 600;
  backdrop-filter: blur(6px);
}
.msg-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  max-width: 100%;
  scroll-margin-top: 140px;
}
.msg-row.hidden, .date-divider.hidden { display: none !important; }
.msg-self {
  justify-content: flex-end;
}
.msg-other {
  justify-content: flex-start;
}
.msg-channel-post {
  justify-content: flex-start;
  align-items: flex-start;
}
.msg-service-row {
  justify-content: center;
  margin: 4px 0;
}
.service-pill {
  background: var(--bg-date);
  color: var(--text-date);
  padding: 4px 12px;
  border-radius: 14px;
  font-size: 0.78rem;
  text-align: center;
  max-width: 85%;
}
.service-time {
  opacity: 0.78;
  font-size: 0.72rem;
  margin-left: 4px;
}
.msg-avatar-col {
  width: 38px;
  flex-shrink: 0;
}
.msg-col {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-width: min(760px, 86%);
  min-width: 0;
}
.msg-self .msg-col { align-items: flex-end; }
.msg-other .msg-col { align-items: flex-start; }
.msg-channel-post .msg-col {
  max-width: min(840px, 100%);
  flex: 1;
  align-items: stretch;
}
.msg-bubble {
  max-width: 100%;
  min-width: 140px;
  padding: 8px 12px 6px;
  border-radius: 14px;
  box-shadow: var(--shadow-bubble);
  word-wrap: break-word;
  overflow-wrap: anywhere;
}
.msg-other .msg-bubble {
  background: var(--bg-bubble-other);
  border-bottom-left-radius: 4px;
}
.msg-self .msg-bubble {
  background: var(--bg-bubble-self);
  border-bottom-right-radius: 4px;
}
.msg-channel-post .msg-bubble {
  background: var(--bg-bubble-other);
  border-left: 3px solid var(--accent);
  border-radius: 12px;
  padding: 11px 15px 9px;
}
.msg-highlight .msg-bubble, .msg-highlight .service-pill {
  animation: pulse-highlight 2s ease-out;
}
@keyframes pulse-highlight {
  0% { box-shadow: 0 0 0 3px var(--accent), 0 0 18px var(--accent-soft); }
  100% { box-shadow: var(--shadow-bubble); }
}

.msg-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  margin-bottom: 4px;
  font-size: 0.84rem;
}
.sender-name { font-weight: 700; }
.self-badge {
  font-size: 0.68rem;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent-self);
  color: #ffffff;
}
.sender-username {
  font-size: 0.78rem;
  color: var(--text-muted);
}
.role-pill {
  font-size: 0.68rem;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
}
.topic-chip-inline {
  font-size: 0.68rem;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--bg-pill);
  color: var(--text-secondary);
}
.forward-banner {
  font-size: 0.78rem;
  color: var(--accent);
  margin-bottom: 5px;
}
.saved-source-banner {
  margin-bottom: 5px;
}
.saved-source-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 0.73rem;
  font-weight: 600;
  background: var(--accent-soft);
  color: var(--accent);
}
.reply-preview {
  display: block;
  width: 100%;
  text-align: left;
  border: none;
  border-left: 3px solid var(--accent);
  background: var(--bg-reply);
  border-radius: 6px;
  padding: 5px 8px;
  margin-bottom: 6px;
  color: inherit;
  font: inherit;
  font-size: 0.82rem;
}
.msg-self .reply-preview {
  background: var(--bg-reply-self);
  border-left-color: var(--accent-self);
}
.reply-clickable { cursor: pointer; }
.reply-clickable:hover { filter: brightness(0.96); }
.reply-author {
  font-weight: 600;
  color: var(--accent);
  font-size: 0.78rem;
}
.msg-self .reply-author { color: var(--accent-self); }
.reply-quote-tag {
  font-size: 0.68rem;
  opacity: 0.8;
  font-weight: 500;
}
.reply-excerpt {
  color: var(--text-secondary);
  margin-top: 2px;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
}

.msg-text {
  font-size: 0.94rem;
  white-space: normal;
}
.msg-link {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.entity-mention, .entity-tag { color: var(--accent); }
.inline-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.86em;
  background: var(--bg-code);
  padding: 1px 5px;
  border-radius: 5px;
}
.code-block {
  position: relative;
  margin: 6px 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--bg-code);
  border: 1px solid var(--border-subtle);
  overflow-x: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.83rem;
  line-height: 1.42;
  white-space: pre;
}
.code-lang {
  display: block;
  font-size: 0.7rem;
  text-transform: uppercase;
  color: var(--text-muted);
  margin-bottom: 4px;
  user-select: none;
}
.tg-quote {
  margin: 6px 0;
  padding: 6px 10px;
  border-left: 3px solid var(--accent);
  background: var(--bg-card);
  border-radius: 0 8px 8px 0;
  font-size: 0.9rem;
}
.spoiler {
  background: var(--text-muted);
  color: transparent;
  border-radius: 4px;
  padding: 0 3px;
  cursor: pointer;
  user-select: none;
  filter: blur(4px);
  transition: filter 0.18s ease, background 0.18s ease, color 0.18s ease;
}
.spoiler.revealed {
  background: var(--bg-pill);
  color: inherit;
  filter: none;
  user-select: text;
}

.media-block { margin: 5px 0 6px; }
.media-photo {
  display: block;
  max-width: 100%;
  max-height: 440px;
  border-radius: 10px;
  cursor: zoom-in;
  object-fit: contain;
  background: var(--bg-card);
}
.media-video {
  display: block;
  max-width: 100%;
  max-height: 440px;
  border-radius: 10px;
  background: #000000;
}
.gif-wrap { position: relative; display: inline-block; max-width: 100%; }
.gif-badge {
  position: absolute;
  top: 8px;
  left: 8px;
  background: rgba(0, 0, 0, 0.6);
  color: #ffffff;
  font-size: 0.68rem;
  font-weight: 700;
  padding: 2px 6px;
  border-radius: 5px;
  pointer-events: none;
}
.media-video-note-wrap {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}
.media-video-note {
  width: 220px;
  height: 220px;
  border-radius: 50%;
  object-fit: cover;
  background: #000000;
}
.media-sub-note { font-size: 0.76rem; color: var(--text-muted); }
.media-caption-bar {
  margin-top: 4px;
  font-size: 0.76rem;
  color: var(--text-secondary);
  display: flex;
  justify-content: space-between;
  gap: 10px;
}
.media-dl-link { color: var(--accent); text-decoration: none; font-weight: 500; }
.media-dl-link:hover { text-decoration: underline; }
.media-audio-card {
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  padding: 8px 10px;
}
.media-audio-title { font-size: 0.84rem; font-weight: 600; margin-bottom: 4px; }
.media-audio-meta { font-size: 0.76rem; color: var(--text-secondary); margin-bottom: 6px; }
.media-audio { width: 100%; max-width: 380px; height: 36px; display: block; }
.media-sticker-wrap {
  display: inline-flex;
  align-items: flex-end;
  gap: 6px;
}
.media-sticker {
  max-width: 180px;
  max-height: 180px;
  object-fit: contain;
  display: block;
}
.sticker-emoji { font-size: 1.1rem; }
.doc-card {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 11px;
  border-radius: 10px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
}
.doc-icon { font-size: 1.5rem; flex-shrink: 0; }
.doc-info { flex: 1; min-width: 0; }
.doc-name { font-size: 0.88rem; font-weight: 600; word-break: break-word; }
.doc-meta { font-size: 0.76rem; color: var(--text-secondary); }
.doc-dl {
  flex-shrink: 0;
  padding: 5px 10px;
  border-radius: 8px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 0.8rem;
  font-weight: 600;
  text-decoration: none;
}
.doc-dl:hover { filter: brightness(0.95); }

.media-spoiler-wrap {
  position: relative;
  display: inline-block;
  max-width: 100%;
  border-radius: 10px;
  overflow: hidden;
  cursor: pointer;
}
.media-spoiler-wrap .media-spoiler-content {
  filter: blur(22px);
  transition: filter 0.2s ease;
}
.media-spoiler-wrap .media-spoiler-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.35);
  color: #ffffff;
  font-size: 0.85rem;
  font-weight: 600;
  text-align: center;
  padding: 10px;
}
.media-spoiler-wrap.revealed .media-spoiler-content { filter: none; }
.media-spoiler-wrap.revealed .media-spoiler-overlay { display: none; }

.media-missing {
  border-radius: 10px;
  padding: 8px 10px;
  border: 1px dashed var(--border-subtle);
  background: var(--bg-card);
  font-size: 0.82rem;
}
.media-missing-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.media-missing-label { font-weight: 600; }
.media-missing-badge {
  font-size: 0.7rem;
  font-weight: 700;
  padding: 1px 7px;
  border-radius: 999px;
}
.media-status-failed .media-missing-badge {
  background: rgba(217, 48, 37, 0.14);
  color: var(--danger);
}
.media-status-skipped .media-missing-badge {
  background: rgba(176, 96, 0, 0.14);
  color: var(--warn);
}
.media-missing-meta, .media-missing-reason {
  margin-top: 3px;
  font-size: 0.76rem;
  color: var(--text-secondary);
}

.media-card {
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  padding: 10px 12px;
}
.card-title { font-weight: 700; font-size: 0.9rem; }
.card-sub { font-size: 0.82rem; color: var(--text-secondary); margin-top: 2px; }
.card-meta { font-size: 0.75rem; color: var(--text-muted); margin-top: 4px; }
.card-coords {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.8rem;
  margin-top: 4px;
  color: var(--text-secondary);
}
.card-links { margin-top: 6px; font-size: 0.82rem; }
.card-amount { margin-top: 5px; font-weight: 700; color: var(--accent); }
.contact-card { display: flex; align-items: center; gap: 10px; }
.webpage-card {
  border-left: 3px solid var(--accent);
  background: var(--bg-card);
  border-radius: 0 8px 8px 0;
  padding: 7px 10px;
}
.webpage-site { font-size: 0.76rem; font-weight: 700; color: var(--accent); }
.webpage-title {
  display: block;
  font-weight: 600;
  font-size: 0.88rem;
  color: var(--text-primary);
  text-decoration: none;
  margin-top: 2px;
}
.webpage-title:hover { text-decoration: underline; }
.webpage-desc { font-size: 0.82rem; color: var(--text-secondary); margin-top: 3px; }
.webpage-url { font-size: 0.74rem; color: var(--text-muted); margin-top: 3px; }
.dice-card { display: inline-flex; align-items: center; gap: 10px; }
.dice-emoji { font-size: 1.8rem; }
.dice-val { font-size: 0.9rem; }
.todo-list { list-style: none; margin: 6px 0 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.todo-item { display: flex; align-items: flex-start; gap: 6px; font-size: 0.86rem; }
.todo-done { text-decoration: line-through; color: var(--text-muted); }

.poll-type { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted); font-weight: 600; }
.poll-question { font-weight: 700; font-size: 0.94rem; margin: 3px 0 8px; }
.poll-options { display: flex; flex-direction: column; gap: 6px; }
.poll-opt {
  position: relative;
  overflow: hidden;
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  padding: 6px 10px;
}
.poll-opt-bar {
  position: absolute;
  inset: 0 auto 0 0;
  background: var(--accent-soft);
  pointer-events: none;
}
.poll-opt-correct .poll-opt-bar { background: rgba(67, 160, 71, 0.22); }
.poll-opt-row {
  position: relative;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  font-size: 0.84rem;
}
.poll-opt-stat { font-size: 0.76rem; color: var(--text-secondary); white-space: nowrap; }
.poll-solution {
  margin-top: 8px;
  padding: 6px 9px;
  border-radius: 8px;
  background: var(--bg-surface);
  font-size: 0.8rem;
  color: var(--text-secondary);
}
.poll-footer { margin-top: 7px; font-size: 0.76rem; color: var(--text-muted); }

.reactions-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 6px;
}
.reaction-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--bg-pill);
  font-size: 0.78rem;
}
.reaction-self {
  background: var(--accent-soft);
  border: 1px solid var(--accent);
  font-weight: 600;
}

.msg-footer {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  font-size: 0.72rem;
  color: var(--text-muted);
}
.msg-footer.channel-post-footer {
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--border-subtle);
}
.post-metrics {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.post-metric {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 0.75rem;
  color: var(--text-secondary);
}
.msg-footer-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}
.msg-anchor {
  color: var(--text-muted);
  text-decoration: none;
}
.msg-anchor:hover { text-decoration: underline; }
.msg-edited { font-style: italic; }

.reply-markup {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  max-width: 100%;
}
.reply-markup-row {
  display: flex;
  gap: 4px;
  width: 100%;
}
.markup-btn {
  flex: 1 1 0;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 7px 10px;
  border-radius: 9px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 0.82rem;
  font-weight: 600;
  text-align: center;
  text-decoration: none;
  box-shadow: var(--shadow-bubble);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.markup-btn-link {
  color: var(--accent);
  cursor: pointer;
}
.markup-btn-link:hover {
  background: var(--accent-soft);
  border-color: var(--accent);
}
.markup-btn-ext {
  font-size: 0.72rem;
  opacity: 0.8;
}

.comments-thread {
  width: 100%;
  border-radius: 11px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  box-shadow: var(--shadow-bubble);
  overflow: hidden;
}
.comments-summary {
  list-style: none;
  cursor: pointer;
  padding: 8px 13px;
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--accent);
  display: flex;
  align-items: center;
  gap: 6px;
  user-select: none;
}
.comments-summary::-webkit-details-marker { display: none; }
.comments-summary::after {
  content: '▾';
  margin-left: auto;
  font-size: 0.78rem;
  color: var(--text-muted);
  transition: transform 0.15s ease;
}
.comments-thread[open] > .comments-summary {
  border-bottom: 1px solid var(--border-subtle);
}
.comments-thread[open] > .comments-summary::after {
  transform: rotate(180deg);
}
.comments-summary:hover {
  background: var(--bg-card);
}
.comments-list {
  display: flex;
  flex-direction: column;
}
.comment-item {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 9px 13px;
  border-bottom: 1px solid var(--border-subtle);
  font-size: 0.86rem;
}
.comment-item:last-child { border-bottom: none; }
.comment-item.comment-self { background: var(--bg-card); }
.comment-body {
  flex: 1;
  min-width: 0;
  word-wrap: break-word;
  overflow-wrap: anywhere;
}
.comment-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  margin-bottom: 3px;
  font-size: 0.8rem;
}
.comment-time {
  margin-left: auto;
  font-size: 0.72rem;
  color: var(--text-muted);
  white-space: nowrap;
}
.comment-reply {
  font-size: 0.76rem;
  color: var(--text-secondary);
  border-left: 2px solid var(--accent);
  padding-left: 6px;
  margin-bottom: 4px;
}
.comment-text {
  font-size: 0.88rem;
  line-height: 1.44;
}
.comment-service-text {
  font-size: 0.8rem;
  color: var(--text-secondary);
  font-style: italic;
}
.comments-thread .media-photo,
.comments-thread .media-video {
  max-height: 260px;
}

.load-bar {
  align-self: center;
  margin: 8px 0;
  padding: 8px 18px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--accent);
  font-size: 0.84rem;
  font-weight: 600;
  cursor: pointer;
}
.load-bar:hover { background: var(--accent-soft); }
.empty-state {
  text-align: center;
  padding: 48px 20px;
  color: var(--text-secondary);
  font-size: 0.95rem;
}

.lightbox {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: rgba(6, 10, 16, 0.92);
  display: none;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.lightbox.open { display: flex; }
.lightbox-close {
  position: absolute;
  top: 16px;
  right: 20px;
  border: none;
  background: rgba(255, 255, 255, 0.14);
  color: #ffffff;
  width: 40px;
  height: 40px;
  border-radius: 50%;
  font-size: 1.4rem;
  cursor: pointer;
}
.lightbox-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  border: none;
  background: rgba(255, 255, 255, 0.14);
  color: #ffffff;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  font-size: 1.5rem;
  cursor: pointer;
}
.lightbox-prev { left: 16px; }
.lightbox-next { right: 16px; }
.lightbox-close:hover, .lightbox-nav:hover { background: rgba(255, 255, 255, 0.26); }
.lightbox-img {
  max-width: 90vw;
  max-height: 78vh;
  object-fit: contain;
  border-radius: 8px;
}
.lightbox-meta {
  margin-top: 12px;
  color: #e5eef7;
  text-align: center;
  max-width: 720px;
  font-size: 0.86rem;
}
.lightbox-caption { margin-top: 4px; color: #b7c6d6; }
.lightbox-counter { font-size: 0.78rem; color: #8da2b8; margin-top: 4px; }

@media (max-width: 640px) {
  .chat-header { padding: 14px 12px 12px; }
  .toolbar { padding: 8px 10px; }
  .chat-stream { padding: 10px 8px 32px; }
  .msg-col { max-width: 92%; }
  .msg-channel-post .msg-col { max-width: 100%; }
  .msg-avatar-col { width: 32px; }
  .avatar-md { width: 32px; height: 32px; font-size: 0.8rem; }
  .date-divider { top: 146px; }
}`
}

function buildClientScript(isDynamicMode: boolean): string {
  return `(function () {
  'use strict';

  var STORAGE_KEY = 'tg-export-theme';
  var root = document.documentElement;
  var themeBtn = document.getElementById('theme-toggle');

  function applyTheme(theme) {
    root.setAttribute('data-theme', theme);
    if (themeBtn) {
      themeBtn.textContent = theme === 'dark' ? '☀ Light' : '☾ Dark';
    }
    try { localStorage.setItem(STORAGE_KEY, theme); } catch (e) {}
  }

  (function initTheme() {
    var saved = null;
    try { saved = localStorage.getItem(STORAGE_KEY); } catch (e) {}
    if (saved === 'dark' || saved === 'light') {
      applyTheme(saved);
    } else {
      var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      applyTheme(prefersDark ? 'dark' : 'light');
    }
  })();

  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      var cur = root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      applyTheme(cur === 'dark' ? 'light' : 'dark');
    });
  }

  var streamEl = document.getElementById('chat-stream');
  var searchInput = document.getElementById('search-input');
  var searchClear = document.getElementById('search-clear');
  var senderSelect = document.getElementById('sender-filter');
  var topicSelect = document.getElementById('topic-filter');
  var sourceSelect = document.getElementById('source-filter');
  var topicPillsEl = document.getElementById('topic-pills');
  var toggleSelfBtn = document.getElementById('toggle-self');
  var toggleMediaBtn = document.getElementById('toggle-media');
  var resetBtn = document.getElementById('reset-filters');
  var statusEl = document.getElementById('results-status');
  var btnTop = document.getElementById('btn-top');
  var btnBottom = document.getElementById('btn-bottom');

  var lbEl = document.getElementById('lightbox');
  var lbImg = document.getElementById('lightbox-img');
  var lbMeta = document.getElementById('lightbox-meta');
  var lbClose = document.getElementById('lightbox-close');
  var lbPrev = document.getElementById('lightbox-prev');
  var lbNext = document.getElementById('lightbox-next');

  var state = {
    query: '',
    sender: '',
    topic: '',
    source: '',
    selfOnly: false,
    mediaOnly: false
  };

  var lightboxItems = [];
  var lightboxIndex = -1;

  function openLightbox(idx) {
    if (idx < 0 || idx >= lightboxItems.length) return;
    lightboxIndex = idx;
    var item = lightboxItems[idx];
    lbImg.src = item.src;
    lbImg.alt = item.caption || 'Photo';
    lbMeta.textContent = '';
    var infoDiv = document.createElement('div');
    infoDiv.textContent = item.sender + ' · ' + item.date;
    lbMeta.appendChild(infoDiv);
    if (item.caption) {
      var capDiv = document.createElement('div');
      capDiv.className = 'lightbox-caption';
      capDiv.textContent = item.caption;
      lbMeta.appendChild(capDiv);
    }
    var cntDiv = document.createElement('div');
    cntDiv.className = 'lightbox-counter';
    cntDiv.textContent = (idx + 1) + ' / ' + lightboxItems.length;
    lbMeta.appendChild(cntDiv);
    lbPrev.style.display = lightboxItems.length > 1 ? '' : 'none';
    lbNext.style.display = lightboxItems.length > 1 ? '' : 'none';
    lbEl.classList.add('open');
  }

  function closeLightbox() {
    lbEl.classList.remove('open');
    lightboxIndex = -1;
  }

  if (lbClose) lbClose.addEventListener('click', closeLightbox);
  if (lbPrev) lbPrev.addEventListener('click', function () {
    if (lightboxItems.length > 1) {
      openLightbox((lightboxIndex - 1 + lightboxItems.length) % lightboxItems.length);
    }
  });
  if (lbNext) lbNext.addEventListener('click', function () {
    if (lightboxItems.length > 1) {
      openLightbox((lightboxIndex + 1) % lightboxItems.length);
    }
  });
  if (lbEl) lbEl.addEventListener('click', function (ev) {
    if (ev.target === lbEl) closeLightbox();
  });
  document.addEventListener('keydown', function (ev) {
    if (!lbEl || !lbEl.classList.contains('open')) return;
    if (ev.key === 'Escape') closeLightbox();
    else if (ev.key === 'ArrowLeft' && lightboxItems.length > 1) {
      openLightbox((lightboxIndex - 1 + lightboxItems.length) % lightboxItems.length);
    } else if (ev.key === 'ArrowRight' && lightboxItems.length > 1) {
      openLightbox((lightboxIndex + 1) % lightboxItems.length);
    }
  });

  function highlightElement(el) {
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('msg-highlight');
    void el.offsetWidth;
    el.classList.add('msg-highlight');
  }

  function syncTopicPills() {
    if (!topicPillsEl) return;
    var pills = topicPillsEl.querySelectorAll('.topic-pill');
    for (var i = 0; i < pills.length; i++) {
      var p = pills[i];
      p.classList.toggle('active', (p.getAttribute('data-topic') || '') === state.topic);
    }
  }

  function hasActiveFilters() {
    return Boolean(state.query || state.sender || state.topic || state.source || state.selfOnly || state.mediaOnly);
  }

  function updateControlStates() {
    if (searchClear) searchClear.classList.toggle('visible', state.query.length > 0);
    if (toggleSelfBtn) toggleSelfBtn.classList.toggle('active', state.selfOnly);
    if (toggleMediaBtn) toggleMediaBtn.classList.toggle('active', state.mediaOnly);
    if (resetBtn) resetBtn.style.display = hasActiveFilters() ? '' : 'none';
    syncTopicPills();
  }

  // Delegated interactions for spoilers, media spoilers, photo lightbox, and reply jumps
  var onJumpToTarget = function (domId) {
    var target = document.getElementById(domId);
    if (target) {
      if (target.classList.contains('hidden')) {
        resetAllFilters();
      }
      highlightElement(target);
    }
  };

  streamEl.addEventListener('click', function (ev) {
    var el = ev.target;
    if (!(el instanceof Element)) return;

    var spoiler = el.closest('.spoiler');
    if (spoiler) {
      spoiler.classList.toggle('revealed');
      return;
    }
    var mediaSpoiler = el.closest('.media-spoiler-wrap');
    if (mediaSpoiler && !mediaSpoiler.classList.contains('revealed')) {
      mediaSpoiler.classList.add('revealed');
      return;
    }
    var replyBtn = el.closest('.reply-clickable');
    if (replyBtn) {
      var targetId = replyBtn.getAttribute('data-reply-target');
      if (targetId) onJumpToTarget(targetId);
      return;
    }
    var photo = el.closest('.media-photo');
    if (photo) {
      var idxAttr = photo.getAttribute('data-lightbox-index');
      if (idxAttr !== null) {
        var idx = Number(idxAttr);
        if (!Number.isNaN(idx)) openLightbox(idx);
      }
    }
  });

  streamEl.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    var el = ev.target;
    if (!(el instanceof Element)) return;
    if (el.classList.contains('spoiler') || el.classList.contains('media-spoiler-wrap')) {
      ev.preventDefault();
      el.classList.add('revealed');
      return;
    }
    var replyKeyEl = el.closest('.reply-clickable');
    if (replyKeyEl) {
      ev.preventDefault();
      var targetId = replyKeyEl.getAttribute('data-reply-target');
      if (targetId) onJumpToTarget(targetId);
    }
  });

  var applyFiltersImpl = function () {};
  function resetAllFilters() {
    state.query = '';
    state.sender = '';
    state.topic = '';
    state.source = '';
    state.selfOnly = false;
    state.mediaOnly = false;
    if (searchInput) searchInput.value = '';
    if (senderSelect) senderSelect.value = '';
    if (topicSelect) topicSelect.value = '';
    if (sourceSelect) sourceSelect.value = '';
    updateControlStates();
    applyFiltersImpl();
  }

  var searchTimer = null;
  if (searchInput) {
    searchInput.addEventListener('input', function () {
      state.query = searchInput.value.trim().toLowerCase();
      updateControlStates();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () { applyFiltersImpl(); }, 120);
    });
  }
  if (searchClear) {
    searchClear.addEventListener('click', function () {
      state.query = '';
      if (searchInput) { searchInput.value = ''; searchInput.focus(); }
      updateControlStates();
      applyFiltersImpl();
    });
  }
  if (senderSelect) {
    senderSelect.addEventListener('change', function () {
      state.sender = senderSelect.value;
      updateControlStates();
      applyFiltersImpl();
    });
  }
  if (topicSelect) {
    topicSelect.addEventListener('change', function () {
      state.topic = topicSelect.value;
      updateControlStates();
      applyFiltersImpl();
    });
  }
  if (sourceSelect) {
    sourceSelect.addEventListener('change', function () {
      state.source = sourceSelect.value;
      updateControlStates();
      applyFiltersImpl();
    });
  }
  if (topicPillsEl) {
    topicPillsEl.addEventListener('click', function (ev) {
      var el = ev.target;
      if (!(el instanceof Element)) return;
      var pill = el.closest('.topic-pill');
      if (!pill) return;
      state.topic = pill.getAttribute('data-topic') || '';
      if (topicSelect) topicSelect.value = state.topic;
      updateControlStates();
      applyFiltersImpl();
    });
  }
  if (toggleSelfBtn) {
    toggleSelfBtn.addEventListener('click', function () {
      state.selfOnly = !state.selfOnly;
      updateControlStates();
      applyFiltersImpl();
    });
  }
  if (toggleMediaBtn) {
    toggleMediaBtn.addEventListener('click', function () {
      state.mediaOnly = !state.mediaOnly;
      updateControlStates();
      applyFiltersImpl();
    });
  }
  if (resetBtn) {
    resetBtn.addEventListener('click', resetAllFilters);
  }

  ${isDynamicMode ? buildDynamicRendererJs() : buildStaticFilterJs()}
})();`
}

function buildStaticFilterJs(): string {
  return `
  (function initStaticMode() {
    var lbDataEl = document.getElementById('lightbox-data');
    if (lbDataEl && lbDataEl.textContent) {
      try { lightboxItems = JSON.parse(lbDataEl.textContent); } catch (e) {}
    }

    var allRows = Array.prototype.slice.call(streamEl.querySelectorAll('.msg-row'));
    var allDividers = Array.prototype.slice.call(streamEl.querySelectorAll('.date-divider'));
    var emptyEl = document.getElementById('empty-state');
    var totalCount = allRows.length;

    applyFiltersImpl = function () {
      var visibleDays = Object.create(null);
      var shown = 0;
      for (var i = 0; i < allRows.length; i++) {
        var row = allRows[i];
        var match = true;
        if (state.selfOnly && row.getAttribute('data-self') !== '1') match = false;
        if (match && state.mediaOnly && row.getAttribute('data-media') !== '1') match = false;
        if (match && state.sender && row.getAttribute('data-sender') !== state.sender) match = false;
        if (match && state.topic && row.getAttribute('data-topic') !== state.topic) match = false;
        if (match && state.source && row.getAttribute('data-source') !== state.source) match = false;
        if (match && state.query) {
          var hay = row.getAttribute('data-search') || '';
          if (hay.indexOf(state.query) === -1) match = false;
        }
        row.classList.toggle('hidden', !match);
        var cDetails = row.querySelector('.comments-thread');
        if (cDetails) {
          if (match && state.query) {
            var cHay = cDetails.getAttribute('data-comments-search') || '';
            if (cHay.indexOf(state.query) !== -1) {
              if (!cDetails.open) {
                cDetails.open = true;
                cDetails.setAttribute('data-auto-opened', '1');
              }
            } else if (cDetails.getAttribute('data-auto-opened') === '1') {
              cDetails.open = false;
              cDetails.removeAttribute('data-auto-opened');
            }
          } else if (cDetails.getAttribute('data-auto-opened') === '1') {
            cDetails.open = false;
            cDetails.removeAttribute('data-auto-opened');
          }
        }
        if (match) {
          shown += 1;
          var d = row.getAttribute('data-day');
          if (d) visibleDays[d] = true;
        }
      }
      for (var j = 0; j < allDividers.length; j++) {
        var div = allDividers[j];
        var dayKey = div.getAttribute('data-day') || '';
        div.classList.toggle('hidden', !visibleDays[dayKey]);
      }
      if (emptyEl) {
        emptyEl.style.display = shown === 0 ? '' : 'none';
      }
      if (statusEl) {
        statusEl.textContent = hasActiveFilters()
          ? 'Showing ' + shown.toLocaleString() + ' of ' + totalCount.toLocaleString() + ' messages'
          : totalCount.toLocaleString() + ' messages';
      }
    };

    if (btnTop) btnTop.addEventListener('click', function () {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    if (btnBottom) btnBottom.addEventListener('click', function () {
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
    });

    updateControlStates();
    applyFiltersImpl();
  })();`
}

function buildDynamicRendererJs(): string {
  return `
  (function initDynamicMode() {
    var dataEl = document.getElementById('export-data');
    if (!dataEl || !dataEl.textContent) return;
    var data = JSON.parse(dataEl.textContent);
    var messages = data.messages || [];
    var senders = data.senders || {};
    var topics = data.topics || [];
    var chatId = data.chatId;
    var chatKind = data.chatKind || 'group';
    var chatAvatarPath = data.chatAvatarPath || null;

    var topicMap = Object.create(null);
    for (var ti = 0; ti < topics.length; ti++) {
      topicMap[String(topics[ti].id)] = topics[ti];
    }

    function formatChatKind(kind) {
      switch (kind) {
        case 'private': return 'Private';
        case 'saved': return 'Saved Messages';
        case 'bot': return 'Bot';
        case 'channel': return 'Channel';
        case 'monoforum': return 'Channel DM';
        case 'group': return 'Group';
        case 'supergroup': return 'Supergroup';
        case 'forum': return 'Forum';
        case 'gigagroup': return 'Gigagroup';
        default: return 'Chat';
      }
    }

    var COLORS = ['#e17076','#faa774','#a695e7','#7bc862','#6ec9cb','#65aadd','#ee7aae','#7c8ce0'];
    function esc(s) {
      return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }
    function escBr(s) { return esc(s).replace(/\\r?\\n/g, '<br>'); }
    function safeUrl(u) {
      if (!u) return null;
      var t = String(u).trim();
      if (/^(https?:|mailto:|tg:|tel:)/i.test(t)) return t;
      if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return null;
      if (/^[\\w.-]+\\.[a-z]{2,}(\\/|$|\\?|#)/i.test(t)) return 'https://' + t;
      return null;
    }
    function relMedia(p) {
      if (!p) return null;
      var posix = String(p).replace(/\\\\/g, '/').replace(/^(\\.\\/)+/, '').replace(/^\\/+/, '');
      var segs = posix.split('/').filter(function (s) { return s && s !== '.'; });
      if (!segs.length || segs.indexOf('..') !== -1) return null;
      return './' + segs.map(encodeURIComponent).join('/');
    }
    function colorFor(key) {
      var h = 0;
      for (var i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
      return COLORS[Math.abs(h) % COLORS.length];
    }
    function initialsOf(name) {
      var parts = String(name || '').trim().split(/\\s+/).filter(Boolean);
      if (!parts.length) return '?';
      var a = Array.from(parts[0])[0] || '?';
      if (parts.length === 1) return a.toUpperCase();
      var b = Array.from(parts[parts.length - 1])[0] || '';
      return (a + b).toUpperCase();
    }
    function fmtSize(b) {
      if (b == null || !isFinite(b)) return '';
      if (b < 1024) return b + ' B';
      var u = ['KB','MB','GB','TB'], v = b / 1024, i = 0;
      while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
      return v.toFixed(v >= 100 ? 0 : 1) + ' ' + u[i];
    }
    function fmtDur(s) {
      if (s == null || !isFinite(s)) return '';
      var t = Math.max(0, Math.round(s)), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
      return h > 0
        ? h + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0')
        : m + ':' + String(sec).padStart(2, '0');
    }
    function msgIso(m) {
      return (m.date && /^\\d{4}-\\d{2}-\\d{2}/.test(m.date)) ? m.date : new Date(m.dateUnix * 1000).toISOString();
    }
    function fmtDayLabel(day) {
      var d = new Date(day + 'T00:00:00Z');
      if (isNaN(d.getTime())) return day;
      return d.toLocaleDateString('en-US', { weekday: 'short', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
    }

    var KIND_PRIO = { blockquote:0, pre:1, text_link:2, url:2, email:2, phone_number:2, spoiler:3, bold:4, italic:5, underline:6, strikethrough:7, mention:8, text_mention:8, hashtag:8, cashtag:8, bot_command:8, date_time:8, emoji:9, code:10 };
    function normKind(k) {
      if (k === 'strike') return 'strikethrough';
      if (k === 'custom_emoji') return 'emoji';
      return Object.prototype.hasOwnProperty.call(KIND_PRIO, k) ? k : null;
    }
    function cmpE(a, b) {
      if (a.start !== b.start) return a.start - b.start;
      if (a.end !== b.end) return b.end - a.end;
      return a.prio - b.prio;
    }
    function insE(q, item) {
      var lo = 0, hi = q.length;
      while (lo < hi) {
        var mid = (lo + hi) >>> 1;
        if (cmpE(q[mid], item) <= 0) lo = mid + 1; else hi = mid;
      }
      q.splice(lo, 0, item);
    }
    function renderEntities(text, entities) {
      if (!text) return '';
      if (!entities || !entities.length) return escBr(text);
      var len = text.length, norm = [];
      for (var i = 0; i < entities.length; i++) {
        var raw = entities[i];
        var k = normKind(raw.kind);
        if (!k || !isFinite(raw.offset) || !isFinite(raw.length) || raw.length <= 0) continue;
        var st = Math.max(0, Math.min(len, Math.trunc(raw.offset)));
        var en = Math.max(0, Math.min(len, Math.trunc(raw.offset + raw.length)));
        if (en <= st) continue;
        norm.push({ kind: k, start: st, end: en, prio: KIND_PRIO[k], raw: raw });
      }
      norm.sort(cmpE);
      var root = { kind: 'root', start: 0, end: len, children: [] };
      var stack = [root], q = norm.slice();
      while (q.length) {
        var e = q.shift();
        while (stack.length > 1 && stack[stack.length - 1].end <= e.start) stack.pop();
        var par = stack[stack.length - 1];
        if (par.kind === 'pre' || par.kind === 'code') {
          if (e.end > par.end) insE(q, { kind: e.kind, start: par.end, end: e.end, prio: e.prio, raw: e.raw });
          continue;
        }
        var dup = null;
        for (var si = 0; si < stack.length; si++) { if (stack[si].kind === e.kind) { dup = stack[si]; break; } }
        if (dup) {
          if (e.end > dup.end) insE(q, { kind: e.kind, start: dup.end, end: e.end, prio: e.prio, raw: e.raw });
          continue;
        }
        if (e.end > par.end) {
          insE(q, { kind: e.kind, start: par.end, end: e.end, prio: e.prio, raw: e.raw });
          var hn = { kind: e.kind, start: e.start, end: par.end, raw: e.raw, children: [] };
          par.children.push(hn); stack.push(hn); continue;
        }
        var n = { kind: e.kind, start: e.start, end: e.end, raw: e.raw, children: [] };
        par.children.push(n); stack.push(n);
      }
      function walk(node) {
        if (node.kind === 'pre') {
          var lang = (node.raw && node.raw.language ? String(node.raw.language).trim() : '');
          var badge = lang ? '<span class="code-lang">' + esc(lang) + '</span>' : '';
          return '<pre class="code-block">' + badge + '<code>' + esc(text.slice(node.start, node.end)) + '</code></pre>';
        }
        if (node.kind === 'code') return '<code class="inline-code">' + esc(text.slice(node.start, node.end)) + '</code>';
        var inner = '', cur = node.start;
        for (var ci = 0; ci < node.children.length; ci++) {
          var ch = node.children[ci];
          if (ch.start > cur) inner += escBr(text.slice(cur, ch.start));
          inner += walk(ch);
          cur = ch.end;
        }
        if (cur < node.end) inner += escBr(text.slice(cur, node.end));
        switch (node.kind) {
          case 'root': return inner;
          case 'bold': return '<strong>' + inner + '</strong>';
          case 'italic': return '<em>' + inner + '</em>';
          case 'underline': return '<u>' + inner + '</u>';
          case 'strikethrough': return '<s>' + inner + '</s>';
          case 'spoiler': return '<span class="spoiler" tabindex="0" role="button" title="Click to reveal spoiler">' + inner + '</span>';
          case 'blockquote': return '<blockquote class="tg-quote">' + inner + '</blockquote>';
          case 'text_link': {
            var h1 = safeUrl(node.raw && node.raw.url);
            return h1 ? '<a class="msg-link" href="' + esc(h1) + '" target="_blank" rel="noopener noreferrer">' + inner + '</a>' : inner;
          }
          case 'url': {
            var h2 = safeUrl(text.slice(node.start, node.end));
            return h2 ? '<a class="msg-link" href="' + esc(h2) + '" target="_blank" rel="noopener noreferrer">' + inner + '</a>' : inner;
          }
          case 'email': {
            var emAddr = encodeURI(text.slice(node.start, node.end).trim()).replace(/[?#&]/g, encodeURIComponent);
            return '<a class="msg-link" href="mailto:' + esc(emAddr) + '">' + inner + '</a>';
          }
          case 'phone_number': {
            var tel = text.slice(node.start, node.end).replace(/[^+\\d]/g, '');
            return tel ? '<a class="msg-link" href="tel:' + esc(tel) + '">' + inner + '</a>' : inner;
          }
          case 'mention': case 'text_mention': return '<span class="entity-mention">' + inner + '</span>';
          case 'hashtag': case 'cashtag': case 'bot_command': return '<span class="entity-tag">' + inner + '</span>';
          case 'emoji': return '<span class="entity-emoji">' + inner + '</span>';
          case 'date_time': return '<span class="entity-datetime">' + inner + '</span>';
          default: return inner;
        }
      }
      return walk(root);
    }

    function wrapSpoiler(html, hasSpoiler) {
      if (!hasSpoiler) return html;
      return '<div class="media-spoiler-wrap" tabindex="0" role="button" title="Click to reveal spoiler"><div class="media-spoiler-content">' + html + '</div><div class="media-spoiler-overlay">Spoiler · Click to reveal</div></div>';
    }
    function missingMedia(label, media) {
      var details = [];
      if (media.fileName) details.push(media.fileName);
      if (media.mimeType) details.push(media.mimeType);
      var sz = fmtSize(media.fileSize); if (sz) details.push(sz);
      var fail = media.downloadStatus === 'failed';
      return '<div class="media-missing ' + (fail ? 'media-status-failed' : 'media-status-skipped') + '"><div class="media-missing-head"><span class="media-missing-label">' + esc(label) + '</span><span class="media-missing-badge">' + (fail ? 'Download failed' : 'Skipped') + '</span></div>' + (details.length ? '<div class="media-missing-meta">' + esc(details.join(' · ')) + '</div>' : '') + (media.downloadError ? '<div class="media-missing-reason">' + esc(media.downloadError) + '</div>' : '') + '</div>';
    }

    function collectMarkupTextDyn(markup) {
      if (!markup || !Array.isArray(markup.rows) || !markup.rows.length) return '';
      var out = [];
      for (var ri = 0; ri < markup.rows.length; ri++) {
        var row = markup.rows[ri];
        if (!Array.isArray(row)) continue;
        for (var bi = 0; bi < row.length; bi++) {
          if (row[bi] && row[bi].text) out.push(row[bi].text);
        }
      }
      return out.join(' ');
    }

    function collectCommentsTextDyn(comments) {
      if (!Array.isArray(comments) || !comments.length) return '';
      var out = [];
      for (var ci = 0; ci < comments.length; ci++) {
        var c = comments[ci];
        if (!c) continue;
        var cs = senders[c.senderKey];
        out.push(
          (cs && cs.displayName) || c.senderName || '',
          (cs && cs.username) ? '@' + cs.username : '',
          c.text || '',
          (c.action && c.action.summary) || '',
          (c.media && c.media.fileName) || '',
          (c.media && c.media.poll && c.media.poll.question) || '',
          (c.media && c.media.webpage && c.media.webpage.title) || '',
          (c.media && c.media.location && c.media.location.title) || '',
          collectMarkupTextDyn(c.replyMarkup)
        );
      }
      return out.filter(Boolean).join(' ').toLowerCase();
    }

    var msgIndexByKey = Object.create(null);
    var searchHaystacks = new Array(messages.length);
    var commentSearchHaystacks = new Array(messages.length);
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      msgIndexByKey[m.sourceChatId + ':' + m.id] = i;
      var s = senders[m.senderKey];
      var t = m.topicId != null ? topicMap[String(m.topicId)] : null;
      var cSearch = collectCommentsTextDyn(m.comments);
      commentSearchHaystacks[i] = cSearch;
      var savedSearch = (m.savedPeerName && String(m.savedPeerName).replace(/\\r?\\n/g, ' ').trim())
        || (m.savedPeerId != null ? 'Chat ' + m.savedPeerId : '');
      searchHaystacks[i] = [
        (s && s.displayName) || m.senderName || '',
        (s && s.username) ? '@' + s.username : '',
        m.authorSignature || '',
        savedSearch,
        m.text || '',
        (m.action && m.action.summary) || '',
        (m.media && m.media.fileName) || '',
        (m.media && m.media.poll && m.media.poll.question) || '',
        (m.media && m.media.webpage && m.media.webpage.title) || '',
        (m.media && m.media.location && m.media.location.title) || '',
        (t && t.title) || '',
        collectMarkupTextDyn(m.replyMarkup),
        cSearch
      ].join(' ').toLowerCase();
    }

    var filteredIndices = [];
    var photoIndexByKey = Object.create(null);
    var PAGE_SIZE = 250;
    var winStart = 0;
    var winEnd = 0;

    function rebuildLightboxForFiltered() {
      lightboxItems = [];
      photoIndexByKey = Object.create(null);
      for (var fi = 0; fi < filteredIndices.length; fi++) {
        var idx = filteredIndices[fi];
        var m = messages[idx];
        var msgDomId = 'msg-' + m.sourceChatId + '-' + m.id;
        if (!m.isService && m.media && m.media.type === 'photo' && m.media.downloadStatus === 'downloaded') {
          var src = relMedia(m.media.localPath);
          if (src) {
            var s = senders[m.senderKey];
            photoIndexByKey[msgDomId] = lightboxItems.length;
            lightboxItems.push({
              src: src,
              caption: m.text || '',
              sender: (s && s.displayName) || m.senderName || 'Unknown',
              date: msgIso(m).replace('T', ' ').slice(0, 19) + ' UTC',
              msgDomId: msgDomId
            });
          }
        }
        if (Array.isArray(m.comments) && m.comments.length) {
          for (var ci = 0; ci < m.comments.length; ci++) {
            var c = m.comments[ci];
            if (!c || c.isService || !c.media || c.media.type !== 'photo' || c.media.downloadStatus !== 'downloaded') continue;
            var cSrc = relMedia(c.media.localPath);
            if (cSrc) {
              var cDomId = 'comment-' + m.sourceChatId + '-' + m.id + '-' + c.sourceChatId + '-' + c.id;
              var cs = senders[c.senderKey];
              photoIndexByKey[cDomId] = lightboxItems.length;
              lightboxItems.push({
                src: cSrc,
                caption: c.text || '',
                sender: (cs && cs.displayName) || c.senderName || 'Unknown',
                date: msgIso(c).replace('T', ' ').slice(0, 19) + ' UTC',
                msgDomId: cDomId
              });
            }
          }
        }
      }
    }

    function renderMediaDyn(media, domId) {
      var url = relMedia(media.localPath);
      var ok = media.downloadStatus === 'downloaded' && url;
      switch (media.type) {
        case 'photo': {
          if (!ok) return missingMedia('Photo', media);
          var pIdx = photoIndexByKey[domId];
          var attr = pIdx !== undefined ? ' data-lightbox-index="' + pIdx + '"' : '';
          return '<div class="media-block">' + wrapSpoiler('<img class="media-photo" src="' + esc(url) + '" loading="lazy" alt="Photo"' + attr + ' data-msg-id="' + esc(domId) + '">', media.hasSpoiler) + '</div>';
        }
        case 'video': {
          if (!ok) return missingMedia('Video', media);
          var meta = [];
          if (media.fileName) meta.push(media.fileName);
          var dur = fmtDur(media.duration); if (dur) meta.push(dur);
          var sz = fmtSize(media.fileSize); if (sz) meta.push(sz);
          return '<div class="media-block">' + wrapSpoiler('<video class="media-video" controls preload="metadata" src="' + esc(url) + '"></video>', media.hasSpoiler) + (meta.length ? '<div class="media-caption-bar"><span>' + esc(meta.join(' · ')) + '</span><a class="media-dl-link" href="' + esc(url) + '" download>Download</a></div>' : '') + '</div>';
        }
        case 'animation': {
          if (!ok) return missingMedia('Animation (GIF)', media);
          return '<div class="media-block">' + wrapSpoiler('<div class="gif-wrap"><video class="media-video media-gif" controls autoplay loop muted playsinline preload="metadata" src="' + esc(url) + '"></video><span class="gif-badge">GIF</span></div>', media.hasSpoiler) + '</div>';
        }
        case 'video_note': {
          if (!ok) return missingMedia('Video note', media);
          var d = fmtDur(media.duration);
          return '<div class="media-block media-video-note-wrap"><video class="media-video-note" controls preload="metadata" playsinline src="' + esc(url) + '"></video>' + (d ? '<div class="media-sub-note">Video note · ' + esc(d) + '</div>' : '') + '</div>';
        }
        case 'voice': {
          if (!ok) return missingMedia('Voice message', media);
          var vm = ['Voice message'];
          var vd = fmtDur(media.duration); if (vd) vm.push(vd);
          var vs = fmtSize(media.fileSize); if (vs) vm.push(vs);
          return '<div class="media-block media-audio-card"><div class="media-audio-title">🎤 ' + esc(vm.join(' · ')) + '</div><audio class="media-audio" controls preload="metadata" src="' + esc(url) + '"></audio></div>';
        }
        case 'audio': {
          if (!ok) return missingMedia('Audio', media);
          var atitle = (media.performer && media.title) ? (media.performer + ' — ' + media.title) : (media.title || media.fileName || 'Audio');
          var am = [];
          var ad = fmtDur(media.duration); if (ad) am.push(ad);
          var asz = fmtSize(media.fileSize); if (asz) am.push(asz);
          return '<div class="media-block media-audio-card"><div class="media-audio-title">🎵 ' + esc(atitle) + '</div>' + (am.length ? '<div class="media-audio-meta">' + esc(am.join(' · ')) + ' · <a class="media-dl-link" href="' + esc(url) + '" download>Download</a></div>' : '') + '<audio class="media-audio" controls preload="metadata" src="' + esc(url) + '"></audio></div>';
        }
        case 'sticker': {
          var em = media.emoji ? '<span class="sticker-emoji">' + esc(media.emoji) + '</span>' : '';
          if (!ok) return missingMedia(media.emoji ? 'Sticker ' + media.emoji : 'Sticker', media);
          var lp = String(media.localPath || '').toLowerCase();
          if (lp.endsWith('.webm') || lp.endsWith('.mp4')) return '<div class="media-block media-sticker-wrap"><video class="media-sticker" autoplay loop muted playsinline src="' + esc(url) + '"></video>' + em + '</div>';
          if (/\\.(webp|png|jpe?g|gif)$/.test(lp)) return '<div class="media-block media-sticker-wrap"><img class="media-sticker" loading="lazy" src="' + esc(url) + '" alt="Sticker">' + em + '</div>';
          return '<div class="media-block doc-card"><div class="doc-icon">🎭</div><div class="doc-info"><div class="doc-name">' + esc(media.fileName || 'Animated sticker') + ' ' + em + '</div></div><a class="doc-dl" href="' + esc(url) + '" download>Save</a></div>';
        }
        case 'document': {
          if (!ok) return missingMedia('Document', media);
          var dm = [];
          if (media.mimeType) dm.push(media.mimeType);
          var dsz = fmtSize(media.fileSize); if (dsz) dm.push(dsz);
          return '<div class="media-block doc-card"><div class="doc-icon">📄</div><div class="doc-info"><div class="doc-name">' + esc(media.fileName || 'Document') + '</div><div class="doc-meta">' + esc(dm.join(' · ') || 'Attachment') + '</div></div><a class="doc-dl" href="' + esc(url) + '" download>Download</a></div>';
        }
        case 'poll': {
          if (!media.poll) return '<div class="media-block media-card">Poll</div>';
          var p = media.poll;
          var opts = (p.answers || []).map(function (a) {
            var rawPct = p.totalVoters > 0 ? Math.round((a.voters / p.totalVoters) * 100) : 0;
            var pct = Math.max(0, Math.min(100, rawPct));
            var cls = a.correct ? ' poll-opt-correct' : (a.chosen ? ' poll-opt-chosen' : '');
            var ck = a.correct ? '✅ ' : (a.chosen ? '✓ ' : '');
            return '<div class="poll-opt' + cls + '"><div class="poll-opt-bar" style="width:' + pct + '%"></div><div class="poll-opt-row"><span class="poll-opt-text">' + ck + esc(a.text) + '</span><span class="poll-opt-stat">' + pct + '% (' + a.voters.toLocaleString() + ')</span></div></div>';
          }).join('');
          return '<div class="media-block media-card poll-card"><div class="poll-type">' + (p.isQuiz ? 'Quiz' : 'Poll') + (p.isClosed ? ' · Closed' : '') + '</div><div class="poll-question">' + esc(p.question) + '</div><div class="poll-options">' + opts + '</div>' + (p.solution ? '<div class="poll-solution">💡 ' + esc(p.solution) + '</div>' : '') + '<div class="poll-footer">' + p.totalVoters.toLocaleString() + ' total votes</div></div>';
        }
        case 'location': case 'live_location': case 'venue': {
          if (!media.location) return '<div class="media-block media-card">Location</div>';
          var loc = media.location;
          var gm = 'https://maps.google.com/?q=' + encodeURIComponent(loc.latitude + ',' + loc.longitude);
          var osm = 'https://www.openstreetmap.org/?mlat=' + encodeURIComponent(loc.latitude) + '&mlon=' + encodeURIComponent(loc.longitude) + '#map=16/' + encodeURIComponent(loc.latitude) + '/' + encodeURIComponent(loc.longitude);
          var ttl = (media.type === 'venue' && loc.title) ? loc.title : (media.type === 'live_location' ? 'Live Location' : 'Location');
          return '<div class="media-block media-card location-card"><div class="card-title">📍 ' + esc(ttl) + '</div>' + (loc.address ? '<div class="card-sub">' + esc(loc.address) + '</div>' : '') + '<div class="card-coords">' + loc.latitude.toFixed(6) + ', ' + loc.longitude.toFixed(6) + '</div><div class="card-links"><a class="msg-link" href="' + esc(osm) + '" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> · <a class="msg-link" href="' + esc(gm) + '" target="_blank" rel="noopener noreferrer">Google Maps</a></div></div>';
        }
        case 'contact': {
          if (!media.contact) return '<div class="media-block media-card">Contact</div>';
          var c = media.contact, cn = (c.firstName + ' ' + c.lastName).trim() || 'Contact';
          return '<div class="media-block media-card contact-card"><div class="avatar avatar-sm" style="background:' + colorFor('contact:' + cn) + '">' + esc(initialsOf(cn)) + '</div><div class="contact-info"><div class="card-title">' + esc(cn) + '</div><div class="card-sub">' + esc(c.phoneNumber || '') + '</div></div></div>';
        }
        case 'webpage': {
          if (!media.webpage) return '';
          var w = media.webpage, wu = safeUrl(w.url);
          var wt = w.title || w.displayUrl;
          return '<div class="media-block webpage-card">' + (w.siteName ? '<div class="webpage-site">' + esc(w.siteName) + '</div>' : '') + (wu ? '<a class="webpage-title" href="' + esc(wu) + '" target="_blank" rel="noopener noreferrer">' + esc(wt) + '</a>' : '<div class="webpage-title">' + esc(wt) + '</div>') + (w.description ? '<div class="webpage-desc">' + escBr(w.description) + '</div>' : '') + '<div class="webpage-url">' + esc(w.displayUrl) + '</div></div>';
        }
        case 'dice': return media.dice ? '<div class="media-block media-card dice-card"><span class="dice-emoji">' + esc(media.dice.emoji) + '</span><span class="dice-val">Rolled <strong>' + media.dice.value + '</strong></span></div>' : '';
        case 'todo': {
          if (!media.todo) return '';
          var tli = (media.todo.items || []).map(function (it) {
            return '<li class="todo-item' + (it.isCompleted ? ' todo-done' : '') + '"><span class="todo-box">' + (it.isCompleted ? '☑' : '☐') + '</span><span>' + esc(it.text) + '</span></li>';
          }).join('');
          return '<div class="media-block media-card todo-card"><div class="card-title">📋 ' + esc(media.todo.title) + '</div><ul class="todo-list">' + tli + '</ul></div>';
        }
        case 'game': return media.game ? '<div class="media-block media-card"><div class="card-title">🎮 ' + esc(media.game.title) + '</div>' + (media.game.description ? '<div class="card-sub">' + esc(media.game.description) + '</div>' : '') + '</div>' : '';
        case 'invoice': return media.invoice ? '<div class="media-block media-card"><div class="card-title">💳 ' + esc(media.invoice.title) + '</div><div class="card-amount">' + esc(media.invoice.amount + ' ' + media.invoice.currency) + '</div></div>' : '';
        case 'story': return media.story ? '<div class="media-block media-card"><div class="card-title">⭕ Story #' + media.story.storyId + '</div></div>' : '';
        case 'paid': return media.paid ? '<div class="media-block media-card"><div class="card-title">⭐ Paid Media</div><div class="card-sub">' + media.paid.itemsCount + ' items · ' + esc(media.paid.priceStars) + ' Stars</div></div>' : '';
        default: return '<div class="media-block media-card"><div class="card-sub">Unsupported media</div></div>';
      }
    }

    function summarizeMediaDyn(media) {
      switch (media.type) {
        case 'photo': return 'Photo';
        case 'video': return 'Video';
        case 'animation': return 'GIF';
        case 'video_note': return 'Video note';
        case 'voice': return 'Voice message';
        case 'audio': return media.title ? 'Audio: ' + media.title : 'Audio';
        case 'sticker': return media.emoji ? 'Sticker ' + media.emoji : 'Sticker';
        case 'document': return media.fileName ? 'Document: ' + media.fileName : 'Document';
        case 'poll': return media.poll ? 'Poll: ' + media.poll.question : 'Poll';
        case 'location': return 'Location';
        case 'live_location': return 'Live location';
        case 'venue': return (media.location && media.location.title) ? 'Venue: ' + media.location.title : 'Venue';
        case 'contact': return media.contact ? ('Contact: ' + (media.contact.firstName + ' ' + media.contact.lastName).trim()) : 'Contact';
        case 'webpage': return (media.webpage && (media.webpage.title || media.webpage.displayUrl)) || 'Webpage';
        case 'dice': return media.dice ? (media.dice.emoji + ' ' + media.dice.value) : 'Dice';
        case 'todo': return media.todo ? 'Todo: ' + media.todo.title : 'Todo';
        case 'game': return media.game ? 'Game: ' + media.game.title : 'Game';
        case 'invoice': return media.invoice ? 'Invoice: ' + media.invoice.title : 'Invoice';
        case 'story': return 'Story';
        case 'paid': return 'Paid media';
        default: return 'Media';
      }
    }

    function excerptDyn(msg) {
      if (!msg) return '';
      var clean = (msg.text || '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean.length > 120 ? clean.slice(0, 117) + '...' : clean;
      if (msg.media) return summarizeMediaDyn(msg.media);
      if (msg.action && msg.action.summary) return msg.action.summary;
      return '';
    }

    function renderReactionsDyn(reactions) {
      if (!Array.isArray(reactions) || !reactions.length) return '';
      return '<div class="reactions-row">' + reactions.map(function (r) {
        return '<span class="reaction-pill' + (r.chosenBySelf ? ' reaction-self' : '') + '"><span class="reaction-emoji">' + esc(r.isPaid ? '⭐' : (r.emoji || '✨')) + '</span><span class="reaction-count">' + r.count.toLocaleString() + '</span></span>';
      }).join('') + '</div>';
    }

    function renderReplyMarkupDyn(markup) {
      if (!markup || !Array.isArray(markup.rows) || !markup.rows.length) return '';
      var rowsHtml = [];
      for (var ri = 0; ri < markup.rows.length; ri++) {
        var row = markup.rows[ri];
        if (!Array.isArray(row) || !row.length) continue;
        var btns = [];
        for (var bi = 0; bi < row.length; bi++) {
          var btn = row[bi];
          if (!btn) continue;
          var lbl = String(btn.text || btn.type || 'Button').replace(/\\r?\\n/g, ' ').trim() || 'Button';
          var u = safeUrl(btn.url);
          if (u) {
            btns.push('<a class="markup-btn markup-btn-link" href="' + esc(u) + '" target="_blank" rel="noopener noreferrer" title="' + esc(u) + '">' + esc(lbl) + '<span class="markup-btn-ext" aria-hidden="true">↗</span></a>');
          } else {
            var ttl = btn.type ? ' title="' + esc(btn.type) + '"' : '';
            btns.push('<span class="markup-btn"' + ttl + '>' + esc(lbl) + '</span>');
          }
        }
        if (btns.length) rowsHtml.push('<div class="reply-markup-row">' + btns.join('') + '</div>');
      }
      if (!rowsHtml.length) return '';
      return '<div class="reply-markup" data-markup-kind="' + esc(markup.kind || 'inline') + '">' + rowsHtml.join('') + '</div>';
    }

    function renderCommentsDyn(comments, parentMsg, autoOpen) {
      if (!Array.isArray(comments) || !comments.length) return '';
      var commentById = Object.create(null);
      for (var cmi = 0; cmi < comments.length; cmi++) {
        if (comments[cmi]) commentById[String(comments[cmi].id)] = comments[cmi];
      }
      var cnt = comments.length;
      var sumLabel = cnt.toLocaleString() + (cnt === 1 ? ' comment' : ' comments');
      var items = [];
      for (var ci = 0; ci < comments.length; ci++) {
        var c = comments[ci];
        if (!c) continue;
        var cDomId = 'comment-' + parentMsg.sourceChatId + '-' + parentMsg.id + '-' + c.sourceChatId + '-' + c.id;
        var cIso = msgIso(c);
        var cDay = cIso.slice(0, 10);
        var cTime = cIso.slice(11, 16);
        var cs = senders[c.senderKey];
        var cName = (cs && cs.displayName) || c.senderName || 'Unknown';
        var cIsSelf = Boolean(c.fromSelf || (cs && cs.isSelf));

        if (c.isService) {
          var cSum = (c.action && c.action.summary) || c.text || 'Service action';
          items.push('<div class="comment-item comment-service" id="' + esc(cDomId) + '"><div class="comment-body"><span class="comment-service-text">' + esc(cSum) + '</span></div><time class="comment-time" datetime="' + esc(cIso) + '" title="' + esc(cIso) + '">' + esc(cDay + ' ' + cTime) + '</time></div>');
          continue;
        }

        var cAvSrc = relMedia(cs && cs.avatarPath);
        var cAvHtml = cAvSrc
          ? '<img class="avatar avatar-sm" src="' + esc(cAvSrc) + '" loading="lazy" alt="' + esc(cName) + '">'
          : '<div class="avatar avatar-sm avatar-initials" style="background:' + colorFor(c.senderKey) + '" aria-hidden="true">' + esc(initialsOf(cName)) + '</div>';
        var cRole = c.fromRank || (cs && cs.memberTitle) || (cs && cs.isBot ? 'Bot' : (cs && cs.memberStatus === 'creator' ? 'Owner' : (cs && cs.memberStatus === 'admin' ? 'Admin' : null)));
        var cHdr = '<div class="comment-header"><span class="sender-name"' + (cIsSelf ? '' : ' style="color:' + colorFor(c.senderKey) + '"') + '>' + esc(cName) + '</span>' + (cIsSelf ? '<span class="self-badge">You</span>' : '') + (cs && cs.username ? '<span class="sender-username">@' + esc(cs.username) + '</span>' : '') + (cRole ? '<span class="role-pill">' + esc(cRole) + '</span>' : '') + (c.editDate ? '<span class="msg-edited" title="Edited ' + esc(c.editDate) + '">edited</span>' : '') + '<time class="comment-time" datetime="' + esc(cIso) + '" title="' + esc(cIso) + '">' + esc(cDay + ' ' + cTime) + '</time></div>';

        var cReply = '';
        if (c.replyTo) {
          var cr = c.replyTo;
          var cQuote = cr.quoteText ? String(cr.quoteText).trim() : '';
          var isImplicitParent = cr.origin === 'same_chat'
            && !cr.isQuote
            && !cQuote
            && (cr.threadId == null
              || cr.messageId === cr.threadId
              || cr.messageId === parentMsg.id
              || cr.messageId === c.parentPostId);
          if (!isImplicitParent) {
            var rComment = cr.messageId != null ? commentById[String(cr.messageId)] : null;
            var rAuthor = cr.senderName || (rComment ? ((senders[rComment.senderKey] && senders[rComment.senderKey].displayName) || rComment.senderName) : null);
            var tLbl = '';
            if (rAuthor && cr.messageId != null) tLbl = rAuthor + ' (#' + cr.messageId + ')';
            else if (rAuthor) tLbl = rAuthor;
            else if (cr.messageId != null) tLbl = '#' + cr.messageId;
            else if (cr.origin === 'other_chat') tLbl = 'Another chat';
            else if (cr.origin === 'private') tLbl = 'Private message';
            if (tLbl || cQuote) {
              var qSnip = cQuote ? ((tLbl ? ': ' : '') + '“' + cQuote.slice(0, 90) + '”') : '';
              cReply = '<div class="comment-reply">↩ ' + esc(tLbl) + esc(qSnip) + '</div>';
            }
          }
        }

        var cMedia = c.media ? renderMediaDyn(c.media, cDomId) : '';
        var cText = c.text ? '<div class="comment-text">' + renderEntities(c.text, c.entities) + '</div>' : '';
        var cReact = renderReactionsDyn(c.reactions);
        var cMarkup = renderReplyMarkupDyn(c.replyMarkup);

        items.push('<div class="comment-item' + (cIsSelf ? ' comment-self' : '') + '" id="' + esc(cDomId) + '"><div class="comment-avatar">' + cAvHtml + '</div><div class="comment-body">' + cHdr + cReply + cMedia + cText + cReact + cMarkup + '</div></div>');
      }
      return '<details class="comments-thread"' + (autoOpen ? ' open' : '') + '><summary class="comments-summary">💬 ' + sumLabel + '</summary><div class="comments-list">' + items.join('') + '</div></details>';
    }

    function renderMessageDyn(msgIdx) {
      var m = messages[msgIdx];
      var domId = 'msg-' + m.sourceChatId + '-' + m.id;
      var iso = msgIso(m);
      var timeShort = iso.slice(11, 16);
      var s = senders[m.senderKey];
      var sName = (s && s.displayName) || m.senderName || 'Unknown';
      var t = m.topicId != null ? topicMap[String(m.topicId)] : null;
      var savedLabel = (m.savedPeerName && String(m.savedPeerName).replace(/\\r?\\n/g, ' ').trim())
        || (m.savedPeerId != null ? 'Chat ' + m.savedPeerId : '');

      if (m.isService) {
        var sum = (m.action && m.action.summary) || m.text || 'Service action';
        var sPill = savedLabel ? '<span class="saved-source-pill">Saved from: ' + esc(savedLabel) + '</span> ' : '';
        return '<div class="msg-row msg-service-row" id="' + esc(domId) + '"><div class="service-pill">' + (t ? '<span class="topic-chip-inline">' + esc(t.title) + '</span> ' : '') + sPill + '<span>' + esc(sum) + '</span>' + (m.isFromMigratedGroup ? ' <span class="mini-badge">Migrated</span>' : '') + ' <time class="service-time" title="' + esc(iso) + '">' + esc(timeShort) + '</time></div></div>';
      }

      var isChannelPost = Boolean(m.isChannelPost != null ? m.isChannelPost : chatKind === 'channel');
      var isSelf = Boolean(m.fromSelf || (s && s.isSelf));
      var rowCls = isChannelPost ? 'msg-row msg-channel-post' : (isSelf ? 'msg-row msg-self' : 'msg-row msg-other');

      var avHtml = '';
      if (isChannelPost || !isSelf) {
        var avPath = isChannelPost ? ((s && s.avatarPath) || (chatKind === 'channel' ? chatAvatarPath : null)) : (s && s.avatarPath);
        var avSrc = relMedia(avPath);
        avHtml = '<div class="msg-avatar-col">' + (avSrc ? '<img class="avatar avatar-md" src="' + esc(avSrc) + '" loading="lazy" alt="' + esc(sName) + '">' : '<div class="avatar avatar-md avatar-initials" style="background:' + colorFor(m.senderKey) + '">' + esc(initialsOf(sName)) + '</div>') + '</div>';
      }

      var showSelfBadge = isSelf && !isChannelPost;
      var nameStyle = isChannelPost ? ' style="color:var(--accent)"' : (isSelf ? '' : ' style="color:' + colorFor(m.senderKey) + '"');
      var role = isChannelPost
        ? (m.fromRank || null)
        : (m.fromRank || (s && s.memberTitle) || (s && s.isBot ? 'Bot' : (s && s.memberStatus === 'creator' ? 'Owner' : (s && s.memberStatus === 'admin' ? 'Admin' : null))));
      var hdr = '<div class="msg-header"><span class="sender-name"' + nameStyle + '>' + esc(sName) + '</span>' + (showSelfBadge ? '<span class="self-badge">You</span>' : '') + (s && s.username ? '<span class="sender-username">@' + esc(s.username) + '</span>' : '') + (role ? '<span class="role-pill">' + esc(role) + '</span>' : '') + (t ? '<span class="topic-chip-inline">' + esc(t.title) + '</span>' : '') + (m.isFromMigratedGroup ? '<span class="mini-badge">Migrated</span>' : '') + '</div>';
      var savedHtml = savedLabel ? '<div class="saved-source-banner"><span class="saved-source-pill">Saved from: ' + esc(savedLabel) + '</span></div>' : '';

      var fwd = '';
      if (m.forward) {
        var fd = m.forward.date ? m.forward.date.slice(0, 10) : new Date(m.forward.dateUnix * 1000).toISOString().slice(0, 10);
        var fsig = m.forward.signature ? ' (' + m.forward.signature + ')' : '';
        fwd = '<div class="forward-banner">↪ Forwarded from <strong>' + esc(m.forward.senderName) + '</strong>' + esc(fsig) + ' · ' + esc(fd) + '</div>';
      }

      var rpl = '';
      if (m.replyTo) {
        var rp = m.replyTo;
        var tgtIdx = (rp.origin === 'same_chat' && rp.messageId != null)
          ? (msgIndexByKey[m.sourceChatId + ':' + rp.messageId] !== undefined ? msgIndexByKey[m.sourceChatId + ':' + rp.messageId] : msgIndexByKey[chatId + ':' + rp.messageId])
          : undefined;
        var tgtMsg = tgtIdx !== undefined ? messages[tgtIdx] : null;
        var tgtDom = tgtMsg ? ('msg-' + tgtMsg.sourceChatId + '-' + tgtMsg.id) : (rp.origin === 'same_chat' && rp.messageId != null ? 'msg-' + m.sourceChatId + '-' + rp.messageId : null);
        var tgtAuthor = rp.senderName || (tgtMsg ? ((senders[tgtMsg.senderKey] && senders[tgtMsg.senderKey].displayName) || tgtMsg.senderName) : (rp.origin === 'other_chat' ? 'Another chat' : (rp.origin === 'private' ? 'Private message' : 'Message #' + (rp.messageId || '?'))));
        var qHtml = (rp.quoteText && rp.quoteText.trim()) ? escBr(rp.quoteText) : esc(excerptDyn(tgtMsg));
        var rAttrs = tgtDom ? ' class="reply-preview reply-clickable" role="button" tabindex="0" data-reply-target="' + esc(tgtDom) + '"' : ' class="reply-preview"';
        rpl = '<div' + rAttrs + '><div class="reply-author">' + esc(tgtAuthor) + (rp.isQuote ? ' <span class="reply-quote-tag">Quote</span>' : '') + '</div>' + (qHtml ? '<div class="reply-excerpt">' + qHtml + '</div>' : '') + '</div>';
      }

      var mediaHtml = m.media ? renderMediaDyn(m.media, domId) : '';
      var textHtml = m.text ? '<div class="msg-text">' + renderEntities(m.text, m.entities) + '</div>' : '';
      var reactHtml = renderReactionsDyn(m.reactions);

      var pinnedHtml = m.isPinned ? '<span class="msg-pinned" title="Pinned">📌</span>' : '';
      var editedHtml = m.editDate ? '<span class="msg-edited" title="Edited ' + esc(m.editDate) + '">edited</span>' : '';
      var ftr;
      if (isChannelPost) {
        var metrics = [];
        if (m.views != null) metrics.push('<span class="post-metric" title="Views">👁 ' + Number(m.views).toLocaleString() + '</span>');
        if (m.forwards != null) metrics.push('<span class="post-metric" title="Forwards">↗ ' + Number(m.forwards).toLocaleString() + '</span>');
        var cTotal = (Array.isArray(m.comments) && m.comments.length) ? Math.max(m.comments.length, m.repliesCount || 0) : (m.repliesCount || 0);
        if (cTotal > 0) metrics.push('<span class="post-metric" title="Comments">💬 ' + Number(cTotal).toLocaleString() + '</span>');
        if (m.authorSignature && String(m.authorSignature).trim()) metrics.push('<span class="msg-sig" title="Author signature">— ' + esc(String(m.authorSignature).trim()) + '</span>');
        var leftM = metrics.length ? '<span class="post-metrics">' + metrics.join('') + '</span>' : '';
        var rightM = '<span class="msg-footer-right">' + pinnedHtml + editedHtml + '<time class="msg-time" title="' + esc(iso) + '">' + esc(timeShort) + '</time><a class="msg-anchor" href="#' + esc(domId) + '">#' + m.id + '</a></span>';
        ftr = '<div class="msg-footer channel-post-footer">' + leftM + rightM + '</div>';
      } else {
        ftr = '<div class="msg-footer">' + (m.authorSignature ? '<span class="msg-sig">' + esc(m.authorSignature) + '</span>' : '') + pinnedHtml + editedHtml + '<time class="msg-time" title="' + esc(iso) + '">' + esc(timeShort) + '</time><a class="msg-anchor" href="#' + esc(domId) + '">#' + m.id + '</a></div>';
      }

      var markupHtml = renderReplyMarkupDyn(m.replyMarkup);
      var openComments = Boolean(state.query && commentSearchHaystacks[msgIdx] && commentSearchHaystacks[msgIdx].indexOf(state.query) !== -1);
      var commentsHtml = renderCommentsDyn(m.comments, m, openComments);

      return '<article class="' + rowCls + '" id="' + esc(domId) + '" data-chat-kind="' + esc(formatChatKind(chatKind)) + '">' + avHtml + '<div class="msg-col"><div class="msg-bubble">' + hdr + savedHtml + fwd + rpl + mediaHtml + textHtml + reactHtml + ftr + '</div>' + markupHtml + commentsHtml + '</div></article>';
    }

    function renderWindow() {
      var total = filteredIndices.length;
      if (statusEl) {
        statusEl.textContent = hasActiveFilters()
          ? 'Showing ' + total.toLocaleString() + ' of ' + messages.length.toLocaleString() + ' messages'
          : messages.length.toLocaleString() + ' messages';
      }
      if (total === 0) {
        streamEl.innerHTML = '<div class="empty-state">No messages match the current filters.</div>';
        return;
      }

      var parts = [];
      if (winStart > 0) {
        parts.push('<button type="button" class="load-bar" id="load-older">↑ Load older messages (' + winStart.toLocaleString() + ' above)</button>');
      }

      var lastDay = null;
      for (var fi = winStart; fi < winEnd; fi++) {
        var idx = filteredIndices[fi];
        var day = msgIso(messages[idx]).slice(0, 10);
        if (day !== lastDay) {
          lastDay = day;
          parts.push('<div class="date-divider" data-day="' + esc(day) + '">' + esc(fmtDayLabel(day)) + '</div>');
        }
        parts.push(renderMessageDyn(idx));
      }

      var remaining = total - winEnd;
      if (remaining > 0) {
        parts.push('<button type="button" class="load-bar" id="load-newer">↓ Load more messages (' + remaining.toLocaleString() + ' below)</button>');
      }

      streamEl.innerHTML = parts.join('');

      var olderBtn = document.getElementById('load-older');
      if (olderBtn) {
        olderBtn.addEventListener('click', function () {
          var prevHeight = document.documentElement.scrollHeight;
          winStart = Math.max(0, winStart - PAGE_SIZE);
          renderWindow();
          var diff = document.documentElement.scrollHeight - prevHeight;
          window.scrollBy(0, diff);
        });
      }
      var newerBtn = document.getElementById('load-newer');
      if (newerBtn) {
        newerBtn.addEventListener('click', function () {
          winEnd = Math.min(filteredIndices.length, winEnd + PAGE_SIZE);
          renderWindow();
        });
      }
    }

    applyFiltersImpl = function () {
      filteredIndices = [];
      for (var i = 0; i < messages.length; i++) {
        var m = messages[i];
        var s = senders[m.senderKey];
        if (state.selfOnly && !m.fromSelf && !(s && s.isSelf)) continue;
        if (state.mediaOnly && !m.media) continue;
        if (state.sender && m.senderKey !== state.sender) continue;
        if (state.topic && String(m.topicId == null ? '' : m.topicId) !== state.topic) continue;
        if (state.source && String(m.savedPeerId == null ? '' : m.savedPeerId) !== state.source) continue;
        if (state.query && searchHaystacks[i].indexOf(state.query) === -1) continue;
        filteredIndices.push(i);
      }
      rebuildLightboxForFiltered();
      winStart = 0;
      winEnd = Math.min(filteredIndices.length, PAGE_SIZE);
      renderWindow();
    };

    onJumpToTarget = function (domId) {
      var existing = document.getElementById(domId);
      if (existing) {
        highlightElement(existing);
        return;
      }
      var match = /^msg-(-?\\d+)-(\\d+)$/.exec(domId);
      if (!match) return;
      var msgIdx = msgIndexByKey[match[1] + ':' + match[2]];
      if (msgIdx === undefined) return;
      var pos = filteredIndices.indexOf(msgIdx);
      if (pos === -1) {
        resetAllFilters();
        pos = filteredIndices.indexOf(msgIdx);
      }
      if (pos === -1) return;
      winStart = Math.max(0, pos - 80);
      winEnd = Math.min(filteredIndices.length, pos + 170);
      renderWindow();
      var el = document.getElementById(domId);
      if (el) highlightElement(el);
    };

    if (btnTop) btnTop.addEventListener('click', function () {
      if (winStart > 0) {
        winStart = 0;
        winEnd = Math.min(filteredIndices.length, PAGE_SIZE);
        renderWindow();
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    if (btnBottom) btnBottom.addEventListener('click', function () {
      if (winEnd < filteredIndices.length) {
        winEnd = filteredIndices.length;
        winStart = Math.max(0, filteredIndices.length - PAGE_SIZE);
        renderWindow();
      }
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
    });

    updateControlStates();
    applyFiltersImpl();
  })();`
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

export async function writeExportHtml(
  filePath: string,
  payload: ExportWriterPayload,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })

  const messages = deduplicateAndSortMessages(payload.messages)
  const { chat, topics, senders, manifest } = payload
  const exportedAt = manifest?.exportedAt ?? new Date().toISOString()
  const isDynamicMode = messages.length > STATIC_RENDER_LIMIT

  const topicMap = new Map<number, ExportedTopic>()
  for (const topic of topics) {
    topicMap.set(topic.id, topic)
  }

  const senderMsgCounts = new Map<string, number>()
  const fallbackSenderNames = new Map<string, string>()
  const fallbackSenderSelf = new Set<string>()
  const topicMsgCounts = new Map<number, number>()
  const savedSourceMap = new Map<number, { id: number; name: string; count: number }>()
  const messageLookup = new Map<string, ExportedMessage>()
  const photoIndexMap = new Map<string, number>()
  const lightboxPhotos: LightboxPhotoItem[] = []

  let ownerMessages = 0
  let mediaCount = 0
  let migratedMessages = 0
  let totalComments = 0

  for (const msg of messages) {
    messageLookup.set(`${msg.sourceChatId}:${msg.id}`, msg)
    if (msg.fromSelf || senders[msg.senderKey]?.isSelf) {
      ownerMessages += 1
      fallbackSenderSelf.add(msg.senderKey)
    }
    if (msg.media) mediaCount += 1
    if (msg.isFromMigratedGroup) migratedMessages += 1
    if (msg.comments && msg.comments.length > 0) {
      totalComments += msg.comments.length
    }
    if (msg.savedPeerId !== null && msg.savedPeerId !== undefined) {
      const existingSource = savedSourceMap.get(msg.savedPeerId)
      const cleanedName = msg.savedPeerName?.replace(/\r?\n/g, ' ').trim() || ''
      if (existingSource) {
        existingSource.count += 1
        if (cleanedName && existingSource.name === `Chat ${msg.savedPeerId}`) {
          existingSource.name = cleanedName
        }
      } else {
        savedSourceMap.set(msg.savedPeerId, {
          id: msg.savedPeerId,
          name: cleanedName || `Chat ${msg.savedPeerId}`,
          count: 1,
        })
      }
    }
    if (!msg.isService) {
      senderMsgCounts.set(
        msg.senderKey,
        (senderMsgCounts.get(msg.senderKey) ?? 0) + 1,
      )
      if (!fallbackSenderNames.has(msg.senderKey) && msg.senderName) {
        fallbackSenderNames.set(msg.senderKey, msg.senderName)
      }
    }
    if (msg.topicId !== null) {
      topicMsgCounts.set(
        msg.topicId,
        (topicMsgCounts.get(msg.topicId) ?? 0) + 1,
      )
    }

    if (!isDynamicMode) {
      if (
        !msg.isService &&
        msg.media?.type === 'photo' &&
        msg.media.downloadStatus === 'downloaded'
      ) {
        const rel = toRelativeMediaUrl(msg.media.localPath)
        if (rel) {
          const domId = `msg-${msg.sourceChatId}-${msg.id}`
          const s = senders[msg.senderKey]
          photoIndexMap.set(domId, lightboxPhotos.length)
          lightboxPhotos.push({
            src: rel,
            caption: msg.text,
            sender: s?.displayName || msg.senderName || 'Unknown',
            date: `${extractIsoDate(msg).replace('T', ' ').slice(0, 19)} UTC`,
            msgDomId: domId,
          })
        }
      }

      if (msg.comments && msg.comments.length > 0) {
        for (const c of msg.comments) {
          if (
            c.isService ||
            c.media?.type !== 'photo' ||
            c.media.downloadStatus !== 'downloaded'
          ) {
            continue
          }
          const cRel = toRelativeMediaUrl(c.media.localPath)
          if (cRel) {
            const cDomId = `comment-${msg.sourceChatId}-${msg.id}-${c.sourceChatId}-${c.id}`
            const cs = senders[c.senderKey]
            photoIndexMap.set(cDomId, lightboxPhotos.length)
            lightboxPhotos.push({
              src: cRel,
              caption: c.text,
              sender: cs?.displayName || c.senderName || 'Unknown',
              date: `${extractIsoDate(c).replace('T', ' ').slice(0, 19)} UTC`,
              msgDomId: cDomId,
            })
          }
        }
      }
    }
  }

  // Build sorted sender list for filter dropdown
  const senderKeys = new Set<string>([
    ...Object.keys(senders),
    ...senderMsgCounts.keys(),
  ])
  const sortedSenders = Array.from(senderKeys)
    .map((key) => {
      const s = senders[key]
      const count = senderMsgCounts.get(key) ?? 0
      return {
        key,
        displayName: s?.displayName || fallbackSenderNames.get(key) || key,
        username: s?.username ?? null,
        isSelf: Boolean(s?.isSelf || fallbackSenderSelf.has(key)),
        count,
      }
    })
    .filter((item) => item.count > 0 || item.isSelf)
    .sort((a, b) => {
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
      if (b.count !== a.count) return b.count - a.count
      return a.displayName.localeCompare(b.displayName)
    })

  const uniqueSenderCount = Math.max(
    senderMsgCounts.size,
    Object.keys(senders).length,
  )

  const sortedTopics = [...topics].sort((a, b) => {
    if (a.isGeneral !== b.isGeneral) return a.isGeneral ? -1 : 1
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1
    return a.id - b.id
  })

  const sortedSavedSources = Array.from(savedSourceMap.values()).sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count
    return a.name.localeCompare(b.name)
  })

  // Header HTML
  const displayTitle =
    chat.title || (chat.kind === 'saved' ? 'Saved Messages' : `Chat ${chat.id}`)
  const groupAvatarHtml =
    chat.kind === 'saved' && !chat.avatarPath
      ? renderSavedMessagesAvatarHtml('avatar-lg')
      : renderAvatarHtml(
          chat.avatarPath,
          displayTitle,
          `chat:${chat.id}`,
          'avatar-lg',
        )

  const metaItems: string[] = []
  if (chat.username) metaItems.push(`@${chat.username}`)
  const formattedPhone = formatPhoneNumber(chat.phoneNumber)
  if (formattedPhone) {
    metaItems.push(formattedPhone)
  }
  if (chat.membersCount !== null) {
    const unit =
      chat.kind === 'channel'
        ? chat.membersCount === 1
          ? 'subscriber'
          : 'subscribers'
        : chat.membersCount === 1
          ? 'member'
          : 'members'
    metaItems.push(`${chat.membersCount.toLocaleString('en-US')} ${unit}`)
  }
  metaItems.push(`Exported ${exportedAt.slice(0, 10)}`)

  const extraBadges: string[] = []
  if (chat.isVerified) {
    extraBadges.push('<span class="mini-badge badge-verified">Verified</span>')
  }
  if (chat.isBot && chat.kind !== 'bot') {
    extraBadges.push('<span class="mini-badge">Bot</span>')
  }
  if (chat.isSupport) {
    extraBadges.push('<span class="mini-badge">Support</span>')
  }
  if (chat.isPremium) {
    extraBadges.push('<span class="mini-badge">Premium</span>')
  }
  if (chat.isDeleted) {
    extraBadges.push('<span class="mini-badge">Deleted Account</span>')
  }
  if (chat.isArchived) {
    extraBadges.push('<span class="mini-badge">Archived</span>')
  }
  if (chat.hasContentProtection) {
    extraBadges.push('<span class="mini-badge">Protected Content</span>')
  }
  if (chat.kind === 'channel' && chat.linkedChat) {
    const linkedUser = chat.linkedChat.username
      ? ` (@${chat.linkedChat.username})`
      : ''
    extraBadges.push(
      `<span class="mini-badge badge-linked" title="Linked discussion group">💬 Discussion: ${escapeHtml(chat.linkedChat.title)}${escapeHtml(linkedUser)}</span>`,
    )
  }

  const descHtml =
    chat.description && chat.description.trim().length > 0
      ? `<p class="chat-desc">${escapeHtml(chat.description.trim())}</p>`
      : ''

  const statsItems: string[] = [
    `<span class="stat-item"><strong>${messages.length.toLocaleString('en-US')}</strong> ${chat.kind === 'channel' ? (messages.length === 1 ? 'post' : 'posts') : 'messages'}</span>`,
  ]
  if (chat.kind === 'channel') {
    if (chat.membersCount !== null) {
      statsItems.push(
        `<span class="stat-item"><strong>${chat.membersCount.toLocaleString('en-US')}</strong> ${chat.membersCount === 1 ? 'subscriber' : 'subscribers'}</span>`,
      )
    } else {
      statsItems.push(
        `<span class="stat-item"><strong>${uniqueSenderCount.toLocaleString('en-US')}</strong> authors</span>`,
      )
    }
  } else if (chat.kind === 'private' || chat.kind === 'bot') {
    const dmParticipants =
      senderMsgCounts.size > 0
        ? senderMsgCounts.size
        : Math.min(2, Object.keys(senders).length)
    statsItems.push(
      `<span class="stat-item"><strong>${dmParticipants.toLocaleString('en-US')}</strong> participants</span>`,
    )
  } else if (chat.kind === 'monoforum') {
    const monoforumParticipants =
      senderMsgCounts.size > 0 ? senderMsgCounts.size : uniqueSenderCount
    statsItems.push(
      `<span class="stat-item"><strong>${monoforumParticipants.toLocaleString('en-US')}</strong> participants</span>`,
    )
  } else if (chat.kind === 'saved') {
    if (sortedSavedSources.length > 0) {
      statsItems.push(
        `<span class="stat-item"><strong>${sortedSavedSources.length.toLocaleString('en-US')}</strong> ${sortedSavedSources.length === 1 ? 'source' : 'sources'}</span>`,
      )
    }
  } else {
    statsItems.push(
      `<span class="stat-item"><strong>${uniqueSenderCount.toLocaleString('en-US')}</strong> members</span>`,
    )
  }
  if (totalComments > 0) {
    statsItems.push(
      `<span class="stat-item stat-comments"><strong>${totalComments.toLocaleString('en-US')}</strong> ${totalComments === 1 ? 'comment' : 'comments'}</span>`,
    )
  }
  statsItems.push(
    `<span class="stat-item"><strong>${mediaCount.toLocaleString('en-US')}</strong> media</span>`,
  )
  if (chat.kind !== 'saved' && (chat.kind !== 'channel' || ownerMessages > 0)) {
    statsItems.push(
      `<span class="stat-item"><strong>${ownerMessages.toLocaleString('en-US')}</strong> by you</span>`,
    )
  }
  if (migratedMessages > 0) {
    statsItems.push(
      `<span class="stat-item"><strong>${migratedMessages.toLocaleString('en-US')}</strong> migrated</span>`,
    )
  }

  const senderOptionsHtml = sortedSenders
    .map((s) => {
      const label = `${s.displayName}${s.isSelf ? ' (You)' : ''}${s.username ? ` (@${s.username})` : ''} (${s.count.toLocaleString('en-US')})`
      return `<option value="${escapeHtml(s.key)}">${escapeHtml(label)}</option>`
    })
    .join('')

  const showSourceFilter =
    sortedTopics.length === 0 &&
    (chat.kind === 'saved' || chat.kind === 'monoforum') &&
    sortedSavedSources.length > 1

  const topicOrSourceSelectHtml =
    sortedTopics.length > 0
      ? `<select id="topic-filter" class="filter-select" aria-label="Filter by topic"><option value="">All topics (${sortedTopics.length})</option>${sortedTopics
          .map((t) => {
            const cnt = topicMsgCounts.get(t.id) ?? 0
            return `<option value="${t.id}">${escapeHtml(t.title)} (${cnt.toLocaleString('en-US')})</option>`
          })
          .join('')}</select>`
      : showSourceFilter
        ? `<select id="source-filter" class="filter-select" aria-label="Filter by source chat"><option value="">All sources (${sortedSavedSources.length})</option>${sortedSavedSources
            .map(
              (src) =>
                `<option value="${src.id}">${escapeHtml(src.name)} (${src.count.toLocaleString('en-US')})</option>`,
            )
            .join('')}</select>`
        : ''

  const topicPillsHtml =
    sortedTopics.length > 0
      ? `<div id="topic-pills" class="topic-pills" role="tablist" aria-label="Forum topics"><button type="button" class="topic-pill active" data-topic="">All topics</button>${sortedTopics
          .map((t) => {
            const cnt = topicMsgCounts.get(t.id) ?? 0
            const lock = t.isClosed ? '🔒 ' : t.isPinned ? '📌 ' : ''
            return `<button type="button" class="topic-pill" data-topic="${t.id}">${lock}${escapeHtml(t.title)} (${cnt.toLocaleString('en-US')})</button>`
          })
          .join('')}</div>`
      : ''

  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
  const tmpPath = `${filePath}.tmp.${suffix}`
  const stream = fsSync.createWriteStream(tmpPath, { encoding: 'utf8' })
  let streamError: Error | null = null
  stream.on('error', (err) => {
    streamError = err
  })

  try {
    const headAndHeader = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(displayTitle)} — Telegram Export</title>
<style>
${buildStylesheet()}
</style>
</head>
<body>
<div class="app-shell">
  <header class="chat-header">
    <div class="header-top">
      ${groupAvatarHtml}
      <div class="header-main">
        <div class="header-title-row">
          <h1 class="chat-title">${escapeHtml(displayTitle)}</h1>
          <span class="kind-badge kind-${escapeHtml(chat.kind)}">${escapeHtml(formatChatKind(chat.kind))}</span>
          ${extraBadges.join(' ')}
        </div>
        <div class="header-meta">${metaItems.map((m) => `<span>${escapeHtml(m)}</span>`).join('')}</div>
        ${descHtml}
      </div>
      <button type="button" id="theme-toggle" class="theme-btn" aria-label="Toggle color theme">☾ Dark</button>
    </div>
    <div class="stats-bar">${statsItems.join('')}</div>
  </header>

  <section class="toolbar" aria-label="Filters and navigation">
    <div class="toolbar-row">
      <div class="search-box">
        <input id="search-input" class="search-input" type="search" placeholder="Search messages, comments &amp; senders..." autocomplete="off">
        <button type="button" id="search-clear" class="search-clear" aria-label="Clear search">×</button>
      </div>
      <select id="sender-filter" class="filter-select" aria-label="Filter by sender">
        <option value="">All senders (${sortedSenders.length})</option>
        ${senderOptionsHtml}
      </select>
      ${topicOrSourceSelectHtml}
      <button type="button" id="toggle-self" class="tool-chip">My messages only</button>
      <button type="button" id="toggle-media" class="tool-chip">Media only</button>
      <button type="button" id="reset-filters" class="tool-chip" style="display:none">Reset</button>
    </div>
    ${topicPillsHtml}
    <div class="toolbar-status-row">
      <span id="results-status">${messages.length.toLocaleString('en-US')} messages</span>
      <div class="jump-btns">
        <button type="button" id="btn-top" class="tool-chip">↑ Top</button>
        <button type="button" id="btn-bottom" class="tool-chip">↓ Bottom</button>
      </div>
    </div>
  </section>

  <main id="chat-stream" class="chat-stream">
`
    await writeChunk(stream, headAndHeader)

    if (!isDynamicMode) {
      let currentDay: string | null = null
      let chunkBuf: string[] = []
      for (const msg of messages) {
        if (streamError) throw streamError
        const day = getMessageDay(msg)
        if (day !== currentDay) {
          currentDay = day
          chunkBuf.push(
            `<div class="date-divider" data-day="${escapeHtml(day)}">${escapeHtml(formatReadableDay(day))}</div>`,
          )
        }
        chunkBuf.push(
          renderStaticMessageHtml(
            msg,
            chat,
            senders,
            topicMap,
            messageLookup,
            photoIndexMap,
          ),
        )
        if (chunkBuf.length >= 200) {
          await writeChunk(stream, `${chunkBuf.join('\n')}\n`)
          chunkBuf = []
        }
      }
      if (chunkBuf.length > 0) {
        await writeChunk(stream, `${chunkBuf.join('\n')}\n`)
      }
      const emptyDisplay = messages.length === 0 ? '' : ' style="display:none"'
      await writeChunk(
        stream,
        `<div id="empty-state" class="empty-state"${emptyDisplay}>No messages match the current filters.</div>\n`,
      )
    }

    await writeChunk(
      stream,
      `  </main>
</div>

<div id="lightbox" class="lightbox" role="dialog" aria-modal="true" aria-label="Image viewer">
  <button type="button" id="lightbox-close" class="lightbox-close" aria-label="Close">×</button>
  <button type="button" id="lightbox-prev" class="lightbox-nav lightbox-prev" aria-label="Previous photo">‹</button>
  <img id="lightbox-img" class="lightbox-img" src="" alt="Photo preview">
  <button type="button" id="lightbox-next" class="lightbox-nav lightbox-next" aria-label="Next photo">›</button>
  <div id="lightbox-meta" class="lightbox-meta"></div>
</div>
`,
    )

    if (!isDynamicMode) {
      await writeChunk(
        stream,
        `<script id="lightbox-data" type="application/json">${safeJsonForScript(lightboxPhotos)}</script>\n`,
      )
    } else {
      // Stream large dataset safely to avoid huge single-string memory allocations
      const metaPrefix = `{"chatId":${safeJsonForScript(chat.id)},"chatKind":${safeJsonForScript(chat.kind)},"chatAvatarPath":${safeJsonForScript(chat.avatarPath)},"topics":${safeJsonForScript(topics)},"senders":${safeJsonForScript(senders)},"messages":[`
      await writeChunk(
        stream,
        `<script id="export-data" type="application/json">${metaPrefix}`,
      )
      let jsonBatch: string[] = []
      for (let i = 0; i < messages.length; i += 1) {
        if (streamError) throw streamError
        const msg = messages[i]
        if (!msg) continue
        const prefix = i > 0 ? ',' : ''
        jsonBatch.push(`${prefix}${safeJsonForScript(msg)}`)
        if (jsonBatch.length >= 250) {
          await writeChunk(stream, jsonBatch.join(''))
          jsonBatch = []
        }
      }
      if (jsonBatch.length > 0) {
        await writeChunk(stream, jsonBatch.join(''))
      }
      await writeChunk(stream, ']}</script>\n')
    }

    await writeChunk(
      stream,
      `<script>\n${buildClientScript(isDynamicMode)}\n</script>\n</body>\n</html>\n`,
    )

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
