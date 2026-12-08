import fs from 'node:fs/promises'
import { input, password } from '@inquirer/prompts'
import { fileExists, getProfilePaths, writeSecureFile } from './paths.js'

export interface TelegramCredentials {
  apiId: number
  apiHash: string
}

export interface LoadCredentialsOptions {
  profile?: string
  apiId?: number
  apiHash?: string
}

export function validateApiId(raw: string | number): number {
  const parsed = typeof raw === 'number' ? raw : Number(raw.trim())
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error('Telegram API ID must be a positive integer.')
  }
  return parsed
}

export function validateApiHash(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length < 16 || !/^[a-fA-F0-9]+$/.test(trimmed)) {
    throw new Error('Telegram API Hash must be a valid hexadecimal string from my.telegram.org.')
  }
  return trimmed
}

export async function readSavedCredentials(
  profile?: string,
): Promise<TelegramCredentials | null> {
  const paths = getProfilePaths(profile)
  if (!(await fileExists(paths.credentialsFile))) {
    return null
  }
  try {
    const raw = await fs.readFile(paths.credentialsFile, 'utf8')
    const parsed = JSON.parse(raw) as Partial<TelegramCredentials>
    if (typeof parsed.apiId === 'number' && typeof parsed.apiHash === 'string') {
      return {
        apiId: validateApiId(parsed.apiId),
        apiHash: validateApiHash(parsed.apiHash),
      }
    }
    return null
  } catch {
    return null
  }
}

export async function saveCredentials(
  credentials: TelegramCredentials,
  profile?: string,
): Promise<void> {
  const paths = getProfilePaths(profile)
  const payload = JSON.stringify(
    {
      apiId: validateApiId(credentials.apiId),
      apiHash: validateApiHash(credentials.apiHash),
    },
    null,
    2,
  )
  await writeSecureFile(paths.credentialsFile, `${payload}\n`)
}

export async function loadCredentials(
  opts: LoadCredentialsOptions = {},
): Promise<TelegramCredentials | null> {
  const envApiId = process.env.TG_API_ID ?? process.env.TELEGRAM_API_ID
  const envApiHash = process.env.TG_API_HASH ?? process.env.TELEGRAM_API_HASH

  const hasExplicitApiId = opts.apiId !== undefined || (envApiId !== undefined && envApiId.trim() !== '')
  const hasExplicitApiHash =
    opts.apiHash !== undefined || (envApiHash !== undefined && envApiHash.trim() !== '')

  const explicitApiId = hasExplicitApiId
    ? validateApiId(opts.apiId !== undefined ? opts.apiId : envApiId!)
    : undefined
  const explicitApiHash = hasExplicitApiHash
    ? validateApiHash(opts.apiHash !== undefined ? opts.apiHash : envApiHash!)
    : undefined

  if (explicitApiId !== undefined && explicitApiHash !== undefined) {
    return {
      apiId: explicitApiId,
      apiHash: explicitApiHash,
    }
  }

  const saved = await readSavedCredentials(opts.profile)
  if (!saved) {
    return null
  }

  return {
    apiId: explicitApiId ?? saved.apiId,
    apiHash: explicitApiHash ?? saved.apiHash,
  }
}

export async function promptAndSaveCredentials(
  profile?: string,
  existing?: TelegramCredentials | null,
): Promise<TelegramCredentials> {
  console.log('')
  console.log('Telegram MTProto API credentials are required to connect your personal account.')
  console.log('You can obtain them once at: https://my.telegram.org/apps')
  console.log('')

  const apiIdStr = await input({
    message: 'Enter your Telegram API ID:',
    default: existing ? String(existing.apiId) : undefined,
    validate: (val) => {
      try {
        validateApiId(val)
        return true
      } catch (err) {
        return err instanceof Error ? err.message : 'Invalid API ID'
      }
    },
  })

  const apiHashStr = await password({
    message: 'Enter your Telegram API Hash:',
    mask: '*',
    validate: (val) => {
      try {
        validateApiHash(val)
        return true
      } catch (err) {
        return err instanceof Error ? err.message : 'Invalid API Hash'
      }
    },
  })

  const creds: TelegramCredentials = {
    apiId: validateApiId(apiIdStr),
    apiHash: validateApiHash(apiHashStr),
  }

  await saveCredentials(creds, profile)
  return creds
}
