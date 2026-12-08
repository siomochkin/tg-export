import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  FileDownloadLocation,
  FileDownloadParameters,
  Message,
  TelegramClient,
} from '@mtcute/node'
import type {
  ExportState,
  FailedMediaRecord,
  MediaCategory,
  MediaDownloadStatus,
} from '../export/schema.js'
import {
  removeFailedMedia,
  sanitizePathSegment,
  upsertFailedMedia,
} from '../export/state.js'
import { getClientRateLimiter } from './client.js'
import { isFileReferenceExpiredError, withFloodWaitRetry } from './errors.js'
import type { TelegramRateLimiter } from './rate-limit.js'

export const MEDIA_SUBDIRS: Record<MediaCategory, string> = {
  photo: 'media/photos',
  video: 'media/videos',
  voice: 'media/voice',
  video_note: 'media/video_notes',
  audio: 'media/audio',
  animation: 'media/animations',
  sticker: 'media/stickers',
  document: 'media/documents',
}

const MIME_TO_EXTENSION: Record<string, string> = {
  // Images
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/x-icon': 'ico',
  // Video
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
  'video/mpeg': 'mpeg',
  'video/3gpp': '3gp',
  'video/ogg': 'ogv',
  // Audio
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'weba',
  'audio/amr': 'amr',
  'audio/midi': 'mid',
  // Stickers, archives, documents, text
  'application/x-tgsticker': 'tgs',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/gzip': 'gz',
  'application/x-gzip': 'gz',
  'application/x-tar': 'tar',
  'application/x-7z-compressed': '7z',
  'application/vnd.rar': 'rar',
  'application/x-rar-compressed': 'rar',
  'application/json': 'json',
  'application/xml': 'xml',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.android.package-archive': 'apk',
  'application/rtf': 'rtf',
  'application/epub+zip': 'epub',
  'application/javascript': 'js',
  'text/plain': 'txt',
  'text/html': 'html',
  'text/css': 'css',
  'text/csv': 'csv',
  'text/markdown': 'md',
  'text/xml': 'xml',
  'text/javascript': 'js',
}

const CATEGORY_DEFAULT_EXTENSION: Record<MediaCategory, string> = {
  photo: 'jpg',
  video: 'mp4',
  video_note: 'mp4',
  animation: 'mp4',
  voice: 'ogg',
  audio: 'mp3',
  sticker: 'webp',
  document: 'bin',
}

const VALID_EXTENSION_RE = /^[a-z0-9]{1,10}$/
const DOWNLOAD_STALL_TIMEOUT_MS = 60_000

function extractFileBasename(fileName: string): string {
  const parts = fileName.split(/[/\\]/)
  return (parts[parts.length - 1] ?? '').trim()
}

function extractValidExtensionFromFileName(fileName: string): string | null {
  const base = extractFileBasename(fileName)
  const lastDot = base.lastIndexOf('.')
  if (lastDot <= 0 || lastDot === base.length - 1) {
    return null
  }
  const candidate = base.slice(lastDot + 1).trim().toLowerCase()
  return VALID_EXTENSION_RE.test(candidate) ? candidate : null
}

function sanitizeUniqueIdFragment(uniqueId?: string | null): string {
  if (!uniqueId) return ''
  return uniqueId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24)
}

function clampUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return input
  }
  let out = ''
  let bytes = 0
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) {
      break
    }
    out += ch
    bytes += chBytes
  }
  return out
}

/**
 * Infers a safe lowercase file extension from fileName, MIME type, or media category.
 */
export function inferExtension(
  mimeType?: string | null,
  fileName?: string | null,
  category?: MediaCategory,
): string {
  if (fileName) {
    const fromName = extractValidExtensionFromFileName(fileName)
    if (fromName) {
      return fromName
    }
  }

  if (mimeType) {
    const normalizedMime = (mimeType.split(';')[0] ?? '').trim().toLowerCase()
    const fromMime = MIME_TO_EXTENSION[normalizedMime]
    if (fromMime) {
      return fromMime
    }
  }

  if (category) {
    return CATEGORY_DEFAULT_EXTENSION[category]
  }

  return 'bin'
}

