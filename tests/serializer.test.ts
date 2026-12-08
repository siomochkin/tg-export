import { describe, expect, it } from 'vitest'
import type { Message, Peer, PeerSender } from '@mtcute/node'
import {
  getSenderKey,
  mergeSenderRecords,
  serializeMessage,
  serializePeerAsSender,
  type SerializeMessageContext,
} from '../src/export/serializer.js'
import type { ExportedSender } from '../src/export/schema.js'

const SELF_ID = 1000
const CHAT_ID = -1001234567890

function makeUserPeer(overrides: Record<string, unknown> = {}): Peer {
  return {
    type: 'user',
    id: 2001,
    firstName: 'Jane',
    lastName: 'Doe',
    displayName: 'Jane Doe',
    username: 'janedoe',
    phoneNumber: '+15551234567',
    isSelf: false,
    isBot: false,
    isDeleted: false,
    isVerified: false,
    isPremium: false,
    photo: null,
    ...overrides,
  } as unknown as Peer
}

function makeChatPeer(overrides: Record<string, unknown> = {}): Peer {
  return {
    type: 'chat',
    id: -100999888,
    title: 'Engineering Updates',
    displayName: 'Engineering Updates',
    username: 'eng_updates',
    chatType: 'channel',
    isVerified: true,
    photo: null,
    ...overrides,
  } as unknown as Peer
}

function makeBaseContext(
  overrides: Partial<SerializeMessageContext> = {},
): SerializeMessageContext {
  return {
    chatId: CHAT_ID,
    sourceChatId: CHAT_ID,
    isFromMigratedGroup: false,
    selfId: SELF_ID,
    isForum: false,
    ...overrides,
  }
}

function makeMockMessage(overrides: Record<string, unknown> = {}): Message {
  return {
    id: 101,
    date: new Date('2025-06-01T10:00:00Z'),
    editDate: null,
    isOutgoing: false,
    isService: false,
    isPinned: false,
    isSilent: false,
    isAutomaticForward: false,
    sender: makeUserPeer(),
    signature: null,
    fromRank: null,
    groupedId: null,
    viaBot: null,
    views: null,
    forwards: null,
    ttlPeriod: null,
    text: 'Hello group!',
    entities: [],
    replyToMessage: null,
    forward: null,
    media: null,
    action: null,
    reactions: null,
    link: 'https://t.me/eng_group/101',
    raw: { _: 'message', id: 101 },
    ...overrides,
  } as unknown as Message
}

describe('getSenderKey, serializePeerAsSender & mergeSenderRecords', () => {
  it('generates deterministic sender keys with and without IDs', () => {
    expect(getSenderKey('user', 42)).toBe('user:42')
    expect(getSenderKey('channel', -10099)).toBe('channel:-10099')
    expect(getSenderKey('anonymous', null, 'Hidden   Admin')).toBe(
      'anonymous:hidden_admin',
    )
    expect(getSenderKey('unknown', null)).toBe('unknown:unknown')
  })

  it('serializes User, Chat, Channel, Anonymous, and null peers including avatars', () => {
    const userAvatar = { uniqueFileId: 'av_jane' }
    const userRes = serializePeerAsSender(
      makeUserPeer({ id: SELF_ID, isSelf: false, photo: { big: userAvatar } }),
      SELF_ID,
      { status: 'creator', title: 'Lead' },
    )
    expect(userRes.sender).toMatchObject({
      id: SELF_ID,
      key: `user:${SELF_ID}`,
      type: 'user',
      displayName: 'Jane Doe',
      isSelf: true,
      memberStatus: 'creator',
      memberTitle: 'Lead',
    })
    expect(userRes.avatar).toEqual({
      senderKey: `user:${SELF_ID}`,
      senderId: SELF_ID,
      location: userAvatar,
      uniqueId: 'av_jane',
    })

    const chanRes = serializePeerAsSender(
      makeChatPeer({ chatType: 'channel', photo: { big: { uniqueFileId: 'av_ch' } } }),
      SELF_ID,
    )
    expect(chanRes.sender.type).toBe('channel')
    expect(chanRes.sender.key).toBe('channel:-100999888')
    expect(chanRes.sender.isVerified).toBe(true)
    expect(chanRes.avatar?.uniqueId).toBe('av_ch')

    const groupRes = serializePeerAsSender(
      makeChatPeer({ id: -100555, chatType: 'supergroup', title: 'Core Team' }),
      SELF_ID,
    )
    expect(groupRes.sender.type).toBe('chat')
    expect(groupRes.sender.key).toBe('chat:-100555')

    const anonRes = serializePeerAsSender(
      { type: 'anonymous', displayName: 'Hidden User' } as PeerSender,
      SELF_ID,
    )
    expect(anonRes.sender).toMatchObject({
      id: null,
      type: 'anonymous',
      key: 'anonymous:hidden_user',
      displayName: 'Hidden User',
    })
    expect(anonRes.avatar).toBeNull()

    const nullRes = serializePeerAsSender(null, SELF_ID)
    expect(nullRes.sender).toMatchObject({
      id: null,
      type: 'unknown',
      key: 'unknown:unknown',
      displayName: 'Unknown',
    })
  })

  it('merges sender records without losing richer metadata or overwriting real names with generic ones', () => {
    const existing: ExportedSender = {
      id: 2001,
      key: 'user:2001',
      type: 'user',
      displayName: 'User 2001',
      firstName: null,
      lastName: null,
      username: 'janedoe',
      phoneNumber: '+15550001111',
      isSelf: false,
      isBot: false,
      isDeleted: false,
      isVerified: false,
      isPremium: false,
      memberStatus: 'admin',
      memberTitle: 'Maintainer',
      avatarPath: 'media/avatars/sender_user_2001.jpg',
    }

    const incoming: ExportedSender = {
      id: 2001,
      key: 'user:2001',
      type: 'user',
      displayName: 'Jane Doe',
      firstName: 'Jane',
      lastName: 'Doe',
      username: null,
      phoneNumber: null,
      isSelf: true,
      isBot: false,
      isDeleted: false,
      isVerified: true,
      isPremium: true,
      memberStatus: null,
      memberTitle: null,
      avatarPath: null,
    }

    const merged = mergeSenderRecords(existing, incoming)
    expect(merged).toEqual({
      id: 2001,
      key: 'user:2001',
      type: 'user',
      displayName: 'Jane Doe',
      firstName: 'Jane',
      lastName: 'Doe',
      username: 'janedoe',
      phoneNumber: '+15550001111',
      isSelf: true,
      isBot: false,
      isDeleted: false,
      isVerified: true,
      isPremium: true,
      memberStatus: 'admin',
      memberTitle: 'Maintainer',
      avatarPath: 'media/avatars/sender_user_2001.jpg',
    })

    // Merging a generic name back in does not clobber 'Jane Doe'
    const afterGeneric = mergeSenderRecords(merged, {
      ...incoming,
      displayName: 'User 2001',
    })
    expect(afterGeneric.displayName).toBe('Jane Doe')
  })
})

