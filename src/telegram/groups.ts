import {
  getMarkedPeerId,
  tl,
  type Chat,
  type Dialog,
  type FileDownloadLocation,
  type FullChat,
  type TelegramClient,
} from '@mtcute/node'
import type {
  DiscoveredGroup,
  ExportedChat,
  ExportedSender,
  ExportedTopic,
  GroupKind,
} from '../export/schema.js'
import { serializePeerAsSender } from '../export/serializer.js'
import { withFloodWaitRetry } from './errors.js'

function safeGet<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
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

export function classifyGroupChat(chat: Chat): GroupKind | null {
  if (!chat || chat.type !== 'chat') return null
  switch (chat.chatType) {
    case 'group':
      return 'group'
    case 'supergroup':
      return chat.isForum ? 'forum' : 'supergroup'
    case 'gigagroup':
      return 'gigagroup'
    case 'channel':
    case 'monoforum':
    case 'community':
    default:
      return null
  }
}

export function buildDiscoveredGroupsFromDialogs(
  dialogs: Dialog[],
  opts?: { includeArchived?: boolean },
): DiscoveredGroup[] {
  const includeArchived = opts?.includeArchived ?? true

  // First pass: map target supergroup ID -> migrated basic group ID so we can
  // annotate target supergroups even if the deactivated stub was archived.
  const migratedFromByTarget = new Map<number, number>()
  for (const dialog of dialogs) {
    const peer = safeGet(() => dialog.peer, null)
    if (!peer || peer.type !== 'chat') continue
    if (peer.migratedToId !== null) {
      migratedFromByTarget.set(peer.migratedToId, peer.id)
    }
  }

  // Second pass: keep non-migrated group dialogs, deduplicated by chat ID.
  const byId = new Map<number, DiscoveredGroup>()
  for (const dialog of dialogs) {
    const isArchived = Boolean(dialog.isArchived)
    if (!includeArchived && isArchived) continue

    const peer = safeGet(() => dialog.peer, null)
    if (!peer || peer.type !== 'chat') continue

    const kind = classifyGroupChat(peer)
    if (!kind) continue

    // Exclude deactivated basic group stubs that migrated to a supergroup;
    // their pre-migration history is stitched via the target supergroup.
    if (peer.migratedToId !== null) continue

    const lastMessageDate = safeGet(
      () => (dialog.lastMessage?.date ? dialog.lastMessage.date.toISOString() : null),
      null,
    )

    const existing = byId.get(peer.id)
    if (existing) {
      // Preserve pinned / newest timestamp if duplicate dialog entries appear.
      if (dialog.isPinned) existing.isPinned = true
      if (
        lastMessageDate &&
        (!existing.lastMessageDate ||
          Date.parse(lastMessageDate) > Date.parse(existing.lastMessageDate))
      ) {
        existing.lastMessageDate = lastMessageDate
      }
      continue
    }

    byId.set(peer.id, {
      id: peer.id,
      title: peer.title,
      username: peer.username ?? null,
      kind,
      isForum: Boolean(peer.isForum),
      isArchived,
      isPinned: Boolean(dialog.isPinned),
      isCreator: Boolean(peer.isCreator),
      isAdmin: Boolean(peer.isAdmin),
      isMember: Boolean(peer.isMember),
      hasContentProtection: Boolean(peer.hasContentProtection),
      membersCount: peer.membersCount ?? null,
      unreadCount: dialog.unreadCount ?? 0,
      lastMessageDate,
      linkedChatId: null,
      linkedChatTitle: null,
      migratedFromChatId: migratedFromByTarget.get(peer.id) ?? null,
      migratedToChatId: peer.migratedToId ?? null,
      hasPhoto: Boolean(safeGet(() => peer.photo, null)),
    })
  }

  const groups = Array.from(byId.values())
  groups.sort((a, b) => {
    if (a.isPinned !== b.isPinned) {
      return a.isPinned ? -1 : 1
    }
    const aTime = a.lastMessageDate ? Date.parse(a.lastMessageDate) : -Infinity
    const bTime = b.lastMessageDate ? Date.parse(b.lastMessageDate) : -Infinity
    if (aTime !== bTime) {
      return bTime - aTime
    }
    const titleCmp = a.title.localeCompare(b.title)
    if (titleCmp !== 0) return titleCmp
    return a.id - b.id
  })

  return groups
}

export interface DiscoverGroupsOptions {
  includeArchived?: boolean
  typeFilter?: GroupKind | 'all'
  onFloodWait?: (seconds: number, attempt: number, reason: string) => void
  abortSignal?: AbortSignal
}

