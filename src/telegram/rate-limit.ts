import type { RpcCallMiddleware, RpcCallMiddlewareContext } from '@mtcute/node'
import {
  ALL_RATE_LIMIT_BUCKETS,
  type RateLimitBucketName,
  type RateLimitBucketSpec,
  type RateLimitConfig,
  type RateLimitPreset,
} from '../export/schema.js'
import { sleepWithAbort } from './errors.js'

export interface RateLimitPresetBuckets {
  normal: Record<RateLimitBucketName, RateLimitBucketSpec | null>
  takeout: Record<RateLimitBucketName, RateLimitBucketSpec | null>
}

export const RATE_LIMIT_PRESETS: Record<RateLimitPreset, RateLimitPresetBuckets> = {
  safe: {
    normal: {
      history: { maxRequests: 12, windowMs: 30_000, minIntervalMs: 2500, burst: 2 },
      comments: { maxRequests: 12, windowMs: 30_000, minIntervalMs: 2500, burst: 2 },
      members: { maxRequests: 8, windowMs: 30_000, minIntervalMs: 3750, burst: 1 },
      media: { maxRequests: 8, windowMs: 1_000, minIntervalMs: 125, burst: 8 },
      resolve: { maxRequests: 10, windowMs: 30_000, minIntervalMs: 3000, burst: 2 },
      metadata: { maxRequests: 20, windowMs: 10_000, minIntervalMs: 500, burst: 4 },
    },
    takeout: {
      history: { maxRequests: 90, windowMs: 30_000, minIntervalMs: 334, burst: 4 },
      comments: { maxRequests: 75, windowMs: 30_000, minIntervalMs: 400, burst: 4 },
      members: { maxRequests: 30, windowMs: 30_000, minIntervalMs: 1000, burst: 2 },
      media: { maxRequests: 16, windowMs: 1_000, minIntervalMs: 63, burst: 16 },
      resolve: { maxRequests: 20, windowMs: 30_000, minIntervalMs: 1500, burst: 3 },
      metadata: { maxRequests: 40, windowMs: 10_000, minIntervalMs: 250, burst: 6 },
    },
  },
  balanced: {
    normal: {
      history: { maxRequests: 18, windowMs: 30_000, minIntervalMs: 1667, burst: 3 },
      comments: { maxRequests: 18, windowMs: 30_000, minIntervalMs: 1667, burst: 3 },
      members: { maxRequests: 12, windowMs: 30_000, minIntervalMs: 2500, burst: 2 },
      media: { maxRequests: 12, windowMs: 1_000, minIntervalMs: 83, burst: 12 },
      resolve: { maxRequests: 15, windowMs: 30_000, minIntervalMs: 2000, burst: 2 },
      metadata: { maxRequests: 30, windowMs: 10_000, minIntervalMs: 333, burst: 5 },
    },
    takeout: {
      history: { maxRequests: 120, windowMs: 30_000, minIntervalMs: 250, burst: 6 },
      comments: { maxRequests: 90, windowMs: 30_000, minIntervalMs: 334, burst: 5 },
      members: { maxRequests: 45, windowMs: 30_000, minIntervalMs: 667, burst: 3 },
      media: { maxRequests: 24, windowMs: 1_000, minIntervalMs: 42, burst: 24 },
      resolve: { maxRequests: 25, windowMs: 30_000, minIntervalMs: 1200, burst: 3 },
      metadata: { maxRequests: 50, windowMs: 10_000, minIntervalMs: 200, burst: 8 },
    },
  },
  fast: {
    normal: {
      history: { maxRequests: 30, windowMs: 30_000, minIntervalMs: 1000, burst: 5 },
      comments: { maxRequests: 30, windowMs: 30_000, minIntervalMs: 1000, burst: 5 },
      members: { maxRequests: 20, windowMs: 30_000, minIntervalMs: 1500, burst: 3 },
      media: { maxRequests: 20, windowMs: 1_000, minIntervalMs: 50, burst: 20 },
      resolve: { maxRequests: 25, windowMs: 30_000, minIntervalMs: 1200, burst: 3 },
      metadata: { maxRequests: 50, windowMs: 10_000, minIntervalMs: 200, burst: 8 },
    },
    takeout: {
      history: { maxRequests: 180, windowMs: 30_000, minIntervalMs: 167, burst: 8 },
      comments: { maxRequests: 150, windowMs: 30_000, minIntervalMs: 200, burst: 6 },
      members: { maxRequests: 60, windowMs: 30_000, minIntervalMs: 500, burst: 4 },
      media: { maxRequests: 32, windowMs: 1_000, minIntervalMs: 31, burst: 32 },
      resolve: { maxRequests: 40, windowMs: 30_000, minIntervalMs: 750, burst: 4 },
      metadata: { maxRequests: 80, windowMs: 10_000, minIntervalMs: 125, burst: 10 },
    },
  },
  unlimited: {
    normal: {
      history: null,
      comments: null,
      members: null,
      media: null,
      resolve: null,
      metadata: null,
    },
    takeout: {
      history: null,
      comments: null,
      members: null,
      media: null,
      resolve: null,
      metadata: null,
    },
  },
}

