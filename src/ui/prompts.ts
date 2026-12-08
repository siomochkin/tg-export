import { checkbox, confirm, input, select } from '@inquirer/prompts'
import { DEFAULT_PROFILE } from '../config/paths.js'
import {
  ALL_CHAT_KINDS,
  ALL_MEDIA_CATEGORIES,
  GROUP_CHAT_KINDS,
  isGroupChatKind,
  type ChannelCommentsMode,
  type ChatKind,
  type DiscoveredChat,
  type ExportFormat,
  type ExportOptions,
  type MediaCategory,
} from '../export/schema.js'

const ALL_EXPORT_FORMATS: readonly ExportFormat[] = ['jsonl', 'json', 'md', 'html'] as const
const ALL_CHANNEL_COMMENTS_MODES: readonly ChannelCommentsMode[] = [
  'none',
  'inline',
  'separate',
  'both',
] as const

const EXPORT_FORMAT_SET = new Set<string>(ALL_EXPORT_FORMATS)
const MEDIA_CATEGORY_SET = new Set<string>(ALL_MEDIA_CATEGORIES)
const CHAT_KIND_SET = new Set<string>(ALL_CHAT_KINDS)
const CHANNEL_COMMENTS_MODE_SET = new Set<string>(ALL_CHANNEL_COMMENTS_MODES)

export const KIND_LABELS: Record<ChatKind, string> = {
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

const CHAT_TYPE_ALIASES: Record<string, readonly ChatKind[]> = {
  groups: GROUP_CHAT_KINDS,
  dms: ['private', 'saved'],
  dm: ['private', 'saved'],
  users: ['private', 'saved', 'bot'],
  channels: ['channel'],
  bots: ['bot'],
  monoforums: ['monoforum'],
}

const VALID_CHAT_TYPE_HELP = [
  'all',
  ...ALL_CHAT_KINDS,
  ...Object.keys(CHAT_TYPE_ALIASES),
].join(', ')

const BYTE_UNIT_MULTIPLIERS: Record<string, number> = {
  '': 1,
  b: 1,
  byte: 1,
  bytes: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
}

export function parseByteSize(raw: string): number {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('Byte size cannot be empty. Examples: 50MB, 1.5GB, 512KB, 1048576')
  }

  const match = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]*)$/.exec(trimmed)
  if (!match?.[1]) {
    throw new Error(
      `Invalid byte size "${raw}". Expected a positive number with optional unit (B, KB, MB, GB, TB), e.g. "50MB" or "1.5GB".`,
    )
  }

  const numericValue = Number(match[1])
  const unitKey = (match[2] ?? '').toLowerCase()
  const multiplier = BYTE_UNIT_MULTIPLIERS[unitKey]

  if (multiplier === undefined) {
    throw new Error(
      `Unknown size unit "${match[2]}" in "${raw}". Supported units: B, KB, MB, GB, TB.`,
    )
  }

  const bytes = Math.floor(numericValue * multiplier)
  if (!Number.isFinite(bytes) || bytes <= 0) {
    throw new Error(`Byte size "${raw}" must be greater than zero.`)
  }

  return bytes
}

export function parseFormats(raw: string): ExportFormat[] {
  const tokens = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0)

  if (tokens.length === 0) {
    throw new Error(
      `At least one output format is required. Valid values: ${ALL_EXPORT_FORMATS.join(', ')}, all.`,
    )
  }

  const result: ExportFormat[] = []
  const seen = new Set<ExportFormat>()

  for (const token of tokens) {
    if (token === 'all') {
      for (const fmt of ALL_EXPORT_FORMATS) {
        if (!seen.has(fmt)) {
          seen.add(fmt)
          result.push(fmt)
        }
      }
      continue
    }

    if (!EXPORT_FORMAT_SET.has(token)) {
      throw new Error(
        `Invalid export format "${token}". Valid values: ${ALL_EXPORT_FORMATS.join(', ')}, all.`,
      )
    }

    const fmt = token as ExportFormat
    if (!seen.has(fmt)) {
      seen.add(fmt)
      result.push(fmt)
    }
  }

  return result
}

