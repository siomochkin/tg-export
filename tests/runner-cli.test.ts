import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Long,
  Message,
  PeersIndex,
  type FileDownloadLocation,
  type FullChat,
  type FullUser,
  type TelegramClient,
  type User,
  type tl,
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
import {
  exportChats,
  exportGroups,
  renderExistingExport,
} from '../src/export/runner.js'
import {
  ALL_CHAT_KINDS,
  EXPORTER_VERSION,
  GROUP_CHAT_KINDS,
  type DiscoveredChat,
  type DiscoveredGroup,
  type ExportManifest,
  type ExportOptions,
  type ExportProgressEvent,
  type ExportState,
  type ExportedChat,
  type ExportedMessage,
  type ExportedSender,
  type ExportedTopic,
} from '../src/export/schema.js'
import { readMessagesJsonl } from '../src/export/writers/jsonl.js'
import { formatBytes, formatDuration } from '../src/ui/progress.js'
import {
  formatChatChoiceLabel,
  formatGroupChoiceLabel,
  parseByteSize,
  parseChannelCommentsMode,
  parseChatTypeFilters,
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

  it('exports Private DM, Saved Messages, and Bot chats via getFullUser (no iterChatMembers), populating peerSender + avatars under private/, saved/, bots/', async () => {
    const self = makeSelfUser()
    const alice = makeMemberUser(2010, 'Alice Friend', 'alice_f')
    const helperBot = {
      ...makeMemberUser(3010, 'HelperBot', 'helper_bot', { isBot: true }),
      photo: {
        big: { kind: 'avatar', tag: 'bot_av', uniqueFileId: 'bot_av_uid' },
      },
    }

    const privateTarget: DiscoveredChat = {
      ...makeDiscoveredForumGroup({
        id: 2010,
        title: 'Alice Friend',
        username: 'alice_f',
        kind: 'private',
        isForum: false,
        membersCount: null,
        migratedFromChatId: null,
        phoneNumber: '+15551112222',
      }),
    }
    const savedTarget: DiscoveredChat = {
      ...makeDiscoveredForumGroup({
        id: self.id,
        title: 'Saved Messages',
        username: self.username,
        kind: 'saved',
        isForum: false,
        membersCount: null,
        migratedFromChatId: null,
        isSelf: true,
      }),
    }
    const botTarget: DiscoveredChat = {
      ...makeDiscoveredForumGroup({
        id: 3010,
        title: 'HelperBot',
        username: 'helper_bot',
        kind: 'bot',
        isForum: false,
        membersCount: null,
        migratedFromChatId: null,
        isBot: true,
      }),
    }

    const getFullUser = vi.fn(async (id: number) => {
      if (id === 2010) {
        return {
          ...alice,
          phoneNumber: '+15551112222',
          bio: 'Alice bio',
          usernames: [{ username: 'alice_f', active: true }],
          personalChannel: null,
          fullPhoto: { kind: 'avatar', uniqueFileId: 'alice_full_av' },
        } as unknown as FullUser
      }
      if (id === self.id) {
        return {
          ...self,
          bio: 'Owner bio',
          usernames: [{ username: 'alex_owner', active: true }],
          personalChannel: null,
          fullPhoto: { kind: 'avatar', uniqueFileId: 'self_full_av' },
        } as unknown as FullUser
      }
      return {
        ...helperBot,
        bio: 'Helpful assistant bot',
        usernames: [{ username: 'helper_bot', active: true }],
        personalChannel: null,
        fullPhoto: { kind: 'avatar', uniqueFileId: 'bot_full_av' },
      } as unknown as FullUser
    })

    const getFullChat = vi.fn()
    const iterChatMembers = vi.fn(async function* () {
      throw new Error('iterChatMembers must not be called for user chats')
    })
    const iterForumTopics = vi.fn(async function* () {
      throw new Error('iterForumTopics must not be called for user chats')
    })

    const dmMessages: Message[] = [
      {
        id: 2,
        date: new Date('2025-06-01T10:05:00Z'),
        editDate: null,
        isOutgoing: true,
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: self,
        text: 'Hey Alice!',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: null,
        action: null,
        reactions: null,
        link: null,
        raw: { _: 'message', id: 2 },
      } as unknown as Message,
      {
        id: 1,
        date: new Date('2025-06-01T10:00:00Z'),
        editDate: null,
        isOutgoing: false,
        isService: true,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: alice,
        text: '',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: null,
        action: {
          type: 'call',
          isVideo: false,
          duration: 90,
          reason: { _: 'phoneCallDiscardReasonHangup' },
        },
        reactions: null,
        link: null,
        raw: { _: 'messageService', id: 1 },
      } as unknown as Message,
    ]

    const savedMessages: Message[] = [
      {
        id: 1,
        date: new Date('2025-06-01T11:00:00Z'),
        editDate: null,
        isOutgoing: false, // Telegram marks Saved Messages incoming -> serializer sets fromSelf: true
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: self,
        savedPeerId: 2010,
        savedPeer: alice,
        text: 'Remember Alice note',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: null,
        action: null,
        reactions: null,
        link: null,
        raw: { _: 'message', id: 1 },
      } as unknown as Message,
    ]

    const botMessages: Message[] = [
      {
        id: 1,
        date: new Date('2025-06-01T12:00:00Z'),
        editDate: null,
        isOutgoing: false,
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        sender: helperBot,
        text: 'Choose an option:',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: null,
        action: null,
        reactions: null,
        markup: {
          type: 'inline',
          buttons: [
            [
              {
                _: 'keyboardInlineButton',
                text: 'Docs',
                type: { _: 'inlineButtonTypeUrl', url: 'https://example.com/docs' },
              },
              {
                _: 'keyboardInlineButton',
                text: 'Ping',
                type: { _: 'inlineButtonTypeCallback', data: new Uint8Array([1]) },
              },
            ],
          ],
        },
        link: null,
        raw: { _: 'message', id: 1 },
      } as unknown as Message,
    ]

    const downloadToFile = vi.fn(async (target: string, loc: FileDownloadLocation) => {
      const rec = loc as unknown as { uniqueFileId?: string }
      await fs.writeFile(target, `avatar:${rec.uniqueFileId ?? 'x'}`)
    })

    const mockClient = {
      getFullUser,
      getFullChat,
      iterChatMembers,
      iterForumTopics,
      getHistory: vi.fn(async (chatId: number, params) => {
        if (chatId === 2010) return sliceHistory(dmMessages, params)
        if (chatId === self.id) return sliceHistory(savedMessages, params)
        if (chatId === 3010) return sliceHistory(botMessages, params)
        return Object.assign([], { next: undefined })
      }),
      getMessages: vi.fn().mockResolvedValue([]),
      downloadToFile,
    } as unknown as TelegramClient

    const outRoot = path.join(tempDir, 'user-chats-exports')
    const results = await exportChats(
      mockClient,
      self,
      [privateTarget, savedTarget, botTarget],
      makeBaseExportOptions(outRoot, {
        formats: ['jsonl', 'json', 'md', 'html'],
        downloadMedia: true,
        downloadAvatars: true,
      }),
    )

    expect(results).toHaveLength(3)
    expect(getFullUser).toHaveBeenCalledTimes(3)
    expect(getFullChat).not.toHaveBeenCalled()
    expect(iterChatMembers).not.toHaveBeenCalled()
    expect(iterForumTopics).not.toHaveBeenCalled()

    const [dmRes, savedRes, botRes] = results as [
      (typeof results)[0],
      (typeof results)[0],
      (typeof results)[0],
    ]

    // Folders organized under private/, saved/, bots/
    expect(path.dirname(dmRes.outputDir)).toBe(path.join(path.resolve(outRoot), 'private'))
    expect(path.dirname(savedRes.outputDir)).toBe(path.join(path.resolve(outRoot), 'saved'))
    expect(path.dirname(botRes.outputDir)).toBe(path.join(path.resolve(outRoot), 'bots'))

    // Private DM: peer avatar downloaded ONLY ONCE and shared between chat.avatarPath and senders['user:2010'].avatarPath
    const dmSenders = JSON.parse(
      await fs.readFile(path.join(dmRes.outputDir, 'senders.json'), 'utf8'),
    ) as Record<string, ExportedSender>
    expect(dmSenders['user:2010']?.displayName).toBe('Alice Friend')
    expect(dmSenders['user:2010']?.avatarPath).toContain('media/avatars/')
    expect(dmSenders['user:1000']?.isSelf).toBe(true)
    expect(dmSenders['user:1000']?.avatarPath).toContain('media/avatars/')
    expect(dmRes.chat.avatarPath).toBe(dmSenders['user:2010']?.avatarPath)
    expect(dmRes.stats.avatarsDownloaded).toBe(2) // self + Alice (unique, not double-counted)
    const aliceAvDownloads = downloadToFile.mock.calls.filter(
      ([, loc]) => (loc as unknown as { uniqueFileId?: string }).uniqueFileId === 'alice_full_av',
    )
    expect(aliceAvDownloads).toHaveLength(1)
    const dmMsgs = await readMessagesJsonl(path.join(dmRes.outputDir, 'messages.jsonl'))
    expect(dmMsgs[0]?.action?.summary).toBe('Voice call (1m 30s)')

    // Saved Messages: chat.avatarPath MUST stay null (preserving bookmark icon in HTML) while self avatar downloads once
    expect(savedRes.chat.kind).toBe('saved')
    expect(savedRes.chat.title).toBe('Saved Messages')
    expect(savedRes.chat.avatarPath).toBeNull()
    const savedHtml = await fs.readFile(path.join(savedRes.outputDir, 'export.html'), 'utf8')
    expect(savedHtml).toContain('avatar-saved')
    const savedMsgs = await readMessagesJsonl(path.join(savedRes.outputDir, 'messages.jsonl'))
    expect(savedMsgs[0]?.fromSelf).toBe(true)
    expect(savedMsgs[0]?.savedPeerId).toBe(2010)
    expect(savedMsgs[0]?.savedPeerName).toBe('Alice Friend')
    const savedSenders = JSON.parse(
      await fs.readFile(path.join(savedRes.outputDir, 'senders.json'), 'utf8'),
    ) as Record<string, ExportedSender>
    expect(savedSenders['user:2010']?.displayName).toBe('Alice Friend')
    expect(savedSenders['user:1000']?.avatarPath).toContain('media/avatars/')
    const selfSavedAvDownloads = downloadToFile.mock.calls.filter(
      ([target]) => target.startsWith(savedRes.outputDir),
    )
    // self avatar + Alice (savedPeer) avatar — NO separate chat_<selfId> duplicate download
    expect(selfSavedAvDownloads.some(([target]) => target.includes('chat_1000'))).toBe(false)

    // Bot export: peer avatar downloaded ONLY ONCE and shared with chat.avatarPath
    const botSenders = JSON.parse(
      await fs.readFile(path.join(botRes.outputDir, 'senders.json'), 'utf8'),
    ) as Record<string, ExportedSender>
    expect(botSenders['user:3010']?.isBot).toBe(true)
    expect(botSenders['user:3010']?.avatarPath).toContain('media/avatars/')
    expect(botRes.chat.avatarPath).toBe(botSenders['user:3010']?.avatarPath)
    expect(botRes.stats.avatarsDownloaded).toBe(2) // self + bot (not 3)
    const botAvDownloads = downloadToFile.mock.calls.filter(
      ([, loc]) => (loc as unknown as { uniqueFileId?: string }).uniqueFileId === 'bot_full_av',
    )
    expect(botAvDownloads).toHaveLength(1)
    const botMd = await fs.readFile(path.join(botRes.outputDir, 'export.md'), 'utf8')
    expect(botMd).toContain('> Buttons: [Docs](https://example.com/docs) · [Ping]')
    const botHtml = await fs.readFile(path.join(botRes.outputDir, 'export.html'), 'utf8')
    expect(botHtml).toContain('class="reply-markup"')
    expect(botHtml).toContain('https://example.com/docs')
  })

  it('exports Broadcast Channels under channelComments none, inline (+ comment media & retryFailed patching), separate (auto-enqueue & dedup), and both', async () => {
    const self = makeSelfUser()
    const channelId = -100777111
    const rawDiscussionId = 777222
    const discussionId = -1000000777222

    const channelTarget: DiscoveredChat = {
      ...makeDiscoveredForumGroup({
        id: channelId,
        title: 'Product Blog',
        username: 'prod_blog',
        kind: 'channel',
        isForum: false,
        isCreator: false,
        isAdmin: false, // non-admin channel -> should NOT call iterChatMembers
        membersCount: 8500,
        linkedChatId: discussionId,
        linkedChatTitle: 'Product Blog Discussion',
        migratedFromChatId: null,
      }),
    }

    const discussionTarget: DiscoveredChat = {
      ...makeDiscoveredForumGroup({
        id: discussionId,
        title: 'Product Blog Discussion',
        username: 'prod_blog_chat',
        kind: 'supergroup',
        isForum: false,
        isCreator: false,
        isAdmin: false,
        membersCount: 400,
        linkedChatId: channelId,
        linkedChatTitle: 'Product Blog',
        migratedFromChatId: null,
      }),
    }

    const channelPeer = {
      type: 'chat',
      id: channelId,
      title: 'Product Blog',
      displayName: 'Product Blog',
      username: 'prod_blog',
      chatType: 'channel',
      isVerified: true,
      photo: null,
    }

    const channelPosts: Message[] = [
      {
        id: 20,
        date: new Date('2025-06-05T12:00:00Z'),
        editDate: null,
        isOutgoing: false,
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        isChannelPost: true,
        sender: channelPeer,
        signature: 'Editorial',
        views: 1000,
        forwards: 25,
        replies: { count: 2, hasComments: true, discussion: discussionId },
        text: 'Release post with discussion',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: null,
        action: null,
        reactions: null,
        link: 'https://t.me/prod_blog/20',
        raw: { _: 'message', id: 20 },
      } as unknown as Message,
      {
        id: 19,
        date: new Date('2025-06-04T12:00:00Z'),
        editDate: null,
        isOutgoing: false,
        isService: false,
        isPinned: false,
        isSilent: false,
        isAutomaticForward: false,
        isChannelPost: true,
        sender: channelPeer,
        views: 500,
        forwards: 5,
        replies: { count: 0, hasComments: false },
        text: 'Quiet post without comments',
        entities: [],
        replyToMessage: null,
        forward: null,
        media: null,
        action: null,
        reactions: null,
        link: 'https://t.me/prod_blog/19',
        raw: { _: 'message', id: 19 },
      } as unknown as Message,
    ]

    const rawDiscussionChat: tl.RawChannel = {
      _: 'channel',
      id: rawDiscussionId,
      title: 'Product Blog Discussion',
      photo: { _: 'chatPhotoEmpty' },
      date: 1700000000,
      megagroup: true,
    }
    const rawCommenter: tl.RawUser = {
      _: 'user',
      id: 2050,
      firstName: 'Reader',
      lastName: 'One',
      username: 'reader_one',
    }
    const rawCommentDocOk: tl.RawMessageMediaDocument = {
      _: 'messageMediaDocument',
      document: {
        _: 'document',
        id: Long.fromNumber(9101),
        accessHash: Long.fromNumber(1111),
        fileReference: new Uint8Array([1, 2, 3]),
        date: 1749125400,
        mimeType: 'application/pdf',
        size: 1024,
        dcId: 2,
        attributes: [{ _: 'documentAttributeFilename', fileName: 'comment-ok.pdf' }],
      },
    }
    const rawCommentDocFlaky: tl.RawMessageMediaDocument = {
      _: 'messageMediaDocument',
      document: {
        _: 'document',
        id: Long.fromNumber(9102),
        accessHash: Long.fromNumber(2222),
        fileReference: new Uint8Array([4, 5, 6]),
        date: 1749125460,
        mimeType: 'application/pdf',
        size: 2048,
        dcId: 2,
        attributes: [{ _: 'documentAttributeFilename', fileName: 'comment-flaky.pdf' }],
      },
    }
    const rawComment501: tl.RawMessage = {
      _: 'message',
      id: 501,
      peerId: { _: 'peerChannel', channelId: rawDiscussionId },
      fromId: { _: 'peerUser', userId: 2050 },
      date: 1749125400,
      message: 'First comment with working PDF',
      media: rawCommentDocOk,
    }
    const rawComment502: tl.RawMessage = {
      _: 'message',
      id: 502,
      peerId: { _: 'peerChannel', channelId: rawDiscussionId },
      fromId: { _: 'peerUser', userId: 2050 },
      date: 1749125460,
      message: 'Second comment with flaky PDF',
      media: rawCommentDocFlaky,
    }
    const parsedComment502 = new Message(
      rawComment502,
      PeersIndex.from({ chats: [rawDiscussionChat], users: [rawCommenter] }),
    )

    const discussionHistoryMsgs: Message[] = [parsedComment502]

    let failFlakyCommentDoc = true
    const downloadToFile = vi.fn(async (target: string, loc: FileDownloadLocation) => {
      const doc = loc as unknown as { fileName?: string | null }
      if (doc.fileName === 'comment-flaky.pdf' && failFlakyCommentDoc) {
        throw new Error('MOCK_COMMENT_MEDIA_FAILURE')
      }
      await fs.writeFile(target, `bytes:${doc.fileName ?? 'file'}`)
    })

    const iterChatMembers = vi.fn(async function* () {
      yield { status: 'member', title: null, user: self }
    })

    const callMock = vi.fn(async (req: tl.messages.RawGetRepliesRequest) => {
      if (req._ === 'messages.getReplies' && req.msgId === 20) {
        return {
          _: 'messages.channelMessages',
          pts: 10,
          count: 2,
          messages: [rawComment502, rawComment501],
          topics: [],
          chats: [rawDiscussionChat],
          users: [rawCommenter],
        } as unknown as tl.messages.TypeMessages
      }
      return {
        _: 'messages.messages',
        messages: [],
        chats: [],
        users: [],
      } as unknown as tl.messages.TypeMessages
    })

    const mockClient = {
      getFullChat: vi.fn(async (id: number) => {
        if (id === channelId) {
          return {
            type: 'chat',
            id: channelId,
            title: 'Product Blog',
            username: 'prod_blog',
            usernames: [{ username: 'prod_blog', active: true }],
            chatType: 'channel',
            isForum: false,
            isArchived: false,
            isVerified: true,
            isCreator: false,
            isAdmin: false,
            hasContentProtection: false,
            membersCount: 8500,
            bio: 'Official blog',
            full: { _: 'channelFull' },
            linkedChat: {
              id: discussionId,
              title: 'Product Blog Discussion',
              username: 'prod_blog_chat',
            },
            migratedFrom: null,
            hasSignatures: true,
            fullPhoto: null,
            photo: null,
          } as unknown as FullChat
        }
        return {
          type: 'chat',
          id: discussionId,
          title: 'Product Blog Discussion',
          username: 'prod_blog_chat',
          usernames: [{ username: 'prod_blog_chat', active: true }],
          chatType: 'supergroup',
          isForum: false,
          isArchived: false,
          isVerified: false,
          isCreator: false,
          isAdmin: false,
          hasContentProtection: false,
          membersCount: 400,
          bio: 'Comments group',
          full: { _: 'channelFull' },
          linkedChat: { id: channelId, title: 'Product Blog', username: 'prod_blog' },
          migratedFrom: null,
          fullPhoto: null,
          photo: null,
        } as unknown as FullChat
      }),
      iterChatMembers,
      iterForumTopics: async function* () {},
      resolvePeer: vi.fn(async () => ({
        _: 'inputPeerChannel',
        channelId: 777111,
        accessHash: Long.ZERO,
      })),
      call: callMock,
      getHistory: vi.fn(async (id: number, params) => {
        if (id === channelId) return sliceHistory(channelPosts, params)
        if (id === discussionId) return sliceHistory(discussionHistoryMsgs, params)
        return Object.assign([], { next: undefined })
      }),
      getMessages: vi.fn(async (sourceChatId: number, ids: number[]) => {
        if (sourceChatId === discussionId && ids[0] === 502) {
          return [parsedComment502]
        }
        return [null]
      }),
      downloadToFile,
    } as unknown as TelegramClient

    // 1. channelComments: 'none'
    const noneOut = path.join(tempDir, 'chan-none')
    const noneRes = await exportChats(
      mockClient,
      self,
      [channelTarget],
      makeBaseExportOptions(noneOut, {
        formats: ['jsonl', 'json'],
        downloadMedia: true,
        downloadAvatars: false,
        channelComments: 'none',
      }),
    )
    expect(noneRes).toHaveLength(1)
    expect(path.dirname(noneRes[0]!.outputDir)).toBe(
      path.join(path.resolve(noneOut), 'channels'),
    )
    expect(callMock).not.toHaveBeenCalled()
    expect(iterChatMembers).not.toHaveBeenCalled() // non-admin channel skips members
    expect(noneRes[0]!.manifest.options.channelComments).toBe('none')
    expect(noneRes[0]!.stats.commentsCount).toBe(0)

    // 2. channelComments: 'inline' (with comment media + retryFailed patching inside msg.comments)
    const inlineOut = path.join(tempDir, 'chan-inline')
    const inlineRes = await exportChats(
      mockClient,
      self,
      [channelTarget],
      makeBaseExportOptions(inlineOut, {
        formats: ['jsonl', 'json', 'md', 'html'],
        downloadMedia: true,
        downloadAvatars: false,
        channelComments: 'inline',
      }),
    )
    expect(inlineRes).toHaveLength(1)
    expect(callMock).toHaveBeenCalledTimes(1) // only post #20 (post #19 has hasComments: false)
    expect(inlineRes[0]!.stats.commentsCount).toBe(2)
    expect(inlineRes[0]!.stats.mediaTotal).toBe(2)
    expect(inlineRes[0]!.stats.mediaDownloaded).toBe(1)
    expect(inlineRes[0]!.stats.mediaFailed).toBe(1)
    expect(inlineRes[0]!.manifest.failedMediaCount).toBe(1)

    const inlineDir = inlineRes[0]!.outputDir
    const inlineMsgs = await readMessagesJsonl(path.join(inlineDir, 'messages.jsonl'))
    const post20 = inlineMsgs.find((m) => m.id === 20)!
    expect(post20.comments?.map((c) => c.id)).toEqual([501, 502])
    expect(post20.comments?.[0]?.isComment).toBe(true)
    expect(post20.comments?.[0]?.parentPostId).toBe(20)
    expect(post20.comments?.[0]?.media?.downloadStatus).toBe('downloaded')
    expect(post20.comments?.[0]?.media?.localPath).toMatch(
      /^media\/documents\/cmt_msg_501_.*comment-ok\.pdf$/,
    )
    expect(post20.comments?.[1]?.media?.downloadStatus).toBe('failed')

    const inlineMd = await fs.readFile(path.join(inlineDir, 'export.md'), 'utf8')
    expect(inlineMd).toContain('#### Comments (2)')
    const inlineHtml = await fs.readFile(path.join(inlineDir, 'export.html'), 'utf8')
    expect(inlineHtml).toContain('comments-thread')

    // Retry failed comment media -> patches msg.comments[1].media inside messages.jsonl using cmt_msg_ prefix!
    failFlakyCommentDoc = false
    const retryInlineRes = await exportChats(
      mockClient,
      self,
      [channelTarget],
      makeBaseExportOptions(inlineOut, {
        formats: ['jsonl', 'json'],
        downloadMedia: true,
        downloadAvatars: false,
        channelComments: 'inline',
        retryFailed: true,
      }),
    )
    expect(retryInlineRes[0]!.manifest.failedMediaCount).toBe(0)
    expect(retryInlineRes[0]!.stats.mediaFailed).toBe(0)
    expect(retryInlineRes[0]!.stats.mediaDownloaded).toBe(2)
    const patchedInlineMsgs = await readMessagesJsonl(path.join(inlineDir, 'messages.jsonl'))
    const patchedPost20 = patchedInlineMsgs.find((m) => m.id === 20)!
    expect(patchedPost20.comments?.[1]?.media?.downloadStatus).toBe('downloaded')
    expect(patchedPost20.comments?.[1]?.media?.localPath).toMatch(
      /^media\/documents\/cmt_msg_502_.*comment-flaky\.pdf$/,
    )
    expect(patchedPost20.comments?.[1]?.media?.downloadError).toBeUndefined()

    // 3. channelComments: 'separate' auto-enqueues linked discussion group AND deduplicates if already queued
    callMock.mockClear()
    const sepOut = path.join(tempDir, 'chan-separate')
    const sepRes = await exportChats(
      mockClient,
      self,
      [channelTarget],
      makeBaseExportOptions(sepOut, {
        formats: ['jsonl'],
        downloadMedia: false,
        downloadAvatars: false,
        channelComments: 'separate',
      }),
    )
    expect(callMock).not.toHaveBeenCalled()
    expect(sepRes).toHaveLength(2)
    expect(sepRes.map((r) => r.chat.id)).toEqual([channelId, discussionId])
    expect(path.dirname(sepRes[0]!.outputDir)).toBe(
      path.join(path.resolve(sepOut), 'channels'),
    )
    expect(path.dirname(sepRes[1]!.outputDir)).toBe(
      path.join(path.resolve(sepOut), 'groups'),
    )

    // Passing BOTH channelTarget and discussionTarget in 'separate' mode does NOT duplicate the linked group
    const sepDedupOut = path.join(tempDir, 'chan-separate-dedup')
    const sepDedupRes = await exportChats(
      mockClient,
      self,
      [channelTarget, discussionTarget],
      makeBaseExportOptions(sepDedupOut, {
        formats: ['jsonl'],
        downloadMedia: false,
        downloadAvatars: false,
        channelComments: 'separate',
      }),
    )
    expect(sepDedupRes).toHaveLength(2)
    expect(sepDedupRes.map((r) => r.chat.id)).toEqual([channelId, discussionId])

    // 4. channelComments: 'both' fetches inline comments AND enqueues linked discussion group
    callMock.mockClear()
    const bothOut = path.join(tempDir, 'chan-both')
    const bothRes = await exportChats(
      mockClient,
      self,
      [channelTarget],
      makeBaseExportOptions(bothOut, {
        formats: ['jsonl'],
        downloadMedia: false,
        downloadAvatars: false,
        channelComments: 'both',
      }),
    )
    expect(bothRes).toHaveLength(2)
    expect(bothRes.map((r) => r.chat.id)).toEqual([channelId, discussionId])
    expect(callMock).toHaveBeenCalledTimes(1)
    expect(bothRes[0]!.stats.commentsCount).toBe(2)
    expect(bothRes[0]!.manifest.options.channelComments).toBe('both')
  })

  it('supports organizeByType: false (--flat) layout across multiple chat kinds', async () => {
    const self = makeSelfUser()
    const targets: DiscoveredChat[] = [
      makeDiscoveredForumGroup({
        id: 2099,
        title: 'Flat DM',
        kind: 'private',
        isForum: false,
        migratedFromChatId: null,
      }),
      makeDiscoveredForumGroup({
        id: -1008899,
        title: 'Flat Channel',
        kind: 'channel',
        isForum: false,
        isAdmin: false,
        isCreator: false,
        migratedFromChatId: null,
      }),
      makeDiscoveredForumGroup({
        id: -1007788,
        title: 'Flat Group',
        kind: 'supergroup',
        isForum: false,
        migratedFromChatId: null,
      }),
    ]

    const mockClient = {
      getFullUser: vi.fn(async (id: number) => ({
        type: 'user',
        id,
        firstName: 'Flat',
        lastName: 'DM',
        displayName: 'Flat DM',
        username: null,
        usernames: [],
        phoneNumber: null,
        bio: '',
        isSelf: false,
        isBot: false,
        isDeleted: false,
        isSupport: false,
        isVerified: false,
        isPremium: false,
        isBlocked: false,
        isArchived: false,
        personalChannel: null,
        fullPhoto: null,
        photo: null,
      })),
      getFullChat: vi.fn(async (id: number) => ({
        type: 'chat',
        id,
        title: id === -1008899 ? 'Flat Channel' : 'Flat Group',
        username: null,
        usernames: [],
        chatType: id === -1008899 ? 'channel' : 'supergroup',
        isForum: false,
        isArchived: false,
        isVerified: false,
        isCreator: false,
        isAdmin: false,
        hasContentProtection: false,
        membersCount: 10,
        bio: '',
        full: { _: 'channelFull' },
        linkedChat: null,
        migratedFrom: null,
        fullPhoto: null,
        photo: null,
      })),
      iterChatMembers: async function* () {},
      iterForumTopics: async function* () {},
      getHistory: vi.fn(async () => Object.assign([], { next: undefined })),
      getMessages: vi.fn().mockResolvedValue([]),
      downloadToFile: vi.fn(),
    } as unknown as TelegramClient

    const flatOut = path.join(tempDir, 'flat-exports')
    const results = await exportChats(
      mockClient,
      self,
      targets,
      makeBaseExportOptions(flatOut, {
        formats: ['jsonl'],
        downloadMedia: false,
        downloadAvatars: false,
        organizeByType: false,
      }),
    )

    expect(results).toHaveLength(3)
    const resolvedFlatOut = path.resolve(flatOut)
    for (const r of results) {
      expect(path.dirname(r.outputDir)).toBe(resolvedFlatOut)
      expect(r.manifest.options.organizeByType).toBe(false)
    }
    const entries = (await fs.readdir(resolvedFlatOut)).sort()
    expect(entries).toEqual([
      'Flat_Channel_-1008899',
      'Flat_DM_2099',
      'Flat_Group_-1007788',
    ])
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

  it('parseChatTypeFilters handles all kinds, aliases, comma lists, deduplication, and invalid input', () => {
    expect(parseChatTypeFilters('all')).toBeNull()
    expect(parseChatTypeFilters(' ALL ')).toBeNull()
    expect(parseChatTypeFilters('private, all')).toBeNull()

    for (const kind of ALL_CHAT_KINDS) {
      expect(parseChatTypeFilters(kind)).toEqual([kind])
    }

    expect(parseChatTypeFilters('groups')).toEqual([...GROUP_CHAT_KINDS])
    expect(parseChatTypeFilters('dms')).toEqual(['private', 'saved'])
    expect(parseChatTypeFilters('dm')).toEqual(['private', 'saved'])
    expect(parseChatTypeFilters('users')).toEqual(['private', 'saved', 'bot'])
    expect(parseChatTypeFilters('channels')).toEqual(['channel'])
    expect(parseChatTypeFilters('bots')).toEqual(['bot'])
    expect(parseChatTypeFilters('monoforums')).toEqual(['monoforum'])

    expect(parseChatTypeFilters('dms, bots, PRIVATE, channels, BOT')).toEqual([
      'private',
      'saved',
      'bot',
      'channel',
    ])

    expect(() => parseChatTypeFilters('')).toThrow()
    expect(() => parseChatTypeFilters('  ,  ')).toThrow()
    expect(() => parseChatTypeFilters('stories')).toThrow()
    expect(() => parseChatTypeFilters('private,invalid_kind')).toThrow()
  })

  it('parseChannelCommentsMode parses valid modes case-insensitively and rejects invalid values', () => {
    expect(parseChannelCommentsMode('none')).toBe('none')
    expect(parseChannelCommentsMode('inline')).toBe('inline')
    expect(parseChannelCommentsMode('separate')).toBe('separate')
    expect(parseChannelCommentsMode('both')).toBe('both')
    expect(parseChannelCommentsMode('  INLINE  ')).toBe('inline')

    expect(() => parseChannelCommentsMode('')).toThrow()
    expect(() => parseChannelCommentsMode('all')).toThrow()
    expect(() => parseChannelCommentsMode('embedded')).toThrow()
  })

  it('formatChatChoiceLabel, formatGroupChoiceLabel, formatBytes, and formatDuration produce clear human-readable labels', () => {
    expect(formatGroupChoiceLabel).toBe(formatChatChoiceLabel)

    const label = formatChatChoiceLabel(
      makeDiscoveredForumGroup({
        title: 'Engineering Team',
        username: 'eng_team',
        kind: 'forum',
        membersCount: 412,
        isArchived: true,
      }),
    )
    expect(label).toBe('[Forum] Engineering Team (@eng_team) · 412 members [Archived]')

    const singleMember = formatChatChoiceLabel(
      makeDiscoveredForumGroup({
        title: 'Solo Group',
        username: null,
        kind: 'group',
        membersCount: 1,
        isArchived: false,
      }),
    )
    expect(singleMember).toBe('[Group] Solo Group · 1 member')

    // Channel shows subscribers (singular & plural)
    expect(
      formatChatChoiceLabel(
        makeDiscoveredForumGroup({
          title: 'Tech News',
          username: 'tech_news',
          kind: 'channel',
          membersCount: 1200,
          isArchived: false,
        }),
      ),
    ).toBe('[Channel] Tech News (@tech_news) · 1,200 subscribers')
    expect(
      formatChatChoiceLabel(
        makeDiscoveredForumGroup({
          title: 'Tiny Channel',
          username: null,
          kind: 'channel',
          membersCount: 1,
          isArchived: false,
        }),
      ),
    ).toBe('[Channel] Tiny Channel · 1 subscriber')

    // Private DM with phone & deleted badge
    expect(
      formatChatChoiceLabel(
        makeDiscoveredForumGroup({
          title: 'Alice',
          username: 'alice_w',
          kind: 'private',
          membersCount: null,
          phoneNumber: '15551234567',
          isDeleted: true,
          isArchived: true,
        }),
      ),
    ).toBe('[Private] Alice (@alice_w) · +15551234567 [Deleted] [Archived]')

    // Bot
    expect(
      formatChatChoiceLabel(
        makeDiscoveredForumGroup({
          title: 'DeployBot',
          username: 'deploy_bot',
          kind: 'bot',
          membersCount: null,
          phoneNumber: null,
          isArchived: false,
        }),
      ),
    ).toBe('[Bot] DeployBot (@deploy_bot)')

    // Saved Messages omits username and defaults empty title
    expect(
      formatChatChoiceLabel(
        makeDiscoveredForumGroup({
          title: '',
          username: 'alex_owner',
          kind: 'saved',
          membersCount: null,
          isArchived: false,
        }),
      ),
    ).toBe('[Saved Messages] Saved Messages')

    // Monoforum
    expect(
      formatChatChoiceLabel(
        makeDiscoveredForumGroup({
          title: 'Channel Inbox',
          username: null,
          kind: 'monoforum',
          membersCount: 3,
          isArchived: false,
        }),
      ),
    ).toBe('[Channel DM] Channel Inbox · 3 members')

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

  it('prints version 1.1.0 via `node dist/cli.js --version`', async () => {
    const { stdout } = await execFileAsync(process.execPath, [cliPath, '--version'])
    expect(stdout.trim()).toBe(EXPORTER_VERSION)
    expect(stdout.trim()).toBe('1.1.0')
  })

  it('prints root help via `node dist/cli.js --help`', async () => {
    const { stdout } = await execFileAsync(process.execPath, [cliPath, '--help'])
    expect(stdout).toContain('tg-export')
    expect(stdout).toContain('login')
    expect(stdout).toContain('list')
    expect(stdout).toContain('export')
    expect(stdout).toContain('render')
    expect(stdout).toContain('logout')
  })

  it('prints list command help via `node dist/cli.js list --help`', async () => {
    const { stdout } = await execFileAsync(process.execPath, [
      cliPath,
      'list',
      '--help',
    ])
    expect(stdout).toContain('--type')
    expect(stdout).toContain('--no-archived')
    expect(stdout).toContain('--json')
  })

  it('prints export command help via `node dist/cli.js export --help`', async () => {
    const { stdout } = await execFileAsync(process.execPath, [
      cliPath,
      'export',
      '--help',
    ])
    expect(stdout).toContain('--chats')
    expect(stdout).toContain('--all')
    expect(stdout).toContain('--export-everything')
    expect(stdout).toContain('--all-groups')
    expect(stdout).toContain('--type')
    expect(stdout).toContain('--flat')
    expect(stdout).toContain('--channel-comments')
    expect(stdout).toContain('--format')
    expect(stdout).toContain('--max-media-size')
    expect(stdout).toContain('--takeout')
    expect(stdout).toContain('--retry-failed')
    expect(stdout).toContain('--full')
  })
})
