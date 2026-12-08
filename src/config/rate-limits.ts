import fs from 'node:fs/promises'
import {
  ALL_RATE_LIMIT_BUCKETS,
  type RateLimitBucketName,
  type RateLimitBucketSpec,
  type RateLimitConfig,
} from '../export/schema.js'
import {
  parseRatePreset,
  parseRateSpec,
  resolveEffectiveRateLimitConfig,
} from '../telegram/rate-limit.js'
import { fileExists, getProfilePaths, writeSecureFile } from './paths.js'

const ENV_BUCKET_VARS: ReadonlyArray<readonly [RateLimitBucketName, string]> = [
  ['history', 'TG_HISTORY_RATE'],
  ['comments', 'TG_COMMENTS_RATE'],
  ['members', 'TG_MEMBERS_RATE'],
  ['media', 'TG_MEDIA_RATE'],
  ['resolve', 'TG_RESOLVE_RATE'],
  ['metadata', 'TG_METADATA_RATE'],
]

function sanitizeBucketSpec(raw: unknown): RateLimitBucketSpec | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw === 'string') {
    return parseRateSpec(raw)
  }
  if (typeof raw === 'object') {
    const rec = raw as Record<string, unknown>
    const maxRequests = rec.maxRequests
    const windowMs = rec.windowMs
    if (
      typeof maxRequests !== 'number' ||
      !Number.isFinite(maxRequests) ||
      maxRequests <= 0 ||
      typeof windowMs !== 'number' ||
      !Number.isFinite(windowMs) ||
      windowMs <= 0
    ) {
      throw new Error('Invalid saved rate limit bucket specification.')
    }
    const spec: RateLimitBucketSpec = {
      maxRequests: Math.max(1, Math.round(maxRequests)),
      windowMs: Math.max(1, Math.round(windowMs)),
    }
    if (
      typeof rec.minIntervalMs === 'number' &&
      Number.isFinite(rec.minIntervalMs) &&
      rec.minIntervalMs >= 0
    ) {
      spec.minIntervalMs = Math.round(rec.minIntervalMs)
    }
    if (
      typeof rec.burst === 'number' &&
      Number.isFinite(rec.burst) &&
      rec.burst >= 1
    ) {
      spec.burst = Math.max(1, Math.round(rec.burst))
    }
    return spec
  }
  throw new Error('Invalid saved rate limit bucket specification.')
}

