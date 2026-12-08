import { checkbox, confirm, input } from '@inquirer/prompts'
import { DEFAULT_PROFILE } from '../config/paths.js'
import {
  ALL_MEDIA_CATEGORIES,
  type DiscoveredGroup,
  type ExportFormat,
  type ExportOptions,
  type GroupKind,
  type MediaCategory,
} from '../export/schema.js'

const ALL_EXPORT_FORMATS: readonly ExportFormat[] = ['jsonl', 'json', 'md', 'html'] as const

const EXPORT_FORMAT_SET = new Set<string>(ALL_EXPORT_FORMATS)
const MEDIA_CATEGORY_SET = new Set<string>(ALL_MEDIA_CATEGORIES)

const KIND_LABELS: Record<GroupKind, string> = {
  group: 'Group',
  supergroup: 'Supergroup',
  forum: 'Forum',
  gigagroup: 'Gigagroup',
}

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

export function formatGroupChoiceLabel(group: DiscoveredGroup): string {
  const badge = `[${KIND_LABELS[group.kind]}]`
  const parts: string[] = [badge, group.title]

  if (group.username) {
    parts.push(`(@${group.username})`)
  }

  if (group.membersCount !== null) {
    const noun = group.membersCount === 1 ? 'member' : 'members'
    parts.push(`· ${group.membersCount.toLocaleString('en-US')} ${noun}`)
  }

  if (group.isArchived) {
    parts.push('[Archived]')
  }

  return parts.join(' ')
}

function matchesGroupFilter(group: DiscoveredGroup, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  const normalizedNeedle = needle.startsWith('@') ? needle.slice(1) : needle

  if (group.title.toLowerCase().includes(needle)) return true
  if (group.username && group.username.toLowerCase().includes(normalizedNeedle)) return true
  if (group.kind.toLowerCase().includes(needle)) return true
  if (KIND_LABELS[group.kind].toLowerCase().includes(needle)) return true
  if (String(group.id).includes(needle)) return true
  if (group.isArchived && 'archived'.includes(needle)) return true
  return false
}

export async function promptSelectGroups(
  groups: DiscoveredGroup[],
): Promise<DiscoveredGroup[]> {
  if (groups.length === 0) {
    return []
  }

  let candidates = groups

  if (groups.length > 15) {
    while (true) {
      const filterText = await input({
        message: `Found ${groups.length} groups. Filter by title, @username, or type (press Enter to show all):`,
        default: '',
      })

      const trimmed = filterText.trim()
      if (!trimmed) {
        candidates = groups
        break
      }

      const filtered = groups.filter((group) => matchesGroupFilter(group, trimmed))
      if (filtered.length === 0) {
        console.log(`No groups matched "${trimmed}". Try a different filter or press Enter to show all.`)
        continue
      }

      candidates = filtered
      const refine = await confirm({
        message: `Matched ${filtered.length} of ${groups.length} groups. Proceed to select from these?`,
        default: true,
      })
      if (refine) {
        break
      }
    }
  }

  const shownNote =
    candidates.length < groups.length
      ? ` (${candidates.length} of ${groups.length} shown)`
      : ` (${groups.length} total)`

  const selectedIds = await checkbox<number>({
    message: `Select group(s) to export${shownNote}:`,
    pageSize: 15,
    choices: candidates.map((group) => ({
      name: formatGroupChoiceLabel(group),
      value: group.id,
    })),
    validate: (selected) =>
      selected.length > 0 ? true : 'Please select at least one group to export.',
  })

  const selectedSet = new Set(selectedIds)
  return groups.filter((group) => selectedSet.has(group.id))
}

export async function promptExportOptions(
  defaults: Partial<ExportOptions>,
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

  const downloadMedia = await confirm({
    message: 'Download all media attachments (photos, videos, voice, documents, stickers)?',
    default: defaults.downloadMedia ?? true,
  })

  const downloadAvatars = await confirm({
    message: 'Download group and member avatars?',
    default: defaults.downloadAvatars ?? true,
  })

  const includeMigrated = await confirm({
    message: 'Include pre-migration basic-group history if available?',
    default: defaults.includeMigrated ?? true,
  })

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
  }
}