export function parseMediaTypes(raw: string): MediaCategory[] {
  const tokens = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0)

  if (tokens.length === 0) {
    throw new Error(
      `At least one media type is required. Valid values: ${ALL_MEDIA_CATEGORIES.join(', ')}, all.`,
    )
  }

  const result: MediaCategory[] = []
  const seen = new Set<MediaCategory>()

  for (const token of tokens) {
    if (token === 'all') {
      for (const cat of ALL_MEDIA_CATEGORIES) {
        if (!seen.has(cat)) {
          seen.add(cat)
          result.push(cat)
        }
      }
      continue
    }

    if (!MEDIA_CATEGORY_SET.has(token)) {
      throw new Error(
        `Invalid media type "${token}". Valid values: ${ALL_MEDIA_CATEGORIES.join(', ')}, all.`,
      )
    }

    const cat = token as MediaCategory
    if (!seen.has(cat)) {
      seen.add(cat)
      result.push(cat)
    }
  }

  return result
}

export function parseChatTypeFilters(raw: string): ChatKind[] | null {
  const tokens = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0)

  if (tokens.length === 0) {
    throw new Error(
      `At least one chat type is required. Valid values: ${VALID_CHAT_TYPE_HELP}.`,
    )
  }

  let hasAll = false
  const result: ChatKind[] = []
  const seen = new Set<ChatKind>()

  for (const token of tokens) {
    if (token === 'all') {
      hasAll = true
      continue
    }

    const aliasKinds = CHAT_TYPE_ALIASES[token]
    if (aliasKinds) {
      for (const kind of aliasKinds) {
        if (!seen.has(kind)) {
          seen.add(kind)
          result.push(kind)
        }
      }
      continue
    }

    if (!CHAT_KIND_SET.has(token)) {
      throw new Error(
        `Invalid chat type "${token}". Valid values: ${VALID_CHAT_TYPE_HELP}.`,
      )
    }

    const kind = token as ChatKind
    if (!seen.has(kind)) {
      seen.add(kind)
      result.push(kind)
    }
  }

  if (hasAll) {
    return null
  }

  return result
}

export function parseChannelCommentsMode(raw: string): ChannelCommentsMode {
  const normalized = raw.trim().toLowerCase()
  if (!CHANNEL_COMMENTS_MODE_SET.has(normalized)) {
    throw new Error(
      `Invalid channel comments mode "${raw}". Valid values: ${ALL_CHANNEL_COMMENTS_MODES.join(', ')}.`,
    )
  }
  return normalized as ChannelCommentsMode
}

export function formatChatChoiceLabel(chat: DiscoveredChat): string {
  const badge = `[${KIND_LABELS[chat.kind]}]`
  const title = chat.kind === 'saved' ? chat.title || 'Saved Messages' : chat.title
  const parts: string[] = [badge, title]

  if (chat.kind !== 'saved' && chat.username) {
    parts.push(`(@${chat.username})`)
  }

  if (chat.kind === 'channel') {
    if (chat.membersCount !== null) {
      const noun = chat.membersCount === 1 ? 'subscriber' : 'subscribers'
      parts.push(`· ${chat.membersCount.toLocaleString('en-US')} ${noun}`)
    }
  } else if (chat.kind === 'private' || chat.kind === 'bot') {
    if (chat.phoneNumber) {
      const formattedPhone = `+${chat.phoneNumber.replace(/^\+/, '')}`
      parts.push(`· ${formattedPhone}`)
    }
    if (chat.isDeleted) {
      parts.push('[Deleted]')
    }
  } else if (chat.kind !== 'saved') {
    if (chat.membersCount !== null) {
      const noun = chat.membersCount === 1 ? 'member' : 'members'
      parts.push(`· ${chat.membersCount.toLocaleString('en-US')} ${noun}`)
    }
  }

  if (chat.isArchived) {
    parts.push('[Archived]')
  }

  return parts.join(' ')
}

export const formatGroupChoiceLabel = formatChatChoiceLabel

function matchesChatFilter(chat: DiscoveredChat, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  const normalizedNeedle = needle.startsWith('@') ? needle.slice(1) : needle

  if (chat.title.toLowerCase().includes(needle)) return true
  if (chat.username && chat.username.toLowerCase().includes(normalizedNeedle)) return true
  if (chat.phoneNumber) {
    const rawPhone = chat.phoneNumber.toLowerCase()
    const normalizedPhone = rawPhone.replace(/^\+/, '')
    const normalizedQueryPhone = needle.replace(/[\s\-()]/g, '').replace(/^\+/, '')
    if (
      rawPhone.includes(needle) ||
      `+${normalizedPhone}`.includes(needle) ||
      (normalizedQueryPhone.length > 0 && normalizedPhone.includes(normalizedQueryPhone))
    ) {
      return true
    }
  }
  if (chat.kind.toLowerCase().includes(needle)) return true
  if (KIND_LABELS[chat.kind].toLowerCase().includes(needle)) return true
  if (String(chat.id).includes(needle)) return true
  if (chat.isArchived && 'archived'.includes(needle)) return true
  if (chat.isDeleted && 'deleted'.includes(needle)) return true
  return false
}