function sanitizePartialRateLimitConfig(raw: unknown): Partial<RateLimitConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Rate limit configuration must be a JSON object.')
  }
  const rec = raw as Record<string, unknown>
  const out: Partial<RateLimitConfig> = {}

  if (rec.preset !== undefined) {
    if (typeof rec.preset !== 'string') {
      throw new Error('Invalid rate limit preset.')
    }
    out.preset = parseRatePreset(rec.preset)
  }

  if (rec.adaptive !== undefined) {
    if (typeof rec.adaptive !== 'boolean') {
      throw new Error('Invalid adaptive rate limit flag.')
    }
    out.adaptive = rec.adaptive
  }

  if (rec.floodWaitBufferSeconds !== undefined) {
    if (
      typeof rec.floodWaitBufferSeconds !== 'number' ||
      !Number.isFinite(rec.floodWaitBufferSeconds) ||
      rec.floodWaitBufferSeconds < 0
    ) {
      throw new Error('floodWaitBufferSeconds must be a non-negative number.')
    }
    out.floodWaitBufferSeconds = rec.floodWaitBufferSeconds
  }

  if (rec.maxFloodWaitSeconds !== undefined) {
    if (
      typeof rec.maxFloodWaitSeconds !== 'number' ||
      !Number.isFinite(rec.maxFloodWaitSeconds) ||
      rec.maxFloodWaitSeconds < 0
    ) {
      throw new Error('maxFloodWaitSeconds must be a non-negative number.')
    }
    out.maxFloodWaitSeconds = rec.maxFloodWaitSeconds
  }

  if (rec.maxFloodRetries !== undefined) {
    if (
      typeof rec.maxFloodRetries !== 'number' ||
      !Number.isInteger(rec.maxFloodRetries) ||
      rec.maxFloodRetries < 0
    ) {
      throw new Error('maxFloodRetries must be a non-negative integer.')
    }
    out.maxFloodRetries = rec.maxFloodRetries
  }

  if (rec.minDelayMs !== undefined) {
    if (rec.minDelayMs === null) {
      out.minDelayMs = null
    } else if (
      typeof rec.minDelayMs === 'number' &&
      Number.isFinite(rec.minDelayMs) &&
      rec.minDelayMs >= 0
    ) {
      out.minDelayMs = rec.minDelayMs === 0 ? null : Math.round(rec.minDelayMs)
    } else {
      throw new Error('minDelayMs must be a non-negative number or null.')
    }
  }

  if (rec.buckets !== undefined) {
    if (!rec.buckets || typeof rec.buckets !== 'object' || Array.isArray(rec.buckets)) {
      throw new Error('buckets must be an object.')
    }
    const rawBuckets = rec.buckets as Record<string, unknown>
    const buckets: Partial<Record<RateLimitBucketName, RateLimitBucketSpec | null>> = {}
    let hasAnyBucket = false
    for (const bucket of ALL_RATE_LIMIT_BUCKETS) {
      if (!Object.prototype.hasOwnProperty.call(rawBuckets, bucket)) {
        continue
      }
      const sanitized = sanitizeBucketSpec(rawBuckets[bucket])
      if (sanitized !== undefined) {
        buckets[bucket] = sanitized
        hasAnyBucket = true
      }
    }
    if (hasAnyBucket) {
      out.buckets = buckets
    }
  }

  return out
}

