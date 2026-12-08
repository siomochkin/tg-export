import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  ExportedChat,
  ExportedMessage,
  ExportedSender,
  ExportedTopic,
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
    expect(parsed.schemaVersion).toBe('1.0.0')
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