type ChatCategoryChoice =
  | '__export_everything__'
  | '__all_pick__'
  | 'private'
  | 'saved'
  | 'bot'
  | 'channel'
  | 'groups'
  | 'monoforum'

export async function promptSelectChats(
  chats: DiscoveredChat[],
  opts?: { prefiltered?: boolean },
): Promise<DiscoveredChat[]> {
  if (chats.length === 0) {
    return []
  }

  let pool = chats

  if (!opts?.prefiltered && chats.length > 1) {
    const privateChats = chats.filter((c) => c.kind === 'private')
    const savedChats = chats.filter((c) => c.kind === 'saved')
    const botChats = chats.filter((c) => c.kind === 'bot')
    const channelChats = chats.filter((c) => c.kind === 'channel')
    const groupChats = chats.filter((c) => isGroupChatKind(c.kind))
    const monoforumChats = chats.filter((c) => c.kind === 'monoforum')

    const categoryChoices: Array<{ name: string; value: ChatCategoryChoice }> = [
      {
        name: `★ Export EVERYTHING (all ${chats.length.toLocaleString('en-US')} chats across all types)`,
        value: '__export_everything__',
      },
      {
        name: `All chats (${chats.length.toLocaleString('en-US')}) — pick from list`,
        value: '__all_pick__',
      },
    ]

    if (privateChats.length > 0) {
      categoryChoices.push({
        name: `Private messages (${privateChats.length.toLocaleString('en-US')})`,
        value: 'private',
      })
    }
    if (savedChats.length > 0) {
      categoryChoices.push({
        name: `Saved Messages (${savedChats.length.toLocaleString('en-US')})`,
        value: 'saved',
      })
    }
    if (botChats.length > 0) {
      categoryChoices.push({
        name: `Bots (${botChats.length.toLocaleString('en-US')})`,
        value: 'bot',
      })
    }
    if (channelChats.length > 0) {
      categoryChoices.push({
        name: `Channels (${channelChats.length.toLocaleString('en-US')})`,
        value: 'channel',
      })
    }
    if (groupChats.length > 0) {
      categoryChoices.push({
        name: `Groups & Supergroups (${groupChats.length.toLocaleString('en-US')})`,
        value: 'groups',
      })
    }
    if (monoforumChats.length > 0) {
      categoryChoices.push({
        name: `Channel DMs / Monoforums (${monoforumChats.length.toLocaleString('en-US')})`,
        value: 'monoforum',
      })
    }

    const chosenCategory = await select<ChatCategoryChoice>({
      message: `Discovered ${chats.length.toLocaleString('en-US')} chat(s). What would you like to export?`,
      choices: categoryChoices,
    })

    if (chosenCategory === '__export_everything__') {
      return [...chats]
    }

    switch (chosenCategory) {
      case 'private':
        pool = privateChats
        break
      case 'saved':
        pool = savedChats
        break
      case 'bot':
        pool = botChats
        break
      case 'channel':
        pool = channelChats
        break
      case 'groups':
        pool = groupChats
        break
      case 'monoforum':
        pool = monoforumChats
        break
      case '__all_pick__':
      default:
        pool = chats
        break
    }
  }

  let candidates = pool

  if (pool.length > 15) {
    while (true) {
      const filterText = await input({
        message: `Found ${pool.length.toLocaleString('en-US')} chats. Filter by title, @username, phone, or type (press Enter to show all):`,
        default: '',
      })

      const trimmed = filterText.trim()
      if (!trimmed) {
        candidates = pool
        break
      }

      const filtered = pool.filter((chat) => matchesChatFilter(chat, trimmed))
      if (filtered.length === 0) {
        console.log(
          `No chats matched "${trimmed}". Try a different filter or press Enter to show all.`,
        )
        continue
      }

      candidates = filtered
      const refine = await confirm({
        message: `Matched ${filtered.length} of ${pool.length} chats. Proceed to select from these?`,
        default: true,
      })
      if (refine) {
        break
      }
    }
  }

  const shownNote =
    candidates.length < pool.length
      ? ` (${candidates.length} of ${pool.length} shown)`
      : ` (${pool.length} total)`

  const selectedIds = await checkbox<number>({
    message: `Select chat(s) to export${shownNote}:`,
    pageSize: 15,
    choices: candidates.map((chat) => ({
      name: formatChatChoiceLabel(chat),
      value: chat.id,
    })),
    validate: (selected) =>
      selected.length > 0 ? true : 'Please select at least one chat to export.',
  })

  const selectedSet = new Set(selectedIds)
  return pool.filter((chat) => selectedSet.has(chat.id))
}

