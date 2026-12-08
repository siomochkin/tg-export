import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  EXPORT_SCHEMA_VERSION,
  type ChatKind,
  type ExportState,
  type FailedMediaRecord,
} from './schema.js'

const STATE_FILE_NAME = 'state.json'
const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * Sanitizes an arbitrary string into a safe cross-platform directory or file name segment.
 */
export function sanitizePathSegment(input: string, maxLength = 64): string {
  const limit = Math.max(1, Math.floor(maxLength))

  let cleaned = input
    // Strip non-whitespace ASCII control characters (preserve \t, \n, \r for whitespace collapsing)
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g, '')
    // Strip path separators and Windows-reserved characters: < > : " / \ | ? *
    .replace(/[<>:"/\\|?*]/g, '')
    // Trim leading/trailing whitespace and dots
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .trim()
    // Collapse internal whitespace runs to underscores
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    // Ensure no leading/trailing dots remain after trimming/collapsing
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')

  if (cleaned.length > limit) {
    cleaned = cleaned.slice(0, limit)
    // Avoid splitting a UTF-16 surrogate pair
    if (cleaned.length > 0) {
      const lastCode = cleaned.charCodeAt(cleaned.length - 1)
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        cleaned = cleaned.slice(0, -1)
      }
    }
    cleaned = cleaned.replace(/[. _]+$/, '').replace(/^\.+/, '')
  }

  if (!cleaned) {
    return 'unnamed'
  }

  // Guard against Windows reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9)
  const baseBeforeDot = cleaned.split('.')[0] ?? cleaned
  if (WINDOWS_RESERVED_NAMES.test(baseBeforeDot)) {
    const prefixed = `_${cleaned}`
    cleaned = prefixed.length > limit ? prefixed.slice(0, limit) : prefixed
  }

  return cleaned || 'unnamed'
}

export const CHAT_TYPE_SUBDIRS: Record<ChatKind, string> = {
  private: 'private',
  saved: 'saved',
  bot: 'bots',
  channel: 'channels',
  group: 'groups',
  supergroup: 'groups',
  forum: 'groups',
  gigagroup: 'groups',
  monoforum: 'monoforums',
}

/**
 * Returns the output subfolder name for a given Telegram chat kind.
 */
export function getChatTypeSubdir(kind: ChatKind): string {
  return CHAT_TYPE_SUBDIRS[kind]
}

/**
 * Returns the deterministic output directory path for a Telegram chat export.
 *
 * When `group.kind` is provided and `opts?.organizeByType !== false`, the chat folder
 * is placed under its chat-type subfolder (e.g. `groups/`, `channels/`, `private/`).
 * Omitting `group.kind` or setting `opts.organizeByType = false` uses a flat layout
 * directly under `outRoot`.
 */
export function getGroupOutputDir(
  outRoot: string,
  group: { id: number; title: string; kind?: ChatKind },
  opts?: { organizeByType?: boolean },
): string {
  const resolvedRoot = path.resolve(outRoot)
  const leaf = `${sanitizePathSegment(group.title, 48)}_${group.id}`
  if (group.kind !== undefined && opts?.organizeByType !== false) {
    return path.join(resolvedRoot, getChatTypeSubdir(group.kind), leaf)
  }
  return path.join(resolvedRoot, leaf)
}

export const getChatOutputDir = getGroupOutputDir

/**
 * Creates a fresh checkpoint state object for a group export.
 */
export function createInitialState(
  chatId: number,
  migratedGroupId: number | null = null,
): ExportState {
  return {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    chatId,
    oldestExportedMsgId: null,
    newestExportedMsgId: null,
    completedFullBackfill: false,
    migratedGroupId: migratedGroupId ?? null,
    migratedGroupCompleted: false,
    oldestMigratedMsgId: null,
    fileIndex: {},
    avatarIndex: {},
    failedMedia: [],
    lastUpdatedAt: new Date().toISOString(),
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeStringRecord(value: unknown): Record<string, string> {
  if (!isPlainRecord(value)) return {}
  const result: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') {
      result[k] = v
    }
  }
  return result
}

