import { confirm, input, password } from '@inquirer/prompts'
import { tl, type TelegramClient, type User } from '@mtcute/node'
import qrcode from 'qrcode-terminal'
import {
  loadCredentials,
  promptAndSaveCredentials,
  type TelegramCredentials,
} from '../config/credentials.js'
import { fileExists, getProfilePaths, removeSessionFiles, secureSessionFiles } from '../config/paths.js'
import { createTelegramClient, destroyClientSafely } from './client.js'
import type { TelegramRateLimiter } from './rate-limit.js'

export interface AuthSession {
  client: TelegramClient
  self: User
  credentials: TelegramCredentials
  profile: string
  rateLimiter?: TelegramRateLimiter
}

export interface LoginOptions {
  profile?: string
  qr?: boolean
  apiId?: number
  apiHash?: string
  reconfigureCredentials?: boolean
  rateLimiter?: TelegramRateLimiter
}

function renderQrCode(url: string, expires: Date): void {
  console.log('')
  console.log('Scan this QR code with Telegram on your phone:')
  console.log('  Telegram → Settings → Devices → Link Desktop Device')
  console.log(`  (Expires at ${expires.toLocaleTimeString()})`)
  console.log('')
  qrcode.generate(url, { small: true })
}

export async function loginInteractive(opts: LoginOptions = {}): Promise<AuthSession> {
  const paths = getProfilePaths(opts.profile)
  let credentials = await loadCredentials({
    profile: paths.profile,
    apiId: opts.apiId,
    apiHash: opts.apiHash,
  })

  if (!credentials || opts.reconfigureCredentials) {
    credentials = await promptAndSaveCredentials(paths.profile, credentials)
  }

  const client = await createTelegramClient({
    credentials,
    profile: paths.profile,
    enableUpdates: Boolean(opts.qr),
    rateLimiter: opts.rateLimiter,
  })

  try {
    let self: User

    if (opts.qr) {
      self = await client.start({
        qrCodeHandler: (url, expires) => {
          renderQrCode(url, expires)
        },
        password: async () =>
          password({
            message: 'Enter your Telegram 2FA cloud password:',
            mask: '*',
          }),
        invalidCodeCallback: (type) => {
          console.error(`Invalid ${type}. Please try again.`)
        },
      })
    } else {
      self = await client.start({
        phone: async () =>
          input({
            message: 'Enter your phone number (international format, e.g. +15551234567):',
            validate: (v) =>
              /^\+?[0-9\s\-()]{6,20}$/.test(v.trim())
                ? true
                : 'Enter a valid phone number in international format.',
          }),
        codeSentCallback: (sent) => {
          console.log(`Login code sent via ${sent.type}.`)
        },
        code: async () =>
          input({
            message: 'Enter the login code you received:',
            validate: (v) => (v.trim().length > 0 ? true : 'Code cannot be empty.'),
          }),
        password: async () =>
          password({
            message: 'Enter your Telegram 2FA cloud password:',
            mask: '*',
          }),
        invalidCodeCallback: (type) => {
          console.error(`Invalid ${type}. Please try again.`)
        },
      })
    }

    if (opts.qr) {
      try {
        await client.stopUpdatesLoop()
      } catch {
        // Ignore if updates loop was not running
      }
    }

    await secureSessionFiles(paths.sessionFile)
    return {
      client,
      self,
      credentials,
      profile: paths.profile,
      ...(opts.rateLimiter ? { rateLimiter: opts.rateLimiter } : {}),
    }
  } catch (err) {
    await destroyClientSafely(client)
    throw err
  }
}