export const promptSelectGroups = promptSelectChats

export interface PromptExportOptionsContext {
  hasChannels?: boolean
  hasSupergroups?: boolean
}

export async function promptExportOptions(
  defaults: Partial<ExportOptions>,
  context?: PromptExportOptionsContext,
): Promise<ExportOptions> {
  const defaultOutDir = defaults.outDir ?? './exports'
  const defaultFormats = defaults.formats ?? ['jsonl', 'json']

  const outDirRaw = await input({
    message: 'Output directory:',
    default: defaultOutDir,
    validate: (val) => (val.trim().length > 0 ? true : 'Output directory cannot be empty.'),
  })

  const formats = await checkbox<ExportFormat>({
    message: 'Output formats:',
    choices: [
      {
        name: 'JSONL (messages.jsonl — canonical streaming archive)',
        value: 'jsonl',
        checked: defaultFormats.includes('jsonl'),
      },
      {
        name: 'JSON (messages.json — single structured file)',
        value: 'json',
        checked: defaultFormats.includes('json'),
      },
      {
        name: 'Markdown (export.md — human-readable transcript)',
        value: 'md',
        checked: defaultFormats.includes('md'),
      },
      {
        name: 'HTML (export.html — offline searchable chat viewer)',
        value: 'html',
        checked: defaultFormats.includes('html'),
      },
    ],
    validate: (selected) =>
      selected.length > 0 ? true : 'Please select at least one output format.',
  })

  const organizeByType = await confirm({
    message:
      'Organize exports into folders by chat type (private/, saved/, bots/, channels/, groups/, monoforums/)?',
    default: defaults.organizeByType ?? true,
  })

  const downloadMedia = await confirm({
    message: 'Download all media attachments (photos, videos, voice, documents, stickers)?',
    default: defaults.downloadMedia ?? true,
  })

  const downloadAvatars = await confirm({
    message: 'Download chat and sender avatars?',
    default: defaults.downloadAvatars ?? true,
  })

  const shouldAskChannelComments = context === undefined ? true : Boolean(context.hasChannels)
  let channelComments: ChannelCommentsMode = defaults.channelComments ?? 'none'
  if (shouldAskChannelComments) {
    channelComments = await select<ChannelCommentsMode>({
      message: 'How should broadcast channel comments be exported?',
      default: defaults.channelComments ?? 'none',
      choices: [
        {
          name: 'None — export broadcast channel posts only',
          value: 'none',
        },
        {
          name: 'Inline — attach comment threads directly to each channel post',
          value: 'inline',
        },
        {
          name: "Separate — also export each channel's linked discussion group separately",
          value: 'separate',
        },
        {
          name: 'Both — attach inline comments AND export linked discussion groups separately',
          value: 'both',
        },
      ],
    })
  }

  const shouldAskMigrated = context === undefined ? true : Boolean(context.hasSupergroups)
  let includeMigrated = defaults.includeMigrated ?? true
  if (shouldAskMigrated) {
    includeMigrated = await confirm({
      message: 'Include pre-migration basic-group history if available?',
      default: defaults.includeMigrated ?? true,
    })
  }

  return {
    outDir: outDirRaw.trim(),
    formats,
    downloadMedia,
    downloadAvatars,
    mediaTypes: defaults.mediaTypes ?? null,
    maxMediaSizeBytes: defaults.maxMediaSizeBytes ?? null,
    fromDate: defaults.fromDate ?? null,
    toDate: defaults.toDate ?? null,
    includeMigrated,
    useTakeout: defaults.useTakeout ?? false,
    concurrency: defaults.concurrency ?? 3,
    retryFailed: defaults.retryFailed ?? false,
    fullReexport: defaults.fullReexport ?? false,
    profile: defaults.profile ?? DEFAULT_PROFILE,
    organizeByType,
    channelComments,
    ...(defaults.rateLimits !== undefined ? { rateLimits: defaults.rateLimits } : {}),
  }
}
