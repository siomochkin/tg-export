#!/usr/bin/env node
import { Command, CommanderError } from 'commander'
import type { TelegramClient } from '@mtcute/node'
import { validateApiHash, validateApiId } from './config/credentials.js'
import { DEFAULT_PROFILE, getProfilePaths } from './config/paths.js'
import {
  loadEnvRateLimitOverrides,
  loadRateLimitConfig,
  readSavedRateLimits,
  resetSavedRateLimits,
  saveRateLimits,
} from './config/rate-limits.js'
import { exportChats, renderExistingExport } from './export/runner.js'
import {
  ALL_CHAT_KINDS,
  ALL_RATE_LIMIT_BUCKETS,
  EXPORTER_VERSION,
  GROUP_CHAT_KINDS,
  type ChatKind,
  type DiscoveredChat,
  type ExportOptions,
  type RateLimitBucketName,
  type RateLimitBucketSpec,
  type RateLimitConfig,
} from './export/schema.js'
import {
  connectExistingSession,
  ensureAuthenticated,
  formatUserIdentity,
  loginInteractive,
  logoutSession,
} from './telegram/auth.js'
import { destroyClientSafely } from './telegram/client.js'
import { discoverChats, resolveChatOutsideDialogs } from './telegram/groups.js'
import {
  TelegramRateLimiter,
  formatRateSpec,
  parseRatePreset,
  parseRateSpec,
} from './telegram/rate-limit.js'
import { CliProgressReporter } from './ui/progress.js'
import {
  KIND_LABELS,
  parseByteSize,
  parseChannelCommentsMode,
  parseChatTypeFilters,
  parseFormats,
  parseMediaTypes,
  promptExportOptions,
  promptSelectChats,
} from './ui/prompts.js'

interface GlobalCliOptions {
  profile?: string
  apiId?: string
  apiHash?: string
}

interface ParsedGlobalOptions {
  profile: string
  apiId?: number
  apiHash?: string
}

function parseGlobalOptions(raw: GlobalCliOptions): ParsedGlobalOptions {
  const profile = raw.profile?.trim() || DEFAULT_PROFILE
  const apiId = raw.apiId !== undefined ? validateApiId(raw.apiId) : undefined
  const apiHash = raw.apiHash !== undefined ? validateApiHash(raw.apiHash) : undefined
  return { profile, apiId, apiHash }
}

