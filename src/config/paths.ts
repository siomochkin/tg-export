import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_PROFILE = 'default'

export interface ProfilePaths {
  profile: string
  rootDir: string
  profileDir: string
  credentialsFile: string
  sessionFile: string
  rateLimitsFile: string
}

export function normalizeProfileName(raw?: string): string {
  const name = (raw ?? DEFAULT_PROFILE).trim()
  if (!name) return DEFAULT_PROFILE
  if (
    name === '.' ||
    name === '..' ||
    name.includes('..') ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)
  ) {
    throw new Error(
      `Invalid profile name "${name}". Start with a letter or number and use only letters, numbers, dots (no ".."), hyphens, and underscores.`,
    )
  }
  return name
}

export function getConfigRootDir(): string {
  if (process.env.TG_EXPORT_CONFIG_DIR) {
    return path.resolve(process.env.TG_EXPORT_CONFIG_DIR)
  }
  const xdgConfigHome = process.env.XDG_CONFIG_HOME
  if (xdgConfigHome) {
    return path.join(xdgConfigHome, 'telegram-exporter')
  }
  return path.join(os.homedir(), '.config', 'telegram-exporter')
}

export function getProfilePaths(profileName?: string): ProfilePaths {
  const profile = normalizeProfileName(profileName)
  const rootDir = getConfigRootDir()
  const profileDir = path.join(rootDir, 'profiles', profile)
  return {
    profile,
    rootDir,
    profileDir,
    credentialsFile: path.join(profileDir, 'credentials.json'),
    sessionFile: path.join(profileDir, 'session.db'),
    rateLimitsFile: path.join(profileDir, 'rate-limits.json'),
  }
}

export async function ensureSecureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 })
  try {
    await fs.chmod(dirPath, 0o700)
  } catch {
    // Ignore on filesystems that do not support POSIX chmod
  }
}

export async function writeSecureFile(
  filePath: string,
  content: string,
): Promise<void> {
  await ensureSecureDir(path.dirname(filePath))
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
  await fs.rename(tmpPath, filePath)
  try {
    await fs.chmod(filePath, 0o600)
  } catch {
    // Ignore on filesystems that do not support POSIX chmod
  }
}

export async function secureSessionFiles(sessionFile: string): Promise<void> {
  const candidates = [sessionFile, `${sessionFile}-wal`, `${sessionFile}-shm`, `${sessionFile}-journal`]
  for (const file of candidates) {
    try {
      await fs.chmod(file, 0o600)
    } catch {
      // File may not exist or chmod unsupported
    }
  }
}

export async function removeSessionFiles(sessionFile: string): Promise<void> {
  const candidates = [sessionFile, `${sessionFile}-wal`, `${sessionFile}-shm`, `${sessionFile}-journal`]
  for (const file of candidates) {
    try {
      await fs.rm(file, { force: true })
    } catch {
      // Ignore missing files
    }
  }
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}
