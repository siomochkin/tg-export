import type { ExportGroupResult } from '../export/runner.js'
import type { ExportProgressEvent } from '../export/schema.js'

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B'
  }

  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const
  let value = bytes
  let unitIndex = 0

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex++
  }

  const unit = units[unitIndex] ?? 'B'
  if (unitIndex === 0) {
    return `${Math.round(value)} B`
  }

  const formatted = value >= 100 ? value.toFixed(0) : value.toFixed(1)
  return `${formatted.replace(/\.0$/, '')} ${unit}`
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '0s'
  }

  if (ms < 1000) {
    return `${Math.round(ms)}ms`
  }

  const totalSeconds = ms / 1000
  if (totalSeconds < 60) {
    return `${totalSeconds.toFixed(1).replace(/\.0$/, '')}s`
  }

  const wholeSeconds = Math.floor(totalSeconds)
  const hours = Math.floor(wholeSeconds / 3600)
  const minutes = Math.floor((wholeSeconds % 3600) / 60)
  const seconds = wholeSeconds % 60

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`
  }
  return `${minutes}m ${seconds}s`
}

const PHASE_LABELS: Record<string, string> = {
  metadata: 'Fetching chat details',
  topics: 'Fetching forum topics',
  members: 'Fetching member directory',
  messages: 'Exporting messages',
  migrated_messages: 'Exporting pre-migration history',
  comments: 'Fetching comments',
  media: 'Downloading media',
  avatars: 'Downloading avatars',
  writers: 'Writing export files',
  done: 'Done',
}

interface MediaSnapshot {
  downloaded: number
  deduplicated: number
  skipped: number
  failed: number
  totalQueued: number
  bytesDownloaded: number
}

export interface CliProgressReporterOptions {
  stream?: NodeJS.WriteStream
  isTTY?: boolean
}

export class CliProgressReporter {
  private readonly stream: NodeJS.WriteStream
  private readonly isTTY: boolean

  private activeLineLength = 0
  private currentPhase = ''
  private currentPhaseDetail: string | undefined
  private fetchedMessages = 0
  private migratedMessages = 0
  private currentDate: string | undefined
  private media: MediaSnapshot = {
    downloaded: 0,
    deduplicated: 0,
    skipped: 0,
    failed: 0,
    totalQueued: 0,
    bytesDownloaded: 0,
  }
  private lastNonTtyLoggedMessages = 0
  private loggedMessagesPhase = false
  private loggedCommentsPhase = false
  private lastTtyRenderAt = 0
  private floodWaitTimer: ReturnType<typeof setInterval> | null = null
  private inFloodWait = false
  private isTakeoutActive = false
  private rateLimitInfoLogged = false
  private floodWaitCount = 0
  private floodWaitTotalSeconds = 0
  private lastAdaptedSummary: string | undefined
  private lastNonTtyFloodWaitAt = 0
  private lastNonTtyFloodWaitWindowEnd = 0

  constructor(opts: CliProgressReporterOptions = {}) {
    this.stream = opts.stream ?? process.stdout
    this.isTTY = opts.isTTY ?? Boolean(this.stream.isTTY)
  }

  handleEvent = (event: ExportProgressEvent): void => {
    switch (event.type) {
      case 'group_start': {
        this.stopFloodWaitTimer()
        this.clearStatusLine()
        this.resetGroupState()
        const header = `[${event.groupIndex + 1}/${event.groupTotal}] Exporting "${event.group.title}" (${event.group.kind}, id: ${event.group.id})`
        this.writeLine('')
        this.writeLine(header)
        this.writeLine(`  Output: ${event.outputDir}`)
        break
      }

      case 'phase': {
        this.stopFloodWaitTimer()
        this.currentPhase = event.phase
        this.currentPhaseDetail = event.detail
        if (event.phase === 'done') {
          this.clearStatusLine()
          return
        }
        const label = PHASE_LABELS[event.phase] ?? event.phase
        const text = event.detail
          ? event.phase === 'comments'
            ? `${label} (${event.detail})`
            : `${label}: ${event.detail}`
          : label
        if (this.isTTY) {
          this.renderStatusLine(`  ${text}...`, true)
        } else {
          if (event.phase === 'comments') {
            if (this.loggedCommentsPhase) {
              return
            }
            this.loggedCommentsPhase = true
          } else if (event.phase === 'messages') {
            if (!event.detail && this.loggedMessagesPhase) {
              return
            }
            this.loggedMessagesPhase = true
          }
          this.writeLine(`  [${event.phase}] ${text}`)
        }
        break
      }

      case 'messages_progress': {
        const hadActiveWait = this.inFloodWait || this.floodWaitTimer !== null
        this.stopFloodWaitTimer()
        if (this.currentPhase === 'comments' || !this.currentPhase) {
          this.currentPhase = 'messages'
          this.currentPhaseDetail = undefined
        }
        this.fetchedMessages = event.fetchedCount
        this.migratedMessages = event.migratedCount
        this.currentDate = event.currentDate
        if (this.isTTY) {
          this.renderLiveMetrics(hadActiveWait)
        } else if (
          event.fetchedCount > 0 &&
          event.fetchedCount - this.lastNonTtyLoggedMessages >= 250
        ) {
          this.lastNonTtyLoggedMessages = event.fetchedCount
          this.writeLine(`  ${this.buildMetricsSummary()}`)
        }
        break
      }

      case 'media_progress': {
        const hadActiveWait = this.inFloodWait || this.floodWaitTimer !== null
        this.stopFloodWaitTimer()
        this.media = {
          downloaded: event.downloaded,
          deduplicated: event.deduplicated,
          skipped: event.skipped,
          failed: event.failed,
          totalQueued: event.totalQueued,
          bytesDownloaded: event.bytesDownloaded,
        }
        if (this.isTTY) {
          this.renderLiveMetrics(hadActiveWait)
        }
        break
      }

      case 'rate_limit_info': {
        this.isTakeoutActive = event.isTakeout
        if (!this.rateLimitInfoLogged) {
          this.stopFloodWaitTimer()
          this.clearStatusLine()
          this.rateLimitInfoLogged = true
          this.writeLine(`Rate limits: ${event.summary}`)
        }
        break
      }

      case 'flood_wait': {
        this.stopFloodWaitTimer()
        if (event.isTakeout !== undefined) {
          this.isTakeoutActive = event.isTakeout
        }
        this.floodWaitCount++
        this.floodWaitTotalSeconds += event.seconds
        const trimmedAdapted = event.adaptedRateSummary?.trim()
        if (trimmedAdapted) {
          this.lastAdaptedSummary = event.bucket
            ? `${event.bucket}: ${trimmedAdapted}`
            : trimmedAdapted
        }

        const adaptedSuffix = trimmedAdapted ? ` (auto-pacing: ${trimmedAdapted})` : ''

        if (this.isTTY) {
          this.inFloodWait = true
          let remaining = Math.ceil(event.seconds)
          if (remaining <= 0) {
            this.renderStatusLine(`  ${this.buildMetricsSummary()} | resuming...`, true)
          } else {
            const renderWait = (sec: number): void => {
              this.renderStatusLine(
                `  ${this.buildMetricsSummary()} | rate-limit wait ${sec}s${adaptedSuffix}`,
                true,
              )
            }
            renderWait(remaining)
            this.floodWaitTimer = setInterval(() => {
              remaining--
              if (remaining <= 0) {
                if (this.floodWaitTimer) {
                  clearInterval(this.floodWaitTimer)
                  this.floodWaitTimer = null
                }
                this.renderStatusLine(`  ${this.buildMetricsSummary()} | resuming...`, true)
              } else {
                renderWait(remaining)
              }
            }, 1000)
            this.floodWaitTimer.unref?.()
          }
        } else {
          const now = Date.now()
          const windowEnd = now + Math.max(0, event.seconds) * 1000
          const isDuplicate =
            this.lastNonTtyFloodWaitAt > 0 &&
            now - this.lastNonTtyFloodWaitAt <= 2_000 &&
            windowEnd <= this.lastNonTtyFloodWaitWindowEnd + 2_000
          if (!isDuplicate) {
            this.lastNonTtyFloodWaitAt = now
            this.lastNonTtyFloodWaitWindowEnd = windowEnd
            this.writeLine(
              `  [rate-limit] Waiting ${event.seconds}s (${event.reason})${adaptedSuffix}`,
            )
          }
        }
        break
      }

      case 'warning': {
        this.stopFloodWaitTimer()
        this.clearStatusLine()
        this.writeLine(`  [warning] ${event.message}`)
        break
      }

      case 'group_complete': {
        this.stopFloodWaitTimer()
        this.clearStatusLine()
        const status = event.interrupted ? 'Interrupted (checkpoint saved)' : 'Completed'
        const s = event.stats
        const parts = [
          `${s.totalMessages.toLocaleString('en-US')} msgs`,
          `${s.ownerMessages.toLocaleString('en-US')} yours`,
        ]
        if ((s.commentsCount ?? 0) > 0) {
          parts.push(`${(s.commentsCount ?? 0).toLocaleString('en-US')} comments`)
        }
        parts.push(
          `${s.mediaDownloaded.toLocaleString('en-US')} media (${formatBytes(s.bytesDownloaded)})`,
        )
        if (s.mediaDeduplicated > 0) {
          parts.push(`${s.mediaDeduplicated.toLocaleString('en-US')} dedup`)
        }
        if (s.mediaFailed > 0) {
          parts.push(`${s.mediaFailed.toLocaleString('en-US')} failed`)
        }
        if (s.floodWaitsCount && s.floodWaitsCount > 0) {
          parts.push(
            `${s.floodWaitsCount.toLocaleString('en-US')} rate-limit wait(s) (${Math.round(s.floodWaitTotalSeconds ?? 0)}s)`,
          )
        }
        this.writeLine(`  ${status} in ${formatDuration(s.durationMs)} — ${parts.join(', ')}`)
        break
      }
    }
  }

  printSummary(results: ExportGroupResult[]): void {
    this.stopFloodWaitTimer()
    this.clearStatusLine()

    if (results.length === 0) {
      this.writeLine('\nNo chats were exported.')
      return
    }

    this.writeLine('\nExport Summary')
    this.writeLine('==============')

    const hasComments = results.some((r) => (r.stats.commentsCount ?? 0) > 0)
    const headers = [
      'Chat',
      'Type',
      'Status',
      'Messages',
      ...(hasComments ? ['Comments'] : []),
      'Yours',
      'Media (dl/dedup/fail)',
      'Size',
      'Formats',
      'Output',
    ]
    const numericHeaders = new Set(['Messages', 'Comments', 'Yours', 'Size'])

    const rows = results.map((r) => {
      const s = r.stats
      const status = r.interrupted ? 'PARTIAL' : 'OK'
      const mediaCol = `${s.mediaDownloaded}/${s.mediaDeduplicated}/${s.mediaFailed}`
      return [
        truncate(r.chat.title, 28),
        r.chat.kind,
        status,
        s.totalMessages.toLocaleString('en-US'),
        ...(hasComments ? [(s.commentsCount ?? 0).toLocaleString('en-US')] : []),
        s.ownerMessages.toLocaleString('en-US'),
        mediaCol,
        formatBytes(s.bytesDownloaded),
        r.manifest.formats.join(','),
        r.outputDir,
      ]
    })

    const colWidths = headers.map((header, idx) => {
      let maxLen = header.length
      for (const row of rows) {
        const cell = row[idx] ?? ''
        if (cell.length > maxLen) maxLen = cell.length
      }
      return maxLen
    })

    const formatRow = (cols: string[]) =>
      cols
        .map((cell, idx) => {
          const width = colWidths[idx] ?? cell.length
          const header = headers[idx] ?? ''
          return numericHeaders.has(header) ? cell.padStart(width) : cell.padEnd(width)
        })
        .join('  ')

    this.writeLine(formatRow(headers))
    this.writeLine(colWidths.map((w) => '-'.repeat(w)).join('  '))
    for (const row of rows) {
      this.writeLine(formatRow(row))
    }

    const totalMessages = results.reduce((sum, r) => sum + r.stats.totalMessages, 0)
    const totalComments = results.reduce((sum, r) => sum + (r.stats.commentsCount ?? 0), 0)
    const totalOwner = results.reduce((sum, r) => sum + r.stats.ownerMessages, 0)
    const totalDownloaded = results.reduce((sum, r) => sum + r.stats.mediaDownloaded, 0)
    const totalDedup = results.reduce((sum, r) => sum + r.stats.mediaDeduplicated, 0)
    const totalFailed = results.reduce((sum, r) => sum + r.stats.mediaFailed, 0)
    const totalBytes = results.reduce((sum, r) => sum + r.stats.bytesDownloaded, 0)
    const totalDurationMs = results.reduce((sum, r) => sum + r.stats.durationMs, 0)
    const anyInterrupted = results.some((r) => r.interrupted)
    const statsFloodWaits = results.reduce((sum, r) => sum + (r.stats.floodWaitsCount ?? 0), 0)
    const statsFloodWaitSeconds = results.reduce(
      (sum, r) => sum + (r.stats.floodWaitTotalSeconds ?? 0),
      0,
    )
    const totalFloodWaits = Math.max(statsFloodWaits, this.floodWaitCount)
    const totalFloodWaitSeconds = Math.max(statsFloodWaitSeconds, this.floodWaitTotalSeconds)
    const isTakeoutActive =
      this.isTakeoutActive || results.some((r) => Boolean(r.manifest.options.useTakeout))

    const commentsSummary =
      totalComments > 0 ? ` · ${totalComments.toLocaleString('en-US')} comments` : ''

    this.writeLine('')
    this.writeLine(
      `Total: ${results.length} chat(s) · ${totalMessages.toLocaleString('en-US')} messages (${totalOwner.toLocaleString('en-US')} yours)${commentsSummary} · ` +
        `${totalDownloaded.toLocaleString('en-US')} media (${totalDedup.toLocaleString('en-US')} dedup, ${totalFailed.toLocaleString('en-US')} failed) · ` +
        `${formatBytes(totalBytes)} · ${formatDuration(totalDurationMs)}`,
    )

    if (totalFloodWaits > 0) {
      const adaptedNote = this.lastAdaptedSummary
        ? ` (auto-paced to ${this.lastAdaptedSummary})`
        : ''
      this.writeLine(
        `Rate limits: ${totalFloodWaits.toLocaleString('en-US')} wait(s), ${Math.round(totalFloodWaitSeconds)}s total${adaptedNote}`,
      )
      if (!isTakeoutActive && totalMessages >= 10_000) {
        this.writeLine(
          'Tip: For large chats, pass --takeout for relaxed Telegram export limits, or tune --rate-preset / --history-rate.',
        )
      }
    }

    if (anyInterrupted) {
      this.writeLine('Tip: Export was interrupted. Re-run the same command to resume from the saved checkpoint.')
    }
    if (totalFailed > 0) {
      this.writeLine('Tip: Some media downloads failed. Re-run with --retry-failed to retry only failed attachments.')
    }
  }

  clearActiveWait(): void {
    this.stopFloodWaitTimer()
    this.clearStatusLine()
  }

  dispose(): void {
    this.stopFloodWaitTimer()
    this.clearStatusLine()
  }

  private resetGroupState(): void {
    this.currentPhase = ''
    this.currentPhaseDetail = undefined
    this.fetchedMessages = 0
    this.migratedMessages = 0
    this.currentDate = undefined
    this.lastNonTtyLoggedMessages = 0
    this.loggedMessagesPhase = false
    this.loggedCommentsPhase = false
    this.lastNonTtyFloodWaitAt = 0
    this.lastNonTtyFloodWaitWindowEnd = 0
    this.media = {
      downloaded: 0,
      deduplicated: 0,
      skipped: 0,
      failed: 0,
      totalQueued: 0,
      bytesDownloaded: 0,
    }
  }

  private buildMetricsSummary(): string {
    const phaseLabel = PHASE_LABELS[this.currentPhase] ?? (this.currentPhase || 'Exporting')
    const parts: string[] = [phaseLabel]

    if (this.fetchedMessages > 0) {
      const migratedSuffix =
        this.migratedMessages > 0 ? ` (${this.migratedMessages.toLocaleString('en-US')} migrated)` : ''
      parts.push(`${this.fetchedMessages.toLocaleString('en-US')} msgs${migratedSuffix}`)
    }

    if (this.currentDate) {
      parts.push(`at ${this.currentDate.slice(0, 10)}`)
    }

    const mediaTotal =
      this.media.downloaded + this.media.deduplicated + this.media.skipped + this.media.failed
    if (mediaTotal > 0 || this.media.totalQueued > 0) {
      const mediaSummary = [
        `media ${this.media.downloaded} dl`,
        this.media.deduplicated > 0 ? `${this.media.deduplicated} dedup` : null,
        this.media.failed > 0 ? `${this.media.failed} fail` : null,
        this.media.bytesDownloaded > 0 ? formatBytes(this.media.bytesDownloaded) : null,
      ]
        .filter((item): item is string => item !== null)
        .join(', ')
      parts.push(mediaSummary)
    } else if (this.currentPhaseDetail) {
      parts.push(this.currentPhaseDetail)
    }

    return parts.join(' | ')
  }

  private renderLiveMetrics(force: boolean): void {
    const now = Date.now()
    if (!force && now - this.lastTtyRenderAt < 80) {
      return
    }
    this.lastTtyRenderAt = now
    this.renderStatusLine(`  ${this.buildMetricsSummary()}`, true)
  }

  private renderStatusLine(text: string, force: boolean): void {
    if (!this.isTTY) {
      if (force) this.writeLine(text)
      return
    }
    const maxCols = typeof this.stream.columns === 'number' && this.stream.columns > 10
      ? this.stream.columns - 1
      : 120
    const clipped = truncate(text, maxCols)
    const padding =
      this.activeLineLength > clipped.length
        ? ' '.repeat(this.activeLineLength - clipped.length)
        : ''
    this.stream.write(`\r${clipped}${padding}`)
    this.activeLineLength = clipped.length
  }

  private clearStatusLine(): void {
    if (!this.isTTY || this.activeLineLength === 0) return
    this.stream.write(`\r${' '.repeat(this.activeLineLength)}\r`)
    this.activeLineLength = 0
  }

  private writeLine(line: string): void {
    this.stream.write(`${line}\n`)
  }

  private stopFloodWaitTimer(): void {
    if (this.floodWaitTimer) {
      clearInterval(this.floodWaitTimer)
      this.floodWaitTimer = null
    }
    this.inFloodWait = false
  }
}

function truncate(input: string, maxLength: number): string {
  if (input.length <= maxLength) return input
  if (maxLength <= 1) return input.slice(0, maxLength)
  return `${input.slice(0, maxLength - 1)}…`
}
