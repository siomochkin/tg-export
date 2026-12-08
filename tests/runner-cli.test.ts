import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  FileDownloadLocation,
  FullChat,
  Message,
  TelegramClient,
  User,
} from '@mtcute/node'
import {
  loadCredentials,
  readSavedCredentials,
  saveCredentials,
  validateApiHash,
  validateApiId,
} from '../src/config/credentials.js'
import {
  DEFAULT_PROFILE,
  getConfigRootDir,
  getProfilePaths,
  normalizeProfileName,
  removeSessionFiles,
} from '../src/config/paths.js'
import { exportGroups, renderExistingExport } from '../src/export/runner.js'
import type {
  DiscoveredGroup,
  ExportManifest,
  ExportOptions,
  ExportProgressEvent,
  ExportState,
  ExportedChat,
  ExportedMessage,
  ExportedSender,
  ExportedTopic,
} from '../src/export/schema.js'
import { readMessagesJsonl } from '../src/export/writers/jsonl.js'
import { formatBytes, formatDuration } from '../src/ui/progress.js'
import {
  formatGroupChoiceLabel,
  parseByteSize,
  parseFormats,
  parseMediaTypes,
} from '../src/ui/prompts.js'

const execFileAsync = promisify(execFile)

let tempDir: string
const savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-exp-runner-cli-'))
  for (const key of [
    'TG_EXPORT_CONFIG_DIR',
    'TG_API_ID',
    'TG_API_HASH',
    'TELEGRAM_API_ID',
    'TELEGRAM_API_HASH',
  ]) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(async () => {
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = val
    }
  }
  vi.restoreAllMocks()
  await fs.rm(tempDir, { recursive: true, force: true })
})

function sliceHistory(
  allNewestFirst: Message[],
  params: {
    limit?: number
    offset?: { id: number; date: number }
    minId?: number
    maxId?: number
  } = {},
) {
  const limit = params.limit ?? 100
  const offsetId = params.offset?.id ?? 0
  const minId = params.minId ?? 0
  const maxId = params.maxId ?? 0

  const filtered = allNewestFirst.filter((m) => {
    if (offsetId > 0 && m.id >= offsetId) return false
    if (maxId > 0 && m.id >= maxId) return false
    if (minId > 0 && m.id <= minId) return false
    return true
  })

  const page = filtered.slice(0, limit)
  const last = page[page.length - 1]
  return Object.assign([...page], {
    next: last
      ? { id: last.id, date: Math.floor(last.date.getTime() / 1000) }
      : undefined,
  })
}

function makeSelfUser(): User {
  return {
    type: 'user',
    id: 1000,
    firstName: 'Alex',
    lastName: 'Owner',
    displayName: 'Alex Owner',
    username: 'alex_owner',
    phoneNumber: '+15550001000',
    isSelf: true,
    isBot: false,
    isDeleted: false,
    isVerified: false,
    isPremium: true,
    photo: {
      big: {
        kind: 'avatar',
        tag: 'self_avatar',
        uniqueFileId: 'av_self',
      },
    },
  } as unknown as User
}

function makeMemberUser(
  id: number,
  displayName: string,
  username: string,
  opts: { isBot?: boolean; failAvatar?: boolean } = {},
) {
  return {
    type: 'user',
    id,
    firstName: displayName.split(' ')[0] ?? displayName,
    lastName: displayName.split(' ')[1] ?? null,
    displayName,
    username,
    phoneNumber: null,
    isSelf: false,
    isBot: Boolean(opts.isBot),
    isDeleted: false,
    isVerified: false,
    isPremium: false,
    photo: opts.isBot
      ? null
      : {
          big: {
            kind: 'avatar',
            tag: `av_${id}`,
            fail: Boolean(opts.failAvatar),
            uniqueFileId: `av_uid_${id}`,
          },
        },
  }
}

function makeDiscoveredForumGroup(
  overrides: Partial<DiscoveredGroup> = {},
): DiscoveredGroup {
  return {
    id: -1001234567890,
    title: 'Core Engineering Forum',
    username: 'core_eng',
    kind: 'forum',
    isForum: true,
    isArchived: false,
    isPinned: true,
    isCreator: true,
    isAdmin: true,
    isMember: true,
    hasContentProtection: false,
    membersCount: 4,
    unreadCount: 0,
    lastMessageDate: '2025-06-02T12:00:00.000Z',
    linkedChatId: null,
    linkedChatTitle: null,
    migratedFromChatId: -555666,
    migratedToChatId: null,
    hasPhoto: true,
    ...overrides,
  }
}

function makeBaseExportOptions(
  outDir: string,
  overrides: Partial<ExportOptions> = {},
): ExportOptions {
  return {
    outDir,
    formats: ['jsonl', 'json', 'md', 'html'],
    downloadMedia: true,
    downloadAvatars: true,
    mediaTypes: null,
    maxMediaSizeBytes: 5 * 1024 * 1024, // 5 MB
    fromDate: null,
    toDate: null,
    includeMigrated: true,
    useTakeout: false,
    concurrency: 2,
    retryFailed: false,
    fullReexport: false,
    profile: 'default',
    ...overrides,
  }
}