export const DEFAULT_RATE_LIMIT_CONFIG: RateLimitConfig = {
  preset: 'safe',
  adaptive: true,
  floodWaitBufferSeconds: 2,
  maxFloodWaitSeconds: 300,
  maxFloodRetries: 8,
  minDelayMs: null,
  buckets: {},
}

export interface FloodWaitEventInfo {
  bucket: RateLimitBucketName
  method: string
  serverSeconds: number
  waitSeconds: number
  adaptedRateSummary?: string
  isTakeout: boolean
}

export interface RateLimiterClock {
  now(): number
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export interface RateLimiterOptions {
  clock?: RateLimiterClock
  onFloodWait?: (info: FloodWaitEventInfo) => void
}

export interface RateLimiterStats {
  requestsCount: number
  floodWaitsCount: number
  floodWaitTotalSeconds: number
}

const DEFAULT_CLOCK: RateLimiterClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => sleepWithAbort(ms, signal),
}

const VALID_PRESETS = new Set<RateLimitPreset>(['safe', 'balanced', 'fast', 'unlimited'])

const WRAPPER_METHODS = new Set<string>([
  'invokeWithTakeout',
  'invokeWithMessagesRange',
  'invokeWithoutUpdates',
  'invokeWithLayer',
  'invokeWithBusinessConnection',
  'invokeAfterMsg',
  'invokeAfterMsgs',
])

const HISTORY_METHODS = new Set<string>([
  'messages.getHistory',
  'messages.getSavedHistory',
  'messages.search',
  'messages.searchGlobal',
])

const COMMENTS_METHODS = new Set<string>([
  'messages.getReplies',
  'messages.getDiscussionMessage',
])

const MEMBERS_METHODS = new Set<string>(['channels.getParticipants'])

const MEDIA_METHODS = new Set<string>([
  'upload.getFile',
  'upload.getWebFile',
  'upload.getCdnFile',
])

const RESOLVE_METHODS = new Set<string>([
  'contacts.resolveUsername',
  'contacts.resolvePhone',
])

const MIN_ADAPTIVE_SCALE = 0.15
const AIMD_DECREASE_FACTOR = 0.7
const AIMD_RECOVERY_STREAK = 25
const AIMD_RECOVERY_STEP = 0.05

export function parseRatePreset(raw: string): RateLimitPreset {
  const normalized = raw.trim().toLowerCase()
  if (VALID_PRESETS.has(normalized as RateLimitPreset)) {
    return normalized as RateLimitPreset
  }
  throw new Error(
    `Invalid rate limit preset "${raw}". Valid presets: safe, balanced, fast, unlimited.`,
  )
}

function computeDefaultBurst(maxRequests: number, windowMs: number): number {
  if (maxRequests <= 1) return 1
  if (windowMs <= 2_000) {
    return Math.min(maxRequests, 16)
  }
  if (windowMs < 10_000) {
    return Math.min(maxRequests, Math.max(1, Math.min(8, Math.ceil(maxRequests / 4))))
  }
  return Math.min(maxRequests, Math.max(1, Math.min(6, Math.floor(maxRequests / 6) || 1)))
}

