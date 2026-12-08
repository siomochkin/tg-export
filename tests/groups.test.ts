import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Long,
  getMarkedPeerId,
  tl,
  type Chat,
  type Dialog,
  type FullChat,
  type FullUser,
  type ITelegramClient,
  type Message,
  type Peer,
  type TelegramClient,
  type User,
} from '@mtcute/node'
import {
  buildDiscoveredChatsFromDialogs,
  buildDiscoveredGroupsFromDialogs,
  classifyGroupChat,
  classifyPeer,
  discoverChats,
  discoverGroups,
  fetchForumTopics,
  fetchFullChatDetails,
  fetchFullGroupDetails,
  fetchGroupMembers,
  resolveChatOutsideDialogs,
} from '../src/telegram/groups.js'
import {
  iterChannelPostCommentsSafe,
  iterChatHistorySafe,
  iterGroupWithMigratedHistory,
} from '../src/telegram/history.js'
import { openTakeoutSession } from '../src/telegram/takeout.js'
import type { DiscoveredChat, DiscoveredGroup } from '../src/export/schema.js'

function makeMockUser(overrides: Record<string, unknown> = {}): User {
  return {
    type: 'user',
    id: 5001,
    firstName: 'Alice',
    lastName: 'Wonder',
    displayName: 'Alice Wonder',
    username: 'alice_w',
    phoneNumber: '+15551112222',
    isSelf: false,
    isBot: false,
    isDeleted: false,
    isVerified: false,
    isSupport: false,
    isPremium: false,
    photo: null,
    ...overrides,
  } as unknown as User
}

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
    monoforumLinkedChatId: null,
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

describe('classifyPeer', () => {
  it('classifies all 9 Telegram ChatKinds accurately', () => {
    // 1. private
    expect(classifyPeer(makeMockUser({ id: 101, isSelf: false, isBot: false }))).toBe(
      'private',
    )
    // 2. saved (via peer.isSelf and via selfId parameter)
    expect(classifyPeer(makeMockUser({ id: 100, isSelf: true }))).toBe('saved')
    expect(classifyPeer(makeMockUser({ id: 100, isSelf: false }), 100)).toBe('saved')
    // 3. bot
    expect(classifyPeer(makeMockUser({ id: 200, isBot: true }))).toBe('bot')
    // 4. channel
    expect(classifyPeer(makeMockChat({ chatType: 'channel' }))).toBe('channel')
    // 5. monoforum
    expect(classifyPeer(makeMockChat({ chatType: 'monoforum' }))).toBe('monoforum')
    // 6. group
    expect(classifyPeer(makeMockChat({ chatType: 'group' }))).toBe('group')
    // 7. supergroup
    expect(
      classifyPeer(makeMockChat({ chatType: 'supergroup', isForum: false })),
    ).toBe('supergroup')
    // 8. forum
    expect(
      classifyPeer(makeMockChat({ chatType: 'supergroup', isForum: true })),
    ).toBe('forum')
    // 9. gigagroup
    expect(classifyPeer(makeMockChat({ chatType: 'gigagroup' }))).toBe('gigagroup')
  })

  it('returns null for community chats and null/unknown peers', () => {
    expect(classifyPeer(makeMockChat({ chatType: 'community' }))).toBeNull()
    expect(
      classifyPeer(makeMockChat({ chatType: 'unknown_future_type' })),
    ).toBeNull()
    expect(classifyPeer(null as unknown as Peer)).toBeNull()
    expect(classifyPeer({ type: 'other', id: 1 } as unknown as Peer)).toBeNull()
  })
})

