#!/usr/bin/env node
import { Command, CommanderError } from 'commander'
import { validateApiHash, validateApiId } from './config/credentials.js'
import { DEFAULT_PROFILE, getProfilePaths } from './config/paths.js'
import { exportGroups, renderExistingExport } from './export/runner.js'
import {
  EXPORTER_VERSION,
  type DiscoveredGroup,
  type ExportOptions,
  type GroupKind,
} from './export/schema.js'
import {
  connectExistingSession,
  ensureAuthenticated,
  formatUserIdentity,
  loginInteractive,
  logoutSession,
} from './telegram/auth.js'
import { destroyClientSafely } from './telegram/client.js'
import { discoverGroups } from './telegram/groups.js'
import { CliProgressReporter } from './ui/progress.js'
import {
  parseByteSize,
  parseFormats,
  parseMediaTypes,
  promptExportOptions,
  promptSelectGroups,
} from './ui/prompts.js'

const VALID_TYPE_FILTERS = new Set<string>(['all', 'group', 'supergroup', 'forum', 'gigagroup'])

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

function parseTypeFilter(raw: string): GroupKind | 'all' {
  const normalized = raw.trim().toLowerCase()
  if (!VALID_TYPE_FILTERS.has(normalized)) {
    throw new Error(
      `Invalid group type "${raw}". Valid values: all, group, supergroup, forum, gigagroup.`,
    )
  }
  return normalized as GroupKind | 'all'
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

function matchGroupsBySelector(
  discovered: DiscoveredGroup[],
  rawChats: string,
): DiscoveredGroup[] {
  const tokens = rawChats
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0)

  if (tokens.length === 0) {
    throw new Error('--chats requires at least one chat ID or @username.')
  }

  const selected: DiscoveredGroup[] = []
  const seenIds = new Set<number>()
  const unmatched: string[] = []

  for (const token of tokens) {
    const lower = token.toLowerCase()
    const cleanHandle = lower.startsWith('@') ? lower.slice(1) : lower
    const isNumeric = /^-?\d+$/.test(token)

    let match: DiscoveredGroup | undefined

    if (isNumeric) {
      match = discovered.find((g) => String(g.id) === token)
      if (!match && !token.startsWith('-')) {
        match = discovered.find(
          (g) => String(g.id) === `-100${token}` || String(g.id) === `-${token}`,
        )
      }
    }

    if (!match) {
      match = discovered.find(
        (g) => g.username !== null && g.username.toLowerCase() === cleanHandle,
      )
    }

    if (!match) {
      match = discovered.find((g) => g.title.toLowerCase() === lower)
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
      `Could not find group chat(s): ${unmatched.join(', ')}. Run "tg-export list" to view available group IDs and @usernames.`,
    )
  }

  return selected
}

