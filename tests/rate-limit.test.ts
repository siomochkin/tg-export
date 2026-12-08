import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tl, type RpcCallMiddlewareContext } from '@mtcute/node'
import {
  loadEnvRateLimitOverrides,
  loadRateLimitConfig,
  readSavedRateLimits,
  resetSavedRateLimits,
  saveRateLimits,
} from '../src/config/rate-limits.js'
import { getProfilePaths } from '../src/config/paths.js'
import type { ExportGroupResult } from '../src/export/runner.js'
import {
  ALL_RATE_LIMIT_BUCKETS,
  EXPORT_SCHEMA_VERSION,
  EXPORTER_VERSION,
  type DiscoveredChat,
  type ExportManifest,
  type ExportStats,
  type ExportedChat,
  type RateLimitBucketName,
  type RateLimitPreset,
} from '../src/export/schema.js'
import {
  createTelegramClient,
  destroyClientSafely,
  getClientRateLimiter,
  registerClientRateLimiter,
} from '../src/telegram/client.js'
import {
  isTransientError,
  sleepWithAbort,
  withFloodWaitRetry,
} from '../src/telegram/errors.js'
import { openTakeoutSession } from '../src/telegram/takeout.js'
import {
  DEFAULT_RATE_LIMIT_CONFIG,
  RATE_LIMIT_PRESETS,
  TelegramRateLimiter,
  classifyRpcMethod,
  createRateLimitMiddleware,
  formatRateSpec,
  parseRatePreset,
  parseRateSpec,
  resolveEffectiveRateLimitConfig,
  type FloodWaitEventInfo,
  type RateLimiterClock,
} from '../src/telegram/rate-limit.js'
import { CliProgressReporter } from '../src/ui/progress.js'

const execFileAsync = promisify(execFile)

const RATE_LIMIT_ENV_KEYS = [
  'TG_EXPORT_CONFIG_DIR',
  'TG_RATE_PRESET',
  'TG_HISTORY_RATE',
  'TG_COMMENTS_RATE',
  'TG_MEMBERS_RATE',
  'TG_MEDIA_RATE',
  'TG_RESOLVE_RATE',
  'TG_METADATA_RATE',
  'TG_MIN_DELAY_MS',
  'TG_FLOOD_WAIT_BUFFER',
  'TG_MAX_FLOOD_WAIT',
  'TG_ADAPTIVE_RATE_LIMIT',
] as const

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

interface PendingSleep {
  id: number
  wakeAt: number
  ms: number
  resolve: () => void
  reject: (err: Error) => void
  cleanup?: () => void
}

/**
 * Deterministic discrete-event virtual clock for zero-real-sleep tests.
 * Supports concurrent sleepers, AbortSignal cancellation, and exact timestamp verification.
 */
class VirtualClock implements RateLimiterClock {
  private currentMs: number
  private nextId = 1
  private pending: PendingSleep[] = []
  readonly sleeps: number[] = []

  constructor(initialMs = 1_000_000) {
    this.currentMs = initialMs
  }

  now(): number {
    return this.currentMs
  }

  advanceBy(ms: number): void {
    this.currentMs += ms
  }

  pendingCount(): number {
    return this.pending.length
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve()
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason !== undefined ? signal.reason : new DOMException('Aborted', 'AbortError'),
      )
    }
    this.sleeps.push(ms)
    return new Promise<void>((resolve, reject) => {
      const entry: PendingSleep = {
        id: this.nextId++,
        wakeAt: this.currentMs + ms,
        ms,
        resolve,
        reject,
      }
      if (signal) {
        const onAbort = () => {
          const idx = this.pending.indexOf(entry)
          if (idx !== -1) this.pending.splice(idx, 1)
          reject(
            signal.reason !== undefined
              ? signal.reason
              : new DOMException('Aborted', 'AbortError'),
          )
        }
        signal.addEventListener('abort', onAbort, { once: true })
        entry.cleanup = () => signal.removeEventListener('abort', onAbort)
      }
      this.pending.push(entry)
    })
  }

  async tickNext(): Promise<number | null> {
    await flushMicrotasks()
    if (this.pending.length === 0) return null
    this.pending.sort((a, b) => a.wakeAt - b.wakeAt || a.id - b.id)
    const nextWake = this.pending[0]!.wakeAt
    if (nextWake > this.currentMs) {
      this.currentMs = nextWake
    }
    const ready = this.pending.filter((e) => e.wakeAt <= this.currentMs)
    this.pending = this.pending.filter((e) => e.wakeAt > this.currentMs)
    for (const entry of ready) {
      entry.cleanup?.()
      entry.resolve()
    }
    await flushMicrotasks()
    return this.currentMs
  }

  async runUntilSettled<T>(promise: Promise<T>, maxSteps = 500): Promise<T> {
    let settled = false
    let result!: T
    let error: unknown
    let hasError = false

    promise.then(
      (value) => {
        settled = true
        result = value
      },
      (err) => {
        settled = true
        error = err
        hasError = true
      },
    )

    for (let step = 0; step < maxSteps && !settled; step++) {
      await flushMicrotasks()
      if (settled) break
      const next = await this.tickNext()
      if (next === null) {
        await flushMicrotasks()
        if (!settled) {
          throw new Error('VirtualClock deadlocked: promise pending with no scheduled timers')
        }
      }
    }

    if (!settled) {
      throw new Error(`VirtualClock exceeded ${maxSteps} steps before promise settled`)
    }
    if (hasError) throw error
    return result
  }
}

function makeRpcContext(
  request: unknown,
  opts?: {
    abortSignal?: AbortSignal
    teardownSignal?: AbortSignal
    floodSleepThreshold?: number
  },
): RpcCallMiddlewareContext {
  return {
    request,
    manager: opts?.teardownSignal ? { teardownSignal: opts.teardownSignal } : {},
    params: {
      ...(opts?.abortSignal ? { abortSignal: opts.abortSignal } : {}),
      ...(opts?.floodSleepThreshold !== undefined
        ? { floodSleepThreshold: opts.floodSleepThreshold }
        : {}),
    },
  } as unknown as RpcCallMiddlewareContext
}

function createMockStream(isTTY: boolean, columns = 120): {
  stream: NodeJS.WriteStream
  chunks: string[]
  clear: () => void
  output: () => string
} {
  const chunks: string[] = []
  const stream = {
    isTTY,
    columns,
    write: (chunk: string | Uint8Array): boolean => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    },
  } as unknown as NodeJS.WriteStream

  return {
    stream,
    chunks,
    clear: () => {
      chunks.length = 0
    },
    output: () => chunks.join(''),
  }
}

function makeDiscoveredChat(overrides: Partial<DiscoveredChat> = {}): DiscoveredChat {
  return {
    id: -1001234567,
    title: 'Large Archive Group',
    username: 'large_archive',
    kind: 'supergroup',
    isForum: false,
    isArchived: false,
    isPinned: false,
    isCreator: false,
    isAdmin: false,
    isMember: true,
    hasContentProtection: false,
    membersCount: 500,
    unreadCount: 0,
    lastMessageDate: '2025-06-01T00:00:00.000Z',
    linkedChatId: null,
    linkedChatTitle: null,
    migratedFromChatId: null,
    migratedToChatId: null,
    hasPhoto: false,
    ...overrides,
  }
}

function makeExportGroupResult(opts: {
  totalMessages: number
  useTakeout?: boolean
  floodWaitsCount?: number
  floodWaitTotalSeconds?: number
  interrupted?: boolean
}): ExportGroupResult {
  const chat: ExportedChat = {
    id: -1001234567,
    title: 'Large Archive Group',
    username: 'large_archive',
    usernames: ['large_archive'],
    kind: 'supergroup',
    isForum: false,
    isArchived: false,
    isVerified: false,
    isCreator: false,
    isAdmin: false,
    hasContentProtection: false,
    membersCount: 500,
    description: null,
    linkedChat: null,
    migratedFrom: null,
    avatarPath: null,
  }

  const stats: ExportStats = {
    totalMessages: opts.totalMessages,
    migratedMessages: 0,
    serviceMessages: 0,
    ownerMessages: 100,
    commentsCount: 0,
    uniqueSenders: 25,
    topicsCount: 0,
    mediaTotal: 10,
    mediaDownloaded: 10,
    mediaDeduplicated: 0,
    mediaSkipped: 0,
    mediaFailed: 0,
    avatarsDownloaded: 0,
    bytesDownloaded: 1024 * 1024,
    durationMs: 42_000,
    floodWaitsCount: opts.floodWaitsCount ?? 0,
    floodWaitTotalSeconds: opts.floodWaitTotalSeconds ?? 0,
  }

  const manifest: ExportManifest = {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    exporterVersion: EXPORTER_VERSION,
    exportedAt: '2025-06-01T00:00:00.000Z',
    completedAt: '2025-06-01T00:01:00.000Z',
    interrupted: Boolean(opts.interrupted),
    profile: 'default',
    account: { id: 1000, displayName: 'Owner', username: 'owner' },
    chat,
    formats: ['jsonl', 'json'],
    options: {
      downloadMedia: true,
      downloadAvatars: false,
      mediaTypes: null,
      maxMediaSizeBytes: null,
      fromDate: null,
      toDate: null,
      includeMigrated: true,
      useTakeout: Boolean(opts.useTakeout),
      rateLimitPreset: 'safe',
    },
    stats,
    failedMediaCount: 0,
  }

  return {
    chat,
    outputDir: '/tmp/exports/groups/Large_Archive_Group_-1001234567',
    stats,
    manifest,
    interrupted: Boolean(opts.interrupted),
  }
}

let tempDir: string
const savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-exp-rate-limit-'))
  for (const key of RATE_LIMIT_ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = val
    }
  }
  await fs.rm(tempDir, { recursive: true, force: true })
})

