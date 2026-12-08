import {
  Long,
  Message,
  PeersIndex,
  tl,
  type TelegramClient,
} from '@mtcute/node'
import { getClientRateLimiter } from './client.js'
import { withFloodWaitRetry } from './errors.js'

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (err instanceof DOMException && err.name === 'AbortError') return true
  if (err instanceof Error) {
    return err.name === 'AbortError' || err.message === 'Aborted'
  }
  if (
    err &&
    typeof err === 'object' &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  ) {
    return true
  }
  return false
}

interface HistoryOffset {
  id: number
  date: number
}

export interface HistoryFetchOptions {
  minId?: number
  maxId?: number
  fromDate?: Date | null
  toDate?: Date | null
  abortSignal?: AbortSignal
  onFloodWait?: (seconds: number, attempt: number, reason: string) => void
  chunkSize?: number
}

export interface MigratedHistoryOptions extends HistoryFetchOptions {
  includeMigrated?: boolean
  migratedMaxId?: number
  skipPrimary?: boolean
  skipMigrated?: boolean
  onPhaseChange?: (phase: 'messages' | 'migrated_messages') => void
  onWarning?: (msg: string) => void
  onMigratedError?: (err: unknown) => void
}

export interface GroupHistoryItem {
  message: Message
  sourceChatId: number
  isFromMigratedGroup: boolean
}

export interface ChannelCommentsFetchOptions {
  abortSignal?: AbortSignal
  onFloodWait?: (seconds: number, attempt: number, reason: string) => void
  onWarning?: (msg: string) => void
  chunkSize?: number
}

function formatErrorDetail(err: unknown): string {
  if (tl.RpcError.is(err)) {
    return `${err.code} ${err.text}`
  }
  if (err instanceof Error) {
    return err.message
  }
  return String(err)
}

function normalizeBasicGroupId(chatId: number): number {
  return chatId > 0 ? -chatId : chatId
}

export async function* iterChatHistorySafe(
  client: TelegramClient,
  chatId: number,
  opts: HistoryFetchOptions = {},
): AsyncGenerator<Message> {
  const chunkSize = Math.max(1, Math.min(100, opts.chunkSize ?? 100))
  const minId = opts.minId ?? 0
  const maxId = opts.maxId ?? 0
  const fromDateMs = opts.fromDate ? opts.fromDate.getTime() : null
  const toDateMs = opts.toDate ? opts.toDate.getTime() : null
  const rateLimiter = getClientRateLimiter(client)

  let offset: HistoryOffset | undefined =
    maxId > 0 ? { id: maxId, date: 0 } : undefined
  let lastOffsetId: number | undefined = maxId > 0 ? maxId : undefined

  while (true) {
    if (opts.abortSignal?.aborted) {
      return
    }

    let chunk: Awaited<ReturnType<TelegramClient['getHistory']>>
    try {
      const currentOffset = offset
      chunk = await withFloodWaitRetry(
        () =>
          client.getHistory(chatId, {
            limit: chunkSize,
            offset: currentOffset,
            minId,
            maxId,
          }),
        {
          onFloodWait: opts.onFloodWait,
          abortSignal: opts.abortSignal,
          rateLimiter,
          middlewareHandledFloodWait: Boolean(rateLimiter),
          bucket: 'history',
        },
      )
    } catch (err) {
      if (isAbortError(err, opts.abortSignal)) {
        return
      }
      throw err
    }

    if (chunk.length === 0) {
      return
    }

    for (const msg of chunk) {
      if (opts.abortSignal?.aborted) {
        return
      }

      const msgTimeMs = msg.date.getTime()
      if (fromDateMs !== null && msgTimeMs < fromDateMs) {
        return
      }
      if (toDateMs !== null && msgTimeMs > toDateMs) {
        continue
      }

      yield msg
    }

    const lastMsg = chunk[chunk.length - 1]
    if (!lastMsg) {
      return
    }

    const hasNextProp = 'next' in chunk
    const nextOffset: HistoryOffset | undefined = hasNextProp
      ? chunk.next
      : {
          id: lastMsg.id,
          date: Math.floor(lastMsg.date.getTime() / 1000),
        }

    if (!nextOffset) {
      return
    }
    if (lastOffsetId !== undefined && nextOffset.id >= lastOffsetId) {
      return
    }
    if (lastMsg.id <= 1 || (minId > 0 && lastMsg.id <= minId + 1)) {
      return
    }

    lastOffsetId = nextOffset.id
    offset = nextOffset
  }
}

