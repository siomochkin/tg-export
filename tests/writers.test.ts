import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ALL_CHAT_KINDS,
  EXPORT_SCHEMA_VERSION,
  type ChatKind,
  type ExportedChat,
  type ExportedMessage,
  type ExportedSender,
  type ExportedTopic,
} from '../src/export/schema.js'
import {
  appendMessagesJsonl,
  deduplicateAndSortMessages,
  readMessagesJsonl,
  renderMessageTextMarkdown,
  rewriteCanonicalJsonl,
  writeExportHtml,
  writeExportMarkdown,
  writeMessagesJson,
  writeSelectedFormats,
  type ExportWriterPayload,
} from '../src/export/writers/index.js'

let tempDir: string

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-exp-writers-'))
})

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true })
})

function makeChat(overrides: Partial<ExportedChat> = {}): ExportedChat {
  return {
    id: -1001234567,
    title: 'Engineering Forum',
    username: 'eng_forum',
    usernames: ['eng_forum', 'eng_alt'],
    kind: 'forum',
    isForum: true,
    isArchived: false,
    isVerified: true,
    isCreator: false,
    isAdmin: true,
    hasContentProtection: false,
    membersCount: 128,
    description: 'Core architecture & ops discussion.',
    linkedChat: {
      id: -1009999999,
      title: 'Engineering Releases',
      username: 'eng_releases',
    },
    migratedFrom: {
      chatId: -444555,
      maxMessageId: 50,
      title: 'Old Basic Eng',
    },
    avatarPath: 'media/avatars/chat_-1001234567.jpg',
    ...overrides,
  }
}

function makeSenders(): Record<string, ExportedSender> {
  return {
    'user:100': {
      id: 100,
      key: 'user:100',
      type: 'user',
      displayName: 'Alex Owner',
      firstName: 'Alex',
      lastName: 'Owner',
      username: 'alex_owner',
      phoneNumber: null,
      isSelf: true,
      isBot: false,
      isDeleted: false,
      isVerified: false,
      isPremium: true,
      memberStatus: 'creator',
      memberTitle: 'Founder',
      avatarPath: 'media/avatars/sender_user_100.jpg',
    },
    'user:200': {
      id: 200,
      key: 'user:200',
      type: 'user',
      displayName: 'Sam Member',
      firstName: 'Sam',
      lastName: 'Member',
      username: 'sam_dev',
      phoneNumber: null,
      isSelf: false,
      isBot: false,
      isDeleted: false,
      isVerified: false,
      isPremium: false,
      memberStatus: 'member',
      memberTitle: null,
      avatarPath: 'media/avatars/sender_user_200.jpg',
    },
    'user:300': {
      id: 300,
      key: 'user:300',
      type: 'user',
      displayName: 'BuildBot',
      firstName: 'BuildBot',
      lastName: null,
      username: 'build_bot',
      phoneNumber: null,
      isSelf: false,
      isBot: true,
      isDeleted: false,
      isVerified: false,
      isPremium: false,
      memberStatus: 'admin',
      memberTitle: null,
      avatarPath: null,
    },
  }
}

function makeTopics(): ExportedTopic[] {
  return [
    {
      id: 1,
      title: 'General',
      isGeneral: true,
      isClosed: false,
      isPinned: false,
      iconColor: null,
      iconCustomEmojiId: null,
      createdAt: '2025-01-01T00:00:00.000Z',
      creatorId: 100,
    },
    {
      id: 15,
      title: 'Backend Releases',
      isGeneral: false,
      isClosed: false,
      isPinned: true,
      iconColor: 0x6fb9f0,
      iconCustomEmojiId: null,
      createdAt: '2025-02-01T00:00:00.000Z',
      creatorId: 100,
    },
  ]
}

function makeMsg(overrides: Partial<ExportedMessage> = {}): ExportedMessage {
  const id = overrides.id ?? 1
  const date = overrides.date ?? '2025-05-01T10:00:00.000Z'
  return {
    id,
    chatId: -1001234567,
    sourceChatId: overrides.sourceChatId ?? -1001234567,
    isFromMigratedGroup: overrides.isFromMigratedGroup ?? false,
    date,
    dateUnix: overrides.dateUnix ?? Math.floor(Date.parse(date) / 1000),
    editDate: null,
    editDateUnix: null,
    isOutgoing: false,
    fromSelf: false,
    isService: false,
    isPinned: false,
    isSilent: false,
    isAutomaticForward: false,
    senderId: 200,
    senderKey: 'user:200',
    senderType: 'user',
    senderName: 'Sam Member',
    authorSignature: null,
    fromRank: null,
    topicId: 1,
    groupedId: null,
    viaBotId: null,
    views: null,
    forwards: null,
    ttlPeriod: null,
    text: `Message ${id}`,
    entities: [],
    replyTo: null,
    forward: null,
    media: null,
    action: null,
    reactions: [],
    link: `https://t.me/eng_forum/${id}`,
    ...overrides,
  }
}