describe('RATE_LIMIT_PRESETS & defaults', () => {
  it('defines safe, balanced, fast, and unlimited presets for both normal and takeout modes', () => {
    const presets: RateLimitPreset[] = ['safe', 'balanced', 'fast', 'unlimited']
    expect(Object.keys(RATE_LIMIT_PRESETS).sort()).toEqual([...presets].sort())

    // Exact defaults
    expect(DEFAULT_RATE_LIMIT_CONFIG).toEqual({
      preset: 'safe',
      adaptive: true,
      floodWaitBufferSeconds: 2,
      maxFloodWaitSeconds: 300,
      maxFloodRetries: 8,
      minDelayMs: null,
      buckets: {},
    })

    // Key preset targets
    expect(RATE_LIMIT_PRESETS.safe.normal.history).toEqual({
      maxRequests: 12,
      windowMs: 30_000,
      minIntervalMs: 2500,
      burst: 2,
    })
    expect(RATE_LIMIT_PRESETS.safe.normal.media).toEqual({
      maxRequests: 8,
      windowMs: 1_000,
      minIntervalMs: 125,
      burst: 8,
    })
    expect(RATE_LIMIT_PRESETS.safe.takeout.history).toEqual({
      maxRequests: 90,
      windowMs: 30_000,
      minIntervalMs: 334,
      burst: 4,
    })
    expect(RATE_LIMIT_PRESETS.safe.takeout.media).toEqual({
      maxRequests: 16,
      windowMs: 1_000,
      minIntervalMs: 63,
      burst: 16,
    })

    expect(RATE_LIMIT_PRESETS.balanced.normal.history?.maxRequests).toBe(18)
    expect(RATE_LIMIT_PRESETS.balanced.takeout.history?.maxRequests).toBe(120)
    expect(RATE_LIMIT_PRESETS.fast.normal.history?.maxRequests).toBe(30)
    expect(RATE_LIMIT_PRESETS.fast.takeout.history?.maxRequests).toBe(180)

    // Unlimited disables all buckets in both normal and takeout modes
    for (const bucket of ALL_RATE_LIMIT_BUCKETS) {
      expect(RATE_LIMIT_PRESETS.unlimited.normal[bucket]).toBeNull()
      expect(RATE_LIMIT_PRESETS.unlimited.takeout[bucket]).toBeNull()
    }

    // Strict throughput ordering: safe < balanced < fast, and normal < takeout for every bucket
    for (const bucket of ALL_RATE_LIMIT_BUCKETS) {
      for (const mode of ['normal', 'takeout'] as const) {
        const safeSpec = RATE_LIMIT_PRESETS.safe[mode][bucket]!
        const balSpec = RATE_LIMIT_PRESETS.balanced[mode][bucket]!
        const fastSpec = RATE_LIMIT_PRESETS.fast[mode][bucket]!

        const safeRate = safeSpec.maxRequests / safeSpec.windowMs
        const balRate = balSpec.maxRequests / balSpec.windowMs
        const fastRate = fastSpec.maxRequests / fastSpec.windowMs

        expect(safeRate).toBeLessThan(balRate)
        expect(balRate).toBeLessThan(fastRate)
      }

      for (const preset of ['safe', 'balanced', 'fast'] as const) {
        const normalSpec = RATE_LIMIT_PRESETS[preset].normal[bucket]!
        const takeoutSpec = RATE_LIMIT_PRESETS[preset].takeout[bucket]!
        expect(normalSpec.maxRequests / normalSpec.windowMs).toBeLessThan(
          takeoutSpec.maxRequests / takeoutSpec.windowMs,
        )
      }
    }
  })

  it('resolveEffectiveRateLimitConfig applies safe defaults, sanitizes invalid numeric fields, and clones buckets', () => {
    expect(resolveEffectiveRateLimitConfig()).toEqual(DEFAULT_RATE_LIMIT_CONFIG)

    const inputBucket = { maxRequests: 10, windowMs: 20_000, minIntervalMs: 2000, burst: 2 }
    const resolved = resolveEffectiveRateLimitConfig({
      preset: 'balanced',
      adaptive: false,
      floodWaitBufferSeconds: -5,
      maxFloodWaitSeconds: Number.NaN,
      maxFloodRetries: -1,
      minDelayMs: -100,
      buckets: { history: inputBucket, media: null },
    })

    expect(resolved.preset).toBe('balanced')
    expect(resolved.adaptive).toBe(false)
    expect(resolved.floodWaitBufferSeconds).toBe(DEFAULT_RATE_LIMIT_CONFIG.floodWaitBufferSeconds)
    expect(resolved.maxFloodWaitSeconds).toBe(DEFAULT_RATE_LIMIT_CONFIG.maxFloodWaitSeconds)
    expect(resolved.maxFloodRetries).toBe(DEFAULT_RATE_LIMIT_CONFIG.maxFloodRetries)
    expect(resolved.minDelayMs).toBeNull()
    expect(resolved.buckets.media).toBeNull()
    expect(resolved.buckets.history).toEqual(inputBucket)

    // Mutating original object does not affect resolved copy
    inputBucket.maxRequests = 999
    expect(resolved.buckets.history?.maxRequests).toBe(10)
  })
})

describe('parseRateSpec, formatRateSpec & parseRatePreset', () => {
  it('parses all supported rate spec formats accurately', () => {
    expect(parseRateSpec('12/30s')).toEqual({
      maxRequests: 12,
      windowMs: 30_000,
      minIntervalMs: 2500,
      burst: 2,
    })
    expect(parseRateSpec('20/30sec')).toEqual({
      maxRequests: 20,
      windowMs: 30_000,
      minIntervalMs: 1500,
      burst: 3,
    })
    expect(parseRateSpec('0.5')).toEqual({
      maxRequests: 15,
      windowMs: 30_000,
      minIntervalMs: 2000,
      burst: 1,
    })
    expect(parseRateSpec('1.5')).toEqual({
      maxRequests: 15,
      windowMs: 10_000,
      minIntervalMs: 667,
      burst: 2,
    })
    expect(parseRateSpec('8/s')).toEqual({
      maxRequests: 8,
      windowMs: 1_000,
      minIntervalMs: 125,
      burst: 8,
    })
    expect(parseRateSpec('30/min')).toEqual({
      maxRequests: 30,
      windowMs: 60_000,
      minIntervalMs: 2000,
      burst: 5,
    })
    expect(parseRateSpec('100/1m')).toEqual({
      maxRequests: 100,
      windowMs: 60_000,
      minIntervalMs: 600,
      burst: 6,
    })
    expect(parseRateSpec('5/1000ms')).toEqual({
      maxRequests: 5,
      windowMs: 1_000,
      minIntervalMs: 200,
      burst: 5,
    })
    expect(parseRateSpec('  2.5 / 1s  ')).toEqual({
      maxRequests: 25,
      windowMs: 10_000,
      minIntervalMs: 400,
      burst: 3,
    })
    expect(parseRateSpec('60/1h')).toEqual({
      maxRequests: 60,
      windowMs: 3_600_000,
      minIntervalMs: 60_000,
      burst: 6,
    })
    // Very slow rates (< 1/30 rps) scale windowMs cleanly instead of clamping to 30s
    expect(formatRateSpec(parseRateSpec('0.01'))).toBe('1/100s')
    expect(formatRateSpec(parseRateSpec('0.5/min'))).toBe('1/2min')
  })

  it('parses unlimited/disabled keywords as null', () => {
    expect(parseRateSpec('unlimited')).toBeNull()
    expect(parseRateSpec('  UNLIMITED  ')).toBeNull()
    expect(parseRateSpec('off')).toBeNull()
    expect(parseRateSpec('none')).toBeNull()
    expect(parseRateSpec('0')).toBeNull()
    expect(parseRateSpec('0.0')).toBeNull()
  })

  it('rejects invalid, negative, zero-count, zero-window, and NaN rate specs', () => {
    const invalidInputs = [
      '',
      '   ',
      '-5',
      '-1/s',
      '12/-30s',
      'NaN',
      'Infinity',
      'abc',
      '0/30s',
      '12/0s',
      '12/0ms',
      '5/10days',
      '/30s',
    ]
    for (const raw of invalidInputs) {
      expect(() => parseRateSpec(raw), `expected "${raw}" to throw`).toThrow()
    }
  })

  it('formats bucket specs into readable rate strings', () => {
    expect(formatRateSpec(null)).toBe('unlimited')
    expect(formatRateSpec({ maxRequests: 8, windowMs: 1_000 })).toBe('8/s')
    expect(formatRateSpec({ maxRequests: 30, windowMs: 60_000 })).toBe('30/min')
    expect(formatRateSpec({ maxRequests: 10, windowMs: 120_000 })).toBe('10/2min')
    expect(formatRateSpec({ maxRequests: 12, windowMs: 30_000 })).toBe('12/30s')
    expect(formatRateSpec({ maxRequests: 5, windowMs: 500 })).toBe('5/500ms')
    expect(formatRateSpec({ maxRequests: 3, windowMs: 1500 })).toBe('3/1500ms')
  })

  it('parses valid presets case-insensitively and rejects unknown presets', () => {
    expect(parseRatePreset('safe')).toBe('safe')
    expect(parseRatePreset('  BALANCED  ')).toBe('balanced')
    expect(parseRatePreset('Fast')).toBe('fast')
    expect(parseRatePreset('unlimited')).toBe('unlimited')

    expect(() => parseRatePreset('')).toThrow()
    expect(() => parseRatePreset('turbo')).toThrow()
    expect(() => parseRatePreset('default')).toThrow()
  })
})

describe('classifyRpcMethod', () => {
  it('maps direct MTProto RPC methods to their expected buckets', () => {
    const cases: Array<[string, RateLimitBucketName]> = [
      ['messages.getHistory', 'history'],
      ['messages.getSavedHistory', 'history'],
      ['messages.search', 'history'],
      ['messages.searchGlobal', 'history'],
      ['messages.getReplies', 'comments'],
      ['messages.getDiscussionMessage', 'comments'],
      ['channels.getParticipants', 'members'],
      ['upload.getFile', 'media'],
      ['upload.getWebFile', 'media'],
      ['upload.getCdnFile', 'media'],
      ['contacts.resolveUsername', 'resolve'],
      ['contacts.resolvePhone', 'resolve'],
      ['messages.getDialogs', 'metadata'],
      ['channels.getFullChannel', 'metadata'],
      ['users.getFullUser', 'metadata'],
      ['channels.getForumTopics', 'metadata'],
    ]

    for (const [method, expectedBucket] of cases) {
      expect(classifyRpcMethod({ _: method })).toEqual({
        method,
        bucket: expectedBucket,
        isTakeout: false,
      })
    }
  })

  it('unwraps invokeWith* wrappers and detects invokeWithTakeout', () => {
    expect(
      classifyRpcMethod({
        _: 'invokeWithTakeout',
        takeoutId: 123,
        query: { _: 'messages.getHistory' },
      }),
    ).toEqual({
      method: 'messages.getHistory',
      bucket: 'history',
      isTakeout: true,
    })

    expect(
      classifyRpcMethod({
        _: 'invokeWithMessagesRange',
        query: { _: 'messages.getReplies' },
      }),
    ).toEqual({
      method: 'messages.getReplies',
      bucket: 'comments',
      isTakeout: false,
    })

    expect(
      classifyRpcMethod({
        _: 'invokeWithoutUpdates',
        query: { _: 'channels.getParticipants' },
      }),
    ).toEqual({
      method: 'channels.getParticipants',
      bucket: 'members',
      isTakeout: false,
    })

    expect(
      classifyRpcMethod({
        _: 'invokeWithLayer',
        layer: 200,
        query: { _: 'upload.getFile' },
      }),
    ).toEqual({
      method: 'upload.getFile',
      bucket: 'media',
      isTakeout: false,
    })

    expect(
      classifyRpcMethod({
        _: 'invokeWithBusinessConnection',
        connectionId: 'bc-1',
        query: { _: 'contacts.resolveUsername' },
      }),
    ).toEqual({
      method: 'contacts.resolveUsername',
      bucket: 'resolve',
      isTakeout: false,
    })

    // Deeply nested wrapper stack with invokeWithTakeout inside invokeWithLayer
    expect(
      classifyRpcMethod({
        _: 'invokeWithLayer',
        query: {
          _: 'invokeWithTakeout',
          query: {
            _: 'invokeWithMessagesRange',
            query: {
              _: 'invokeWithoutUpdates',
              query: {
                _: 'invokeWithBusinessConnection',
                query: { _: 'messages.getHistory' },
              },
            },
          },
        },
      }),
    ).toEqual({
      method: 'messages.getHistory',
      bucket: 'history',
      isTakeout: true,
    })

    // Malformed / missing method falls back to unknown/metadata
    expect(classifyRpcMethod(null)).toEqual({
      method: 'unknown',
      bucket: 'metadata',
      isTakeout: false,
    })
    expect(classifyRpcMethod({})).toEqual({
      method: 'unknown',
      bucket: 'metadata',
      isTakeout: false,
    })
  })
})