function sanitizeFailedMedia(value: unknown): FailedMediaRecord[] {
  if (!Array.isArray(value)) return []
  const result: FailedMediaRecord[] = []
  for (const item of value) {
    if (!isPlainRecord(item)) continue
    if (
      typeof item.chatId !== 'number' ||
      !Number.isFinite(item.chatId) ||
      typeof item.sourceChatId !== 'number' ||
      !Number.isFinite(item.sourceChatId) ||
      typeof item.messageId !== 'number' ||
      !Number.isFinite(item.messageId)
    ) {
      continue
    }
    result.push({
      chatId: item.chatId,
      sourceChatId: item.sourceChatId,
      messageId: item.messageId,
      mediaType: typeof item.mediaType === 'string' ? item.mediaType : 'document',
      fileUniqueId: typeof item.fileUniqueId === 'string' ? item.fileUniqueId : null,
      targetPath: typeof item.targetPath === 'string' ? item.targetPath : null,
      reason: typeof item.reason === 'string' ? item.reason : 'Unknown error',
      attempts:
        typeof item.attempts === 'number' && Number.isFinite(item.attempts) && item.attempts > 0
          ? Math.floor(item.attempts)
          : 1,
      lastAttemptAt:
        typeof item.lastAttemptAt === 'string'
          ? item.lastAttemptAt
          : new Date().toISOString(),
    })
  }
  return result
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Loads `state.json` from `groupDir` if present and valid for `chatId`;
 * otherwise returns a fresh initial state.
 */
export async function loadExportState(
  groupDir: string,
  chatId: number,
  migratedGroupId: number | null = null,
): Promise<ExportState> {
  const statePath = path.join(groupDir, STATE_FILE_NAME)
  let rawText: string
  try {
    rawText = await fs.readFile(statePath, 'utf8')
  } catch {
    return createInitialState(chatId, migratedGroupId)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return createInitialState(chatId, migratedGroupId)
  }

  if (!isPlainRecord(parsed) || parsed.chatId !== chatId) {
    return createInitialState(chatId, migratedGroupId)
  }

  return {
    schemaVersion:
      typeof parsed.schemaVersion === 'string' && parsed.schemaVersion.length > 0
        ? parsed.schemaVersion
        : EXPORT_SCHEMA_VERSION,
    chatId,
    oldestExportedMsgId: finiteNumberOrNull(parsed.oldestExportedMsgId),
    newestExportedMsgId: finiteNumberOrNull(parsed.newestExportedMsgId),
    completedFullBackfill:
      typeof parsed.completedFullBackfill === 'boolean' ? parsed.completedFullBackfill : false,
    migratedGroupId: finiteNumberOrNull(parsed.migratedGroupId) ?? migratedGroupId ?? null,
    migratedGroupCompleted:
      typeof parsed.migratedGroupCompleted === 'boolean' ? parsed.migratedGroupCompleted : false,
    oldestMigratedMsgId: finiteNumberOrNull(parsed.oldestMigratedMsgId),
    fileIndex: sanitizeStringRecord(parsed.fileIndex),
    avatarIndex: sanitizeStringRecord(parsed.avatarIndex),
    failedMedia: sanitizeFailedMedia(parsed.failedMedia),
    lastUpdatedAt:
      typeof parsed.lastUpdatedAt === 'string' ? parsed.lastUpdatedAt : new Date().toISOString(),
  }
}

/**
 * Atomically writes formatted JSON (with trailing newline) via a temp file in the same directory.
 */
export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })

  const tmpName = `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`
  const tmpPath = path.join(dir, tmpName)
  const content = `${JSON.stringify(data, null, 2)}\n`

  try {
    await fs.writeFile(tmpPath, content, 'utf8')
    await fs.rename(tmpPath, filePath)
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }
}

/**
 * Stamps `lastUpdatedAt` and atomically writes `state.json` in `groupDir`.
 */
export async function saveExportState(groupDir: string, state: ExportState): Promise<void> {
  state.lastUpdatedAt = new Date().toISOString()
  await writeJsonAtomic(path.join(groupDir, STATE_FILE_NAME), state)
}

/**
 * Updates message ID range checkpoints on `state` for primary or migrated group messages.
 */
export function recordExportedMessageId(
  state: ExportState,
  messageId: number,
  isFromMigratedGroup: boolean,
): void {
  if (isFromMigratedGroup) {
    if (state.oldestMigratedMsgId === null || messageId < state.oldestMigratedMsgId) {
      state.oldestMigratedMsgId = messageId
    }
    return
  }

  if (state.oldestExportedMsgId === null || messageId < state.oldestExportedMsgId) {
    state.oldestExportedMsgId = messageId
  }
  if (state.newestExportedMsgId === null || messageId > state.newestExportedMsgId) {
    state.newestExportedMsgId = messageId
  }
}

/**
 * Inserts or updates a failed media entry by `(sourceChatId, messageId)`,
 * incrementing `attempts` when already present.
 */
export function upsertFailedMedia(state: ExportState, record: FailedMediaRecord): void {
  const idx = state.failedMedia.findIndex(
    (item) => item.sourceChatId === record.sourceChatId && item.messageId === record.messageId,
  )

  if (idx >= 0) {
    const existing = state.failedMedia[idx]!
    state.failedMedia[idx] = {
      ...existing,
      ...record,
      fileUniqueId: record.fileUniqueId ?? existing.fileUniqueId,
      targetPath: record.targetPath ?? existing.targetPath,
      attempts: existing.attempts + 1,
    }
    return
  }

  state.failedMedia.push({
    ...record,
    attempts: Math.max(1, record.attempts),
  })
}

/**
 * Removes any failed media record matching `(sourceChatId, messageId)`.
 */
export function removeFailedMedia(
  state: ExportState,
  sourceChatId: number,
  messageId: number,
): void {
  state.failedMedia = state.failedMedia.filter(
    (item) => !(item.sourceChatId === sourceChatId && item.messageId === messageId),
  )
}