export async function discoverGroups(
  client: TelegramClient,
  opts: DiscoverGroupsOptions = {},
): Promise<DiscoveredGroup[]> {
  const includeArchived = opts.includeArchived ?? true

  const dialogs = await withFloodWaitRetry(
    async () => {
      const collected: Dialog[] = []
      for await (const dialog of client.iterDialogs({
        archived: includeArchived ? 'keep' : 'exclude',
      })) {
        if (opts.abortSignal?.aborted) {
          throw new Error('Aborted')
        }
        collected.push(dialog)
      }
      return collected
    },
    {
      onFloodWait: opts.onFloodWait,
      abortSignal: opts.abortSignal,
    },
  )

  let groups = buildDiscoveredGroupsFromDialogs(dialogs, { includeArchived })
  if (opts.typeFilter && opts.typeFilter !== 'all') {
    groups = groups.filter((group) => group.kind === opts.typeFilter)
  }
  return groups
}

export interface FullGroupDetailsResult {
  chat: ExportedChat
  fullChat: FullChat | null
  avatarLocation: FileDownloadLocation | null
  avatarUniqueId: string | null
}

function extractUsernames(
  fullChat: FullChat | null,
  fallbackUsername: string | null,
): string[] {
  const seen = new Set<string>()
  const primary = fullChat?.username ?? fallbackUsername
  if (primary) {
    seen.add(primary)
  }
  const list = fullChat ? safeGet(() => fullChat.usernames, null) : null
  if (list) {
    for (const item of list) {
      if (item.active !== false && item.username) {
        seen.add(item.username)
      }
    }
  }
  return Array.from(seen)
}

function extractMembersCount(
  fullChat: FullChat | null,
  group: DiscoveredGroup,
): number | null {
  if (!fullChat) return group.membersCount
  if (fullChat.full?._ === 'channelFull') {
    if (typeof fullChat.membersCount === 'number' && fullChat.membersCount > 0) {
      return fullChat.membersCount
    }
    return group.membersCount
  }
  if (fullChat.full?._ === 'chatFull') {
    const participants = fullChat.full.participants
    if (participants?._ === 'chatParticipants') {
      return participants.participants.length
    }
  }
  if (fullChat.raw?._ === 'chat' && typeof fullChat.raw.participantsCount === 'number') {
    return fullChat.raw.participantsCount
  }
  return group.membersCount
}

export async function fetchFullGroupDetails(
  client: TelegramClient,
  group: DiscoveredGroup,
  opts: {
    onFloodWait?: (seconds: number, attempt: number, reason: string) => void
    abortSignal?: AbortSignal
  } = {},
): Promise<FullGroupDetailsResult> {
  let fullChat: FullChat | null = null
  try {
    fullChat = await withFloodWaitRetry(() => client.getFullChat(group.id), {
      onFloodWait: opts.onFloodWait,
      abortSignal: opts.abortSignal,
    })
  } catch (err) {
    if (opts.abortSignal?.aborted) {
      throw err
    }
    fullChat = null
  }

  const username = fullChat?.username ?? group.username ?? null
  const usernames = extractUsernames(fullChat, group.username)

  const linkedChatObj = fullChat ? safeGet(() => fullChat.linkedChat, null) : null
  const linkedChat: ExportedChat['linkedChat'] = linkedChatObj
    ? {
        id: linkedChatObj.id,
        title: linkedChatObj.title,
        username: linkedChatObj.username ?? null,
      }
    : group.linkedChatId !== null
      ? {
          id: group.linkedChatId,
          title: group.linkedChatTitle ?? '',
          username: null,
        }
      : null

  const rawMigratedFrom = fullChat ? safeGet(() => fullChat.migratedFrom, null) : null
  let migratedFrom: ExportedChat['migratedFrom'] = null
  if (rawMigratedFrom) {
    const markedId = normalizeBasicGroupId(rawMigratedFrom.chatId)
    const oldPeer = fullChat
      ? safeGet(() => fullChat.peers?.chat(Math.abs(markedId)), null)
      : null
    const oldTitle =
      oldPeer && 'title' in oldPeer && typeof oldPeer.title === 'string'
        ? oldPeer.title
        : null
    migratedFrom = {
      chatId: markedId,
      maxMessageId: rawMigratedFrom.msgId,
      title: oldTitle,
    }
  } else if (group.migratedFromChatId !== null) {
    migratedFrom = {
      chatId: normalizeBasicGroupId(group.migratedFromChatId),
      maxMessageId: 0,
      title: null,
    }
  }

  const bio = fullChat ? safeGet(() => fullChat.bio, '') : ''
  const chat: ExportedChat = {
    id: fullChat?.id ?? group.id,
    title: fullChat?.title || group.title,
    username,
    usernames,
    kind: (fullChat ? classifyGroupChat(fullChat) : null) ?? group.kind,
    isForum: fullChat ? Boolean(fullChat.isForum) : group.isForum,
    isArchived: fullChat
      ? Boolean(fullChat.isArchived) || group.isArchived
      : group.isArchived,
    isVerified: Boolean(fullChat?.isVerified),
    isCreator: fullChat ? Boolean(fullChat.isCreator) : group.isCreator,
    isAdmin: fullChat ? Boolean(fullChat.isAdmin) : group.isAdmin,
    hasContentProtection: fullChat
      ? Boolean(fullChat.hasContentProtection)
      : group.hasContentProtection,
    membersCount: extractMembersCount(fullChat, group),
    description: bio ? bio : null,
    linkedChat,
    migratedFrom,
    avatarPath: null,
  }

  let avatarLocation: FileDownloadLocation | null = null
  let avatarUniqueId: string | null = null
  if (fullChat) {
    const fullPhoto = safeGet(() => fullChat.fullPhoto, null)
    if (fullPhoto) {
      avatarLocation = fullPhoto
      avatarUniqueId = safeGet(() => fullPhoto.uniqueFileId ?? null, null)
    } else {
      const bigPhoto = safeGet(() => fullChat.photo?.big ?? null, null)
      if (bigPhoto) {
        avatarLocation = bigPhoto
        avatarUniqueId = safeGet(() => bigPhoto.uniqueFileId ?? null, null)
      }
    }
  }

  return {
    chat,
    fullChat,
    avatarLocation,
    avatarUniqueId,
  }
}