describe('TelegramRateLimiter (virtual clock, deterministic)', () => {
  it('enforces sliding window, burst allowance, smooth minIntervalMs pacing, and minDelayMs floor', async () => {
    const clock = new VirtualClock(0)
    const limiter = new TelegramRateLimiter({ preset: 'safe' }, { clock })

    // safe normal history: maxRequests=12, windowMs=30_000, minIntervalMs=2500, burst=2
    const timestamps: number[] = []
    for (let i = 0; i < 15; i++) {
      await clock.runUntilSettled(limiter.acquire('history'))
      timestamps.push(clock.now())
    }

    // Burst of 2 at t=0, then smooth 2500ms spacing up to 12th request (t=25000),
    // then 13th must wait until sliding 30s window frees up (t=30000), then 2500ms spacing resumes
    expect(timestamps).toEqual([
      0,
      0,
      2_500,
      5_000,
      7_500,
      10_000,
      12_500,
      15_000,
      17_500,
      20_000,
      22_500,
      25_000,
      30_000,
      32_500,
      35_000,
    ])

    // Rolling window invariant: no 30,000ms window (t - 30000, t] has > 12 grants
    for (const t of timestamps) {
      const inWindow = timestamps.filter((ts) => ts > t - 30_000 && ts <= t)
      expect(inWindow.length).toBeLessThanOrEqual(12)
    }
    expect(limiter.getStats().requestsCount).toBe(15)

    // minDelayMs floor applies to history & comments, NOT to media
    const floorClock = new VirtualClock(0)
    const floorLimiter = new TelegramRateLimiter(
      { preset: 'fast', minDelayMs: 4_000 },
      { clock: floorClock },
    )
    expect(floorLimiter.getEffectiveSpec('history')).toEqual({
      maxRequests: 30,
      windowMs: 120_000,
      minIntervalMs: 4_000,
      burst: 1,
    })
    expect(floorLimiter.getEffectiveSpec('comments')).toEqual({
      maxRequests: 30,
      windowMs: 120_000,
      minIntervalMs: 4_000,
      burst: 1,
    })
    expect(floorLimiter.getEffectiveSpec('media')).toEqual(RATE_LIMIT_PRESETS.fast.normal.media)

    const floorTimes: number[] = []
    for (let i = 0; i < 3; i++) {
      await floorClock.runUntilSettled(floorLimiter.acquire('history'))
      floorTimes.push(floorClock.now())
    }
    expect(floorTimes).toEqual([0, 4_000, 8_000])

    // minDelayMs also works on top of unlimited preset for history/comments only
    const unlimClock = new VirtualClock(0)
    const unlimLimiter = new TelegramRateLimiter(
      { preset: 'unlimited', minDelayMs: 1_500 },
      { clock: unlimClock },
    )
    expect(unlimLimiter.getEffectiveSpec('history')).toEqual({
      maxRequests: 1,
      windowMs: 1_500,
      minIntervalMs: 1_500,
      burst: 1,
    })
    expect(unlimLimiter.getEffectiveSpec('comments')).toEqual({
      maxRequests: 1,
      windowMs: 1_500,
      minIntervalMs: 1_500,
      burst: 1,
    })
    expect(unlimLimiter.getEffectiveSpec('media')).toBeNull()

    const unlimTimes: number[] = []
    for (let i = 0; i < 3; i++) {
      await unlimClock.runUntilSettled(unlimLimiter.acquire('comments'))
      unlimTimes.push(unlimClock.now())
    }
    expect(unlimTimes).toEqual([0, 1_500, 3_000])
  })

  it('enforces exact minDelayMs spacing without snapping waits up to windowMs', async () => {
    // unlimited + minDelayMs: 20_000 -> exact 20s spacing (not 30s)
    const unlimClock = new VirtualClock(0)
    const unlimLimiter = new TelegramRateLimiter(
      { preset: 'unlimited', minDelayMs: 20_000 },
      { clock: unlimClock },
    )
    expect(formatRateSpec(unlimLimiter.getEffectiveSpec('history'))).toBe('1/20s')
    const unlimTimes: number[] = []
    for (let i = 0; i < 3; i++) {
      await unlimClock.runUntilSettled(unlimLimiter.acquire('history'))
      unlimTimes.push(unlimClock.now())
    }
    expect(unlimTimes).toEqual([0, 20_000, 40_000])

    // 5/s + minDelayMs: 600 -> exact 600ms spacing (not 1000ms)
    const fastClock = new VirtualClock(0)
    const fastLimiter = new TelegramRateLimiter(
      {
        buckets: { history: parseRateSpec('5/s') },
        minDelayMs: 600,
      },
      { clock: fastClock },
    )
    const fastTimes: number[] = []
    for (let i = 0; i < 4; i++) {
      await fastClock.runUntilSettled(fastLimiter.acquire('history'))
      fastTimes.push(fastClock.now())
    }
    expect(fastTimes).toEqual([0, 600, 1_200, 1_800])

    // safe + minDelayMs: 16_000 -> exact 16s spacing (not 30s)
    const safeClock = new VirtualClock(0)
    const safeLimiter = new TelegramRateLimiter(
      { preset: 'safe', minDelayMs: 16_000 },
      { clock: safeClock },
    )
    const safeTimes: number[] = []
    for (let i = 0; i < 3; i++) {
      await safeClock.runUntilSettled(safeLimiter.acquire('history'))
      safeTimes.push(safeClock.now())
    }
    expect(safeTimes).toEqual([0, 16_000, 32_000])
  })

  it('serializes concurrent acquire() calls via FIFO mutex without ever busting the sliding window', async () => {
    const clock = new VirtualClock(0)
    const limiter = new TelegramRateLimiter(
      {
        preset: 'safe',
        buckets: {
          history: { maxRequests: 5, windowMs: 10_000, minIntervalMs: 1_000, burst: 2 },
        },
      },
      { clock },
    )

    const completionOrder: number[] = []
    const grantTimes: number[] = []

    const tasks = Array.from({ length: 16 }, (_, idx) =>
      limiter.acquire('history').then(() => {
        completionOrder.push(idx)
        grantTimes.push(clock.now())
      }),
    )

    await clock.runUntilSettled(Promise.all(tasks))

    // Strict FIFO completion order
    expect(completionOrder).toEqual(Array.from({ length: 16 }, (_, i) => i))

    // Never exceeds 5 requests in any rolling 10_000ms window
    for (const t of grantTimes) {
      const countInWindow = grantTimes.filter((ts) => ts > t - 10_000 && ts <= t).length
      expect(countInWindow).toBeLessThanOrEqual(5)
    }

    // Burst of 2 at t=0, then spaced >= 1000ms apart
    expect(grantTimes[0]).toBe(0)
    expect(grantTimes[1]).toBe(0)
    for (let i = 2; i < grantTimes.length; i++) {
      expect(grantTimes[i]! - grantTimes[i - 1]!).toBeGreaterThanOrEqual(1_000)
    }
  })

  it('handles AbortSignal cancellation pre-aborted, mid-sleep, and mid-queue without deadlocking subsequent waiters', async () => {
    const clock = new VirtualClock(0)
    const limiter = new TelegramRateLimiter(
      {
        buckets: {
          history: { maxRequests: 1, windowMs: 5_000, minIntervalMs: 5_000, burst: 1 },
        },
      },
      { clock },
    )

    // 1. Pre-aborted signal rejects immediately with AbortError
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      limiter.acquire('history', { abortSignal: preAborted.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(limiter.getStats().requestsCount).toBe(0)

    // Grant #1 immediately at t=0
    await clock.runUntilSettled(limiter.acquire('history'))
    expect(clock.now()).toBe(0)

    // 2. Abort while actively sleeping inside clock.sleep -> subsequent waiter #3 proceeds cleanly
    const ac2 = new AbortController()
    const p2 = limiter.acquire('history', { abortSignal: ac2.signal })
    const p3 = limiter.acquire('history')
    await flushMicrotasks()
    expect(clock.pendingCount()).toBe(1)

    ac2.abort()
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' })

    await clock.runUntilSettled(p3)
    expect(clock.now()).toBe(5_000)
    expect(limiter.getStats().requestsCount).toBe(2)

    // 3. Abort while waiting in FIFO queue behind an active sleeper (#4 sleeping, #5 aborted in queue, #6 after)
    const ac5 = new AbortController()
    const order: string[] = []
    const p4 = limiter.acquire('history').then(() => order.push(`p4@${clock.now()}`))
    const p5 = limiter.acquire('history', { abortSignal: ac5.signal })
    const p6 = limiter.acquire('history').then(() => order.push(`p6@${clock.now()}`))
    await flushMicrotasks()

    // Abort p5 while p4 is still sleeping -> p5 rejects immediately
    ac5.abort()
    await expect(p5).rejects.toMatchObject({ name: 'AbortError' })

    // p4 and p6 both complete cleanly without deadlock
    await clock.runUntilSettled(Promise.all([p4, p6]))
    expect(order).toEqual(['p4@10000', 'p6@15000'])
    expect(limiter.getStats().requestsCount).toBe(4)
  })

  it('preserves custom signal.reason (e.g. MtTimeoutError) across sleepWithAbort and acquire', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const mtTimeout = Object.assign(new Error('Stall timeout'), { name: 'MtTimeoutError' })
    expect(isTransientError(mtTimeout)).toBe(true)

    // 1. sleepWithAbort pre-aborted & mid-sleep preserve exact signal.reason
    const preAc = new AbortController()
    preAc.abort(mtTimeout)
    await expect(sleepWithAbort(10_000, preAc.signal)).rejects.toBe(mtTimeout)

    const midSleepAc = new AbortController()
    const sleepPromise = sleepWithAbort(10_000, midSleepAc.signal)
    midSleepAc.abort(mtTimeout)
    await expect(sleepPromise).rejects.toBe(mtTimeout)

    // 2. acquire pre-aborted, mid-sleep, and mid-queue (waitWithAbort) preserve exact signal.reason
    const clock = new VirtualClock(0)
    const limiter = new TelegramRateLimiter(
      {
        buckets: {
          media: { maxRequests: 1, windowMs: 5_000, minIntervalMs: 5_000, burst: 1 },
        },
      },
      { clock },
    )

    await expect(limiter.acquire('media', { abortSignal: preAc.signal })).rejects.toBe(mtTimeout)

    await clock.runUntilSettled(limiter.acquire('media'))
    const sleepAc = new AbortController()
    const pSleep = limiter.acquire('media', { abortSignal: sleepAc.signal })
    await flushMicrotasks()
    sleepAc.abort(mtTimeout)
    await expect(pSleep).rejects.toBe(mtTimeout)

    const pHolder = limiter.acquire('media')
    const queueAc = new AbortController()
    const pQueued = limiter.acquire('media', { abortSignal: queueAc.signal })
    await flushMicrotasks()
    queueAc.abort(mtTimeout)
    await expect(pQueued).rejects.toBe(mtTimeout)

    await clock.runUntilSettled(pHolder)
  })

  it('enforces shared cooldown gate and deduplicates onFloodWait callbacks within the same cooldown window', async () => {
    const clock = new VirtualClock(1_000)
    const events: FloodWaitEventInfo[] = []
    const limiter = new TelegramRateLimiter(
      { preset: 'safe', floodWaitBufferSeconds: 2 },
      { clock, onFloodWait: (info) => events.push(info) },
    )

    // First FLOOD_WAIT at t=1000 for 10s (+2s buffer = 12s -> cooldown until t=13000)
    const info1 = limiter.recordFloodWait('history', 10, { method: 'messages.getHistory' })
    expect(info1.serverSeconds).toBe(10)
    expect(info1.waitSeconds).toBe(12)
    expect(info1.bucket).toBe('history')
    expect(info1.method).toBe('messages.getHistory')
    expect(info1.isTakeout).toBe(false)
    expect(events).toHaveLength(1)
    expect(limiter.getStats()).toEqual({
      requestsCount: 0,
      floodWaitsCount: 1,
      floodWaitTotalSeconds: 12,
    })

    // Duplicate concurrent flood waits at t=2000 (still inside cooldown until 13000):
    // Should NOT double-fire onFloodWait or double-count stats, while still extending cooldownUntil to max
    clock.advanceBy(1_000) // t = 2000
    limiter.recordFloodWait('history', 8, { method: 'messages.getHistory' })
    limiter.recordFloodWait('history', 15, { method: 'messages.getHistory' }) // extends cooldown to 2000 + 17000 = 19000
    expect(events).toHaveLength(1)
    expect(limiter.getStats()).toEqual({
      requestsCount: 0,
      floodWaitsCount: 1,
      floodWaitTotalSeconds: 12,
    })

    // Acquire calls during cooldown all wait until t=19000
    const acquiredAt: number[] = []
    const a1 = limiter.acquire('history').then(() => acquiredAt.push(clock.now()))
    const a2 = limiter.acquire('history').then(() => acquiredAt.push(clock.now()))
    await clock.runUntilSettled(Promise.all([a1, a2]))
    expect(acquiredAt[0]).toBe(19_000)
    expect(acquiredAt[1]).toBeGreaterThanOrEqual(19_000)

    // After cooldown expires, a new FLOOD_WAIT is counted and emits a second event
    const info2 = limiter.recordFloodWait('history', 5, { method: 'messages.getHistory' })
    expect(info2.waitSeconds).toBe(7)
    expect(events).toHaveLength(2)
    expect(limiter.getStats().floodWaitsCount).toBe(2)
    expect(limiter.getStats().floodWaitTotalSeconds).toBe(19)
  })

  it('applies adaptive AIMD multiplicative & server-calibrated slowdown and gentle 25-streak recovery; stays fixed when adaptive=false', async () => {
    // 1. Multiplicative decrease (0.7x) + 25 consecutive clean successes (+0.05 step)
    const clock = new VirtualClock(0)
    const limiter = new TelegramRateLimiter(
      { preset: 'safe', adaptive: true, floodWaitBufferSeconds: 2 },
      { clock },
    )
    expect(formatRateSpec(limiter.getEffectiveSpec('history'))).toBe('12/30s')

    const fw = limiter.recordFloodWait('history', 10)
    // With 0 observed requests, pure 0.7x multiplicative decrease: floor(12 * 0.7) = 8
    expect(fw.adaptedRateSummary).toBe('8/30s')
    expect(limiter.getEffectiveSpec('history')).toEqual({
      maxRequests: 8,
      windowMs: 30_000,
      minIntervalMs: 3750,
      burst: 1,
    })

    // 24 clean successes are not enough yet
    for (let i = 0; i < 24; i++) {
      limiter.recordSuccess('history')
    }
    expect(formatRateSpec(limiter.getEffectiveSpec('history'))).toBe('8/30s')

    // 25th clean success bumps scaleFactor from 0.70 -> 0.75 (floor(12 * 0.75) = 9)
    limiter.recordSuccess('history')
    expect(formatRateSpec(limiter.getEffectiveSpec('history'))).toBe('9/30s')

    // 5 more streaks of 25 (= 125 successes) recover back to 1.0 (12/30s) and cap at 1.0
    for (let i = 0; i < 150; i++) {
      limiter.recordSuccess('history')
    }
    expect(limiter.getEffectiveSpec('history')).toEqual(RATE_LIMIT_PRESETS.safe.normal.history)

    // 2. Server-calibrated slowdown (stronger than 0.7x when observed burst exceeded server capacity)
    const calClock = new VirtualClock(0)
    const calLimiter = new TelegramRateLimiter(
      {
        adaptive: true,
        floodWaitBufferSeconds: 2,
        buckets: {
          history: { maxRequests: 20, windowMs: 10_000, minIntervalMs: 500, burst: 10 },
        },
      },
      { clock: calClock },
    )
    // Fire 10 burst requests immediately at t=0 -> observed = 10
    for (let i = 0; i < 10; i++) {
      await calClock.runUntilSettled(calLimiter.acquire('history'))
    }
    // Server says FLOOD_WAIT_10 (+2s buffer): calibratedRate = 9 / (10 + 10 + 2) = 9/22 req/s vs base 2 req/s -> scale = 9/44 ≈ 0.2045
    // floor(20 * 9 / 44) = 4 (much slower than pure 0.7x which would give 14)
    const calFw = calLimiter.recordFloodWait('history', 10)
    expect(calFw.adaptedRateSummary).toBe('4/10s')
    expect(calLimiter.getEffectiveSpec('history')?.maxRequests).toBe(4)

    // Repeated extreme flood waits clamp cleanly at MIN_ADAPTIVE_SCALE (0.15) with no NaN/zero
    for (let round = 0; round < 10; round++) {
      calClock.advanceBy(120_000)
      calLimiter.recordFloodWait('history', 60)
    }
    const clampedSpec = calLimiter.getEffectiveSpec('history')!
    expect(clampedSpec.maxRequests).toBe(Math.floor(20 * 0.15)) // 3
    expect(Number.isFinite(clampedSpec.minIntervalMs)).toBe(true)
    expect(clampedSpec.burst).toBe(1)

    // 3. Continuous AIMD scaling when maxRequests * scaleFactor < 1 (no cliff!) + cold-start guard
    const cliffClock = new VirtualClock(0)
    const cliffLimiter = new TelegramRateLimiter(
      {
        adaptive: true,
        floodWaitBufferSeconds: 2,
        buckets: {
          history: { maxRequests: 5, windowMs: 30_000, minIntervalMs: 6_000, burst: 1 },
        },
      },
      { clock: cliffClock },
    )
    let prevInterval = cliffLimiter.getEffectiveSpec('history')!.minIntervalMs!
    for (let step = 0; step < 8; step++) {
      cliffClock.advanceBy(60_000)
      cliffLimiter.recordFloodWait('history', 5)
      const spec = cliffLimiter.getEffectiveSpec('history')!
      // Smooth step increase: never jumps by more than 2x in a single flood wait
      expect(spec.minIntervalMs!).toBeLessThanOrEqual(prevInterval * 2)
      prevInterval = spec.minIntervalMs!
    }
    // At MIN_ADAPTIVE_SCALE (0.15), 5 * 0.15 = 0.75 -> 30_000 / 0.75 = 40_000ms (1/40s, NOT 1/200s)
    expect(cliffLimiter.getEffectiveSpec('history')).toEqual({
      maxRequests: 1,
      windowMs: 40_000,
      minIntervalMs: 40_000,
      burst: 1,
    })
    expect(formatRateSpec(cliffLimiter.getEffectiveSpec('history'))).toBe('1/40s')

    // Cold-start guard: only 2 observed requests on safe 12/30s (below 40% threshold = 5)
    // uses smooth 0.7x decay (8/30s) instead of collapsing straight to 1/30s
    const coldClock = new VirtualClock(0)
    const coldLimiter = new TelegramRateLimiter(
      { preset: 'safe', adaptive: true, floodWaitBufferSeconds: 2 },
      { clock: coldClock },
    )
    await coldClock.runUntilSettled(coldLimiter.acquire('history'))
    await coldClock.runUntilSettled(coldLimiter.acquire('history'))
    const coldFw = coldLimiter.recordFloodWait('history', 30)
    expect(coldFw.adaptedRateSummary).toBe('8/30s')
    expect(coldLimiter.getEffectiveSpec('history')?.maxRequests).toBe(8)

    // 4. Fixed behavior when adaptive: false
    const fixedClock = new VirtualClock(0)
    const fixedLimiter = new TelegramRateLimiter(
      { preset: 'safe', adaptive: false, floodWaitBufferSeconds: 2 },
      { clock: fixedClock },
    )
    const fixedFw = fixedLimiter.recordFloodWait('history', 20)
    expect(fixedFw.adaptedRateSummary).toBeUndefined()
    expect(fixedLimiter.getEffectiveSpec('history')).toEqual(RATE_LIMIT_PRESETS.safe.normal.history)
    for (let i = 0; i < 30; i++) {
      fixedLimiter.recordSuccess('history')
    }
    expect(fixedLimiter.getEffectiveSpec('history')).toEqual(RATE_LIMIT_PRESETS.safe.normal.history)
  })

  it('maintains independent normal vs takeout quotas, scaling, and cooldowns', async () => {
    const clock = new VirtualClock(0)
    const limiter = new TelegramRateLimiter({ preset: 'safe', adaptive: true }, { clock })

    expect(formatRateSpec(limiter.getEffectiveSpec('history', false))).toBe('12/30s')
    expect(formatRateSpec(limiter.getEffectiveSpec('history', true))).toBe('90/30s')
    expect(limiter.getSummary(false)).toContain('safe (history 12/30s')
    expect(limiter.getSummary(true)).toContain('takeout: safe (history 90/30s')

    // Slow down and put normal history in a 17s cooldown
    limiter.recordFloodWait('history', 15, { isTakeout: false })
    expect(formatRateSpec(limiter.getEffectiveSpec('history', false))).toBe('8/30s')
    expect(formatRateSpec(limiter.getEffectiveSpec('history', true))).toBe('90/30s')

    // Takeout history acquires immediately at t=0 without waiting on normal's cooldown
    await clock.runUntilSettled(limiter.acquire('history', { isTakeout: true }))
    expect(clock.now()).toBe(0)

    // Meanwhile normal history must wait out its 17s cooldown
    await clock.runUntilSettled(limiter.acquire('history', { isTakeout: false }))
    expect(clock.now()).toBe(17_000)

    // Flood wait on takeout does NOT alter normal's effective spec
    // Note: in IEEE 754 float math, Math.floor(90 * 0.7) === Math.floor(62.99999999999999) === 62
    limiter.recordFloodWait('history', 10, { isTakeout: true })
    expect(formatRateSpec(limiter.getEffectiveSpec('history', true))).toBe(
      `${Math.floor(90 * 0.7)}/30s`,
    )
    expect(formatRateSpec(limiter.getEffectiveSpec('history', false))).toBe('8/30s')
  })
})

describe('createRateLimitMiddleware', () => {
  it('bypasses proactive pacing for handshake/auth methods', async () => {
    const clock = new VirtualClock(0)
    const limiter = new TelegramRateLimiter(
      {
        buckets: {
          metadata: { maxRequests: 1, windowMs: 60_000, minIntervalMs: 60_000, burst: 1 },
        },
      },
      { clock },
    )
    const middleware = createRateLimitMiddleware(limiter)

    const handshakeMethods = [
      'auth.sendCode',
      'auth.signIn',
      'help.getConfig',
      'help.getNearestDc',
      'account.initTakeoutSession',
      'account.finishTakeoutSession',
      'initConnection',
      'ping_delay_disconnect',
      'updates.getState',
    ]

    for (const method of handshakeMethods) {
      const next = vi.fn().mockResolvedValue({ ok: method })
      const res = await middleware(makeRpcContext({ _: method }), next)
      expect(res).toEqual({ ok: method })
      expect(next).toHaveBeenCalledTimes(1)
    }

    expect(clock.sleeps).toEqual([])
    expect(clock.now()).toBe(0)
    expect(limiter.getStats().requestsCount).toBe(0)
  })

  it('acquires token before next(ctx), intercepts FLOOD_WAIT/FLOOD_PREMIUM_WAIT/SLOWMODE_WAIT, sleeps, and retries', async () => {
    const clock = new VirtualClock(0)
    const floodEvents: FloodWaitEventInfo[] = []
    const limiter = new TelegramRateLimiter(
      {
        preset: 'safe',
        floodWaitBufferSeconds: 2,
        maxFloodWaitSeconds: 60,
        maxFloodRetries: 4,
        buckets: {
          history: { maxRequests: 10, windowMs: 30_000, minIntervalMs: 1_000, burst: 1 },
        },
      },
      { clock, onFloodWait: (info) => floodEvents.push(info) },
    )
    const middleware = createRateLimitMiddleware(limiter)

    // Verify token acquisition precedes next(ctx)
    const callTimes: number[] = []
    const nextOk = vi.fn(async () => {
      callTimes.push(clock.now())
      return { _: 'messages.messages', messages: [] }
    })

    await clock.runUntilSettled(
      middleware(makeRpcContext({ _: 'messages.getHistory' }), nextOk),
    )
    await clock.runUntilSettled(
      middleware(makeRpcContext({ _: 'messages.getHistory' }), nextOk),
    )
    expect(callTimes).toEqual([0, 1_000])
    expect(limiter.getStats().requestsCount).toBe(2)

    // Intercept FLOOD_WAIT, FLOOD_PREMIUM_WAIT, FLOOD_TEST_PHONE_WAIT, and SLOWMODE_WAIT
    for (const [errorMessage, serverSec] of [
      ['FLOOD_WAIT_5', 5],
      ['FLOOD_PREMIUM_WAIT_3', 3],
      ['FLOOD_TEST_PHONE_WAIT_2', 2],
      ['SLOWMODE_WAIT_4', 4],
    ] as const) {
      const sleepsBefore = clock.sleeps.length
      let attempts = 0
      const next = vi.fn(async () => {
        attempts++
        if (attempts === 1) {
          return { _: 'mt_rpc_error', errorCode: 420, errorMessage }
        }
        return { _: 'ok', errorMessage }
      })

      const res = await clock.runUntilSettled(
        middleware(
          makeRpcContext({
            _: 'invokeWithTakeout',
            query: { _: 'messages.getHistory' },
          }),
          next,
        ),
      )

      expect(res).toEqual({ _: 'ok', errorMessage })
      expect(next).toHaveBeenCalledTimes(2)
      const newSleeps = clock.sleeps.slice(sleepsBefore)
      expect(newSleeps).toContain((serverSec + 2) * 1_000)
    }

    // SLOWMODE_WAIT_4 is isolated per-call and does NOT emit global floodEvents
    expect(floodEvents.map((e) => e.serverSeconds)).toEqual([5, 3, 2])
    expect(floodEvents.every((e) => e.isTakeout && e.bucket === 'history')).toBe(true)

    // Non-flood mt_rpc_error returns immediately without sleeping or retrying
    const sleepsBeforeErr = clock.sleeps.length
    const nextPriv = vi.fn().mockResolvedValue({
      _: 'mt_rpc_error',
      errorCode: 400,
      errorMessage: 'CHANNEL_PRIVATE',
    })
    const privRes = await clock.runUntilSettled(
      middleware(makeRpcContext({ _: 'channels.getFullChannel' }), nextPriv),
    )
    expect(privRes).toEqual({
      _: 'mt_rpc_error',
      errorCode: 400,
      errorMessage: 'CHANNEL_PRIVATE',
    })
    expect(nextPriv).toHaveBeenCalledTimes(1)
    expect(clock.sleeps.slice(sleepsBeforeErr)).toEqual([])
  })

  it('guards maxFloodWaitSeconds, finite floodSleepThreshold, and maxFloodRetries BEFORE recording cooldown, stats, or listener events', async () => {
    const clock = new VirtualClock(0)
    const floodEvents: FloodWaitEventInfo[] = []
    const limiter = new TelegramRateLimiter(
      {
        preset: 'safe',
        adaptive: true,
        floodWaitBufferSeconds: 2,
        maxFloodWaitSeconds: 30,
        maxFloodRetries: 2,
      },
      { clock, onFloodWait: (info) => floodEvents.push(info) },
    )
    const middleware = createRateLimitMiddleware(limiter)

    // 1. FLOOD_WAIT_50 + 2s buffer = 52s > maxFloodWaitSeconds (30s):
    // Returns immediately with ZERO sleep, ZERO cooldown, ZERO stats, ZERO listener call, and unchanged AIMD rate
    const hugeFloodErr = { _: 'mt_rpc_error', errorCode: 420, errorMessage: 'FLOOD_WAIT_50' }
    const nextHuge = vi.fn().mockResolvedValue(hugeFloodErr)
    const resHuge = await clock.runUntilSettled(
      middleware(makeRpcContext({ _: 'messages.getHistory' }), nextHuge),
    )
    expect(resHuge).toBe(hugeFloodErr)
    expect(nextHuge).toHaveBeenCalledTimes(1)
    expect(clock.sleeps).toEqual([])
    expect(floodEvents).toEqual([])
    expect(limiter.getStats().floodWaitsCount).toBe(0)
    expect(limiter.getStats().floodWaitTotalSeconds).toBe(0)
    expect(formatRateSpec(limiter.getEffectiveSpec('history'))).toBe('12/30s')

    // Next history acquire at t=0 must NOT block on a phantom 52s cooldown!
    await clock.runUntilSettled(limiter.acquire('history'))
    expect(clock.now()).toBe(0)

    // 2. floodSleepThreshold: 0 and finite floodSleepThreshold (5000ms) both fail fast with zero side effects
    const zeroThresholdErr = { _: 'mt_rpc_error', errorCode: 420, errorMessage: 'FLOOD_WAIT_3' }
    const nextZero = vi.fn().mockResolvedValue(zeroThresholdErr)
    const resZero = await clock.runUntilSettled(
      middleware(
        makeRpcContext({ _: 'upload.getFile' }, { floodSleepThreshold: 0 }),
        nextZero,
      ),
    )
    expect(resZero).toBe(zeroThresholdErr)
    expect(nextZero).toHaveBeenCalledTimes(1)
    expect(clock.sleeps).toEqual([])
    expect(floodEvents).toEqual([])

    const finiteThresholdErr = { _: 'mt_rpc_error', errorCode: 420, errorMessage: 'FLOOD_WAIT_4' }
    const nextFinite = vi.fn().mockResolvedValue(finiteThresholdErr)
    // 4s + 2s = 6000ms > 5000ms threshold -> returns immediately without sleep/cooldown/stats
    const resFinite = await clock.runUntilSettled(
      middleware(
        makeRpcContext({ _: 'upload.getFile' }, { floodSleepThreshold: 5_000 }),
        nextFinite,
      ),
    )
    expect(resFinite).toBe(finiteThresholdErr)
    expect(nextFinite).toHaveBeenCalledTimes(1)
    expect(clock.sleeps).toEqual([])
    expect(floodEvents).toEqual([])
    expect(limiter.getStats().floodWaitsCount).toBe(0)

    // Within finite threshold: FLOOD_WAIT_2 + 2s = 4000ms <= 5000ms -> sleeps & retries cleanly
    let withinCalls = 0
    const nextWithin = vi.fn(async () => {
      withinCalls++
      return withinCalls === 1
        ? { _: 'mt_rpc_error', errorCode: 420, errorMessage: 'FLOOD_WAIT_2' }
        : { _: 'upload.file' }
    })
    const resWithin = await clock.runUntilSettled(
      middleware(
        makeRpcContext({ _: 'upload.getFile' }, { floodSleepThreshold: 5_000 }),
        nextWithin,
      ),
    )
    expect(resWithin).toEqual({ _: 'upload.file' })
    expect(nextWithin).toHaveBeenCalledTimes(2)
    expect(clock.sleeps).toContain(4_000)

    // 3. Handshake call (auth.sendCode) hitting FLOOD_WAIT sleeps & retries WITHOUT mutating metadata bucket
    const handshakeClock = new VirtualClock(0)
    const handshakeEvents: FloodWaitEventInfo[] = []
    const handshakeLimiter = new TelegramRateLimiter(
      { preset: 'safe', adaptive: true, floodWaitBufferSeconds: 2 },
      { clock: handshakeClock, onFloodWait: (info) => handshakeEvents.push(info) },
    )
    const handshakeMw = createRateLimitMiddleware(handshakeLimiter)
    let hsCalls = 0
    const hsRes = await handshakeClock.runUntilSettled(
      handshakeMw(
        makeRpcContext({ _: 'auth.sendCode' }),
        vi.fn(async () => {
          hsCalls++
          return hsCalls === 1
            ? { _: 'mt_rpc_error', errorCode: 420, errorMessage: 'FLOOD_WAIT_2' }
            : { _: 'auth.sentCode' }
        }),
      ),
    )
    expect(hsRes).toEqual({ _: 'auth.sentCode' })
    expect(handshakeEvents).toEqual([])
    expect(handshakeLimiter.getStats().floodWaitsCount).toBe(0)
    expect(formatRateSpec(handshakeLimiter.getEffectiveSpec('metadata'))).toBe('20/10s')

    // 4. Exhausting maxFloodRetries (= 2) stops after 3 total calls (initial + 2 retries),
    // and final attempt returns without setting a trailing cooldown or counting a 3rd wait
    const retryClock = new VirtualClock(0)
    const retryLimiter = new TelegramRateLimiter(
      { preset: 'safe', floodWaitBufferSeconds: 2, maxFloodRetries: 2 },
      { clock: retryClock },
    )
    const retryMw = createRateLimitMiddleware(retryLimiter)
    const alwaysFlood = { _: 'mt_rpc_error', errorCode: 420, errorMessage: 'FLOOD_WAIT_1' }
    const nextAlways = vi.fn().mockResolvedValue(alwaysFlood)
    const resExhausted = await retryClock.runUntilSettled(
      retryMw(makeRpcContext({ _: 'contacts.resolveUsername' }), nextAlways),
    )
    expect(resExhausted).toBe(alwaysFlood)
    expect(nextAlways).toHaveBeenCalledTimes(3)
    expect(retryLimiter.getStats().floodWaitsCount).toBe(2)
  })

  it('isolates SLOWMODE_WAIT_ per-call without setting global bucket cooldown or reducing AIMD scaleFactor', async () => {
    const clock = new VirtualClock(0)
    const floodEvents: FloodWaitEventInfo[] = []
    const limiter = new TelegramRateLimiter(
      { preset: 'safe', adaptive: true, floodWaitBufferSeconds: 2 },
      { clock, onFloodWait: (info) => floodEvents.push(info) },
    )
    const middleware = createRateLimitMiddleware(limiter)

    let slowCalls = 0
    const slowPromise = middleware(
      makeRpcContext({ _: 'messages.getHistory' }),
      vi.fn(async () => {
        slowCalls++
        if (slowCalls === 1) {
          return { _: 'mt_rpc_error', errorCode: 420, errorMessage: 'SLOWMODE_WAIT_15' }
        }
        return { _: 'messages.messages', ok: true }
      }),
    )

    // Let slowPromise hit SLOWMODE_WAIT_15 and enter its 17s per-call sleep
    await flushMicrotasks()
    expect(clock.sleeps).toEqual([17_000])
    expect(clock.now()).toBe(0)

    // Meanwhile another history request acquires immediately at t=0 (burst=2, NO global cooldown!)
    await clock.runUntilSettled(limiter.acquire('history'))
    expect(clock.now()).toBe(0)

    // Complete slowPromise after its 17s per-call sleep
    const res = await clock.runUntilSettled(slowPromise)
    expect(res).toEqual({ _: 'messages.messages', ok: true })
    expect(slowCalls).toBe(2)

    // Global AIMD rate, stats, and floodWaitListener remain completely unaffected
    expect(formatRateSpec(limiter.getEffectiveSpec('history'))).toBe('12/30s')
    expect(limiter.getStats().floodWaitsCount).toBe(0)
    expect(floodEvents).toEqual([])
  })
})

describe('rate-limits config persistence & precedence', () => {
  it('supports saveRateLimits, readSavedRateLimits, resetSavedRateLimits, and CLI > env > saved > safe defaults precedence', async () => {
    const configRoot = path.join(tempDir, 'tg-config')
    process.env.TG_EXPORT_CONFIG_DIR = configRoot

    // Initial state: no saved file -> safe defaults
    expect(await readSavedRateLimits('default')).toBeNull()
    expect(await resetSavedRateLimits('default')).toBe(false)
    expect(await loadRateLimitConfig({ profile: 'default' })).toEqual(DEFAULT_RATE_LIMIT_CONFIG)

    // Save custom profile rate limits
    await saveRateLimits(
      {
        preset: 'balanced',
        adaptive: false,
        floodWaitBufferSeconds: 4,
        maxFloodWaitSeconds: 180,
        minDelayMs: 1200,
        buckets: {
          history: parseRateSpec('16/30s'),
          media: parseRateSpec('10/s'),
          resolve: null,
        },
      },
      'default',
    )

    const paths = getProfilePaths('default')
    const stat = await fs.stat(paths.rateLimitsFile)
    expect(stat.mode & 0o777).toBe(0o600)

    const saved = await readSavedRateLimits('default')
    expect(saved).toMatchObject({
      preset: 'balanced',
      adaptive: false,
      floodWaitBufferSeconds: 4,
      maxFloodWaitSeconds: 180,
      minDelayMs: 1200,
    })
    expect(saved?.buckets?.history?.maxRequests).toBe(16)
    expect(saved?.buckets?.media?.maxRequests).toBe(10)
    expect(saved?.buckets?.resolve).toBeNull()

    // Profile isolation: 'other' still gets defaults
    expect(await readSavedRateLimits('other')).toBeNull()
    expect((await loadRateLimitConfig({ profile: 'other' })).preset).toBe('safe')

    // Saved overrides safe defaults
    const fromSaved = await loadRateLimitConfig({ profile: 'default' })
    expect(fromSaved.preset).toBe('balanced')
    expect(fromSaved.adaptive).toBe(false)
    expect(fromSaved.floodWaitBufferSeconds).toBe(4)
    expect(fromSaved.maxFloodWaitSeconds).toBe(180)
    expect(fromSaved.minDelayMs).toBe(1200)
    expect(fromSaved.buckets.history?.maxRequests).toBe(16)
    expect(fromSaved.buckets.media?.maxRequests).toBe(10)
    expect(fromSaved.buckets.resolve).toBeNull()

    // Env overrides saved while preserving non-overridden saved fields
    process.env.TG_RATE_PRESET = 'fast'
    process.env.TG_HISTORY_RATE = '24/30s'
    process.env.TG_FLOOD_WAIT_BUFFER = '3'
    process.env.TG_ADAPTIVE_RATE_LIMIT = 'true'
    process.env.TG_MIN_DELAY_MS = 'none'

    const envOnly = loadEnvRateLimitOverrides()
    expect(envOnly.preset).toBe('fast')
    expect(envOnly.adaptive).toBe(true)
    expect(envOnly.minDelayMs).toBeNull()

    const fromEnv = await loadRateLimitConfig({ profile: 'default' })
    expect(fromEnv.preset).toBe('fast')
    expect(fromEnv.adaptive).toBe(true)
    expect(fromEnv.floodWaitBufferSeconds).toBe(3)
    expect(fromEnv.maxFloodWaitSeconds).toBe(180) // preserved from saved
    expect(fromEnv.minDelayMs).toBeNull() // cleared by env TG_MIN_DELAY_MS=none
    expect(fromEnv.buckets.history?.maxRequests).toBe(24) // overridden by env
    expect(fromEnv.buckets.media?.maxRequests).toBe(10) // preserved from saved
    expect(fromEnv.buckets.resolve).toBeNull() // preserved from saved

    // CLI overrides beat env and saved
    const fromCli = await loadRateLimitConfig({
      profile: 'default',
      overrides: {
        preset: 'safe',
        adaptive: false,
        maxFloodWaitSeconds: 90,
        minDelayMs: 2500,
        buckets: {
          history: parseRateSpec('10/30s'),
          comments: parseRateSpec('6/30s'),
        },
      },
    })
    expect(fromCli.preset).toBe('safe')
    expect(fromCli.adaptive).toBe(false)
    expect(fromCli.floodWaitBufferSeconds).toBe(3) // preserved from env
    expect(fromCli.maxFloodWaitSeconds).toBe(90) // overridden by CLI
    expect(fromCli.minDelayMs).toBe(2500) // overridden by CLI
    expect(fromCli.buckets.history?.maxRequests).toBe(10) // overridden by CLI
    expect(fromCli.buckets.comments?.maxRequests).toBe(6) // added by CLI
    expect(fromCli.buckets.media?.maxRequests).toBe(10) // preserved from saved

    // Corrupt saved file gracefully returns null instead of crashing
    await fs.writeFile(paths.rateLimitsFile, '{invalid-json', 'utf8')
    expect(await readSavedRateLimits('default')).toBeNull()

    // Reset removes saved file and returns true, then false on second reset
    expect(await resetSavedRateLimits('default')).toBe(true)
    expect(await resetSavedRateLimits('default')).toBe(false)
    await expect(fs.access(paths.rateLimitsFile)).rejects.toThrow()
  })

  it('wires rateLimiter onto TelegramClient via createTelegramClient and cleans up in destroyClientSafely', async () => {
    process.env.TG_EXPORT_CONFIG_DIR = path.join(tempDir, 'client-config')
    const limiter = new TelegramRateLimiter({ preset: 'safe' })

    const client = await createTelegramClient({
      credentials: {
        apiId: 123456,
        apiHash: '0123456789abcdef0123456789abcdef',
      },
      profile: 'client_test',
      rateLimiter: limiter,
    })

    try {
      expect(getClientRateLimiter(client)).toBe(limiter)

      // Also verify openTakeoutSession propagates the registered rateLimiter onto wrappedClient
      const fakeTakeout = {
        createProxy: () => client._client,
        finish: vi.fn().mockResolvedValue(undefined),
      }
      vi.spyOn(client, 'initTakeoutSession').mockResolvedValue(fakeTakeout as never)

      const handle = await openTakeoutSession(client, { enabled: true })
      expect(handle.active).toBe(true)
      expect(handle.client).not.toBe(client)
      expect(getClientRateLimiter(handle.client)).toBe(limiter)
      await handle.finish(true)
      expect(fakeTakeout.finish).toHaveBeenCalledWith(true)
    } finally {
      await destroyClientSafely(client)
    }
    expect(getClientRateLimiter(client)).toBeUndefined()

    // Direct registerClientRateLimiter helper works for arbitrary client objects
    const dummyClient = {} as Parameters<typeof registerClientRateLimiter>[0]
    registerClientRateLimiter(dummyClient, limiter)
    expect(getClientRateLimiter(dummyClient)).toBe(limiter)
  })
})

describe('withFloodWaitRetry', () => {
  it('applies default floodWaitBufferSeconds=2, custom buffer, maxFloodWaitSeconds rejection, and rateLimiter integration', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    // 1. Default buffer = 2s: FLOOD_WAIT_3 -> 5s wait
    let attempts = 0
    const seenWaits: Array<{ seconds: number; attempt: number }> = []
    const p1 = withFloodWaitRetry(
      async () => {
        attempts++
        if (attempts === 1) throw new tl.RpcError(420, 'FLOOD_WAIT_3')
        return 'ok-default'
      },
      {
        onFloodWait: (seconds, attempt) => seenWaits.push({ seconds, attempt }),
      },
    )
    await flushMicrotasks()
    expect(seenWaits).toEqual([{ seconds: 5, attempt: 1 }])
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(p1).resolves.toBe('ok-default')

    // 2. Custom floodWaitBufferSeconds = 5: FLOOD_WAIT_3 -> 8s wait
    let attempts2 = 0
    const seenWaits2: number[] = []
    const p2 = withFloodWaitRetry(
      async () => {
        attempts2++
        if (attempts2 === 1) throw new tl.RpcError(420, 'FLOOD_WAIT_3')
        return 'ok-custom'
      },
      {
        floodWaitBufferSeconds: 5,
        onFloodWait: (seconds) => seenWaits2.push(seconds),
      },
    )
    await flushMicrotasks()
    expect(seenWaits2).toEqual([8])
    await vi.advanceTimersByTimeAsync(8_000)
    await expect(p2).resolves.toBe('ok-custom')

    // 3. Rejects immediately without sleeping when waitSeconds > maxFloodWaitSeconds
    const onFloodWaitCap = vi.fn()
    await expect(
      withFloodWaitRetry(
        async () => {
          throw new tl.RpcError(420, 'FLOOD_WAIT_20')
        },
        {
          floodWaitBufferSeconds: 2,
          maxFloodWaitSeconds: 15,
          onFloodWait: onFloodWaitCap,
        },
      ),
    ).rejects.toThrow(/exceeds maximum allowed wait of 15s/)
    expect(onFloodWaitCap).not.toHaveBeenCalled()

    // 4. rateLimiter integration: inherits buffer & maxFloodWaitSeconds, records flood wait & adapts rate
    const clock = new VirtualClock(0)
    const rlEvents: FloodWaitEventInfo[] = []
    const limiter = new TelegramRateLimiter(
      {
        preset: 'safe',
        adaptive: true,
        floodWaitBufferSeconds: 3,
        maxFloodWaitSeconds: 20,
      },
      { clock, onFloodWait: (info) => rlEvents.push(info) },
    )

    let attempts3 = 0
    const p3 = withFloodWaitRetry(
      async () => {
        attempts3++
        if (attempts3 === 1) throw new tl.RpcError(420, 'FLOOD_WAIT_4')
        return 'ok-rl'
      },
      {
        rateLimiter: limiter,
        bucket: 'history',
        isTakeout: false,
      },
    )
    await flushMicrotasks()
    // 4s + 3s buffer from limiter.config = 7s
    expect(rlEvents).toHaveLength(1)
    expect(rlEvents[0]?.waitSeconds).toBe(7)
    expect(rlEvents[0]?.bucket).toBe('history')
    expect(formatRateSpec(limiter.getEffectiveSpec('history'))).toBe('8/30s')
    await vi.advanceTimersByTimeAsync(7_000)
    await expect(p3).resolves.toBe('ok-rl')

    // Rejects when exceeding rateLimiter.config.maxFloodWaitSeconds (20s) without mutating stats
    const waitsBeforeCap = limiter.getStats().floodWaitsCount
    await expect(
      withFloodWaitRetry(
        async () => {
          throw new tl.RpcError(420, 'FLOOD_WAIT_18')
        },
        { rateLimiter: limiter, bucket: 'history' },
      ),
    ).rejects.toThrow(/exceeds maximum allowed wait of 20s/)
    expect(limiter.getStats().floodWaitsCount).toBe(waitsBeforeCap)
  })

  it('fails fast on escaped FLOOD_WAIT when middlewareHandledFloodWait=true while still retrying transient errors', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const limiter = new TelegramRateLimiter({
      preset: 'safe',
      floodWaitBufferSeconds: 2,
      maxFloodWaitSeconds: 30,
    })

    // 1. Escaped FLOOD_WAIT_50 (> 30s cap): single call, zero sleep, descriptive cap error
    const onFloodWait = vi.fn()
    const fnHuge = vi.fn(async () => {
      throw new tl.RpcError(420, 'FLOOD_WAIT_50')
    })
    await expect(
      withFloodWaitRetry(fnHuge, {
        rateLimiter: limiter,
        bucket: 'history',
        middlewareHandledFloodWait: true,
        onFloodWait,
      }),
    ).rejects.toThrow(/exceeds maximum allowed wait of 30s/)
    expect(fnHuge).toHaveBeenCalledTimes(1)
    expect(onFloodWait).not.toHaveBeenCalled()

    // 2. Escaped FLOOD_WAIT_5 (e.g. middleware already exhausted maxFloodRetries):
    // fails fast without re-sleeping or re-retrying (no 6x9 retry amplification)
    const rpcErr = new tl.RpcError(420, 'FLOOD_WAIT_5')
    const fnExhausted = vi.fn(async () => {
      throw rpcErr
    })
    await expect(
      withFloodWaitRetry(fnExhausted, {
        rateLimiter: limiter,
        bucket: 'history',
        middlewareHandledFloodWait: true,
        onFloodWait,
      }),
    ).rejects.toBe(rpcErr)
    expect(fnExhausted).toHaveBeenCalledTimes(1)
    expect(onFloodWait).not.toHaveBeenCalled()

    // 3. Transient errors STILL retry normally when middlewareHandledFloodWait=true
    let transientCalls = 0
    const pTransient = withFloodWaitRetry(
      async () => {
        transientCalls++
        if (transientCalls === 1) {
          throw new tl.RpcError(500, 'Timeout')
        }
        return 'recovered-transient'
      },
      {
        rateLimiter: limiter,
        bucket: 'history',
        middlewareHandledFloodWait: true,
      },
    )
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(pTransient).resolves.toBe('recovered-transient')
    expect(transientCalls).toBe(2)
  })
})

