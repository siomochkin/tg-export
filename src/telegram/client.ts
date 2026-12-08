import { TelegramClient } from '@mtcute/node'
import type { TelegramCredentials } from '../config/credentials.js'
import { ensureSecureDir, getProfilePaths, secureSessionFiles } from '../config/paths.js'
import { EXPORTER_VERSION } from '../export/schema.js'

export interface CreateClientOptions {
  credentials: TelegramCredentials
  profile?: string
  /**
   * Keep updates enabled during QR login (requires updateLoginToken).
   * Disable updates during read-only exports for lower overhead.
   */
  enableUpdates?: boolean
  logLevel?: number
}

export async function createTelegramClient(
  opts: CreateClientOptions,
): Promise<TelegramClient> {
  const paths = getProfilePaths(opts.profile)
  await ensureSecureDir(paths.profileDir)

  const client = new TelegramClient({
    apiId: opts.credentials.apiId,
    apiHash: opts.credentials.apiHash,
    storage: paths.sessionFile,
    disableUpdates: !opts.enableUpdates,
    logLevel: opts.logLevel ?? 0,
    initConnectionOptions: {
      deviceModel: 'telegram-exporter CLI',
      appVersion: EXPORTER_VERSION,
    },
  })

  await secureSessionFiles(paths.sessionFile)
  return client
}

export async function destroyClientSafely(client: TelegramClient | null | undefined): Promise<void> {
  if (!client) return
  try {
    await client.destroy()
  } catch {
    // Ignore errors during cleanup
  }
}