function specFromRps(rps: number): RateLimitBucketSpec {
  const minIntervalMs = Math.max(1, Math.ceil(1_000 / rps))
  if (rps < 1 / 30) {
    const windowMs = Math.ceil(1_000 / rps)
    return {
      maxRequests: 1,
      windowMs,
      minIntervalMs: windowMs,
      burst: 1,
    }
  }
  if (rps < 1) {
    return {
      maxRequests: Math.max(1, Math.round(rps * 30)),
      windowMs: 30_000,
      minIntervalMs,
      burst: 1,
    }
  }
  const isInteger = Math.abs(rps - Math.round(rps)) < 1e-9
  const windowMs = isInteger ? 1_000 : 10_000
  const maxRequests = isInteger
    ? Math.max(1, Math.round(rps))
    : Math.max(1, Math.round(rps * 10))
  const burst = Math.min(Math.max(1, Math.ceil(rps)), 16)
  return {
    maxRequests,
    windowMs,
    minIntervalMs,
    burst,
  }
}

export function parseRateSpec(raw: string): RateLimitBucketSpec | null {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error(
      'Invalid rate limit "". Expected a rate like "12/30s", "30/min", "8/s", "0.5", or "unlimited".',
    )
  }

  const lower = trimmed.toLowerCase()
  if (lower === 'unlimited' || lower === 'off' || lower === 'none' || lower === '0') {
    return null
  }

  const ratioMatch =
    /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)?\s*(ms|msec|millis|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)$/.exec(
      lower,
    )
  if (ratioMatch) {
    const count = Number(ratioMatch[1])
    const windowQty = ratioMatch[2] !== undefined ? Number(ratioMatch[2]) : 1
    const unit = ratioMatch[3] ?? ''

    if (!Number.isFinite(count) || count <= 0 || !Number.isFinite(windowQty) || windowQty <= 0) {
      throw new Error(
        `Invalid rate limit "${raw}". Count and window must be positive numbers (e.g. "12/30s", "30/min", "8/s").`,
      )
    }

    let unitMs: number
    if (unit === 'ms' || unit === 'msec' || unit.startsWith('milli')) {
      unitMs = 1
    } else if (unit.startsWith('s')) {
      unitMs = 1_000
    } else if (unit.startsWith('m')) {
      unitMs = 60_000
    } else {
      unitMs = 3_600_000
    }

    const windowMs = Math.round(windowQty * unitMs)
    if (!Number.isFinite(windowMs) || windowMs < 1) {
      throw new Error(
        `Invalid rate limit "${raw}". Window duration must be at least 1ms (e.g. "12/30s", "5/1000ms").`,
      )
    }

    if (Number.isInteger(count)) {
      const minIntervalMs = Math.max(1, Math.ceil(windowMs / count))
      return {
        maxRequests: count,
        windowMs,
        minIntervalMs,
        burst: computeDefaultBurst(count, windowMs),
      }
    }

    const rps = count / (windowMs / 1_000)
    if (!Number.isFinite(rps) || rps <= 0) {
      throw new Error(
        `Invalid rate limit "${raw}". Expected a rate like "12/30s", "30/min", "8/s", "0.5", or "unlimited".`,
      )
    }
    return specFromRps(rps)
  }

  if (/^\d+(?:\.\d+)?$/.test(lower)) {
    const rps = Number(lower)
    if (!Number.isFinite(rps) || rps < 0) {
      throw new Error(
        `Invalid rate limit "${raw}". Requests per second must be a positive number (e.g. "0.5", "2", "8") or "unlimited".`,
      )
    }
    if (rps === 0) {
      return null
    }
    return specFromRps(rps)
  }

  throw new Error(
    `Invalid rate limit "${raw}". Expected a rate like "12/30s", "30/min", "8/s", "0.5", or "unlimited".`,
  )
}

export function formatRateSpec(spec: RateLimitBucketSpec | null): string {
  if (!spec) return 'unlimited'
  if (spec.windowMs === 1_000) {
    return `${spec.maxRequests}/s`
  }
  if (spec.windowMs === 60_000) {
    return `${spec.maxRequests}/min`
  }
  if (spec.windowMs > 60_000 && spec.windowMs % 60_000 === 0) {
    return `${spec.maxRequests}/${spec.windowMs / 60_000}min`
  }
  if (spec.windowMs >= 1_000 && spec.windowMs % 1_000 === 0) {
    return `${spec.maxRequests}/${spec.windowMs / 1_000}s`
  }
  return `${spec.maxRequests}/${spec.windowMs}ms`
}

