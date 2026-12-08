import {
  TelegramClient,
  type ITelegramClient,
  type RpcCallOptions,
  type tl,
} from '@mtcute/node'
import { getClientRateLimiter, registerClientRateLimiter } from './client.js'
import { getTakeoutInitDelaySeconds } from './errors.js'

const DEFAULT_TAKEOUT_MAX_FILE_SIZE = 4 * 1024 * 1024 * 1024 // 4 GiB

/**
 * RPC methods explicitly supported inside Telegram's `invokeWithTakeout`.
 * Metadata calls like `channels.getFullChannel` or `channels.getForumTopics`
 * are routed directly to the underlying client to avoid `TAKEOUT_INVALID` /
 * `METHOD_INVALID` errors.
 */
const TAKEOUT_MESSAGE_METHODS = new Set<string>([
  'messages.getDialogs',
  'messages.getHistory',
  'messages.getMessages',
  'channels.getMessages',
  'messages.getSplitRanges',
  'channels.getLeftChannels',
  'messages.getSavedHistory',
])

export interface TakeoutHandle {
  active: boolean
  /**
   * Full `TelegramClient` (which also implements `ITelegramClient`) backed by
   * the takeout proxy when active, or the original client when inactive/fallback.
   */
  client: TelegramClient
  fallbackReason: string | null
  finish(success?: boolean): Promise<void>
}

export interface OpenTakeoutOptions {
  enabled?: boolean
  files?: boolean
  maxFileSize?: number
  onWarning?: (msg: string) => void
}

function formatDelaySeconds(seconds: number): string {
  if (seconds >= 3600) {
    const hours = (seconds / 3600).toFixed(1).replace(/\.0$/, '')
    return `${seconds}s (~${hours}h)`
  }
  if (seconds >= 60) {
    const mins = Math.ceil(seconds / 60)
    return `${seconds}s (~${mins}m)`
  }
  return `${seconds}s`
}

function createRoutedTakeoutClient(
  baseClient: TelegramClient,
  takeoutProxy: ITelegramClient,
  includeFiles: boolean,
): TelegramClient {
  const routedLowLevel = new Proxy<ITelegramClient>(takeoutProxy, {
    get(target, prop) {
      if (prop === 'call') {
        return <T extends tl.RpcMethod>(
          message: T,
          params?: RpcCallOptions,
        ): Promise<tl.RpcCallReturn[T['_']]> => {
          const useTakeout =
            TAKEOUT_MESSAGE_METHODS.has(message._) ||
            (includeFiles && message._ === 'upload.getFile')
          if (useTakeout) {
            return target.call(message as never, params)
          }
          return baseClient.call(message as never, params)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  return new TelegramClient({
    client: routedLowLevel,
    disableUpdates: true,
  })
}

export async function openTakeoutSession(
  client: TelegramClient,
  opts: OpenTakeoutOptions = {},
): Promise<TakeoutHandle> {
  if (!opts.enabled) {
    return {
      active: false,
      client,
      fallbackReason: null,
      finish: async () => {},
    }
  }

  const includeFiles = opts.files ?? true
  const initParams: Omit<tl.account.RawInitTakeoutSessionRequest, '_'> = {
    messageUsers: true,
    messageChats: true,
    messageMegagroups: true,
    messageChannels: true,
    ...(includeFiles
      ? {
          files: true,
          fileMaxSize:
            typeof opts.maxFileSize === 'number' &&
            Number.isFinite(opts.maxFileSize) &&
            opts.maxFileSize > 0
              ? Math.floor(opts.maxFileSize)
              : DEFAULT_TAKEOUT_MAX_FILE_SIZE,
        }
      : {}),
  }

  try {
    const takeout = await client.initTakeoutSession(initParams)
    const rawProxy = takeout.createProxy()
    const wrappedClient = createRoutedTakeoutClient(client, rawProxy, includeFiles)
    const rateLimiter = getClientRateLimiter(client)
    if (rateLimiter) {
      registerClientRateLimiter(wrappedClient, rateLimiter)
    }

    let finished = false
    return {
      active: true,
      client: wrappedClient,
      fallbackReason: null,
      finish: async (success = true) => {
        if (finished) return
        finished = true
        try {
          await takeout.finish(success)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          opts.onWarning?.(`Failed to cleanly close takeout session: ${msg}`)
        }
      },
    }
  } catch (err) {
    const delaySeconds = getTakeoutInitDelaySeconds(err)
    let reason: string
    if (delaySeconds !== null) {
      reason = `Telegram requires a ${formatDelaySeconds(delaySeconds)} security confirmation wait before takeout can start (TAKEOUT_INIT_DELAY_${delaySeconds}). Falling back to normal export.`
    } else {
      const detail = err instanceof Error ? err.message : String(err)
      reason = `Could not start Telegram takeout session (${detail}). Falling back to normal export.`
    }
    opts.onWarning?.(reason)

    return {
      active: false,
      client,
      fallbackReason: reason,
      finish: async () => {},
    }
  }
}
