import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  FileDownloadLocation,
  Message,
  TelegramClient,
  User,
} from '@mtcute/node'
import {
  EXPORT_SCHEMA_VERSION,
  EXPORTER_VERSION,
  isGroupChatKind,
  type ChannelCommentsMode,
  type DiscoveredChat,
  type ExportFormat,
  type ExportManifest,
  type ExportOptions,
  type ExportProgressEvent,
  type ExportState,
  type ExportStats,
  type ExportedChat,
  type ExportedMessage,
  type ExportedSender,
  type ExportedTopic,
} from './schema.js'
import {
  mergeSenderRecords,
  serializeMessage,
  serializePeerAsSender,
  type SerializedMessageBundle,
} from './serializer.js'
import {
  createInitialState,
  getGroupOutputDir,
  loadExportState,
  recordExportedMessageId,
  saveExportState,
  writeJsonAtomic,
} from './state.js'
import {
  appendMessagesJsonl,
  deduplicateAndSortMessages,
  readMessagesJsonl,
  rewriteCanonicalJsonl,
  writeSelectedFormats,
} from './writers/index.js'
import { getClientRateLimiter } from '../telegram/client.js'
import {
  fetchForumTopics,
  fetchFullChatDetails,
  fetchGroupMembers,
} from '../telegram/groups.js'
import {
  iterChannelPostCommentsSafe,
  iterChatHistorySafe,
  iterGroupWithMigratedHistory,
} from '../telegram/history.js'
import {
  MediaDownloadManager,
  type MediaDownloadRequest,
} from '../telegram/media.js'
import { openTakeoutSession } from '../telegram/takeout.js'

const MESSAGE_BATCH_SIZE = 50

export interface ExportGroupResult {
  chat: ExportedChat
  outputDir: string
  stats: ExportStats
  manifest: ExportManifest
  interrupted: boolean
}

export type ExportChatResult = ExportGroupResult

export interface ExportGroupsCallbacks {
  onProgress?: (event: ExportProgressEvent) => void
  abortSignal?: AbortSignal
}

export type ExportChatsCallbacks = ExportGroupsCallbacks

interface PendingAvatar {
  location: FileDownloadLocation
  uniqueId: string | null
}

interface PendingBatchItem {
  bundle: SerializedMessageBundle
  rawMessage: Message
}

function safeGet<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}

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

function postHasComments(rawMsg: Message, exportedMsg: ExportedMessage): boolean {
  const replies = safeGet(() => rawMsg.replies ?? null, null)
  if (replies) {
    if (replies.hasComments && replies.count > 0) {
      return true
    }
    if (replies.hasComments === false) {
      return false
    }
  }
  return (exportedMsg.repliesCount ?? 0) > 0
}

function buildLinkedDiscussionTarget(
  channel: ExportedChat,
  linked: NonNullable<ExportedChat['linkedChat']>,
): DiscoveredChat {
  return {
    id: linked.id,
    title: linked.title || `${channel.title} Discussion`,
    username: linked.username ?? null,
    kind: 'supergroup',
    isForum: false,
    isArchived: false,
    isPinned: false,
    isCreator: false,
    isAdmin: false,
    isMember: false,
    hasContentProtection: false,
    membersCount: null,
    unreadCount: 0,
    lastMessageDate: null,
    linkedChatId: channel.id,
    linkedChatTitle: channel.title,
    migratedFromChatId: null,
    migratedToChatId: null,
    hasPhoto: false,
    isResolvedOutsideDialogs: true,
  }
}

function fallbackChatFromDiscovered(group: DiscoveredChat): ExportedChat {
  return {
    id: group.id,
    title: group.title,
    username: group.username,
    usernames: group.username ? [group.username] : [],
    kind: group.kind,
    isForum: group.isForum,
    isArchived: group.isArchived,
    isVerified: Boolean(group.isVerified),
    isCreator: group.isCreator,
    isAdmin: group.isAdmin,
    hasContentProtection: group.hasContentProtection,
    membersCount: group.membersCount,
    description: null,
    linkedChat: group.linkedChatId
      ? {
          id: group.linkedChatId,
          title: group.linkedChatTitle ?? '',
          username: null,
        }
      : null,
    migratedFrom: group.migratedFromChatId
      ? {
          chatId: group.migratedFromChatId,
          maxMessageId: 0,
        }
      : null,
    avatarPath: null,
    ...(group.phoneNumber !== undefined ? { phoneNumber: group.phoneNumber } : {}),
    ...(group.isBot !== undefined ? { isBot: group.isBot } : {}),
    ...(group.isDeleted !== undefined ? { isDeleted: group.isDeleted } : {}),
    ...(group.isSupport !== undefined ? { isSupport: group.isSupport } : {}),
  }
}

async function readJsonIfExists<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    return JSON.parse(raw) as T
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    return null
  }
}

async function loadExistingSenders(sendersPath: string): Promise<Map<string, ExportedSender>> {
  const map = new Map<string, ExportedSender>()
  const parsed = await readJsonIfExists<Record<string, ExportedSender>>(sendersPath)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return map
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (value && typeof value === 'object' && typeof value.key === 'string') {
      map.set(value.key || key, value)
    }
  }
  return map
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  abortSignal: AbortSignal | undefined,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const limit = Math.max(1, Math.min(concurrency, items.length))
  let nextIndex = 0

  const runners = Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      if (abortSignal?.aborted) return
      const idx = nextIndex++
      const item = items[idx]
      if (item === undefined) return
      await worker(item)
    }
  })

  await Promise.all(runners)
}

