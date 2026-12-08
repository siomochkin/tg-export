import crypto from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'
import type { ExportedMessage } from '../schema.js'

const APPEND_CHUNK_SIZE = 1000

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err
}

export async function appendMessagesJsonl(
  filePath: string,
  messages: ExportedMessage[],
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  if (messages.length === 0) {
    return
  }

  for (let i = 0; i < messages.length; i += APPEND_CHUNK_SIZE) {
    const chunk = messages.slice(i, i + APPEND_CHUNK_SIZE)
    const payload = `${chunk.map((msg) => JSON.stringify(msg)).join('\n')}\n`
    await fs.appendFile(filePath, payload, 'utf8')
  }
}

export async function readMessagesJsonl(
  filePath: string,
): Promise<ExportedMessage[]> {
  let handle: fs.FileHandle
  try {
    handle = await fs.open(filePath, 'r')
  } catch (err) {
    if (isErrnoException(err) && err.code === 'ENOENT') {
      return []
    }
    throw err
  }

  const messages: ExportedMessage[] = []
  let lineNumber = 0
  const stream = handle.createReadStream({ encoding: 'utf8' })
  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity,
  })

  try {
    for await (const line of rl) {
      lineNumber += 1
      const trimmed = line.trim()
      if (!trimmed) {
        continue
      }
      try {
        messages.push(JSON.parse(trimmed) as ExportedMessage)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        throw new Error(
          `Failed to parse JSONL at ${filePath}:${lineNumber}: ${reason}`,
        )
      }
    }
  } finally {
    rl.close()
    await handle.close().catch(() => {})
  }

  return messages
}

export function deduplicateAndSortMessages(
  messages: ExportedMessage[],
): ExportedMessage[] {
  const deduped = new Map<string, ExportedMessage>()
  for (const msg of messages) {
    const key = `${msg.sourceChatId}:${msg.id}`
    const existing = deduped.get(key)

    let normalized = msg
    if (msg.comments && msg.comments.length > 0) {
      const mergedComments =
        existing?.comments && existing.comments.length > 0
          ? [...existing.comments, ...msg.comments]
          : msg.comments
      normalized = {
        ...msg,
        comments: deduplicateAndSortMessages(mergedComments),
      }
    } else if (existing?.comments && existing.comments.length > 0) {
      normalized = {
        ...msg,
        comments: deduplicateAndSortMessages(existing.comments),
      }
    }

    deduped.set(key, normalized)
  }

  return Array.from(deduped.values()).sort((a, b) => {
    const aMigrated = a.isFromMigratedGroup ? 0 : 1
    const bMigrated = b.isFromMigratedGroup ? 0 : 1
    if (aMigrated !== bMigrated) {
      return aMigrated - bMigrated
    }
    if (a.dateUnix !== b.dateUnix) {
      return a.dateUnix - b.dateUnix
    }
    if (a.id !== b.id) {
      return a.id - b.id
    }
    return a.sourceChatId - b.sourceChatId
  })
}

async function writeChunk(
  stream: fsSync.WriteStream,
  chunk: string,
): Promise<void> {
  if (!stream.write(chunk, 'utf8')) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        stream.off('error', onError)
        resolve()
      }
      const onError = (err: Error) => {
        stream.off('drain', onDrain)
        reject(err)
      }
      stream.once('drain', onDrain)
      stream.once('error', onError)
    })
  }
}

async function closeWriteStream(stream: fsSync.WriteStream): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onFinish = () => {
      stream.off('error', onError)
      resolve()
    }
    const onError = (err: Error) => {
      stream.off('finish', onFinish)
      reject(err)
    }
    stream.once('finish', onFinish)
    stream.once('error', onError)
    stream.end()
  })
}

export async function rewriteCanonicalJsonl(
  filePath: string,
  messages: ExportedMessage[],
): Promise<ExportedMessage[]> {
  const canonical = deduplicateAndSortMessages(messages)
  await fs.mkdir(path.dirname(filePath), { recursive: true })

  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
  const tmpPath = `${filePath}.tmp.${suffix}`
  const stream = fsSync.createWriteStream(tmpPath, { encoding: 'utf8' })
  let streamError: Error | null = null
  stream.on('error', (err) => {
    streamError = err
  })

  try {
    let buffer: string[] = []
    for (const msg of canonical) {
      if (streamError) {
        throw streamError
      }
      buffer.push(JSON.stringify(msg))
      if (buffer.length >= APPEND_CHUNK_SIZE) {
        await writeChunk(stream, `${buffer.join('\n')}\n`)
        buffer = []
      }
    }
    if (buffer.length > 0) {
      if (streamError) {
        throw streamError
      }
      await writeChunk(stream, `${buffer.join('\n')}\n`)
    }
    if (streamError) {
      throw streamError
    }
    await closeWriteStream(stream)
    if (streamError) {
      throw streamError
    }
    await fs.rename(tmpPath, filePath)
  } catch (err) {
    stream.destroy()
    await fs.rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }

  return canonical
}