export async function connectExistingSession(opts: {
  profile?: string
  apiId?: number
  apiHash?: string
  rateLimiter?: TelegramRateLimiter
}): Promise<AuthSession | null> {
  const paths = getProfilePaths(opts.profile)
  const credentials = await loadCredentials({
    profile: paths.profile,
    apiId: opts.apiId,
    apiHash: opts.apiHash,
  })
  if (!credentials) {
    return null
  }
  if (!(await fileExists(paths.sessionFile))) {
    return null
  }

  const client = await createTelegramClient({
    credentials,
    profile: paths.profile,
    enableUpdates: false,
    rateLimiter: opts.rateLimiter,
  })

  try {
    await client.connect()
    const self = await client.getMe()
    return {
      client,
      self,
      credentials,
      profile: paths.profile,
      ...(opts.rateLimiter ? { rateLimiter: opts.rateLimiter } : {}),
    }
  } catch (err) {
    await destroyClientSafely(client)
    if (isUnauthorizedSessionError(err)) {
      return null
    }
    throw err
  }
}

function isUnauthorizedSessionError(err: unknown): boolean {
  if (tl.RpcError.is(err)) {
    return (
      err.code === 401 ||
      err.text === 'AUTH_KEY_UNREGISTERED' ||
      err.text === 'AUTH_KEY_INVALID' ||
      err.text === 'SESSION_EXPIRED' ||
      err.text === 'SESSION_REVOKED' ||
      err.text === 'SESSION_PASSWORD_NEEDED' ||
      err.text === 'USER_DEACTIVATED' ||
      err.text === 'USER_DEACTIVATED_BAN'
    )
  }
  if (err instanceof Error) {
    return /not logged in|unauthorized|auth_key|session_revoked|session_expired/i.test(err.message)
  }
  return false
}

export async function ensureAuthenticated(opts: {
  profile?: string
  apiId?: number
  apiHash?: string
  allowInteractiveLogin?: boolean
  qr?: boolean
  rateLimiter?: TelegramRateLimiter
}): Promise<AuthSession> {
  const existing = await connectExistingSession({
    profile: opts.profile,
    apiId: opts.apiId,
    apiHash: opts.apiHash,
    rateLimiter: opts.rateLimiter,
  })
  if (existing) {
    return existing
  }

  if (!opts.allowInteractiveLogin) {
    throw new Error(
      `Not logged in for profile "${opts.profile ?? 'default'}". Run "tg-export login" first.`,
    )
  }

  console.log('No active Telegram session found. Starting login...')
  return loginInteractive({
    profile: opts.profile,
    apiId: opts.apiId,
    apiHash: opts.apiHash,
    qr: opts.qr,
    rateLimiter: opts.rateLimiter,
  })
}

export async function logoutSession(opts: {
  profile?: string
  apiId?: number
  apiHash?: string
  deleteCredentials?: boolean
  interactive?: boolean
  rateLimiter?: TelegramRateLimiter
}): Promise<{ loggedOutRemotely: boolean; profile: string }> {
  const paths = getProfilePaths(opts.profile)
  let loggedOutRemotely = false

  let existing: AuthSession | null = null
  try {
    existing = await connectExistingSession({
      profile: paths.profile,
      apiId: opts.apiId,
      apiHash: opts.apiHash,
      rateLimiter: opts.rateLimiter,
    })
  } catch {
    // Allow local logout cleanup even when offline or server unreachable
    existing = null
  }

  if (existing) {
    try {
      await existing.client.logOut()
      loggedOutRemotely = true
    } catch {
      // Session may already be revoked; proceed with local cleanup
    } finally {
      await destroyClientSafely(existing.client)
    }
  }

  await removeSessionFiles(paths.sessionFile)

  let shouldDeleteCreds = Boolean(opts.deleteCredentials)
  if (!shouldDeleteCreds && opts.interactive && (await fileExists(paths.credentialsFile))) {
    shouldDeleteCreds = await confirm({
      message: 'Also remove saved API ID and API Hash for this profile?',
      default: false,
    })
  }

  if (shouldDeleteCreds) {
    const fs = await import('node:fs/promises')
    await fs.rm(paths.credentialsFile, { force: true })
  }

  return { loggedOutRemotely, profile: paths.profile }
}

export function formatUserIdentity(user: User): string {
  const parts: string[] = [user.displayName || `User ${user.id}`]
  if (user.username) parts.push(`@${user.username}`)
  if (user.phoneNumber) parts.push(`+${user.phoneNumber.replace(/^\+/, '')}`)
  parts.push(`(id: ${user.id})`)
  return parts.join(' ')
}
