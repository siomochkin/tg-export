import {
  getMarkedPeerId,
  tl,
  type Chat,
  type Dialog,
  type FileDownloadLocation,
  type FullChat,
  type FullUser,
  type Peer,
  type TelegramClient,
  type User,
} from '@mtcute/node'
import {
  GROUP_CHAT_KINDS,
  isUserChatKind,
  type ChatKind,
  type DiscoveredChat,
  type DiscoveredGroup,
  type ExportedChat,
  type ExportedSender,
  type ExportedTopic,
  type GroupKind,
} from '../export/schema.js'
import { serializePeerAsSender } from '../export/serializer.js'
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
  const chatType = safeGet(() => chat.chatType, null)
  switch (chatType) {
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

export function classifyPeer(peer: Peer, selfId?: number): ChatKind | null {
  if (!peer) return null
  if (peer.type === 'user') {
    if (Boolean(peer.isSelf) || (selfId !== undefined && peer.id === selfId)) {
      return 'saved'
    }
    if (Boolean(peer.isBot)) {
      return 'bot'
    }
    return 'private'
  }
  if (peer.type === 'chat') {
    const chatType = safeGet(() => peer.chatType, null)
    switch (chatType) {
      case 'group':
        return 'group'
      case 'supergroup':
        return peer.isForum ? 'forum' : 'supergroup'
      case 'gigagroup':
        return 'gigagroup'
      case 'channel':
        return 'channel'
      case 'monoforum':
        return 'monoforum'
      case 'community':
      default:
        return null
    }
  }
  return null
}

function resolveUserTitle(user: User, kind: ChatKind): string {
  if (kind === 'saved') {
    return 'Saved Messages'
  }
  const displayName = safeGet(() => user.displayName?.trim() || '', '')
  if (displayName) {
    return displayName
  }
  const joinedName = [
    safeGet(() => user.firstName, ''),
    safeGet(() => user.lastName, ''),
  ]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
    .trim()
  if (joinedName) {
    return joinedName
  }
  return user.isDeleted ? 'Deleted Account' : `User ${user.id}`
}

function buildDiscoveredChatFromPeer(
  peer: Peer,
  kind: ChatKind,
  opts: {
    selfId?: number
    isArchived?: boolean
    isPinned?: boolean
    unreadCount?: number
    lastMessageDate?: string | null
    migratedFromChatId?: number | null
    isResolvedOutsideDialogs?: boolean
  } = {},
): DiscoveredChat {
  const isArchived = Boolean(opts.isArchived)
  const isPinned = Boolean(opts.isPinned)
  const unreadCount = opts.unreadCount ?? 0
  const lastMessageDate = opts.lastMessageDate ?? null
  const outsideFlag = opts.isResolvedOutsideDialogs
    ? { isResolvedOutsideDialogs: true }
    : {}

  if (peer.type === 'user') {
    const isSelf =
      kind === 'saved' ||
      Boolean(peer.isSelf) ||
      (opts.selfId !== undefined && peer.id === opts.selfId)
    return {
      id: peer.id,
      title: resolveUserTitle(peer, kind),
      username: safeGet(() => peer.username ?? null, null),
      kind,
      isForum: false,
      isArchived,
      isPinned,
      isCreator: false,
      isAdmin: false,
      isMember: true,
      hasContentProtection: false,
      membersCount: null,
      unreadCount,
      lastMessageDate,
      linkedChatId: null,
      linkedChatTitle: null,
      migratedFromChatId: null,
      migratedToChatId: null,
      hasPhoto: Boolean(safeGet(() => peer.photo, null)),
      phoneNumber: safeGet(() => peer.phoneNumber ?? null, null),
      isBot: Boolean(peer.isBot),
      isDeleted: Boolean(peer.isDeleted),
      isVerified: Boolean(peer.isVerified),
      isSupport: Boolean(peer.isSupport),
      isSelf,
      ...outsideFlag,
    }
  }

  const rawMonoforumLinkedId =
    kind === 'monoforum'
      ? safeGet(() => peer.monoforumLinkedChatId ?? null, null)
      : null
  const linkedChatId =
    rawMonoforumLinkedId !== null
      ? rawMonoforumLinkedId > 0
        ? getMarkedPeerId(rawMonoforumLinkedId, 'channel')
        : rawMonoforumLinkedId
      : null

  return {
    id: peer.id,
    title:
      safeGet(() => peer.title, '') ||
      (kind === 'channel' ? `Channel ${peer.id}` : `Chat ${peer.id}`),
    username: safeGet(() => peer.username ?? null, null),
    kind,
    isForum: Boolean(peer.isForum),
    isArchived,
    isPinned,
    isCreator: Boolean(peer.isCreator),
    isAdmin: Boolean(peer.isAdmin),
    isMember: Boolean(peer.isMember),
    hasContentProtection: Boolean(peer.hasContentProtection),
    membersCount: safeGet(() => peer.membersCount ?? null, null),
    unreadCount,
    lastMessageDate,
    linkedChatId,
    linkedChatTitle: null,
    migratedFromChatId: opts.migratedFromChatId ?? null,
    migratedToChatId: safeGet(() => peer.migratedToId ?? null, null),
    hasPhoto: Boolean(safeGet(() => peer.photo, null)),
    isVerified: Boolean(peer.isVerified),
    ...outsideFlag,
  }
}

export function buildDiscoveredChatsFromDialogs(
  dialogs: Dialog[],
  opts?: {
    includeArchived?: boolean
    selfId?: number
    kinds?: readonly ChatKind[] | null
  },
): DiscoveredChat[] {
  const includeArchived = opts?.includeArchived ?? true
  const allowedKinds =
    opts?.kinds !== undefined && opts.kinds !== null
      ? new Set<ChatKind>(opts.kinds)
      : null

  // First pass: map target supergroup ID -> migrated basic group ID so we can
  // annotate target supergroups even if the deactivated stub was archived.
  const migratedFromByTarget = new Map<number, number>()
  for (const dialog of dialogs) {
    const peer = safeGet(() => dialog.peer, null)
    if (!peer || peer.type !== 'chat') continue
    const migratedToId = safeGet(() => peer.migratedToId ?? null, null)
    if (migratedToId !== null) {
      migratedFromByTarget.set(migratedToId, peer.id)
    }
  }

  // Second pass: keep non-migrated dialogs matching allowed kinds, deduplicated by ID.
  const byId = new Map<number, DiscoveredChat>()
  for (const dialog of dialogs) {
    const isArchived = Boolean(dialog.isArchived)
    if (!includeArchived && isArchived) continue

    const peer = safeGet(() => dialog.peer, null)
    if (!peer) continue

    const kind = classifyPeer(peer, opts?.selfId)
    if (!kind) continue
    if (allowedKinds && !allowedKinds.has(kind)) continue

    // Exclude deactivated basic group stubs that migrated to a supergroup;
    // their pre-migration history is stitched via the target supergroup.
    if (
      peer.type === 'chat' &&
      safeGet(() => peer.migratedToId ?? null, null) !== null
    ) {
      continue
    }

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

    byId.set(
      peer.id,
      buildDiscoveredChatFromPeer(peer, kind, {
        selfId: opts?.selfId,
        isArchived,
        isPinned: Boolean(dialog.isPinned),
        unreadCount: dialog.unreadCount ?? 0,
        lastMessageDate,
        migratedFromChatId: migratedFromByTarget.get(peer.id) ?? null,
      }),
    )
  }

  const chats = Array.from(byId.values())
  chats.sort((a, b) => {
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

  return chats
}

export function buildDiscoveredGroupsFromDialogs(
  dialogs: Dialog[],
  opts?: { includeArchived?: boolean; selfId?: number },
): DiscoveredGroup[] {
  return buildDiscoveredChatsFromDialogs(dialogs, {
    ...opts,
    kinds: GROUP_CHAT_KINDS,
  })
}

export interface DiscoverChatsOptions {
  includeArchived?: boolean
  selfId?: number
  kinds?: readonly ChatKind[] | null
  typeFilter?: ChatKind | 'all'
  onFloodWait?: (seconds: number, attempt: number, reason: string) => void
  abortSignal?: AbortSignal
}

export async function discoverChats(
  client: TelegramClient,
  opts: DiscoverChatsOptions = {},
): Promise<DiscoveredChat[]> {
  const includeArchived = opts.includeArchived ?? true
  const rateLimiter = getClientRateLimiter(client)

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
      rateLimiter,
      middlewareHandledFloodWait: Boolean(rateLimiter),
      bucket: 'metadata',
    },
  )

  let effectiveKinds: readonly ChatKind[] | null = opts.kinds ?? null
  if (opts.typeFilter && opts.typeFilter !== 'all') {
    effectiveKinds = effectiveKinds
      ? effectiveKinds.filter((kind) => kind === opts.typeFilter)
      : [opts.typeFilter]
  }

  return buildDiscoveredChatsFromDialogs(dialogs, {
    includeArchived,
    selfId: opts.selfId,
    kinds: effectiveKinds,
  })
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
  return discoverChats(client, {
    includeArchived: opts.includeArchived,
    kinds:
      opts.typeFilter && opts.typeFilter !== 'all'
        ? [opts.typeFilter]
        : GROUP_CHAT_KINDS,
    onFloodWait: opts.onFloodWait,
    abortSignal: opts.abortSignal,
  })
}

export async function resolveChatOutsideDialogs(
  client: TelegramClient,
  identifier: string,
  opts: {
    selfId?: number
    onFloodWait?: (seconds: number, attempt: number, reason: string) => void
    abortSignal?: AbortSignal
  } = {},
): Promise<DiscoveredChat | null> {
  const trimmed = identifier.trim()
  if (!trimmed) return null

  const rateLimiter = getClientRateLimiter(client)
  const retryOpts = {
    onFloodWait: opts.onFloodWait,
    abortSignal: opts.abortSignal,
    rateLimiter,
    middlewareHandledFloodWait: Boolean(rateLimiter),
    bucket: 'resolve' as const,
  }

  let peer: Peer | null = null
  try {
    const lower = trimmed.toLowerCase()
    if (lower === 'me' || lower === 'self') {
      peer = await withFloodWaitRetry(() => client.getPeer('self'), retryOpts)
    } else if (/^-?\d+$/.test(trimmed)) {
      const numericId = Number(trimmed)
      if (!Number.isSafeInteger(numericId)) return null
      peer = await withFloodWaitRetry(() => client.getPeer(numericId), retryOpts)
    } else if (trimmed.startsWith('+')) {
      const compactPhone = trimmed.replace(/[\s()-]/g, '')
      if (!/^\+\d{4,}$/.test(compactPhone)) return null
      if (typeof client.resolvePhoneNumber === 'function') {
        const inputPeer = await withFloodWaitRetry(
          () => client.resolvePhoneNumber(compactPhone),
          retryOpts,
        )
        peer = await withFloodWaitRetry(() => client.getPeer(inputPeer), retryOpts)
      } else {
        peer = await withFloodWaitRetry(() => client.getPeer(compactPhone), retryOpts)
      }
    } else {
      let handle = trimmed
      const tmeMatch = /^(?:https?:\/\/)?t\.me\/([a-zA-Z0-9_]{3,})\/?$/i.exec(handle)
      if (tmeMatch?.[1]) {
        handle = tmeMatch[1]
      } else if (handle.startsWith('@')) {
        handle = handle.slice(1)
      }
      if (!handle) return null
      peer = await withFloodWaitRetry(() => client.getPeer(handle), retryOpts)
    }
  } catch (err) {
    if (isAbortError(err, opts.abortSignal)) {
      throw err
    }
    return null
  }

  if (!peer) return null

  const kind = classifyPeer(peer, opts.selfId)
  if (!kind) return null

  return buildDiscoveredChatFromPeer(peer, kind, {
    selfId: opts.selfId,
    isResolvedOutsideDialogs: true,
  })
}

export interface FullChatDetailsResult {
  chat: ExportedChat
  fullChat: FullChat | null
  fullUser: FullUser | null
  peerSender: ExportedSender | null
  avatarLocation: FileDownloadLocation | null
  avatarUniqueId: string | null
}

/** Backwards-compatible alias for {@link FullChatDetailsResult}. */
export type FullGroupDetailsResult = FullChatDetailsResult

function extractUsernames(
  peer:
    | {
        username?: string | null
        usernames?: ReadonlyArray<tl.RawUsername> | null
      }
    | null,
  fallbackUsername: string | null,
): string[] {
  const seen = new Set<string>()
  const primary = peer?.username ?? fallbackUsername
  if (primary) {
    seen.add(primary)
  }
  const list = peer ? safeGet(() => peer.usernames, null) : null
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
  group: DiscoveredChat,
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

export async function fetchFullChatDetails(
  client: TelegramClient,
  target: DiscoveredChat,
  opts: {
    selfId?: number
    onFloodWait?: (seconds: number, attempt: number, reason: string) => void
    abortSignal?: AbortSignal
  } = {},
): Promise<FullChatDetailsResult> {
  const rateLimiter = getClientRateLimiter(client)

  if (isUserChatKind(target.kind)) {
    let fullUser: FullUser | null = null
    try {
      fullUser = await withFloodWaitRetry(() => client.getFullUser(target.id), {
        onFloodWait: opts.onFloodWait,
        abortSignal: opts.abortSignal,
        rateLimiter,
        middlewareHandledFloodWait: Boolean(rateLimiter),
        bucket: 'metadata',
      })
    } catch (err) {
      if (isAbortError(err, opts.abortSignal)) {
        throw err
      }
      fullUser = null
    }

    const username = fullUser?.username ?? target.username ?? null
    const usernames = extractUsernames(fullUser, target.username)
    const isDeleted = fullUser
      ? Boolean(safeGet(() => fullUser.isDeleted, false))
      : Boolean(target.isDeleted)
    const isBot = fullUser
      ? Boolean(safeGet(() => fullUser.isBot, false))
      : Boolean(target.isBot || target.kind === 'bot')
    const isSupport = fullUser
      ? Boolean(safeGet(() => fullUser.isSupport, false))
      : Boolean(target.isSupport)
    const isPremium = fullUser
      ? Boolean(safeGet(() => fullUser.isPremium, false))
      : false
    const isBlocked = fullUser
      ? Boolean(safeGet(() => fullUser.isBlocked, false))
      : false
    const isVerified = fullUser
      ? Boolean(safeGet(() => fullUser.isVerified, false))
      : Boolean(target.isVerified)

    const rawFirstName = fullUser ? safeGet(() => fullUser.firstName, null) : null
    const firstName =
      fullUser && isDeleted && fullUser.raw && !fullUser.raw.firstName
        ? null
        : rawFirstName || null
    const lastName = fullUser ? safeGet(() => fullUser.lastName ?? null, null) : null
    const phoneNumber =
      (fullUser ? safeGet(() => fullUser.phoneNumber ?? null, null) : null) ??
      target.phoneNumber ??
      null

    const bio = fullUser ? safeGet(() => fullUser.bio, '') : ''
    const personalChannel = fullUser
      ? safeGet(() => fullUser.personalChannel, null)
      : null
    const linkedChat: ExportedChat['linkedChat'] = personalChannel
      ? {
          id: personalChannel.id,
          title: personalChannel.title,
          username: personalChannel.username ?? null,
        }
      : null

    const hasContentProtection = fullUser
      ? Boolean(
          safeGet(() => fullUser.contentProtectionIncoming, false) ||
            safeGet(() => fullUser.contentProtectionOutgoing, false) ||
            safeGet(
              () =>
                Boolean(
                  (fullUser as unknown as { hasNoForwards?: boolean }).hasNoForwards,
                ),
              false,
            ),
        )
      : target.hasContentProtection

    const ttlPeriod = fullUser ? safeGet(() => fullUser.ttlPeriod ?? null, null) : null
    const resolvedKind: ChatKind =
      target.kind === 'saved'
        ? 'saved'
        : (fullUser ? classifyPeer(fullUser, opts.selfId) : null) ?? target.kind

    const title =
      resolvedKind === 'saved'
        ? 'Saved Messages'
        : fullUser
          ? safeGet(() => fullUser.displayName?.trim() || '', '') ||
            [firstName, lastName].filter(Boolean).join(' ').trim() ||
            target.title
          : target.title

    const chat: ExportedChat = {
      id: fullUser?.id ?? target.id,
      title,
      username,
      usernames,
      kind: resolvedKind,
      isForum: false,
      isArchived: fullUser
        ? Boolean(safeGet(() => fullUser.isArchived, false)) || target.isArchived
        : target.isArchived,
      isVerified,
      isCreator: false,
      isAdmin: false,
      hasContentProtection,
      membersCount: null,
      description: bio ? bio : null,
      linkedChat,
      migratedFrom: null,
      avatarPath: null,
      firstName,
      lastName,
      phoneNumber,
      isBot,
      isDeleted,
      isSupport,
      isPremium,
      isBlocked,
      ttlPeriod,
    }

    let avatarLocation: FileDownloadLocation | null = null
    let avatarUniqueId: string | null = null
    if (fullUser) {
      const fullPhoto = safeGet(() => fullUser.fullPhoto, null)
      if (fullPhoto) {
        avatarLocation = fullPhoto
        avatarUniqueId = safeGet(() => fullPhoto.uniqueFileId ?? null, null)
      } else {
        const bigPhoto = safeGet(() => fullUser.photo?.big ?? null, null)
        if (bigPhoto) {
          avatarLocation = bigPhoto
          avatarUniqueId = safeGet(() => bigPhoto.uniqueFileId ?? null, null)
        }
      }
    }

    let peerSender: ExportedSender | null = null
    if (fullUser) {
      const { sender } = serializePeerAsSender(fullUser, opts.selfId ?? 0)
      peerSender =
        resolvedKind === 'saved' && !sender.isSelf
          ? { ...sender, isSelf: true }
          : sender
    }

    return {
      chat,
      fullChat: null,
      fullUser,
      peerSender,
      avatarLocation,
      avatarUniqueId,
    }
  }

  let fullChat: FullChat | null = null
  try {
    fullChat = await withFloodWaitRetry(() => client.getFullChat(target.id), {
      onFloodWait: opts.onFloodWait,
      abortSignal: opts.abortSignal,
      rateLimiter,
      middlewareHandledFloodWait: Boolean(rateLimiter),
      bucket: 'metadata',
    })
  } catch (err) {
    if (isAbortError(err, opts.abortSignal)) {
      throw err
    }
    fullChat = null
  }

  const username = fullChat?.username ?? target.username ?? null
  const usernames = extractUsernames(fullChat, target.username)
  const resolvedKind = (fullChat ? classifyPeer(fullChat, opts.selfId) : null) ?? target.kind

  const linkedChatObj = fullChat
    ? (safeGet(() => fullChat.linkedChat, null) ??
      (resolvedKind === 'monoforum'
        ? safeGet(() => fullChat.monoforumLinkedChat, null)
        : null))
    : null
  const linkedChat: ExportedChat['linkedChat'] = linkedChatObj
    ? {
        id: linkedChatObj.id,
        title: linkedChatObj.title,
        username: linkedChatObj.username ?? null,
      }
    : target.linkedChatId !== null
      ? {
          id: target.linkedChatId,
          title: target.linkedChatTitle ?? '',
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
  } else if (target.migratedFromChatId !== null) {
    migratedFrom = {
      chatId: normalizeBasicGroupId(target.migratedFromChatId),
      maxMessageId: 0,
      title: null,
    }
  }

  const bio = fullChat ? safeGet(() => fullChat.bio, '') : ''
  const rawHasSignatures = fullChat ? safeGet(() => fullChat.hasSignatures, undefined) : undefined
  const rawHasProfileSignatures = fullChat
    ? safeGet(() => fullChat.hasProfileSignatures, undefined)
    : undefined
  const rawTtlPeriod = fullChat ? safeGet(() => fullChat.ttlPeriod, undefined) : undefined

  const chat: ExportedChat = {
    id: fullChat?.id ?? target.id,
    title: fullChat?.title || target.title,
    username,
    usernames,
    kind: resolvedKind,
    isForum: fullChat ? Boolean(fullChat.isForum) : target.isForum,
    isArchived: fullChat
      ? Boolean(fullChat.isArchived) || target.isArchived
      : target.isArchived,
    isVerified: fullChat ? Boolean(fullChat.isVerified) : Boolean(target.isVerified),
    isCreator: fullChat ? Boolean(fullChat.isCreator) : target.isCreator,
    isAdmin: fullChat ? Boolean(fullChat.isAdmin) : target.isAdmin,
    hasContentProtection: fullChat
      ? Boolean(fullChat.hasContentProtection)
      : target.hasContentProtection,
    membersCount: extractMembersCount(fullChat, target),
    description: bio ? bio : null,
    linkedChat,
    migratedFrom,
    avatarPath: null,
    ...(rawHasSignatures !== undefined || resolvedKind === 'channel'
      ? { hasSignatures: Boolean(rawHasSignatures) }
      : {}),
    ...(rawHasProfileSignatures !== undefined || resolvedKind === 'channel'
      ? { hasProfileSignatures: Boolean(rawHasProfileSignatures) }
      : {}),
    ...(rawTtlPeriod !== undefined ? { ttlPeriod: rawTtlPeriod ?? null } : {}),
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
    fullUser: null,
    peerSender: null,
    avatarLocation,
    avatarUniqueId,
  }
}

export const fetchFullGroupDetails = fetchFullChatDetails

export async function fetchForumTopics(
  client: TelegramClient,
  chatId: number,
  opts: {
    onFloodWait?: (seconds: number, attempt: number, reason: string) => void
    abortSignal?: AbortSignal
  } = {},
): Promise<ExportedTopic[]> {
  const rateLimiter = getClientRateLimiter(client)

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
        rateLimiter,
        middlewareHandledFloodWait: Boolean(rateLimiter),
        bucket: 'metadata',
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
    if (isAbortError(err, opts.abortSignal)) {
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
  const rateLimiter = getClientRateLimiter(client)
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
        rateLimiter,
        middlewareHandledFloodWait: Boolean(rateLimiter),
        bucket: 'members',
      },
    )
  } catch (err) {
    if (isAbortError(err, opts.abortSignal)) {
      throw err
    }
    opts.onWarning?.(
      `Could not fetch full member list for chat ${chatId}: ${formatErrorDetail(err)}`,
    )
  }

  return Array.from(seen.values())
}
