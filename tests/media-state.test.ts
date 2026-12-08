import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  tl,
  type FileDownloadLocation,
  type Message,
} from '@mtcute/node'
import {
  ALL_CHAT_KINDS,
  EXPORT_SCHEMA_VERSION,
  type ChatKind,
} from '../src/export/schema.js'
import {
  CHAT_TYPE_SUBDIRS,
  createInitialState,
  getChatOutputDir,
  getChatTypeSubdir,
  getGroupOutputDir,
  loadExportState,
  recordExportedMessageId,
  removeFailedMedia,
  sanitizePathSegment,
  saveExportState,
  upsertFailedMedia,
  writeJsonAtomic,
} from '../src/export/state.js'
import { isFileReferenceExpiredError } from '../src/telegram/errors.js'
import {
  MEDIA_SUBDIRS,
  MediaDownloadManager,
  buildAvatarRelativePath,
  buildMediaRelativePath,
  extractFreshDownloadLocation,
  inferExtension,
  type MediaDownloadRequest,
  type MediaDownloaderClient,
} from '../src/telegram/media.js'

let tempDir: string

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-exp-media-state-'))
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await fs.rm(tempDir, { recursive: true, force: true })
})

function makeMediaRequest(
  overrides: Partial<MediaDownloadRequest> = {},
): MediaDownloadRequest {
  return {
    chatId: -1001234,
    sourceChatId: -1001234,
    messageId: 10,
    category: 'photo',
    location: { id: 'loc-10' } as unknown as FileDownloadLocation,
    fileUniqueId: 'uid_10',
    fileName: null,
    mimeType: 'image/jpeg',
    fileSize: 1024,
    ...overrides,
  }
}