function extractExecutableScript(html: string): string {
  const matches = Array.from(html.matchAll(/<script(?![^>]*type=["']application\/json["'])[^>]*>([\s\S]*?)<\/script>/gi))
  expect(matches.length).toBeGreaterThan(0)
  return matches.map((m) => m[1] ?? '').join('\n')
}

describe('jsonl writer', () => {
  it('returns [] for missing file, appends lines, deduplicates later-wins, and sorts migrated-first chronologically', async () => {
    const jsonlPath = path.join(tempDir, 'nested', 'messages.jsonl')
    expect(await readMessagesJsonl(jsonlPath)).toEqual([])

    const mPrimaryLate = makeMsg({ id: 20, date: '2025-05-02T12:00:00.000Z', text: 'primary 20' })
    const mPrimaryEarlyOld = makeMsg({ id: 10, date: '2025-05-01T12:00:00.000Z', text: 'primary 10 old' })
    const mPrimaryEarlyNew = makeMsg({ id: 10, date: '2025-05-01T12:00:00.000Z', text: 'primary 10 updated' })
    const mMigrated2 = makeMsg({
      id: 2,
      sourceChatId: -444555,
      isFromMigratedGroup: true,
      date: '2024-01-02T00:00:00.000Z',
      text: 'migrated 2',
    })
    const mMigrated1 = makeMsg({
      id: 1,
      sourceChatId: -444555,
      isFromMigratedGroup: true,
      date: '2024-01-01T00:00:00.000Z',
      text: 'migrated 1',
    })

    await appendMessagesJsonl(jsonlPath, [mPrimaryLate, mPrimaryEarlyOld, mMigrated2])
    await appendMessagesJsonl(jsonlPath, [mMigrated1, mPrimaryEarlyNew])

    const rawRead = await readMessagesJsonl(jsonlPath)
    expect(rawRead).toHaveLength(5)

    const sorted = deduplicateAndSortMessages(rawRead)
    expect(sorted.map((m) => `${m.isFromMigratedGroup ? 'M' : 'P'}:${m.id}:${m.text}`)).toEqual([
      'M:1:migrated 1',
      'M:2:migrated 2',
      'P:10:primary 10 updated',
      'P:20:primary 20',
    ])

    const canonical = await rewriteCanonicalJsonl(jsonlPath, rawRead)
    expect(canonical).toHaveLength(4)
    expect(await readMessagesJsonl(jsonlPath)).toEqual(canonical)

    // Ensure no temp files left behind
    const dirEntries = await fs.readdir(path.dirname(jsonlPath))
    expect(dirEntries).toEqual(['messages.jsonl'])
  })

  it('preserves and merges inline comments chronologically across duplicate parent messages', () => {
    const c2 = makeMsg({
      id: 502,
      sourceChatId: -100777,
      date: '2025-05-01T11:02:00.000Z',
      text: 'Second comment',
      isComment: true,
      parentPostId: 10,
    })
    const c1Old = makeMsg({
      id: 501,
      sourceChatId: -100777,
      date: '2025-05-01T11:01:00.000Z',
      text: 'First comment old',
      isComment: true,
      parentPostId: 10,
    })
    const c1Updated = makeMsg({
      id: 501,
      sourceChatId: -100777,
      date: '2025-05-01T11:01:00.000Z',
      text: 'First comment updated',
      isComment: true,
      parentPostId: 10,
    })
    const c3 = makeMsg({
      id: 503,
      sourceChatId: -100777,
      date: '2025-05-01T11:03:00.000Z',
      text: 'Third comment',
      isComment: true,
      parentPostId: 10,
    })

    // Duplicate parent #10: first has [c2, c1Old], second has [c3, c1Updated] -> merged, deduped, sorted
    const post10First = makeMsg({
      id: 10,
      date: '2025-05-01T10:00:00.000Z',
      text: 'Post v1',
      comments: [c2, c1Old],
    })
    const post10Second = makeMsg({
      id: 10,
      date: '2025-05-01T10:00:00.000Z',
      text: 'Post v2',
      comments: [c3, c1Updated],
    })

    // Duplicate parent #11: first has comments, second update has no comments -> preserves existing comments
    const post11First = makeMsg({
      id: 11,
      date: '2025-05-01T10:10:00.000Z',
      text: 'Post 11 v1',
      comments: [c2, c1Old],
    })
    const post11Second = makeMsg({
      id: 11,
      date: '2025-05-01T10:10:00.000Z',
      text: 'Post 11 v2',
    })

    const sorted = deduplicateAndSortMessages([
      post11First,
      post10First,
      post10Second,
      post11Second,
    ])

    expect(sorted).toHaveLength(2)
    expect(sorted[0]?.id).toBe(10)
    expect(sorted[0]?.text).toBe('Post v2')
    expect(sorted[0]?.comments?.map((c) => `${c.id}:${c.text}`)).toEqual([
      '501:First comment updated',
      '502:Second comment',
      '503:Third comment',
    ])

    expect(sorted[1]?.id).toBe(11)
    expect(sorted[1]?.text).toBe('Post 11 v2')
    expect(sorted[1]?.comments?.map((c) => c.id)).toEqual([501, 502])
  })
})

describe('json writer', () => {
  it('writes canonical structured JSON with schemaVersion, exportedAt, chat, topics, senders, and sorted messages', async () => {
    const jsonPath = path.join(tempDir, 'messages.json')
    const payload: ExportWriterPayload = {
      chat: makeChat(),
      topics: makeTopics(),
      senders: makeSenders(),
      messages: [
        makeMsg({ id: 2, date: '2025-05-02T00:00:00.000Z' }),
        makeMsg({ id: 1, date: '2025-05-01T00:00:00.000Z' }),
      ],
    }

    await writeMessagesJson(jsonPath, payload)
    const parsed = JSON.parse(await fs.readFile(jsonPath, 'utf8'))
    expect(parsed.schemaVersion).toBe(EXPORT_SCHEMA_VERSION)
    expect(parsed.schemaVersion).toBe('1.1.0')
    expect(typeof parsed.exportedAt).toBe('string')
    expect(parsed.chat.id).toBe(-1001234567)
    expect(parsed.topics).toHaveLength(2)
    expect(Object.keys(parsed.senders)).toEqual(['user:100', 'user:200', 'user:300'])
    expect(parsed.messages.map((m: ExportedMessage) => m.id)).toEqual([1, 2])
  })
})

describe('markdown writer', () => {
  it('renders entities cleanly including UTF-16 emojis, overlapping, nested, and out-of-bounds offsets', () => {
    // Bold, italic, code, pre with language, text_link, spoiler, blockquote
    const formatted = renderMessageTextMarkdown(
      'Bold Italic Code Link Secret\nQuote line\nconst x = 1',
      [
        { offset: 0, length: 4, kind: 'bold' },
        { offset: 5, length: 6, kind: 'italic' },
        { offset: 12, length: 4, kind: 'code' },
        { offset: 17, length: 4, kind: 'text_link', url: 'https://example.com/(a)' },
        { offset: 22, length: 6, kind: 'spoiler' },
        { offset: 29, length: 10, kind: 'blockquote' },
        { offset: 40, length: 11, kind: 'pre', language: 'ts' },
      ],
    )
    expect(formatted).toContain('**Bold**')
    expect(formatted).toContain('*Italic*')
    expect(formatted).toContain('`Code`')
    expect(formatted).toContain('[Link](https://example.com/%28a%29)')
    expect(formatted).toContain('||Secret||')
    expect(formatted).toContain('> Quote line')
    expect(formatted).toContain('```ts\nconst x = 1\n```')

    // UTF-16 surrogate pair safety: '🚀' has length 2 (indices 0..1), '🚀 launch' has length 9
    const emojiText = '🚀 launch'
    const emojiMd = renderMessageTextMarkdown(emojiText, [
      { offset: 1, length: 8, kind: 'bold' }, // starts mid-surrogate -> expands to include full 🚀
    ])
    expect(emojiMd).toBe('**🚀 launch**')
    expect(emojiMd).not.toContain('\uFFFD')

    // Overlapping entities (bold 0..6, italic 3..9) + out-of-bounds (-5..100) + javascript: URL rejected
    const overlap = renderMessageTextMarkdown('abcdefghi', [
      { offset: 0, length: 6, kind: 'bold' },
      { offset: 3, length: 6, kind: 'italic' },
      { offset: -10, length: 5, kind: 'strikethrough' },
      { offset: 50, length: 10, kind: 'bold' },
      { offset: 0, length: 3, kind: 'text_link', url: 'javascript:alert(1)' },
    ])
    expect(overlap).toContain('**')
    expect(overlap).toContain('*')
    expect(overlap).not.toContain('javascript:')
  })

  it('writes complete export.md with headers, forum topics table, day headings, (You) badge, replies/quotes, forwards, media, polls, reactions, and service messages', async () => {
    const mdPath = path.join(tempDir, 'export.md')
    const payload: ExportWriterPayload = {
      chat: makeChat(),
      topics: makeTopics(),
      senders: makeSenders(),
      messages: [
        makeMsg({
          id: 1,
          date: '2025-05-01T09:00:00.000Z',
          isService: true,
          text: '',
          topicId: 15,
          action: { type: 'topic_created', summary: 'Created topic "Backend Releases"' },
        }),
        makeMsg({
          id: 2,
          date: '2025-05-01T09:05:00.000Z',
          fromSelf: true,
          isOutgoing: true,
          senderId: 100,
          senderKey: 'user:100',
          senderName: 'Alex Owner',
          topicId: 15,
          text: 'Here is the architecture diagram',
          media: {
            type: 'photo',
            downloadable: true,
            downloadStatus: 'downloaded',
            localPath: 'media/photos/msg_2_abc.jpg',
          },
          reactions: [
            {
              emoji: '🔥',
              customEmojiId: null,
              isPaid: false,
              count: 3,
              chosenBySelf: true,
              recentReactorIds: [100, 200],
            },
          ],
        }),
        makeMsg({
          id: 3,
          date: '2025-05-02T11:30:00.000Z',
          topicId: 1,
          text: 'Replying with poll',
          replyTo: {
            origin: 'same_chat',
            messageId: 2,
            threadId: 15,
            chatId: -1001234567,
            senderId: 100,
            senderName: 'Alex Owner',
            isQuote: true,
            quoteText: 'architecture diagram',
            quoteEntities: [],
          },
          forward: {
            date: '2025-04-30T10:00:00.000Z',
            dateUnix: 1746007200,
            senderId: -100999,
            senderKey: 'channel:-100999',
            senderName: 'Release Channel',
            senderType: 'channel',
            fromChatId: -100999,
            fromMessageId: 42,
            signature: 'Release Team',
          },
          media: {
            type: 'poll',
            downloadable: false,
            downloadStatus: 'not_downloadable',
            poll: {
              id: '1',
              question: 'Ship Friday?',
              isClosed: false,
              isPublic: true,
              isQuiz: false,
              isMultiple: false,
              totalVoters: 4,
              solution: 'Prefer Tuesday',
              answers: [
                { text: 'Yes', voters: 1, chosen: false, correct: false },
                { text: 'No', voters: 3, chosen: true, correct: false },
              ],
            },
          },
        }),
      ],
    }

    await writeExportMarkdown(mdPath, payload)
    const md = await fs.readFile(mdPath, 'utf8')

    expect(md).toContain('# Engineering Forum')
    expect(md).toContain('`Forum`')
    expect(md).toContain('@eng_forum (also @eng_alt)')
    expect(md).toContain('## Topics')
    expect(md).toContain('| `#1` | General |')
    expect(md).toContain('| `#15` | Backend Releases |')
    expect(md).toContain('## 2025-05-01')
    expect(md).toContain('## 2025-05-02')
    expect(md).toContain('**Alex Owner** (You) (@alex_owner) [Founder]')
    expect(md).toContain('![photo](media/photos/msg_2_abc.jpg)')
    expect(md).toContain('Reactions: 🔥 3 (you)')
    expect(md).toContain('Forwarded from **Release Channel** (Release Team)')
    expect(md).toContain('Replying to **Alex Owner** (`#2`)')
    expect(md).toContain('> architecture diagram')
    expect(md).toContain('**Poll:** Ship Friday?')
    expect(md).toContain('- ✓ No — 3 votes (75%)')
    expect(md).toContain('*Created topic "Backend Releases"*')
  })

  it('renders all 9 ChatKind badges and kind-aware headers (Subscribers, Phone, Saved Messages, Comments)', async () => {
    const expectedBadges: Record<ChatKind, string> = {
      private: '`Private`',
      saved: '`Saved Messages`',
      bot: '`Bot`',
      channel: '`Channel`',
      monoforum: '`Channel DM`',
      group: '`Group`',
      supergroup: '`Supergroup`',
      forum: '`Forum`',
      gigagroup: '`Gigagroup`',
    }

    for (const kind of ALL_CHAT_KINDS) {
      const mdPath = path.join(tempDir, `kind-${kind}.md`)
      await writeExportMarkdown(mdPath, {
        chat: makeChat({
          kind,
          isForum: kind === 'forum',
          title: kind === 'saved' ? 'Saved Messages' : `Chat ${kind}`,
          membersCount:
            kind === 'private' || kind === 'saved' || kind === 'bot' ? null : 250,
          phoneNumber: kind === 'private' ? '+15551234567' : null,
          linkedChat:
            kind === 'channel'
              ? { id: -100555, title: 'Chan Discussion', username: 'chan_disc' }
              : null,
          migratedFrom: null,
        }),
        topics: [],
        senders: makeSenders(),
        messages: [
          makeMsg({
            id: 1,
            fromSelf: kind === 'saved',
            topicId: null,
            text: `Hello ${kind}`,
          }),
        ],
      })
      const md = await fs.readFile(mdPath, 'utf8')
      expect(md).toContain(expectedBadges[kind])

      if (kind === 'channel') {
        expect(md).toContain('- **Subscribers:** 250')
        expect(md).toContain('- **Linked discussion:** Chan Discussion (@chan_disc)')
      } else if (kind === 'private') {
        expect(md).toContain('- **Phone:** +15551234567')
        expect(md).not.toContain('- **Members:**')
      } else if (kind === 'saved') {
        expect(md).toContain('# Saved Messages')
        // Saved Messages omits "(N by you)" since every saved note is yours
        expect(md).toContain('- **Total Messages:** 1\n')
      } else if (kind === 'group' || kind === 'supergroup' || kind === 'forum' || kind === 'gigagroup') {
        expect(md).toContain('- **Members:** 250')
      }
    }
  })

  it('renders channel post footers, [Saved from: ...], sanitized replyMarkup buttons, and indented #### Comments blocks', async () => {
    const chanMdPath = path.join(tempDir, 'channel.md')
    const senders = makeSenders()
    senders['channel:-100777'] = {
      id: -100777,
      key: 'channel:-100777',
      type: 'channel',
      displayName: 'Product Updates',
      firstName: null,
      lastName: null,
      username: 'prod_updates',
      phoneNumber: null,
      isSelf: false,
      isBot: false,
      isDeleted: false,
      isVerified: true,
      isPremium: false,
      memberStatus: null,
      memberTitle: null,
      avatarPath: null,
    }

    await writeExportMarkdown(chanMdPath, {
      chat: makeChat({
        id: -100777,
        kind: 'channel',
        isForum: false,
        title: 'Product Updates',
        username: 'prod_updates',
        usernames: ['prod_updates'],
        membersCount: 12000,
        linkedChat: { id: -100778, title: 'Product Discussion', username: 'prod_disc' },
        migratedFrom: null,
      }),
      topics: [],
      senders,
      messages: [
        makeMsg({
          id: 10,
          chatId: -100777,
          sourceChatId: -100777,
          isChannelPost: true,
          senderId: -100777,
          senderKey: 'channel:-100777',
          senderName: 'Product Updates',
          authorSignature: 'Jane Editor',
          views: 1250,
          forwards: 42,
          repliesCount: 2,
          topicId: null,
          text: 'Launching v1.1.0 today!',
          replyMarkup: {
            kind: 'inline',
            rows: [
              [
                { text: 'Read Notes', type: 'url', url: 'https://example.com/release(v1)' },
                { text: 'Bad JS Link', type: 'url', url: 'javascript:alert(1)' },
                { text: 'Subscribe', type: 'callback' },
              ],
            ],
          },
          comments: [
            makeMsg({
              id: 9880,
              chatId: -100777,
              sourceChatId: -100778,
              date: '2025-05-01T10:05:00.000Z',
              senderId: 200,
              senderKey: 'user:200',
              senderName: 'Sam Member',
              isComment: true,
              parentPostId: 10,
              topicId: null,
              // Top-level comment in discussion group points to auto-forwarded discussion root #9876 (threadId: null)
              // — must suppress the bogus "Replying to #9876" banner!
              replyTo: {
                origin: 'same_chat',
                messageId: 9876,
                threadId: null,
                chatId: -100778,
                senderId: null,
                senderName: null,
                isQuote: false,
                quoteText: null,
                quoteEntities: [],
              },
              text: 'Awesome release!',
              media: {
                type: 'photo',
                downloadable: true,
                downloadStatus: 'downloaded',
                localPath: 'media/photos/cmt_msg_9880_c1.jpg',
              },
            }),
            makeMsg({
              id: 9881,
              chatId: -100777,
              sourceChatId: -100778,
              date: '2025-05-01T10:06:00.000Z',
              senderId: 100,
              senderKey: 'user:100',
              senderName: 'Alex Owner',
              fromSelf: true,
              isComment: true,
              parentPostId: 10,
              topicId: null,
              // Nested reply to comment #9880 (threadId: 9876, senderName: null -> looked up from comments[])
              replyTo: {
                origin: 'same_chat',
                messageId: 9880,
                threadId: 9876,
                chatId: -100778,
                senderId: null,
                senderName: null,
                isQuote: false,
                quoteText: null,
                quoteEntities: [],
              },
              text: 'Thanks Sam!',
            }),
          ],
        }),
      ],
    })

    const chanMd = await fs.readFile(chanMdPath, 'utf8')
    expect(chanMd).toContain('- **Comments:** 2')
    // Author signature appears in channel footer and NOT duplicated as _(sig: ...)_ in header
    expect(chanMd).not.toContain('_(sig: Jane Editor)_')
    expect(chanMd).toContain('_Views: 1,250 · Forwards: 42 · Comments: 2_ — Jane Editor')
    // Reply markup buttons with URL sanitization
    expect(chanMd).toContain(
      '> Buttons: [Read Notes](https://example.com/release%28v1%29) · [Bad JS Link] · [Subscribe]',
    )
    expect(chanMd).not.toContain('javascript:')
    // Indented comments block: suppresses top-level discussion-root #9876 noise & resolves nested author #9880
    expect(chanMd).toContain('#### Comments (2)')
    expect(chanMd).toContain('> **Sam Member** (@sam_dev) · `2025-05-01 10:05:00` · `#9880`')
    expect(chanMd).toContain('> ![photo](media/photos/cmt_msg_9880_c1.jpg)')
    expect(chanMd).not.toContain('#9876')
    expect(chanMd).toContain('> *↩ Replying to **Sam Member** (`#9880`)*')
    expect(chanMd).toContain('> Thanks Sam!')

    // Saved Messages with [Saved from: ...] badge (named & numeric fallback)
    const savedMdPath = path.join(tempDir, 'saved.md')
    await writeExportMarkdown(savedMdPath, {
      chat: makeChat({
        id: 100,
        kind: 'saved',
        isForum: false,
        title: 'Saved Messages',
        membersCount: null,
        linkedChat: null,
        migratedFrom: null,
      }),
      topics: [],
      senders,
      messages: [
        makeMsg({
          id: 1,
          fromSelf: true,
          senderId: 100,
          senderKey: 'user:100',
          senderName: 'Alex Owner',
          topicId: null,
          savedPeerId: -100777,
          savedPeerName: 'Product Updates',
          text: 'Remember this post',
        }),
        makeMsg({
          id: 2,
          fromSelf: true,
          senderId: 100,
          senderKey: 'user:100',
          senderName: 'Alex Owner',
          topicId: null,
          savedPeerId: 99999,
          savedPeerName: null,
          text: 'Fallback source ID',
        }),
      ],
    })
    const savedMd = await fs.readFile(savedMdPath, 'utf8')
    expect(savedMd).toContain('`[Saved from: Product Updates]`')
    expect(savedMd).toContain('`[Saved from: Chat 99999]`')
  })
})

describe('html writer', () => {
  it('escapes XSS & </script>, renders all media types, owner vs incoming classes, avatars, forum filter, and compiles embedded JS in static mode', async () => {
    const htmlPath = path.join(tempDir, 'export.html')
    const xssPayload = '<img src=x onerror=alert(1)></script><script>evil()</script>'

    const messages: ExportedMessage[] = [
      makeMsg({
        id: 1,
        fromSelf: true,
        isOutgoing: true,
        senderId: 100,
        senderKey: 'user:100',
        senderName: 'Alex Owner',
        topicId: 1,
        text: `Safe check: ${xssPayload}`,
        entities: [
          { offset: 0, length: 4, kind: 'bold' },
          { offset: 5, length: 5, kind: 'spoiler' },
          { offset: 0, length: 4, kind: 'text_link', url: 'javascript:alert(1)' },
        ],
        media: {
          type: 'photo',
          downloadable: true,
          downloadStatus: 'downloaded',
          localPath: 'media/photos/msg_1_a#b.jpg',
          hasSpoiler: true,
        },
        reactions: [
          { emoji: '👍', customEmojiId: null, isPaid: false, count: 2, chosenBySelf: true, recentReactorIds: [100] },
        ],
      }),
      makeMsg({
        id: 2,
        senderId: 200,
        senderKey: 'user:200',
        senderName: `Sam ${xssPayload}`,
        topicId: 15,
        text: 'Video + reply',
        replyTo: {
          origin: 'same_chat',
          messageId: 1,
          threadId: 1,
          chatId: -1001234567,
          senderId: 100,
          senderName: 'Alex Owner',
          isQuote: false,
          quoteText: null,
          quoteEntities: [],
        },
        media: {
          type: 'video',
          downloadable: true,
          downloadStatus: 'downloaded',
          localPath: 'media/videos/msg_2.mp4',
          fileName: 'demo.mp4',
          duration: 15,
          fileSize: 204800,
        },
      }),
      makeMsg({
        id: 3,
        topicId: 15,
        media: {
          type: 'animation',
          downloadable: true,
          downloadStatus: 'downloaded',
          localPath: 'media/animations/msg_3.mp4',
        },
      }),
      makeMsg({
        id: 4,
        media: {
          type: 'video_note',
          downloadable: true,
          downloadStatus: 'downloaded',
          localPath: 'media/video_notes/msg_4.mp4',
          duration: 8,
        },
      }),
      makeMsg({
        id: 5,
        media: {
          type: 'voice',
          downloadable: true,
          downloadStatus: 'downloaded',
          localPath: 'media/voice/msg_5.ogg',
          duration: 12,
        },
      }),
      makeMsg({
        id: 6,
        media: {
          type: 'audio',
          downloadable: true,
          downloadStatus: 'downloaded',
          localPath: 'media/audio/msg_6.mp3',
          performer: 'Band',
          title: 'Track',
          duration: 180,
        },
      }),
      makeMsg({
        id: 7,
        media: {
          type: 'sticker',
          downloadable: true,
          downloadStatus: 'downloaded',
          localPath: 'media/stickers/msg_7.webp',
          emoji: '🎉',
        },
      }),
      makeMsg({
        id: 8,
        media: {
          type: 'document',
          downloadable: true,
          downloadStatus: 'downloaded',
          localPath: 'media/documents/msg_8_spec.pdf',
          fileName: 'spec.pdf',
          mimeType: 'application/pdf',
          fileSize: 51200,
        },
      }),
      makeMsg({
        id: 9,
        media: {
          type: 'document',
          downloadable: true,
          downloadStatus: 'failed',
          fileName: 'broken.zip',
          downloadError: 'Network error <script>',
        },
      }),
      makeMsg({
        id: 10,
        media: {
          type: 'poll',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          poll: {
            id: 'p1',
            question: 'Favorite DB?',
            isClosed: true,
            isPublic: false,
            isQuiz: true,
            isMultiple: false,
            totalVoters: 5,
            solution: 'SQLite is great',
            answers: [
              { text: 'SQLite', voters: 4, chosen: true, correct: true },
              { text: 'Other', voters: 1, chosen: false, correct: false },
            ],
          },
        },
      }),
      makeMsg({
        id: 11,
        media: {
          type: 'venue',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          location: {
            latitude: 37.7749,
            longitude: -122.4194,
            title: 'HQ Cafe',
            address: '1 Market St',
          },
        },
      }),
      makeMsg({
        id: 12,
        media: {
          type: 'contact',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          contact: { firstName: 'Grace', lastName: 'Hopper', phoneNumber: '+15551112222', userId: 77 },
        },
      }),
      makeMsg({
        id: 13,
        media: {
          type: 'webpage',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          webpage: {
            url: 'https://example.org',
            displayUrl: 'example.org',
            siteName: 'Example',
            title: 'Docs',
            description: 'Great docs',
            previewType: 'article',
          },
        },
      }),
      makeMsg({
        id: 14,
        media: { type: 'dice', downloadable: false, downloadStatus: 'not_downloadable', dice: { emoji: '🎲', value: 5 } },
      }),
      makeMsg({
        id: 15,
        media: {
          type: 'todo',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          todo: { title: 'Tasks', items: [{ id: 1, text: 'Done item', isCompleted: true }] },
        },
      }),
      makeMsg({
        id: 16,
        media: {
          type: 'game',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          game: { title: 'Chess', description: 'Classic', shortName: 'chess' },
        },
      }),
      makeMsg({
        id: 17,
        media: {
          type: 'invoice',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          invoice: { title: 'Pro', description: '1yr', currency: 'USD', amount: '1000', isTest: true },
        },
      }),
      makeMsg({
        id: 18,
        media: {
          type: 'story',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          story: { peerId: 200, storyId: 9, isMention: false },
        },
      }),
      makeMsg({
        id: 19,
        media: {
          type: 'paid',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          paid: { isPaid: true, priceStars: '50', itemsCount: 2 },
        },
      }),
    ]

    const senders = makeSenders()
    senders['user:200']!.displayName = `Sam ${xssPayload}`

    await writeExportHtml(htmlPath, {
      chat: makeChat({ title: `Forum ${xssPayload}`, description: `Desc ${xssPayload}` }),
      topics: makeTopics(),
      senders,
      messages,
    })

    const html = await fs.readFile(htmlPath, 'utf8')

    // Strict XSS & </script> breakout verification
    expect(html).not.toContain('<img src=x onerror=alert(1)>')
    expect(html).not.toContain('<script>evil()</script>')
    expect(html).not.toContain('href="javascript:')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')

    // Owner vs incoming classes, avatars, URL-encoded '#' in media path, forum topic filter
    expect(html).toContain('class="msg-row msg-self"')
    expect(html).toContain('class="msg-row msg-other"')
    expect(html).toContain('./media/avatars/chat_-1001234567.jpg')
    expect(html).toContain('./media/avatars/sender_user_200.jpg')
    expect(html).toContain('./media/photos/msg_1_a%23b.jpg')
    expect(html).toContain('id="topic-filter"')
    expect(html).toContain('id="topic-pills"')

    // Media renderers & reactions & polls
    expect(html).toContain('class="media-photo"')
    expect(html).toContain('class="media-video"')
    expect(html).toContain('class="media-video media-gif"')
    expect(html).toContain('class="media-video-note"')
    expect(html).toContain('class="media-audio"')
    expect(html).toContain('class="media-sticker"')
    expect(html).toContain('class="media-block doc-card"')
    expect(html).toContain('media-status-failed')
    expect(html).toContain('class="media-block media-card poll-card"')
    expect(html).toContain('class="media-block media-card location-card"')
    expect(html).toContain('class="media-block media-card contact-card"')
    expect(html).toContain('class="media-block webpage-card"')
    expect(html).toContain('class="media-block media-card dice-card"')
    expect(html).toContain('class="media-block media-card todo-card"')
    expect(html).toContain('reaction-pill reaction-self')

    // Lightbox JSON parses cleanly and contains escaped caption without raw </script>
    const lightboxMatch = html.match(/<script id="lightbox-data" type="application\/json">([\s\S]*?)<\/script>/)
    expect(lightboxMatch).not.toBeNull()
    expect(lightboxMatch![1]).not.toContain('</script>')
    const lightboxJson = JSON.parse(lightboxMatch![1]!)
    expect(lightboxJson).toHaveLength(1)
    expect(lightboxJson[0].caption).toContain('</script>')

    // Embedded client JS compiles cleanly
    const scriptBody = extractExecutableScript(html)
    expect(() => new Function(scriptBody)).not.toThrow()
  })

  it('switches to dynamic paginated mode for >2000 messages with valid JSON and compiling JS', async () => {
    const htmlPath = path.join(tempDir, 'large-export.html')
    const baseTime = Date.parse('2025-05-01T00:00:00Z')
    const messages: ExportedMessage[] = Array.from({ length: 2005 }, (_, i) =>
      makeMsg({
        id: i + 1,
        date: new Date(baseTime + i * 1000).toISOString(),
        dateUnix: Math.floor((baseTime + i * 1000) / 1000),
        text: i === 0 ? 'First </script> message' : `Bulk message #${i + 1}`,
        fromSelf: i % 5 === 0,
      }),
    )

    await writeExportHtml(htmlPath, {
      chat: makeChat({ title: 'Large Group' }),
      topics: makeTopics(),
      senders: makeSenders(),
      messages,
    })

    const html = await fs.readFile(htmlPath, 'utf8')
    expect(html).toContain('id="export-data"')
    expect(html).not.toContain('id="lightbox-data"')
    const mainMatch = html.match(/<main id="chat-stream"[^>]*>([\s\S]*?)<\/main>/)
    expect(mainMatch).not.toBeNull()
    expect(mainMatch![1]).not.toContain('<article')

    // Verify embedded dataset JSON is safely escaped and parses back to all 2005 messages
    const dataMatch = html.match(/<script id="export-data" type="application\/json">([\s\S]*?)<\/script>/)
    expect(dataMatch).not.toBeNull()
    expect(dataMatch![1]).not.toContain('</script>')
    const parsedData = JSON.parse(dataMatch![1]!)
    expect(parsedData.messages).toHaveLength(2005)
    expect(parsedData.messages[0].text).toBe('First </script> message')

    // Verify dynamic client script compiles cleanly
    const scriptBody = extractExecutableScript(html)
    expect(() => new Function(scriptBody)).not.toThrow()
  })

  it('renders all 9 ChatKind badges/headers, Saved Messages #source-filter + pills, channel feed cards, reply-markup + XSS safety, and collapsible comments with lightbox indices in static mode', async () => {
    const expectedLabels: Record<ChatKind, string> = {
      private: 'Private',
      saved: 'Saved Messages',
      bot: 'Bot',
      channel: 'Channel',
      monoforum: 'Channel DM',
      group: 'Group',
      supergroup: 'Supergroup',
      forum: 'Forum',
      gigagroup: 'Gigagroup',
    }

    for (const kind of ALL_CHAT_KINDS) {
      const p = path.join(tempDir, `html-kind-${kind}.html`)
      await writeExportHtml(p, {
        chat: makeChat({
          kind,
          isForum: kind === 'forum',
          title: kind === 'saved' ? 'Saved Messages' : `Chat ${kind}`,
          avatarPath: kind === 'saved' ? null : 'media/avatars/chat.jpg',
          membersCount:
            kind === 'private' || kind === 'saved' || kind === 'bot' ? null : 500,
          phoneNumber: kind === 'private' ? '+15557778888' : null,
          linkedChat:
            kind === 'channel'
              ? { id: -100555, title: 'Chan Chat', username: 'chan_chat' }
              : null,
          migratedFrom: null,
        }),
        topics: [],
        senders: makeSenders(),
        messages: [makeMsg({ id: 1, topicId: null, text: `Hello ${kind}` })],
      })
      const out = await fs.readFile(p, 'utf8')
      expect(out).toContain(
        `<span class="kind-badge kind-${kind}">${expectedLabels[kind]}</span>`,
      )
      if (kind === 'saved') {
        expect(out).toContain('avatar-saved')
      }
      if (kind === 'channel') {
        expect(out).toContain('500 subscribers')
        expect(out).toContain('Discussion: Chan Chat (@chan_chat)')
      }
      if (kind === 'private') {
        expect(out).toContain('+15557778888')
        expect(out).toContain('participants')
      }
      const script = extractExecutableScript(out)
      expect(() => new Function(script)).not.toThrow()
    }

    // Channel with feed cards, replyMarkup (safe + XSS/javascript rejected), post photo + comment photo lightbox alignment, and searchable collapsible comments
    const xss = '<img src=x onerror=alert(1)></script><script>pwn()</script>'
    const channelHtmlPath = path.join(tempDir, 'channel-static.html')
    const senders = makeSenders()
    senders['channel:-100777'] = {
      id: -100777,
      key: 'channel:-100777',
      type: 'channel',
      displayName: 'Broadcast Hub',
      firstName: null,
      lastName: null,
      username: 'broadcast_hub',
      phoneNumber: null,
      isSelf: false,
      isBot: false,
      isDeleted: false,
      isVerified: true,
      isPremium: false,
      memberStatus: null,
      memberTitle: null,
      avatarPath: 'media/avatars/chan_hub.jpg',
    }

    await writeExportHtml(channelHtmlPath, {
      chat: makeChat({
        id: -100777,
        kind: 'channel',
        isForum: false,
        title: 'Broadcast Hub',
        username: 'broadcast_hub',
        membersCount: 9800,
        linkedChat: { id: -100778, title: 'Hub Discussion', username: 'hub_disc' },
        migratedFrom: null,
      }),
      topics: [],
      senders,
      messages: [
        makeMsg({
          id: 10,
          chatId: -100777,
          sourceChatId: -100777,
          isChannelPost: true,
          senderId: -100777,
          senderKey: 'channel:-100777',
          senderName: 'Broadcast Hub',
          authorSignature: `Ed ${xss}`,
          views: 4321,
          forwards: 99,
          repliesCount: 2,
          topicId: null,
          text: 'Main announcement with photo',
          media: {
            type: 'photo',
            downloadable: true,
            downloadStatus: 'downloaded',
            localPath: 'media/photos/post_10.jpg',
          },
          replyMarkup: {
            kind: 'inline',
            rows: [
              [
                { text: 'Visit Docs', type: 'url', url: 'https://docs.example.com' },
                { text: `Evil ${xss}`, type: 'url', url: 'javascript:alert(1)' },
                { text: 'ActionBtn', type: 'callback' },
              ],
            ],
          },
          comments: [
            makeMsg({
              id: 9880,
              chatId: -100777,
              sourceChatId: -100778,
              date: '2025-05-01T10:15:00.000Z',
              senderId: 200,
              senderKey: 'user:200',
              senderName: 'Sam Member',
              isComment: true,
              parentPostId: 10,
              topicId: null,
              replyTo: {
                origin: 'same_chat',
                messageId: 9876,
                threadId: null,
                chatId: -100778,
                senderId: null,
                senderName: null,
                isQuote: false,
                quoteText: null,
                quoteEntities: [],
              },
              text: `NeedleCommentToken ${xss}`,
              media: {
                type: 'photo',
                downloadable: true,
                downloadStatus: 'downloaded',
                localPath: 'media/photos/comment_9880.jpg',
              },
            }),
            makeMsg({
              id: 9881,
              chatId: -100777,
              sourceChatId: -100778,
              date: '2025-05-01T10:16:00.000Z',
              senderId: 100,
              senderKey: 'user:100',
              senderName: 'Alex Owner',
              fromSelf: true,
              isComment: true,
              parentPostId: 10,
              topicId: null,
              replyTo: {
                origin: 'same_chat',
                messageId: 9880,
                threadId: 9876,
                chatId: -100778,
                senderId: null,
                senderName: null,
                isQuote: false,
                quoteText: null,
                quoteEntities: [],
              },
              text: 'Nested reply in HTML',
            }),
          ],
        }),
        makeMsg({
          id: 11,
          chatId: -100777,
          sourceChatId: -100777,
          isChannelPost: true,
          senderId: -100777,
          senderKey: 'channel:-100777',
          senderName: 'Broadcast Hub',
          topicId: null,
          text: 'Second post photo',
          media: {
            type: 'photo',
            downloadable: true,
            downloadStatus: 'downloaded',
            localPath: 'media/photos/post_11.jpg',
          },
        }),
      ],
    })

    const chanHtml = await fs.readFile(channelHtmlPath, 'utf8')
    expect(chanHtml).toContain('class="msg-row msg-channel-post"')
    expect(chanHtml).toContain('class="msg-footer channel-post-footer"')
    expect(chanHtml).toContain('👁 4,321')
    expect(chanHtml).toContain('↗ 99')
    expect(chanHtml).toContain('💬 2')
    expect(chanHtml).toContain('class="reply-markup" data-markup-kind="inline"')
    expect(chanHtml).toContain('class="markup-btn markup-btn-link" href="https://docs.example.com"')
    expect(chanHtml).toContain('<span class="markup-btn" title="callback">ActionBtn</span>')
    // XSS safety across replyMarkup, signature, and comments
    expect(chanHtml).not.toContain('href="javascript:')
    expect(chanHtml).not.toContain('<img src=x onerror=alert(1)>')
    expect(chanHtml).not.toContain('<script>pwn()</script>')
    // Collapsible comments thread + search attributes + top-level #9876 suppressed & nested #9880 resolved
    expect(chanHtml).toContain('<details class="comments-thread"')
    expect(chanHtml).toContain('data-comments-search="')
    expect(chanHtml).toContain('needlecommenttoken')
    expect(chanHtml).toContain('💬 2 comments</summary>')
    expect(chanHtml).not.toContain('↩ #9876')
    expect(chanHtml).toContain('<div class="comment-reply">↩ Sam Member (#9880)</div>')

    // Verify lightbox indices align across post #10 (0), comment #9880 (1), and post #11 (2)
    const lbMatch = chanHtml.match(
      /<script id="lightbox-data" type="application\/json">([\s\S]*?)<\/script>/,
    )
    expect(lbMatch).not.toBeNull()
    expect(lbMatch![1]).not.toContain('</script>')
    const lbItems = JSON.parse(lbMatch![1]!) as Array<{ src: string; msgDomId: string }>
    expect(lbItems.map((it) => it.src)).toEqual([
      './media/photos/post_10.jpg',
      './media/photos/comment_9880.jpg',
      './media/photos/post_11.jpg',
    ])
    expect(chanHtml).toContain('src="./media/photos/post_10.jpg" loading="lazy" alt="Photo" data-lightbox-index="0"')
    expect(chanHtml).toContain('src="./media/photos/comment_9880.jpg" loading="lazy" alt="Photo" data-lightbox-index="1"')
    expect(chanHtml).toContain('src="./media/photos/post_11.jpg" loading="lazy" alt="Photo" data-lightbox-index="2"')
    expect(() => new Function(extractExecutableScript(chanHtml))).not.toThrow()

    // Saved Messages with Saved from: pills & #source-filter dropdown
    const savedHtmlPath = path.join(tempDir, 'saved-static.html')
    await writeExportHtml(savedHtmlPath, {
      chat: makeChat({
        id: 100,
        kind: 'saved',
        isForum: false,
        title: 'Saved Messages',
        avatarPath: null,
        membersCount: null,
        linkedChat: null,
        migratedFrom: null,
      }),
      topics: [],
      senders,
      messages: [
        makeMsg({
          id: 1,
          fromSelf: true,
          senderId: 100,
          senderKey: 'user:100',
          topicId: null,
          savedPeerId: -100777,
          savedPeerName: `Source A ${xss}`,
          text: 'Bookmark 1',
        }),
        makeMsg({
          id: 2,
          fromSelf: true,
          senderId: 100,
          senderKey: 'user:100',
          topicId: null,
          savedPeerId: 200,
          savedPeerName: 'Sam Member',
          text: 'Bookmark 2',
        }),
      ],
    })
    const savedHtml = await fs.readFile(savedHtmlPath, 'utf8')
    expect(savedHtml).toContain('id="source-filter"')
    expect(savedHtml).toContain('All sources (2)')
    expect(savedHtml).toContain('class="saved-source-pill">Saved from: Sam Member</span>')
    expect(savedHtml).toContain('data-source="-100777"')
    expect(savedHtml).toContain('data-source="200"')
    expect(savedHtml).not.toContain('<script>pwn()</script>')
    expect(() => new Function(extractExecutableScript(savedHtml))).not.toThrow()
  })

  it('supports channel posts, replyMarkup, collapsible comments with photos, and Saved Messages #source-filter in dynamic mode (>2000 messages)', async () => {
    const baseTime = Date.parse('2025-06-01T00:00:00Z')
    const xss = '<img src=x onerror=alert(1)></script><script>evil()</script>'

    // 1. Dynamic broadcast channel with inline comments, comment photo, and replyMarkup
    const dynChanPath = path.join(tempDir, 'dynamic-channel.html')
    const chanMessages: ExportedMessage[] = Array.from({ length: 2002 }, (_, i) =>
      makeMsg({
        id: i + 1,
        chatId: -100777,
        sourceChatId: -100777,
        isChannelPost: true,
        senderId: -100777,
        senderKey: 'channel:-100777',
        senderName: 'Big Channel',
        topicId: null,
        date: new Date(baseTime + i * 1000).toISOString(),
        dateUnix: Math.floor((baseTime + i * 1000) / 1000),
        views: 100 + i,
        text: i === 0 ? `Post #1 ${xss}` : `Post #${i + 1}`,
        ...(i === 0
          ? {
              media: {
                type: 'photo' as const,
                downloadable: true,
                downloadStatus: 'downloaded' as const,
                localPath: 'media/photos/dyn_post_1.jpg',
              },
              replyMarkup: {
                kind: 'inline' as const,
                rows: [
                  [
                    { text: 'Safe Link', type: 'url', url: 'https://example.com' },
                    { text: 'Unsafe', type: 'url', url: 'javascript:alert(1)' },
                  ],
                ],
              },
              comments: [
                makeMsg({
                  id: 9880,
                  chatId: -100777,
                  sourceChatId: -100778,
                  senderId: 200,
                  senderKey: 'user:200',
                  senderName: 'Sam Member',
                  isComment: true,
                  parentPostId: 1,
                  topicId: null,
                  replyTo: {
                    origin: 'same_chat',
                    messageId: 9876,
                    threadId: null,
                    chatId: -100778,
                    senderId: null,
                    senderName: null,
                    isQuote: false,
                    quoteText: null,
                    quoteEntities: [],
                  },
                  text: `Dynamic comment ${xss}`,
                  media: {
                    type: 'photo' as const,
                    downloadable: true,
                    downloadStatus: 'downloaded' as const,
                    localPath: 'media/photos/dyn_comment_9880.jpg',
                  },
                }),
                makeMsg({
                  id: 9881,
                  chatId: -100777,
                  sourceChatId: -100778,
                  senderId: 100,
                  senderKey: 'user:100',
                  senderName: 'Alex Owner',
                  fromSelf: true,
                  isComment: true,
                  parentPostId: 1,
                  topicId: null,
                  replyTo: {
                    origin: 'same_chat',
                    messageId: 9880,
                    threadId: 9876,
                    chatId: -100778,
                    senderId: null,
                    senderName: null,
                    isQuote: false,
                    quoteText: null,
                    quoteEntities: [],
                  },
                  text: 'Dynamic nested reply',
                }),
              ],
            }
          : {}),
      }),
    )

    await writeExportHtml(dynChanPath, {
      chat: makeChat({
        id: -100777,
        kind: 'channel',
        isForum: false,
        title: 'Big Channel',
        membersCount: 50000,
        linkedChat: { id: -100778, title: 'Big Discussion', username: null },
        migratedFrom: null,
      }),
      topics: [],
      senders: makeSenders(),
      messages: chanMessages,
    })

    const dynChanHtml = await fs.readFile(dynChanPath, 'utf8')
    expect(dynChanHtml).toContain('id="export-data"')
    expect(dynChanHtml).toContain('<span class="kind-badge kind-channel">Channel</span>')
    expect(dynChanHtml).toContain('stat-comments')
    const chanDataMatch = dynChanHtml.match(
      /<script id="export-data" type="application\/json">([\s\S]*?)<\/script>/,
    )
    expect(chanDataMatch).not.toBeNull()
    expect(chanDataMatch![1]).not.toContain('</script>')
    const parsedChan = JSON.parse(chanDataMatch![1]!)
    expect(parsedChan.chatKind).toBe('channel')
    expect(parsedChan.messages).toHaveLength(2002)
    expect(parsedChan.messages[0].comments).toHaveLength(2)
    expect(parsedChan.messages[0].comments[0].media.localPath).toBe(
      'media/photos/dyn_comment_9880.jpg',
    )
    expect(parsedChan.messages[0].replyMarkup.rows[0]).toHaveLength(2)

    const dynChanScript = extractExecutableScript(dynChanHtml)
    expect(dynChanScript).toContain('msg-channel-post')
    expect(dynChanScript).toContain('comments-thread')
    expect(dynChanScript).toContain('renderReplyMarkupDyn')
    expect(dynChanScript).toContain('rebuildLightboxForFiltered')
    expect(() => new Function(dynChanScript)).not.toThrow()

    // Execute dynamic renderer against a minimal stub DOM to verify runtime suppression of #9876 & author resolution for #9880
    const makeStubEl = (initial: Record<string, unknown> = {}) => ({
      innerHTML: '',
      textContent: '',
      value: '',
      style: {} as Record<string, string>,
      classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => false },
      addEventListener: () => {},
      setAttribute: () => {},
      getAttribute: () => null,
      querySelectorAll: () => [],
      ...initial,
    })
    const stubStream = makeStubEl()
    const stubEls: Record<string, ReturnType<typeof makeStubEl>> = {
      'chat-stream': stubStream,
      'export-data': makeStubEl({ textContent: chanDataMatch![1]! }),
      'results-status': makeStubEl(),
    }
    const stubDoc = {
      documentElement: makeStubEl(),
      getElementById: (id: string) => stubEls[id] ?? null,
      addEventListener: () => {},
      createElement: () => makeStubEl(),
    }
    const stubWin = {
      matchMedia: () => ({ matches: false }),
      scrollTo: () => {},
      scrollBy: () => {},
    }
    const runDynamic = new Function(
      'window',
      'document',
      'Element',
      'localStorage',
      dynChanScript,
    )
    runDynamic(stubWin, stubDoc, class {}, { getItem: () => null, setItem: () => {} })
    expect(stubStream.innerHTML).toContain('<details class="comments-thread"')
    expect(stubStream.innerHTML).not.toContain('↩ #9876')
    expect(stubStream.innerHTML).toContain('<div class="comment-reply">↩ Sam Member (#9880)</div>')
    expect(stubStream.innerHTML).not.toContain('href="javascript:')
    expect(stubStream.innerHTML).not.toContain('<img src=x onerror=alert(1)>')

    // 2. Dynamic Saved Messages with multiple sources -> #source-filter rendered & script compiles
    const dynSavedPath = path.join(tempDir, 'dynamic-saved.html')
    const savedMessages: ExportedMessage[] = Array.from({ length: 2001 }, (_, i) =>
      makeMsg({
        id: i + 1,
        fromSelf: true,
        senderId: 100,
        senderKey: 'user:100',
        topicId: null,
        date: new Date(baseTime + i * 1000).toISOString(),
        dateUnix: Math.floor((baseTime + i * 1000) / 1000),
        savedPeerId: i % 2 === 0 ? -100111 : -100222,
        savedPeerName: i % 2 === 0 ? 'Alpha Source' : 'Beta Source',
        text: `Saved item #${i + 1}`,
      }),
    )

    await writeExportHtml(dynSavedPath, {
      chat: makeChat({
        id: 100,
        kind: 'saved',
        isForum: false,
        title: 'Saved Messages',
        avatarPath: null,
        membersCount: null,
        linkedChat: null,
        migratedFrom: null,
      }),
      topics: [],
      senders: makeSenders(),
      messages: savedMessages,
    })

    const dynSavedHtml = await fs.readFile(dynSavedPath, 'utf8')
    expect(dynSavedHtml).toContain('id="source-filter"')
    expect(dynSavedHtml).toContain('Alpha Source')
    expect(dynSavedHtml).toContain('Beta Source')
    expect(dynSavedHtml).toContain('avatar-saved')
    const dynSavedScript = extractExecutableScript(dynSavedHtml)
    expect(dynSavedScript).toContain('saved-source-pill')
    expect(() => new Function(dynSavedScript)).not.toThrow()
  })
})

describe('writeSelectedFormats', () => {
  it('writes requested formats (deduplicating format names) and returns written file paths', async () => {
    const outDir = path.join(tempDir, 'bundle')
    const payload: ExportWriterPayload = {
      chat: makeChat(),
      topics: makeTopics(),
      senders: makeSenders(),
      messages: [makeMsg({ id: 1, text: 'Hello all formats' })],
    }

    const written = await writeSelectedFormats(
      outDir,
      ['jsonl', 'json', 'md', 'html', 'json'],
      payload,
    )

    expect(written).toEqual([
      path.join(outDir, 'messages.jsonl'),
      path.join(outDir, 'messages.json'),
      path.join(outDir, 'export.md'),
      path.join(outDir, 'export.html'),
    ])

    for (const file of written) {
      const stat = await fs.stat(file)
      expect(stat.size).toBeGreaterThan(0)
    }
  })
})
