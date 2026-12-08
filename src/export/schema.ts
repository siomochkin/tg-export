export const EXPORT_SCHEMA_VERSION = '1.1.0'
export const EXPORTER_VERSION = '1.1.0'

export type ExportFormat = 'jsonl' | 'json' | 'md' | 'html'

export type GroupKind = 'group' | 'supergroup' | 'forum' | 'gigagroup'

export type ChatKind =
  | 'private'
  | 'saved'
  | 'bot'
  | 'channel'
  | 'monoforum'
  | GroupKind

export const GROUP_CHAT_KINDS: readonly GroupKind[] = [
  'group',
  'supergroup',
  'forum',
  'gigagroup',
] as const

export const ALL_CHAT_KINDS: readonly ChatKind[] = [
  'private',
  'saved',
  'bot',
  'channel',
  'group',
  'supergroup',
  'forum',
  'gigagroup',
  'monoforum',
] as const

export function isGroupChatKind(kind: ChatKind): kind is GroupKind {
  return (
    kind === 'group' ||
    kind === 'supergroup' ||
    kind === 'forum' ||
    kind === 'gigagroup'
  )
}

export function isUserChatKind(kind: ChatKind): boolean {
  return kind === 'private' || kind === 'saved' || kind === 'bot'
}

export type ChannelCommentsMode = 'none' | 'inline' | 'separate' | 'both'

export type RateLimitPreset = 'safe' | 'balanced' | 'fast' | 'unlimited'

export type RateLimitBucketName =
  | 'history'
  | 'comments'
  | 'members'
  | 'media'
  | 'resolve'
  | 'metadata'

export const ALL_RATE_LIMIT_BUCKETS: readonly RateLimitBucketName[] = [
  'history',
  'comments',
  'members',
  'media',
  'resolve',
  'metadata',
] as const

export interface RateLimitBucketSpec {
  maxRequests: number
  windowMs: number
  minIntervalMs?: number
  burst?: number
}

export interface RateLimitConfig {
  preset: RateLimitPreset
  adaptive: boolean
  floodWaitBufferSeconds: number
  maxFloodWaitSeconds: number
  maxFloodRetries: number
  minDelayMs: number | null
  buckets: Partial<Record<RateLimitBucketName, RateLimitBucketSpec | null>>
}

export type MediaCategory =
  | 'photo'
  | 'video'
  | 'voice'
  | 'video_note'
  | 'audio'
  | 'animation'
  | 'sticker'
  | 'document'

export const ALL_MEDIA_CATEGORIES: readonly MediaCategory[] = [
  'photo',
  'video',
  'voice',
  'video_note',
  'audio',
  'animation',
  'sticker',
  'document',
] as const

export interface DiscoveredChat {
  id: number
  title: string
  username: string | null
  kind: ChatKind
  isForum: boolean
  isArchived: boolean
  isPinned: boolean
  isCreator: boolean
  isAdmin: boolean
  isMember: boolean
  hasContentProtection: boolean
  membersCount: number | null
  unreadCount: number
  lastMessageDate: string | null
  linkedChatId: number | null
  linkedChatTitle: string | null
  migratedFromChatId: number | null
  migratedToChatId: number | null
  hasPhoto: boolean
  phoneNumber?: string | null
  isBot?: boolean
  isDeleted?: boolean
  isVerified?: boolean
  isSupport?: boolean
  isSelf?: boolean
  isResolvedOutsideDialogs?: boolean
}

/** Backwards-compatible alias for {@link DiscoveredChat}. */
export type DiscoveredGroup = DiscoveredChat

export interface ExportedChat {
  id: number
  title: string
  username: string | null
  usernames: string[]
  kind: ChatKind
  isForum: boolean
  isArchived: boolean
  isVerified: boolean
  isCreator: boolean
  isAdmin: boolean
  hasContentProtection: boolean
  membersCount: number | null
  description: string | null
  linkedChat: {
    id: number
    title: string
    username: string | null
  } | null
  migratedFrom: {
    chatId: number
    maxMessageId: number
    title?: string | null
  } | null
  avatarPath: string | null
  firstName?: string | null
  lastName?: string | null
  phoneNumber?: string | null
  isBot?: boolean
  isDeleted?: boolean
  isSupport?: boolean
  isPremium?: boolean
  isBlocked?: boolean
  hasSignatures?: boolean
  hasProfileSignatures?: boolean
  ttlPeriod?: number | null
}

export interface ExportedTopic {
  id: number
  title: string
  isGeneral: boolean
  isClosed: boolean
  isPinned: boolean
  iconColor: number | null
  iconCustomEmojiId: string | null
  createdAt: string | null
  creatorId: number | null
}