function buildSortedSendersRecord(
  sendersMap: Map<string, ExportedSender>,
): Record<string, ExportedSender> {
  const sortedKeys = Array.from(sendersMap.keys()).sort()
  const record: Record<string, ExportedSender> = {}
  for (const key of sortedKeys) {
    const sender = sendersMap.get(key)
    if (sender) {
      record[key] = sender
    }
  }
  return record
}

function computeExportStats(params: {
  messages: ExportedMessage[]
  topics: ExportedTopic[]
  chat: ExportedChat
  senders: Record<string, ExportedSender>
  mediaRunStats: {
    downloaded: number
    deduplicated: number
    skipped: number
    failed: number
    bytesDownloaded: number
    avatarsDownloaded: number
  }
  durationMs: number
  floodWaitsCount: number
  floodWaitTotalSeconds: number
}): ExportStats {
  const {
    messages,
    topics,
    chat,
    senders,
    mediaRunStats,
    durationMs,
    floodWaitsCount,
    floodWaitTotalSeconds,
  } = params

  let migratedMessages = 0
  let serviceMessages = 0
  let ownerMessages = 0
  let commentsCount = 0
  let mediaTotal = 0
  let mediaDownloaded = 0
  let mediaSkipped = 0
  let mediaFailed = 0
  let downloadedWithPath = 0
  const uniqueSenderKeys = new Set<string>()
  const uniqueDownloadedPaths = new Set<string>()

  const countMedia = (media: ExportedMessage['media']): void => {
    if (!media || !media.downloadable) return
    mediaTotal++
    if (media.downloadStatus === 'downloaded') {
      mediaDownloaded++
      if (media.localPath) {
        downloadedWithPath++
        uniqueDownloadedPaths.add(media.localPath)
      }
    } else if (media.downloadStatus === 'skipped') {
      mediaSkipped++
    } else if (media.downloadStatus === 'failed') {
      mediaFailed++
    }
  }

  for (const msg of messages) {
    if (msg.isFromMigratedGroup) migratedMessages++
    if (msg.isService) serviceMessages++
    if (msg.fromSelf) ownerMessages++
    if (msg.senderKey) uniqueSenderKeys.add(msg.senderKey)

    countMedia(msg.media)

    if (msg.comments && msg.comments.length > 0) {
      commentsCount += msg.comments.length
      for (const comment of msg.comments) {
        if (comment.senderKey) uniqueSenderKeys.add(comment.senderKey)
        countMedia(comment.media)
      }
    }
  }

  const dedupAcrossArchive = Math.max(0, downloadedWithPath - uniqueDownloadedPaths.size)
  const mediaDeduplicated = Math.max(mediaRunStats.deduplicated, dedupAcrossArchive)

  const uniqueAvatarPaths = new Set<string>()
  if (chat.avatarPath) uniqueAvatarPaths.add(chat.avatarPath)
  for (const sender of Object.values(senders)) {
    if (sender.avatarPath) uniqueAvatarPaths.add(sender.avatarPath)
  }
  const avatarsDownloaded = Math.max(mediaRunStats.avatarsDownloaded, uniqueAvatarPaths.size)

  return {
    totalMessages: messages.length,
    migratedMessages,
    serviceMessages,
    ownerMessages,
    commentsCount,
    uniqueSenders: uniqueSenderKeys.size,
    topicsCount: topics.length,
    mediaTotal,
    mediaDownloaded,
    mediaDeduplicated,
    mediaSkipped,
    mediaFailed,
    avatarsDownloaded,
    bytesDownloaded: mediaRunStats.bytesDownloaded,
    durationMs,
    floodWaitsCount,
    floodWaitTotalSeconds,
  }
}