function cloneBucketSpec(spec: RateLimitBucketSpec): RateLimitBucketSpec {
  const cloned: RateLimitBucketSpec = {
    maxRequests: Math.max(1, Math.round(spec.maxRequests)),
    windowMs: Math.max(1, Math.round(spec.windowMs)),
  }
  if (spec.minIntervalMs !== undefined && Number.isFinite(spec.minIntervalMs) && spec.minIntervalMs >= 0) {
    cloned.minIntervalMs = Math.round(spec.minIntervalMs)
  }
  if (spec.burst !== undefined && Number.isFinite(spec.burst) && spec.burst >= 1) {
    cloned.burst = Math.max(1, Math.round(spec.burst))
  }
  return cloned
}

export function resolveEffectiveRateLimitConfig(
  partial?: Partial<RateLimitConfig>,
): RateLimitConfig {
  const preset =
    partial?.preset !== undefined
      ? parseRatePreset(partial.preset)
      : DEFAULT_RATE_LIMIT_CONFIG.preset

  const adaptive =
    partial?.adaptive !== undefined ? Boolean(partial.adaptive) : DEFAULT_RATE_LIMIT_CONFIG.adaptive

  const floodWaitBufferSeconds =
    partial?.floodWaitBufferSeconds !== undefined &&
    Number.isFinite(partial.floodWaitBufferSeconds) &&
    partial.floodWaitBufferSeconds >= 0
      ? partial.floodWaitBufferSeconds
      : DEFAULT_RATE_LIMIT_CONFIG.floodWaitBufferSeconds

  const maxFloodWaitSeconds =
    partial?.maxFloodWaitSeconds !== undefined &&
    Number.isFinite(partial.maxFloodWaitSeconds) &&
    partial.maxFloodWaitSeconds >= 0
      ? partial.maxFloodWaitSeconds
      : DEFAULT_RATE_LIMIT_CONFIG.maxFloodWaitSeconds

  const maxFloodRetries =
    partial?.maxFloodRetries !== undefined &&
    Number.isInteger(partial.maxFloodRetries) &&
    partial.maxFloodRetries >= 0
      ? partial.maxFloodRetries
      : DEFAULT_RATE_LIMIT_CONFIG.maxFloodRetries

  let minDelayMs: number | null = DEFAULT_RATE_LIMIT_CONFIG.minDelayMs
  if (partial?.minDelayMs === null) {
    minDelayMs = null
  } else if (
    typeof partial?.minDelayMs === 'number' &&
    Number.isFinite(partial.minDelayMs) &&
    partial.minDelayMs > 0
  ) {
    minDelayMs = Math.round(partial.minDelayMs)
  }

  const buckets: Partial<Record<RateLimitBucketName, RateLimitBucketSpec | null>> = {}
  if (partial?.buckets) {
    for (const bucket of ALL_RATE_LIMIT_BUCKETS) {
      if (!Object.prototype.hasOwnProperty.call(partial.buckets, bucket)) {
        continue
      }
      const spec = partial.buckets[bucket]
      if (spec === undefined) continue
      buckets[bucket] = spec === null ? null : cloneBucketSpec(spec)
    }
  }

  return {
    preset,
    adaptive,
    floodWaitBufferSeconds,
    maxFloodWaitSeconds,
    maxFloodRetries,
    minDelayMs,
    buckets,
  }
}

function mapMethodToBucket(method: string): RateLimitBucketName {
  if (HISTORY_METHODS.has(method)) return 'history'
  if (COMMENTS_METHODS.has(method)) return 'comments'
  if (MEMBERS_METHODS.has(method)) return 'members'
  if (MEDIA_METHODS.has(method)) return 'media'
  if (RESOLVE_METHODS.has(method)) return 'resolve'
  return 'metadata'
}