export async function* iterGroupWithMigratedHistory(
  client: TelegramClient,
  chatId: number,
  migratedFrom: { chatId: number; maxMessageId: number } | null,
  opts: MigratedHistoryOptions = {},
): AsyncGenerator<GroupHistoryItem> {
  if (!opts.skipPrimary) {
    if (opts.abortSignal?.aborted) {
      return
    }
    opts.onPhaseChange?.('messages')
    for await (const message of iterChatHistorySafe(client, chatId, {
      minId: opts.minId,
      maxId: opts.maxId,
      fromDate: opts.fromDate,
      toDate: opts.toDate,
      abortSignal: opts.abortSignal,
      onFloodWait: opts.onFloodWait,
      chunkSize: opts.chunkSize,
    })) {
      yield {
        message,
        sourceChatId: chatId,
        isFromMigratedGroup: false,
      }
    }
  }

  if (opts.abortSignal?.aborted) {
    return
  }

  const includeMigrated = opts.includeMigrated !== false
  if (!includeMigrated || !migratedFrom || opts.skipMigrated) {
    return
  }

  const migratedChatId = normalizeBasicGroupId(migratedFrom.chatId)
  const migratedMaxId =
    opts.migratedMaxId !== undefined
      ? opts.migratedMaxId
      : migratedFrom.maxMessageId > 0
        ? migratedFrom.maxMessageId + 1
        : 0

  opts.onPhaseChange?.('migrated_messages')

  try {
    for await (const message of iterChatHistorySafe(client, migratedChatId, {
      minId: 0,
      maxId: migratedMaxId,
      fromDate: opts.fromDate,
      toDate: opts.toDate,
      abortSignal: opts.abortSignal,
      onFloodWait: opts.onFloodWait,
      chunkSize: opts.chunkSize,
    })) {
      yield {
        message,
        sourceChatId: migratedChatId,
        isFromMigratedGroup: true,
      }
    }
  } catch (err) {
    if (isAbortError(err, opts.abortSignal)) {
      return
    }
    opts.onMigratedError?.(err)
    opts.onWarning?.(
      `Could not fetch pre-migration history from basic group ${migratedChatId}: ${formatErrorDetail(err)}`,
    )
  }
}

export async function* iterChannelPostCommentsSafe(
  client: TelegramClient,
  channelId: number,
  postId: number,
  opts: ChannelCommentsFetchOptions = {},
): AsyncGenerator<Message> {
  if (opts.abortSignal?.aborted) {
    return
  }

  if (
    typeof client.resolvePeer !== 'function' ||
    typeof client.call !== 'function'
  ) {
    opts.onWarning?.(
      `Could not fetch comments for channel ${channelId} post #${postId}: client does not support resolvePeer/call`,
    )
    return
  }

  const rateLimiter = getClientRateLimiter(client)
  let inputPeer: tl.TypeInputPeer
  try {
    inputPeer = await withFloodWaitRetry(() => client.resolvePeer(channelId), {
      onFloodWait: opts.onFloodWait,
      abortSignal: opts.abortSignal,
      rateLimiter,
      middlewareHandledFloodWait: Boolean(rateLimiter),
      bucket: 'metadata',
    })
  } catch (err) {
    if (isAbortError(err, opts.abortSignal)) {
      return
    }
    opts.onWarning?.(
      `Could not resolve channel ${channelId} for post #${postId} comments: ${formatErrorDetail(err)}`,
    )
    return
  }

  const chunkSize = Math.max(1, Math.min(100, opts.chunkSize ?? 100))
  let offsetId = 0
  let offsetDate = 0
  let lastOffsetId: number | undefined
  let totalYielded = 0

  while (true) {
    if (opts.abortSignal?.aborted) {
      return
    }

    let res: tl.messages.TypeMessages
    try {
      const currentOffsetId = offsetId
      const currentOffsetDate = offsetDate
      res = await withFloodWaitRetry(
        () =>
          client.call({
            _: 'messages.getReplies',
            peer: inputPeer,
            msgId: postId,
            offsetId: currentOffsetId,
            offsetDate: currentOffsetDate,
            addOffset: 0,
            limit: chunkSize,
            maxId: 0,
            minId: 0,
            hash: Long.ZERO,
          }),
        {
          onFloodWait: opts.onFloodWait,
          abortSignal: opts.abortSignal,
          rateLimiter,
          middlewareHandledFloodWait: Boolean(rateLimiter),
          bucket: 'comments',
        },
      )
    } catch (err) {
      if (isAbortError(err, opts.abortSignal)) {
        return
      }
      opts.onWarning?.(
        `Could not fetch comments for channel ${channelId} post #${postId}: ${formatErrorDetail(err)}`,
      )
      return
    }

    if (!res || res._ === 'messages.messagesNotModified') {
      break
    }

    const rawMessages = res.messages ?? []
    if (rawMessages.length === 0) {
      break
    }

    const peers = PeersIndex.from(res)
    const parsed: Message[] = []
    for (const raw of rawMessages) {
      if (!raw || raw._ === 'messageEmpty') continue
      parsed.push(new Message(raw, peers))
    }

    if (parsed.length === 0) {
      break
    }

    for (const msg of parsed) {
      if (opts.abortSignal?.aborted) {
        return
      }
      totalYielded += 1
      yield msg
    }

    const last = parsed[parsed.length - 1]
    if (!last) {
      break
    }

    if (lastOffsetId !== undefined && last.id >= lastOffsetId) {
      break
    }
    if (last.id <= 1) {
      break
    }
    if (res._ === 'messages.messages' && rawMessages.length < chunkSize) {
      break
    }
    if (
      (res._ === 'messages.channelMessages' ||
        res._ === 'messages.messagesSlice') &&
      !res.inexact &&
      typeof res.count === 'number' &&
      res.count > 0 &&
      totalYielded >= res.count
    ) {
      break
    }

    lastOffsetId = last.id
    offsetId = last.id
    offsetDate = last.raw.date ?? Math.floor(last.date.getTime() / 1000)
  }
}
