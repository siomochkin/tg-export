import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  tl,
  type Chat,
  type Dialog,
  type FullChat,
  type Message,
  type TelegramClient,
} from '@mtcute/node'
import {
  buildDiscoveredGroupsFromDialogs,
  classifyGroupChat,
  discoverGroups,
  fetchForumTopics,
  fetchFullGroupDetails,
  fetchGroupMembers,
} from '../src/telegram/groups.js'
import {
  iterChatHistorySafe,
  iterGroupWithMigratedHistory,
} from '../src/telegram/history.js'
import { openTakeoutSession } from '../src/telegram/takeout.js'
import type { DiscoveredGroup } from '../src/export/schema.js'

function makeMockChat(overrides: Record<string, unknown> = {}): Chat {
  return {
    type: 'chat',
    id: -1001000000001,
    title: 'Sample Supergroup',
    username: 'sample_sg',
    chatType: 'supergroup',
    isForum: false,
    isCreator: false,
    isAdmin: false,
    isMember: true,
    isVerified: false,
    isArchived: false,
    hasContentProtection: false,
    membersCount: 42,
    migratedToId: null,
    photo: null,
    ...overrides,
  } as unknown as Chat
}

function makeMockDialog(overrides: Record<string, unknown> = {}): Dialog {
  const peer = (overrides.peer ?? makeMockChat()) as Chat
  return {
    peer,
    isArchived: false,
    isPinned: false,
    unreadCount: 0,
    lastMessage: {
      date: new Date('2025-05-01T12:00:00Z'),
    },
    ...overrides,
  } as unknown as Dialog
}