describe('serializeMessage - senders, replies, forwards, forums, entities, reactions', () => {
  it('handles regular member, account owner (isOutgoing & selfId), bot, and anonymous admin / channel-as-sender', () => {
    // 1. Account owner via isOutgoing=true even if peer.isSelf=false
    const ownerByOutgoing = serializeMessage(
      makeMockMessage({
        id: 1,
        isOutgoing: true,
        sender: makeUserPeer({ id: 5555, isSelf: false, displayName: 'Me' }),
      }),
      makeBaseContext(),
    )
    expect(ownerByOutgoing.message.fromSelf).toBe(true)
    expect(ownerByOutgoing.message.isOutgoing).toBe(true)
    expect(ownerByOutgoing.senders[0]?.isSelf).toBe(true)

    // 2. Account owner via selfId match even if isOutgoing=false
    const ownerBySelfId = serializeMessage(
      makeMockMessage({
        id: 2,
        isOutgoing: false,
        sender: makeUserPeer({ id: SELF_ID, isSelf: false, displayName: 'Owner' }),
      }),
      makeBaseContext(),
    )
    expect(ownerBySelfId.message.fromSelf).toBe(true)
    expect(ownerBySelfId.senders[0]?.isSelf).toBe(true)

    // 3. Bot + viaBot
    const botMsg = serializeMessage(
      makeMockMessage({
        id: 3,
        sender: makeUserPeer({ id: 3001, isBot: true, displayName: 'HelperBot', username: 'helper_bot' }),
        viaBot: makeUserPeer({ id: 3002, isBot: true, displayName: 'InlineBot', username: 'inline_bot' }),
      }),
      makeBaseContext(),
    )
    expect(botMsg.message.viaBotId).toBe(3002)
    expect(botMsg.senders.find((s) => s.id === 3001)?.isBot).toBe(true)
    expect(botMsg.senders.find((s) => s.id === 3002)?.isBot).toBe(true)

    // 4. Anonymous admin / channel-as-sender with authorSignature & fromRank
    const anonAdminMsg = serializeMessage(
      makeMockMessage({
        id: 4,
        sender: makeChatPeer({ id: CHAT_ID, chatType: 'supergroup', title: 'Engineering' }),
        signature: 'Alice (Admin)',
        fromRank: 'Staff',
      }),
      makeBaseContext(),
    )
    expect(anonAdminMsg.message.senderType).toBe('chat')
    expect(anonAdminMsg.message.authorSignature).toBe('Alice (Admin)')
    expect(anonAdminMsg.message.fromRank).toBe('Staff')

    const channelSenderMsg = serializeMessage(
      makeMockMessage({
        id: 5,
        sender: makeChatPeer({ id: -100777, chatType: 'channel', title: 'News Feed' }),
        signature: 'Editor',
      }),
      makeBaseContext(),
    )
    expect(channelSenderMsg.message.senderType).toBe('channel')
    expect(channelSenderMsg.message.authorSignature).toBe('Editor')
  })

  it('serializes replies, quoted replies, and forwards (user, channel, anonymous)', () => {
    const repliedUser = makeUserPeer({ id: 2002, displayName: 'Bob Smith', username: 'bob' })
    const fwdChannel = makeChatPeer({ id: -100500, chatType: 'channel', title: 'Tech News' })

    const msg = makeMockMessage({
      id: 200,
      replyToMessage: {
        origin: 'same_chat',
        id: 150,
        threadId: 10,
        isForumTopic: false,
        chat: { id: CHAT_ID },
        sender: repliedUser,
        isQuote: true,
        quoteText: 'Quoted bold part',
        quoteEntities: [
          { offset: 7, length: 4, kind: 'bold', params: { kind: 'bold' } },
        ],
      },
      forward: {
        date: new Date('2025-05-20T08:30:00Z'),
        sender: fwdChannel,
        fromChat: () => fwdChannel,
        fromMessageId: 88,
        signature: 'Tech Desk',
        raw: {},
      },
    })

    const bundle = serializeMessage(msg, makeBaseContext())
    expect(bundle.message.replyTo).toEqual({
      origin: 'same_chat',
      messageId: 150,
      threadId: 10,
      chatId: CHAT_ID,
      senderId: 2002,
      senderName: 'Bob Smith',
      isQuote: true,
      quoteText: 'Quoted bold part',
      quoteEntities: [{ offset: 7, length: 4, kind: 'bold' }],
    })
    expect(bundle.message.forward).toEqual({
      date: '2025-05-20T08:30:00.000Z',
      dateUnix: Math.floor(Date.parse('2025-05-20T08:30:00Z') / 1000),
      senderId: -100500,
      senderKey: 'channel:-100500',
      senderName: 'Tech News',
      senderType: 'channel',
      fromChatId: -100500,
      fromMessageId: 88,
      signature: 'Tech Desk',
    })
    expect(bundle.senders.some((s) => s.key === 'user:2002')).toBe(true)
    expect(bundle.senders.some((s) => s.key === 'channel:-100500')).toBe(true)

    // Anonymous hidden forward
    const anonFwd = serializeMessage(
      makeMockMessage({
        id: 201,
        forward: {
          date: new Date('2025-05-21T00:00:00Z'),
          sender: { type: 'anonymous', displayName: 'Private Forward' },
          fromChat: () => null,
          fromMessageId: null,
          signature: null,
          raw: { fromName: 'Private Forward' },
        },
      }),
      makeBaseContext(),
    )
    expect(anonFwd.message.forward?.senderType).toBe('anonymous')
    expect(anonFwd.message.forward?.senderName).toBe('Private Forward')
    expect(anonFwd.message.forward?.senderId).toBeNull()
  })

  it('determines forum topicId from replyToMessage.isForumTopic, topic_created, and General fallback', () => {
    const forumCtx = makeBaseContext({ isForum: true })

    // 1. Reply in forum topic using threadId
    const inTopic = serializeMessage(
      makeMockMessage({
        id: 300,
        replyToMessage: {
          origin: 'same_chat',
          id: 299,
          threadId: 42,
          isForumTopic: true,
          isQuote: false,
          quoteText: '',
          quoteEntities: [],
        },
      }),
      forumCtx,
    )
    expect(inTopic.message.topicId).toBe(42)

    // 2. Reply directly to topic root where threadId is null -> falls back to id
    const rootReply = serializeMessage(
      makeMockMessage({
        id: 301,
        replyToMessage: {
          origin: 'same_chat',
          id: 42,
          threadId: null,
          isForumTopic: true,
          isQuote: false,
          quoteText: '',
          quoteEntities: [],
        },
      }),
      forumCtx,
    )
    expect(rootReply.message.topicId).toBe(42)

    // 3. topic_created service message -> topicId = msg.id
    const topicCreated = serializeMessage(
      makeMockMessage({
        id: 42,
        isService: true,
        text: '',
        action: { type: 'topic_created', title: 'Backend', iconColor: 12345 },
      }),
      forumCtx,
    )
    expect(topicCreated.message.topicId).toBe(42)

    // 4. General topic fallback for non-service messages in forum
    const generalMsg = serializeMessage(makeMockMessage({ id: 302 }), forumCtx)
    expect(generalMsg.message.topicId).toBe(1)

    // 5. Migrated basic-group message inside forum does not get forced into topic 1
    const migratedMsg = serializeMessage(
      makeMockMessage({ id: 5 }),
      makeBaseContext({ isForum: true, isFromMigratedGroup: true, sourceChatId: -555 }),
    )
    expect(migratedMsg.message.topicId).toBeNull()

    // 6. Regular non-reply message inside a custom forum topic preserves topicId and sets replyTo = null
    const topicNonReply = serializeMessage(
      makeMockMessage({
        id: 305,
        replyToMessage: {
          origin: 'same_chat',
          id: 42,
          threadId: 42,
          isForumTopic: true,
          isQuote: false,
          quoteText: '',
          quoteEntities: [],
          raw: {
            _: 'messageReplyHeader',
            forumTopic: true,
            replyToMsgId: 42,
            replyToTopId: undefined,
          },
        },
      }),
      forumCtx,
    )
    expect(topicNonReply.message.topicId).toBe(42)
    expect(topicNonReply.message.replyTo).toBeNull()

    // 7. Genuine reply to another message inside a custom forum topic keeps both topicId and replyTo
    const topicRealReply = serializeMessage(
      makeMockMessage({
        id: 306,
        replyToMessage: {
          origin: 'same_chat',
          id: 305,
          threadId: 42,
          isForumTopic: true,
          isQuote: false,
          quoteText: '',
          quoteEntities: [],
          raw: {
            _: 'messageReplyHeader',
            forumTopic: true,
            replyToMsgId: 305,
            replyToTopId: 42,
          },
        },
      }),
      forumCtx,
    )
    expect(topicRealReply.message.topicId).toBe(42)
    expect(topicRealReply.message.replyTo?.messageId).toBe(305)
  })

  it('serializes all entity kinds and reactions (unicode, custom emoji, paid, chosenBySelf, recentReactorIds)', () => {
    const reactor1 = makeUserPeer({ id: 4001, displayName: 'Reactor One' })
    const paidReactor = makeUserPeer({ id: 4002, displayName: 'Star Supporter' })
    const entityDate = new Date('2025-07-01T15:00:00Z')

    const msg = makeMockMessage({
      id: 400,
      text: 'Check docs and code',
      entities: [
        { offset: 0, length: 5, kind: 'bold', params: { kind: 'bold' } },
        {
          offset: 6,
          length: 4,
          kind: 'text_link',
          params: { kind: 'text_link', url: 'https://example.com' },
        },
        {
          offset: 11,
          length: 3,
          kind: 'text_mention',
          params: { kind: 'text_mention', userId: 2001 },
        },
        {
          offset: 15,
          length: 4,
          kind: 'pre',
          params: { kind: 'pre', language: 'ts' },
        },
        {
          offset: 0,
          length: 1,
          kind: 'emoji',
          params: { kind: 'emoji', emojiId: 987654321n },
        },
        {
          offset: 0,
          length: 10,
          kind: 'blockquote',
          params: { kind: 'blockquote', collapsible: true },
        },
        {
          offset: 6,
          length: 4,
          kind: 'date_time',
          params: { kind: 'date_time', date: entityDate },
        },
      ],
      reactions: {
        reactions: [
          { emoji: '🔥', count: 5, order: 1, isPaid: false },
          { emoji: 1122334455n, count: 2, order: null, isPaid: false },
          { emoji: '⭐', count: 10, order: 2, isPaid: true },
        ],
        recentReactions: [
          { emoji: '🔥', peerId: 4001, peer: reactor1 },
          { emoji: 1122334455n, peerId: 4001, peer: reactor1 },
        ],
        paidReactions: [
          { peer: paidReactor, my: false },
          { peer: null, my: true },
        ],
      },
    })

    const bundle = serializeMessage(msg, makeBaseContext())
    expect(bundle.message.entities).toEqual([
      { offset: 0, length: 5, kind: 'bold' },
      { offset: 6, length: 4, kind: 'text_link', url: 'https://example.com' },
      { offset: 11, length: 3, kind: 'text_mention', userId: 2001 },
      { offset: 15, length: 4, kind: 'pre', language: 'ts' },
      { offset: 0, length: 1, kind: 'emoji', emojiId: '987654321' },
      { offset: 0, length: 10, kind: 'blockquote', collapsible: true },
      { offset: 6, length: 4, kind: 'date_time', date: entityDate.toISOString() },
    ])

    expect(bundle.message.reactions).toEqual([
      {
        emoji: '🔥',
        customEmojiId: null,
        isPaid: false,
        count: 5,
        chosenBySelf: true,
        recentReactorIds: [4001],
      },
      {
        emoji: null,
        customEmojiId: '1122334455',
        isPaid: false,
        count: 2,
        chosenBySelf: false,
        recentReactorIds: [4001],
      },
      {
        emoji: '⭐',
        customEmojiId: null,
        isPaid: true,
        count: 10,
        chosenBySelf: true,
        recentReactorIds: [4002, SELF_ID],
      },
    ])
    expect(bundle.senders.some((s) => s.id === 4001)).toBe(true)
    expect(bundle.senders.some((s) => s.id === 4002)).toBe(true)
  })

  it('safely handles msg.link throwing MtArgumentError on basic groups', () => {
    const msg = makeMockMessage({ id: 55 })
    Object.defineProperty(msg, 'link', {
      get() {
        throw new Error('MtArgumentError: Basic groups do not have message links')
      },
    })

    const bundle = serializeMessage(msg, makeBaseContext())
    expect(bundle.message.link).toBeNull()
  })

  it('serializes Saved Messages (fromSelf=true even when isOutgoing=false) with savedPeerId & savedPeerName registered in senders', () => {
    const savedSourceAvatar = { uniqueFileId: 'saved_src_av' }
    const savedSourceChannel = makeChatPeer({
      id: -100444555,
      chatType: 'channel',
      title: 'Bookmark Source Channel',
      username: 'bookmark_src',
      photo: { big: savedSourceAvatar },
    })

    const savedMsg = makeMockMessage({
      id: 701,
      isOutgoing: false,
      sender: makeUserPeer({ id: SELF_ID, isSelf: false, displayName: 'Owner' }),
      savedPeerId: -100444555,
      savedPeer: savedSourceChannel,
      text: 'Saved article link',
    })

    const bundle = serializeMessage(
      savedMsg,
      makeBaseContext({ chatId: SELF_ID, sourceChatId: SELF_ID, chatKind: 'saved' }),
    )
    expect(bundle.message.isOutgoing).toBe(false)
    expect(bundle.message.fromSelf).toBe(true)
    expect(bundle.message.savedPeerId).toBe(-100444555)
    expect(bundle.message.savedPeerName).toBe('Bookmark Source Channel')
    expect(bundle.senders.find((s) => s.key === `user:${SELF_ID}`)?.isSelf).toBe(true)
    expect(bundle.senders.find((s) => s.key === 'channel:-100444555')).toMatchObject({
      id: -100444555,
      displayName: 'Bookmark Source Channel',
      username: 'bookmark_src',
    })
    expect(
      bundle.avatars.some(
        (av) => av.senderKey === 'channel:-100444555' && av.uniqueId === 'saved_src_av',
      ),
    ).toBe(true)

    // When only savedPeerId is available (savedPeer is null), savedPeerName stays null
    const savedIdOnly = serializeMessage(
      makeMockMessage({
        id: 702,
        isOutgoing: false,
        sender: makeUserPeer({ id: SELF_ID, isSelf: false, displayName: 'Owner' }),
        savedPeerId: 9988,
        savedPeer: null,
      }),
      makeBaseContext({ chatId: SELF_ID, sourceChatId: SELF_ID, chatKind: 'saved' }),
    )
    expect(savedIdOnly.message.fromSelf).toBe(true)
    expect(savedIdOnly.message.savedPeerId).toBe(9988)
    expect(savedIdOnly.message.savedPeerName).toBeNull()
  })

  it('serializes broadcast channel posts (isChannelPost, repliesCount, channel-authored vs user-authored fromSelf) and comment metadata', () => {
    const channelId = -100888777
    const channelPeer = makeChatPeer({
      id: channelId,
      chatType: 'channel',
      title: 'Release Announcements',
      username: 'release_ann',
    })

    // Channel-authored post (even if isOutgoing=true as admin) -> fromSelf MUST be false
    const channelAuthored = serializeMessage(
      makeMockMessage({
        id: 801,
        isOutgoing: true,
        isChannelPost: true,
        sender: channelPeer,
        signature: 'Editorial Team',
        views: 1520,
        forwards: 44,
        replies: { count: 7, hasComments: true, discussion: -100888999 },
        text: 'v1.1.0 is live!',
      }),
      makeBaseContext({ chatId: channelId, sourceChatId: channelId, chatKind: 'channel' }),
    )
    expect(channelAuthored.message).toMatchObject({
      isChannelPost: true,
      fromSelf: false,
      senderType: 'channel',
      senderKey: `channel:${channelId}`,
      authorSignature: 'Editorial Team',
      views: 1520,
      forwards: 44,
      repliesCount: 7,
    })
    expect(channelAuthored.message.isComment).toBeUndefined()
    expect(channelAuthored.message.parentPostId).toBeUndefined()

    // User-authored post in a channel (e.g. profile-signed post by owner) -> fromSelf is true
    const userAuthored = serializeMessage(
      makeMockMessage({
        id: 802,
        isOutgoing: true,
        isChannelPost: true,
        sender: makeUserPeer({ id: SELF_ID, isSelf: true, displayName: 'Owner' }),
        replies: { count: 0, hasComments: false },
      }),
      makeBaseContext({ chatId: channelId, sourceChatId: channelId, chatKind: 'channel' }),
    )
    expect(userAuthored.message.isChannelPost).toBe(true)
    expect(userAuthored.message.fromSelf).toBe(true)
    expect(userAuthored.message.senderType).toBe('user')
    expect(userAuthored.message.repliesCount).toBe(0)

    // Comment context adds isComment and parentPostId
    const commentBundle = serializeMessage(
      makeMockMessage({
        id: 9001,
        text: 'Congrats on the release!',
      }),
      makeBaseContext({
        chatId: channelId,
        sourceChatId: -100888999,
        chatKind: 'supergroup',
        isComment: true,
        parentPostId: 801,
      }),
    )
    expect(commentBundle.message.isComment).toBe(true)
    expect(commentBundle.message.parentPostId).toBe(801)
    expect(commentBundle.message.sourceChatId).toBe(-100888999)
    expect(commentBundle.message.chatId).toBe(channelId)
  })

  it('serializes bot & channel replyMarkup (inline URL + callback, reply keyboard, reply_hide, force_reply)', () => {
    // 1. Inline markup with mtcute TL keyboardInlineButton objects & legacy TL fallback
    const inlineMsg = serializeMessage(
      makeMockMessage({
        id: 810,
        markup: {
          type: 'inline',
          buttons: [
            [
              {
                _: 'keyboardInlineButton',
                text: 'Open Docs',
                type: { _: 'inlineButtonTypeUrl', url: 'https://docs.example.com' },
              },
              {
                _: 'keyboardInlineButton',
                text: 'Approve',
                type: { _: 'inlineButtonTypeCallback', data: new Uint8Array([1, 2]) },
              },
            ],
            [
              {
                _: 'keyboardInlineButton',
                text: 'Launch App',
                type: { _: 'inlineButtonTypeWebView', url: 'https://app.example.com' },
              },
              {
                _: 'keyboardButtonUrl',
                text: 'Legacy Link',
                url: 'https://legacy.example.com',
              },
            ],
          ],
        },
      }),
      makeBaseContext({ chatKind: 'bot' }),
    )
    expect(inlineMsg.message.replyMarkup).toEqual({
      kind: 'inline',
      rows: [
        [
          { text: 'Open Docs', type: 'url', url: 'https://docs.example.com' },
          { text: 'Approve', type: 'callback' },
        ],
        [
          { text: 'Launch App', type: 'web_view', url: 'https://app.example.com' },
          { text: 'Legacy Link', type: 'url', url: 'https://legacy.example.com' },
        ],
      ],
    })

    // 2. Reply keyboard markup
    const replyKbMsg = serializeMessage(
      makeMockMessage({
        id: 811,
        markup: {
          type: 'reply',
          buttons: [
            [
              {
                _: 'keyboardButton',
                text: 'Yes',
                type: { _: 'buttonTypeDefault' },
              },
              {
                _: 'keyboardButton',
                text: 'Share Phone',
                type: { _: 'buttonTypeRequestPhone' },
              },
            ],
            [
              {
                text: 'Direct String Type',
                type: 'request_geo',
              },
            ],
          ],
        },
      }),
      makeBaseContext({ chatKind: 'bot' }),
    )
    expect(replyKbMsg.message.replyMarkup).toEqual({
      kind: 'reply',
      rows: [
        [
          { text: 'Yes', type: 'default' },
          { text: 'Share Phone', type: 'request_phone' },
        ],
        [{ text: 'Direct String Type', type: 'request_geo' }],
      ],
    })

    // 3. reply_hide
    const hideMsg = serializeMessage(
      makeMockMessage({
        id: 812,
        markup: { type: 'reply_hide', selective: false },
      }),
      makeBaseContext({ chatKind: 'bot' }),
    )
    expect(hideMsg.message.replyMarkup).toEqual({
      kind: 'reply_hide',
      rows: [],
    })

    // 4. force_reply
    const forceMsg = serializeMessage(
      makeMockMessage({
        id: 813,
        markup: { type: 'force_reply', singleUse: true },
      }),
      makeBaseContext({ chatKind: 'bot' }),
    )
    expect(forceMsg.message.replyMarkup).toEqual({
      kind: 'force_reply',
      rows: [],
    })
  })
})

