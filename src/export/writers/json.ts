import crypto from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  EXPORT_SCHEMA_VERSION,
  type ExportManifest,
  type ExportedChat,
  type ExportedMessage,
  type ExportedSender,
  type ExportedTopic,
} from '../schema.js'
import { deduplicateAndSortMessages } from './jsonl.js'

export interface ExportWriterPayload {
  chat: ExportedChat
  topics: ExportedTopic[]
  senders: Record<string, ExportedSender>
  messages: ExportedMessage[]
  manifest?: ExportManifest
}

function indentLines(value: string, spaces: number): string {
  const pad = ' '.repeat(spaces)
  return value.replace(/^/gm, pad)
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

export async function writeMessagesJson(
  filePath: string,
  payload: ExportWriterPayload,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })

  const schemaVersion = payload.manifest?.schemaVersion ?? EXPORT_SCHEMA_VERSION
  const exportedAt = payload.manifest?.exportedAt ?? new Date().toISOString()
  const messages = deduplicateAndSortMessages(payload.messages)

  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
  const tmpPath = `${filePath}.tmp.${suffix}`
  const stream = fsSync.createWriteStream(tmpPath, { encoding: 'utf8' })
  let streamError: Error | null = null
  stream.on('error', (err) => {
    streamError = err
  })

  try {
    const headerObj = {
      schemaVersion,
      exportedAt,
      chat: payload.chat,
      topics: payload.topics,
      senders: payload.senders,
    }
    const serializedHeader = JSON.stringify(headerObj, null, 2)
    // Remove the closing `\n}` so we can stream the `messages` array cleanly
    const prefix = `${serializedHeader.slice(0, -2)},\n  "messages": `
    await writeChunk(stream, prefix)

    if (messages.length === 0) {
      await writeChunk(stream, '[]\n}\n')
    } else {
      await writeChunk(stream, '[\n')
      const batchSize = 250
      let batch: string[] = []
      for (let i = 0; i < messages.length; i += 1) {
        if (streamError) {
          throw streamError
        }
        const msg = messages[i]
        if (!msg) continue
        const indented = indentLines(JSON.stringify(msg, null, 2), 4)
        const terminator = i < messages.length - 1 ? ',\n' : '\n'
        batch.push(`${indented}${terminator}`)
        if (batch.length >= batchSize) {
          await writeChunk(stream, batch.join(''))
          batch = []
        }
      }
      if (batch.length > 0) {
        await writeChunk(stream, batch.join(''))
      }
      await writeChunk(stream, '  ]\n}\n')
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
}