export async function exportGroups(
  client: TelegramClient,
  self: User,
  groups: DiscoveredChat[],
  options: ExportOptions,
  callbacks: ExportGroupsCallbacks = {},
): Promise<ExportGroupResult[]> {
  const { onProgress, abortSignal } = callbacks
  const emit = (event: ExportProgressEvent): void => {
    onProgress?.(event)
  }

  const results: ExportGroupResult[] = []
  if (groups.length === 0) {
    return results
  }

  const organizeByType = options.organizeByType ?? true
  const channelCommentsMode: ChannelCommentsMode = options.channelComments ?? 'none'
  const queue: DiscoveredChat[] = [...groups]
  const queuedIds = new Set<number>(queue.map((g) => g.id))

  const takeout = await openTakeoutSession(client, {
    enabled: options.useTakeout,
    files: options.downloadMedia || options.downloadAvatars,
    maxFileSize: options.maxMediaSizeBytes ?? undefined,
    onWarning: (message) => emit({ type: 'warning', message }),
  })

  const activeClient: TelegramClient = takeout.client
  const rateLimiter = getClientRateLimiter(activeClient) ?? getClientRateLimiter(client)
  let activeChatId: number | undefined
  let chatFloodWaits = 0
  let chatFloodWaitSeconds = 0
  let lastLimiterFloodWaitAt = 0

  let anyInterrupted = false
  let fatalError = false

  try {
    if (rateLimiter) {
      emit({
        type: 'rate_limit_info',
        summary: rateLimiter.getSummary(takeout.active),
        isTakeout: takeout.active,
      })

      rateLimiter.setFloodWaitListener((info) => {
        chatFloodWaits++
        chatFloodWaitSeconds += info.waitSeconds
        lastLimiterFloodWaitAt = Date.now()
        emit({
          type: 'flood_wait',
          chatId: activeChatId,
          seconds: info.waitSeconds,
          reason: `Telegram rate limit (${info.method})`,
          bucket: info.bucket,
          method: info.method,
          adaptedRateSummary: info.adaptedRateSummary,
          isTakeout: info.isTakeout,
        })
      })
    }

    for (let groupIndex = 0; groupIndex < queue.length; groupIndex++) {
      if (abortSignal?.aborted) {
        anyInterrupted = true
        break
      }

      const group = queue[groupIndex]!
      activeChatId = group.id
      chatFloodWaits = 0
      chatFloodWaitSeconds = 0
      lastLimiterFloodWaitAt = 0

      const startedAtMs = Date.now()
      const exportedAt = new Date().toISOString()
      const groupDir = getGroupOutputDir(options.outDir, group, { organizeByType })
      await fs.mkdir(groupDir, { recursive: true })

      emit({
        type: 'group_start',
        groupIndex,
        groupTotal: queue.length,
        group,
        outputDir: groupDir,
      })

      const jsonlPath = path.join(groupDir, 'messages.jsonl')
      const chatPath = path.join(groupDir, 'chat.json')
      const topicsPath = path.join(groupDir, 'topics.json')
      const sendersPath = path.join(groupDir, 'senders.json')
      const manifestPath = path.join(groupDir, 'manifest.json')

      const onFloodWait = (seconds: number, _attempt: number, reason: string): void => {
        if (rateLimiter && Date.now() - lastLimiterFloodWaitAt < 2_000) {
          return
        }
        chatFloodWaits++
        chatFloodWaitSeconds += seconds
        emit({ type: 'flood_wait', chatId: group.id, seconds, reason })
      }
      const onWarning = (message: string): void => {
        emit({ type: 'warning', chatId: group.id, message })
      }

      // 1. Load or initialize checkpoint state
      let state: ExportState
      if (options.fullReexport) {
        state = createInitialState(group.id, group.migratedFromChatId)
        await fs.rm(jsonlPath, { force: true })
      } else {
        state = await loadExportState(groupDir, group.id, group.migratedFromChatId)
      }

      // 2. Load existing senders (for incremental/resumed runs)
      const sendersMap = options.fullReexport
        ? new Map<string, ExportedSender>()
        : await loadExistingSenders(sendersPath)

      const senderAvatarLocations = new Map<string, PendingAvatar>()

      const registerSenderAvatar = (
        senderKey: string,
        location: FileDownloadLocation,
        uniqueId: string | null,
        preferOverride = false,
      ): void => {
        if (preferOverride || !senderAvatarLocations.has(senderKey)) {
          senderAvatarLocations.set(senderKey, { location, uniqueId })
        }
      }

      const mergeSender = (incoming: ExportedSender): void => {
        const merged = mergeSenderRecords(sendersMap.get(incoming.key), incoming)
        sendersMap.set(merged.key, merged)
      }

      // 3. Always ensure authenticated account owner (`self`) is in senders map with isSelf: true
      const selfSerialized = serializePeerAsSender(self, self.id)
      selfSerialized.sender.isSelf = true
      mergeSender(selfSerialized.sender)
      if (selfSerialized.avatar) {
        registerSenderAvatar(
          selfSerialized.avatar.senderKey,
          selfSerialized.avatar.location,
          selfSerialized.avatar.uniqueId,
        )
      }

      let chat: ExportedChat = fallbackChatFromDiscovered(group)
      let chatAvatarLocation: FileDownloadLocation | null = null
      let chatAvatarUniqueId: string | null = null
      let topics: ExportedTopic[] = []
      let interrupted = false

      // Preserve prior chat avatarPath across incremental runs (except Saved Messages, which uses the bookmark icon)
      if (!options.fullReexport && group.kind !== 'saved') {
        const previousChat = await readJsonIfExists<ExportedChat>(chatPath)
        if (previousChat?.avatarPath) {
          chat.avatarPath = previousChat.avatarPath
        }
      }

      // 4. Metadata phase
      if (!abortSignal?.aborted) {
        emit({ type: 'phase', chatId: group.id, phase: 'metadata', detail: group.title })
        try {
          const details = await fetchFullChatDetails(activeClient, group, {
            selfId: self.id,
            onFloodWait,
            abortSignal,
          })
          const priorAvatarPath = chat.avatarPath
          chat = details.chat
          if (chat.kind === 'saved') {
            chat.avatarPath = null
          } else if (!chat.avatarPath && priorAvatarPath) {
            chat.avatarPath = priorAvatarPath
          }
          chatAvatarLocation = details.avatarLocation
          chatAvatarUniqueId = details.avatarUniqueId
          if (details.peerSender) {
            mergeSender(details.peerSender)
            if (details.avatarLocation) {
              registerSenderAvatar(
                details.peerSender.key,
                details.avatarLocation,
                details.avatarUniqueId,
                true,
              )
            }
          }
          if (chat.migratedFrom && state.migratedGroupId === null) {
            state.migratedGroupId = chat.migratedFrom.chatId
          }
          if (abortSignal?.aborted) {
            interrupted = true
          }
        } catch (err) {
          if (isAbortError(err, abortSignal)) {
            interrupted = true
          } else {
            throw err
          }
        }
      } else {
        interrupted = true
      }

      // Dynamically enqueue linked discussion group when exporting channel comments separately
      if (
        !interrupted &&
        chat.kind === 'channel' &&
        (channelCommentsMode === 'separate' || channelCommentsMode === 'both') &&
        chat.linkedChat &&
        !queuedIds.has(chat.linkedChat.id)
      ) {
        queuedIds.add(chat.linkedChat.id)
        queue.push(buildLinkedDiscussionTarget(chat, chat.linkedChat))
      }

      // 5. Topics phase (forums)
      if (!interrupted && chat.isForum) {
        emit({ type: 'phase', chatId: group.id, phase: 'topics' })
        try {
          topics = await fetchForumTopics(activeClient, group.id, {
            onFloodWait,
            abortSignal,
          })
          if (abortSignal?.aborted) {
            interrupted = true
          }
          if (topics.length > 0) {
            await writeJsonAtomic(topicsPath, topics)
          } else if (!options.fullReexport) {
            const existingTopics = await readJsonIfExists<ExportedTopic[]>(topicsPath)
            if (Array.isArray(existingTopics) && existingTopics.length > 0) {
              topics = existingTopics
            }
          }
        } catch (err) {
          if (isAbortError(err, abortSignal)) {
            interrupted = true
            if (!options.fullReexport) {
              const existingTopics = await readJsonIfExists<ExportedTopic[]>(topicsPath)
              if (Array.isArray(existingTopics) && existingTopics.length > 0) {
                topics = existingTopics
              }
            }
          } else {
            throw err
          }
        }
      } else if (!options.fullReexport && chat.isForum) {
        const existingTopics = await readJsonIfExists<ExportedTopic[]>(topicsPath)
        if (Array.isArray(existingTopics)) {
          topics = existingTopics
        }
      }

      // 6. Members phase (groups & admin/creator channels only)
      const shouldFetchMembers =
        isGroupChatKind(chat.kind) ||
        (chat.kind === 'channel' && (chat.isAdmin || chat.isCreator))

      if (!interrupted && shouldFetchMembers) {
        emit({ type: 'phase', chatId: group.id, phase: 'members' })
        try {
          const memberEntries = await fetchGroupMembers(activeClient, group.id, self.id, {
            onFloodWait,
            abortSignal,
            onWarning,
          })
          for (const entry of memberEntries) {
            mergeSender(entry.sender)
            if (entry.avatarLocation) {
              registerSenderAvatar(
                entry.sender.key,
                entry.avatarLocation,
                entry.avatarUniqueId,
              )
            }
          }
          if (abortSignal?.aborted) {
            interrupted = true
          }
        } catch (err) {
          if (isAbortError(err, abortSignal)) {
            interrupted = true
          } else {
            throw err
          }
        }
      }

      // 7. Create MediaDownloadManager
      const mediaManager = new MediaDownloadManager({
        client: activeClient,
        groupDir,
        state,
        concurrency: Math.max(1, options.concurrency),
        maxMediaSizeBytes: options.maxMediaSizeBytes,
        allowedCategories: options.mediaTypes,
        abortSignal,
        onFloodWait,
        onProgress: (snapshot) => {
          emit({
            type: 'media_progress',
            chatId: group.id,
            downloaded: snapshot.downloaded,
            deduplicated: snapshot.deduplicated,
            skipped: snapshot.skipped,
            failed: snapshot.failed,
            totalQueued: snapshot.totalQueued,
            bytesDownloaded: snapshot.bytesDownloaded,
          })
        },
      })

      // 8. Retry previously failed media if requested
      if (!interrupted && options.retryFailed && state.failedMedia.length > 0) {
        emit({
          type: 'phase',
          chatId: group.id,
          phase: 'media',
          detail: `Retrying ${state.failedMedia.length} failed media item(s)`,
        })
        try {
          const retryResult = await mediaManager.retryFailedMedia([...state.failedMedia])
          if (retryResult.updatedPaths.size > 0) {
            const existingMessages = await readMessagesJsonl(jsonlPath)
            let patched = false
            for (const msg of existingMessages) {
              const key = `${msg.sourceChatId}:${msg.id}`
              const newPath = retryResult.updatedPaths.get(key)
              if (newPath && msg.media) {
                msg.media.localPath = newPath
                msg.media.downloadStatus = 'downloaded'
                delete msg.media.downloadError
                patched = true
              }
              if (msg.comments && msg.comments.length > 0) {
                for (const comment of msg.comments) {
                  const commentKey = `${comment.sourceChatId}:${comment.id}`
                  const commentNewPath = retryResult.updatedPaths.get(commentKey)
                  if (commentNewPath && comment.media) {
                    comment.media.localPath = commentNewPath
                    comment.media.downloadStatus = 'downloaded'
                    delete comment.media.downloadError
                    patched = true
                  }
                }
              }
            }
            if (patched) {
              await rewriteCanonicalJsonl(jsonlPath, existingMessages)
            }
          }
          if (abortSignal?.aborted) {
            interrupted = true
          }
          await saveExportState(groupDir, state)
        } catch (err) {
          if (isAbortError(err, abortSignal)) {
            interrupted = true
            await saveExportState(groupDir, state)
          } else {
            throw err
          }
        }
      }

      // 9 & 10. Stream messages in batches with checkpoints
      let fetchedCount = 0
      let migratedCount = 0
      let currentDate: string | undefined

      const shouldFetchInlineComments =
        chat.kind === 'channel' &&
        (channelCommentsMode === 'inline' || channelCommentsMode === 'both')

      const flushBatch = async (
        batch: PendingBatchItem[],
        batchOpts?: {
          deferNewestCursor?: boolean
          onDeferredNewest?: (msgId: number) => void
        },
      ): Promise<boolean> => {
        if (batch.length === 0) return true

        if (options.downloadMedia) {
          const mediaRequests: MediaDownloadRequest[] = []
          for (const { bundle } of batch) {
            if (!bundle.mediaDownload) continue
            mediaRequests.push({
              chatId: group.id,
              sourceChatId: bundle.mediaDownload.sourceChatId,
              messageId: bundle.mediaDownload.messageId,
              isFromMigratedGroup: bundle.message.isFromMigratedGroup,
              category: bundle.mediaDownload.category,
              location: bundle.mediaDownload.location,
              fileUniqueId: bundle.mediaDownload.fileUniqueId,
              fileName: bundle.mediaDownload.fileName,
              mimeType: bundle.mediaDownload.mimeType,
              fileSize: bundle.mediaDownload.fileSize,
            })
          }

          if (mediaRequests.length > 0) {
            const downloadResults = await mediaManager.downloadMediaBatch(mediaRequests)
            if (abortSignal?.aborted) {
              // Persist any files already added to state.fileIndex, but do not advance message cursor
              await saveExportState(groupDir, state)
              return false
            }

            for (const { bundle } of batch) {
              if (!bundle.mediaDownload || !bundle.message.media) continue
              const key = `${bundle.mediaDownload.sourceChatId}:${bundle.mediaDownload.messageId}`
              const res = downloadResults.get(key)
              if (res) {
                bundle.message.media.downloadStatus = res.status
                bundle.message.media.localPath = res.localPath
                if (res.error) {
                  bundle.message.media.downloadError = res.error
                } else {
                  delete bundle.message.media.downloadError
                }
              }
            }
          }
        } else {
          for (const { bundle } of batch) {
            if (bundle.message.media && bundle.message.media.downloadable) {
              bundle.message.media.downloadStatus = 'skipped'
              bundle.message.media.localPath = null
            }
          }
        }

        if (abortSignal?.aborted) {
          await saveExportState(groupDir, state)
          return false
        }

        // Fetch inline channel comments (and comment media) before appending posts to messages.jsonl
        if (shouldFetchInlineComments) {
          let lastCommentPhaseEmitAt = 0
          for (const { bundle, rawMessage } of batch) {
            if (bundle.message.isFromMigratedGroup) continue
            if (!postHasComments(rawMessage, bundle.message)) continue

            if (abortSignal?.aborted) {
              await saveExportState(groupDir, state)
              return false
            }

            const now = Date.now()
            if (lastCommentPhaseEmitAt === 0 || now - lastCommentPhaseEmitAt >= 250) {
              lastCommentPhaseEmitAt = now
              emit({
                type: 'phase',
                chatId: group.id,
                phase: 'comments',
                detail: `Post #${bundle.message.id}`,
              })
            }

            const postDiscussionId = safeGet(
              () => rawMessage.replies?.discussion ?? null,
              null,
            )

            const commentBundles: SerializedMessageBundle[] = []
            for await (const commentMsg of iterChannelPostCommentsSafe(
              activeClient,
              group.id,
              bundle.message.id,
              {
                abortSignal,
                onFloodWait,
                onWarning,
              },
            )) {
              if (abortSignal?.aborted) {
                await saveExportState(groupDir, state)
                return false
              }

              const commentSourceChatId =
                safeGet(() => commentMsg.chat?.id ?? null, null) ??
                postDiscussionId ??
                chat.linkedChat?.id ??
                group.id

              const commentBundle = serializeMessage(commentMsg, {
                chatId: group.id,
                sourceChatId: commentSourceChatId,
                isFromMigratedGroup: false,
                selfId: self.id,
                isForum: false,
                chatKind: 'supergroup',
                isComment: true,
                parentPostId: bundle.message.id,
              })

              for (const sender of commentBundle.senders) {
                mergeSender(sender)
              }
              for (const av of commentBundle.avatars) {
                registerSenderAvatar(av.senderKey, av.location, av.uniqueId)
              }

              commentBundles.push(commentBundle)
            }

            if (abortSignal?.aborted) {
              await saveExportState(groupDir, state)
              return false
            }

            if (commentBundles.length > 0) {
              if (options.downloadMedia) {
                const commentMediaRequests: MediaDownloadRequest[] = []
                for (const cb of commentBundles) {
                  if (!cb.mediaDownload) continue
                  commentMediaRequests.push({
                    chatId: group.id,
                    sourceChatId: cb.mediaDownload.sourceChatId,
                    messageId: cb.mediaDownload.messageId,
                    isFromMigratedGroup: false,
                    isComment: true,
                    category: cb.mediaDownload.category,
                    location: cb.mediaDownload.location,
                    fileUniqueId: cb.mediaDownload.fileUniqueId,
                    fileName: cb.mediaDownload.fileName,
                    mimeType: cb.mediaDownload.mimeType,
                    fileSize: cb.mediaDownload.fileSize,
                  })
                }

                if (commentMediaRequests.length > 0) {
                  const commentDownloadResults =
                    await mediaManager.downloadMediaBatch(commentMediaRequests)
                  if (abortSignal?.aborted) {
                    await saveExportState(groupDir, state)
                    return false
                  }

                  for (const cb of commentBundles) {
                    if (!cb.mediaDownload || !cb.message.media) continue
                    const key = `${cb.mediaDownload.sourceChatId}:${cb.mediaDownload.messageId}`
                    const res = commentDownloadResults.get(key)
                    if (res) {
                      cb.message.media.downloadStatus = res.status
                      cb.message.media.localPath = res.localPath
                      if (res.error) {
                        cb.message.media.downloadError = res.error
                      } else {
                        delete cb.message.media.downloadError
                      }
                    }
                  }
                }
              } else {
                for (const cb of commentBundles) {
                  if (cb.message.media && cb.message.media.downloadable) {
                    cb.message.media.downloadStatus = 'skipped'
                    cb.message.media.localPath = null
                  }
                }
              }

              const dedupedComments = new Map<string, ExportedMessage>()
              for (const cb of commentBundles) {
                dedupedComments.set(`${cb.message.sourceChatId}:${cb.message.id}`, cb.message)
              }
              const sortedComments = Array.from(dedupedComments.values()).sort((a, b) => {
                if (a.dateUnix !== b.dateUnix) return a.dateUnix - b.dateUnix
                if (a.id !== b.id) return a.id - b.id
                return a.sourceChatId - b.sourceChatId
              })

              bundle.message.comments = sortedComments
            }
          }
        }

        if (abortSignal?.aborted) {
          await saveExportState(groupDir, state)
          return false
        }

        await appendMessagesJsonl(
          jsonlPath,
          batch.map((b) => b.bundle.message),
        )
        for (const { bundle } of batch) {
          if (!bundle.message.isFromMigratedGroup && batchOpts?.deferNewestCursor) {
            if (
              state.oldestExportedMsgId === null ||
              bundle.message.id < state.oldestExportedMsgId
            ) {
              state.oldestExportedMsgId = bundle.message.id
            }
            batchOpts.onDeferredNewest?.(bundle.message.id)
          } else {
            recordExportedMessageId(
              state,
              bundle.message.id,
              bundle.message.isFromMigratedGroup,
            )
          }
        }
        await saveExportState(groupDir, state)

        emit({
          type: 'messages_progress',
          chatId: group.id,
          fetchedCount,
          migratedCount,
          currentDate,
        })
        return true
      }

      const consumeMessageStream = async (
        stream: AsyncIterable<{
          message: Parameters<typeof serializeMessage>[0]
          sourceChatId: number
          isFromMigratedGroup: boolean
        }>,
        streamOpts: { deferNewestCursor?: boolean } = {},
      ): Promise<boolean> => {
        if (abortSignal?.aborted) {
          interrupted = true
          await saveExportState(groupDir, state)
          return false
        }

        const deferNewestCursor = Boolean(streamOpts.deferNewestCursor)
        let pendingNewestId: number | null = null
        const recordDeferredNewest = (msgId: number): void => {
          if (pendingNewestId === null || msgId > pendingNewestId) {
            pendingNewestId = msgId
          }
        }

        let batch: PendingBatchItem[] = []
        try {
          for await (const item of stream) {
            if (abortSignal?.aborted) {
              interrupted = true
              await saveExportState(groupDir, state)
              return false
            }

            const bundle = serializeMessage(item.message, {
              chatId: group.id,
              sourceChatId: item.sourceChatId,
              isFromMigratedGroup: item.isFromMigratedGroup,
              selfId: self.id,
              isForum: chat.isForum,
              chatKind: chat.kind,
            })

            for (const sender of bundle.senders) {
              mergeSender(sender)
            }
            for (const av of bundle.avatars) {
              registerSenderAvatar(av.senderKey, av.location, av.uniqueId)
            }

            batch.push({ bundle, rawMessage: item.message })
            fetchedCount++
            if (item.isFromMigratedGroup) migratedCount++
            currentDate = bundle.message.date

            if (batch.length >= MESSAGE_BATCH_SIZE) {
              const committed = await flushBatch(batch, {
                deferNewestCursor,
                onDeferredNewest: recordDeferredNewest,
              })
              batch = []
              if (!committed) {
                interrupted = true
                return false
              }
            }
          }

          if (abortSignal?.aborted) {
            interrupted = true
            await saveExportState(groupDir, state)
            return false
          }

          if (batch.length > 0) {
            const committed = await flushBatch(batch, {
              deferNewestCursor,
              onDeferredNewest: recordDeferredNewest,
            })
            if (!committed) {
              interrupted = true
              return false
            }
          }

          if (abortSignal?.aborted) {
            interrupted = true
            await saveExportState(groupDir, state)
            return false
          }

          if (deferNewestCursor && pendingNewestId !== null) {
            state.newestExportedMsgId =
              state.newestExportedMsgId === null
                ? pendingNewestId
                : Math.max(state.newestExportedMsgId, pendingNewestId)
            await saveExportState(groupDir, state)
          }

          return true
        } catch (err) {
          if (isAbortError(err, abortSignal)) {
            interrupted = true
            await saveExportState(groupDir, state)
            return false
          }
          throw err
        }
      }

      if (!interrupted) {
        const onPhaseChange = (phase: 'messages' | 'migrated_messages'): void => {
          emit({ type: 'phase', chatId: group.id, phase })
        }

        let migratedFetchFailed = false
        const onMigratedError = (): void => {
          migratedFetchFailed = true
        }

        const needsMigrated =
          options.includeMigrated &&
          chat.migratedFrom !== null &&
          !state.migratedGroupCompleted

        if (state.completedFullBackfill && !options.fullReexport) {
          // Incremental sync: fetch messages newer than newestExportedMsgId
          emit({
            type: 'phase',
            chatId: group.id,
            phase: 'messages',
            detail:
              state.newestExportedMsgId !== null
                ? `Incremental sync after msg #${state.newestExportedMsgId}`
                : 'Incremental sync',
          })

          const completed = await consumeMessageStream(
            iterGroupWithMigratedHistory(activeClient, group.id, chat.migratedFrom, {
              minId: state.newestExportedMsgId ?? 0,
              fromDate: options.fromDate,
              toDate: options.toDate,
              includeMigrated: needsMigrated,
              skipMigrated: !needsMigrated,
              migratedMaxId: state.oldestMigratedMsgId ?? undefined,
              abortSignal,
              onFloodWait,
              onPhaseChange,
              onWarning,
              onMigratedError,
            }),
            { deferNewestCursor: true },
          )

          if (completed && !interrupted && !abortSignal?.aborted) {
            if (
              options.fromDate === null &&
              !migratedFetchFailed &&
              (needsMigrated || !chat.migratedFrom)
            ) {
              state.migratedGroupCompleted = true
            }
          }
        } else if (
          !options.fullReexport &&
          (state.oldestExportedMsgId !== null || state.oldestMigratedMsgId !== null)
        ) {
          // Resume interrupted backfill:
          // 1) Sweep any newer messages that arrived while paused
          if (state.newestExportedMsgId !== null) {
            emit({
              type: 'phase',
              chatId: group.id,
              phase: 'messages',
              detail: `Checking new messages after msg #${state.newestExportedMsgId}`,
            })
            const newerStream = async function* () {
              for await (const msg of iterChatHistorySafe(activeClient, group.id, {
                minId: state.newestExportedMsgId ?? undefined,
                fromDate: options.fromDate,
                toDate: options.toDate,
                abortSignal,
                onFloodWait,
              })) {
                yield {
                  message: msg,
                  sourceChatId: group.id,
                  isFromMigratedGroup: false,
                }
              }
            }
            await consumeMessageStream(newerStream(), { deferNewestCursor: true })
          }

          // 2) Continue historical backfill from saved oldest cursor
          if (!interrupted && !abortSignal?.aborted) {
            const resumingMigratedOnly = state.oldestMigratedMsgId !== null
            emit({
              type: 'phase',
              chatId: group.id,
              phase: resumingMigratedOnly ? 'migrated_messages' : 'messages',
              detail: resumingMigratedOnly
                ? `Resuming pre-migration backfill before msg #${state.oldestMigratedMsgId}`
                : `Resuming backfill before msg #${state.oldestExportedMsgId}`,
            })

            const completed = await consumeMessageStream(
              iterGroupWithMigratedHistory(activeClient, group.id, chat.migratedFrom, {
                maxId: resumingMigratedOnly
                  ? undefined
                  : (state.oldestExportedMsgId ?? undefined),
                migratedMaxId: state.oldestMigratedMsgId ?? undefined,
                skipPrimary: resumingMigratedOnly,
                includeMigrated: options.includeMigrated,
                skipMigrated: !needsMigrated,
                fromDate: options.fromDate,
                toDate: options.toDate,
                abortSignal,
                onFloodWait,
                onPhaseChange,
                onWarning,
                onMigratedError,
              }),
            )

            if (completed && !interrupted && !abortSignal?.aborted) {
              if (options.fromDate === null) {
                state.completedFullBackfill = true
                if (!migratedFetchFailed && (options.includeMigrated || !chat.migratedFrom)) {
                  state.migratedGroupCompleted = true
                }
              }
            }
          }
        } else {
          // Fresh full backfill from newest to oldest (+ migrated basic group if applicable)
          emit({ type: 'phase', chatId: group.id, phase: 'messages' })
          const completed = await consumeMessageStream(
            iterGroupWithMigratedHistory(activeClient, group.id, chat.migratedFrom, {
              includeMigrated: options.includeMigrated,
              fromDate: options.fromDate,
              toDate: options.toDate,
              abortSignal,
              onFloodWait,
              onPhaseChange,
              onWarning,
              onMigratedError,
            }),
          )

          if (completed && !interrupted && !abortSignal?.aborted) {
            if (options.fromDate === null) {
              state.completedFullBackfill = true
              if (!migratedFetchFailed && (options.includeMigrated || !chat.migratedFrom)) {
                state.migratedGroupCompleted = true
              }
            }
          }
        }
      }

      // 11. Avatars phase
      if (!interrupted && options.downloadAvatars) {
        emit({ type: 'phase', chatId: group.id, phase: 'avatars' })
        try {
          const peerSenderKey =
            chat.kind === 'private' || chat.kind === 'bot' ? `user:${chat.id}` : null

          if (chat.kind === 'saved') {
            // Keep Saved Messages chat.avatarPath null so the bookmark icon renders;
            // self's avatar is still downloaded once below via senderAvatarLocations.
            chat.avatarPath = null
          } else if (peerSenderKey) {
            // Avoid downloading the DM/bot peer's avatar twice: download once via
            // senderAvatarLocations and share the resulting localPath with chat.avatarPath.
            if (chatAvatarLocation && !senderAvatarLocations.has(peerSenderKey)) {
              registerSenderAvatar(peerSenderKey, chatAvatarLocation, chatAvatarUniqueId, true)
            }
          } else if (chatAvatarLocation && !abortSignal?.aborted) {
            const chatAvatarResult = await mediaManager.downloadAvatar({
              kind: 'chat',
              key: String(group.id),
              location: chatAvatarLocation,
              uniqueId: chatAvatarUniqueId,
            })
            if (chatAvatarResult.localPath) {
              chat.avatarPath = chatAvatarResult.localPath
            }
          }

          let downloadedPeerAvatarPath: string | null = null
          const avatarEntries = Array.from(senderAvatarLocations.entries())
          await runWithConcurrency(
            avatarEntries,
            Math.max(1, options.concurrency),
            abortSignal,
            async ([senderKey, av]) => {
              const res = await mediaManager.downloadAvatar({
                kind: 'sender',
                key: senderKey,
                location: av.location,
                uniqueId: av.uniqueId,
              })
              if (res.localPath) {
                const senderRecord = sendersMap.get(senderKey)
                if (senderRecord) {
                  senderRecord.avatarPath = res.localPath
                }
                if (peerSenderKey && senderKey === peerSenderKey) {
                  downloadedPeerAvatarPath = res.localPath
                }
              }
            },
          )

          if (peerSenderKey) {
            const resolvedPeerAvatar =
              downloadedPeerAvatarPath ?? sendersMap.get(peerSenderKey)?.avatarPath ?? null
            if (resolvedPeerAvatar) {
              chat.avatarPath = resolvedPeerAvatar
            }
          }

          if (abortSignal?.aborted) {
            interrupted = true
          }
        } catch (err) {
          if (isAbortError(err, abortSignal)) {
            interrupted = true
          } else {
            throw err
          }
        }
      } else if (chat.kind === 'saved') {
        chat.avatarPath = null
      } else if (
        (chat.kind === 'private' || chat.kind === 'bot') &&
        !chat.avatarPath
      ) {
        const existingPeerAvatar = sendersMap.get(`user:${chat.id}`)?.avatarPath ?? null
        if (existingPeerAvatar) {
          chat.avatarPath = existingPeerAvatar
        }
      }

      // 12. Writers phase (always run to canonicalize messages.jsonl and save consistent metadata)
      emit({ type: 'phase', chatId: group.id, phase: 'writers' })

      const allMessages = await readMessagesJsonl(jsonlPath)
      const canonicalMessages = await rewriteCanonicalJsonl(jsonlPath, allMessages)
      const sendersRecord = buildSortedSendersRecord(sendersMap)

      const stats = computeExportStats({
        messages: canonicalMessages,
        topics,
        chat,
        senders: sendersRecord,
        mediaRunStats: mediaManager.getStats(),
        durationMs: Date.now() - startedAtMs,
        floodWaitsCount: chatFloodWaits,
        floodWaitTotalSeconds: chatFloodWaitSeconds,
      })

      const manifest: ExportManifest = {
        schemaVersion: EXPORT_SCHEMA_VERSION,
        exporterVersion: EXPORTER_VERSION,
        exportedAt,
        completedAt: interrupted ? null : new Date().toISOString(),
        interrupted,
        profile: options.profile,
        account: {
          id: self.id,
          displayName: self.displayName || `User ${self.id}`,
          username: self.username ?? null,
        },
        chat,
        formats: [...options.formats],
        options: {
          downloadMedia: options.downloadMedia,
          downloadAvatars: options.downloadAvatars,
          mediaTypes: options.mediaTypes ? [...options.mediaTypes] : null,
          maxMediaSizeBytes: options.maxMediaSizeBytes,
          fromDate: options.fromDate ? options.fromDate.toISOString() : null,
          toDate: options.toDate ? options.toDate.toISOString() : null,
          includeMigrated: options.includeMigrated,
          useTakeout: options.useTakeout,
          organizeByType,
          channelComments: channelCommentsMode,
          rateLimitPreset:
            options.rateLimits?.preset ?? rateLimiter?.config.preset ?? 'safe',
        },
        stats,
        failedMediaCount: state.failedMedia.length,
      }

      await writeJsonAtomic(chatPath, chat)
      if (chat.isForum || topics.length > 0) {
        await writeJsonAtomic(topicsPath, topics)
      }
      await writeJsonAtomic(sendersPath, sendersRecord)
      await writeJsonAtomic(manifestPath, manifest)

      // Canonical messages.jsonl was just written above; render all other requested formats
      const extraFormats = options.formats.filter((fmt) => fmt !== 'jsonl')
      if (extraFormats.length > 0) {
        await writeSelectedFormats(groupDir, extraFormats, {
          chat,
          topics,
          senders: sendersRecord,
          messages: canonicalMessages,
          manifest,
        })
      }

      await saveExportState(groupDir, state)

      emit({ type: 'phase', chatId: group.id, phase: 'done' })
      emit({
        type: 'group_complete',
        groupIndex,
        groupTotal: queue.length,
        chat,
        outputDir: groupDir,
        stats,
        interrupted,
      })

      results.push({
        chat,
        outputDir: groupDir,
        stats,
        manifest,
        interrupted,
      })

      if (interrupted) {
        anyInterrupted = true
        break
      }
    }
  } catch (err) {
    fatalError = true
    throw err
  } finally {
    activeChatId = undefined
    if (rateLimiter) {
      rateLimiter.setFloodWaitListener(null)
    }
    try {
      await takeout.finish(!anyInterrupted && !fatalError)
    } catch {
      // Ignore cleanup errors when closing takeout session
    }
  }

  return results
}