describe('serializeMessage - service actions', () => {
  it('serializes common group service actions and extracts photo_changed download', () => {
    const peersIndex = {
      user: (id: number) =>
        id === 10
          ? { _: 'user', firstName: 'Alice', lastName: 'A' }
          : id === 11
            ? { _: 'user', firstName: 'Bob', lastName: '' }
            : null,
    }

    const chatCreated = serializeMessage(
      makeMockMessage({
        id: 1,
        isService: true,
        text: '',
        action: { type: 'chat_created', title: 'Founders', users: [10, 11] },
      }),
      makeBaseContext(),
    )
    expect(chatCreated.message.action).toEqual({
      type: 'chat_created',
      summary: 'Created the group "Founders"',
      title: 'Founders',
      users: [10, 11],
    })

    const titleChanged = serializeMessage(
      makeMockMessage({
        id: 2,
        isService: true,
        text: '',
        action: { type: 'title_changed', title: 'Engineering Core' },
      }),
      makeBaseContext(),
    )
    expect(titleChanged.message.action?.summary).toBe(
      'Changed group title to "Engineering Core"',
    )

    const actionPhoto = {
      uniqueFileId: 'grp_photo_uid',
      fileId: 'grp_photo_fid',
      fileSize: 45000,
      width: 640,
      height: 640,
      hasSpoiler: false,
      ttlSeconds: null,
    }
    const photoChanged = serializeMessage(
      makeMockMessage({
        id: 3,
        isService: true,
        text: '',
        action: { type: 'photo_changed', photo: actionPhoto },
      }),
      makeBaseContext(),
    )
    expect(photoChanged.message.action).toEqual({
      type: 'photo_changed',
      summary: 'Updated group photo',
    })
    expect(photoChanged.message.media?.type).toBe('photo')
    expect(photoChanged.mediaDownload).toMatchObject({
      category: 'photo',
      location: actionPhoto,
      fileUniqueId: 'grp_photo_uid',
      messageId: 3,
    })

    const usersAdded = serializeMessage(
      makeMockMessage({
        id: 4,
        isService: true,
        text: '',
        _peers: peersIndex,
        action: { type: 'users_added', users: [10, 11, 12, 13] },
      }),
      makeBaseContext(),
    )
    expect(usersAdded.message.action?.summary).toBe(
      'Added Alice A, Bob and 2 others to the group',
    )

    const migrateFrom = serializeMessage(
      makeMockMessage({
        id: 5,
        isService: true,
        text: '',
        action: { type: 'channel_migrate_from', title: 'Old Chat', id: -555 },
      }),
      makeBaseContext(),
    )
    expect(migrateFrom.message.action).toEqual({
      type: 'channel_migrate_from',
      summary: 'Upgraded from basic group "Old Chat"',
      title: 'Old Chat',
      migratedChatId: -555,
    })

    const topicCreated = serializeMessage(
      makeMockMessage({
        id: 6,
        isService: true,
        text: '',
        action: {
          type: 'topic_created',
          title: 'Design Reviews',
          iconColor: 0x6fb9f0,
          iconCustomEmoji: 777n,
        },
      }),
      makeBaseContext({ isForum: true }),
    )
    expect(topicCreated.message.topicId).toBe(6)
    expect(topicCreated.message.action).toEqual({
      type: 'topic_created',
      summary: 'Created topic "Design Reviews"',
      title: 'Design Reviews',
      extra: { iconColor: 0x6fb9f0, iconCustomEmojiId: '777' },
    })

    const topicEdited = serializeMessage(
      makeMockMessage({
        id: 7,
        isService: true,
        text: '',
        action: { type: 'topic_edited', title: 'Design', closed: true },
      }),
      makeBaseContext({ isForum: true }),
    )
    expect(topicEdited.message.action?.summary).toBe(
      'Renamed topic to "Design", closed the topic',
    )

    const pinned = serializeMessage(
      makeMockMessage({
        id: 8,
        isService: true,
        text: '',
        replyToMessage: {
          origin: 'same_chat',
          id: 50,
          isQuote: false,
          quoteText: '',
          quoteEntities: [],
        },
        action: { type: 'message_pinned' },
      }),
      makeBaseContext(),
    )
    expect(pinned.message.action?.summary).toBe('Pinned message #50')

    const callEnded = serializeMessage(
      makeMockMessage({
        id: 9,
        isService: true,
        text: '',
        action: { type: 'group_call_ended', duration: 3665 },
      }),
      makeBaseContext(),
    )
    expect(callEnded.message.action?.summary).toBe('Ended group call (1h 1m 5s)')

    const ttlDisabled = serializeMessage(
      makeMockMessage({
        id: 10,
        isService: true,
        text: '',
        action: { type: 'ttl_changed', period: 0 },
      }),
      makeBaseContext(),
    )
    expect(ttlDisabled.message.action?.summary).toBe('Disabled auto-delete timer')
  })

  it('serializes enriched 1-on-1 DM call service actions (duration, missed, busy, voice vs video)', () => {
    const dmCtx = makeBaseContext({ chatId: 2001, sourceChatId: 2001, chatKind: 'private' })

    const voiceDuration = serializeMessage(
      makeMockMessage({
        id: 21,
        isService: true,
        text: '',
        action: {
          type: 'call',
          isVideo: false,
          duration: 125,
          reason: { _: 'phoneCallDiscardReasonHangup' },
        },
      }),
      dmCtx,
    )
    expect(voiceDuration.message.action).toEqual({
      type: 'call',
      summary: 'Voice call (2m 5s)',
      duration: 125,
      extra: { reason: 'phoneCallDiscardReasonHangup', isVideo: false },
    })

    const videoDuration = serializeMessage(
      makeMockMessage({
        id: 22,
        isService: true,
        text: '',
        action: {
          type: 'call',
          isVideo: true,
          duration: 65,
          reason: { _: 'phoneCallDiscardReasonHangup' },
        },
      }),
      dmCtx,
    )
    expect(videoDuration.message.action?.summary).toBe('Video call (1m 5s)')
    expect(videoDuration.message.action?.extra).toEqual({
      reason: 'phoneCallDiscardReasonHangup',
      isVideo: true,
    })

    const missedVoice = serializeMessage(
      makeMockMessage({
        id: 23,
        isService: true,
        text: '',
        action: {
          type: 'call',
          isVideo: false,
          duration: 0,
          reason: { _: 'phoneCallDiscardReasonMissed' },
        },
      }),
      dmCtx,
    )
    expect(missedVoice.message.action?.summary).toBe('Missed voice call')

    const missedVideo = serializeMessage(
      makeMockMessage({
        id: 24,
        isService: true,
        text: '',
        action: {
          type: 'call',
          isVideo: true,
          duration: 0,
          reason: { _: 'phoneCallDiscardReasonMissed' },
        },
      }),
      dmCtx,
    )
    expect(missedVideo.message.action?.summary).toBe('Missed video call')

    const busyVoice = serializeMessage(
      makeMockMessage({
        id: 25,
        isService: true,
        text: '',
        action: {
          type: 'call',
          isVideo: false,
          duration: 0,
          reason: { _: 'phoneCallDiscardReasonBusy' },
        },
      }),
      dmCtx,
    )
    expect(busyVoice.message.action?.summary).toBe('Declined voice call')

    const busyVideo = serializeMessage(
      makeMockMessage({
        id: 26,
        isService: true,
        text: '',
        action: {
          type: 'call',
          isVideo: true,
          duration: 0,
          reason: { _: 'phoneCallDiscardReasonBusy' },
        },
      }),
      dmCtx,
    )
    expect(busyVideo.message.action?.summary).toBe('Declined video call')

    const bareCall = serializeMessage(
      makeMockMessage({
        id: 27,
        isService: true,
        text: '',
        action: {
          type: 'call',
          isVideo: false,
          duration: undefined,
          reason: undefined,
        },
      }),
      dmCtx,
    )
    expect(bareCall.message.action).toEqual({
      type: 'call',
      summary: 'Voice call',
      duration: undefined,
    })
  })
})