describe('exportGroups end-to-end & renderExistingExport', () => {
  it('exports a forum supergroup with migrated history, diverse senders, media dedup/skip/fail, avatars, and all output formats', async () => {
    const self = makeSelfUser()
    const bob = makeMemberUser(2001, 'Bob Dev', 'bob_dev')
    const carol = makeMemberUser(2002, 'Carol Ops', 'carol_ops', { failAvatar: true })
    const bot = makeMemberUser(3001, 'CI Bot', 'ci_bot', { isBot: true })
    const group = makeDiscoveredForumGroup()
    const chatId = group.id
    const migratedChatId = -555666

    const fullChat = {
      type: 'chat',
      id: chatId,
      title: 'Core Engineering Forum',
      username: 'core_eng',
      usernames: [{ username: 'core_eng', active: true }],
      chatType: 'supergroup',
      isForum: true,
      isArchived: false,
      isVerified: true,
      isCreator: true,
      isAdmin: true,
      hasContentProtection: false,
      membersCount: 4,
      bio: 'Main engineering workspace',
      full: { _: 'channelFull' },
      linkedChat: { id: -100999, title: 'Engineering Blog', username: 'eng_blog' },
      migratedFrom: { chatId: 555666, msgId: 2 },
      peers: {
        chat: (id: number) =>
          id === 555666 ? { _: 'chat', id: 555666, title: 'Legacy Eng Basic' } : null,
      },
      fullPhoto: { kind: 'avatar', tag: 'chat_av', uniqueFileId: 'chat_av_uid' },
      photo: null,
    } as unknown as FullChat

    const topics = [
      {
        id: 1,
        title: 'General',
        isClosed: false,
        isPinned: false,
        iconColor: null,
        iconCustomEmoji: null,
        date: new Date('2025-01-01T00:00:00Z'),
        creator: self,
      },
      {
        id: 10,
        title: 'Deployments',
        isClosed: false,
        isPinned: true,
        iconColor: 0x6fb9f0,
        iconCustomEmoji: null,
        date: new Date('2025-02-01T00:00:00Z'),
        creator: bob,
      },
    ]

    const members = [
      { status: 'creator', title: 'Founder', user: self },
      { status: 'admin', title: 'Staff Eng', user: bob },
      { status: 'member', title: null, user: carol },
      { status: 'admin', title: 'Automation', user: bot },
    ]

    // Pre-migration basic group messages (newest-first: id 2, id 1)
    const migratedMessages: Message[] = [
      {
        id: 2,
        date: new Date('2024-12-02T10:00:00Z'),
        editDate: null,
        isOutgoing: false,
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: bob,
        text: 'Before migration message',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: null,
        action: null,
        reactions: null,
        raw: { _: 'message', id: 2 },
        get link() {
          throw new Error('Basic group has no link')
        },
      } as unknown as Message,
      {
        id: 1,
        date: new Date('2024-12-01T09:00:00Z'),
        editDate: null,
        isOutgoing: true,
        isService: true,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: self,
        text: '',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: null,
        action: { type: 'chat_created', title: 'Legacy Eng Basic', users: [1000, 2001] },
        reactions: null,
        raw: { _: 'messageService', id: 1 },
        get link() {
          throw new Error('Basic group has no link')
        },
      } as unknown as Message,
    ]

    // Primary forum supergroup messages (newest-first: 8 -> 1)
    const primaryMessages: Message[] = [
      // #8: failed media download
      {
        id: 8,
        date: new Date('2025-06-02T12:00:00Z'),
        editDate: null,
        isOutgoing: false,
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: carol,
        text: 'Broken attachment',
        entities: [],
        replyToMessage: {
          origin: 'same_chat',
          id: 10,
          threadId: 10,
          isForumTopic: true,
          isQuote: false,
          quoteText: '',
          quoteEntities: [],
        },
        forward: null,
        media: {
          type: 'document',
          uniqueFileId: 'fail_doc_uid',
          fileId: 'fail_doc_fid',
          fileName: 'corrupt.bin',
          mimeType: 'application/octet-stream',
          fileSize: 4096,
          fail: true,
        },
        action: null,
        reactions: null,
        link: 'https://t.me/core_eng/8',
        raw: { _: 'message', id: 8 },
      },
      // #7: oversized video skipped by maxMediaSizeBytes (5MB limit, 20MB file)
      {
        id: 7,
        date: new Date('2025-06-02T11:30:00Z'),
        editDate: null,
        isOutgoing: false,
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: bob,
        text: 'Huge recording',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: {
          type: 'video',
          isAnimation: false,
          isRound: false,
          uniqueFileId: 'huge_vid_uid',
          fileId: 'huge_vid_fid',
          fileName: 'recording.mp4',
          mimeType: 'video/mp4',
          fileSize: 20 * 1024 * 1024,
          duration: 120,
        },
        action: null,
        reactions: null,
        link: 'https://t.me/core_eng/7',
        raw: { _: 'message', id: 7 },
      },
      // #6: duplicate sticker sharing same fileUniqueId as #5
      {
        id: 6,
        date: new Date('2025-06-02T11:00:00Z'),
        editDate: null,
        isOutgoing: false,
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: carol,
        text: '',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: {
          type: 'sticker',
          uniqueFileId: 'shared_sticker_uid',
          fileId: 'st_fid_2',
          fileName: 'party.webp',
          mimeType: 'image/webp',
          fileSize: 1200,
          emoji: '🎉',
          stickerType: 'regular',
          sourceType: 'static',
        },
        action: null,
        reactions: null,
        link: 'https://t.me/core_eng/6',
        raw: { _: 'message', id: 6 },
      },
      // #5: first sticker with shared_sticker_uid
      {
        id: 5,
        date: new Date('2025-06-02T10:30:00Z'),
        editDate: null,
        isOutgoing: false,
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: bob,
        text: '',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: {
          type: 'sticker',
          uniqueFileId: 'shared_sticker_uid',
          fileId: 'st_fid_1',
          fileName: 'party.webp',
          mimeType: 'image/webp',
          fileSize: 1200,
          emoji: '🎉',
          stickerType: 'regular',
          sourceType: 'static',
        },
        action: null,
        reactions: null,
        link: 'https://t.me/core_eng/5',
        raw: { _: 'message', id: 5 },
      },
      // #4: bot message with document
      {
        id: 4,
        date: new Date('2025-06-02T10:00:00Z'),
        editDate: null,
        isOutgoing: false,
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: bot,
        viaBot: bot,
        text: 'Build report attached',
        entities: [],
        replyToMessage: {
          origin: 'same_chat',
          id: 10,
          threadId: 10,
          isForumTopic: true,
          isQuote: false,
          quoteText: '',
          quoteEntities: [],
        },
        forward: null,
        media: {
          type: 'document',
          uniqueFileId: 'doc_report_uid',
          fileId: 'doc_report_fid',
          fileName: 'build-report.pdf',
          mimeType: 'application/pdf',
          fileSize: 2048,
        },
        action: null,
        reactions: null,
        link: 'https://t.me/core_eng/4',
        raw: { _: 'message', id: 4 },
      },
      // #3: account owner message with photo
      {
        id: 3,
        date: new Date('2025-06-01T15:00:00Z'),
        editDate: null,
        isOutgoing: true,
        isService: false,
        isPinned: true,
        isSilent: false,
        isAutomaticForward: false,
        sender: self,
        text: 'Architecture snapshot',
        entities: [{ offset: 0, length: 12, kind: 'bold', params: { kind: 'bold' } }],
        replyToMessage: null,
        forward: null,
        media: {
          type: 'photo',
          uniqueFileId: 'photo_arch_uid',
          fileId: 'photo_arch_fid',
          fileSize: 5000,
          width: 800,
          height: 600,
          hasSpoiler: false,
          ttlSeconds: null,
        },
        action: null,
        reactions: {
          reactions: [{ emoji: '🚀', count: 2, order: 1, isPaid: false }],
          recentReactions: [{ emoji: '🚀', peerId: 2001, peer: bob }],
          paidReactions: [],
        },
        link: 'https://t.me/core_eng/3',
        raw: { _: 'message', id: 3 },
      },
      // #2: topic_created service message
      {
        id: 2,
        date: new Date('2025-06-01T14:00:00Z'),
        editDate: null,
        isOutgoing: false,
        isService: true,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: bob,
        text: '',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: null,
        action: { type: 'topic_created', title: 'Deployments', iconColor: 0x6fb9f0 },
        reactions: null,
        link: 'https://t.me/core_eng/2',
        raw: { _: 'messageService', id: 2 },
      },
      // #1: channel_migrate_from service message
      {
        id: 1,
        date: new Date('2025-06-01T13:00:00Z'),
        editDate: null,
        isOutgoing: true,
        isService: true,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: self,
        text: '',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: null,
        action: { type: 'channel_migrate_from', title: 'Legacy Eng Basic', id: -555666 },
        reactions: null,
        link: 'https://t.me/core_eng/1',
        raw: { _: 'messageService', id: 1 },
      },
    ] as unknown as Message[]

    let failDocShouldFail = true
    const downloadToFile = vi.fn(
      async (target: string, loc: FileDownloadLocation) => {
        const rec = loc as unknown as { fail?: boolean; uniqueFileId?: string }
        if (rec.fail && (rec.uniqueFileId !== 'fail_doc_uid' || failDocShouldFail)) {
          throw new Error('MOCK_DOWNLOAD_FAILURE')
        }
        await fs.writeFile(target, `bytes:${rec.uniqueFileId ?? 'unknown'}`)
      },
    )

    const mockClient = {
      getFullChat: vi.fn().mockResolvedValue(fullChat),
      iterForumTopics: async function* () {
        for (const t of topics) yield t
      },
      iterChatMembers: async function* () {
        for (const m of members) yield m
      },
      getHistory: vi.fn(async (targetChatId: number, params) => {
        if (targetChatId === chatId) {
          return sliceHistory(primaryMessages, params)
        }
        if (targetChatId === migratedChatId) {
          return sliceHistory(migratedMessages, params)
        }
        return Object.assign([], { next: undefined })
      }),
      getMessages: vi.fn(async (targetChatId: number, ids: number[]) => {
        const pool = targetChatId === chatId ? primaryMessages : migratedMessages
        return ids.map((id) => pool.find((m) => m.id === id) ?? null)
      }),
      downloadToFile,
    } as unknown as TelegramClient

    const events: ExportProgressEvent[] = []
    const outRoot = path.join(tempDir, 'exports')

    const results = await exportGroups(
      mockClient,
      self,
      [group],
      makeBaseExportOptions(outRoot),
      { onProgress: (ev) => events.push(ev) },
    )

    expect(results).toHaveLength(1)
    const res = results[0]!
    expect(res.interrupted).toBe(false)

    // Verify all expected output files exist
    const groupDir = res.outputDir
    const expectedFiles = [
      'manifest.json',
      'chat.json',
      'topics.json',
      'senders.json',
      'messages.jsonl',
      'messages.json',
      'export.md',
      'export.html',
      'state.json',
    ]
    for (const file of expectedFiles) {
      const stat = await fs.stat(path.join(groupDir, file))
      expect(stat.size).toBeGreaterThan(0)
    }

    // Verify manifest.json & stats
    const manifest = JSON.parse(
      await fs.readFile(path.join(groupDir, 'manifest.json'), 'utf8'),
    ) as ExportManifest
    expect(manifest.interrupted).toBe(false)
    expect(manifest.account.id).toBe(1000)
    expect(manifest.stats.totalMessages).toBe(10) // 2 migrated + 8 primary
    expect(manifest.stats.migratedMessages).toBe(2)
    expect(manifest.stats.serviceMessages).toBe(3)
    expect(manifest.stats.ownerMessages).toBe(3) // migrated #1, primary #1, primary #3
    expect(manifest.stats.mediaTotal).toBe(6) // photo, doc, 2 stickers, skipped video, failed doc
    expect(manifest.stats.mediaDownloaded).toBe(4) // photo, doc, 2 stickers (1 deduped)
    expect(manifest.stats.mediaDeduplicated).toBe(1)
    expect(manifest.stats.mediaSkipped).toBe(1)
    expect(manifest.stats.mediaFailed).toBe(1)
    expect(manifest.failedMediaCount).toBe(1)

    // Verify chat.json, topics.json, senders.json
    const savedChat = JSON.parse(
      await fs.readFile(path.join(groupDir, 'chat.json'), 'utf8'),
    ) as ExportedChat
    expect(savedChat.avatarPath).toBe('media/avatars/chat_-1001234567890_chat_av_uid.jpg')
    expect(savedChat.migratedFrom?.chatId).toBe(-555666)

    const savedTopics = JSON.parse(
      await fs.readFile(path.join(groupDir, 'topics.json'), 'utf8'),
    ) as ExportedTopic[]
    expect(savedTopics.map((t) => t.id)).toEqual([1, 10])

    const savedSenders = JSON.parse(
      await fs.readFile(path.join(groupDir, 'senders.json'), 'utf8'),
    ) as Record<string, ExportedSender>
    expect(savedSenders['user:1000']?.isSelf).toBe(true)
    expect(savedSenders['user:1000']?.avatarPath).toContain('media/avatars/')
    expect(savedSenders['user:2001']?.avatarPath).toContain('media/avatars/')
    expect(savedSenders['user:2002']?.avatarPath).toBeNull() // failed gracefully
    expect(savedSenders['user:3001']?.isBot).toBe(true)

    // Verify canonical ordering in messages.jsonl (migrated first, then primary ascending)
    const exportedMsgs = await readMessagesJsonl(path.join(groupDir, 'messages.jsonl'))
    expect(exportedMsgs.map((m) => `${m.isFromMigratedGroup ? 'M' : 'P'}:${m.id}`)).toEqual([
      'M:1',
      'M:2',
      'P:1',
      'P:2',
      'P:3',
      'P:4',
      'P:5',
      'P:6',
      'P:7',
      'P:8',
    ])

    // Both stickers point to the exact same deduplicated file on disk
    const sticker5 = exportedMsgs.find((m) => !m.isFromMigratedGroup && m.id === 5)
    const sticker6 = exportedMsgs.find((m) => !m.isFromMigratedGroup && m.id === 6)
    expect(sticker5?.media?.localPath).toBeTruthy()
    expect(sticker5?.media?.localPath).toBe(sticker6?.media?.localPath)
    await expect(
      fs.stat(path.join(groupDir, sticker5!.media!.localPath!)),
    ).resolves.toBeTruthy()

    // Verify state.json
    const state = JSON.parse(
      await fs.readFile(path.join(groupDir, 'state.json'), 'utf8'),
    ) as ExportState
    expect(state.completedFullBackfill).toBe(true)
    expect(state.migratedGroupCompleted).toBe(true)
    expect(state.oldestExportedMsgId).toBe(1)
    expect(state.newestExportedMsgId).toBe(8)
    expect(state.oldestMigratedMsgId).toBe(1)
    expect(state.failedMedia).toHaveLength(1)
    expect(state.failedMedia[0]?.messageId).toBe(8)

    // Verify markdown & html outputs
    const md = await fs.readFile(path.join(groupDir, 'export.md'), 'utf8')
    expect(md).toContain('# Core Engineering Forum')
    expect(md).toContain('**Alex Owner** (You)')

    const html = await fs.readFile(path.join(groupDir, 'export.html'), 'utf8')
    expect(html).toContain('Core Engineering Forum')
    expect(html).toContain('msg-self')

    // Verify progress lifecycle events fired
    expect(events.some((e) => e.type === 'group_start')).toBe(true)
    expect(events.some((e) => e.type === 'group_complete')).toBe(true)

    // Test retryFailed recovering msg #8 and patching messages.jsonl
    failDocShouldFail = false
    const retryRes = await exportGroups(
      mockClient,
      self,
      [group],
      makeBaseExportOptions(outRoot, { retryFailed: true }),
    )
    expect(retryRes[0]?.manifest.failedMediaCount).toBe(0)
    const patchedMsgs = await readMessagesJsonl(path.join(groupDir, 'messages.jsonl'))
    const recoveredMsg8 = patchedMsgs.find((m) => !m.isFromMigratedGroup && m.id === 8)
    expect(recoveredMsg8?.media?.downloadStatus).toBe('downloaded')
    expect(recoveredMsg8?.media?.localPath).toContain('corrupt.bin')

    // Test offline renderExistingExport regenerating json, md, html
    await fs.rm(path.join(groupDir, 'messages.json'))
    await fs.rm(path.join(groupDir, 'export.md'))
    await fs.rm(path.join(groupDir, 'export.html'))

    const rendered = await renderExistingExport(groupDir, ['json', 'md', 'html'])
    expect(rendered).toHaveLength(3)
    const regenJson = JSON.parse(
      await fs.readFile(path.join(groupDir, 'messages.json'), 'utf8'),
    )
    expect(regenJson.messages).toHaveLength(10)

    // renderExistingExport throws helpful error on missing export directory
    await expect(
      renderExistingExport(path.join(tempDir, 'nonexistent'), ['html']),
    ).rejects.toThrow('chat.json')
  })

  it('handles AbortSignal interruption, resumes from checkpoint, and runs incremental sync on completed export', async () => {
    const self = makeSelfUser()
    const bob = makeMemberUser(2001, 'Bob Dev', 'bob_dev')
    const group = makeDiscoveredForumGroup({
      id: -1005000001,
      title: 'Resumable Group',
      isForum: false,
      kind: 'supergroup',
      migratedFromChatId: null,
    })

    const makeHistoryMessage = (id: number, tsOffsetSec: number): Message =>
      ({
        id,
        date: new Date(Date.parse('2025-05-01T00:00:00Z') + tsOffsetSec * 1000),
        editDate: null,
        isOutgoing: id % 10 === 0,
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: id % 10 === 0 ? self : bob,
        text: `Message #${id}`,
        entities: [],
        replyToMessage: null,
        forward: null,
        media: null,
        action: null,
        reactions: null,
        link: `https://t.me/resumable/${id}`,
        raw: { _: 'message', id },
      }) as unknown as Message

    // 75 initial messages (newest-first: 75..1) so batch 1 flushes 50 msgs (75..26)
    let store: Message[] = Array.from({ length: 75 }, (_, i) => {
      const id = 75 - i
      return makeHistoryMessage(id, id * 60)
    })

    const getHistory = vi.fn(async (_chatId: number, params) =>
      sliceHistory(store, params),
    )

    const mockClient = {
      getFullChat: vi.fn().mockResolvedValue({
        type: 'chat',
        id: group.id,
        title: group.title,
        username: null,
        usernames: [],
        chatType: 'supergroup',
        isForum: false,
        isArchived: false,
        isVerified: false,
        isCreator: true,
        isAdmin: true,
        hasContentProtection: false,
        membersCount: 2,
        bio: '',
        full: { _: 'channelFull' },
        linkedChat: null,
        migratedFrom: null,
        fullPhoto: null,
        photo: null,
      }),
      iterForumTopics: async function* () {},
      iterChatMembers: async function* () {
        yield { status: 'creator', title: null, user: self }
        yield { status: 'member', title: null, user: bob }
      },
      getHistory,
      getMessages: vi.fn().mockResolvedValue([]),
      downloadToFile: vi.fn(),
    } as unknown as TelegramClient

    const outRoot = path.join(tempDir, 'resume-exports')
    const opts = makeBaseExportOptions(outRoot, {
      formats: ['jsonl', 'json'],
      downloadMedia: false,
      downloadAvatars: false,
      includeMigrated: false,
    })

    // 1. Run 1: abort immediately after first 50-message checkpoint flushes
    const abortController = new AbortController()
    const run1 = await exportGroups(mockClient, self, [group], opts, {
      abortSignal: abortController.signal,
      onProgress: (ev) => {
        if (ev.type === 'messages_progress' && ev.fetchedCount >= 50) {
          abortController.abort()
        }
      },
    })

    expect(run1[0]?.interrupted).toBe(true)
    const groupDir = run1[0]!.outputDir
    const stateAfterAbort = JSON.parse(
      await fs.readFile(path.join(groupDir, 'state.json'), 'utf8'),
    ) as ExportState
    expect(stateAfterAbort.completedFullBackfill).toBe(false)
    expect(stateAfterAbort.newestExportedMsgId).toBe(75)
    expect(stateAfterAbort.oldestExportedMsgId).toBe(26)

    const partialMsgs = await readMessagesJsonl(path.join(groupDir, 'messages.jsonl'))
    expect(partialMsgs).toHaveLength(50)

    // 2. Run 2 (Resume): add a brand new msg #76 while paused, then resume
    store = [makeHistoryMessage(76, 76 * 60), ...store]
    getHistory.mockClear()

    const run2 = await exportGroups(mockClient, self, [group], opts)
    expect(run2[0]?.interrupted).toBe(false)

    const stateAfterResume = JSON.parse(
      await fs.readFile(path.join(groupDir, 'state.json'), 'utf8'),
    ) as ExportState
    expect(stateAfterResume.completedFullBackfill).toBe(true)
    expect(stateAfterResume.oldestExportedMsgId).toBe(1)
    expect(stateAfterResume.newestExportedMsgId).toBe(76)

    const resumedMsgs = await readMessagesJsonl(path.join(groupDir, 'messages.jsonl'))
    expect(resumedMsgs.map((m) => m.id)).toEqual(
      Array.from({ length: 76 }, (_, i) => i + 1),
    )

    // 3. Run 3 (Incremental sync on completed export): add #77 and #78
    store = [
      makeHistoryMessage(78, 78 * 60),
      makeHistoryMessage(77, 77 * 60),
      ...store,
    ]
    getHistory.mockClear()

    const run3 = await exportGroups(mockClient, self, [group], opts)
    expect(run3[0]?.interrupted).toBe(false)
    // Verify incremental sync requested only messages after newestExportedMsgId (76)
    expect(getHistory).toHaveBeenCalledWith(
      group.id,
      expect.objectContaining({ minId: 76 }),
    )

    const syncedMsgs = await readMessagesJsonl(path.join(groupDir, 'messages.jsonl'))
    expect(syncedMsgs).toHaveLength(78)
    expect(syncedMsgs[syncedMsgs.length - 1]?.id).toBe(78)

    const finalState = JSON.parse(
      await fs.readFile(path.join(groupDir, 'state.json'), 'utf8'),
    ) as ExportState
    expect(finalState.newestExportedMsgId).toBe(78)
  })

  it('does not advance newestExportedMsgId on interrupted incremental sync and preserves topics/backfill flags on edge cases', async () => {
    const self = makeSelfUser()
    const bob = makeMemberUser(2001, 'Bob Dev', 'bob_dev')
    const group = makeDiscoveredForumGroup({
      id: -1006000001,
      title: 'Regression Forum',
      isForum: true,
      kind: 'forum',
      migratedFromChatId: -666777,
    })

    const makeMsg = (id: number, dayOffset: number): Message =>
      ({
        id,
        date: new Date(Date.parse('2025-05-01T00:00:00Z') + dayOffset * 86_400_000),
        editDate: null,
        isOutgoing: false,
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: bob,
        text: `Msg ${id}`,
        entities: [],
        replyToMessage: null,
        forward: null,
        media: null,
        action: null,
        reactions: null,
        link: `https://t.me/reg_forum/${id}`,
        raw: { _: 'message', id },
      }) as unknown as Message

    // Case A: --from date-bounded run must NOT mark completedFullBackfill or migratedGroupCompleted
    let primaryStore: Message[] = [makeMsg(10, 10), makeMsg(9, 9), makeMsg(1, 1)]
    let migratedShouldFail = true
    let topicsShouldReturnEmpty = false

    const baseTopics = [
      {
        id: 1,
        title: 'General',
        isClosed: false,
        isPinned: false,
        iconColor: null,
        iconCustomEmoji: null,
        date: new Date('2025-01-01T00:00:00Z'),
        creator: self,
      },
      {
        id: 5,
        title: 'Incidents',
        isClosed: false,
        isPinned: false,
        iconColor: null,
        iconCustomEmoji: null,
        date: new Date('2025-01-02T00:00:00Z'),
        creator: bob,
      },
    ]

    const mockClient = {
      getFullChat: vi.fn().mockResolvedValue({
        type: 'chat',
        id: group.id,
        title: group.title,
        username: null,
        usernames: [],
        chatType: 'supergroup',
        isForum: true,
        isArchived: false,
        isVerified: false,
        isCreator: true,
        isAdmin: true,
        hasContentProtection: false,
        membersCount: 2,
        bio: '',
        full: { _: 'channelFull' },
        linkedChat: null,
        migratedFrom: { chatId: 666777, msgId: 3 },
        peers: { chat: () => null },
        fullPhoto: null,
        photo: null,
      }),
      iterForumTopics: async function* () {
        if (topicsShouldReturnEmpty) return
        for (const t of baseTopics) yield t
      },
      iterChatMembers: async function* () {
        yield { status: 'creator', title: null, user: self }
      },
      getHistory: vi.fn(async (targetChatId: number, params) => {
        if (targetChatId === group.id) {
          return sliceHistory(primaryStore, params)
        }
        if (migratedShouldFail) {
          throw new Error('CHAT_ID_INVALID')
        }
        return sliceHistory([makeMsg(3, -10), makeMsg(2, -11), makeMsg(1, -12)], params)
      }),
      getMessages: vi.fn().mockResolvedValue([]),
      downloadToFile: vi.fn(),
    } as unknown as TelegramClient

    const outFrom = path.join(tempDir, 'from-bounded')
    const fromRun = await exportGroups(
      mockClient,
      self,
      [group],
      makeBaseExportOptions(outFrom, {
        formats: ['jsonl'],
        downloadMedia: false,
        downloadAvatars: false,
        fromDate: new Date('2025-05-05T00:00:00Z'),
      }),
    )
    const fromState = JSON.parse(
      await fs.readFile(path.join(fromRun[0]!.outputDir, 'state.json'), 'utf8'),
    ) as ExportState
    expect(fromState.completedFullBackfill).toBe(false)
    expect(fromState.migratedGroupCompleted).toBe(false)

    // Case B: Full run where migrated fetch fails must NOT set migratedGroupCompleted = true,
    // and topics.json is saved with 2 topics
    const outMain = path.join(tempDir, 'main-reg')
    const firstFull = await exportGroups(
      mockClient,
      self,
      [group],
      makeBaseExportOptions(outMain, {
        formats: ['jsonl'],
        downloadMedia: false,
        downloadAvatars: false,
      }),
    )
    const mainDir = firstFull[0]!.outputDir
    const stateAfterMigFail = JSON.parse(
      await fs.readFile(path.join(mainDir, 'state.json'), 'utf8'),
    ) as ExportState
    expect(stateAfterMigFail.completedFullBackfill).toBe(true)
    expect(stateAfterMigFail.migratedGroupCompleted).toBe(false)
    expect(stateAfterMigFail.newestExportedMsgId).toBe(10)

    const topicsAfterFirst = JSON.parse(
      await fs.readFile(path.join(mainDir, 'topics.json'), 'utf8'),
    ) as ExportedTopic[]
    expect(topicsAfterFirst.map((t) => t.id)).toEqual([1, 5])

    // Case C: Transient empty fetchForumTopics on resume preserves existing topics.json,
    // AND interrupted minId-bounded incremental sync (75 new msgs 11..85, aborted after first 50 -> 85..36)
    // must NOT advance newestExportedMsgId beyond 10!
    migratedShouldFail = false
    topicsShouldReturnEmpty = true
    const new75 = Array.from({ length: 75 }, (_, i) => {
      const id = 85 - i
      return makeMsg(id, id)
    })
    primaryStore = [...new75, ...primaryStore]

    const abortCtrl = new AbortController()
    const interruptedSync = await exportGroups(
      mockClient,
      self,
      [group],
      makeBaseExportOptions(outMain, {
        formats: ['jsonl'],
        downloadMedia: false,
        downloadAvatars: false,
        includeMigrated: false,
      }),
      {
        abortSignal: abortCtrl.signal,
        onProgress: (ev) => {
          if (ev.type === 'messages_progress' && ev.fetchedCount >= 50) {
            abortCtrl.abort()
          }
        },
      },
    )

    expect(interruptedSync[0]?.interrupted).toBe(true)
    const stateAfterInterruptedSync = JSON.parse(
      await fs.readFile(path.join(mainDir, 'state.json'), 'utf8'),
    ) as ExportState
    // Critical P0 check: newestExportedMsgId MUST stay at 10 (not jump to 85) so 11..35 are not skipped!
    expect(stateAfterInterruptedSync.newestExportedMsgId).toBe(10)

    // Existing topics.json must be preserved even though fetchForumTopics returned []
    const preservedTopics = JSON.parse(
      await fs.readFile(path.join(mainDir, 'topics.json'), 'utf8'),
    ) as ExportedTopic[]
    expect(preservedTopics.map((t) => t.id)).toEqual([1, 5])

    // Next uninterrupted incremental sync fetches remaining 11..35 (plus 36..85 deduped) and commits newestExportedMsgId = 85
    const completedSync = await exportGroups(
      mockClient,
      self,
      [group],
      makeBaseExportOptions(outMain, {
        formats: ['jsonl'],
        downloadMedia: false,
        downloadAvatars: false,
        includeMigrated: true,
      }),
    )
    expect(completedSync[0]?.interrupted).toBe(false)
    const finalMainState = JSON.parse(
      await fs.readFile(path.join(mainDir, 'state.json'), 'utf8'),
    ) as ExportState
    expect(finalMainState.newestExportedMsgId).toBe(85)
    expect(finalMainState.migratedGroupCompleted).toBe(true)

    const allFinalMsgs = await readMessagesJsonl(path.join(mainDir, 'messages.jsonl'))
    const primaryIds = allFinalMsgs
      .filter((m) => !m.isFromMigratedGroup)
      .map((m) => m.id)
    expect(primaryIds).toContain(11)
    expect(primaryIds).toContain(35)
    expect(primaryIds).toContain(85)
    expect(primaryIds).toHaveLength(78) // 1, 9, 10 + 11..85
  })
})