/**
 * Builds a POSIX-style relative path under `media/...` for a downloaded message attachment.
 */
export function buildMediaRelativePath(
  category: MediaCategory,
  messageId: number,
  fileUniqueId: string | null,
  fileName: string | null,
  mimeType: string | null,
  isFromMigratedGroup?: boolean,
  isComment?: boolean,
): string {
  const subdir = MEDIA_SUBDIRS[category]
  const ext = inferExtension(mimeType, fileName, category)
  const uidFragment = sanitizeUniqueIdFragment(fileUniqueId)

  let sanitizedBase = ''
  if (fileName) {
    let rawBase = extractFileBasename(fileName)
    const extSuffix = `.${ext}`
    if (rawBase.toLowerCase().endsWith(extSuffix)) {
      rawBase = rawBase.slice(0, -extSuffix.length)
    }
    const trimmedRawBase = rawBase
      .replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g, '')
      .replace(/[<>:"/\\|?*]/g, '')
      .trim()
      .replace(/^\.+/, '')
      .replace(/\.+$/, '')
      .trim()

    if (trimmedRawBase.length > 0) {
      sanitizedBase = sanitizePathSegment(trimmedRawBase, 48)
      sanitizedBase = clampUtf8Bytes(sanitizedBase, 100)
        .replace(/[. _]+$/, '')
        .replace(/^\.+/, '')
    }
  }

  const stemPrefix = isComment
    ? `cmt_msg_${messageId}`
    : isFromMigratedGroup
      ? `mig_msg_${messageId}`
      : `msg_${messageId}`
  const parts = [stemPrefix]
  if (uidFragment) {
    parts.push(uidFragment)
  }
  if (sanitizedBase) {
    parts.push(sanitizedBase)
  }

  return `${subdir}/${parts.join('_')}.${ext}`
}

/**
 * Builds a POSIX-style relative path under `media/avatars/...` for a chat or sender avatar.
 */
export function buildAvatarRelativePath(
  kind: 'chat' | 'sender',
  key: string,
  uniqueId?: string | null,
): string {
  const safeKey = sanitizePathSegment(key.replace(/[:/\\]+/g, '_'), 48)
  const uidFragment = sanitizeUniqueIdFragment(uniqueId)
  const stem = uidFragment ? `${kind}_${safeKey}_${uidFragment}` : `${kind}_${safeKey}`
  return `media/avatars/${stem}.jpg`
}

export interface MediaDownloaderClient {
  downloadToFile(
    filename: string,
    location: FileDownloadLocation,
    params?: FileDownloadParameters,
  ): Promise<void>
  getMessages(chatId: number, messageIds: number[]): Promise<(Message | null)[]>
}

export interface MediaDownloadRequest {
  chatId: number
  sourceChatId: number
  messageId: number
  isFromMigratedGroup?: boolean
  isComment?: boolean
  category: MediaCategory
  location: FileDownloadLocation
  fileUniqueId: string | null
  fileName: string | null
  mimeType: string | null
  fileSize: number | null
}

export interface MediaDownloadResult {
  status: MediaDownloadStatus
  localPath: string | null
  deduplicated: boolean
  bytesDownloaded: number
  error?: string
}

export interface MediaProgressSnapshot {
  downloaded: number
  deduplicated: number
  skipped: number
  failed: number
  totalQueued: number
  bytesDownloaded: number
}

export interface MediaDownloadManagerOptions {
  client: MediaDownloaderClient
  groupDir: string
  state: ExportState
  concurrency: number
  maxMediaSizeBytes: number | null
  allowedCategories: MediaCategory[] | null
  abortSignal?: AbortSignal
  onFloodWait?: (seconds: number, attempt: number, reason: string) => void
  onProgress?: (snapshot: MediaProgressSnapshot) => void
}

export interface AvatarDownloadOptions {
  kind: 'chat' | 'sender'
  key: string
  location: FileDownloadLocation
  uniqueId: string | null
}

export interface AvatarDownloadResult {
  localPath: string | null
  downloaded: boolean
  bytesDownloaded: number
}

export interface RetryFailedMediaResult {
  retried: number
  succeeded: number
  stillFailed: FailedMediaRecord[]
  updatedPaths: Map<string, string>
}

export interface MediaDownloadStats {
  downloaded: number
  deduplicated: number
  skipped: number
  failed: number
  bytesDownloaded: number
  avatarsDownloaded: number
}

/**
 * Extracts a fresh downloadable FileDownloadLocation from a re-fetched Message
 * for FILE_REFERENCE_EXPIRED recovery and failed-media retries.
 */
export function extractFreshDownloadLocation(msg: Message): FileDownloadLocation | null {
  const media = msg.media
  if (media) {
    switch (media.type) {
      case 'photo':
      case 'video':
      case 'voice':
      case 'audio':
      case 'sticker':
      case 'document':
        return media
      case 'webpage':
        return media.preview?.document ?? media.preview?.photo ?? null
      default:
        break
    }
  }

  const action = msg.action
  if (action && action.type === 'photo_changed' && action.photo) {
    return action.photo
  }

  return null
}

function isMediaCategory(value: string): value is MediaCategory {
  return value in MEDIA_SUBDIRS
}

function buildRetryRequestFromMessage(
  msg: Message,
  rec: FailedMediaRecord,
): MediaDownloadRequest | null {
  const location = extractFreshDownloadLocation(msg)
  if (!location) {
    return null
  }

  let category: MediaCategory = isMediaCategory(rec.mediaType) ? rec.mediaType : 'document'
  let fileUniqueId: string | null = rec.fileUniqueId
  let fileName: string | null = null
  let mimeType: string | null = null
  let fileSize: number | null = null

  const media = msg.media
  if (media) {
    switch (media.type) {
      case 'photo':
        category = 'photo'
        fileUniqueId = media.uniqueFileId ?? rec.fileUniqueId
        mimeType = 'image/jpeg'
        fileSize = typeof media.fileSize === 'number' ? media.fileSize : null
        break
      case 'video':
        category = media.isAnimation
          ? 'animation'
          : media.isRound
            ? 'video_note'
            : 'video'
        fileUniqueId = media.uniqueFileId ?? rec.fileUniqueId
        fileName = media.fileName ?? null
        mimeType = media.mimeType || null
        fileSize = typeof media.fileSize === 'number' ? media.fileSize : null
        break
      case 'voice':
        category = 'voice'
        fileUniqueId = media.uniqueFileId ?? rec.fileUniqueId
        fileName = media.fileName ?? null
        mimeType = media.mimeType || null
        fileSize = typeof media.fileSize === 'number' ? media.fileSize : null
        break
      case 'audio':
        category = 'audio'
        fileUniqueId = media.uniqueFileId ?? rec.fileUniqueId
        fileName = media.fileName ?? null
        mimeType = media.mimeType || null
        fileSize = typeof media.fileSize === 'number' ? media.fileSize : null
        break
      case 'sticker':
        category = 'sticker'
        fileUniqueId = media.uniqueFileId ?? rec.fileUniqueId
        fileName = media.fileName ?? null
        mimeType = media.mimeType || null
        fileSize = typeof media.fileSize === 'number' ? media.fileSize : null
        break
      case 'document':
        category = 'document'
        fileUniqueId = media.uniqueFileId ?? rec.fileUniqueId
        fileName = media.fileName ?? null
        mimeType = media.mimeType || null
        fileSize = typeof media.fileSize === 'number' ? media.fileSize : null
        break
      case 'webpage': {
        const doc = media.preview?.document
        const photo = media.preview?.photo
        if (doc) {
          category = 'document'
          fileUniqueId = doc.uniqueFileId ?? rec.fileUniqueId
          fileName = doc.fileName ?? null
          mimeType = doc.mimeType || null
          fileSize = typeof doc.fileSize === 'number' ? doc.fileSize : null
        } else if (photo) {
          category = 'photo'
          fileUniqueId = photo.uniqueFileId ?? rec.fileUniqueId
          mimeType = 'image/jpeg'
          fileSize = typeof photo.fileSize === 'number' ? photo.fileSize : null
        }
        break
      }
      default:
        break
    }
  } else if (msg.action?.type === 'photo_changed' && msg.action.photo) {
    category = 'photo'
    fileUniqueId = msg.action.photo.uniqueFileId ?? rec.fileUniqueId
    mimeType = 'image/jpeg'
    fileSize = typeof msg.action.photo.fileSize === 'number' ? msg.action.photo.fileSize : null
  }

  const isComment = Boolean(rec.targetPath && /(?:^|\/)cmt_msg_/.test(rec.targetPath))
  const isFromMigratedGroup = isComment
    ? false
    : rec.targetPath
      ? /(?:^|\/)mig_msg_/.test(rec.targetPath)
      : rec.sourceChatId !== rec.chatId

  return {
    chatId: rec.chatId,
    sourceChatId: rec.sourceChatId,
    messageId: rec.messageId,
    isFromMigratedGroup,
    isComment,
    category,
    location,
    fileUniqueId,
    fileName,
    mimeType,
    fileSize,
  }
}

function mediaRequestKey(sourceChatId: number, messageId: number): string {
  return `${sourceChatId}:${messageId}`
}

function resolveGroupRelativePath(groupDir: string, relPath: string): string {
  const root = path.resolve(groupDir)
  const resolved = path.resolve(root, ...relPath.split('/'))
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Relative path escapes group output directory: ${relPath}`)
  }
  return resolved
}

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message || err.name
  }
  if (err && typeof err === 'object') {
    const rec = err as { text?: unknown; message?: unknown }
    if (typeof rec.text === 'string' && rec.text.length > 0) return rec.text
    if (typeof rec.message === 'string' && rec.message.length > 0) return rec.message
  }
  return String(err)
}

export class MediaDownloadManager {
  private readonly client: MediaDownloaderClient
  private readonly groupDir: string
  private readonly state: ExportState
  private readonly concurrency: number
  private readonly maxMediaSizeBytes: number | null
  private readonly allowedCategories: MediaCategory[] | null
  private readonly abortSignal?: AbortSignal
  private readonly onFloodWait?: (seconds: number, attempt: number, reason: string) => void
  private readonly onProgress?: (snapshot: MediaProgressSnapshot) => void
  private readonly rateLimiter?: TelegramRateLimiter

  private readonly inFlightMedia = new Map<string, Promise<MediaDownloadResult>>()
  private readonly inFlightAvatars = new Map<string, Promise<AvatarDownloadResult>>()

  private downloaded = 0
  private deduplicated = 0
  private skipped = 0
  private failed = 0
  private totalQueued = 0
  private bytesDownloaded = 0
  private avatarsDownloaded = 0

  constructor(opts: MediaDownloadManagerOptions) {
    this.client = opts.client
    this.groupDir = path.resolve(opts.groupDir)
    this.state = opts.state
    this.concurrency = Math.max(1, Math.floor(opts.concurrency || 1))
    this.maxMediaSizeBytes = opts.maxMediaSizeBytes
    this.allowedCategories = opts.allowedCategories
    this.abortSignal = opts.abortSignal
    this.onFloodWait = opts.onFloodWait
    this.onProgress = opts.onProgress
    this.rateLimiter = getClientRateLimiter(opts.client as unknown as TelegramClient)
  }

  private emitProgress(): void {
    this.onProgress?.({
      downloaded: this.downloaded,
      deduplicated: this.deduplicated,
      skipped: this.skipped,
      failed: this.failed,
      totalQueued: this.totalQueued,
      bytesDownloaded: this.bytesDownloaded,
    })
  }

  private async refetchFreshLocation(
    sourceChatId: number,
    messageId: number,
  ): Promise<FileDownloadLocation | null> {
    const messages = await withFloodWaitRetry(
      () => this.client.getMessages(sourceChatId, [messageId]),
      {
        abortSignal: this.abortSignal,
        onFloodWait: this.onFloodWait,
        rateLimiter: this.rateLimiter,
        middlewareHandledFloodWait: Boolean(this.rateLimiter),
        bucket: 'metadata',
      },
    )
    const freshMsg = messages[0] ?? null
    if (!freshMsg) {
      return null
    }
    return extractFreshDownloadLocation(freshMsg)
  }

  private async executeMediaDownload(
    req: MediaDownloadRequest,
    relPath: string,
  ): Promise<MediaDownloadResult> {
    // 1. Check state.fileIndex deduplication (verifying file actually exists on disk)
    if (req.fileUniqueId) {
      const indexedRelPath = this.state.fileIndex[req.fileUniqueId]
      if (indexedRelPath) {
        let indexedExists = false
        try {
          const indexedAbsPath = resolveGroupRelativePath(this.groupDir, indexedRelPath)
          indexedExists = await fileExistsNonEmpty(indexedAbsPath)
        } catch {
          indexedExists = false
        }

        if (indexedExists) {
          removeFailedMedia(this.state, req.sourceChatId, req.messageId)
          this.deduplicated++
          return {
            status: 'downloaded',
            localPath: indexedRelPath,
            deduplicated: true,
            bytesDownloaded: 0,
          }
        }

        // File missing/empty on disk: purge stale index entry and re-download
        delete this.state.fileIndex[req.fileUniqueId]
      }
    }

    // 2. Check if target path already exists on disk (e.g. resumed run without fileUniqueId)
    const absPath = resolveGroupRelativePath(this.groupDir, relPath)
    if (await fileExistsNonEmpty(absPath)) {
      if (req.fileUniqueId) {
        this.state.fileIndex[req.fileUniqueId] = relPath
      }
      removeFailedMedia(this.state, req.sourceChatId, req.messageId)
      this.deduplicated++
      return {
        status: 'downloaded',
        localPath: relPath,
        deduplicated: true,
        bytesDownloaded: 0,
      }
    }

    // 3. Atomic download to <absPath>.part + rename with flood-wait and FILE_REFERENCE_EXPIRED recovery
    const partPath = `${absPath}.part`

    try {
      await fs.mkdir(path.dirname(absPath), { recursive: true })

      let currentLocation: FileDownloadLocation = req.location
      let refreshedReference = false

      while (true) {
        try {
          await withFloodWaitRetry(
            async () => {
              await fs.rm(partPath, { force: true }).catch(() => {})
              await this.client.downloadToFile(partPath, currentLocation, {
                abortSignal: this.abortSignal,
                stallTimeout: DOWNLOAD_STALL_TIMEOUT_MS,
              })
            },
            {
              abortSignal: this.abortSignal,
              onFloodWait: this.onFloodWait,
              rateLimiter: this.rateLimiter,
              middlewareHandledFloodWait: Boolean(this.rateLimiter),
              bucket: 'media',
            },
          )
          break
        } catch (err) {
          await fs.rm(partPath, { force: true }).catch(() => {})

          if (this.abortSignal?.aborted) {
            throw err
          }

          if (!refreshedReference && isFileReferenceExpiredError(err)) {
            refreshedReference = true
            const freshLocation = await this.refetchFreshLocation(req.sourceChatId, req.messageId)
            if (freshLocation) {
              currentLocation = freshLocation
              continue
            }
          }

          throw err
        }
      }

      await fs.rename(partPath, absPath)
      const stat = await fs.stat(absPath)
      const bytes = stat.size

      if (req.fileUniqueId) {
        this.state.fileIndex[req.fileUniqueId] = relPath
      }
      removeFailedMedia(this.state, req.sourceChatId, req.messageId)

      this.downloaded++
      this.bytesDownloaded += bytes

      return {
        status: 'downloaded',
        localPath: relPath,
        deduplicated: false,
        bytesDownloaded: bytes,
      }
    } catch (err) {
      await fs.rm(partPath, { force: true }).catch(() => {})

      if (this.abortSignal?.aborted) {
        this.skipped++
        return {
          status: 'skipped',
          localPath: null,
          deduplicated: false,
          bytesDownloaded: 0,
          error: 'Aborted',
        }
      }

      const errorMessage = formatErrorMessage(err)
      upsertFailedMedia(this.state, {
        chatId: req.chatId,
        sourceChatId: req.sourceChatId,
        messageId: req.messageId,
        mediaType: req.category,
        fileUniqueId: req.fileUniqueId,
        targetPath: relPath,
        reason: errorMessage,
        attempts: 1,
        lastAttemptAt: new Date().toISOString(),
      })
      this.failed++

      return {
        status: 'failed',
        localPath: null,
        deduplicated: false,
        bytesDownloaded: 0,
        error: errorMessage,
      }
    }
  }

  /**
   * Downloads a single media attachment with filtering, deduplication, atomic writes,
   * flood-wait retries, and FILE_REFERENCE_EXPIRED recovery.
   */
  async downloadMedia(req: MediaDownloadRequest): Promise<MediaDownloadResult> {
    if (this.abortSignal?.aborted) {
      this.skipped++
      return {
        status: 'skipped',
        localPath: null,
        deduplicated: false,
        bytesDownloaded: 0,
        error: 'Aborted',
      }
    }

    if (this.allowedCategories !== null && !this.allowedCategories.includes(req.category)) {
      this.skipped++
      return {
        status: 'skipped',
        localPath: null,
        deduplicated: false,
        bytesDownloaded: 0,
      }
    }

    if (
      this.maxMediaSizeBytes !== null &&
      req.fileSize !== null &&
      req.fileSize > this.maxMediaSizeBytes
    ) {
      this.skipped++
      return {
        status: 'skipped',
        localPath: null,
        deduplicated: false,
        bytesDownloaded: 0,
      }
    }

    const isComment = Boolean(req.isComment)
    const isFromMigratedGroup = isComment
      ? false
      : (req.isFromMigratedGroup ?? req.sourceChatId !== req.chatId)
    const relPath = buildMediaRelativePath(
      req.category,
      req.messageId,
      req.fileUniqueId,
      req.fileName,
      req.mimeType,
      isFromMigratedGroup,
      isComment,
    )
    const dedupKey = req.fileUniqueId ? `uid:${req.fileUniqueId}` : `path:${relPath}`

    // Prevent concurrent duplicate downloads of the same fileUniqueId / target path
    while (true) {
      const existing = this.inFlightMedia.get(dedupKey)
      if (!existing) {
        break
      }

      const existingResult = await existing
      if (existingResult.status === 'downloaded' && existingResult.localPath) {
        removeFailedMedia(this.state, req.sourceChatId, req.messageId)
        this.deduplicated++
        return {
          status: 'downloaded',
          localPath: existingResult.localPath,
          deduplicated: true,
          bytesDownloaded: 0,
        }
      }

      if (this.abortSignal?.aborted) {
        this.skipped++
        return {
          status: 'skipped',
          localPath: null,
          deduplicated: false,
          bytesDownloaded: 0,
          error: 'Aborted',
        }
      }
    }

    const task: Promise<MediaDownloadResult> = this.executeMediaDownload(req, relPath).finally(
      () => {
        if (this.inFlightMedia.get(dedupKey) === task) {
          this.inFlightMedia.delete(dedupKey)
        }
      },
    )

    this.inFlightMedia.set(dedupKey, task)
    return task
  }

  /**
   * Downloads a batch of media requests using a bounded concurrency worker pool.
   */
  async downloadMediaBatch(
    requests: MediaDownloadRequest[],
  ): Promise<Map<string, MediaDownloadResult>> {
    const results = new Map<string, MediaDownloadResult>()
    if (requests.length === 0) {
      return results
    }

    this.totalQueued += requests.length
    this.emitProgress()

    const workerCount = Math.min(Math.max(1, this.concurrency), requests.length)
    let nextIndex = 0

    const runWorker = async (): Promise<void> => {
      while (nextIndex < requests.length) {
        if (this.abortSignal?.aborted) {
          break
        }
        const req = requests[nextIndex++]
        if (!req) {
          break
        }

        const result = await this.downloadMedia(req)
        results.set(mediaRequestKey(req.sourceChatId, req.messageId), result)
        this.emitProgress()
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
    return results
  }

  private async executeAvatarDownload(
    avatarKey: string,
    relPath: string,
    location: FileDownloadLocation,
  ): Promise<AvatarDownloadResult> {
    const indexedRelPath = this.state.avatarIndex[avatarKey]
    if (indexedRelPath) {
      let exists = false
      try {
        const indexedAbsPath = resolveGroupRelativePath(this.groupDir, indexedRelPath)
        exists = await fileExistsNonEmpty(indexedAbsPath)
      } catch {
        exists = false
      }

      if (exists) {
        return {
          localPath: indexedRelPath,
          downloaded: false,
          bytesDownloaded: 0,
        }
      }

      delete this.state.avatarIndex[avatarKey]
    }

    const absPath = resolveGroupRelativePath(this.groupDir, relPath)
    if (await fileExistsNonEmpty(absPath)) {
      this.state.avatarIndex[avatarKey] = relPath
      return {
        localPath: relPath,
        downloaded: false,
        bytesDownloaded: 0,
      }
    }

    const partPath = `${absPath}.part`

    try {
      await fs.mkdir(path.dirname(absPath), { recursive: true })
      await withFloodWaitRetry(
        async () => {
          await fs.rm(partPath, { force: true }).catch(() => {})
          await this.client.downloadToFile(partPath, location, {
            abortSignal: this.abortSignal,
            stallTimeout: DOWNLOAD_STALL_TIMEOUT_MS,
          })
        },
        {
          abortSignal: this.abortSignal,
          onFloodWait: this.onFloodWait,
          rateLimiter: this.rateLimiter,
          middlewareHandledFloodWait: Boolean(this.rateLimiter),
          bucket: 'media',
        },
      )

      await fs.rename(partPath, absPath)
      const stat = await fs.stat(absPath)

      this.state.avatarIndex[avatarKey] = relPath
      this.avatarsDownloaded++
      this.bytesDownloaded += stat.size

      return {
        localPath: relPath,
        downloaded: true,
        bytesDownloaded: stat.size,
      }
    } catch {
      await fs.rm(partPath, { force: true }).catch(() => {})
      return {
        localPath: null,
        downloaded: false,
        bytesDownloaded: 0,
      }
    }
  }

  /**
   * Downloads a chat or sender avatar atomically, deduplicating against `state.avatarIndex`
   * and in-flight requests. Non-fatal errors return `{ localPath: null, ... }`.
   */
  async downloadAvatar(opts: AvatarDownloadOptions): Promise<AvatarDownloadResult> {
    if (this.abortSignal?.aborted) {
      return {
        localPath: null,
        downloaded: false,
        bytesDownloaded: 0,
      }
    }

    const relPath = buildAvatarRelativePath(opts.kind, opts.key, opts.uniqueId)
    const avatarKey = opts.uniqueId
      ? `${opts.kind}:${opts.key}:${opts.uniqueId}`
      : `${opts.kind}:${opts.key}`

    const existing = this.inFlightAvatars.get(avatarKey)
    if (existing) {
      const result = await existing
      return {
        localPath: result.localPath,
        downloaded: false,
        bytesDownloaded: 0,
      }
    }

    const task: Promise<AvatarDownloadResult> = this.executeAvatarDownload(
      avatarKey,
      relPath,
      opts.location,
    ).finally(() => {
      if (this.inFlightAvatars.get(avatarKey) === task) {
        this.inFlightAvatars.delete(avatarKey)
      }
    })

    this.inFlightAvatars.set(avatarKey, task)
    return task
  }

  /**
   * Re-fetches previously failed media messages to obtain fresh file references and
   * retries downloading them.
   */
  async retryFailedMedia(records: FailedMediaRecord[]): Promise<RetryFailedMediaResult> {
    const toRetry = [...records]
    let retried = 0
    let succeeded = 0
    const stillFailed: FailedMediaRecord[] = []
    const updatedPaths = new Map<string, string>()

    for (let i = 0; i < toRetry.length; i++) {
      const rec = toRetry[i]!
      if (this.abortSignal?.aborted) {
        stillFailed.push(...toRetry.slice(i))
        break
      }

      retried++

      let freshMsg: Message | null = null
      try {
        const fetched = await withFloodWaitRetry(
          () => this.client.getMessages(rec.sourceChatId, [rec.messageId]),
          {
            abortSignal: this.abortSignal,
            onFloodWait: this.onFloodWait,
            rateLimiter: this.rateLimiter,
            middlewareHandledFloodWait: Boolean(this.rateLimiter),
            bucket: 'metadata',
          },
        )
        freshMsg = fetched[0] ?? null
      } catch (err) {
        if (this.abortSignal?.aborted) {
          stillFailed.push(...toRetry.slice(i))
          break
        }
        const reason = formatErrorMessage(err)
        upsertFailedMedia(this.state, {
          ...rec,
          reason,
          lastAttemptAt: new Date().toISOString(),
        })
        const updated = this.state.failedMedia.find(
          (item) => item.sourceChatId === rec.sourceChatId && item.messageId === rec.messageId,
        )
        stillFailed.push(updated ?? rec)
        continue
      }

      if (!freshMsg) {
        upsertFailedMedia(this.state, {
          ...rec,
          reason: 'Message not found when re-fetching for media retry',
          lastAttemptAt: new Date().toISOString(),
        })
        const updated = this.state.failedMedia.find(
          (item) => item.sourceChatId === rec.sourceChatId && item.messageId === rec.messageId,
        )
        stillFailed.push(updated ?? rec)
        continue
      }

      const retryReq = buildRetryRequestFromMessage(freshMsg, rec)
      if (!retryReq) {
        upsertFailedMedia(this.state, {
          ...rec,
          reason: 'Message no longer contains downloadable media',
          lastAttemptAt: new Date().toISOString(),
        })
        const updated = this.state.failedMedia.find(
          (item) => item.sourceChatId === rec.sourceChatId && item.messageId === rec.messageId,
        )
        stillFailed.push(updated ?? rec)
        continue
      }

      const result = await this.downloadMedia(retryReq)
      if (result.status === 'downloaded' && result.localPath) {
        succeeded++
        updatedPaths.set(mediaRequestKey(rec.sourceChatId, rec.messageId), result.localPath)
      } else {
        const updated = this.state.failedMedia.find(
          (item) => item.sourceChatId === rec.sourceChatId && item.messageId === rec.messageId,
        )
        stillFailed.push(updated ?? rec)
      }
    }

    return {
      retried,
      succeeded,
      stillFailed,
      updatedPaths,
    }
  }

  /**
   * Returns aggregate download counters for this group export session.
   */
  getStats(): MediaDownloadStats {
    return {
      downloaded: this.downloaded,
      deduplicated: this.deduplicated,
      skipped: this.skipped,
      failed: this.failed,
      bytesDownloaded: this.bytesDownloaded,
      avatarsDownloaded: this.avatarsDownloaded,
    }
  }
}