export type SenderType = 'user' | 'chat' | 'channel' | 'anonymous' | 'unknown'

export interface ExportedSender {
  id: number | null
  key: string
  type: SenderType
  displayName: string
  firstName: string | null
  lastName: string | null
  username: string | null
  phoneNumber: string | null
  isSelf: boolean
  isBot: boolean
  isDeleted: boolean
  isVerified: boolean
  isPremium: boolean
  memberStatus: string | null
  memberTitle: string | null
  avatarPath: string | null
}

export interface ExportedEntity {
  offset: number
  length: number
  kind: string
  url?: string
  userId?: number
  language?: string
  emojiId?: string
  collapsible?: boolean
  date?: string
}

export interface ExportedForward {
  date: string
  dateUnix: number
  senderId: number | null
  senderKey: string | null
  senderName: string
  senderType: SenderType
  fromChatId: number | null
  fromMessageId: number | null
  signature: string | null
}

export interface ExportedReply {
  origin: 'same_chat' | 'other_chat' | 'private'
  messageId: number | null
  threadId: number | null
  chatId: number | null
  senderId: number | null
  senderName: string | null
  isQuote: boolean
  quoteText: string | null
  quoteEntities: ExportedEntity[]
}

export interface ExportedReaction {
  emoji: string | null
  customEmojiId: string | null
  isPaid: boolean
  count: number
  chosenBySelf: boolean
  recentReactorIds: number[]
}

export interface ExportedButton {
  text: string
  type: string
  url?: string
}

export interface ExportedReplyMarkup {
  kind: 'inline' | 'reply' | 'reply_hide' | 'force_reply'
  rows: ExportedButton[][]
}

export type MediaDownloadStatus =
  | 'downloaded'
  | 'skipped'
  | 'failed'
  | 'not_downloadable'

export interface ExportedPollAnswer {
  text: string
  voters: number
  chosen: boolean
  correct: boolean
}

export interface ExportedMedia {
  type:
    | MediaCategory
    | 'poll'
    | 'location'
    | 'live_location'
    | 'venue'
    | 'contact'
    | 'webpage'
    | 'dice'
    | 'game'
    | 'invoice'
    | 'story'
    | 'todo'
    | 'paid'
    | 'unknown'
  downloadable: boolean
  downloadStatus: MediaDownloadStatus
  downloadError?: string
  localPath?: string | null
  fileUniqueId?: string | null
  fileId?: string | null
  fileName?: string | null
  mimeType?: string | null
  fileSize?: number | null
  width?: number | null
  height?: number | null
  duration?: number | null
  hasSpoiler?: boolean
  ttlSeconds?: number | null
  // Audio / Voice
  performer?: string | null
  title?: string | null
  // Sticker
  emoji?: string | null
  stickerType?: string | null
  stickerSourceType?: string | null
  // Poll
  poll?: {
    id: string
    question: string
    isClosed: boolean
    isPublic: boolean
    isQuiz: boolean
    isMultiple: boolean
    totalVoters: number
    solution: string | null
    answers: ExportedPollAnswer[]
  }
  // Location / Live Location / Venue
  location?: {
    latitude: number
    longitude: number
    radius?: number
    heading?: number | null
    period?: number
    title?: string
    address?: string
  }
  // Contact
  contact?: {
    phoneNumber: string
    firstName: string
    lastName: string
    userId: number
  }
  // WebPage preview
  webpage?: {
    url: string
    displayUrl: string
    siteName: string | null
    title: string | null
    description: string | null
    previewType: string
  }
  // Dice
  dice?: {
    emoji: string
    value: number
  }
  // Game
  game?: {
    title: string
    description: string
    shortName: string
  }
  // Invoice
  invoice?: {
    title: string
    description: string
    currency: string
    amount: string
    isTest: boolean
  }
  // Story
  story?: {
    peerId: number | null
    storyId: number
    isMention: boolean
  }
  // Todo list
  todo?: {
    title: string
    items: Array<{
      id: number
      text: string
      isCompleted: boolean
    }>
  }
  // Paid media
  paid?: {
    isPaid: boolean
    priceStars: string
    itemsCount: number
  }
}

export interface ExportedAction {
  type: string
  summary: string
  title?: string
  users?: number[]
  migratedChatId?: number
  duration?: number
  period?: number
  closed?: boolean
  hidden?: boolean
  extra?: Record<string, unknown>
}