export const exportChats = exportGroups

export async function renderExistingExport(
  groupDir: string,
  formats: ExportFormat[],
): Promise<string[]> {
  const resolvedDir = path.resolve(groupDir)
  const chatPath = path.join(resolvedDir, 'chat.json')
  const topicsPath = path.join(resolvedDir, 'topics.json')
  const sendersPath = path.join(resolvedDir, 'senders.json')
  const jsonlPath = path.join(resolvedDir, 'messages.jsonl')
  const manifestPath = path.join(resolvedDir, 'manifest.json')

  const chat = await readJsonIfExists<ExportedChat>(chatPath)
  if (!chat) {
    throw new Error(
      `Could not read chat.json in "${resolvedDir}". Make sure this path points to an exported chat folder.`,
    )
  }

  try {
    await fs.access(jsonlPath)
  } catch {
    throw new Error(
      `Could not find messages.jsonl in "${resolvedDir}". Make sure this path points to an exported chat folder.`,
    )
  }

  const topics = (await readJsonIfExists<ExportedTopic[]>(topicsPath)) ?? []
  const senders = (await readJsonIfExists<Record<string, ExportedSender>>(sendersPath)) ?? {}
  const manifest = (await readJsonIfExists<ExportManifest>(manifestPath)) ?? undefined
  const rawMessages = await readMessagesJsonl(jsonlPath)
  const messages = deduplicateAndSortMessages(rawMessages)

  return writeSelectedFormats(resolvedDir, formats, {
    chat,
    topics,
    senders,
    messages,
    manifest,
  })
}