export function classifyRpcMethod(request: unknown): {
  method: string
  bucket: RateLimitBucketName
  isTakeout: boolean
} {
  let current: unknown = request
  let isTakeout = false

  for (let depth = 0; depth < 16; depth++) {
    if (!current || typeof current !== 'object') {
      break
    }
    const rec = current as { _?: unknown; query?: unknown }
    if (typeof rec._ !== 'string') {
      break
    }
    if (WRAPPER_METHODS.has(rec._)) {
      if (rec._ === 'invokeWithTakeout') {
        isTakeout = true
      }
      if (rec.query && typeof rec.query === 'object') {
        current = rec.query
        continue
      }
    }
    break
  }

  const method =
    current &&
    typeof current === 'object' &&
    typeof (current as { _?: unknown })._ === 'string'
      ? (current as { _: string })._
      : 'unknown'

  return {
    method,
    bucket: mapMethodToBucket(method),
    isTakeout,
  }
}

function isHandshakeMethod(method: string): boolean {
  return (
    method === 'initConnection' ||
    method.startsWith('auth.') ||
    method === 'account.initTakeoutSession' ||
    method === 'account.finishTakeoutSession' ||
    method === 'help.getConfig' ||
    method === 'help.getNearestDc' ||
    method.startsWith('ping') ||
    method === 'updates.getState'
  )
}

function combineAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a) return b
  if (!b) return a
  if (a === b) return a
  return AbortSignal.any([a, b])
}

function getAbortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException('Aborted', 'AbortError')
}