function parseDateFlag(raw: string, bound: 'from' | 'to'): Date {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error(`--${bound} date cannot be empty.`)
  }

  let parsed: Date
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    parsed = new Date(bound === 'to' ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`)
  } else {
    parsed = new Date(trimmed)
  }

  if (Number.isNaN(parsed.getTime())) {
    throw new Error(
      `Invalid --${bound} date "${raw}". Use ISO 8601 format, e.g. 2025-01-15 or 2025-01-15T12:00:00Z.`,
    )
  }
  return parsed
}

function parseConcurrency(raw: string): number {
  const parsed = Number(raw.trim())
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 32) {
    throw new Error(`Invalid --concurrency value "${raw}". Expected an integer between 1 and 32.`)
  }
  return parsed
}

interface RateLimitCliOptions {
  ratePreset?: string
  historyRate?: string
  mediaRate?: string
  membersRate?: string
  commentsRate?: string
  metadataRate?: string
  resolveRate?: string
  minDelay?: string
  floodWaitBuffer?: string
  maxFloodWait?: string
  adaptiveRateLimit?: boolean
}

function addRateLimitOptions(cmd: Command): Command {
  return cmd
    .option(
      '--rate-preset <preset>',
      'Rate limit preset: safe (default, avoids FLOOD_WAIT), balanced, fast, or unlimited',
    )
    .option(
      '--history-rate <rate>',
      'Custom history request rate (e.g. 12/30s, 0.5, 30/min, unlimited)',
    )
    .option('--media-rate <rate>', 'Custom media download request rate (e.g. 8/s, 16/s)')
    .option('--members-rate <rate>', 'Custom member list request rate (e.g. 8/30s)')
    .option('--comments-rate <rate>', 'Custom channel comments request rate (e.g. 12/30s)')
    .option('--metadata-rate <rate>', 'Custom metadata request rate (e.g. 2/s)')
    .option('--resolve-rate <rate>', 'Custom username/phone resolve rate (e.g. 10/30s)')
    .option(
      '--min-delay <ms>',
      'Minimum delay in ms between history/comment requests (e.g. 1500)',
    )
    .option(
      '--flood-wait-buffer <seconds>',
      'Extra safety seconds added to Telegram FLOOD_WAIT (default 2)',
    )
    .option(
      '--max-flood-wait <seconds>',
      'Maximum single FLOOD_WAIT in seconds to auto-sleep (default 300)',
    )
    .option(
      '--no-adaptive-rate-limit',
      'Keep exact configured rate instead of auto-slowing after FLOOD_WAIT',
    )
}

function parseNonNegativeIntFlag(raw: string, flagName: string): number {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} value "${raw}". Expected a non-negative integer.`)
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${flagName} value "${raw}". Expected a non-negative integer.`)
  }
  return parsed
}

function parseMinDelayFlag(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase()
  if (
    trimmed === 'none' ||
    trimmed === 'off' ||
    trimmed === 'null' ||
    trimmed === 'default' ||
    trimmed === 'auto'
  ) {
    return null
  }
  const ms = parseNonNegativeIntFlag(raw, '--min-delay')
  return ms === 0 ? null : ms
}

function parseRateLimitCliOverrides(opts: RateLimitCliOptions): Partial<RateLimitConfig> {
  const overrides: Partial<RateLimitConfig> = {}
  if (opts.ratePreset !== undefined) {
    overrides.preset = parseRatePreset(opts.ratePreset)
  }
  if (opts.adaptiveRateLimit === false) {
    overrides.adaptive = false
  }
  if (opts.minDelay !== undefined) {
    overrides.minDelayMs = parseMinDelayFlag(opts.minDelay)
  }
  if (opts.floodWaitBuffer !== undefined) {
    overrides.floodWaitBufferSeconds = parseNonNegativeIntFlag(
      opts.floodWaitBuffer,
      '--flood-wait-buffer',
    )
  }
  if (opts.maxFloodWait !== undefined) {
    overrides.maxFloodWaitSeconds = parseNonNegativeIntFlag(
      opts.maxFloodWait,
      '--max-flood-wait',
    )
  }

  const buckets: Partial<Record<RateLimitBucketName, RateLimitBucketSpec | null>> = {}
  let hasBucketOverride = false
  const bucketFlags: Array<[RateLimitBucketName, string | undefined]> = [
    ['history', opts.historyRate],
    ['comments', opts.commentsRate],
    ['members', opts.membersRate],
    ['media', opts.mediaRate],
    ['resolve', opts.resolveRate],
    ['metadata', opts.metadataRate],
  ]
  for (const [bucket, raw] of bucketFlags) {
    if (raw !== undefined) {
      buckets[bucket] = parseRateSpec(raw)
      hasBucketOverride = true
    }
  }
  if (hasBucketOverride) {
    overrides.buckets = buckets
  }

  return overrides
}

type SettingSource = 'default' | 'saved' | 'env'
type BucketSource = 'preset' | 'saved' | 'env'

function resolveSettingSource<K extends keyof RateLimitConfig>(
  key: K,
  saved: Partial<RateLimitConfig> | null,
  env: Partial<RateLimitConfig>,
): SettingSource {
  if (env[key] !== undefined) return 'env'
  if (saved && saved[key] !== undefined) return 'saved'
  return 'default'
}

function resolveBucketSource(
  bucket: RateLimitBucketName,
  saved: Partial<RateLimitConfig> | null,
  env: Partial<RateLimitConfig>,
): BucketSource {
  if (
    env.buckets &&
    Object.prototype.hasOwnProperty.call(env.buckets, bucket) &&
    env.buckets[bucket] !== undefined
  ) {
    return 'env'
  }
  if (
    saved?.buckets &&
    Object.prototype.hasOwnProperty.call(saved.buckets, bucket) &&
    saved.buckets[bucket] !== undefined
  ) {
    return 'saved'
  }
  return 'preset'
}

function formatRateLimitsReportData(params: {
  profile: string
  configFile: string
  hasSavedConfig: boolean
  config: RateLimitConfig
  saved: Partial<RateLimitConfig> | null
  env: Partial<RateLimitConfig>
}) {
  const { profile, configFile, hasSavedConfig, config, saved, env } = params
  const limiter = new TelegramRateLimiter(config)

  const bucketSources: Record<RateLimitBucketName, BucketSource> = {
    history: resolveBucketSource('history', saved, env),
    comments: resolveBucketSource('comments', saved, env),
    members: resolveBucketSource('members', saved, env),
    media: resolveBucketSource('media', saved, env),
    resolve: resolveBucketSource('resolve', saved, env),
    metadata: resolveBucketSource('metadata', saved, env),
  }

  const normalEffective: Record<RateLimitBucketName, string> = {
    history: formatRateSpec(limiter.getEffectiveSpec('history', false)),
    comments: formatRateSpec(limiter.getEffectiveSpec('comments', false)),
    members: formatRateSpec(limiter.getEffectiveSpec('members', false)),
    media: formatRateSpec(limiter.getEffectiveSpec('media', false)),
    resolve: formatRateSpec(limiter.getEffectiveSpec('resolve', false)),
    metadata: formatRateSpec(limiter.getEffectiveSpec('metadata', false)),
  }

  const takeoutEffective: Record<RateLimitBucketName, string> = {
    history: formatRateSpec(limiter.getEffectiveSpec('history', true)),
    comments: formatRateSpec(limiter.getEffectiveSpec('comments', true)),
    members: formatRateSpec(limiter.getEffectiveSpec('members', true)),
    media: formatRateSpec(limiter.getEffectiveSpec('media', true)),
    resolve: formatRateSpec(limiter.getEffectiveSpec('resolve', true)),
    metadata: formatRateSpec(limiter.getEffectiveSpec('metadata', true)),
  }

  return {
    profile,
    configFile,
    hasSavedConfig,
    config,
    sources: {
      preset: resolveSettingSource('preset', saved, env),
      adaptive: resolveSettingSource('adaptive', saved, env),
      minDelayMs: resolveSettingSource('minDelayMs', saved, env),
      floodWaitBufferSeconds: resolveSettingSource('floodWaitBufferSeconds', saved, env),
      maxFloodWaitSeconds: resolveSettingSource('maxFloodWaitSeconds', saved, env),
      buckets: bucketSources,
    },
    effective: {
      normal: normalEffective,
      takeout: takeoutEffective,
    },
  }
}

function printRateLimitsTable(params: {
  profile: string
  configFile: string
  hasSavedConfig: boolean
  config: RateLimitConfig
  saved: Partial<RateLimitConfig> | null
  env: Partial<RateLimitConfig>
}): void {
  const report = formatRateLimitsReportData(params)
  const { config, sources, effective } = report

  console.log(`Rate Limit Configuration (profile: ${report.profile})`)
  console.log(
    `Config file: ${report.configFile} (${report.hasSavedConfig ? 'saved' : 'not saved — using defaults'})`,
  )
  console.log('')
  console.log(`Preset:            ${config.preset} (${sources.preset})`)
  console.log(
    `Adaptive AIMD:     ${config.adaptive ? 'enabled' : 'disabled'} (${sources.adaptive})`,
  )
  console.log(
    `Min delay:         ${config.minDelayMs !== null ? `${config.minDelayMs}ms` : 'auto'} (${sources.minDelayMs})`,
  )
  console.log(
    `Flood-wait buffer: ${config.floodWaitBufferSeconds}s (${sources.floodWaitBufferSeconds})`,
  )
  console.log(`Max flood-wait:    ${config.maxFloodWaitSeconds}s (${sources.maxFloodWaitSeconds})`)
  console.log('')

  const headers = ['Bucket', 'Normal', 'Takeout', 'Source']
  const rows = ALL_RATE_LIMIT_BUCKETS.map((bucket) => {
    const source = sources.buckets[bucket]
    const sourceLabel =
      source === 'preset'
        ? `preset (${config.preset})`
        : source === 'saved'
          ? 'saved profile'
          : 'env'
    return [bucket, effective.normal[bucket], effective.takeout[bucket], sourceLabel]
  })

  const widths = headers.map((h, i) => {
    let w = h.length
    for (const row of rows) {
      const cell = row[i] ?? ''
      if (cell.length > w) w = cell.length
    }
    return w
  })

  const formatRow = (cols: string[]) =>
    cols.map((cell, i) => cell.padEnd(widths[i] ?? cell.length)).join('  ')

  console.log(formatRow(headers))
  console.log(widths.map((w) => '-'.repeat(w)).join('  '))
  for (const row of rows) {
    console.log(formatRow(row))
  }
}

async function resolveChatsBySelector(
  client: TelegramClient,
  discovered: DiscoveredChat[],
  rawChats: string,
  opts: {
    selfId: number
    onFloodWait?: (seconds: number, attempt: number, reason: string) => void
    onBeforeLog?: () => void
  },
): Promise<DiscoveredChat[]> {
  const tokens = rawChats
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0)

  if (tokens.length === 0) {
    throw new Error('--chats requires at least one chat ID, @username, +phone number, or "me".')
  }

  const selected: DiscoveredChat[] = []
  const seenIds = new Set<number>()
  const unmatched: string[] = []

  for (const token of tokens) {
    const lower = token.toLowerCase()
    const tmeMatch = /^(?:https?:\/\/)?t\.me\/([a-z0-9_]{3,})\/?$/i.exec(lower)
    const cleanHandle = tmeMatch?.[1]
      ? tmeMatch[1]
      : lower.startsWith('@')
        ? lower.slice(1)
        : lower
    const isSelfAlias = lower === 'me' || lower === 'self'
    const isNumeric = /^-?\d+$/.test(token)
    const phoneDigits = token.replace(/[\s\-()]/g, '').replace(/^\+/, '')
    const isPhone = token.startsWith('+') && /^\d{6,20}$/.test(phoneDigits)

    let match: DiscoveredChat | undefined

    if (isSelfAlias) {
      match = discovered.find(
        (c) => c.kind === 'saved' || c.isSelf === true || c.id === opts.selfId,
      )
    }

    if (!match && isNumeric) {
      match = discovered.find((c) => String(c.id) === token)
      if (!match && !token.startsWith('-')) {
        match = discovered.find(
          (c) => String(c.id) === `-100${token}` || String(c.id) === `-${token}`,
        )
      }
    }

    if (!match && isPhone) {
      match = discovered.find(
        (c) =>
          Boolean(c.phoneNumber) &&
          c.phoneNumber!.replace(/[\s\-()]/g, '').replace(/^\+/, '') === phoneDigits,
      )
    }

    if (!match && !isSelfAlias && !isPhone) {
      match = discovered.find(
        (c) => c.username !== null && c.username.toLowerCase() === cleanHandle,
      )
    }

    if (!match && !isSelfAlias && !isPhone && !token.startsWith('@')) {
      match = discovered.find((c) => c.title.toLowerCase() === lower)
    }

    if (!match) {
      const lookupToken = isPhone ? `+${phoneDigits}` : token
      const resolved = await resolveChatOutsideDialogs(client, lookupToken, {
        selfId: opts.selfId,
        onFloodWait: opts.onFloodWait,
      })
      if (resolved) {
        match = resolved
        opts.onBeforeLog?.()
        console.log(
          `  Resolved "${token}" outside dialogs -> [${KIND_LABELS[resolved.kind]}] ${resolved.title} (id: ${resolved.id})`,
        )
      }
    }

    if (!match) {
      unmatched.push(token)
      continue
    }

    if (!seenIds.has(match.id)) {
      seenIds.add(match.id)
      selected.push(match)
    }
  }

  if (unmatched.length > 0) {
    throw new Error(
      `Could not find or resolve chat(s): ${unmatched.join(', ')}. Run "tg-export list" to view available dialogs, or pass a valid chat ID, @username, +phone number, or "me".`,
    )
  }

  return selected
}

function printChatListTable(chats: DiscoveredChat[]): void {
  if (chats.length === 0) {
    console.log('No matching chats found.')
    return
  }

  const headers = ['#', 'ID', 'Type', 'Title', 'Username', 'Members/Subs', 'Archived']
  const rows = chats.map((c, idx) => [
    String(idx + 1),
    String(c.id),
    KIND_LABELS[c.kind],
    c.title.length > 36 ? `${c.title.slice(0, 35)}…` : c.title,
    c.username ? `@${c.username}` : '-',
    c.membersCount !== null ? c.membersCount.toLocaleString('en-US') : '-',
    c.isArchived ? 'Yes' : '-',
  ])

  const widths = headers.map((h, i) => {
    let w = h.length
    for (const row of rows) {
      const cell = row[i] ?? ''
      if (cell.length > w) w = cell.length
    }
    return w
  })

  const formatRow = (cols: string[]) =>
    cols
      .map((cell, i) => {
        const w = widths[i] ?? cell.length
        return i === 0 || i === 5 ? cell.padStart(w) : cell.padEnd(w)
      })
      .join('  ')

  console.log(formatRow(headers))
  console.log(widths.map((w) => '-'.repeat(w)).join('  '))
  for (const row of rows) {
    console.log(formatRow(row))
  }

  const countsByKind = new Map<ChatKind, number>()
  for (const chat of chats) {
    countsByKind.set(chat.kind, (countsByKind.get(chat.kind) ?? 0) + 1)
  }
  const breakdown = ALL_CHAT_KINDS.filter((kind) => (countsByKind.get(kind) ?? 0) > 0)
    .map((kind) => `${countsByKind.get(kind)!.toLocaleString('en-US')} ${kind}`)
    .join(', ')

  console.log(`\nTotal: ${chats.length.toLocaleString('en-US')} chat(s) (${breakdown})`)
}

function isInteractiveCancelError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  return (
    err.name === 'ExitPromptError' ||
    err.name === 'AbortPromptError' ||
    err.name === 'CancelPromptError'
  )
}

function buildProgram(): Command {
  const program = new Command()

  program
    .name('tg-export')
    .version(EXPORTER_VERSION)
    .description(
      'Export Telegram chats of all types (private messages, Saved Messages, bots, channels, groups, supergroups, forums, gigagroups, and monoforums) with all messages, senders, avatars, and media.',
    )
    .option('--profile <name>', 'Account profile name', DEFAULT_PROFILE)
    .option('--api-id <id>', 'Telegram API ID (overrides env/saved credentials)')
    .option('--api-hash <hash>', 'Telegram API Hash (overrides env/saved credentials)')

  // login
  program
    .command('login')
    .description('Authenticate and save a Telegram session for a profile')
    .option('--qr', 'Log in by scanning a QR code with Telegram on your phone')
    .option('--reconfigure', 'Prompt for new Telegram API ID and API Hash')
    .action(async (opts: { qr?: boolean; reconfigure?: boolean }, cmd: Command) => {
      const globals = parseGlobalOptions(cmd.optsWithGlobals<GlobalCliOptions>())
      const session = await loginInteractive({
        profile: globals.profile,
        apiId: globals.apiId,
        apiHash: globals.apiHash,
        qr: Boolean(opts.qr),
        reconfigureCredentials: Boolean(opts.reconfigure),
      })
      try {
        console.log(`\nLogged in as ${formatUserIdentity(session.self)}`)
        console.log(`Profile: ${session.profile}`)
      } finally {
        await destroyClientSafely(session.client)
      }
    })

  // whoami
  program
    .command('whoami')
    .description('Display the currently logged-in Telegram account for the active profile')
    .action(async (_opts: Record<string, unknown>, cmd: Command) => {
      const globals = parseGlobalOptions(cmd.optsWithGlobals<GlobalCliOptions>())
      const paths = getProfilePaths(globals.profile)
      const session = await connectExistingSession({
        profile: globals.profile,
        apiId: globals.apiId,
        apiHash: globals.apiHash,
      })

      if (!session) {
        console.log(
          `Not logged in for profile "${paths.profile}". Run "tg-export login" to authenticate.`,
        )
        process.exitCode = 1
        return
      }

      try {
        console.log(`Profile: ${session.profile}`)
        console.log(`Account: ${formatUserIdentity(session.self)}`)
        console.log(`Session: ${paths.sessionFile}`)
      } finally {
        await destroyClientSafely(session.client)
      }
    })

  // list
  const listCmd = program
    .command('list')
    .description(
      'List available Telegram chats across all types (private, saved, bots, channels, groups, forums, monoforums)',
    )
    .option(
      '--type <list>',
      'Filter by chat type (all, groups, dms, users, channels, bots, monoforums, or comma-separated private,saved,bot,channel,group,supergroup,forum,gigagroup,monoforum)',
      'all',
    )
    .option('--no-archived', 'Exclude archived chats')
    .option('--json', 'Output discovered chats as JSON')

  addRateLimitOptions(listCmd).action(
    async (
      opts: { type: string; archived: boolean; json?: boolean } & RateLimitCliOptions,
      cmd: Command,
    ) => {
      const globals = parseGlobalOptions(cmd.optsWithGlobals<GlobalCliOptions>())
      const kinds = parseChatTypeFilters(opts.type)
      const rateOverrides = parseRateLimitCliOverrides(opts)
      const rateLimitConfig = await loadRateLimitConfig({
        profile: globals.profile,
        overrides: rateOverrides,
      })
      const rateLimiter = new TelegramRateLimiter(rateLimitConfig)
      const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY)

      const session = await ensureAuthenticated({
        profile: globals.profile,
        apiId: globals.apiId,
        apiHash: globals.apiHash,
        allowInteractiveLogin: !opts.json && isTTY,
        rateLimiter,
      })

      try {
        const chats = await discoverChats(session.client, {
          includeArchived: opts.archived !== false,
          selfId: session.self.id,
          kinds,
        })

        if (opts.json) {
          console.log(JSON.stringify(chats, null, 2))
        } else {
          printChatListTable(chats)
        }
      } finally {
        await destroyClientSafely(session.client)
      }
    },
  )

  // export (default command)
  const exportCmd = program
    .command('export', { isDefault: true })
    .description(
      'Select and export one or more Telegram chats (all types) with messages, comments, avatars, and media',
    )
    .option(
      '--chats <targets>',
      'Comma-separated chat IDs, @usernames, +phone numbers, or me/self (resolves outside dialogs too)',
    )
    .option(
      '--all',
      'Export EVERY accessible chat across all types (respects --type and --no-archived)',
    )
    .option(
      '--export-everything',
      'Alias for --all: export EVERY accessible chat across all types',
    )
    .option('--all-groups', 'Export all discovered group chats (group, supergroup, forum, gigagroup)')
    .option(
      '--type <list>',
      'Filter by chat type (all, groups, dms, users, channels, bots, monoforums, or comma-separated private,saved,bot,channel,group,supergroup,forum,gigagroup,monoforum)',
      'all',
    )
    .option('--no-archived', 'Exclude archived chats')
    .option('--out <dir>', 'Output root directory', './exports')
    .option(
      '--flat',
      'Save exported chat folders directly under --out instead of organizing into per-type subfolders',
    )
    .option('--format <list>', 'Output formats (jsonl,json,md,html or all)', 'jsonl,json')
    .option(
      '--channel-comments <mode>',
      'How to export broadcast channel comments (none, inline, separate, both)',
      'none',
    )
    .option('--no-media', 'Skip downloading media attachments')
    .option('--no-avatars', 'Skip downloading chat and sender profile avatars')
    .option(
      '--media-types <list>',
      'Only download specific media types (photo,video,voice,video_note,audio,animation,sticker,document)',
    )
    .option('--max-media-size <size>', 'Skip media files larger than size (e.g. 50MB, 1.5GB)')
    .option('--from <date>', 'Only export messages on or after date (ISO 8601, e.g. 2024-01-01)')
    .option('--to <date>', 'Only export messages on or before date (ISO 8601, e.g. 2025-12-31)')
    .option('--no-migrated', 'Do not fetch pre-migration basic-group history')
    .option('--takeout', 'Use a Telegram Takeout session for lower rate limits on large exports')
    .option('--concurrency <n>', 'Concurrent media downloads per chat', '3')
    .option('--retry-failed', 'Retry previously failed media downloads recorded in state.json')
    .option('--full', 'Re-export from scratch, ignoring any prior checkpoint')
    .option('-y, --yes', 'Skip interactive export option confirmation prompts')
    .option('--qr', 'Use QR code login if authentication is needed')

  addRateLimitOptions(exportCmd).action(
    async (
      opts: {
        chats?: string
        all?: boolean
        exportEverything?: boolean
        allGroups?: boolean
        type: string
        archived: boolean
        out: string
        flat?: boolean
        format: string
        channelComments: string
        media: boolean
        avatars: boolean
        mediaTypes?: string
        maxMediaSize?: string
        from?: string
        to?: string
        migrated: boolean
        takeout?: boolean
        concurrency: string
        retryFailed?: boolean
        full?: boolean
        yes?: boolean
        qr?: boolean
      } & RateLimitCliOptions,
      cmd: Command,
    ) => {
      const globals = parseGlobalOptions(cmd.optsWithGlobals<GlobalCliOptions>())
      const explicitKinds = parseChatTypeFilters(opts.type)
      const formats = parseFormats(opts.format)
      const channelComments = parseChannelCommentsMode(opts.channelComments)
      const mediaTypes = opts.mediaTypes ? parseMediaTypes(opts.mediaTypes) : null
      const maxMediaSizeBytes = opts.maxMediaSize ? parseByteSize(opts.maxMediaSize) : null
      const fromDate = opts.from ? parseDateFlag(opts.from, 'from') : null
      const toDate = opts.to ? parseDateFlag(opts.to, 'to') : null
      if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
        throw new Error('--from date must be earlier than or equal to --to date.')
      }
      const concurrency = parseConcurrency(opts.concurrency)
      const rateOverrides = parseRateLimitCliOverrides(opts)
      const rateLimitConfig = await loadRateLimitConfig({
        profile: globals.profile,
        overrides: rateOverrides,
      })
      const rateLimiter = new TelegramRateLimiter(rateLimitConfig)
      const exportAll = Boolean(opts.all || opts.exportEverything)

      if (opts.chats && (exportAll || opts.allGroups)) {
        throw new Error(
          'Cannot combine --chats with --all, --export-everything, or --all-groups.',
        )
      }

      if (exportAll && opts.allGroups) {
        throw new Error(
          'Cannot combine --all / --export-everything with --all-groups. Use --all (optionally with --type) or --all-groups alone.',
        )
      }

      if (opts.chats && explicitKinds !== null) {
        console.warn(
          `Warning: --type "${opts.type}" is ignored when explicit --chats targets are provided.`,
        )
      }

      let discoveryKinds: ChatKind[] | null = explicitKinds
      if (opts.allGroups) {
        if (explicitKinds === null) {
          discoveryKinds = [...GROUP_CHAT_KINDS]
        } else {
          const groupKindSet = new Set<ChatKind>(GROUP_CHAT_KINDS)
          discoveryKinds = explicitKinds.filter((kind) => groupKindSet.has(kind))
          if (discoveryKinds.length === 0) {
            throw new Error(
              `--all-groups only exports group chats (${GROUP_CHAT_KINDS.join(', ')}), which conflicts with --type ${opts.type}. Use --all to export other chat types.`,
            )
          }
        }
      }

      const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY)

      const session = await ensureAuthenticated({
        profile: globals.profile,
        apiId: globals.apiId,
        apiHash: globals.apiHash,
        allowInteractiveLogin: isInteractive,
        qr: Boolean(opts.qr),
        rateLimiter,
      })

      const reporter = new CliProgressReporter()
      let cleanupSignals: (() => void) | null = null

      try {
        console.log(`Connected as ${formatUserIdentity(session.self)}`)
        console.log('Discovering Telegram chats...')

        const onDiscoveryRateLimit = (info: {
          waitSeconds: number
          method: string
          bucket: RateLimitBucketName
          adaptedRateSummary?: string
          isTakeout: boolean
        }): void => {
          reporter.handleEvent({
            type: 'flood_wait',
            seconds: info.waitSeconds,
            reason: `Telegram rate limit (${info.method})`,
            bucket: info.bucket,
            method: info.method,
            adaptedRateSummary: info.adaptedRateSummary,
            isTakeout: info.isTakeout,
          })
        }

        const onFloodWait = (seconds: number, _attempt: number, reason: string): void => {
          reporter.handleEvent({ type: 'flood_wait', seconds, reason })
        }

        let discovered: DiscoveredChat[]
        try {
          rateLimiter.setFloodWaitListener(onDiscoveryRateLimit)
          discovered = await discoverChats(session.client, {
            includeArchived: opts.archived !== false,
            selfId: session.self.id,
            kinds: opts.chats ? null : discoveryKinds,
            onFloodWait,
          })
        } finally {
          rateLimiter.setFloodWaitListener(null)
          reporter.clearActiveWait()
        }

        if (!opts.chats && discovered.length === 0) {
          console.log('No matching chats found.')
          return
        }

        let selectedChats: DiscoveredChat[]

        if (exportAll || opts.allGroups) {
          selectedChats = discovered
          console.log(
            `Selected ${selectedChats.length.toLocaleString('en-US')} chat(s) for export.`,
          )
        } else if (opts.chats) {
          try {
            rateLimiter.setFloodWaitListener(onDiscoveryRateLimit)
            selectedChats = await resolveChatsBySelector(session.client, discovered, opts.chats, {
              selfId: session.self.id,
              onFloodWait,
              onBeforeLog: () => reporter.clearActiveWait(),
            })
          } finally {
            rateLimiter.setFloodWaitListener(null)
            reporter.clearActiveWait()
          }
        } else {
          if (!isInteractive) {
            throw new Error(
              'No chats specified in non-interactive mode. Provide --chats <targets>, --all, or --all-groups.',
            )
          }
          selectedChats = await promptSelectChats(discovered, {
            prefiltered: explicitKinds !== null,
          })
          if (selectedChats.length === 0) {
            console.log('No chats selected.')
            return
          }
        }

        let exportOptions: ExportOptions = {
          outDir: opts.out,
          formats,
          downloadMedia: opts.media !== false,
          downloadAvatars: opts.avatars !== false,
          mediaTypes,
          maxMediaSizeBytes,
          fromDate,
          toDate,
          includeMigrated: opts.migrated !== false,
          useTakeout: Boolean(opts.takeout),
          concurrency,
          retryFailed: Boolean(opts.retryFailed),
          fullReexport: Boolean(opts.full),
          profile: session.profile,
          organizeByType: !opts.flat,
          channelComments,
          rateLimits: rateLimitConfig,
        }

        const shouldPromptOptions =
          isInteractive && !opts.yes && !opts.chats && !opts.allGroups

        if (shouldPromptOptions) {
          exportOptions = await promptExportOptions(exportOptions, {
            hasChannels: selectedChats.some((c) => c.kind === 'channel'),
            hasSupergroups: selectedChats.some(
              (c) => c.kind === 'supergroup' || c.kind === 'forum' || c.kind === 'gigagroup',
            ),
          })
        }

        // Install graceful SIGINT / SIGTERM handler once prompts are complete
        const abortController = new AbortController()
        let signalCount = 0

        const onSignal = (signal: NodeJS.Signals): void => {
          signalCount++
          if (signalCount === 1) {
            reporter.dispose()
            console.error(
              `\nReceived ${signal}. Saving checkpoint and finishing cleanly... (Press Ctrl+C again to force exit)`,
            )
            abortController.abort()
          } else {
            console.error('\nForce exiting immediately.')
            process.exit(130)
          }
        }

        process.on('SIGINT', onSignal)
        process.on('SIGTERM', onSignal)
        cleanupSignals = () => {
          process.off('SIGINT', onSignal)
          process.off('SIGTERM', onSignal)
        }

        const results = await exportChats(
          session.client,
          session.self,
          selectedChats,
          exportOptions,
          {
            onProgress: reporter.handleEvent,
            abortSignal: abortController.signal,
          },
        )

        reporter.printSummary(results)

        if (results.some((r) => r.interrupted)) {
          process.exitCode = 130
        }
      } finally {
        rateLimiter.setFloodWaitListener(null)
        cleanupSignals?.()
        reporter.dispose()
        await destroyClientSafely(session.client)
      }
    },
  )

  // rate-limits
  program
    .command('rate-limits')
    .description('Inspect or save custom MTProto rate-limit settings for the active profile')
    .option(
      '--preset <preset>',
      'Save default rate-limit preset: safe, balanced, fast, or unlimited',
    )
    .option(
      '--history-rate <rate>',
      'Save custom history request rate (e.g. 12/30s, 0.5, 30/min, unlimited, or default)',
    )
    .option(
      '--media-rate <rate>',
      'Save custom media download request rate (e.g. 8/s, 16/s, unlimited, or default)',
    )
    .option(
      '--members-rate <rate>',
      'Save custom member list request rate (e.g. 8/30s, unlimited, or default)',
    )
    .option(
      '--comments-rate <rate>',
      'Save custom channel comments request rate (e.g. 12/30s, unlimited, or default)',
    )
    .option(
      '--metadata-rate <rate>',
      'Save custom metadata request rate (e.g. 2/s, unlimited, or default)',
    )
    .option(
      '--resolve-rate <rate>',
      'Save custom username/phone resolve rate (e.g. 10/30s, unlimited, or default)',
    )
    .option(
      '--min-delay <ms>',
      'Save minimum delay in ms between history/comment requests (e.g. 1500, or none)',
    )
    .option(
      '--flood-wait-buffer <seconds>',
      'Save extra safety seconds added to Telegram FLOOD_WAIT (e.g. 2)',
    )
    .option(
      '--max-flood-wait <seconds>',
      'Save maximum single FLOOD_WAIT in seconds to auto-sleep (e.g. 300)',
    )
    .option('--adaptive', 'Enable adaptive AIMD auto-pacing after FLOOD_WAIT')
    .option('--no-adaptive', 'Disable adaptive AIMD auto-pacing (keep exact configured rate)')
    .option('--reset', 'Reset saved rate limits for this profile back to defaults')
    .option('--json', 'Output active rate-limit configuration as JSON')
    .action(
      async (
        opts: {
          preset?: string
          historyRate?: string
          mediaRate?: string
          membersRate?: string
          commentsRate?: string
          metadataRate?: string
          resolveRate?: string
          minDelay?: string
          floodWaitBuffer?: string
          maxFloodWait?: string
          adaptive?: boolean
          reset?: boolean
          json?: boolean
        },
        cmd: Command,
      ) => {
        const globals = parseGlobalOptions(cmd.optsWithGlobals<GlobalCliOptions>())
        const paths = getProfilePaths(globals.profile)

        const hasModifications =
          opts.preset !== undefined ||
          opts.historyRate !== undefined ||
          opts.mediaRate !== undefined ||
          opts.membersRate !== undefined ||
          opts.commentsRate !== undefined ||
          opts.metadataRate !== undefined ||
          opts.resolveRate !== undefined ||
          opts.minDelay !== undefined ||
          opts.floodWaitBuffer !== undefined ||
          opts.maxFloodWait !== undefined ||
          opts.adaptive !== undefined

        if (opts.reset && hasModifications) {
          throw new Error('Cannot combine --reset with rate-limit modification options.')
        }

        if (opts.reset) {
          const removed = await resetSavedRateLimits(globals.profile)
          if (!opts.json) {
            if (removed) {
              console.log(`Reset saved rate limits for profile "${paths.profile}" to defaults.`)
            } else {
              console.log(
                `No saved rate limits found for profile "${paths.profile}" (already using defaults).`,
              )
            }
            console.log('')
          }
        } else if (hasModifications) {
          const existing = (await readSavedRateLimits(globals.profile)) ?? {}
          const nextSaved: Partial<RateLimitConfig> = { ...existing }
          const nextBuckets: Partial<Record<RateLimitBucketName, RateLimitBucketSpec | null>> = {
            ...(existing.buckets ?? {}),
          }

          if (opts.preset !== undefined) {
            nextSaved.preset = parseRatePreset(opts.preset)
          }
          if (opts.adaptive !== undefined) {
            nextSaved.adaptive = opts.adaptive
          }
          if (opts.minDelay !== undefined) {
            const parsed = parseMinDelayFlag(opts.minDelay)
            if (parsed === null) {
              delete nextSaved.minDelayMs
            } else {
              nextSaved.minDelayMs = parsed
            }
          }
          if (opts.floodWaitBuffer !== undefined) {
            nextSaved.floodWaitBufferSeconds = parseNonNegativeIntFlag(
              opts.floodWaitBuffer,
              '--flood-wait-buffer',
            )
          }
          if (opts.maxFloodWait !== undefined) {
            nextSaved.maxFloodWaitSeconds = parseNonNegativeIntFlag(
              opts.maxFloodWait,
              '--max-flood-wait',
            )
          }

          const bucketEntries: Array<[RateLimitBucketName, string | undefined]> = [
            ['history', opts.historyRate],
            ['comments', opts.commentsRate],
            ['members', opts.membersRate],
            ['media', opts.mediaRate],
            ['resolve', opts.resolveRate],
            ['metadata', opts.metadataRate],
          ]
          for (const [bucket, raw] of bucketEntries) {
            if (raw === undefined) continue
            if (raw.trim().toLowerCase() === 'default') {
              delete nextBuckets[bucket]
            } else {
              nextBuckets[bucket] = parseRateSpec(raw)
            }
          }

          if (Object.keys(nextBuckets).length > 0) {
            nextSaved.buckets = nextBuckets
          } else {
            delete nextSaved.buckets
          }

          if (Object.keys(nextSaved).length === 0) {
            await resetSavedRateLimits(globals.profile)
            if (!opts.json) {
              console.log(
                `Cleared all saved rate-limit overrides for profile "${paths.profile}" (using defaults).\n`,
              )
            }
          } else {
            await saveRateLimits(nextSaved, globals.profile)
            if (!opts.json) {
              console.log(`Saved rate limits for profile "${paths.profile}".\n`)
            }
          }
        }

        const saved = await readSavedRateLimits(globals.profile)
        const env = loadEnvRateLimitOverrides()
        const effective = await loadRateLimitConfig({ profile: globals.profile })

        const reportInput = {
          profile: paths.profile,
          configFile: paths.rateLimitsFile,
          hasSavedConfig: saved !== null,
          config: effective,
          saved,
          env,
        }

        if (opts.json) {
          console.log(JSON.stringify(formatRateLimitsReportData(reportInput), null, 2))
        } else {
          printRateLimitsTable(reportInput)
        }
      },
    )

  // render
  program
    .command('render <exportDir>')
    .description('Offline re-render JSON, Markdown, or HTML from an existing export directory')
    .option('--format <list>', 'Formats to render (jsonl,json,md,html or all)', 'json,md,html')
    .action(async (exportDir: string, opts: { format: string }) => {
      const formats = parseFormats(opts.format)
      const written = await renderExistingExport(exportDir, formats)
      console.log(`Rendered ${written.length} file(s):`)
      for (const filePath of written) {
        console.log(`  - ${filePath}`)
      }
    })

  // logout
  program
    .command('logout')
    .description('Log out of Telegram and remove local session files for the active profile')
    .option('--delete-credentials', 'Also delete saved API ID and API Hash for this profile')
    .action(async (opts: { deleteCredentials?: boolean }, cmd: Command) => {
      const globals = parseGlobalOptions(cmd.optsWithGlobals<GlobalCliOptions>())
      const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY)
      const result = await logoutSession({
        profile: globals.profile,
        apiId: globals.apiId,
        apiHash: globals.apiHash,
        deleteCredentials: Boolean(opts.deleteCredentials),
        interactive: isInteractive,
      })

      if (result.loggedOutRemotely) {
        console.log(`Logged out of Telegram and removed local session for profile "${result.profile}".`)
      } else {
        console.log(`Removed local session files for profile "${result.profile}".`)
      }
    })

  return program
}

async function main(): Promise<void> {
  const program = buildProgram()
  await program.parseAsync(process.argv)
}

main().catch((err: unknown) => {
  if (isInteractiveCancelError(err)) {
    console.log('\nCancelled.')
    process.exit(130)
  }

  if (err instanceof CommanderError) {
    process.exit(err.exitCode)
  }

  const message = err instanceof Error ? err.message : String(err)
  console.error(`Error: ${message}`)
  if (process.env.DEBUG && err instanceof Error && err.stack) {
    console.error(err.stack)
  }
  process.exit(1)
})