export async function fetchForumTopics(
  client: TelegramClient,
  chatId: number,
  opts: {
    onFloodWait?: (seconds: number, attempt: number, reason: string) => void
    abortSignal?: AbortSignal
  } = {},
): Promise<ExportedTopic[]> {
  try {
    const topicsById = new Map<number, ExportedTopic>()

    await withFloodWaitRetry(
      async () => {
        topicsById.clear()
        for await (const topic of client.iterForumTopics(chatId)) {
          if (opts.abortSignal?.aborted) {
            throw new Error('Aborted')
          }

          const creatorId = safeGet(
            () => topic.creator.id,
            topic.raw?.fromId
              ? safeGet(() => getMarkedPeerId(topic.raw.fromId), null)
              : null,
          )

          topicsById.set(topic.id, {
            id: topic.id,
            title: topic.title || (topic.id === 1 ? 'General' : `Topic #${topic.id}`),
            isGeneral: topic.id === 1,
            isClosed: Boolean(topic.isClosed),
            isPinned: Boolean(topic.isPinned),
            iconColor: topic.iconColor ?? null,
            iconCustomEmojiId: topic.iconCustomEmoji
              ? topic.iconCustomEmoji.toString()
              : null,
            createdAt: topic.date ? topic.date.toISOString() : null,
            creatorId,
          })
        }
      },
      {
        onFloodWait: opts.onFloodWait,
        abortSignal: opts.abortSignal,
      },
    )

    const topics = Array.from(topicsById.values())
    topics.sort((a, b) => {
      if (a.isGeneral !== b.isGeneral) return a.isGeneral ? -1 : 1
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1
      return a.id - b.id
    })
    return topics
  } catch (err) {
    if (opts.abortSignal?.aborted) {
      throw err
    }
    return []
  }
}

export interface FetchedGroupMember {
  sender: ExportedSender
  avatarLocation: FileDownloadLocation | null
  avatarUniqueId: string | null
}

export async function fetchGroupMembers(
  client: TelegramClient,
  chatId: number,
  selfId: number,
  opts: {
    onFloodWait?: (seconds: number, attempt: number, reason: string) => void
    abortSignal?: AbortSignal
    onWarning?: (msg: string) => void
  } = {},
): Promise<FetchedGroupMember[]> {
  const seen = new Map<number, FetchedGroupMember>()
  let isRetry = false

  try {
    await withFloodWaitRetry(
      async () => {
        const iterator =
          isRetry && seen.size > 0
            ? client.iterChatMembers(chatId, { offset: seen.size })
            : client.iterChatMembers(chatId)
        isRetry = true

        for await (const member of iterator) {
          if (opts.abortSignal?.aborted) {
            throw new Error('Aborted')
          }

          const user = safeGet(() => member.user, null)
          if (!user) continue
          const { sender, avatar } = serializePeerAsSender(user, selfId, {
            status: member.status ?? null,
            title: member.title ?? null,
          })

          seen.set(user.id, {
            sender,
            avatarLocation: avatar?.location ?? null,
            avatarUniqueId: avatar?.uniqueId ?? null,
          })
        }
      },
      {
        onFloodWait: opts.onFloodWait,
        abortSignal: opts.abortSignal,
      },
    )
  } catch (err) {
    if (opts.abortSignal?.aborted) {
      throw err
    }
    opts.onWarning?.(
      `Could not fetch full member list for chat ${chatId}: ${formatErrorDetail(err)}`,
    )
  }

  return Array.from(seen.values())
}