async function waitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await promise
    return
  }
  if (signal.aborted) {
    throw getAbortReason(signal)
  }
  let onAbort!: () => void
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(getAbortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    await Promise.race([promise, abortPromise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

interface BucketRuntimeState {
  queue: Promise<void>
  timestamps: number[]
  lastRequestAt: number | null
  cooldownUntil: number
  scaleFactor: number
  cleanStreak: number
}

export class TelegramRateLimiter {
  readonly config: RateLimitConfig
  private readonly clock: RateLimiterClock
  private floodWaitListener: ((info: FloodWaitEventInfo) => void) | null
  private readonly states = new Map<string, BucketRuntimeState>()
  private requestsCount = 0
  private floodWaitsCount = 0
  private floodWaitTotalSeconds = 0

  constructor(config?: Partial<RateLimitConfig>, opts: RateLimiterOptions = {}) {
    this.config = resolveEffectiveRateLimitConfig(config)
    this.clock = opts.clock ?? DEFAULT_CLOCK
    this.floodWaitListener = opts.onFloodWait ?? null
  }

  setFloodWaitListener(listener: ((info: FloodWaitEventInfo) => void) | null): void {
    this.floodWaitListener = listener
  }

  sleep(ms: number, abortSignal?: AbortSignal): Promise<void> {
    return this.clock.sleep(ms, abortSignal)
  }

  private getState(bucket: RateLimitBucketName, isTakeout: boolean): BucketRuntimeState {
    const key = `${bucket}:${isTakeout ? 'takeout' : 'normal'}`
    let state = this.states.get(key)
    if (!state) {
      state = {
        queue: Promise.resolve(),
        timestamps: [],
        lastRequestAt: null,
        cooldownUntil: 0,
        scaleFactor: 1,
        cleanStreak: 0,
      }
      this.states.set(key, state)
    }
    return state
  }

  private getBaseSpec(
    bucket: RateLimitBucketName,
    isTakeout: boolean,
  ): RateLimitBucketSpec | null {
    if (
      Object.prototype.hasOwnProperty.call(this.config.buckets, bucket) &&
      this.config.buckets[bucket] !== undefined
    ) {
      const custom = this.config.buckets[bucket]
      return custom ? { ...custom } : null
    }
    const presetSpec =
      RATE_LIMIT_PRESETS[this.config.preset][isTakeout ? 'takeout' : 'normal'][bucket]
    return presetSpec ? { ...presetSpec } : null
  }

  getEffectiveSpec(
    bucket: RateLimitBucketName,
    isTakeout = false,
  ): RateLimitBucketSpec | null {
    const baseSpec = this.getBaseSpec(bucket, isTakeout)
    const minDelayFloor =
      (bucket === 'history' || bucket === 'comments') &&
      this.config.minDelayMs !== null &&
      this.config.minDelayMs > 0
        ? this.config.minDelayMs
        : null

    if (baseSpec === null) {
      if (minDelayFloor !== null) {
        return {
          maxRequests: 1,
          windowMs: minDelayFloor,
          minIntervalMs: minDelayFloor,
          burst: 1,
        }
      }
      return null
    }

    const state = this.getState(bucket, isTakeout)
    let spec: RateLimitBucketSpec = { ...baseSpec }

    if (this.config.adaptive && state.scaleFactor < 1) {
      const scaledRaw = baseSpec.maxRequests * state.scaleFactor
      let scaledMaxRequests: number
      let scaledWindowMs: number
      if (scaledRaw >= 1) {
        scaledMaxRequests = Math.max(1, Math.floor(scaledRaw))
        scaledWindowMs = baseSpec.windowMs
      } else {
        scaledMaxRequests = 1
        scaledWindowMs = Math.ceil(baseSpec.windowMs / scaledRaw)
      }

      const baseInterval =
        baseSpec.minIntervalMs ?? Math.ceil(baseSpec.windowMs / baseSpec.maxRequests)
      const scaledMinInterval = Math.max(
        Math.ceil(baseInterval / state.scaleFactor),
        Math.ceil(scaledWindowMs / scaledMaxRequests),
      )
      const scaledBurst = Math.max(
        1,
        Math.min(scaledMaxRequests, Math.floor((baseSpec.burst ?? 1) * state.scaleFactor) || 1),
      )

      spec = {
        maxRequests: scaledMaxRequests,
        windowMs: scaledWindowMs,
        minIntervalMs: scaledMinInterval,
        burst: scaledBurst,
      }
    }

    if (minDelayFloor !== null) {
      const currentInterval = spec.minIntervalMs ?? 0
      if (minDelayFloor > currentInterval) {
        const adjustedWindowMs = Math.max(spec.windowMs, spec.maxRequests * minDelayFloor)
        spec = {
          ...spec,
          windowMs: adjustedWindowMs,
          minIntervalMs: minDelayFloor,
          burst: 1,
        }
      }
    }

    return spec
  }

  async acquire(
    bucket: RateLimitBucketName,
    opts?: { isTakeout?: boolean; abortSignal?: AbortSignal },
  ): Promise<void> {
    const isTakeout = opts?.isTakeout ?? false
    const abortSignal = opts?.abortSignal

    if (abortSignal?.aborted) {
      throw getAbortReason(abortSignal)
    }

    const state = this.getState(bucket, isTakeout)
    const prev = state.queue
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    state.queue = prev.then(
      () => gate,
      () => gate,
    )

    try {
      await waitWithAbort(prev, abortSignal)

      while (true) {
        if (abortSignal?.aborted) {
          throw getAbortReason(abortSignal)
        }

        const now = this.clock.now()
        const spec = this.getEffectiveSpec(bucket, isTakeout)
        let waitMs = 0

        if (state.cooldownUntil > now) {
          waitMs = Math.max(waitMs, state.cooldownUntil - now)
        }

        const explicitMinDelayMs =
          (bucket === 'history' || bucket === 'comments') &&
          this.config.minDelayMs !== null &&
          this.config.minDelayMs > 0
            ? this.config.minDelayMs
            : 0
        if (explicitMinDelayMs > 0 && state.lastRequestAt !== null) {
          const delayWait = state.lastRequestAt + explicitMinDelayMs - now
          if (delayWait > 0) {
            waitMs = Math.max(waitMs, delayWait)
          }
        }

        if (spec !== null) {
          const windowCutoff = now - spec.windowMs
          while (state.timestamps.length > 0) {
            const first = state.timestamps[0]
            if (first !== undefined && first <= windowCutoff) {
              state.timestamps.shift()
            } else {
              break
            }
          }

          if (state.timestamps.length >= spec.maxRequests) {
            const oldest = state.timestamps[0]
            if (oldest !== undefined) {
              const windowWait = oldest + spec.windowMs - now
              if (windowWait > 0) {
                waitMs = Math.max(waitMs, windowWait)
              }
            }
          }

          const minIntervalMs =
            spec.minIntervalMs !== undefined && spec.minIntervalMs > 0
              ? spec.minIntervalMs
              : 0
          const burst = Math.max(1, spec.burst ?? 1)
          if (minIntervalMs > 0 && state.lastRequestAt !== null) {
            if (burst <= 1 || state.timestamps.length >= burst) {
              const spacingWait = state.lastRequestAt + minIntervalMs - now
              if (spacingWait > 0) {
                waitMs = Math.max(waitMs, spacingWait)
              }
            }
          }
        }

        if (waitMs > 0) {
          await this.clock.sleep(waitMs, abortSignal)
          continue
        }

        const grantNow = this.clock.now()
        state.timestamps.push(grantNow)
        if (spec === null) {
          const retentionCutoff = grantNow - 30_000
          while (state.timestamps.length > 0) {
            const first = state.timestamps[0]
            if (first !== undefined && first <= retentionCutoff) {
              state.timestamps.shift()
            } else {
              break
            }
          }
          if (state.timestamps.length > 1000) {
            state.timestamps.splice(0, state.timestamps.length - 1000)
          }
        }
        state.lastRequestAt = grantNow
        this.requestsCount++
        return
      }
    } finally {
      release()
    }
  }

  recordFloodWait(
    bucket: RateLimitBucketName,
    serverSeconds: number,
    opts?: { isTakeout?: boolean; method?: string },
  ): FloodWaitEventInfo {
    const isTakeout = opts?.isTakeout ?? false
    const method = opts?.method ?? bucket
    const state = this.getState(bucket, isTakeout)
    const now = this.clock.now()

    const normalizedServerSeconds =
      Number.isFinite(serverSeconds) && serverSeconds > 0 ? Math.ceil(serverSeconds) : 1
    const bufferSeconds = Math.max(0, this.config.floodWaitBufferSeconds)
    const waitSeconds = normalizedServerSeconds + bufferSeconds

    const alreadyInCooldown = state.cooldownUntil > now
    const targetCooldownUntil = now + waitSeconds * 1_000
    state.cooldownUntil = Math.max(state.cooldownUntil, targetCooldownUntil)

    const baseSpec = this.getBaseSpec(bucket, isTakeout)
    let adaptedRateSummary: string | undefined

    if (!alreadyInCooldown) {
      this.floodWaitsCount++
      this.floodWaitTotalSeconds += waitSeconds

      if (this.config.adaptive && baseSpec !== null) {
        state.cleanStreak = 0
        const multiplicativeScale = state.scaleFactor * AIMD_DECREASE_FACTOR
        let calibratedScale = 1

        const windowCutoff = now - baseSpec.windowMs
        let observed = 0
        for (let i = state.timestamps.length - 1; i >= 0; i--) {
          const ts = state.timestamps[i]
          if (ts !== undefined && ts > windowCutoff) {
            observed++
          } else {
            break
          }
        }

        const minObservedForCalibration = Math.max(3, Math.ceil(baseSpec.maxRequests * 0.4))
        if (observed >= minObservedForCalibration) {
          const windowSec = baseSpec.windowMs / 1_000
          const baseRate = baseSpec.maxRequests / windowSec
          const calibratedRate =
            (observed - 1) / (windowSec + normalizedServerSeconds + bufferSeconds)
          if (baseRate > 0 && Number.isFinite(calibratedRate) && calibratedRate > 0) {
            calibratedScale = calibratedRate / baseRate
          }
        }

        state.scaleFactor = Math.max(
          MIN_ADAPTIVE_SCALE,
          Math.min(state.scaleFactor, multiplicativeScale, calibratedScale),
        )
      }
    }

    if (this.config.adaptive && baseSpec !== null) {
      adaptedRateSummary = formatRateSpec(this.getEffectiveSpec(bucket, isTakeout))
    }

    const info: FloodWaitEventInfo = {
      bucket,
      method,
      serverSeconds: normalizedServerSeconds,
      waitSeconds,
      ...(adaptedRateSummary !== undefined ? { adaptedRateSummary } : {}),
      isTakeout,
    }

    if (!alreadyInCooldown) {
      this.floodWaitListener?.(info)
    }

    return info
  }

  recordSuccess(bucket: RateLimitBucketName, opts?: { isTakeout?: boolean }): void {
    const isTakeout = opts?.isTakeout ?? false
    const state = this.getState(bucket, isTakeout)
    state.cleanStreak++

    if (
      this.config.adaptive &&
      state.scaleFactor < 1 &&
      state.cleanStreak >= AIMD_RECOVERY_STREAK
    ) {
      state.cleanStreak = 0
      state.scaleFactor = Math.min(
        1,
        Number((state.scaleFactor + AIMD_RECOVERY_STEP).toFixed(6)),
      )
    }
  }

  getSummary(isTakeout = false): string {
    const prefix = isTakeout ? 'takeout: ' : ''
    const parts = [
      `history ${formatRateSpec(this.getEffectiveSpec('history', isTakeout))}`,
      `comments ${formatRateSpec(this.getEffectiveSpec('comments', isTakeout))}`,
      `members ${formatRateSpec(this.getEffectiveSpec('members', isTakeout))}`,
      `media ${formatRateSpec(this.getEffectiveSpec('media', isTakeout))}`,
    ]
    if (this.config.minDelayMs !== null && this.config.minDelayMs > 0) {
      parts.push(`min-delay ${this.config.minDelayMs}ms`)
    }
    parts.push(this.config.adaptive ? 'adaptive' : 'fixed')
    return `${prefix}${this.config.preset} (${parts.join(', ')})`
  }

  getStats(): RateLimiterStats {
    return {
      requestsCount: this.requestsCount,
      floodWaitsCount: this.floodWaitsCount,
      floodWaitTotalSeconds: this.floodWaitTotalSeconds,
    }
  }

  resetStats(): void {
    this.requestsCount = 0
    this.floodWaitsCount = 0
    this.floodWaitTotalSeconds = 0
  }
}

const MT_RPC_FLOOD_RE =
  /^(FLOOD_WAIT_|FLOOD_PREMIUM_WAIT_|FLOOD_TEST_PHONE_WAIT_|SLOWMODE_WAIT_)(\d+)$/

interface ParsedMtRpcFloodWait {
  seconds: number
  isSlowmode: boolean
}

function extractMtRpcFloodWait(res: unknown): ParsedMtRpcFloodWait | null {
  if (!res || typeof res !== 'object') return null
  const rec = res as { _?: unknown; errorMessage?: unknown }
  if (rec._ !== 'mt_rpc_error' || typeof rec.errorMessage !== 'string') {
    return null
  }
  const match = MT_RPC_FLOOD_RE.exec(rec.errorMessage)
  if (!match?.[1] || !match[2]) return null
  const seconds = Number(match[2])
  if (!Number.isFinite(seconds)) return null
  return {
    seconds,
    isSlowmode: match[1] === 'SLOWMODE_WAIT_',
  }
}

export function createRateLimitMiddleware(limiter: TelegramRateLimiter): RpcCallMiddleware {
  return async (
    ctx: RpcCallMiddlewareContext,
    next: (ctx: RpcCallMiddlewareContext) => Promise<unknown>,
  ): Promise<unknown> => {
    const { method, bucket, isTakeout } = classifyRpcMethod(ctx.request)
    const bypassThrottle = isHandshakeMethod(method)
    const abortSignal = combineAbortSignals(
      ctx.manager?.teardownSignal,
      ctx.params?.abortSignal,
    )
    const maxRetries = Math.max(0, limiter.config.maxFloodRetries)
    let lastRes: unknown

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (!bypassThrottle) {
        await limiter.acquire(bucket, { isTakeout, abortSignal })
      }

      const res = await next(ctx)
      lastRes = res
      const flood = extractMtRpcFloodWait(res)
      if (flood !== null) {
        const normalizedServerSeconds =
          Number.isFinite(flood.seconds) && flood.seconds > 0 ? Math.ceil(flood.seconds) : 1
        const bufferSeconds = Math.max(0, limiter.config.floodWaitBufferSeconds)
        const waitSeconds = normalizedServerSeconds + bufferSeconds
        const floodThresholdMs = ctx.params?.floodSleepThreshold

        if (
          (floodThresholdMs !== undefined && waitSeconds * 1_000 > floodThresholdMs) ||
          waitSeconds > limiter.config.maxFloodWaitSeconds ||
          attempt >= maxRetries
        ) {
          return res
        }

        if (flood.isSlowmode || bypassThrottle) {
          await limiter.sleep(waitSeconds * 1_000, abortSignal)
          continue
        }

        const info = limiter.recordFloodWait(bucket, flood.seconds, { isTakeout, method })
        await limiter.sleep(info.waitSeconds * 1_000, abortSignal)
        continue
      }

      if (!bypassThrottle) {
        limiter.recordSuccess(bucket, { isTakeout })
      }
      return res
    }

    return lastRes
  }
}