describe('CLI & UI helper functions', () => {
  it('parseByteSize parses bytes and units accurately and rejects invalid inputs', () => {
    expect(parseByteSize('1048576')).toBe(1048576)
    expect(parseByteSize('512B')).toBe(512)
    expect(parseByteSize('512 KB')).toBe(512 * 1024)
    expect(parseByteSize('50MB')).toBe(50 * 1024 ** 2)
    expect(parseByteSize('1.5GB')).toBe(Math.floor(1.5 * 1024 ** 3))
    expect(parseByteSize('2TB')).toBe(2 * 1024 ** 4)

    expect(() => parseByteSize('')).toThrow()
    expect(() => parseByteSize('0MB')).toThrow()
    expect(() => parseByteSize('-10MB')).toThrow()
    expect(() => parseByteSize('10PB')).toThrow()
  })

  it('parseFormats and parseMediaTypes validate, deduplicate, and expand "all"', () => {
    expect(parseFormats('jsonl, json, JSONL')).toEqual(['jsonl', 'json'])
    expect(parseFormats('all')).toEqual(['jsonl', 'json', 'md', 'html'])
    expect(() => parseFormats('')).toThrow()
    expect(() => parseFormats('xml')).toThrow()

    expect(parseMediaTypes('photo, document, PHOTO')).toEqual(['photo', 'document'])
    expect(parseMediaTypes('all')).toHaveLength(8)
    expect(() => parseMediaTypes('')).toThrow()
    expect(() => parseMediaTypes('hologram')).toThrow()
  })

  it('formatGroupChoiceLabel, formatBytes, and formatDuration produce clear human-readable labels', () => {
    const label = formatGroupChoiceLabel(
      makeDiscoveredForumGroup({
        title: 'Engineering Team',
        username: 'eng_team',
        kind: 'forum',
        membersCount: 412,
        isArchived: true,
      }),
    )
    expect(label).toBe('[Forum] Engineering Team (@eng_team) · 412 members [Archived]')

    const singleMember = formatGroupChoiceLabel(
      makeDiscoveredForumGroup({
        title: 'Solo Group',
        username: null,
        kind: 'group',
        membersCount: 1,
        isArchived: false,
      }),
    )
    expect(singleMember).toBe('[Group] Solo Group · 1 member')

    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(-5)).toBe('0 B')
    expect(formatBytes(500)).toBe('500 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(10 * 1024 * 1024)).toBe('10 MB')

    expect(formatDuration(0)).toBe('0s')
    expect(formatDuration(450)).toBe('450ms')
    expect(formatDuration(5500)).toBe('5.5s')
    expect(formatDuration(125_000)).toBe('2m 5s')
    expect(formatDuration(3_725_000)).toBe('1h 2m 5s')
  })
})