describe('CliProgressReporter', () => {
  it('TTY mode: 10 consecutive flood_wait events emit zero newline spam lines, render clean in-place countdowns, and show summary + --takeout tip when >= 10,000 msgs without takeout', () => {
    vi.useFakeTimers()

    const mock = createMockStream(true, 120)
    const reporter = new CliProgressReporter({ stream: mock.stream, isTTY: true })

    reporter.handleEvent({
      type: 'rate_limit_info',
      summary: 'safe (history 12/30s, comments 12/30s, members 8/30s, media 8/s, adaptive)',
      isTakeout: false,
    })
    // Second rate_limit_info should not duplicate
    reporter.handleEvent({
      type: 'rate_limit_info',
      summary: 'safe (history 12/30s, comments 12/30s, members 8/30s, media 8/s, adaptive)',
      isTakeout: false,
    })
    expect(mock.output().match(/Rate limits:/g)?.length).toBe(1)

    reporter.handleEvent({
      type: 'group_start',
      groupIndex: 0,
      groupTotal: 1,
      group: makeDiscoveredChat(),
      outputDir: '/tmp/out',
    })
    reporter.handleEvent({ type: 'phase', chatId: -1001234567, phase: 'messages' })
    reporter.handleEvent({
      type: 'messages_progress',
      chatId: -1001234567,
      fetchedCount: 1_200,
      migratedCount: 0,
      currentDate: '2025-05-01T12:00:00Z',
    })

    // Start observing ONLY flood_wait output
    mock.clear()

    for (let i = 0; i < 10; i++) {
      reporter.handleEvent({
        type: 'flood_wait',
        chatId: -1001234567,
        seconds: 3,
        reason: 'Telegram rate limit (messages.getHistory)',
        bucket: 'history',
        method: 'messages.getHistory',
        adaptedRateSummary: '8/30s',
        isTakeout: false,
      })
      // Advance through countdown ticks (3s -> 2s -> 1s -> resuming...)
      vi.advanceTimersByTime(3_000)
    }

    const floodOutput = mock.output()
    // ZERO permanent newline spam lines across all 10 flood_wait events and countdown ticks!
    expect(floodOutput).not.toContain('\n')
    expect(floodOutput).toContain('\r')
    expect(floodOutput).toContain('rate-limit wait 3s (auto-pacing: 8/30s)')
    expect(floodOutput).toContain('rate-limit wait 2s (auto-pacing: 8/30s)')
    expect(floodOutput).toContain('rate-limit wait 1s (auto-pacing: 8/30s)')
    expect(floodOutput).toContain('resuming...')

    // Start a fresh flood_wait timer and verify group_complete stops it cleanly
    mock.clear()
    reporter.handleEvent({
      type: 'flood_wait',
      chatId: -1001234567,
      seconds: 10,
      reason: 'Telegram rate limit (messages.getHistory)',
      bucket: 'history',
      method: 'messages.getHistory',
      adaptedRateSummary: '8/30s',
      isTakeout: false,
    })

    const resultLargeNoTakeout = makeExportGroupResult({
      totalMessages: 12_500,
      useTakeout: false,
      floodWaitsCount: 11,
      floodWaitTotalSeconds: 40,
    })

    reporter.handleEvent({
      type: 'group_complete',
      groupIndex: 0,
      groupTotal: 1,
      chat: resultLargeNoTakeout.chat,
      outputDir: resultLargeNoTakeout.outputDir,
      stats: resultLargeNoTakeout.stats,
      interrupted: false,
    })

    const completeOut = mock.output()
    expect(completeOut).toContain('Completed in 42s')
    expect(completeOut).toContain('11 rate-limit wait(s) (40s)')

    // Ensure stopped floodWaitTimer emits nothing more when timers advance
    mock.clear()
    vi.advanceTimersByTime(15_000)
    expect(mock.chunks).toEqual([])

    // printSummary shows rate limit line + --takeout tip when totalMessages >= 10,000 without takeout
    reporter.printSummary([resultLargeNoTakeout])
    const summaryOut = mock.output()
    expect(summaryOut).toContain('Export Summary')
    expect(summaryOut).toContain('Rate limits: 11 wait(s), 40s total (auto-paced to history: 8/30s)')
    expect(summaryOut).toContain('Tip: For large chats, pass --takeout')

    // No --takeout tip when takeout IS active
    const mockTakeout = createMockStream(true, 120)
    const reporterTakeout = new CliProgressReporter({ stream: mockTakeout.stream, isTTY: true })
    reporterTakeout.printSummary([
      makeExportGroupResult({
        totalMessages: 15_000,
        useTakeout: true,
        floodWaitsCount: 2,
        floodWaitTotalSeconds: 10,
      }),
    ])
    expect(mockTakeout.output()).toContain('Rate limits: 2 wait(s), 10s total')
    expect(mockTakeout.output()).not.toContain('pass --takeout')

    // No --takeout tip when totalMessages < 10,000
    const mockSmall = createMockStream(true, 120)
    const reporterSmall = new CliProgressReporter({ stream: mockSmall.stream, isTTY: true })
    reporterSmall.printSummary([
      makeExportGroupResult({
        totalMessages: 9_999,
        useTakeout: false,
        floodWaitsCount: 2,
        floodWaitTotalSeconds: 10,
      }),
    ])
    expect(mockSmall.output()).toContain('Rate limits: 2 wait(s), 10s total')
    expect(mockSmall.output()).not.toContain('pass --takeout')

    reporter.dispose()
    reporterTakeout.dispose()
    reporterSmall.dispose()
  })

  it('TTY mode: immediately clears active flood-wait text on messages_progress within 80ms throttle window and supports clearActiveWait()', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2025-06-01T00:00:00.000Z'))

    const mock = createMockStream(true, 120)
    const reporter = new CliProgressReporter({ stream: mock.stream, isTTY: true })

    reporter.handleEvent({
      type: 'group_start',
      groupIndex: 0,
      groupTotal: 1,
      group: makeDiscoveredChat(),
      outputDir: '/tmp/out',
    })
    reporter.handleEvent({ type: 'phase', chatId: -1001234567, phase: 'messages' })
    reporter.handleEvent({
      type: 'messages_progress',
      chatId: -1001234567,
      fetchedCount: 100,
      migratedCount: 0,
    })

    // 10ms later (well inside 80ms throttle window): flood_wait starts active countdown
    vi.advanceTimersByTime(10)
    reporter.handleEvent({
      type: 'flood_wait',
      chatId: -1001234567,
      seconds: 5,
      reason: 'Telegram rate limit (messages.getHistory)',
      bucket: 'history',
      adaptedRateSummary: '8/30s',
    })

    // 10ms later (only 20ms after lastTtyRenderAt!): messages_progress must force-render & clear wait text immediately
    vi.advanceTimersByTime(10)
    mock.clear()
    reporter.handleEvent({
      type: 'messages_progress',
      chatId: -1001234567,
      fetchedCount: 200,
      migratedCount: 0,
    })

    const immediateOut = mock.output()
    expect(immediateOut).toContain('200 msgs')
    expect(immediateOut).not.toContain('rate-limit wait')

    // Timer was stopped; advancing time writes nothing
    mock.clear()
    vi.advanceTimersByTime(6_000)
    expect(mock.chunks).toEqual([])

    // Verify clearActiveWait() stops timer and blanks the status line cleanly
    reporter.handleEvent({
      type: 'flood_wait',
      chatId: -1001234567,
      seconds: 8,
      reason: 'Telegram rate limit (messages.getDialogs)',
    })
    mock.clear()
    reporter.clearActiveWait()
    expect(mock.output()).toMatch(/^\r +\r$/)

    // Subsequent timer ticks write nothing
    mock.clear()
    vi.advanceTimersByTime(10_000)
    expect(mock.chunks).toEqual([])

    // Non-adapted flood_wait did NOT clobber the previously recorded bucket-prefixed adapted summary
    reporter.printSummary([
      makeExportGroupResult({
        totalMessages: 500,
        useTakeout: false,
        floodWaitsCount: 2,
        floodWaitTotalSeconds: 13,
      }),
    ])
    expect(mock.output()).toContain('(auto-paced to history: 8/30s)')
  })

  it('Non-TTY mode: coalesces duplicate concurrent flood_wait events within 2s and logs later/longer waits', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2025-06-01T00:00:00.000Z'))

    const mock = createMockStream(false)
    const reporter = new CliProgressReporter({ stream: mock.stream, isTTY: false })

    // Initial flood wait at t=0
    reporter.handleEvent({
      type: 'flood_wait',
      seconds: 10,
      reason: 'Telegram rate limit (messages.getHistory)',
      adaptedRateSummary: '8/30s',
    })

    // 3 duplicate concurrent events within 2s -> all coalesced
    vi.advanceTimersByTime(500)
    reporter.handleEvent({
      type: 'flood_wait',
      seconds: 10,
      reason: 'Telegram rate limit (messages.getHistory)',
    })
    vi.advanceTimersByTime(700) // t=1200ms
    reporter.handleEvent({
      type: 'flood_wait',
      seconds: 9,
      reason: 'Telegram rate limit (messages.getHistory)',
    })
    vi.advanceTimersByTime(700) // t=1900ms
    reporter.handleEvent({
      type: 'flood_wait',
      seconds: 8,
      reason: 'Telegram rate limit (messages.getHistory)',
    })

    const linesAfterCoalesce = mock
      .output()
      .split('\n')
      .filter((line) => line.includes('[rate-limit]'))
    expect(linesAfterCoalesce).toHaveLength(1)
    expect(linesAfterCoalesce[0]).toContain('Waiting 10s')
    expect(linesAfterCoalesce[0]).toContain('(auto-pacing: 8/30s)')

    // After > 2s (t=2500ms), a new flood_wait event IS logged
    vi.advanceTimersByTime(600)
    reporter.handleEvent({
      type: 'flood_wait',
      seconds: 12,
      reason: 'Telegram rate limit (upload.getFile)',
    })

    const linesAfterWindow = mock
      .output()
      .split('\n')
      .filter((line) => line.includes('[rate-limit]'))
    expect(linesAfterWindow).toHaveLength(2)
    expect(linesAfterWindow[1]).toContain('Waiting 12s')
  })
})

