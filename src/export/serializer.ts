import {
  getMarkedPeerId,
  type Chat,
  type FileDownloadLocation,
  type Message,
  type MessageAction,
  type MessageEntity,
  type MessageMedia,
  type ParsedReplyMarkup,
  type Peer,
  type PeerSender,
  type Photo,
  type tl,
  type User,
} from '@mtcute/node'
import type {
  ChatKind,
  ExportedAction,
  ExportedButton,
  ExportedEntity,
  ExportedForward,
  ExportedMedia,
  ExportedMessage,
  ExportedReaction,
  ExportedReply,
  ExportedReplyMarkup,
  ExportedSender,
  MediaCategory,
  SenderType,
} from './schema.js'

export interface ExtractedMediaDownload {
  category: MediaCategory
  location: FileDownloadLocation
  fileUniqueId: string | null
  fileId: string | null
  fileName: string | null
  mimeType: string | null
  fileSize: number | null
  sourceChatId: number
  messageId: number
}

export interface ExtractedSenderAvatar {
  senderKey: string
  senderId: number
  location: FileDownloadLocation
  uniqueId: string | null
}

export interface SerializedMessageBundle {
  message: ExportedMessage
  senders: ExportedSender[]
  mediaDownload: ExtractedMediaDownload | null
  avatars: ExtractedSenderAvatar[]
}

export interface SerializeMessageContext {
  chatId: number
  sourceChatId: number
  isFromMigratedGroup: boolean
  selfId: number
  isForum: boolean
  chatKind?: ChatKind
  isComment?: boolean
  parentPostId?: number | null
}

function safeGet<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}

function safeMarkedPeerId(peer: tl.TypePeer | null | undefined): number | null {
  if (!peer) return null
  return safeGet(() => getMarkedPeerId(peer), null)
}

function formatDurationShort(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s'
  const total = Math.floor(seconds)
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const parts: string[] = []
  if (days > 0) parts.push(`${days}d`)
  if (hours > 0) parts.push(`${hours}h`)
  if (minutes > 0) parts.push(`${minutes}m`)
  if (secs > 0 || parts.length === 0) parts.push(`${secs}s`)
  return parts.join(' ')
}