describe('config paths & credentials persistence', () => {
  it('validates profile names, resolves TG_EXPORT_CONFIG_DIR, and persists/loads credentials securely', async () => {
    const configRoot = path.join(tempDir, 'tg-config')
    process.env.TG_EXPORT_CONFIG_DIR = configRoot

    expect(normalizeProfileName()).toBe(DEFAULT_PROFILE)
    expect(normalizeProfileName('work_2025')).toBe('work_2025')
    expect(() => normalizeProfileName('.')).toThrow()
    expect(() => normalizeProfileName('..')).toThrow()
    expect(() => normalizeProfileName('a..b')).toThrow()
    expect(() => normalizeProfileName('../escape')).toThrow()
    expect(() => normalizeProfileName('bad profile')).toThrow()

    expect(getConfigRootDir()).toBe(path.resolve(configRoot))
    const paths = getProfilePaths('work')
    expect(paths.profileDir).toBe(path.join(path.resolve(configRoot), 'profiles', 'work'))

    expect(validateApiId('123456')).toBe(123456)
    expect(() => validateApiId(0)).toThrow()
    expect(() => validateApiId('abc')).toThrow()

    const validHash = '0123456789abcdef0123456789abcdef'
    expect(validateApiHash(`  ${validHash}  `)).toBe(validHash)
    expect(() => validateApiHash('short')).toThrow()
    expect(() => validateApiHash('zzzzzzzzzzzzzzzzzzzz')).toThrow()

    expect(await readSavedCredentials('work')).toBeNull()

    await saveCredentials({ apiId: 987654, apiHash: validHash }, 'work')
    const saved = await readSavedCredentials('work')
    expect(saved).toEqual({ apiId: 987654, apiHash: validHash })

    // Verify 0600 permissions on Linux
    const stat = await fs.stat(paths.credentialsFile)
    expect(stat.mode & 0o777).toBe(0o600)

    // Precedence: explicit opts > env > saved credentials
    expect(await loadCredentials({ profile: 'work' })).toEqual({
      apiId: 987654,
      apiHash: validHash,
    })

    process.env.TG_API_ID = '222222'
    process.env.TG_API_HASH = 'fedcba9876543210fedcba9876543210'
    expect(await loadCredentials({ profile: 'work' })).toEqual({
      apiId: 222222,
      apiHash: 'fedcba9876543210fedcba9876543210',
    })

    expect(
      await loadCredentials({
        profile: 'work',
        apiId: 333333,
        apiHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
    ).toEqual({
      apiId: 333333,
      apiHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    })

    // removeSessionFiles removes main db + wal/shm/journal sidecars
    await fs.writeFile(paths.sessionFile, 'db')
    await fs.writeFile(`${paths.sessionFile}-wal`, 'wal')
    await removeSessionFiles(paths.sessionFile)
    await expect(fs.access(paths.sessionFile)).rejects.toThrow()
    await expect(fs.access(`${paths.sessionFile}-wal`)).rejects.toThrow()
  })
})

describe('built CLI smoke tests', () => {
  const cliPath = path.resolve('dist/cli.js')

  it('prints root help via `node dist/cli.js --help`', async () => {
    const { stdout } = await execFileAsync(process.execPath, [cliPath, '--help'])
    expect(stdout).toContain('tg-export')
    expect(stdout).toContain('login')
    expect(stdout).toContain('list')
    expect(stdout).toContain('export')
    expect(stdout).toContain('render')
    expect(stdout).toContain('logout')
  })

  it('prints export command help via `node dist/cli.js export --help`', async () => {
    const { stdout } = await execFileAsync(process.execPath, [
      cliPath,
      'export',
      '--help',
    ])
    expect(stdout).toContain('--chats')
    expect(stdout).toContain('--all-groups')
    expect(stdout).toContain('--format')
    expect(stdout).toContain('--max-media-size')
    expect(stdout).toContain('--takeout')
    expect(stdout).toContain('--retry-failed')
    expect(stdout).toContain('--full')
  })
})