export interface ExportedMessage {
  id: number
  chatId: number
  sourceChatId: number
  isFromMigratedGroup: boolean
  date: string
  dateUnix: number
  editDate: string | null
  editDateUnix: number | null
  isOutgoing: boolean
  fromSelf: boolean
  isService: boolean
  isPinned: boolean
  isSilent: boolean
  isAutomaticForward: boolean
  isChannelPost?: boolean
  senderId: number | null
  senderKey: string
  senderType: SenderType
  senderName: string
  authorSignature: string | null
  fromRank: string | null
  topicId: number | null
  groupedId: string | null
  viaBotId: number | null
  views: number | null
  forwards: number | null
  repliesCount?: number | null
  ttlPeriod: number | null
  savedPeerId?: number | null
  savedPeerName?: string | null
  replyMarkup?: ExportedReplyMarkup | null
  text: string
  entities: ExportedEntity[]
  replyTo: ExportedReply | null
  forward: ExportedForward | null
  media: ExportedMedia | null
  action: ExportedAction | null
  reactions: ExportedReaction[]
  link: string | null
  isComment?: boolean
  parentPostId?: number | null
  comments?: ExportedMessage[]
}

export interface FailedMediaRecord {
  chatId: number
  sourceChatId: number
  messageId: number
  mediaType: string
  fileUniqueId: string | null
  targetPath: string | null
  reason: string
  attempts: number
  lastAttemptAt: string
}

export interface ExportState {
  schemaVersion: string
  chatId: number
  oldestExportedMsgId: number | null
  newestExportedMsgId: number | null
  completedFullBackfill: boolean
  migratedGroupId: number | null
  migratedGroupCompleted: boolean
  oldestMigratedMsgId: number | null
  fileIndex: Record<string, string>
  avatarIndex: Record<string, string>
  failedMedia: FailedMediaRecord[]
  lastUpdatedAt: string
}

export interface ExportStats {
  totalMessages: number
  migratedMessages: number
  serviceMessages: number
  ownerMessages: number
  commentsCount?: number
  uniqueSenders: number
  topicsCount: number
  mediaTotal: number
  mediaDownloaded: number
  mediaDeduplicated: number
  mediaSkipped: number
  mediaFailed: number
  avatarsDownloaded: number
  bytesDownloaded: number
  durationMs: number
  floodWaitsCount?: number
  floodWaitTotalSeconds?: number
}

export interface ExportManifest {
  schemaVersion: string
  exporterVersion: string
  exportedAt: string
  completedAt: string | null
  interrupted: boolean
  profile: string
  account: {
    id: number
    displayName: string
    username: string | null
  }
  chat: ExportedChat
  formats: ExportFormat[]
  options: {
    downloadMedia: boolean
    downloadAvatars: boolean
    mediaTypes: MediaCategory[] | null
    maxMediaSizeBytes: number | null
    fromDate: string | null
    toDate: string | null
    includeMigrated: boolean
    useTakeout: boolean
    organizeByType?: boolean
    channelComments?: ChannelCommentsMode
    rateLimitPreset?: RateLimitPreset
  }
  stats: ExportStats
  failedMediaCount: number
}

export interface ExportOptions {
  outDir: string
  formats: ExportFormat[]
  downloadMedia: boolean
  downloadAvatars: boolean
  mediaTypes: MediaCategory[] | null
  maxMediaSizeBytes: number | null
  fromDate: Date | null
  toDate: Date | null
  includeMigrated: boolean
  useTakeout: boolean
  concurrency: number
  retryFailed: boolean
  fullReexport: boolean
  profile: string
  organizeByType?: boolean
  channelComments?: ChannelCommentsMode
  rateLimits?: RateLimitConfig
}

export type ExportProgressEvent =
  | {
      type: 'group_start'
      groupIndex: number
      groupTotal: number
      group: DiscoveredChat
      outputDir: string
    }
  | {
      type: 'phase'
      chatId: number
      phase:
        | 'metadata'
        | 'topics'
        | 'members'
        | 'messages'
        | 'migrated_messages'
        | 'comments'
        | 'media'
        | 'avatars'
        | 'writers'
        | 'done'
      detail?: string
    }
  | {
      type: 'messages_progress'
      chatId: number
      fetchedCount: number
      migratedCount: number
      currentDate?: string
    }
  | {
      type: 'media_progress'
      chatId: number
      downloaded: number
      deduplicated: number
      skipped: number
      failed: number
      totalQueued: number
      bytesDownloaded: number
    }
  | {
      type: 'flood_wait'
      chatId?: number
      seconds: number
      reason: string
      bucket?: RateLimitBucketName
      method?: string
      adaptedRateSummary?: string
      isTakeout?: boolean
    }
  | {
      type: 'rate_limit_info'
      summary: string
      isTakeout: boolean
    }
  | {
      type: 'warning'
      chatId?: number
      message: string
    }
  | {
      type: 'group_complete'
      groupIndex: number
      groupTotal: number
      chat: ExportedChat
      outputDir: string
      stats: ExportStats
      interrupted: boolean
    }