export function getSenderKey(
  type: SenderType,
  id: number | null,
  fallbackName?: string,
): string {
  if (id !== null) {
    return `${type}:${id}`
  }
  const normalized = (fallbackName ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
  return `${type}:${normalized || 'unknown'}`
}

function extractPeerAvatar(
  peer: User | Chat,
  senderKey: string,
): ExtractedSenderAvatar | null {
  const big = safeGet(() => peer.photo?.big ?? null, null)
  if (!big) return null
  const uniqueId = safeGet(() => big.uniqueFileId ?? null, null)
  return {
    senderKey,
    senderId: peer.id,
    location: big,
    uniqueId,
  }
}

export function serializePeerAsSender(
  peer: Peer | PeerSender | null | undefined,
  selfId: number,
  memberMeta?: { status?: string | null; title?: string | null },
): { sender: ExportedSender; avatar: ExtractedSenderAvatar | null } {
  if (!peer) {
    return {
      sender: {
        id: null,
        key: getSenderKey('unknown', null),
        type: 'unknown',
        displayName: 'Unknown',
        firstName: null,
        lastName: null,
        username: null,
        phoneNumber: null,
        isSelf: false,
        isBot: false,
        isDeleted: false,
        isVerified: false,
        isPremium: false,
        memberStatus: memberMeta?.status ?? null,
        memberTitle: memberMeta?.title ?? null,
        avatarPath: null,
      },
      avatar: null,
    }
  }

  if (peer.type === 'anonymous') {
    const displayName = peer.displayName?.trim() || 'Anonymous'
    return {
      sender: {
        id: null,
        key: getSenderKey('anonymous', null, displayName),
        type: 'anonymous',
        displayName,
        firstName: null,
        lastName: null,
        username: null,
        phoneNumber: null,
        isSelf: false,
        isBot: false,
        isDeleted: false,
        isVerified: false,
        isPremium: false,
        memberStatus: memberMeta?.status ?? null,
        memberTitle: memberMeta?.title ?? null,
        avatarPath: null,
      },
      avatar: null,
    }
  }

  if (peer.type === 'user') {
    const isSelf = Boolean(peer.isSelf) || peer.id === selfId
    const isDeleted = Boolean(peer.isDeleted)
    const rawFirstName = safeGet(() => peer.firstName, null)
    const firstName =
      isDeleted && peer.raw && !peer.raw.firstName
        ? null
        : rawFirstName || null
    const lastName = peer.lastName ? peer.lastName : null
    const joinedName = [firstName, lastName].filter(Boolean).join(' ').trim()
    const displayName =
      peer.displayName?.trim() ||
      joinedName ||
      (isDeleted ? 'Deleted Account' : `User ${peer.id}`)
    const key = getSenderKey('user', peer.id)

    const sender: ExportedSender = {
      id: peer.id,
      key,
      type: 'user',
      displayName,
      firstName,
      lastName,
      username: peer.username ?? null,
      phoneNumber: peer.phoneNumber ?? null,
      isSelf,
      isBot: Boolean(peer.isBot),
      isDeleted,
      isVerified: Boolean(peer.isVerified),
      isPremium: Boolean(peer.isPremium),
      memberStatus: memberMeta?.status ?? null,
      memberTitle: memberMeta?.title ?? null,
      avatarPath: null,
    }

    return {
      sender,
      avatar: extractPeerAvatar(peer, key),
    }
  }

  // Chat (group, supergroup, channel, gigagroup, etc.)
  const senderType: SenderType = peer.chatType === 'channel' ? 'channel' : 'chat'
  const key = getSenderKey(senderType, peer.id)
  const displayName =
    peer.title?.trim() ||
    peer.displayName?.trim() ||
    (senderType === 'channel' ? `Channel ${peer.id}` : `Chat ${peer.id}`)

  const sender: ExportedSender = {
    id: peer.id,
    key,
    type: senderType,
    displayName,
    firstName: null,
    lastName: null,
    username: peer.username ?? null,
    phoneNumber: null,
    isSelf: false,
    isBot: false,
    isDeleted: false,
    isVerified: Boolean(peer.isVerified),
    isPremium: false,
    memberStatus: memberMeta?.status ?? null,
    memberTitle: memberMeta?.title ?? null,
    avatarPath: null,
  }

  return {
    sender,
    avatar: extractPeerAvatar(peer, key),
  }
}

function isGenericDisplayName(name: string, id: number | null): boolean {
  const trimmed = name.trim()
  if (!trimmed) return true
  if (trimmed === 'Unknown' || trimmed === 'Anonymous' || trimmed === 'Deleted Account') {
    return true
  }
  if (id !== null) {
    return (
      trimmed === `User ${id}` ||
      trimmed === `Chat ${id}` ||
      trimmed === `Channel ${id}`
    )
  }
  return false
}

export function mergeSenderRecords(
  existing: ExportedSender | undefined,
  incoming: ExportedSender,
): ExportedSender {
  if (!existing) {
    return { ...incoming }
  }

  const incomingGeneric = isGenericDisplayName(incoming.displayName, incoming.id)
  const existingGeneric = isGenericDisplayName(existing.displayName, existing.id)
  let displayName = existing.displayName
  if (incoming.displayName.trim() && (!incomingGeneric || existingGeneric)) {
    displayName = incoming.displayName
  }

  return {
    id: existing.id ?? incoming.id,
    key: existing.key || incoming.key,
    type: existing.type !== 'unknown' ? existing.type : incoming.type,
    displayName,
    firstName: incoming.firstName ?? existing.firstName,
    lastName: incoming.lastName ?? existing.lastName,
    username: incoming.username ?? existing.username,
    phoneNumber: incoming.phoneNumber ?? existing.phoneNumber,
    isSelf: existing.isSelf || incoming.isSelf,
    isBot: existing.isBot || incoming.isBot,
    isDeleted: existing.isDeleted || incoming.isDeleted,
    isVerified: existing.isVerified || incoming.isVerified,
    isPremium: existing.isPremium || incoming.isPremium,
    memberStatus: incoming.memberStatus ?? existing.memberStatus,
    memberTitle: incoming.memberTitle ?? existing.memberTitle,
    avatarPath: incoming.avatarPath ?? existing.avatarPath,
  }
}

function serializeEntities(entities: ReadonlyArray<MessageEntity> | null | undefined): ExportedEntity[] {
  if (!entities || entities.length === 0) return []
  const result: ExportedEntity[] = []
  for (const entity of entities) {
    const exported: ExportedEntity = {
      offset: entity.offset,
      length: entity.length,
      kind: entity.kind,
    }
    const params = entity.params
    switch (params.kind) {
      case 'text_link':
        exported.url = params.url
        break
      case 'text_mention':
        exported.userId = params.userId
        break
      case 'pre':
        if (params.language) {
          exported.language = params.language
        }
        break
      case 'emoji':
        exported.emojiId = params.emojiId.toString()
        break
      case 'blockquote':
        exported.collapsible = Boolean(params.collapsible)
        break
      case 'date_time':
        exported.date = params.date.toISOString()
        break
      default:
        break
    }
    result.push(exported)
  }
  return result
}

function resolveUserLabel(msg: Message, userId: number): string {
  const user = safeGet(() => msg._peers?.user(userId), null)
  if (user && user._ === 'user') {
    const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim()
    if (name) return name
    if (user.username) return `@${user.username}`
  }
  return `user ${userId}`
}

function serializeAction(
  msg: Message,
  action: MessageAction,
  chatKind?: ChatKind,
): ExportedAction | null {
  if (!action) {
    if (msg.isService && msg.raw?._ === 'messageService' && msg.raw.action) {
      const rawType = msg.raw.action._
      return {
        type: rawType,
        summary: `Service action: ${rawType}`,
      }
    }
    return null
  }

  const isChannel = chatKind === 'channel'

  switch (action.type) {
    case 'chat_created':
      return {
        type: action.type,
        summary: `Created the group "${action.title}"`,
        title: action.title,
        users: [...action.users],
      }
    case 'channel_created':
      return {
        type: action.type,
        summary: `Created the ${isChannel ? 'channel' : 'supergroup'} "${action.title}"`,
        title: action.title,
      }
    case 'title_changed':
      return {
        type: action.type,
        summary: `Changed ${isChannel ? 'channel' : 'group'} title to "${action.title}"`,
        title: action.title,
      }
    case 'photo_changed':
      return {
        type: action.type,
        summary: `Updated ${isChannel ? 'channel' : 'group'} photo`,
      }
    case 'photo_deleted':
      return {
        type: action.type,
        summary: `Removed ${isChannel ? 'channel' : 'group'} photo`,
      }
    case 'users_added': {
      const names = action.users.map((uid) => resolveUserLabel(msg, uid))
      const summary =
        names.length === 0
          ? 'Added users to the group'
          : names.length <= 3
            ? `Added ${names.join(', ')} to the group`
            : `Added ${names.slice(0, 2).join(', ')} and ${names.length - 2} others to the group`
      return {
        type: action.type,
        summary,
        users: [...action.users],
      }
    }
    case 'user_left':
      return {
        type: action.type,
        summary: 'Left the group',
      }
    case 'user_removed': {
      const label = resolveUserLabel(msg, action.user)
      return {
        type: action.type,
        summary: `Removed ${label} from the group`,
        users: [action.user],
      }
    }
    case 'user_joined_link':
      return {
        type: action.type,
        summary: 'Joined the group via invite link',
        extra: { inviter: action.inviter },
      }
    case 'user_joined_approved':
      return {
        type: action.type,
        summary: 'Joined the group (approved by admin)',
      }
    case 'user_joined_community':
      return {
        type: action.type,
        summary: `Joined the group via community "${action.community.title}"`,
        extra: { communityId: action.community.id },
      }
    case 'message_pinned': {
      const pinnedId = msg.replyToMessage?.id ?? null
      return {
        type: action.type,
        summary: pinnedId !== null ? `Pinned message #${pinnedId}` : 'Pinned a message',
        ...(pinnedId !== null ? { extra: { pinnedMessageId: pinnedId } } : {}),
      }
    }
    case 'topic_created':
      return {
        type: action.type,
        summary: `Created topic "${action.title}"`,
        title: action.title,
        extra: {
          iconColor: action.iconColor,
          ...(action.iconCustomEmoji
            ? { iconCustomEmojiId: action.iconCustomEmoji.toString() }
            : {}),
        },
      }
    case 'topic_edited': {
      const parts: string[] = []
      if (action.title !== undefined) {
        parts.push(`renamed topic to "${action.title}"`)
      }
      if (action.closed !== undefined) {
        parts.push(action.closed ? 'closed the topic' : 'reopened the topic')
      }
      if (action.hidden !== undefined) {
        parts.push(action.hidden ? 'hid the General topic' : 'unhid the General topic')
      }
      if (action.iconCustomEmoji !== undefined) {
        parts.push('changed topic icon')
      }
      const summary =
        parts.length > 0
          ? parts[0]!.charAt(0).toUpperCase() + parts[0]!.slice(1) + (parts.length > 1 ? `, ${parts.slice(1).join(', ')}` : '')
          : 'Edited topic'
      return {
        type: action.type,
        summary,
        ...(action.title !== undefined ? { title: action.title } : {}),
        ...(action.closed !== undefined ? { closed: action.closed } : {}),
        ...(action.hidden !== undefined ? { hidden: action.hidden } : {}),
        ...(action.iconCustomEmoji !== undefined
          ? { extra: { iconCustomEmojiId: action.iconCustomEmoji.toString() } }
          : {}),
      }
    }
    case 'chat_migrate_to':
      return {
        type: action.type,
        summary: `Upgraded group to supergroup (${action.id})`,
        migratedChatId: action.id,
      }
    case 'channel_migrate_from':
      return {
        type: action.type,
        summary: `Upgraded from basic group "${action.title}"`,
        title: action.title,
        migratedChatId: action.id,
      }
    case 'group_call_started':
      return {
        type: action.type,
        summary: 'Started a group call',
      }
    case 'group_call_ended':
      return {
        type: action.type,
        summary: `Ended group call (${formatDurationShort(action.duration)})`,
        duration: action.duration,
      }
    case 'group_call_scheduled':
      return {
        type: action.type,
        summary: `Scheduled a group call for ${action.date.toISOString()}`,
        extra: { date: action.date.toISOString() },
      }
    case 'group_call_invite':
      return {
        type: action.type,
        summary: `Invited ${action.userIds.length} user(s) to the group call`,
        users: [...action.userIds],
      }
    case 'ttl_changed':
      return {
        type: action.type,
        summary:
          action.period > 0
            ? `Set auto-delete timer to ${formatDurationShort(action.period)}`
            : 'Disabled auto-delete timer',
        period: action.period,
      }
    case 'boost_apply':
      return {
        type: action.type,
        summary: `Boosted the ${isChannel ? 'channel' : 'group'} (${action.count}x)`,
        extra: { count: action.count },
      }
    case 'theme_changed':
      return {
        type: action.type,
        summary: `Changed chat theme to ${action.emoji}`,
        extra: { emoji: action.emoji },
      }
    case 'wallpaper_changed':
      return {
        type: action.type,
        summary: 'Changed chat wallpaper',
      }
    case 'giveaway_started':
      return {
        type: action.type,
        summary: 'Started a giveaway',
      }
    case 'giveaway_ended':
      return {
        type: action.type,
        summary: `Giveaway ended (${action.winners} winners)`,
        extra: { winners: action.winners, undistributed: action.undistributed },
      }
    case 'no_forwards_toggle':
      return {
        type: action.type,
        summary: action.newValue ? 'Enabled content protection' : 'Disabled content protection',
        extra: { prevValue: action.prevValue, newValue: action.newValue },
      }
    case 'todo_completions':
      return {
        type: action.type,
        summary: `Updated todo list (${action.completed.length} completed, ${action.uncompleted.length} uncompleted)`,
        extra: { completed: action.completed, uncompleted: action.uncompleted },
      }
    case 'todo_append_tasks':
      return {
        type: action.type,
        summary: `Added ${action.list.length} task(s) to todo list`,
      }
    case 'poll_append_answer':
      return {
        type: action.type,
        summary: 'Added an answer option to poll',
      }
    case 'poll_delete_answer':
      return {
        type: action.type,
        summary: 'Removed an answer option from poll',
      }
    case 'new_creator_pending':
      return {
        type: action.type,
        summary: `Pending group ownership transfer to ${action.newCreator.displayName}`,
        users: [action.newCreator.id],
      }
    case 'change_creator':
      return {
        type: action.type,
        summary: `Transferred group ownership to ${action.newCreator.displayName}`,
        users: [action.newCreator.id],
      }
    case 'custom':
      return {
        type: action.type,
        summary: action.action,
      }
    case 'contact_joined':
      return {
        type: action.type,
        summary: 'Joined Telegram',
      }
    case 'history_cleared':
      return {
        type: action.type,
        summary: 'Cleared chat history',
      }
    case 'screenshot_taken':
      return {
        type: action.type,
        summary: 'Took a screenshot',
      }
    case 'game_score':
      return {
        type: action.type,
        summary: `Scored ${action.score} in game`,
        extra: { score: action.score, gameId: action.gameId.toString() },
      }
    case 'call': {
      const callKind = action.isVideo ? 'video call' : 'voice call'
      const callLabel = action.isVideo ? 'Video call' : 'Voice call'
      const reasonType = action.reason?._
      let summary: string
      if (reasonType === 'phoneCallDiscardReasonMissed') {
        summary = `Missed ${callKind}`
      } else if (reasonType === 'phoneCallDiscardReasonBusy') {
        summary = `Declined ${callKind}`
      } else if (typeof action.duration === 'number' && action.duration > 0) {
        summary = `${callLabel} (${formatDurationShort(action.duration)})`
      } else {
        summary = callLabel
      }
      return {
        type: action.type,
        summary,
        duration: action.duration,
        ...(reasonType
          ? { extra: { reason: reasonType, isVideo: Boolean(action.isVideo) } }
          : {}),
      }
    }
    default:
      return {
        type: action.type,
        summary: action.type.replace(/_/g, ' '),
      }
  }
}

function serializePhoto(
  photo: Photo,
  sourceChatId: number,
  messageId: number,
): { media: ExportedMedia; download: ExtractedMediaDownload } {
  const fileUniqueId = safeGet(() => photo.uniqueFileId ?? null, null)
  const fileId = safeGet(() => photo.fileId ?? null, null)
  const fileSize = photo.fileSize ?? null

  const media: ExportedMedia = {
    type: 'photo',
    downloadable: true,
    downloadStatus: 'skipped',
    localPath: null,
    fileUniqueId,
    fileId,
    fileName: null,
    mimeType: 'image/jpeg',
    fileSize,
    width: photo.width ?? null,
    height: photo.height ?? null,
    hasSpoiler: Boolean(photo.hasSpoiler),
    ttlSeconds: photo.ttlSeconds ?? null,
  }

  const download: ExtractedMediaDownload = {
    category: 'photo',
    location: photo,
    fileUniqueId,
    fileId,
    fileName: null,
    mimeType: 'image/jpeg',
    fileSize,
    sourceChatId,
    messageId,
  }

  return { media, download }
}

function serializeMedia(
  msg: Message,
  parsedMedia: MessageMedia,
  action: MessageAction,
  ctx: SerializeMessageContext,
): { media: ExportedMedia | null; download: ExtractedMediaDownload | null } {
  if (!parsedMedia) {
    if (action?.type === 'photo_changed' && action.photo) {
      return serializePhoto(action.photo, ctx.sourceChatId, msg.id)
    }

    if (
      msg.raw?._ === 'message' &&
      msg.raw.media &&
      msg.raw.media._ !== 'messageMediaEmpty'
    ) {
      return {
        media: {
          type: 'unknown',
          downloadable: false,
          downloadStatus: 'not_downloadable',
        },
        download: null,
      }
    }

    return { media: null, download: null }
  }

  switch (parsedMedia.type) {
    case 'photo':
      return serializePhoto(parsedMedia, ctx.sourceChatId, msg.id)

    case 'video': {
      const category: MediaCategory = parsedMedia.isAnimation
        ? 'animation'
        : parsedMedia.isRound
          ? 'video_note'
          : 'video'
      const fileUniqueId = safeGet(() => parsedMedia.uniqueFileId ?? null, null)
      const fileId = safeGet(() => parsedMedia.fileId ?? null, null)
      const fileName = parsedMedia.fileName ?? null
      const mimeType =
        parsedMedia.mimeType || (parsedMedia.isLegacyGif ? 'image/gif' : 'video/mp4')
      const fileSize = parsedMedia.fileSize ?? null

      return {
        media: {
          type: category,
          downloadable: true,
          downloadStatus: 'skipped',
          localPath: null,
          fileUniqueId,
          fileId,
          fileName,
          mimeType,
          fileSize,
          width: parsedMedia.width ?? null,
          height: parsedMedia.height ?? null,
          duration: parsedMedia.duration ?? null,
          hasSpoiler: Boolean(parsedMedia.hasSpoiler),
          ttlSeconds: parsedMedia.ttlSeconds ?? null,
        },
        download: {
          category,
          location: parsedMedia,
          fileUniqueId,
          fileId,
          fileName,
          mimeType,
          fileSize,
          sourceChatId: ctx.sourceChatId,
          messageId: msg.id,
        },
      }
    }

    case 'voice': {
      const fileUniqueId = safeGet(() => parsedMedia.uniqueFileId ?? null, null)
      const fileId = safeGet(() => parsedMedia.fileId ?? null, null)
      const fileName = parsedMedia.fileName ?? null
      const mimeType = parsedMedia.mimeType || 'audio/ogg'
      const fileSize = parsedMedia.fileSize ?? null

      return {
        media: {
          type: 'voice',
          downloadable: true,
          downloadStatus: 'skipped',
          localPath: null,
          fileUniqueId,
          fileId,
          fileName,
          mimeType,
          fileSize,
          duration: parsedMedia.duration ?? null,
          ttlSeconds: parsedMedia.ttlSeconds ?? null,
        },
        download: {
          category: 'voice',
          location: parsedMedia,
          fileUniqueId,
          fileId,
          fileName,
          mimeType,
          fileSize,
          sourceChatId: ctx.sourceChatId,
          messageId: msg.id,
        },
      }
    }

    case 'audio': {
      const fileUniqueId = safeGet(() => parsedMedia.uniqueFileId ?? null, null)
      const fileId = safeGet(() => parsedMedia.fileId ?? null, null)
      const fileName = parsedMedia.fileName ?? null
      const mimeType = parsedMedia.mimeType || 'audio/mpeg'
      const fileSize = parsedMedia.fileSize ?? null

      return {
        media: {
          type: 'audio',
          downloadable: true,
          downloadStatus: 'skipped',
          localPath: null,
          fileUniqueId,
          fileId,
          fileName,
          mimeType,
          fileSize,
          duration: parsedMedia.duration ?? null,
          performer: parsedMedia.performer ?? null,
          title: parsedMedia.title ?? null,
        },
        download: {
          category: 'audio',
          location: parsedMedia,
          fileUniqueId,
          fileId,
          fileName,
          mimeType,
          fileSize,
          sourceChatId: ctx.sourceChatId,
          messageId: msg.id,
        },
      }
    }

    case 'sticker': {
      const fileUniqueId = safeGet(() => parsedMedia.uniqueFileId ?? null, null)
      const fileId = safeGet(() => parsedMedia.fileId ?? null, null)
      const fileName = parsedMedia.fileName ?? null
      const mimeType = parsedMedia.mimeType || null
      const fileSize = parsedMedia.fileSize ?? null

      return {
        media: {
          type: 'sticker',
          downloadable: true,
          downloadStatus: 'skipped',
          localPath: null,
          fileUniqueId,
          fileId,
          fileName,
          mimeType,
          fileSize,
          width: parsedMedia.width ?? null,
          height: parsedMedia.height ?? null,
          emoji: parsedMedia.emoji || null,
          stickerType: parsedMedia.stickerType ?? null,
          stickerSourceType: parsedMedia.sourceType ?? null,
        },
        download: {
          category: 'sticker',
          location: parsedMedia,
          fileUniqueId,
          fileId,
          fileName,
          mimeType,
          fileSize,
          sourceChatId: ctx.sourceChatId,
          messageId: msg.id,
        },
      }
    }

    case 'document': {
      const fileUniqueId = safeGet(() => parsedMedia.uniqueFileId ?? null, null)
      const fileId = safeGet(() => parsedMedia.fileId ?? null, null)
      const fileName = parsedMedia.fileName ?? null
      const mimeType = parsedMedia.mimeType || null
      const fileSize = parsedMedia.fileSize ?? null

      return {
        media: {
          type: 'document',
          downloadable: true,
          downloadStatus: 'skipped',
          localPath: null,
          fileUniqueId,
          fileId,
          fileName,
          mimeType,
          fileSize,
        },
        download: {
          category: 'document',
          location: parsedMedia,
          fileUniqueId,
          fileId,
          fileName,
          mimeType,
          fileSize,
          sourceChatId: ctx.sourceChatId,
          messageId: msg.id,
        },
      }
    }

    case 'poll':
      return {
        media: {
          type: 'poll',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          poll: {
            id: parsedMedia.id.toString(),
            question: parsedMedia.question,
            isClosed: Boolean(parsedMedia.isClosed),
            isPublic: Boolean(parsedMedia.isPublic),
            isQuiz: Boolean(parsedMedia.isQuiz),
            isMultiple: Boolean(parsedMedia.isMultiple),
            totalVoters: parsedMedia.voters ?? 0,
            solution: parsedMedia.solution ?? null,
            answers: parsedMedia.answers.map((ans) => ({
              text: ans.text,
              voters: ans.voters ?? 0,
              chosen: Boolean(ans.chosen),
              correct: Boolean(ans.correct),
            })),
          },
        },
        download: null,
      }

    case 'location':
      return {
        media: {
          type: 'location',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          location: {
            latitude: parsedMedia.latitude,
            longitude: parsedMedia.longitude,
            radius: parsedMedia.radius,
          },
        },
        download: null,
      }

    case 'live_location':
      return {
        media: {
          type: 'live_location',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          location: {
            latitude: parsedMedia.latitude,
            longitude: parsedMedia.longitude,
            radius: parsedMedia.radius,
            heading: parsedMedia.heading ?? null,
            period: parsedMedia.period,
          },
        },
        download: null,
      }

    case 'venue':
      return {
        media: {
          type: 'venue',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          location: {
            latitude: parsedMedia.location.latitude,
            longitude: parsedMedia.location.longitude,
            radius: parsedMedia.location.radius,
            title: parsedMedia.title,
            address: parsedMedia.address,
          },
        },
        download: null,
      }

    case 'contact':
      return {
        media: {
          type: 'contact',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          contact: {
            phoneNumber: parsedMedia.phoneNumber,
            firstName: parsedMedia.firstName,
            lastName: parsedMedia.lastName,
            userId: parsedMedia.userId,
          },
        },
        download: null,
      }

    case 'webpage': {
      const preview = parsedMedia.preview
      const exported: ExportedMedia = {
        type: 'webpage',
        downloadable: false,
        downloadStatus: 'not_downloadable',
        webpage: {
          url: preview.url,
          displayUrl: preview.displayUrl,
          siteName: preview.siteName ?? null,
          title: preview.title ?? null,
          description: preview.description ?? null,
          previewType: preview.previewType,
        },
      }
      const previewDoc = safeGet(() => preview.document, null)
      const previewPhoto = safeGet(() => preview.photo, null)
      if (previewDoc) {
        exported.fileUniqueId = safeGet(() => previewDoc.uniqueFileId ?? null, null)
        exported.fileId = safeGet(() => previewDoc.fileId ?? null, null)
        exported.fileName = previewDoc.fileName ?? null
        exported.mimeType = previewDoc.mimeType || null
        exported.fileSize = previewDoc.fileSize ?? null
      } else if (previewPhoto) {
        exported.fileUniqueId = safeGet(() => previewPhoto.uniqueFileId ?? null, null)
        exported.fileId = safeGet(() => previewPhoto.fileId ?? null, null)
        exported.mimeType = 'image/jpeg'
        exported.fileSize = previewPhoto.fileSize ?? null
        exported.width = previewPhoto.width ?? null
        exported.height = previewPhoto.height ?? null
      }
      return { media: exported, download: null }
    }

    case 'dice':
      return {
        media: {
          type: 'dice',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          dice: {
            emoji: parsedMedia.emoji,
            value: parsedMedia.value,
          },
        },
        download: null,
      }

    case 'game':
      return {
        media: {
          type: 'game',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          game: {
            title: parsedMedia.title,
            description: parsedMedia.description,
            shortName: parsedMedia.shortName,
          },
        },
        download: null,
      }

    case 'invoice':
      return {
        media: {
          type: 'invoice',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          invoice: {
            title: parsedMedia.title,
            description: parsedMedia.description,
            currency: parsedMedia.currency,
            amount: parsedMedia.amount.toString(),
            isTest: Boolean(parsedMedia.isTest()),
          },
        },
        download: null,
      }

    case 'story': {
      const peerId = safeGet(
        () => parsedMedia.peer.id,
        safeMarkedPeerId(parsedMedia.raw?.peer),
      )
      return {
        media: {
          type: 'story',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          story: {
            peerId,
            storyId: parsedMedia.storyId,
            isMention: Boolean(parsedMedia.isMention),
          },
        },
        download: null,
      }
    }

    case 'todo':
      return {
        media: {
          type: 'todo',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          todo: {
            title: parsedMedia.title.text,
            items: parsedMedia.items.map((item) => ({
              id: item.id,
              text: item.text.text,
              isCompleted: Boolean(item.isCompleted),
            })),
          },
        },
        download: null,
      }

    case 'paid': {
      const mediasCount = parsedMedia.medias?.length ?? 0
      const isPaid = mediasCount > 0
      const itemsCount = isPaid
        ? mediasCount
        : (parsedMedia.previews?.length ?? 0)
      return {
        media: {
          type: 'paid',
          downloadable: false,
          downloadStatus: 'not_downloadable',
          paid: {
            isPaid,
            priceStars: parsedMedia.price.toString(),
            itemsCount,
          },
        },
        download: null,
      }
    }

    default:
      return {
        media: {
          type: 'unknown',
          downloadable: false,
          downloadStatus: 'not_downloadable',
        },
        download: null,
      }
  }
}

function serializeReactions(
  msg: Message,
  selfId: number,
  recordPeer: (peer: Peer | PeerSender | null | undefined) => void,
): ExportedReaction[] {
  const reactionsInfo = safeGet(() => msg.reactions, null)
  if (!reactionsInfo || !reactionsInfo.reactions.length) return []

  const recentByKey = new Map<string, number[]>()
  for (const pr of reactionsInfo.recentReactions ?? []) {
    const key =
      typeof pr.emoji === 'string'
        ? `emoji:${pr.emoji}`
        : `custom:${pr.emoji.toString()}`
    let list = recentByKey.get(key)
    if (!list) {
      list = []
      recentByKey.set(key, list)
    }
    if (!list.includes(pr.peerId)) {
      list.push(pr.peerId)
    }
    const reactorPeer = safeGet(() => pr.peer, null)
    if (reactorPeer) {
      recordPeer(reactorPeer)
    }
  }

  const paidReactorIds: number[] = []
  for (const paid of reactionsInfo.paidReactions ?? []) {
    const paidPeer = safeGet(() => paid.peer, null)
    if (paidPeer) {
      if (!paidReactorIds.includes(paidPeer.id)) {
        paidReactorIds.push(paidPeer.id)
      }
      recordPeer(paidPeer)
    } else if (paid.my && !paidReactorIds.includes(selfId)) {
      paidReactorIds.push(selfId)
    }
  }

  return reactionsInfo.reactions.map((rc) => {
    const isPaid = Boolean(rc.isPaid)
    if (isPaid) {
      return {
        emoji: typeof rc.emoji === 'string' ? rc.emoji : '⭐',
        customEmojiId: null,
        isPaid: true,
        count: rc.count,
        chosenBySelf: rc.order !== null,
        recentReactorIds: paidReactorIds,
      }
    }

    if (typeof rc.emoji === 'string') {
      return {
        emoji: rc.emoji,
        customEmojiId: null,
        isPaid: false,
        count: rc.count,
        chosenBySelf: rc.order !== null,
        recentReactorIds: recentByKey.get(`emoji:${rc.emoji}`) ?? [],
      }
    }

    const customId = rc.emoji.toString()
    return {
      emoji: null,
      customEmojiId: customId,
      isPaid: false,
      count: rc.count,
      chosenBySelf: rc.order !== null,
      recentReactorIds: recentByKey.get(`custom:${customId}`) ?? [],
    }
  })
}

function toSnakeLower(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
}

function extractButtonTypeName(raw: string): string {
  const stripped = raw
    .replace(/^inputInlineButtonType/, '')
    .replace(/^inlineButtonType/, '')
    .replace(/^inputButtonType/, '')
    .replace(/^buttonType/, '')
    .replace(/^keyboardInlineButton/, '')
    .replace(/^keyboardButton/, '')
  if (!stripped) return 'text'
  return toSnakeLower(stripped)
}

function serializeKeyboardButton(btn: unknown): ExportedButton | null {
  if (!btn || typeof btn !== 'object') return null
  const record = btn as Record<string, unknown>
  const text = typeof record.text === 'string' ? record.text : ''

  let buttonType = 'text'
  let url: string | undefined

  if (
    record.type &&
    typeof record.type === 'object' &&
    '_' in record.type &&
    typeof (record.type as Record<string, unknown>)._ === 'string'
  ) {
    const typeObj = record.type as Record<string, unknown>
    buttonType = extractButtonTypeName(typeObj._ as string)
    if (typeof typeObj.url === 'string' && typeObj.url.length > 0) {
      url = typeObj.url
    }
  } else if (typeof record.type === 'string' && record.type.length > 0) {
    buttonType = record.type
  } else if (typeof record._ === 'string' && record._.length > 0) {
    buttonType = extractButtonTypeName(record._)
  }

  if (!url && typeof record.url === 'string' && record.url.length > 0) {
    url = record.url
  }

  return {
    text,
    type: buttonType,
    ...(url !== undefined ? { url } : {}),
  }
}

function serializeReplyMarkup(
  markup: ParsedReplyMarkup | null | undefined,
): ExportedReplyMarkup | null {
  if (!markup) return null
  if (markup.type === 'reply_hide' || markup.type === 'force_reply') {
    return {
      kind: markup.type,
      rows: [],
    }
  }
  if (markup.type === 'inline' || markup.type === 'reply') {
    const rawRows = Array.isArray(markup.buttons) ? markup.buttons : []
    const rows: ExportedButton[][] = []
    for (const rawRow of rawRows) {
      if (!Array.isArray(rawRow)) continue
      const parsedRow: ExportedButton[] = []
      for (const btn of rawRow) {
        const serialized = serializeKeyboardButton(btn)
        if (serialized) parsedRow.push(serialized)
      }
      if (parsedRow.length > 0) {
        rows.push(parsedRow)
      }
    }
    return {
      kind: markup.type,
      rows,
    }
  }
  return null
}

export function serializeMessage(
  msg: Message,
  ctx: SerializeMessageContext,
): SerializedMessageBundle {
  const sendersMap = new Map<string, ExportedSender>()
  const avatarsMap = new Map<string, ExtractedSenderAvatar>()

  const recordSender = (
    sender: ExportedSender,
    avatar: ExtractedSenderAvatar | null,
  ): void => {
    const merged = mergeSenderRecords(sendersMap.get(sender.key), sender)
    sendersMap.set(merged.key, merged)
    if (avatar && !avatarsMap.has(avatar.senderKey)) {
      avatarsMap.set(avatar.senderKey, avatar)
    }
  }

  const recordPeer = (peer: Peer | PeerSender | null | undefined): void => {
    if (!peer || peer.type === 'anonymous') return
    const { sender, avatar } = serializePeerAsSender(peer, ctx.selfId)
    recordSender(sender, avatar)
  }

  // Primary sender
  const rawSenderPeer = safeGet<Peer | null>(() => msg.sender, null)
  const fromRank = msg.fromRank ?? null
  let primarySender: ExportedSender
  let primaryAvatar: ExtractedSenderAvatar | null = null

  if (rawSenderPeer) {
    const serialized = serializePeerAsSender(
      rawSenderPeer,
      ctx.selfId,
      fromRank ? { title: fromRank } : undefined,
    )
    primarySender = serialized.sender
    primaryAvatar = serialized.avatar
  } else {
    const fallbackId = safeMarkedPeerId(msg.raw?.fromId)
    const fallbackType: SenderType =
      msg.raw?.fromId?._ === 'peerUser'
        ? 'user'
        : msg.raw?.fromId?._ === 'peerChannel'
          ? 'channel'
          : msg.raw?.fromId?._ === 'peerChat'
            ? 'chat'
            : 'unknown'
    primarySender = {
      id: fallbackId,
      key: getSenderKey(fallbackType, fallbackId),
      type: fallbackType,
      displayName:
        fallbackId !== null
          ? fallbackType === 'user'
            ? `User ${fallbackId}`
            : fallbackType === 'channel'
              ? `Channel ${fallbackId}`
              : `Chat ${fallbackId}`
          : 'Unknown',
      firstName: null,
      lastName: null,
      username: null,
      phoneNumber: null,
      isSelf: fallbackType === 'user' && fallbackId === ctx.selfId,
      isBot: false,
      isDeleted: false,
      isVerified: false,
      isPremium: false,
      memberStatus: null,
      memberTitle: fromRank,
      avatarPath: null,
    }
  }

  const isChannelPost = Boolean(safeGet(() => msg.isChannelPost, false))
  const isOutgoing = Boolean(msg.isOutgoing)
  let fromSelf: boolean
  if (ctx.chatKind === 'saved') {
    fromSelf = true
  } else if (isChannelPost && primarySender.type === 'channel') {
    fromSelf = false
  } else {
    fromSelf =
      isOutgoing ||
      (primarySender.type === 'user' && primarySender.isSelf) ||
      primarySender.id === ctx.selfId
  }

  if (fromSelf && primarySender.type === 'user' && !primarySender.isSelf) {
    primarySender = { ...primarySender, isSelf: true }
  }
  recordSender(primarySender, primaryAvatar)

  // Action & Media
  const parsedAction = safeGet<MessageAction>(() => msg.action, null)
  const exportedAction = serializeAction(msg, parsedAction, ctx.chatKind)
  const parsedMedia = safeGet<MessageMedia>(() => msg.media, null)
  const { media: exportedMedia, download: mediaDownload } = serializeMedia(
    msg,
    parsedMedia,
    parsedAction,
    ctx,
  )

  // Reply
  let exportedReply: ExportedReply | null = null
  const replyInfo = safeGet(() => msg.replyToMessage, null)
  if (replyInfo) {
    const isForumTopicHeaderOnly =
      Boolean(replyInfo.isForumTopic) &&
      replyInfo.raw?.replyToTopId === undefined &&
      (replyInfo.raw !== undefined ||
        replyInfo.threadId === null ||
        replyInfo.id === replyInfo.threadId) &&
      replyInfo.origin === 'same_chat' &&
      !replyInfo.isQuote &&
      !replyInfo.quoteText

    if (!isForumTopicHeaderOnly) {
      const replyChat = safeGet(() => replyInfo.chat, null)
      const replySenderPeer = safeGet(() => replyInfo.sender, null)
      let replySenderId: number | null = null
      let replySenderName: string | null = null

      if (replySenderPeer) {
        const { sender, avatar } = serializePeerAsSender(replySenderPeer, ctx.selfId)
        replySenderId = sender.id
        replySenderName = sender.displayName
        if (replySenderPeer.type !== 'anonymous') {
          recordSender(sender, avatar)
        }
      }

      exportedReply = {
        origin: replyInfo.origin,
        messageId: replyInfo.id ?? null,
        threadId: replyInfo.threadId ?? null,
        chatId: replyChat?.id ?? safeMarkedPeerId(replyInfo.raw?.replyToPeerId),
        senderId: replySenderId,
        senderName: replySenderName,
        isQuote: Boolean(replyInfo.isQuote),
        quoteText: replyInfo.quoteText ? replyInfo.quoteText : null,
        quoteEntities: serializeEntities(replyInfo.quoteEntities),
      }
    }
  }

  // Forum Topic ID
  let topicId: number | null = null
  if (parsedAction?.type === 'topic_created') {
    topicId = msg.id
  } else if (replyInfo?.isForumTopic) {
    topicId = replyInfo.threadId ?? replyInfo.id ?? 1
  } else if (ctx.isForum && !ctx.isFromMigratedGroup) {
    if (!msg.isService) {
      topicId = 1
    } else if (parsedAction?.type === 'topic_edited' && parsedAction.hidden !== undefined) {
      topicId = 1
    }
  }

  // Forward
  let exportedForward: ExportedForward | null = null
  const fwdInfo = safeGet(() => msg.forward, null)
  if (fwdInfo) {
    const fwdSenderPeer = safeGet<PeerSender | null>(() => fwdInfo.sender, null)
    let fwdSender: ExportedSender
    if (fwdSenderPeer) {
      const serialized = serializePeerAsSender(fwdSenderPeer, ctx.selfId)
      fwdSender = serialized.sender
      if (fwdSenderPeer.type !== 'anonymous') {
        recordSender(serialized.sender, serialized.avatar)
      }
    } else if (fwdInfo.raw?.fromName) {
      fwdSender = serializePeerAsSender(
        { type: 'anonymous', displayName: fwdInfo.raw.fromName },
        ctx.selfId,
      ).sender
    } else {
      const rawFwdId = safeMarkedPeerId(fwdInfo.raw?.fromId)
      const rawFwdType: SenderType =
        fwdInfo.raw?.fromId?._ === 'peerUser'
          ? 'user'
          : fwdInfo.raw?.fromId?._ === 'peerChannel'
            ? 'channel'
            : fwdInfo.raw?.fromId?._ === 'peerChat'
              ? 'chat'
              : 'unknown'
      fwdSender = {
        id: rawFwdId,
        key: getSenderKey(rawFwdType, rawFwdId),
        type: rawFwdType,
        displayName: rawFwdId !== null ? `Peer ${rawFwdId}` : 'Unknown',
        firstName: null,
        lastName: null,
        username: null,
        phoneNumber: null,
        isSelf: rawFwdType === 'user' && rawFwdId === ctx.selfId,
        isBot: false,
        isDeleted: false,
        isVerified: false,
        isPremium: false,
        memberStatus: null,
        memberTitle: null,
        avatarPath: null,
      }
    }

    const fromChat = safeGet(() => fwdInfo.fromChat(), null)
    if (fromChat) {
      recordPeer(fromChat)
    }

    const fwdDate = fwdInfo.date
    exportedForward = {
      date: fwdDate.toISOString(),
      dateUnix: Math.floor(fwdDate.getTime() / 1000),
      senderId: fwdSender.id,
      senderKey: fwdSender.key,
      senderName: fwdSender.displayName,
      senderType: fwdSender.type,
      fromChatId:
        fromChat?.id ??
        safeMarkedPeerId(fwdInfo.raw?.savedFromPeer) ??
        (fwdSender.type === 'channel' ? fwdSender.id : null),
      fromMessageId: fwdInfo.fromMessageId ?? fwdInfo.raw?.channelPost ?? null,
      signature: fwdInfo.signature ?? null,
    }
  }

  // Via bot
  const viaBotPeer = safeGet(() => msg.viaBot, null)
  if (viaBotPeer) {
    recordPeer(viaBotPeer)
  }
  const viaBotId =
    viaBotPeer?.id ?? (msg.raw?._ === 'message' ? (msg.raw.viaBotId ?? null) : null)

  // Reactions
  const exportedReactions = serializeReactions(msg, ctx.selfId, recordPeer)

  // Replies count, saved peer, and reply markup
  const repliesCount = safeGet<number | null>(() => msg.replies?.count ?? null, null)
  const savedPeerId = safeGet<number | null>(() => msg.savedPeerId ?? null, null)
  let savedPeerName: string | null = null
  const savedPeer = safeGet<Peer | null>(() => msg.savedPeer ?? null, null)
  if (savedPeer) {
    const { sender: savedSender, avatar: savedAvatar } = serializePeerAsSender(
      savedPeer,
      ctx.selfId,
    )
    recordSender(savedSender, savedAvatar)
    savedPeerName = savedSender.displayName
  }
  const replyMarkup = serializeReplyMarkup(
    safeGet<ParsedReplyMarkup | null>(() => msg.markup, null),
  )

  // Dates
  const date = msg.date
  const editDate = msg.editDate

  // Permalink (basic groups and gigagroups throw MtArgumentError)
  const link = safeGet<string | null>(() => msg.link, null)

  const exportedMessage: ExportedMessage = {
    id: msg.id,
    chatId: ctx.chatId,
    sourceChatId: ctx.sourceChatId,
    isFromMigratedGroup: ctx.isFromMigratedGroup,
    date: date.toISOString(),
    dateUnix: Math.floor(date.getTime() / 1000),
    editDate: editDate ? editDate.toISOString() : null,
    editDateUnix: editDate ? Math.floor(editDate.getTime() / 1000) : null,
    isOutgoing,
    fromSelf,
    isService: Boolean(msg.isService),
    isPinned: Boolean(msg.isPinned),
    isSilent: Boolean(msg.isSilent),
    isAutomaticForward: safeGet(() => Boolean(msg.isAutomaticForward), false),
    isChannelPost,
    senderId: primarySender.id,
    senderKey: primarySender.key,
    senderType: primarySender.type,
    senderName: primarySender.displayName,
    authorSignature: msg.signature ?? null,
    fromRank,
    topicId,
    groupedId: msg.groupedId ? msg.groupedId.toString() : null,
    viaBotId,
    views: msg.views ?? null,
    forwards: msg.forwards ?? null,
    repliesCount,
    ttlPeriod: msg.ttlPeriod ?? null,
    savedPeerId,
    savedPeerName,
    replyMarkup,
    text: msg.text ?? '',
    entities: serializeEntities(safeGet(() => msg.entities, [])),
    replyTo: exportedReply,
    forward: exportedForward,
    media: exportedMedia,
    action: exportedAction,
    reactions: exportedReactions,
    link,
    ...(ctx.isComment ? { isComment: true } : {}),
    ...(ctx.parentPostId !== undefined && ctx.parentPostId !== null
      ? { parentPostId: ctx.parentPostId }
      : {}),
  }

  return {
    message: exportedMessage,
    senders: Array.from(sendersMap.values()),
    mediaDownload,
    avatars: Array.from(avatarsMap.values()),
  }
}