describe('built CLI smoke tests (rate-limits & export flags)', () => {
  const cliPath = path.resolve('dist/cli.js')

  function cliEnv(configDir: string): NodeJS.ProcessEnv {
    const clean: NodeJS.ProcessEnv = { ...process.env }
    for (const key of RATE_LIMIT_ENV_KEYS) {
      delete clean[key]
    }
    clean.TG_EXPORT_CONFIG_DIR = configDir
    return clean
  }

  it('prints rate-limits help via `node dist/cli.js rate-limits --help`', async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [cliPath, 'rate-limits', '--help'],
      { env: cliEnv(tempDir) },
    )
    expect(stdout).toContain('--preset')
    expect(stdout).toContain('--history-rate')
    expect(stdout).toContain('--media-rate')
    expect(stdout).toContain('--members-rate')
    expect(stdout).toContain('--comments-rate')
    expect(stdout).toContain('--metadata-rate')
    expect(stdout).toContain('--resolve-rate')
    expect(stdout).toContain('--min-delay')
    expect(stdout).toContain('--flood-wait-buffer')
    expect(stdout).toContain('--max-flood-wait')
    expect(stdout).toContain('--adaptive')
    expect(stdout).toContain('--no-adaptive')
    expect(stdout).toContain('--reset')
    expect(stdout).toContain('--json')
  })

  it('prints default JSON without writing config file via `node dist/cli.js rate-limits --json`', async () => {
    const configDir = path.join(tempDir, 'cli-cfg-default')
    const env = cliEnv(configDir)

    const initial = await execFileAsync(
      process.execPath,
      [cliPath, 'rate-limits', '--json'],
      { env },
    )
    const initialJson = JSON.parse(initial.stdout) as {
      hasSavedConfig: boolean
      configFile: string
      config: {
        preset: string
        adaptive: boolean
        floodWaitBufferSeconds: number
        maxFloodWaitSeconds: number
      }
      effective: {
        normal: Record<string, string>
        takeout: Record<string, string>
      }
    }
    expect(initialJson.hasSavedConfig).toBe(false)
    expect(initialJson.config.preset).toBe('safe')
    expect(initialJson.config.adaptive).toBe(true)
    expect(initialJson.config.floodWaitBufferSeconds).toBe(2)
    expect(initialJson.config.maxFloodWaitSeconds).toBe(300)
    expect(initialJson.effective.normal.history).toBe('12/30s')
    expect(initialJson.effective.takeout.history).toBe('90/30s')
    await expect(fs.access(initialJson.configFile)).rejects.toThrow()
  })

  it(
    'saves `--preset balanced --history-rate 16/30s`, preserves `--no-adaptive`, and resets via `--reset`',
    async () => {
      const configDir = path.join(tempDir, 'cli-cfg-lifecycle')
      const env = cliEnv(configDir)

      // 1. Save balanced preset + custom history rate (table output)
      const savedRun = await execFileAsync(
        process.execPath,
        [cliPath, 'rate-limits', '--preset', 'balanced', '--history-rate', '16/30s'],
        { env },
      )
      expect(savedRun.stdout).toContain('Saved rate limits')
      expect(savedRun.stdout).toContain('balanced')
      expect(savedRun.stdout).toContain('16/30s')

      // 2. Save --no-adaptive and confirm JSON shows both saved balanced/history and adaptive=false
      const afterNoAdaptive = await execFileAsync(
        process.execPath,
        [cliPath, 'rate-limits', '--no-adaptive', '--json'],
        { env },
      )
      const afterNoAdaptiveJson = JSON.parse(afterNoAdaptive.stdout) as {
        hasSavedConfig: boolean
        config: { preset: string; adaptive: boolean }
        sources: { preset: string; adaptive: string; buckets: Record<string, string> }
        effective: { normal: Record<string, string> }
      }
      expect(afterNoAdaptiveJson.hasSavedConfig).toBe(true)
      expect(afterNoAdaptiveJson.config.preset).toBe('balanced')
      expect(afterNoAdaptiveJson.config.adaptive).toBe(false)
      expect(afterNoAdaptiveJson.sources.preset).toBe('saved')
      expect(afterNoAdaptiveJson.sources.adaptive).toBe('saved')
      expect(afterNoAdaptiveJson.sources.buckets.history).toBe('saved')
      expect(afterNoAdaptiveJson.effective.normal.history).toBe('16/30s')
      expect(afterNoAdaptiveJson.effective.normal.media).toBe('12/s')

      // 3. Plain `rate-limits --json` must NOT clobber saved `adaptive: false`
      const inspectAfter = await execFileAsync(
        process.execPath,
        [cliPath, 'rate-limits', '--json'],
        { env },
      )
      const inspectAfterJson = JSON.parse(inspectAfter.stdout) as {
        config: { adaptive: boolean; preset: string }
        sources: { adaptive: string }
      }
      expect(inspectAfterJson.config.adaptive).toBe(false)
      expect(inspectAfterJson.sources.adaptive).toBe('saved')
      expect(inspectAfterJson.config.preset).toBe('balanced')

      // 4. Reset back to defaults
      const resetRun = await execFileAsync(
        process.execPath,
        [cliPath, 'rate-limits', '--reset'],
        { env },
      )
      expect(resetRun.stdout).toContain('Reset saved rate limits')
      expect(resetRun.stdout).toContain('safe (default)')
      expect(resetRun.stdout).toContain('12/30s')

      const afterReset = await execFileAsync(
        process.execPath,
        [cliPath, 'rate-limits', '--json'],
        { env },
      )
      const afterResetJson = JSON.parse(afterReset.stdout) as {
        hasSavedConfig: boolean
        config: { preset: string; adaptive: boolean }
        effective: { normal: Record<string, string> }
      }
      expect(afterResetJson.hasSavedConfig).toBe(false)
      expect(afterResetJson.config.preset).toBe('safe')
      expect(afterResetJson.config.adaptive).toBe(true)
      expect(afterResetJson.effective.normal.history).toBe('12/30s')
    },
    15_000,
  )

  it('includes all rate-limit flags in `node dist/cli.js export --help`', async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [cliPath, 'export', '--help'],
      { env: cliEnv(tempDir) },
    )
    expect(stdout).toContain('--rate-preset')
    expect(stdout).toContain('--history-rate')
    expect(stdout).toContain('--media-rate')
    expect(stdout).toContain('--min-delay')
    expect(stdout).toContain('--flood-wait-buffer')
    expect(stdout).toContain('--max-flood-wait')
    expect(stdout).toContain('--no-adaptive-rate-limit')
  })
})
