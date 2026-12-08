import { tl } from '@mtcute/node'
import type { RateLimitBucketName } from '../export/schema.js'
import type { TelegramRateLimiter } from './rate-limit.js'

export interface RetryOptions {
  maxRetries?: number
  abortSignal?: AbortSignal
  onFloodWait?: (seconds: number, attempt: number, reason: string) => void
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void
  floodWaitBufferSeconds?: number
  maxFloodWaitSeconds?: number
  rateLimiter?: TelegramRateLimiter
  bucket?: RateLimitBucketName
  isTakeout?: boolean
  middlewareHandledFloodWait?: boolean
}

function getAbortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException('Aborted', 'AbortError')
}

function isSlowmodeWaitError(err: unknown): boolean {
  if (tl.RpcError.is(err, 'SLOWMODE_WAIT_%d')) {
    return true
  }
  if (err && typeof err === 'object') {
    const rec = err as { text?: string; message?: string }
    const text = rec.text ?? rec.message ?? ''
    return /SLOWMODE_WAIT_\d+/.test(text)
  }
  return false
}

export function getFloodWaitSeconds(err: unknown): number | null {
  if (tl.RpcError.is(err, 'FLOOD_WAIT_%d')) {
    return err.seconds
  }
  if (tl.RpcError.is(err, 'FLOOD_PREMIUM_WAIT_%d')) {
    return err.seconds
  }
  if (tl.RpcError.is(err, 'SLOWMODE_WAIT_%d')) {
    return err.seconds
  }
  if (err && typeof err === 'object') {
    const rec = err as { text?: string; seconds?: number; message?: string }
    const text = rec.text ?? rec.message ?? ''
    const match = /(?:FLOOD_(?:PREMIUM_|TEST_PHONE_)?WAIT_|SLOWMODE_WAIT_)(\d+)/.exec(text)
    if (match?.[1]) {
      return Number(match[1])
    }
    if (typeof rec.seconds === 'number' && rec.seconds > 0 && text.includes('FLOOD')) {
      return rec.seconds
    }
  }
  return null
}

export function getTakeoutInitDelaySeconds(err: unknown): number | null {
  if (tl.RpcError.is(err, 'TAKEOUT_INIT_DELAY_%d')) {
    return err.seconds
  }
  if (err && typeof err === 'object') {
    const rec = err as { text?: string; message?: string }
    const text = rec.text ?? rec.message ?? ''
    const match = /TAKEOUT_INIT_DELAY_(\d+)/.exec(text)
    if (match?.[1]) {
      return Number(match[1])
    }
  }
  return null
}

export function isFileReferenceExpiredError(err: unknown): boolean {
  if (tl.RpcError.is(err, 'FILE_REFERENCE_EXPIRED')) return true
  if (tl.RpcError.is(err, 'FILE_REFERENCE_INVALID')) return true
  if (tl.RpcError.is(err, 'FILE_REFERENCE_EMPTY')) return true
  if (tl.RpcError.is(err, 'FILEREF_UPGRADE_NEEDED')) return true
  if (err && typeof err === 'object') {
    const rec = err as { text?: string; message?: string }
    const text = rec.text ?? rec.message ?? ''
    return /FILE_REFERENCE(?:_\d+)?_(?:EXPIRED|INVALID|EMPTY)|FILEREF_UPGRADE_NEEDED|file ref(?:erence)? expired/i.test(
      text,
    )
  }
  return false
}

export function isTransientError(err: unknown): boolean {
  if (tl.RpcError.is(err)) {
    return (
      err.code >= 500 ||
      err.text === 'Timeout' ||
      err.text === 'Timedout' ||
      err.text === 'RPC_CALL_FAIL' ||
      err.text === 'MSG_WAIT_TIMEOUT' ||
      err.text === 'WORKER_BUSY_TOO_LONG_RETRY'
    )
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase()
    return (
      err.name === 'MtTimeoutError' ||
      msg.includes('timeout') ||
      msg.includes('econnreset') ||
      msg.includes('etimedout') ||
      msg.includes('socket hang up') ||
      msg.includes('network')
    )
  }
  return false
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return
  if (signal?.aborted) {
    throw getAbortReason(signal)
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal ? getAbortReason(signal) : new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function withFloodWaitRetry<T>(
  fn: () => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 5
  let attempt = 0

  while (true) {
    if (opts.abortSignal?.aborted) {
      throw getAbortReason(opts.abortSignal)
    }
    try {
      return await fn()
    } catch (err) {
      if (opts.abortSignal?.aborted) {
        throw err
      }

      const floodSeconds = getFloodWaitSeconds(err)
      if (floodSeconds !== null) {
        const buffer = Math.max(
          0,
          opts.floodWaitBufferSeconds ??
            opts.rateLimiter?.config.floodWaitBufferSeconds ??
            2,
        )
        const normalizedFloodSeconds =
          Number.isFinite(floodSeconds) && floodSeconds > 0 ? Math.ceil(floodSeconds) : 1
        const waitSeconds = normalizedFloodSeconds + buffer
        const maxFloodWaitSeconds =
          opts.maxFloodWaitSeconds ?? opts.rateLimiter?.config.maxFloodWaitSeconds ?? 300

        if (opts.middlewareHandledFloodWait === true) {
          if (waitSeconds > maxFloodWaitSeconds) {
            throw new Error(
              `Telegram FLOOD_WAIT of ${floodSeconds}s (total wait ${waitSeconds}s with ${buffer}s buffer) exceeds maximum allowed wait of ${maxFloodWaitSeconds}s.`,
              { cause: err },
            )
          }
          throw err
        }

        if (attempt < maxRetries) {
          if (waitSeconds > maxFloodWaitSeconds) {
            throw new Error(
              `Telegram FLOOD_WAIT of ${floodSeconds}s (total wait ${waitSeconds}s with ${buffer}s buffer) exceeds maximum allowed wait of ${maxFloodWaitSeconds}s.`,
              { cause: err },
            )
          }

          if (opts.rateLimiter && !isSlowmodeWaitError(err)) {
            opts.rateLimiter.recordFloodWait(opts.bucket ?? 'metadata', floodSeconds, {
              isTakeout: opts.isTakeout,
            })
          }

          attempt++
          opts.onFloodWait?.(waitSeconds, attempt, 'Telegram rate limit (FLOOD_WAIT)')
          await sleepWithAbort(waitSeconds * 1000, opts.abortSignal)
          continue
        }

        throw err
      }

      if (isTransientError(err) && attempt < maxRetries) {
        attempt++
        const delayMs = Math.min(30_000, 1000 * 2 ** (attempt - 1))
        opts.onRetry?.(err, attempt, delayMs)
        await sleepWithAbort(delayMs, opts.abortSignal)
        continue
      }

      throw err
    }
  }
}