function printGroupListTable(groups: DiscoveredGroup[]): void {
  if (groups.length === 0) {
    console.log('No matching group chats found.')
    return
  }

  const headers = ['#', 'Type', 'Title', 'Username', 'Chat ID', 'Members', 'Flags']
  const rows = groups.map((g, idx) => {
    const flags: string[] = []
    if (g.isPinned) flags.push('Pinned')
    if (g.isArchived) flags.push('Archived')
    if (g.hasContentProtection) flags.push('Protected')
    return [
      String(idx + 1),
      g.kind,
      g.title.length > 36 ? `${g.title.slice(0, 35)}…` : g.title,
      g.username ? `@${g.username}` : '-',
      String(g.id),
      g.membersCount !== null ? g.membersCount.toLocaleString('en-US') : '-',
      flags.join(', ') || '-',
    ]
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
  console.log(`\nTotal: ${groups.length} group chat(s)`)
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
      'Export Telegram group chats (groups, supergroups, forums, gigagroups) with all messages, members, avatars, and media.',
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
  program
    .command('list')
    .description('List available Telegram group chats (groups, supergroups, forums, gigagroups)')
    .option(
      '--type <kind>',
      'Filter by group type (all, group, supergroup, forum, gigagroup)',
      'all',
    )
    .option('--no-archived', 'Exclude archived group chats')
    .option('--json', 'Output discovered groups as JSON')
    .action(
      async (
        opts: { type: string; archived: boolean; json?: boolean },
        cmd: Command,
      ) => {
        const globals = parseGlobalOptions(cmd.optsWithGlobals<GlobalCliOptions>())
        const typeFilter = parseTypeFilter(opts.type)
        const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY)

        const session = await ensureAuthenticated({
          profile: globals.profile,
          apiId: globals.apiId,
          apiHash: globals.apiHash,
          allowInteractiveLogin: !opts.json && isTTY,
        })

        try {
          const groups = await discoverGroups(session.client, {
            includeArchived: opts.archived !== false,
            typeFilter,
          })

          if (opts.json) {
            console.log(JSON.stringify(groups, null, 2))
          } else {
            printGroupListTable(groups)
          }
        } finally {
          await destroyClientSafely(session.client)
        }
      },
    )

  // export (default command)
  program
    .command('export', { isDefault: true })
    .description('Select and export one or more Telegram group chats with messages and media')
    .option('--chats <ids>', 'Comma-separated chat IDs or @usernames to export')
    .option('--all-groups', 'Export all discovered group chats')
    .option(
      '--type <kind>',
      'Filter by group type (all, group, supergroup, forum, gigagroup)',
      'all',
    )
    .option('--no-archived', 'Exclude archived group chats')
    .option('--out <dir>', 'Output root directory', './exports')
    .option('--format <list>', 'Output formats (jsonl,json,md,html or all)', 'jsonl,json')
    .option('--no-media', 'Skip downloading media attachments')
    .option('--no-avatars', 'Skip downloading group and member profile avatars')
    .option(
      '--media-types <list>',
      'Only download specific media types (photo,video,voice,video_note,audio,animation,sticker,document)',
    )
    .option('--max-media-size <size>', 'Skip media files larger than size (e.g. 50MB, 1.5GB)')
    .option('--from <date>', 'Only export messages on or after date (ISO 8601, e.g. 2024-01-01)')
    .option('--to <date>', 'Only export messages on or before date (ISO 8601, e.g. 2025-12-31)')
    .option('--no-migrated', 'Do not fetch pre-migration basic-group history')
    .option('--takeout', 'Use a Telegram Takeout session for lower rate limits on large exports')
    .option('--concurrency <n>', 'Concurrent media downloads per group', '3')
    .option('--retry-failed', 'Retry previously failed media downloads recorded in state.json')
    .option('--full', 'Re-export from scratch, ignoring any prior checkpoint')
    .option('-y, --yes', 'Skip interactive export option confirmation prompts')
    .option('--qr', 'Use QR code login if authentication is needed')
    .action(
      async (
        opts: {
          chats?: string
          allGroups?: boolean
          type: string
          archived: boolean
          out: string
          format: string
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
        },
        cmd: Command,
      ) => {
        const globals = parseGlobalOptions(cmd.optsWithGlobals<GlobalCliOptions>())
        const typeFilter = parseTypeFilter(opts.type)
        const formats = parseFormats(opts.format)
        const mediaTypes = opts.mediaTypes ? parseMediaTypes(opts.mediaTypes) : null
        const maxMediaSizeBytes = opts.maxMediaSize ? parseByteSize(opts.maxMediaSize) : null
        const fromDate = opts.from ? parseDateFlag(opts.from, 'from') : null
        const toDate = opts.to ? parseDateFlag(opts.to, 'to') : null
        if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
          throw new Error('--from date must be earlier than or equal to --to date.')
        }
        const concurrency = parseConcurrency(opts.concurrency)
        const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY)

        const session = await ensureAuthenticated({
          profile: globals.profile,
          apiId: globals.apiId,
          apiHash: globals.apiHash,
          allowInteractiveLogin: isInteractive,
          qr: Boolean(opts.qr),
        })

        const reporter = new CliProgressReporter()
        let cleanupSignals: (() => void) | null = null

        try {
          console.log(`Connected as ${formatUserIdentity(session.self)}`)
          console.log('Discovering Telegram group chats...')

          const discovered = await discoverGroups(session.client, {
            includeArchived: opts.archived !== false,
            typeFilter,
            onFloodWait: (seconds, _attempt, reason) => {
              reporter.handleEvent({ type: 'flood_wait', seconds, reason })
            },
          })

          if (discovered.length === 0) {
            console.log('No matching group chats found.')
            return
          }

          let selectedGroups: DiscoveredGroup[]
          const usedDirectSelector = Boolean(opts.allGroups || opts.chats)

          if (opts.allGroups) {
            selectedGroups = discovered
          } else if (opts.chats) {
            selectedGroups = matchGroupsBySelector(discovered, opts.chats)
          } else {
            if (!isInteractive) {
              throw new Error(
                'No chats specified in non-interactive mode. Provide --chats <ids> or --all-groups.',
              )
            }
            selectedGroups = await promptSelectGroups(discovered)
            if (selectedGroups.length === 0) {
              console.log('No groups selected.')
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
          }

          if (isInteractive && !opts.yes && !usedDirectSelector) {
            exportOptions = await promptExportOptions(exportOptions)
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

          const results = await exportGroups(
            session.client,
            session.self,
            selectedGroups,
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
          cleanupSignals?.()
          reporter.dispose()
          await destroyClientSafely(session.client)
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