describe('state helpers & path sanitization', () => {
  it('sanitizes path traversal, reserved characters, control chars, leading dots, and length limits', () => {
    expect(sanitizePathSegment('../../etc/passwd')).toBe('etcpasswd')
    expect(sanitizePathSegment('foo<>:"/\\|?*bar')).toBe('foobar')
    expect(sanitizePathSegment('...hidden.file...')).toBe('hidden.file')
    expect(sanitizePathSegment('   hello   world\t\n  ')).toBe('hello_world')
    expect(sanitizePathSegment('a\u0000b\u001fc')).toBe('abc')
    expect(sanitizePathSegment('...///...')).toBe('unnamed')
    expect(sanitizePathSegment('CON')).toBe('_CON')
    expect(sanitizePathSegment('nul.txt')).toBe('_nul.txt')

    // Length clamping and surrogate pair safety
    const longText = 'a'.repeat(80)
    expect(sanitizePathSegment(longText, 32)).toHaveLength(32)
    const withEmoji = 'abc🚀def'
    // 'abc' = 3 chars, '🚀' = 2 UTF-16 code units -> maxLength 4 must not leave orphan high surrogate
    const clamped = sanitizePathSegment(withEmoji, 4)
    expect(clamped).toBe('abc')
  })

  it('maps all 9 ChatKinds to deterministic CHAT_TYPE_SUBDIRS via getChatTypeSubdir', () => {
    const expected: Record<ChatKind, string> = {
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

    expect(Object.keys(CHAT_TYPE_SUBDIRS).sort()).toEqual([...ALL_CHAT_KINDS].sort())
    for (const kind of ALL_CHAT_KINDS) {
      expect(CHAT_TYPE_SUBDIRS[kind]).toBe(expected[kind])
      expect(getChatTypeSubdir(kind)).toBe(expected[kind])
    }
  })

  it('computes deterministic chat output directory (organized by type by default, --flat, and legacy flat when kind omitted)', () => {
    const root = path.resolve(tempDir)
    expect(getChatOutputDir).toBe(getGroupOutputDir)

    // Legacy flat layout when kind is omitted (even if organizeByType is true or omitted)
    const legacyFlat = getGroupOutputDir(tempDir, {
      id: -100998877,
      title: 'Team / Dev: Core*Chat',
    })
    expect(legacyFlat).toBe(path.join(root, 'Team_Dev_CoreChat_-100998877'))
    expect(
      getChatOutputDir(
        tempDir,
        { id: -100998877, title: 'Team / Dev: Core*Chat' },
        { organizeByType: true },
      ),
    ).toBe(path.join(root, 'Team_Dev_CoreChat_-100998877'))

    // Default organized-by-type when kind is provided across all 9 kinds
    const kindCases: Array<{ kind: ChatKind; subdir: string; id: number; title: string }> = [
      { kind: 'private', subdir: 'private', id: 1001, title: 'Alice' },
      { kind: 'saved', subdir: 'saved', id: 1000, title: 'Saved Messages' },
      { kind: 'bot', subdir: 'bots', id: 2001, title: 'Helper Bot' },
      { kind: 'channel', subdir: 'channels', id: -10011, title: 'News' },
      { kind: 'group', subdir: 'groups', id: -501, title: 'Basic Group' },
      { kind: 'supergroup', subdir: 'groups', id: -10012, title: 'Super Group' },
      { kind: 'forum', subdir: 'groups', id: -10013, title: 'Forum Chat' },
      { kind: 'gigagroup', subdir: 'groups', id: -10014, title: 'Giga Chat' },
      { kind: 'monoforum', subdir: 'monoforums', id: -10015, title: 'Channel DMs' },
    ]
    for (const tc of kindCases) {
      const organized = getChatOutputDir(tempDir, {
        id: tc.id,
        title: tc.title,
        kind: tc.kind,
      })
      expect(organized).toBe(
        path.join(root, tc.subdir, `${sanitizePathSegment(tc.title, 48)}_${tc.id}`),
      )

      // --flat (organizeByType: false) places directly under outRoot
      const flat = getGroupOutputDir(
        tempDir,
        { id: tc.id, title: tc.title, kind: tc.kind },
        { organizeByType: false },
      )
      expect(flat).toBe(
        path.join(root, `${sanitizePathSegment(tc.title, 48)}_${tc.id}`),
      )
    }

    // createInitialState uses current EXPORT_SCHEMA_VERSION
    expect(createInitialState(-1001).schemaVersion).toBe(EXPORT_SCHEMA_VERSION)
  })

  it('loads, saves atomically, and validates checkpoint state', async () => {
    const groupDir = path.join(tempDir, 'group1')

    // Missing state returns fresh state
    const initial = await loadExportState(groupDir, -1001, -555)
    expect(initial.chatId).toBe(-1001)
    expect(initial.migratedGroupId).toBe(-555)
    expect(initial.oldestExportedMsgId).toBeNull()
    expect(initial.completedFullBackfill).toBe(false)

    // Record primary & migrated message IDs
    recordExportedMessageId(initial, 50, false)
    recordExportedMessageId(initial, 120, false)
    recordExportedMessageId(initial, 15, false)
    recordExportedMessageId(initial, 40, true)
    recordExportedMessageId(initial, 12, true)
    recordExportedMessageId(initial, 30, true)

    expect(initial.oldestExportedMsgId).toBe(15)
    expect(initial.newestExportedMsgId).toBe(120)
    expect(initial.oldestMigratedMsgId).toBe(12)

    // Upsert and remove failed media
    upsertFailedMedia(initial, {
      chatId: -1001,
      sourceChatId: -1001,
      messageId: 77,
      mediaType: 'document',
      fileUniqueId: 'u77',
      targetPath: 'media/documents/msg_77.pdf',
      reason: 'Timeout',
      attempts: 1,
      lastAttemptAt: '2025-05-01T00:00:00.000Z',
    })
    upsertFailedMedia(initial, {
      chatId: -1001,
      sourceChatId: -1001,
      messageId: 77,
      mediaType: 'document',
      fileUniqueId: null,
      targetPath: null,
      reason: 'Still failing',
      attempts: 1,
      lastAttemptAt: '2025-05-02T00:00:00.000Z',
    })
    expect(initial.failedMedia).toHaveLength(1)
    expect(initial.failedMedia[0]?.attempts).toBe(2)
    expect(initial.failedMedia[0]?.fileUniqueId).toBe('u77')
    expect(initial.failedMedia[0]?.targetPath).toBe('media/documents/msg_77.pdf')
    expect(initial.failedMedia[0]?.reason).toBe('Still failing')

    await saveExportState(groupDir, initial)
    const files = await fs.readdir(groupDir)
    expect(files).toEqual(['state.json'])

    const reloaded = await loadExportState(groupDir, -1001)
    expect(reloaded.oldestExportedMsgId).toBe(15)
    expect(reloaded.newestExportedMsgId).toBe(120)
    expect(reloaded.oldestMigratedMsgId).toBe(12)
    expect(reloaded.failedMedia).toHaveLength(1)

    removeFailedMedia(reloaded, -1001, 77)
    expect(reloaded.failedMedia).toEqual([])

    // Mismatched chatId resets cleanly
    const wrongChat = await loadExportState(groupDir, -100999)
    expect(wrongChat.chatId).toBe(-100999)
    expect(wrongChat.oldestExportedMsgId).toBeNull()

    // Corrupt JSON resets cleanly
    await fs.writeFile(path.join(groupDir, 'state.json'), '{not-valid-json', 'utf8')
    const afterCorrupt = await loadExportState(groupDir, -1001)
    expect(afterCorrupt.oldestExportedMsgId).toBeNull()

    // writeJsonAtomic creates nested parent directories and writes trailing newline
    const nested = path.join(tempDir, 'nested', 'deep', 'file.json')
    await writeJsonAtomic(nested, { ok: true })
    const raw = await fs.readFile(nested, 'utf8')
    expect(raw.endsWith('\n')).toBe(true)
    expect(JSON.parse(raw)).toEqual({ ok: true })
  })
})

describe('media path & extension helpers', () => {
  it('infers extensions from filename, MIME type (with params), and category defaults', () => {
    expect(inferExtension('application/octet-stream', 'report.PDF', 'document')).toBe('pdf')
    expect(inferExtension('text/plain; charset=utf-8', null, 'document')).toBe('txt')
    expect(inferExtension('application/x-tgsticker', null, 'sticker')).toBe('tgs')
    expect(inferExtension('audio/ogg', 'noext', 'voice')).toBe('ogg')
    expect(inferExtension(null, 'bad.extensiontoolong', 'photo')).toBe('jpg')
    expect(inferExtension(null, null, 'video_note')).toBe('mp4')
    expect(inferExtension(null, null, 'audio')).toBe('mp3')
    expect(inferExtension(null, null, 'sticker')).toBe('webp')
    expect(inferExtension(null, null, 'document')).toBe('bin')
    expect(inferExtension(null, null)).toBe('bin')
  })

  it('builds safe POSIX relative media and avatar paths without duplicate extensions', () => {
    expect(MEDIA_SUBDIRS.video_note).toBe('media/video_notes')

    expect(
      buildMediaRelativePath('photo', 1234, 'ab12cd34', null, 'image/jpeg'),
    ).toBe('media/photos/msg_1234_ab12cd34.jpg')

    expect(
      buildMediaRelativePath('photo', 1234, 'ab12cd34', null, 'image/jpeg', true),
    ).toBe('media/photos/mig_msg_1234_ab12cd34.jpg')

    expect(
      buildMediaRelativePath('photo', 1234, 'ab12cd34', null, 'image/jpeg', false, true),
    ).toBe('media/photos/cmt_msg_1234_ab12cd34.jpg')

    expect(
      buildMediaRelativePath('document', 42, null, 'notes.txt', 'text/plain', true),
    ).toBe('media/documents/mig_msg_42_notes.txt')

    expect(
      buildMediaRelativePath(
        'document',
        1234,
        'ab12cd34',
        '../../Q1 Report (final).pdf',
        'application/pdf',
      ),
    ).toBe('media/documents/msg_1234_ab12cd34_Q1_Report_(final).pdf')

    expect(buildAvatarRelativePath('chat', '-1001234', 'av_99')).toBe(
      'media/avatars/chat_-1001234_av_99.jpg',
    )
    expect(buildAvatarRelativePath('sender', 'user:456', 'u_abc')).toBe(
      'media/avatars/sender_user_456_u_abc.jpg',
    )
    expect(buildAvatarRelativePath('sender', 'user:456', null)).toBe(
      'media/avatars/sender_user_456.jpg',
    )
  })
})

describe('MediaDownloadManager', () => {
  it('applies allowedCategories and maxMediaSizeBytes filters', async () => {
    const state = createInitialState(-1001)
    const downloadToFile = vi.fn(async (target: string) => {
      await fs.writeFile(target, 'data')
    })
    const client: MediaDownloaderClient = {
      downloadToFile,
      getMessages: vi.fn().mockResolvedValue([]),
    }

    const mgr = new MediaDownloadManager({
      client,
      groupDir: tempDir,
      state,
      concurrency: 2,
      maxMediaSizeBytes: 5000,
      allowedCategories: ['photo', 'document'],
    })

    const skippedCat = await mgr.downloadMedia(
      makeMediaRequest({ messageId: 1, category: 'video', fileSize: 100 }),
    )
    expect(skippedCat).toEqual({
      status: 'skipped',
      localPath: null,
      deduplicated: false,
      bytesDownloaded: 0,
    })

    const skippedSize = await mgr.downloadMedia(
      makeMediaRequest({ messageId: 2, category: 'document', fileSize: 5001 }),
    )
    expect(skippedSize.status).toBe('skipped')

    const ok = await mgr.downloadMedia(
      makeMediaRequest({ messageId: 3, category: 'photo', fileSize: 5000 }),
    )
    expect(ok.status).toBe('downloaded')
    expect(ok.bytesDownloaded).toBe(4)
    expect(downloadToFile).toHaveBeenCalledTimes(1)
    expect(mgr.getStats()).toMatchObject({
      downloaded: 1,
      skipped: 2,
      deduplicated: 0,
      failed: 0,
    })
  })

  it('deduplicates by fileUniqueId with disk verification and re-downloads if deleted on disk', async () => {
    const state = createInitialState(-1001)
    const downloadToFile = vi.fn(async (target: string) => {
      await fs.writeFile(target, 'hello-image-bytes')
    })
    const client: MediaDownloaderClient = {
      downloadToFile,
      getMessages: vi.fn().mockResolvedValue([]),
    }

    const mgr = new MediaDownloadManager({
      client,
      groupDir: tempDir,
      state,
      concurrency: 2,
      maxMediaSizeBytes: null,
      allowedCategories: null,
    })

    const first = await mgr.downloadMedia(
      makeMediaRequest({ messageId: 10, fileUniqueId: 'dup_uid' }),
    )
    expect(first.status).toBe('downloaded')
    expect(first.deduplicated).toBe(false)
    expect(first.localPath).toBe('media/photos/msg_10_dup_uid.jpg')

    // Second message referencing same fileUniqueId reuses first file without re-downloading
    const second = await mgr.downloadMedia(
      makeMediaRequest({ messageId: 11, fileUniqueId: 'dup_uid' }),
    )
    expect(second).toEqual({
      status: 'downloaded',
      localPath: 'media/photos/msg_10_dup_uid.jpg',
      deduplicated: true,
      bytesDownloaded: 0,
    })
    expect(downloadToFile).toHaveBeenCalledTimes(1)

    // Delete file from disk -> third call detects missing file, purges stale index, re-downloads
    await fs.rm(path.join(tempDir, first.localPath!))
    const third = await mgr.downloadMedia(
      makeMediaRequest({ messageId: 12, fileUniqueId: 'dup_uid' }),
    )
    expect(third.status).toBe('downloaded')
    expect(third.deduplicated).toBe(false)
    expect(third.localPath).toBe('media/photos/msg_12_dup_uid.jpg')
    expect(downloadToFile).toHaveBeenCalledTimes(2)
    expect(state.fileIndex['dup_uid']).toBe('media/photos/msg_12_dup_uid.jpg')
  })

  it('deduplicates concurrent in-flight downloads for the same fileUniqueId', async () => {
    const state = createInitialState(-1001)
    let releaseDownload!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseDownload = resolve
    })

    const downloadToFile = vi.fn(async (target: string) => {
      await gate
      await fs.writeFile(target, 'shared-sticker-payload')
    })

    const mgr = new MediaDownloadManager({
      client: { downloadToFile, getMessages: vi.fn().mockResolvedValue([]) },
      groupDir: tempDir,
      state,
      concurrency: 4,
      maxMediaSizeBytes: null,
      allowedCategories: null,
    })

    const p1 = mgr.downloadMedia(
      makeMediaRequest({ messageId: 20, category: 'sticker', fileUniqueId: 'same_st' }),
    )
    const p2 = mgr.downloadMedia(
      makeMediaRequest({ messageId: 21, category: 'sticker', fileUniqueId: 'same_st' }),
    )

    releaseDownload()
    const [r1, r2] = await Promise.all([p1, p2])

    expect(downloadToFile).toHaveBeenCalledTimes(1)
    expect(r1.status).toBe('downloaded')
    expect(r2.status).toBe('downloaded')
    expect(r1.localPath).toBe(r2.localPath)
    expect([r1.deduplicated, r2.deduplicated].sort()).toEqual([false, true])
  })

  it('enforces bounded concurrency pool in downloadMediaBatch and reports progress', async () => {
    const state = createInitialState(-1001)
    let active = 0
    let peakActive = 0

    const downloadToFile = vi.fn(async (target: string) => {
      active++
      peakActive = Math.max(peakActive, active)
      await new Promise((r) => setTimeout(r, 10))
      await fs.writeFile(target, 'payload')
      active--
    })

    const snapshots: number[] = []
    const mgr = new MediaDownloadManager({
      client: { downloadToFile, getMessages: vi.fn().mockResolvedValue([]) },
      groupDir: tempDir,
      state,
      concurrency: 2,
      maxMediaSizeBytes: null,
      allowedCategories: null,
      onProgress: (snap) => snapshots.push(snap.downloaded),
    })

    const reqs = Array.from({ length: 6 }, (_, i) =>
      makeMediaRequest({
        messageId: 100 + i,
        fileUniqueId: `u_${i}`,
      }),
    )

    const results = await mgr.downloadMediaBatch(reqs)
    expect(results.size).toBe(6)
    expect(peakActive).toBeLessThanOrEqual(2)
    expect(peakActive).toBe(2)
    expect(snapshots[snapshots.length - 1]).toBe(6)
  })

  it('downloads via atomic .part rename and cleans up .part on error while recording failedMedia', async () => {
    const state = createInitialState(-1001)
    const seenPaths: string[] = []

    const downloadToFile = vi.fn(async (target: string, loc: FileDownloadLocation) => {
      seenPaths.push(target)
      await fs.writeFile(target, 'partial-bytes')
      if ((loc as unknown as { id: string }).id === 'fail-loc') {
        throw new Error('CONNECTION_LOST')
      }
    })

    const mgr = new MediaDownloadManager({
      client: { downloadToFile, getMessages: vi.fn().mockResolvedValue([]) },
      groupDir: tempDir,
      state,
      concurrency: 1,
      maxMediaSizeBytes: null,
      allowedCategories: null,
    })

    const ok = await mgr.downloadMedia(
      makeMediaRequest({ messageId: 30, fileUniqueId: 'ok30' }),
    )
    expect(ok.status).toBe('downloaded')
    expect(seenPaths[0]?.endsWith('.part')).toBe(true)

    const failed = await mgr.downloadMedia(
      makeMediaRequest({
        messageId: 31,
        fileUniqueId: 'fail31',
        location: { id: 'fail-loc' } as unknown as FileDownloadLocation,
      }),
    )
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('CONNECTION_LOST')
    expect(state.failedMedia).toHaveLength(1)
    expect(state.failedMedia[0]?.messageId).toBe(31)

    const photosDir = path.join(tempDir, 'media', 'photos')
    const entries = await fs.readdir(photosDir)
    // Only the successful file exists; no orphaned .part file left behind
    expect(entries).toEqual(['msg_30_ok30.jpg'])
  })

  it('recovers from FILE_REFERENCE_EXPIRED by refetching fresh location and retrying once', async () => {
    const state = createInitialState(-1001)
    const staleLoc = { tag: 'stale' } as unknown as FileDownloadLocation
    const freshMedia = {
      type: 'photo',
      tag: 'fresh',
      uniqueFileId: 'ref_uid',
    } as unknown as FileDownloadLocation

    const downloadToFile = vi.fn(async (target: string, loc: FileDownloadLocation) => {
      if ((loc as unknown as { tag: string }).tag === 'stale') {
        throw new tl.RpcError(400, 'FILE_REFERENCE_EXPIRED')
      }
      await fs.writeFile(target, 'fresh-photo-data')
    })

    const getMessages = vi.fn().mockResolvedValue([
      {
        id: 40,
        media: freshMedia,
        action: null,
      } as unknown as Message,
    ])

    const mgr = new MediaDownloadManager({
      client: { downloadToFile, getMessages },
      groupDir: tempDir,
      state,
      concurrency: 1,
      maxMediaSizeBytes: null,
      allowedCategories: null,
    })

    const res = await mgr.downloadMedia(
      makeMediaRequest({
        messageId: 40,
        fileUniqueId: 'ref_uid',
        location: staleLoc,
      }),
    )

    expect(res.status).toBe('downloaded')
    expect(getMessages).toHaveBeenCalledWith(-1001234, [40])
    expect(downloadToFile).toHaveBeenCalledTimes(2)
    expect(state.failedMedia).toEqual([])

    // Also verify mtcute's MtUnsupportedError("File ref expired!") message is matched
    expect(isFileReferenceExpiredError(new Error('File ref expired!'))).toBe(true)
    expect(isFileReferenceExpiredError(new Error('FILE_REFERENCE_EXPIRED'))).toBe(true)
    expect(isFileReferenceExpiredError(new Error('SOME_OTHER_ERROR'))).toBe(false)
  })

  it('retries on FLOOD_WAIT using withFloodWaitRetry and invokes onFloodWait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const state = createInitialState(-1001)
    let calls = 0
    const floodEvents: Array<{ seconds: number; attempt: number }> = []
    let notifyFloodWait!: () => void
    const floodWaitReached = new Promise<void>((resolve) => {
      notifyFloodWait = resolve
    })

    const downloadToFile = vi.fn(async (target: string) => {
      calls++
      if (calls === 1) {
        throw new tl.RpcError(420, 'FLOOD_WAIT_2')
      }
      await fs.writeFile(target, 'after-flood-wait')
    })

    const mgr = new MediaDownloadManager({
      client: { downloadToFile, getMessages: vi.fn().mockResolvedValue([]) },
      groupDir: tempDir,
      state,
      concurrency: 1,
      maxMediaSizeBytes: null,
      allowedCategories: null,
      onFloodWait: (seconds, attempt) => {
        floodEvents.push({ seconds, attempt })
        notifyFloodWait()
      },
    })

    const promise = mgr.downloadMedia(
      makeMediaRequest({ messageId: 50, fileUniqueId: 'fw_50' }),
    )

    // Wait until fs prep completes and withFloodWaitRetry invokes onFloodWait + schedules sleepWithAbort
    await floodWaitReached
    // FLOOD_WAIT_2 -> waitSeconds = 2 + 2 = 4s
    await vi.advanceTimersByTimeAsync(4500)
    const res = await promise

    expect(res.status).toBe('downloaded')
    expect(downloadToFile).toHaveBeenCalledTimes(2)
    expect(floodEvents).toEqual([{ seconds: 4, attempt: 1 }])
  })

  it('downloads avatars, deduplicates them, and handles avatar errors gracefully', async () => {
    const state = createInitialState(-1001)
    const downloadToFile = vi.fn(async (target: string, loc: FileDownloadLocation) => {
      if ((loc as unknown as { fail?: boolean }).fail) {
        throw new Error('PHOTO_INVALID')
      }
      await fs.writeFile(target, 'jpg-avatar-bytes')
    })

    const mgr = new MediaDownloadManager({
      client: { downloadToFile, getMessages: vi.fn().mockResolvedValue([]) },
      groupDir: tempDir,
      state,
      concurrency: 2,
      maxMediaSizeBytes: null,
      allowedCategories: null,
    })

    const first = await mgr.downloadAvatar({
      kind: 'sender',
      key: 'user:42',
      location: { id: 'av1' } as unknown as FileDownloadLocation,
      uniqueId: 'av_uid_1',
    })
    expect(first).toEqual({
      localPath: 'media/avatars/sender_user_42_av_uid_1.jpg',
      downloaded: true,
      bytesDownloaded: 16,
    })

    // Second call hits avatarIndex & disk check -> no re-download
    const second = await mgr.downloadAvatar({
      kind: 'sender',
      key: 'user:42',
      location: { id: 'av1' } as unknown as FileDownloadLocation,
      uniqueId: 'av_uid_1',
    })
    expect(second).toEqual({
      localPath: 'media/avatars/sender_user_42_av_uid_1.jpg',
      downloaded: false,
      bytesDownloaded: 0,
    })
    expect(downloadToFile).toHaveBeenCalledTimes(1)

    // Failing avatar returns null without throwing or polluting failedMedia
    const failed = await mgr.downloadAvatar({
      kind: 'chat',
      key: '-1001',
      location: { fail: true } as unknown as FileDownloadLocation,
      uniqueId: 'av_bad',
    })
    expect(failed).toEqual({
      localPath: null,
      downloaded: false,
      bytesDownloaded: 0,
    })
    expect(state.failedMedia).toEqual([])
  })

  it('retries failed media records and handles recovered, deleted, and still-failing messages', async () => {
    const state = createInitialState(-1001)
    const records = [
      {
        chatId: -1001,
        sourceChatId: -1001,
        messageId: 60,
        mediaType: 'document',
        fileUniqueId: 'doc60',
        targetPath: null,
        reason: 'Old error',
        attempts: 1,
        lastAttemptAt: '2025-05-01T00:00:00.000Z',
      },
      {
        chatId: -1001,
        sourceChatId: -1001,
        messageId: 61,
        mediaType: 'photo',
        fileUniqueId: 'ph61',
        targetPath: null,
        reason: 'Old error',
        attempts: 1,
        lastAttemptAt: '2025-05-01T00:00:00.000Z',
      },
    ]
    for (const r of records) upsertFailedMedia(state, r)

    const freshDoc = {
      type: 'document',
      uniqueFileId: 'doc60',
      fileName: 'recovered.pdf',
      mimeType: 'application/pdf',
      fileSize: 512,
    }

    const getMessages = vi.fn(async (_chatId: number, ids: number[]) => {
      if (ids[0] === 60) {
        return [{ id: 60, media: freshDoc, action: null } as unknown as Message]
      }
      return [null] // message 61 was deleted
    })

    const downloadToFile = vi.fn(async (target: string) => {
      await fs.writeFile(target, 'recovered-pdf-bytes')
    })

    const mgr = new MediaDownloadManager({
      client: { downloadToFile, getMessages },
      groupDir: tempDir,
      state,
      concurrency: 1,
      maxMediaSizeBytes: null,
      allowedCategories: null,
    })

    const retryResult = await mgr.retryFailedMedia(records)
    expect(retryResult.retried).toBe(2)
    expect(retryResult.succeeded).toBe(1)
    expect(retryResult.updatedPaths.get('-1001:60')).toBe(
      'media/documents/msg_60_doc60_recovered.pdf',
    )
    expect(retryResult.stillFailed).toHaveLength(1)
    expect(retryResult.stillFailed[0]?.messageId).toBe(61)
    expect(retryResult.stillFailed[0]?.reason).toContain('Message not found')
    expect(state.failedMedia.map((f) => f.messageId)).toEqual([61])

    // Also verify extractFreshDownloadLocation on action.photo_changed
    const actionPhoto = { uniqueFileId: 'act_ph' }
    expect(
      extractFreshDownloadLocation({
        media: null,
        action: { type: 'photo_changed', photo: actionPhoto },
      } as unknown as Message),
    ).toBe(actionPhoto)
  })
})