function makeMockDiscoveredGroup(
  overrides: Partial<DiscoveredGroup> = {},
): DiscoveredGroup {
  return {
    id: -1001000000001,
    title: 'Engineering',
    username: 'eng_group',
    kind: 'supergroup',
    isForum: false,
    isArchived: false,
    isPinned: false,
    isCreator: false,
    isAdmin: true,
    isMember: true,
    hasContentProtection: false,
    membersCount: 100,
    unreadCount: 0,
    lastMessageDate: '2025-05-01T12:00:00.000Z',
    linkedChatId: null,
    linkedChatTitle: null,
    migratedFromChatId: null,
    migratedToChatId: null,
    hasPhoto: true,
    ...overrides,
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('classifyGroupChat', () => {
  it('classifies basic group, supergroup, forum supergroup, and gigagroup', () => {
    expect(classifyGroupChat(makeMockChat({ chatType: 'group' }))).toBe('group')
    expect(
      classifyGroupChat(makeMockChat({ chatType: 'supergroup', isForum: false })),
    ).toBe('supergroup')
    expect(
      classifyGroupChat(makeMockChat({ chatType: 'supergroup', isForum: true })),
    ).toBe('forum')
    expect(classifyGroupChat(makeMockChat({ chatType: 'gigagroup' }))).toBe(
      'gigagroup',
    )
  })

  it('returns null for broadcast channels, monoforums, communities, and non-chat peers', () => {
    expect(classifyGroupChat(makeMockChat({ chatType: 'channel' }))).toBeNull()
    expect(classifyGroupChat(makeMockChat({ chatType: 'monoforum' }))).toBeNull()
    expect(classifyGroupChat(makeMockChat({ chatType: 'community' }))).toBeNull()
    expect(
      classifyGroupChat({ type: 'user', id: 123 } as unknown as Chat),
    ).toBeNull()
    expect(classifyGroupChat(null as unknown as Chat)).toBeNull()
  })
})

describe('buildDiscoveredGroupsFromDialogs', () => {
  it('filters main vs archived dialogs and excludes channels and users', () => {
    const dialogs: Dialog[] = [
      makeMockDialog({
        peer: { type: 'user', id: 10, firstName: 'Alice' },
      }),
      makeMockDialog({
        peer: makeMockChat({ id: -1001, title: 'Broadcast News', chatType: 'channel' }),
      }),
      makeMockDialog({
        peer: makeMockChat({ id: -1002, title: 'Active Group', chatType: 'group' }),
        isArchived: false,
        lastMessage: { date: new Date('2025-05-02T10:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({
          id: -1003,
          title: 'Archived Forum',
          chatType: 'supergroup',
          isForum: true,
        }),
        isArchived: true,
        lastMessage: { date: new Date('2025-05-03T10:00:00Z') },
      }),
    ]

    const all = buildDiscoveredGroupsFromDialogs(dialogs, { includeArchived: true })
    expect(all.map((g) => g.id)).toEqual([-1003, -1002])
    expect(all[0]?.kind).toBe('forum')
    expect(all[0]?.isArchived).toBe(true)

    const mainOnly = buildDiscoveredGroupsFromDialogs(dialogs, {
      includeArchived: false,
    })
    expect(mainOnly.map((g) => g.id)).toEqual([-1002])
    expect(mainOnly[0]?.isArchived).toBe(false)
  })

  it('excludes migrated basic-group stubs and annotates migratedFromChatId on the target supergroup', () => {
    const targetId = -100999888777
    const basicStubId = -444555

    const dialogs: Dialog[] = [
      makeMockDialog({
        peer: makeMockChat({
          id: basicStubId,
          title: 'Old Basic Group',
          chatType: 'group',
          migratedToId: targetId,
        }),
        // Even if the stub is archived and includeArchived is false, the first pass records migration
        isArchived: true,
        lastMessage: { date: new Date('2024-01-01T00:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({
          id: targetId,
          title: 'Upgraded Supergroup',
          chatType: 'supergroup',
          isForum: true,
          photo: { big: { uniqueFileId: 'chat_pic' } },
        }),
        isArchived: false,
        lastMessage: { date: new Date('2025-05-05T08:00:00Z') },
      }),
    ]

    const result = buildDiscoveredGroupsFromDialogs(dialogs, {
      includeArchived: false,
    })
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      id: targetId,
      title: 'Upgraded Supergroup',
      kind: 'forum',
      migratedFromChatId: basicStubId,
      migratedToChatId: null,
      hasPhoto: true,
    })
  })

  it('sorts pinned groups first, then by lastMessageDate descending, and merges duplicate dialogs', () => {
    const dialogs: Dialog[] = [
      makeMockDialog({
        peer: makeMockChat({ id: -10, title: 'Unpinned Newest' }),
        isPinned: false,
        lastMessage: { date: new Date('2025-06-01T12:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({ id: -20, title: 'Pinned Older' }),
        isPinned: true,
        lastMessage: { date: new Date('2025-01-01T12:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({ id: -30, title: 'Pinned Newer' }),
        isPinned: true,
        lastMessage: { date: new Date('2025-03-01T12:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({ id: -40, title: 'Unpinned No Date' }),
        isPinned: false,
        lastMessage: null,
      }),
      // Duplicate entry for id -10 with newer timestamp and pinned flag
      makeMockDialog({
        peer: makeMockChat({ id: -10, title: 'Unpinned Newest' }),
        isPinned: true,
        lastMessage: { date: new Date('2025-06-10T12:00:00Z') },
      }),
    ]

    const result = buildDiscoveredGroupsFromDialogs(dialogs)
    expect(result.map((g) => g.id)).toEqual([-10, -30, -20, -40])
    expect(result[0]?.isPinned).toBe(true)
    expect(result[0]?.lastMessageDate).toBe('2025-06-10T12:00:00.000Z')
  })
})

describe('discoverGroups', () => {
  it('iterates dialogs with archived option and filters by typeFilter', async () => {
    const iterCalls: Array<Record<string, unknown>> = []
    const dialogs: Dialog[] = [
      makeMockDialog({
        peer: makeMockChat({ id: -101, title: 'Basic', chatType: 'group' }),
        lastMessage: { date: new Date('2025-05-01T00:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({
          id: -102,
          title: 'Forum',
          chatType: 'supergroup',
          isForum: true,
        }),
        lastMessage: { date: new Date('2025-05-02T00:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({
          id: -103,
          title: 'Giga',
          chatType: 'gigagroup',
        }),
        isArchived: true,
        lastMessage: { date: new Date('2025-05-03T00:00:00Z') },
      }),
    ]

    const mockClient = {
      iterDialogs: (params: Record<string, unknown>) => {
        iterCalls.push(params)
        return (async function* () {
          for (const d of dialogs) yield d
        })()
      },
    } as unknown as TelegramClient

    const forumsOnly = await discoverGroups(mockClient, {
      includeArchived: false,
      typeFilter: 'forum',
    })
    expect(iterCalls[0]).toEqual({ archived: 'exclude' })
    expect(forumsOnly.map((g) => g.id)).toEqual([-102])

    const allGroups = await discoverGroups(mockClient, {
      includeArchived: true,
      typeFilter: 'all',
    })
    expect(iterCalls[1]).toEqual({ archived: 'keep' })
    expect(allGroups.map((g) => g.id)).toEqual([-103, -102, -101])
  })

  it('aborts cleanly when abortSignal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const mockClient = {
      iterDialogs: async function* () {
        yield makeMockDialog()
      },
    } as unknown as TelegramClient

    await expect(
      discoverGroups(mockClient, { abortSignal: controller.signal }),
    ).rejects.toThrow('Aborted')
  })
})

describe('fetchFullGroupDetails', () => {
  it('normalizes positive migratedFrom.chatId, resolves usernames, linkedChat, bio, and prefers fullPhoto', async () => {
    const group = makeMockDiscoveredGroup({
      id: -100222333444,
      title: 'Fallback Title',
      username: 'old_name',
      membersCount: 50,
    })

    const fullPhotoObj = { uniqueFileId: 'full_photo_uid', fileId: 'f1' }
    const fullChat = {
      type: 'chat',
      id: -100222333444,
      title: 'Full Group Title',
      username: 'primary_handle',
      usernames: [
        { username: 'primary_handle', active: true },
        { username: 'alt_handle', active: true },
        { username: 'inactive_handle', active: false },
      ],
      chatType: 'supergroup',
      isForum: true,
      isArchived: false,
      isVerified: true,
      isCreator: true,
      isAdmin: true,
      hasContentProtection: true,
      membersCount: 312,
      bio: 'Team engineering chat',
      full: { _: 'channelFull' },
      linkedChat: {
        id: -100999111,
        title: 'Linked Announcements',
        username: 'announcements',
      },
      migratedFrom: {
        chatId: 777888, // positive raw basic group ID
        msgId: 120,
      },
      peers: {
        chat: (id: number) =>
          id === 777888 ? { _: 'chat', id: 777888, title: 'Legacy Basic Group' } : null,
      },
      fullPhoto: fullPhotoObj,
      photo: { big: { uniqueFileId: 'fallback_big_uid' } },
    } as unknown as FullChat

    const mockClient = {
      getFullChat: vi.fn().mockResolvedValue(fullChat),
    } as unknown as TelegramClient

    const details = await fetchFullGroupDetails(mockClient, group)
    expect(details.fullChat).toBe(fullChat)
    expect(details.avatarLocation).toBe(fullPhotoObj)
    expect(details.avatarUniqueId).toBe('full_photo_uid')
    expect(details.chat).toEqual({
      id: -100222333444,
      title: 'Full Group Title',
      username: 'primary_handle',
      usernames: ['primary_handle', 'alt_handle'],
      kind: 'forum',
      isForum: true,
      isArchived: false,
      isVerified: true,
      isCreator: true,
      isAdmin: true,
      hasContentProtection: true,
      membersCount: 312,
      description: 'Team engineering chat',
      linkedChat: {
        id: -100999111,
        title: 'Linked Announcements',
        username: 'announcements',
      },
      migratedFrom: {
        chatId: -777888,
        maxMessageId: 120,
        title: 'Legacy Basic Group',
      },
      avatarPath: null,
    })
  })

  it('falls back to photo.big and extracts chatFull participant count', async () => {
    const group = makeMockDiscoveredGroup({
      id: -555,
      kind: 'group',
      membersCount: 2,
    })
    const bigPhoto = { uniqueFileId: 'big_photo_uid' }
    const fullChat = {
      type: 'chat',
      id: -555,
      title: 'Small Basic Group',
      username: null,
      usernames: [],
      chatType: 'group',
      isForum: false,
      isArchived: false,
      isVerified: false,
      isCreator: false,
      isAdmin: false,
      hasContentProtection: false,
      bio: '',
      full: {
        _: 'chatFull',
        participants: {
          _: 'chatParticipants',
          participants: [{}, {}, {}, {}],
        },
      },
      linkedChat: null,
      migratedFrom: null,
      fullPhoto: null,
      photo: { big: bigPhoto },
    } as unknown as FullChat

    const mockClient = {
      getFullChat: vi.fn().mockResolvedValue(fullChat),
    } as unknown as TelegramClient

    const details = await fetchFullGroupDetails(mockClient, group)
    expect(details.chat.membersCount).toBe(4)
    expect(details.chat.description).toBeNull()
    expect(details.avatarLocation).toBe(bigPhoto)
    expect(details.avatarUniqueId).toBe('big_photo_uid')
  })

  it('gracefully falls back to DiscoveredGroup info when getFullChat fails', async () => {
    const group = makeMockDiscoveredGroup({
      id: -100777,
      title: 'Private Group',
      username: 'priv_grp',
      migratedFromChatId: 12345,
      linkedChatId: -100888,
      linkedChatTitle: 'Linked Channel',
    })

    const mockClient = {
      getFullChat: vi.fn().mockRejectedValue(new Error('CHANNEL_PRIVATE')),
    } as unknown as TelegramClient

    const details = await fetchFullGroupDetails(mockClient, group)
    expect(details.fullChat).toBeNull()
    expect(details.avatarLocation).toBeNull()
    expect(details.avatarUniqueId).toBeNull()
    expect(details.chat).toMatchObject({
      id: -100777,
      title: 'Private Group',
      username: 'priv_grp',
      usernames: ['priv_grp'],
      linkedChat: {
        id: -100888,
        title: 'Linked Channel',
        username: null,
      },
      migratedFrom: {
        chatId: -12345,
        maxMessageId: 0,
        title: null,
      },
    })
  })
})

describe('fetchForumTopics', () => {
  it('fetches forum topics, marks id=1 as General, and sorts General -> pinned -> id asc', async () => {
    const rawTopics = [
      {
        id: 25,
        title: 'Random',
        isClosed: true,
        isPinned: false,
        iconColor: 0x6fb9f0,
        iconCustomEmoji: 555666777n,
        date: new Date('2025-02-01T00:00:00Z'),
        creator: { id: 1001 },
      },
      {
        id: 10,
        title: 'Announcements',
        isClosed: false,
        isPinned: true,
        iconColor: 0xffd67e,
        iconCustomEmoji: null,
        date: new Date('2025-01-15T00:00:00Z'),
        creator: { id: 1002 },
      },
      {
        id: 1,
        title: '',
        isClosed: false,
        isPinned: false,
        iconColor: null,
        iconCustomEmoji: null,
        date: new Date('2025-01-01T00:00:00Z'),
        raw: { fromId: { _: 'peerUser', userId: 1003 } },
        get creator() {
          throw new Error('peer missing')
        },
      },
    ]

    const mockClient = {
      iterForumTopics: async function* () {
        for (const t of rawTopics) yield t
      },
    } as unknown as TelegramClient

    const topics = await fetchForumTopics(mockClient, -1001234)
    expect(topics.map((t) => t.id)).toEqual([1, 10, 25])
    expect(topics[0]).toEqual({
      id: 1,
      title: 'General',
      isGeneral: true,
      isClosed: false,
      isPinned: false,
      iconColor: null,
      iconCustomEmojiId: null,
      createdAt: '2025-01-01T00:00:00.000Z',
      creatorId: 1003,
    })
    expect(topics[1]?.isPinned).toBe(true)
    expect(topics[1]?.isGeneral).toBe(false)
    expect(topics[2]?.iconCustomEmojiId).toBe('555666777')
    expect(topics[2]?.isClosed).toBe(true)
  })

  it('gracefully returns [] when chat is not a forum or RPC fails', async () => {
    const mockClient = {
      iterForumTopics: async function* () {
        throw new Error('CHANNEL_FORUM_MISSING')
      },
    } as unknown as TelegramClient

    const topics = await fetchForumTopics(mockClient, -1001234)
    expect(topics).toEqual([])
  })
})

describe('fetchGroupMembers', () => {
  it('collects members with status, title, self flag, and avatars', async () => {
    const avatarLoc = { uniqueFileId: 'u1_av' }
    const members = [
      {
        status: 'creator',
        title: 'Founder',
        user: {
          type: 'user',
          id: 42,
          firstName: 'Owner',
          lastName: 'User',
          displayName: 'Owner User',
          username: 'owner',
          phoneNumber: null,
          isSelf: false,
          isBot: false,
          isDeleted: false,
          isVerified: false,
          isPremium: true,
          photo: { big: avatarLoc },
        },
      },
      {
        status: 'member',
        title: null,
        user: {
          type: 'user',
          id: 99,
          firstName: 'Bob',
          lastName: null,
          displayName: 'Bob',
          username: 'bob',
          phoneNumber: null,
          isSelf: false,
          isBot: false,
          isDeleted: false,
          isVerified: false,
          isPremium: false,
          photo: null,
        },
      },
    ]

    const mockClient = {
      iterChatMembers: async function* () {
        for (const m of members) yield m
      },
    } as unknown as TelegramClient

    const res = await fetchGroupMembers(mockClient, -1001234, 42)
    expect(res).toHaveLength(2)
    expect(res[0]?.sender).toMatchObject({
      id: 42,
      key: 'user:42',
      isSelf: true,
      memberStatus: 'creator',
      memberTitle: 'Founder',
    })
    expect(res[0]?.avatarLocation).toBe(avatarLoc)
    expect(res[0]?.avatarUniqueId).toBe('u1_av')
    expect(res[1]?.sender).toMatchObject({
      id: 99,
      isSelf: false,
      memberStatus: 'member',
      memberTitle: null,
    })
  })

  it('emits onWarning and returns partial results gracefully on CHAT_ADMIN_REQUIRED', async () => {
    const warnings: string[] = []
    const rpcErr = new tl.RpcError(400, 'CHAT_ADMIN_REQUIRED')

    const mockClient = {
      iterChatMembers: async function* () {
        yield {
          status: 'admin',
          title: 'Mod',
          user: {
            type: 'user',
            id: 7,
            firstName: 'Alice',
            lastName: null,
            displayName: 'Alice',
            username: 'alice',
            photo: null,
          },
        }
        throw rpcErr
      },
    } as unknown as TelegramClient

    const res = await fetchGroupMembers(mockClient, -100999, 1, {
      onWarning: (msg) => warnings.push(msg),
    })

    expect(res).toHaveLength(1)
    expect(res[0]?.sender.id).toBe(7)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('CHAT_ADMIN_REQUIRED')
  })
})

describe('history & takeout helpers', () => {
  it('iterChatHistorySafe paginates newest-to-oldest and honors fromDate / toDate bounds', async () => {
    const allMsgs = [
      { id: 5, date: new Date('2025-05-05T00:00:00Z') }, // > toDate -> skipped
      { id: 4, date: new Date('2025-05-04T00:00:00Z') }, // included
      { id: 3, date: new Date('2025-05-03T00:00:00Z') }, // included
      { id: 2, date: new Date('2025-05-02T00:00:00Z') }, // < fromDate -> stop
      { id: 1, date: new Date('2025-05-01T00:00:00Z') },
    ] as unknown as Message[]

    const getHistory = vi.fn(
      async (_chatId: number, params: { limit: number; offset?: { id: number } }) => {
        const offsetId = params.offset?.id ?? 0
        const filtered = offsetId
          ? allMsgs.filter((m) => m.id < offsetId)
          : allMsgs
        const page = filtered.slice(0, params.limit)
        const last = page[page.length - 1]
        return Object.assign([...page], {
          next: last
            ? { id: last.id, date: Math.floor(last.date.getTime() / 1000) }
            : undefined,
        })
      },
    )

    const mockClient = { getHistory } as unknown as TelegramClient
    const collected: number[] = []
    for await (const msg of iterChatHistorySafe(mockClient, -1001, {
      chunkSize: 2,
      fromDate: new Date('2025-05-03T00:00:00Z'),
      toDate: new Date('2025-05-04T23:59:59Z'),
    })) {
      collected.push(msg.id)
    }

    expect(collected).toEqual([4, 3])
    expect(getHistory).toHaveBeenCalledTimes(2)
  })

  it('iterChatHistorySafe initializes offset { id: maxId, date: 0 } when maxId > 0', async () => {
    const getHistory = vi.fn(async () =>
      Object.assign(
        [{ id: 49, date: new Date('2025-05-01T00:00:00Z') }] as unknown as Message[],
        { next: undefined },
      ),
    )
    const mockClient = { getHistory } as unknown as TelegramClient

    const ids: number[] = []
    for await (const msg of iterChatHistorySafe(mockClient, -1001, { maxId: 50 })) {
      ids.push(msg.id)
    }

    expect(ids).toEqual([49])
    expect(getHistory).toHaveBeenCalledWith(
      -1001,
      expect.objectContaining({
        offset: { id: 50, date: 0 },
        maxId: 50,
      }),
    )
  })

  it('iterGroupWithMigratedHistory stitches migrated history and warns gracefully if inaccessible', async () => {
    const phases: string[] = []
    const warnings: string[] = []

    const mockClient = {
      getHistory: vi.fn(async (chatId: number) => {
        if (chatId === -10010) {
          return Object.assign(
            [{ id: 2, date: new Date('2025-05-02T00:00:00Z') }] as unknown as Message[],
            { next: undefined },
          )
        }
        throw new tl.RpcError(400, 'CHAT_ID_INVALID')
      }),
    } as unknown as TelegramClient

    const items = []
    for await (const item of iterGroupWithMigratedHistory(
      mockClient,
      -10010,
      { chatId: 500, maxMessageId: 10 },
      {
        onPhaseChange: (p) => phases.push(p),
        onWarning: (w) => warnings.push(w),
      },
    )) {
      items.push(item)
    }

    expect(phases).toEqual(['messages', 'migrated_messages'])
    expect(items).toHaveLength(1)
    expect(items[0]?.isFromMigratedGroup).toBe(false)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('-500')
    expect(warnings[0]).toContain('CHAT_ID_INVALID')
  })

  it('openTakeoutSession returns inactive handle when disabled and falls back gracefully on TAKEOUT_INIT_DELAY', async () => {
    const warnings: string[] = []
    const mockClient = {
      initTakeoutSession: vi
        .fn()
        .mockRejectedValue(new tl.RpcError(420, 'TAKEOUT_INIT_DELAY_3600')),
    } as unknown as TelegramClient

    const disabled = await openTakeoutSession(mockClient, { enabled: false })
    expect(disabled.active).toBe(false)
    expect(disabled.client).toBe(mockClient)
    expect(disabled.fallbackReason).toBeNull()
    await disabled.finish()

    const fallback = await openTakeoutSession(mockClient, {
      enabled: true,
      onWarning: (m) => warnings.push(m),
    })
    expect(fallback.active).toBe(false)
    expect(fallback.client).toBe(mockClient)
    expect(fallback.fallbackReason).toContain('TAKEOUT_INIT_DELAY_3600')
    expect(warnings).toHaveLength(1)
    await fallback.finish()
  })
})