describe('buildDiscoveredChatsFromDialogs', () => {
  it('discovers all 9 chat kinds, names Saved Messages properly, deduplicates migrated stubs, filters kinds & archived, and sorts', () => {
    const targetSgId = -1009000001
    const migratedStubId = -440011

    const dialogs: Dialog[] = [
      makeMockDialog({
        peer: makeMockUser({
          id: 1000,
          firstName: 'Alex',
          lastName: 'Owner',
          displayName: 'Alex Owner',
          isSelf: false,
          phoneNumber: '+15550000000',
          photo: { big: { uniqueFileId: 'self_pic' } },
        }),
        isPinned: true,
        lastMessage: { date: new Date('2025-06-10T10:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockUser({
          id: 2001,
          displayName: 'Alice Friend',
          username: 'alice_f',
          phoneNumber: '+15552223333',
          isVerified: true,
        }),
        isPinned: false,
        lastMessage: { date: new Date('2025-06-09T10:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockUser({
          id: 3001,
          displayName: 'DeployBot',
          username: 'deploy_bot',
          isBot: true,
          isSupport: false,
        }),
        isArchived: true,
        lastMessage: { date: new Date('2025-06-08T10:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({
          id: -1007001,
          title: 'Tech Announcements',
          username: 'tech_ann',
          chatType: 'channel',
          membersCount: 15000,
          isVerified: true,
          monoforumLinkedChatId: 7002, // bare positive monoforum ID on channel must NOT leak into linkedChatId
        }),
        isPinned: true,
        lastMessage: { date: new Date('2025-06-07T10:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({
          id: -1007002,
          title: 'Tech Announcements DMs',
          chatType: 'monoforum',
          monoforumLinkedChatId: 7001, // bare positive channel ID must be converted to marked -100<id>
        }),
        lastMessage: { date: new Date('2025-06-06T10:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({
          id: migratedStubId,
          title: 'Old Basic Stub',
          chatType: 'group',
          migratedToId: targetSgId,
        }),
        isArchived: true,
        lastMessage: { date: new Date('2024-01-01T00:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({
          id: targetSgId,
          title: 'Core Forum',
          chatType: 'supergroup',
          isForum: true,
        }),
        lastMessage: { date: new Date('2025-06-05T10:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({
          id: -5551,
          title: 'Small Basic Group',
          chatType: 'group',
        }),
        lastMessage: { date: new Date('2025-06-04T10:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({
          id: -1007003,
          title: 'Mega Community Chat',
          chatType: 'gigagroup',
        }),
        lastMessage: { date: new Date('2025-06-03T10:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({
          id: -1007004,
          title: 'Unsupported Community',
          chatType: 'community',
        }),
        lastMessage: { date: new Date('2025-06-11T10:00:00Z') },
      }),
    ]

    const all = buildDiscoveredChatsFromDialogs(dialogs, {
      selfId: 1000,
      includeArchived: true,
    })

    // Community & migrated basic stub excluded -> 8 chats remaining
    expect(all.map((c) => c.id)).toEqual([
      1000, // pinned, newest (2025-06-10)
      -1007001, // pinned (2025-06-07)
      2001, // unpinned 06-09
      3001, // unpinned 06-08 (archived)
      -1007002, // unpinned 06-06
      targetSgId, // unpinned 06-05
      -5551, // unpinned 06-04
      -1007003, // unpinned 06-03
    ])

    // Saved Messages verification
    const saved = all.find((c) => c.id === 1000)
    expect(saved).toMatchObject({
      kind: 'saved',
      title: 'Saved Messages',
      isSelf: true,
      hasPhoto: true,
      phoneNumber: '+15550000000',
    })

    // Private DM & Bot & Monoforum & Migrated target checks
    expect(all.find((c) => c.id === 2001)).toMatchObject({
      kind: 'private',
      title: 'Alice Friend',
      phoneNumber: '+15552223333',
      isVerified: true,
    })
    expect(all.find((c) => c.id === 3001)).toMatchObject({
      kind: 'bot',
      isBot: true,
      isArchived: true,
    })
    expect(all.find((c) => c.id === -1007001)).toMatchObject({
      kind: 'channel',
      linkedChatId: null,
    })
    expect(all.find((c) => c.id === -1007002)).toMatchObject({
      kind: 'monoforum',
      linkedChatId: getMarkedPeerId(7001, 'channel'),
    })
    expect(all.find((c) => c.id === targetSgId)?.migratedFromChatId).toBe(
      migratedStubId,
    )

    // Exclude archived -> drops bot (3001) while keeping migratedFromChatId on targetSgId
    const noArchived = buildDiscoveredChatsFromDialogs(dialogs, {
      selfId: 1000,
      includeArchived: false,
    })
    expect(noArchived.some((c) => c.id === 3001)).toBe(false)
    expect(noArchived.find((c) => c.id === targetSgId)?.migratedFromChatId).toBe(
      migratedStubId,
    )

    // Kinds filter
    const dmsAndChannels = buildDiscoveredChatsFromDialogs(dialogs, {
      selfId: 1000,
      kinds: ['private', 'saved', 'channel'],
    })
    expect(dmsAndChannels.map((c) => c.kind)).toEqual(['saved', 'channel', 'private'])
  })

  it('falls back gracefully for deleted/nameless user titles', () => {
    const dialogs: Dialog[] = [
      makeMockDialog({
        peer: makeMockUser({
          id: 9001,
          displayName: '',
          firstName: '',
          lastName: '',
          isDeleted: true,
        }),
      }),
      makeMockDialog({
        peer: makeMockUser({
          id: 9002,
          displayName: '',
          firstName: '',
          lastName: '',
          isDeleted: false,
        }),
      }),
    ]
    const chats = buildDiscoveredChatsFromDialogs(dialogs)
    expect(chats.find((c) => c.id === 9001)?.title).toBe('Deleted Account')
    expect(chats.find((c) => c.id === 9002)?.title).toBe('User 9002')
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
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('discoverChats', () => {
  it('filters by kinds and typeFilter (including intersection) and passes selfId', async () => {
    const iterCalls: Array<Record<string, unknown>> = []
    const dialogs: Dialog[] = [
      makeMockDialog({
        peer: makeMockUser({ id: 1000, displayName: 'Me', isSelf: false }),
        lastMessage: { date: new Date('2025-06-05T00:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockUser({ id: 2001, displayName: 'Alice' }),
        lastMessage: { date: new Date('2025-06-04T00:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockUser({ id: 3001, displayName: 'Bot', isBot: true }),
        lastMessage: { date: new Date('2025-06-03T00:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({ id: -1001, title: 'News', chatType: 'channel' }),
        lastMessage: { date: new Date('2025-06-02T00:00:00Z') },
      }),
      makeMockDialog({
        peer: makeMockChat({ id: -1002, title: 'Team', chatType: 'supergroup' }),
        lastMessage: { date: new Date('2025-06-01T00:00:00Z') },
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

    // All kinds when kinds omitted
    const all = await discoverChats(mockClient, { selfId: 1000 })
    expect(all.map((c) => c.kind)).toEqual([
      'saved',
      'private',
      'bot',
      'channel',
      'supergroup',
    ])
    expect(iterCalls[0]).toEqual({ archived: 'keep' })

    // kinds filter
    const usersOnly = await discoverChats(mockClient, {
      selfId: 1000,
      kinds: ['private', 'saved', 'bot'],
      includeArchived: false,
    })
    expect(iterCalls[1]).toEqual({ archived: 'exclude' })
    expect(usersOnly.map((c) => c.kind)).toEqual(['saved', 'private', 'bot'])

    // typeFilter alone
    const channelsOnly = await discoverChats(mockClient, {
      selfId: 1000,
      typeFilter: 'channel',
    })
    expect(channelsOnly.map((c) => c.id)).toEqual([-1001])

    // Intersection of kinds + typeFilter (bot is in kinds -> kept; channel not in kinds -> empty)
    const botMatch = await discoverChats(mockClient, {
      selfId: 1000,
      kinds: ['private', 'bot'],
      typeFilter: 'bot',
    })
    expect(botMatch.map((c) => c.id)).toEqual([3001])

    const emptyIntersection = await discoverChats(mockClient, {
      selfId: 1000,
      kinds: ['private', 'bot'],
      typeFilter: 'channel',
    })
    expect(emptyIntersection).toEqual([])
  })
})

describe('resolveChatOutsideDialogs', () => {
  it('resolves me/self, @username, t.me/username, +phone, and numeric IDs with isResolvedOutsideDialogs=true', async () => {
    const selfUser = makeMockUser({ id: 1000, isSelf: true, displayName: 'Owner' })
    const chanPeer = makeMockChat({
      id: -1009911,
      title: 'Public Channel',
      username: 'pub_chan',
      chatType: 'channel',
    })
    const botPeer = makeMockUser({
      id: 777000,
      displayName: 'HelperBot',
      username: 'helper_bot',
      isBot: true,
    })
    const phonePeer = makeMockUser({
      id: 4455,
      displayName: 'Phone Contact',
      phoneNumber: '+15551234567',
    })
    const groupPeer = makeMockChat({
      id: -100555444,
      title: 'Private Group',
      chatType: 'supergroup',
    })
    const phoneInputPeer = { _: 'inputPeerUser', userId: 4455, accessHash: Long.ZERO }

    const getPeer = vi.fn(async (target: unknown) => {
      if (target === 'self') return selfUser
      if (target === 'pub_chan') return chanPeer
      if (target === 'helper_bot') return botPeer
      if (target === phoneInputPeer || target === '+15551234567') return phonePeer
      if (target === -100555444) return groupPeer
      throw new tl.RpcError(400, 'USERNAME_NOT_OCCUPIED')
    })
    const resolvePhoneNumber = vi.fn(async (phone: string) => {
      if (phone === '+15551234567') return phoneInputPeer
      throw new tl.RpcError(400, 'PHONE_NOT_OCCUPIED')
    })

    const mockClient = { getPeer, resolvePhoneNumber } as unknown as TelegramClient

    // 'me' and 'SELF'
    const meRes = await resolveChatOutsideDialogs(mockClient, 'me', { selfId: 1000 })
    expect(meRes).toMatchObject({
      id: 1000,
      kind: 'saved',
      title: 'Saved Messages',
      isSelf: true,
      isResolvedOutsideDialogs: true,
    })
    const selfRes = await resolveChatOutsideDialogs(mockClient, ' SELF ', { selfId: 1000 })
    expect(selfRes?.kind).toBe('saved')
    expect(getPeer).toHaveBeenCalledWith('self')

    // @username
    const atRes = await resolveChatOutsideDialogs(mockClient, '@pub_chan')
    expect(atRes).toMatchObject({
      id: -1009911,
      kind: 'channel',
      title: 'Public Channel',
      isResolvedOutsideDialogs: true,
    })
    expect(getPeer).toHaveBeenCalledWith('pub_chan')

    // t.me/username and https://t.me/username/
    const tmeRes = await resolveChatOutsideDialogs(mockClient, 't.me/pub_chan')
    expect(tmeRes?.id).toBe(-1009911)
    const httpsTmeRes = await resolveChatOutsideDialogs(
      mockClient,
      'https://t.me/helper_bot/',
    )
    expect(httpsTmeRes).toMatchObject({
      id: 777000,
      kind: 'bot',
      isResolvedOutsideDialogs: true,
    })

    // +phone via resolvePhoneNumber + getPeer
    const phoneRes = await resolveChatOutsideDialogs(mockClient, '+1 (555) 123-4567')
    expect(resolvePhoneNumber).toHaveBeenCalledWith('+15551234567')
    expect(getPeer).toHaveBeenCalledWith(phoneInputPeer)
    expect(phoneRes).toMatchObject({
      id: 4455,
      kind: 'private',
      title: 'Phone Contact',
      isResolvedOutsideDialogs: true,
    })

    // +phone fallback to getPeer when resolvePhoneNumber is absent
    const fallbackClient = { getPeer } as unknown as TelegramClient
    const phoneFallbackRes = await resolveChatOutsideDialogs(
      fallbackClient,
      '+1-555-123-4567',
    )
    expect(getPeer).toHaveBeenCalledWith('+15551234567')
    expect(phoneFallbackRes?.id).toBe(4455)

    // Numeric ID
    const numRes = await resolveChatOutsideDialogs(mockClient, '-100555444')
    expect(getPeer).toHaveBeenCalledWith(-100555444)
    expect(numRes).toMatchObject({
      id: -100555444,
      kind: 'supergroup',
      isResolvedOutsideDialogs: true,
    })
  })

  it('returns null for empty, malformed, community, or unresolvable identifiers', async () => {
    const communityPeer = makeMockChat({ id: -10011, chatType: 'community' })
    const mockClient = {
      getPeer: vi.fn(async (target: unknown) => {
        if (target === 'comm_chat') return communityPeer
        throw new tl.RpcError(400, 'USERNAME_INVALID')
      }),
      resolvePhoneNumber: vi.fn().mockRejectedValue(new tl.RpcError(400, 'PHONE_NOT_OCCUPIED')),
    } as unknown as TelegramClient

    expect(await resolveChatOutsideDialogs(mockClient, '   ')).toBeNull()
    expect(await resolveChatOutsideDialogs(mockClient, '+12')).toBeNull()
    expect(await resolveChatOutsideDialogs(mockClient, '@does_not_exist')).toBeNull()
    expect(await resolveChatOutsideDialogs(mockClient, '+19998887777')).toBeNull()
    expect(await resolveChatOutsideDialogs(mockClient, '@comm_chat')).toBeNull()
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

  it('uses getFullUser path for private, saved, and bot chats (peerSender, bio, phone, fullPhoto, personalChannel)', async () => {
    const fullPhotoObj = { uniqueFileId: 'user_full_av', fileId: 'uf1' }
    const fullPrivateUser = {
      type: 'user',
      id: 5001,
      firstName: 'Alice',
      lastName: 'Wonder',
      displayName: 'Alice Wonder',
      username: 'alice_w',
      usernames: [
        { username: 'alice_w', active: true },
        { username: 'alice_alt', active: true },
      ],
      phoneNumber: '+15551112222',
      bio: 'Distributed systems engineer',
      isSelf: false,
      isBot: false,
      isDeleted: false,
      isSupport: false,
      isVerified: true,
      isPremium: true,
      isBlocked: false,
      isArchived: false,
      contentProtectionIncoming: true,
      contentProtectionOutgoing: false,
      ttlPeriod: 86400,
      personalChannel: {
        id: -100888111,
        title: 'Alice Blog',
        username: 'alice_blog',
      },
      fullPhoto: fullPhotoObj,
      photo: { big: { uniqueFileId: 'user_big_fallback' } },
    } as unknown as FullUser

    const getFullUser = vi.fn().mockResolvedValue(fullPrivateUser)
    const getFullChat = vi.fn()
    const mockClient = { getFullUser, getFullChat } as unknown as TelegramClient

    const privateTarget: DiscoveredChat = {
      ...makeMockDiscoveredGroup({
        id: 5001,
        title: 'Alice',
        username: 'alice_w',
        kind: 'private',
        membersCount: null,
        isAdmin: false,
      }),
    }

    const privateDetails = await fetchFullChatDetails(mockClient, privateTarget, {
      selfId: 1000,
    })
    expect(getFullUser).toHaveBeenCalledWith(5001)
    expect(getFullChat).not.toHaveBeenCalled()
    expect(privateDetails.fullUser).toBe(fullPrivateUser)
    expect(privateDetails.fullChat).toBeNull()
    expect(privateDetails.avatarLocation).toBe(fullPhotoObj)
    expect(privateDetails.avatarUniqueId).toBe('user_full_av')
    expect(privateDetails.peerSender).toMatchObject({
      id: 5001,
      key: 'user:5001',
      displayName: 'Alice Wonder',
      username: 'alice_w',
      phoneNumber: '+15551112222',
      isSelf: false,
      isPremium: true,
    })
    expect(privateDetails.chat).toMatchObject({
      id: 5001,
      title: 'Alice Wonder',
      kind: 'private',
      username: 'alice_w',
      usernames: ['alice_w', 'alice_alt'],
      firstName: 'Alice',
      lastName: 'Wonder',
      phoneNumber: '+15551112222',
      description: 'Distributed systems engineer',
      isVerified: true,
      isPremium: true,
      isBlocked: false,
      hasContentProtection: true,
      ttlPeriod: 86400,
      membersCount: null,
      linkedChat: {
        id: -100888111,
        title: 'Alice Blog',
        username: 'alice_blog',
      },
    })

    // Saved Messages forces title 'Saved Messages' and peerSender.isSelf = true, falling back to photo.big
    const savedBigPhoto = { uniqueFileId: 'saved_big_uid' }
    const savedFullUser = {
      type: 'user',
      id: 1000,
      firstName: 'Alex',
      lastName: 'Owner',
      displayName: 'Alex Owner',
      username: 'alex_owner',
      usernames: [],
      phoneNumber: '+15550001000',
      bio: 'My notes',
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
      photo: { big: savedBigPhoto },
    } as unknown as FullUser

    getFullUser.mockResolvedValueOnce(savedFullUser)
    const savedDetails = await fetchFullChatDetails(
      mockClient,
      makeMockDiscoveredGroup({
        id: 1000,
        title: 'Saved Messages',
        kind: 'saved',
        membersCount: null,
      }),
      { selfId: 1000 },
    )
    expect(savedDetails.chat.kind).toBe('saved')
    expect(savedDetails.chat.title).toBe('Saved Messages')
    expect(savedDetails.peerSender?.isSelf).toBe(true)
    expect(savedDetails.avatarLocation).toBe(savedBigPhoto)
    expect(savedDetails.avatarUniqueId).toBe('saved_big_uid')

    // Bot path & graceful fallback when getFullUser throws
    const botFullUser = {
      type: 'user',
      id: 3001,
      firstName: 'AlertBot',
      lastName: null,
      displayName: 'AlertBot',
      username: 'alert_bot',
      usernames: [],
      phoneNumber: null,
      bio: 'Sends deployment alerts',
      isSelf: false,
      isBot: true,
      isDeleted: false,
      isSupport: false,
      isVerified: true,
      isPremium: false,
      isBlocked: true,
      isArchived: false,
      personalChannel: null,
      fullPhoto: null,
      photo: null,
    } as unknown as FullUser
    getFullUser.mockResolvedValueOnce(botFullUser)
    const botDetails = await fetchFullChatDetails(
      mockClient,
      makeMockDiscoveredGroup({
        id: 3001,
        title: 'AlertBot',
        kind: 'bot',
        isBot: true,
        membersCount: null,
      }),
      { selfId: 1000 },
    )
    expect(botDetails.chat).toMatchObject({
      id: 3001,
      kind: 'bot',
      isBot: true,
      isBlocked: true,
      description: 'Sends deployment alerts',
    })
    expect(botDetails.peerSender?.isBot).toBe(true)

    getFullUser.mockRejectedValueOnce(new Error('USER_ID_INVALID'))
    const failedUserDetails = await fetchFullChatDetails(mockClient, privateTarget)
    expect(failedUserDetails.fullUser).toBeNull()
    expect(failedUserDetails.peerSender).toBeNull()
    expect(failedUserDetails.chat.id).toBe(5001)
    expect(failedUserDetails.chat.kind).toBe('private')
  })

  it('uses getFullChat path for broadcast channels (linkedChat, hasSignatures) and monoforums (monoforumLinkedChat)', async () => {
    const channelFullChat = {
      type: 'chat',
      id: -100777111,
      title: 'Engineering Blog',
      username: 'eng_blog',
      usernames: [{ username: 'eng_blog', active: true }],
      chatType: 'channel',
      isForum: false,
      isArchived: false,
      isVerified: true,
      isCreator: true,
      isAdmin: true,
      hasContentProtection: false,
      membersCount: 4200,
      bio: 'Release notes',
      full: { _: 'channelFull' },
      linkedChat: {
        id: -100777222,
        title: 'Engineering Blog Discussion',
        username: 'eng_blog_chat',
      },
      monoforumLinkedChat: null,
      migratedFrom: null,
      hasSignatures: true,
      hasProfileSignatures: true,
      ttlPeriod: 604800,
      fullPhoto: null,
      photo: null,
    } as unknown as FullChat

    const monoforumFullChat = {
      type: 'chat',
      id: -100777333,
      title: 'Engineering Blog DMs',
      username: null,
      usernames: [],
      chatType: 'monoforum',
      isForum: false,
      isArchived: false,
      isVerified: false,
      isCreator: false,
      isAdmin: true,
      hasContentProtection: false,
      membersCount: null,
      bio: '',
      full: { _: 'channelFull' },
      linkedChat: null,
      monoforumLinkedChat: {
        id: -100777111,
        title: 'Engineering Blog',
        username: 'eng_blog',
      },
      migratedFrom: null,
      fullPhoto: null,
      photo: null,
    } as unknown as FullChat

    const getFullChat = vi
      .fn()
      .mockResolvedValueOnce(channelFullChat)
      .mockResolvedValueOnce(monoforumFullChat)
    const getFullUser = vi.fn()
    const mockClient = { getFullChat, getFullUser } as unknown as TelegramClient

    const chanDetails = await fetchFullChatDetails(
      mockClient,
      makeMockDiscoveredGroup({
        id: -100777111,
        title: 'Engineering Blog',
        kind: 'channel',
      }),
    )
    expect(getFullChat).toHaveBeenCalledWith(-100777111)
    expect(getFullUser).not.toHaveBeenCalled()
    expect(chanDetails.peerSender).toBeNull()
    expect(chanDetails.chat).toMatchObject({
      id: -100777111,
      kind: 'channel',
      membersCount: 4200,
      hasSignatures: true,
      hasProfileSignatures: true,
      ttlPeriod: 604800,
      linkedChat: {
        id: -100777222,
        title: 'Engineering Blog Discussion',
        username: 'eng_blog_chat',
      },
    })

    const mfDetails = await fetchFullChatDetails(
      mockClient,
      makeMockDiscoveredGroup({
        id: -100777333,
        title: 'Engineering Blog DMs',
        kind: 'monoforum',
      }),
    )
    expect(mfDetails.chat).toMatchObject({
      id: -100777333,
      kind: 'monoforum',
      linkedChat: {
        id: -100777111,
        title: 'Engineering Blog',
        username: 'eng_blog',
      },
    })

    // Broadcast channel with Channel DMs (monoforumLinkedChat) and NO discussion group (linkedChat: null)
    // must NOT fall back to monoforumLinkedChat as its linked discussion group!
    const channelWithMonoforumOnly = {
      type: 'chat',
      id: -100777444,
      title: 'Channel With DMs Only',
      username: 'chan_dms_only',
      usernames: [{ username: 'chan_dms_only', active: true }],
      chatType: 'channel',
      isForum: false,
      isArchived: false,
      isVerified: false,
      isCreator: true,
      isAdmin: true,
      hasContentProtection: false,
      membersCount: 150,
      bio: '',
      full: { _: 'channelFull' },
      linkedChat: null,
      monoforumLinkedChat: {
        id: -100777555,
        title: 'Channel With DMs Only Inbox',
        username: null,
      },
      migratedFrom: null,
      fullPhoto: null,
      photo: null,
    } as unknown as FullChat
    getFullChat.mockResolvedValueOnce(channelWithMonoforumOnly)

    const chanNoDiscussion = await fetchFullChatDetails(
      mockClient,
      makeMockDiscoveredGroup({
        id: -100777444,
        title: 'Channel With DMs Only',
        kind: 'channel',
        linkedChatId: null,
      }),
    )
    expect(chanNoDiscussion.chat.kind).toBe('channel')
    expect(chanNoDiscussion.chat.linkedChat).toBeNull()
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

  it('iterChannelPostCommentsSafe paginates messages.getReplies, filters messageEmpty, handles messagesNotModified, and warns gracefully on MSG_ID_INVALID', async () => {
    const channelInputPeer: tl.TypeInputPeer = {
      _: 'inputPeerChannel',
      channelId: 777111,
      accessHash: Long.fromNumber(12345),
    }
    const rawDiscussionChat: tl.RawChannel = {
      _: 'channel',
      id: 777222,
      title: 'Discussion Group',
      photo: { _: 'chatPhotoEmpty' },
      date: 1700000000,
      megagroup: true,
    }
    const rawUser: tl.RawUser = {
      _: 'user',
      id: 2001,
      firstName: 'Commenter',
      lastName: 'One',
    }
    const makeRawComment = (id: number, date: number, text: string): tl.RawMessage => ({
      _: 'message',
      id,
      peerId: { _: 'peerChannel', channelId: 777222 },
      fromId: { _: 'peerUser', userId: 2001 },
      date,
      message: text,
    })

    // 1. Multi-page pagination with messageEmpty filtered out
    const callMock = vi.fn(async (req: tl.messages.RawGetRepliesRequest) => {
      if (req.offsetId === 0) {
        return {
          _: 'messages.channelMessages',
          pts: 100,
          count: 3,
          messages: [
            makeRawComment(503, 1750000300, 'Third comment'),
            { _: 'messageEmpty', id: 502 },
            makeRawComment(501, 1750000100, 'Second comment'),
          ],
          topics: [],
          chats: [rawDiscussionChat],
          users: [rawUser],
        } as unknown as tl.messages.TypeMessages
      }
      if (req.offsetId === 501) {
        return {
          _: 'messages.channelMessages',
          pts: 100,
          count: 3,
          messages: [makeRawComment(500, 1750000050, 'First comment')],
          topics: [],
          chats: [rawDiscussionChat],
          users: [rawUser],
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
      resolvePeer: vi.fn().mockResolvedValue(channelInputPeer),
      call: callMock,
    } as unknown as TelegramClient

    const comments: Message[] = []
    for await (const msg of iterChannelPostCommentsSafe(mockClient, -1000000777111, 42, {
      chunkSize: 2,
    })) {
      comments.push(msg)
    }

    expect(comments.map((m) => ({ id: m.id, text: m.text }))).toEqual([
      { id: 503, text: 'Third comment' },
      { id: 501, text: 'Second comment' },
      { id: 500, text: 'First comment' },
    ])
    expect(callMock).toHaveBeenCalledTimes(2)
    expect(callMock.mock.calls[0]?.[0]).toMatchObject({
      _: 'messages.getReplies',
      peer: channelInputPeer,
      msgId: 42,
      offsetId: 0,
      offsetDate: 0,
      limit: 2,
    })
    expect(callMock.mock.calls[1]?.[0]).toMatchObject({
      offsetId: 501,
      offsetDate: 1750000100,
    })

    // 2. messages.messagesNotModified stops cleanly without warnings
    const notModWarnings: string[] = []
    const notModClient = {
      resolvePeer: vi.fn().mockResolvedValue(channelInputPeer),
      call: vi.fn().mockResolvedValue({ _: 'messages.messagesNotModified', count: 0 }),
    } as unknown as TelegramClient

    const notModRes: Message[] = []
    for await (const msg of iterChannelPostCommentsSafe(notModClient, -1000000777111, 42, {
      onWarning: (w) => notModWarnings.push(w),
    })) {
      notModRes.push(msg)
    }
    expect(notModRes).toEqual([])
    expect(notModWarnings).toEqual([])

    // 3. MSG_ID_INVALID produces a graceful non-fatal warning instead of throwing
    const rpcWarnings: string[] = []
    const errClient = {
      resolvePeer: vi.fn().mockResolvedValue(channelInputPeer),
      call: vi.fn().mockRejectedValue(new tl.RpcError(400, 'MSG_ID_INVALID')),
    } as unknown as TelegramClient

    const errRes: Message[] = []
    for await (const msg of iterChannelPostCommentsSafe(errClient, -1000000777111, 99, {
      onWarning: (w) => rpcWarnings.push(w),
    })) {
      errRes.push(msg)
    }
    expect(errRes).toEqual([])
    expect(rpcWarnings).toHaveLength(1)
    expect(rpcWarnings[0]).toContain('MSG_ID_INVALID')
    expect(rpcWarnings[0]).toContain('#99')
  })

  it('openTakeoutSession enables messageUsers alongside chats/megagroups/channels and routes only takeout-safe RPCs', async () => {
    const proxyCall = vi.fn(async () => ({ ok: 'takeout' }))
    const baseCall = vi.fn(async () => ({ ok: 'base' }))
    const finishMock = vi.fn(async () => {})
    const initTakeoutSession = vi.fn(async () => ({
      createProxy: () => ({ call: proxyCall }) as unknown as ITelegramClient,
      finish: finishMock,
    }))

    const mockClient = {
      initTakeoutSession,
      call: baseCall,
    } as unknown as TelegramClient

    const handle = await openTakeoutSession(mockClient, {
      enabled: true,
      files: true,
      maxFileSize: 10 * 1024 * 1024,
    })

    expect(handle.active).toBe(true)
    expect(handle.fallbackReason).toBeNull()
    expect(initTakeoutSession).toHaveBeenCalledWith({
      messageUsers: true,
      messageChats: true,
      messageMegagroups: true,
      messageChannels: true,
      files: true,
      fileMaxSize: 10 * 1024 * 1024,
    })

    // Routed client sends getHistory / getSavedHistory / upload.getFile via takeout proxy
    await handle.client.call({ _: 'messages.getHistory' } as never)
    await handle.client.call({ _: 'messages.getSavedHistory' } as never)
    await handle.client.call({ _: 'upload.getFile' } as never)
    expect(proxyCall).toHaveBeenCalledTimes(3)
    expect(baseCall).not.toHaveBeenCalled()

    // Non-takeout RPCs like messages.getReplies and channels.getFullChannel go directly to baseClient
    await handle.client.call({ _: 'messages.getReplies' } as never)
    await handle.client.call({ _: 'channels.getFullChannel' } as never)
    expect(baseCall).toHaveBeenCalledTimes(2)
    expect(proxyCall).toHaveBeenCalledTimes(3)

    await handle.finish(true)
    expect(finishMock).toHaveBeenCalledWith(true)
    // Calling finish twice is idempotent
    await handle.finish(true)
    expect(finishMock).toHaveBeenCalledTimes(1)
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