describe('serializeMessage - all media types', () => {
  it('serializes all downloadable media types with ExtractedMediaDownload', () => {
    // photo
    const photoObj = {
      type: 'photo',
      uniqueFileId: 'p1',
      fileId: 'pf1',
      fileSize: 12000,
      width: 1280,
      height: 720,
      hasSpoiler: true,
      ttlSeconds: 10,
    }
    const photo = serializeMessage(
      makeMockMessage({ id: 10, media: photoObj }),
      makeBaseContext(),
    )
    expect(photo.message.media).toMatchObject({
      type: 'photo',
      downloadable: true,
      downloadStatus: 'skipped',
      fileUniqueId: 'p1',
      width: 1280,
      height: 720,
      hasSpoiler: true,
      ttlSeconds: 10,
    })
    expect(photo.mediaDownload?.category).toBe('photo')

    // video
    const video = serializeMessage(
      makeMockMessage({
        id: 11,
        media: {
          type: 'video',
          isAnimation: false,
          isRound: false,
          uniqueFileId: 'v1',
          fileId: 'vf1',
          fileName: 'clip.mp4',
          mimeType: 'video/mp4',
          fileSize: 500000,
          width: 1920,
          height: 1080,
          duration: 30,
          hasSpoiler: false,
          ttlSeconds: null,
        },
      }),
      makeBaseContext(),
    )
    expect(video.message.media?.type).toBe('video')
    expect(video.mediaDownload?.category).toBe('video')

    // animation
    const animation = serializeMessage(
      makeMockMessage({
        id: 12,
        media: {
          type: 'video',
          isAnimation: true,
          isRound: false,
          isLegacyGif: false,
          uniqueFileId: 'a1',
          fileId: 'af1',
          fileName: 'funny.mp4',
          mimeType: 'video/mp4',
          fileSize: 80000,
          width: 320,
          height: 240,
          duration: 3,
        },
      }),
      makeBaseContext(),
    )
    expect(animation.message.media?.type).toBe('animation')
    expect(animation.mediaDownload?.category).toBe('animation')

    // video_note
    const videoNote = serializeMessage(
      makeMockMessage({
        id: 13,
        media: {
          type: 'video',
          isAnimation: false,
          isRound: true,
          uniqueFileId: 'vn1',
          fileId: 'vnf1',
          fileName: null,
          mimeType: 'video/mp4',
          fileSize: 60000,
          width: 240,
          height: 240,
          duration: 12,
        },
      }),
      makeBaseContext(),
    )
    expect(videoNote.message.media?.type).toBe('video_note')
    expect(videoNote.mediaDownload?.category).toBe('video_note')

    // voice
    const voice = serializeMessage(
      makeMockMessage({
        id: 14,
        media: {
          type: 'voice',
          uniqueFileId: 'vo1',
          fileId: 'vof1',
          fileName: null,
          mimeType: 'audio/ogg',
          fileSize: 15000,
          duration: 9,
          ttlSeconds: null,
        },
      }),
      makeBaseContext(),
    )
    expect(voice.message.media?.type).toBe('voice')
    expect(voice.mediaDownload?.category).toBe('voice')

    // audio
    const audio = serializeMessage(
      makeMockMessage({
        id: 15,
        media: {
          type: 'audio',
          uniqueFileId: 'au1',
          fileId: 'auf1',
          fileName: 'track.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 3000000,
          duration: 210,
          performer: 'Artist',
          title: 'Song Title',
        },
      }),
      makeBaseContext(),
    )
    expect(audio.message.media).toMatchObject({
      type: 'audio',
      performer: 'Artist',
      title: 'Song Title',
      duration: 210,
    })
    expect(audio.mediaDownload?.category).toBe('audio')

    // sticker
    const sticker = serializeMessage(
      makeMockMessage({
        id: 16,
        media: {
          type: 'sticker',
          uniqueFileId: 'st1',
          fileId: 'stf1',
          fileName: 'sticker.webp',
          mimeType: 'image/webp',
          fileSize: 22000,
          width: 512,
          height: 512,
          emoji: '😎',
          stickerType: 'regular',
          sourceType: 'static',
        },
      }),
      makeBaseContext(),
    )
    expect(sticker.message.media).toMatchObject({
      type: 'sticker',
      emoji: '😎',
      stickerType: 'regular',
      stickerSourceType: 'static',
    })
    expect(sticker.mediaDownload?.category).toBe('sticker')

    // document
    const doc = serializeMessage(
      makeMockMessage({
        id: 17,
        media: {
          type: 'document',
          uniqueFileId: 'd1',
          fileId: 'df1',
          fileName: 'design-spec.pdf',
          mimeType: 'application/pdf',
          fileSize: 250000,
        },
      }),
      makeBaseContext(),
    )
    expect(doc.message.media).toMatchObject({
      type: 'document',
      fileName: 'design-spec.pdf',
      mimeType: 'application/pdf',
      fileSize: 250000,
    })
    expect(doc.mediaDownload?.category).toBe('document')
  })

  it('serializes all non-downloadable structured media types (poll, location, live_location, venue, contact, webpage, dice, game, invoice, story, todo, paid, unknown)', () => {
    // poll
    const poll = serializeMessage(
      makeMockMessage({
        id: 20,
        media: {
          type: 'poll',
          id: 999888777n,
          question: 'Best language?',
          isClosed: false,
          isPublic: true,
          isQuiz: true,
          isMultiple: false,
          voters: 12,
          solution: 'TypeScript wins!',
          answers: [
            { text: 'TypeScript', voters: 10, chosen: true, correct: true },
            { text: 'Assembly', voters: 2, chosen: false, correct: false },
          ],
        },
      }),
      makeBaseContext(),
    )
    expect(poll.mediaDownload).toBeNull()
    expect(poll.message.media).toMatchObject({
      type: 'poll',
      downloadable: false,
      downloadStatus: 'not_downloadable',
      poll: {
        id: '999888777',
        question: 'Best language?',
        isQuiz: true,
        totalVoters: 12,
        solution: 'TypeScript wins!',
      },
    })

    // location
    const location = serializeMessage(
      makeMockMessage({
        id: 21,
        media: { type: 'location', latitude: 37.7749, longitude: -122.4194, radius: 50 },
      }),
      makeBaseContext(),
    )
    expect(location.message.media?.location).toEqual({
      latitude: 37.7749,
      longitude: -122.4194,
      radius: 50,
    })

    // live_location
    const liveLoc = serializeMessage(
      makeMockMessage({
        id: 22,
        media: {
          type: 'live_location',
          latitude: 51.5074,
          longitude: -0.1278,
          radius: 10,
          heading: 180,
          period: 900,
        },
      }),
      makeBaseContext(),
    )
    expect(liveLoc.message.media?.type).toBe('live_location')
    expect(liveLoc.message.media?.location?.period).toBe(900)
    expect(liveLoc.message.media?.location?.heading).toBe(180)

    // venue
    const venue = serializeMessage(
      makeMockMessage({
        id: 23,
        media: {
          type: 'venue',
          location: { latitude: 40.7128, longitude: -74.006, radius: 20 },
          title: 'Coffee House',
          address: '123 Main St',
        },
      }),
      makeBaseContext(),
    )
    expect(venue.message.media?.location).toMatchObject({
      title: 'Coffee House',
      address: '123 Main St',
    })

    // contact
    const contact = serializeMessage(
      makeMockMessage({
        id: 24,
        media: {
          type: 'contact',
          phoneNumber: '+15559876543',
          firstName: 'Ada',
          lastName: 'Lovelace',
          userId: 505,
        },
      }),
      makeBaseContext(),
    )
    expect(contact.message.media?.contact).toEqual({
      phoneNumber: '+15559876543',
      firstName: 'Ada',
      lastName: 'Lovelace',
      userId: 505,
    })

    // webpage with preview photo metadata
    const webpage = serializeMessage(
      makeMockMessage({
        id: 25,
        media: {
          type: 'webpage',
          preview: {
            url: 'https://example.org/post',
            displayUrl: 'example.org/post',
            siteName: 'Example',
            title: 'Announcement',
            description: 'Read all about it',
            previewType: 'article',
            document: null,
            photo: {
              uniqueFileId: 'wp_ph',
              fileId: 'wp_pf',
              fileSize: 9000,
              width: 800,
              height: 400,
            },
          },
        },
      }),
      makeBaseContext(),
    )
    expect(webpage.mediaDownload).toBeNull()
    expect(webpage.message.media).toMatchObject({
      type: 'webpage',
      downloadable: false,
      fileUniqueId: 'wp_ph',
      width: 800,
      height: 400,
      webpage: {
        url: 'https://example.org/post',
        siteName: 'Example',
        title: 'Announcement',
      },
    })

    // dice
    const dice = serializeMessage(
      makeMockMessage({ id: 26, media: { type: 'dice', emoji: '🎲', value: 6 } }),
      makeBaseContext(),
    )
    expect(dice.message.media?.dice).toEqual({ emoji: '🎲', value: 6 })

    // game
    const game = serializeMessage(
      makeMockMessage({
        id: 27,
        media: {
          type: 'game',
          title: 'Space Blaster',
          description: 'Arcade shooter',
          shortName: 'space_blaster',
        },
      }),
      makeBaseContext(),
    )
    expect(game.message.media?.game?.shortName).toBe('space_blaster')

    // invoice
    const invoice = serializeMessage(
      makeMockMessage({
        id: 28,
        media: {
          type: 'invoice',
          title: 'Pro Subscription',
          description: 'Annual plan',
          currency: 'USD',
          amount: 4999n,
          isTest: () => true,
        },
      }),
      makeBaseContext(),
    )
    expect(invoice.message.media?.invoice).toEqual({
      title: 'Pro Subscription',
      description: 'Annual plan',
      currency: 'USD',
      amount: '4999',
      isTest: true,
    })

    // story
    const story = serializeMessage(
      makeMockMessage({
        id: 29,
        media: {
          type: 'story',
          peer: { id: 8001 },
          storyId: 77,
          isMention: true,
          raw: {},
        },
      }),
      makeBaseContext(),
    )
    expect(story.message.media?.story).toEqual({
      peerId: 8001,
      storyId: 77,
      isMention: true,
    })

    // todo
    const todo = serializeMessage(
      makeMockMessage({
        id: 30,
        media: {
          type: 'todo',
          title: { text: 'Release Checklist' },
          items: [
            { id: 1, text: { text: 'Write tests' }, isCompleted: true },
            { id: 2, text: { text: 'Ship v1' }, isCompleted: false },
          ],
        },
      }),
      makeBaseContext(),
    )
    expect(todo.message.media?.todo).toEqual({
      title: 'Release Checklist',
      items: [
        { id: 1, text: 'Write tests', isCompleted: true },
        { id: 2, text: 'Ship v1', isCompleted: false },
      ],
    })

    // paid
    const paid = serializeMessage(
      makeMockMessage({
        id: 31,
        media: {
          type: 'paid',
          isPaid: false,
          price: 250n,
          previews: [{}, {}, {}],
          medias: [],
        },
      }),
      makeBaseContext(),
    )
    expect(paid.message.media?.paid).toEqual({
      isPaid: false,
      priceStars: '250',
      itemsCount: 3,
    })

    // unknown raw media fallback
    const unknown = serializeMessage(
      makeMockMessage({
        id: 32,
        media: null,
        raw: { _: 'message', id: 32, media: { _: 'messageMediaUnsupported' } },
      }),
      makeBaseContext(),
    )
    expect(unknown.message.media).toEqual({
      type: 'unknown',
      downloadable: false,
      downloadStatus: 'not_downloadable',
    })
  })
})