function parseNonNegativeEnvNumber(envName: string, raw: string): number {
  const num = Number(raw.trim())
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid ${envName}="${raw}". Expected a non-negative number.`)
  }
  return num
}

function parseEnvBoolean(envName: string, raw: string): boolean {
  const normalized = raw.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') {
    return true
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') {
    return false
  }
  throw new Error(
    `Invalid ${envName}="${raw}". Expected one of: true, false, 1, 0, yes, no, on, off.`,
  )
}

export async function readSavedRateLimits(
  profile?: string,
): Promise<Partial<RateLimitConfig> | null> {
  const paths = getProfilePaths(profile)
  if (!(await fileExists(paths.rateLimitsFile))) {
    return null
  }
  try {
    const raw = await fs.readFile(paths.rateLimitsFile, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return sanitizePartialRateLimitConfig(parsed)
  } catch {
    return null
  }
}

export async function saveRateLimits(
  config: Partial<RateLimitConfig>,
  profile?: string,
): Promise<void> {
  const paths = getProfilePaths(profile)
  const sanitized = sanitizePartialRateLimitConfig(config)
  const payload = JSON.stringify(sanitized, null, 2)
  await writeSecureFile(paths.rateLimitsFile, `${payload}\n`)
}

export async function resetSavedRateLimits(profile?: string): Promise<boolean> {
  const paths = getProfilePaths(profile)
  try {
    await fs.unlink(paths.rateLimitsFile)
    return true
  } catch (err) {
    if (
      err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: unknown }).code === 'ENOENT'
    ) {
      return false
    }
    throw err
  }
}

export function loadEnvRateLimitOverrides(): Partial<RateLimitConfig> {
  const overrides: Partial<RateLimitConfig> = {}

  const envPreset = process.env.TG_RATE_PRESET
  if (envPreset !== undefined && envPreset.trim() !== '') {
    overrides.preset = parseRatePreset(envPreset)
  }

  const buckets: Partial<Record<RateLimitBucketName, RateLimitBucketSpec | null>> = {}
  let hasBucketOverride = false
  for (const [bucket, envVar] of ENV_BUCKET_VARS) {
    const raw = process.env[envVar]
    if (raw !== undefined && raw.trim() !== '') {
      buckets[bucket] = parseRateSpec(raw)
      hasBucketOverride = true
    }
  }
  if (hasBucketOverride) {
    overrides.buckets = buckets
  }

  const envMinDelay = process.env.TG_MIN_DELAY_MS
  if (envMinDelay !== undefined && envMinDelay.trim() !== '') {
    const normalized = envMinDelay.trim().toLowerCase()
    if (normalized === 'none' || normalized === 'off' || normalized === 'null') {
      overrides.minDelayMs = null
    } else {
      const parsed = Math.round(parseNonNegativeEnvNumber('TG_MIN_DELAY_MS', envMinDelay))
      overrides.minDelayMs = parsed === 0 ? null : parsed
    }
  }

  const envFloodBuffer = process.env.TG_FLOOD_WAIT_BUFFER
  if (envFloodBuffer !== undefined && envFloodBuffer.trim() !== '') {
    overrides.floodWaitBufferSeconds = parseNonNegativeEnvNumber(
      'TG_FLOOD_WAIT_BUFFER',
      envFloodBuffer,
    )
  }

  const envMaxFloodWait = process.env.TG_MAX_FLOOD_WAIT
  if (envMaxFloodWait !== undefined && envMaxFloodWait.trim() !== '') {
    overrides.maxFloodWaitSeconds = parseNonNegativeEnvNumber(
      'TG_MAX_FLOOD_WAIT',
      envMaxFloodWait,
    )
  }

  const envAdaptive = process.env.TG_ADAPTIVE_RATE_LIMIT
  if (envAdaptive !== undefined && envAdaptive.trim() !== '') {
    overrides.adaptive = parseEnvBoolean('TG_ADAPTIVE_RATE_LIMIT', envAdaptive)
  }

  return overrides
}

function mergeRateLimitLayers(
  ...layers: ReadonlyArray<Partial<RateLimitConfig> | null | undefined>
): RateLimitConfig {
  const merged: Partial<RateLimitConfig> = {}
  const mergedBuckets: Partial<Record<RateLimitBucketName, RateLimitBucketSpec | null>> = {}

  for (const layer of layers) {
    if (!layer) continue
    if (layer.preset !== undefined) merged.preset = layer.preset
    if (layer.adaptive !== undefined) merged.adaptive = layer.adaptive
    if (layer.floodWaitBufferSeconds !== undefined) {
      merged.floodWaitBufferSeconds = layer.floodWaitBufferSeconds
    }
    if (layer.maxFloodWaitSeconds !== undefined) {
      merged.maxFloodWaitSeconds = layer.maxFloodWaitSeconds
    }
    if (layer.maxFloodRetries !== undefined) {
      merged.maxFloodRetries = layer.maxFloodRetries
    }
    if (layer.minDelayMs !== undefined) {
      merged.minDelayMs = layer.minDelayMs
    }
    if (layer.buckets) {
      for (const bucket of ALL_RATE_LIMIT_BUCKETS) {
        if (
          Object.prototype.hasOwnProperty.call(layer.buckets, bucket) &&
          layer.buckets[bucket] !== undefined
        ) {
          const spec = layer.buckets[bucket]
          mergedBuckets[bucket] = spec === null ? null : { ...spec }
        }
      }
    }
  }

  merged.buckets = mergedBuckets
  return resolveEffectiveRateLimitConfig(merged)
}

export async function loadRateLimitConfig(opts?: {
  profile?: string
  overrides?: Partial<RateLimitConfig>
}): Promise<RateLimitConfig> {
  const saved = await readSavedRateLimits(opts?.profile)
  const env = loadEnvRateLimitOverrides()
  return mergeRateLimitLayers(saved, env, opts?.overrides)
}
