<img src="assets/icon.svg" width="64" height="64" alt="">

# telegram-exporter (`tg-export`)

A full-featured CLI tool to connect your personal Telegram account (via MTProto), interactively pick individual chats or **Export EVERYTHING** in one click, and export complete message histories, channel comments, senders, avatars, and media attachments across **all Telegram chat types** into structured archives and an offline searchable viewer.

## Features

- **All 9 Telegram chat types**:
  - **Private messages** (`private`) — 1:1 personal conversations
  - **Saved Messages** (`saved`) — your personal cloud notes, including original source chat attribution (`savedPeerName`)
  - **Bots** (`bot`) — full bot conversations, including inline & reply keyboard buttons (`replyMarkup`)
  - **Broadcast channels** (`channel`) — channel posts with view/forward/comment counts, author signatures, and optional comment export
  - **Channel DMs / Monoforums** (`monoforum`) — direct messages sent to channel inboxes
  - **Basic groups** (`group`) — legacy group chats
  - **Supergroups** (`supergroup`) — full supergroup histories with member roles/ranks
  - **Forum supergroups** (`forum`) — full topic metadata (`topics.json`) and message-to-topic mapping
  - **Gigagroups** (`gigagroup`) — large broadcast-style supergroups
  - Plus **archived chats** (included by default; exclude with `--no-archived`).
  > **Note on Secret Chats & Communities**: Telegram **Secret Chats** are device-local end-to-end encrypted chats not stored on Telegram's cloud servers, so no MTProto cloud client can export them. Telegram **Communities** are organizational containers rather than direct message histories; their individual groups and channels are discovered and exported directly.
- **One-click "Export EVERYTHING"**: Launch `tg-export` for an interactive category picker with a top-level **`★ Export EVERYTHING`** option, or run `tg-export export --all` (alias `--export-everything`) to back up every accessible chat in one pass.
- **Automatic folder-by-type organization**: By default, exports are neatly organized into `private/`, `saved/`, `bots/`, `channels/`, `groups/`, and `monoforums/` subfolders under `--out` (pass `--flat` to write all chat folders directly into `--out`).
- **Broadcast channel comments**: Choose how to handle channel discussion threads via `--channel-comments none|inline|separate|both` — export posts only, embed comments inline under each post, automatically export linked discussion groups separately, or both.
- **Resolve chats outside your dialog list**: `--chats` accepts chat IDs, `@usernames`, `+phone` numbers, and `me`/`self` (Saved Messages). Targets not present in your dialog list (such as public channels, bots, or users you haven't messaged) are resolved automatically via Telegram lookup.
- **Pre-migration history stitching**: Automatically detects supergroups upgraded from legacy basic groups and stitches their pre-migration history seamlessly in chronological order.
- **All senders including your own account**: Captures every participant and message sender (with roles/ranks, `@usernames`, phone numbers, and bot/deleted flags) and explicitly marks messages sent by the authenticated account owner (`fromSelf: true`, `isSelf: true`).
- **Complete media & avatar downloads**: Downloads photos, videos, voice messages, round video notes, audio files, animations/GIFs, stickers, documents, chat avatars, and sender avatars with `fileUniqueId` deduplication, atomic `.part` writes, and automatic `FILE_REFERENCE_EXPIRED` recovery.
- **Rich structured metadata**: Preserves Telegram formatting entities, replies and quoted excerpts, forwards, reactions, polls, locations/venues, contacts, webpage previews, dice, todos, games, invoices, call durations/missed-call reasons, bot inline/reply buttons, Saved Messages source peers, and service actions.
- **Multiple output formats**:
  - `messages.jsonl` — Canonical streaming JSON Lines archive (ideal for large histories, scripting, and incremental sync)
  - `messages.json` — Single structured JSON document
  - `export.md` — Clean, human-readable Markdown transcript with embedded relative media links, inline channel comments, and button rows
  - `export.html` — Self-contained, 100% offline Telegram-style HTML viewer with dark/light theme, live search (including inline comments), sender/topic/source-chat filters, "My messages only" toggle, channel post cards with collapsible comment threads, inline audio/video players, and photo lightbox
- **Resumable & incremental exports**: Checkpoints every batch to `state.json`. Press `Ctrl+C` safely at any time and re-run later to resume where you left off, or re-run after completion to fetch only new messages. Failed media items are tracked and can be retried with `--retry-failed`.
- **Proactive & adaptive rate limiting + Takeout support**: Built-in sliding-window MTProto pacing (`safe` preset by default) prevents `FLOOD_WAIT` errors before they happen, automatically switches to higher Telegram Takeout quotas under `--takeout`, auto-tunes via adaptive AIMD if Telegram ever pushes back, and supports full per-bucket customization via CLI flags, env vars, or `tg-export rate-limits`.
- **Multi-profile support**: Isolate multiple Telegram accounts cleanly via `--profile <name>`.

## Prerequisites

- **Node.js `>= 20.0.0`**
- **Telegram API ID and API Hash** from [my.telegram.org/apps](https://my.telegram.org/apps):
  1. Sign in at `https://my.telegram.org` with your phone number.
  2. Open **API development tools** and create an app (any app title/short name).
  3. Copy the numeric **App `api_id`** and hexadecimal **App `api_hash`**.

You can enter these interactively on first login, pass them via `--api-id` / `--api-hash`, or set environment variables `TG_API_ID` / `TG_API_HASH` (or `TELEGRAM_API_ID` / `TELEGRAM_API_HASH`).

## Installation

Install `tg-export` (and alias `telegram-exporter`) onto your `PATH` with a single command:

```bash
# Option 1: One-command installer (builds, installs globally or to ~/.local/bin, and configures PATH)
./install.sh

# Option 2: Standard npm global install from this directory
npm install -g .

# Option 3: Standard npm global install directly from a Git URL
npm install -g git+https://github.com/<owner>/<repo>.git
```

Verify the CLI is available on your `PATH`:

```bash
tg-export --version
tg-export --help
```

### Uninstall

```bash
./install.sh --uninstall
# or, if installed via npm:
npm uninstall -g telegram-exporter
```

### Development Mode (without global install)

```bash
npm install
npm run build
node dist/cli.js --help

# Or run TypeScript directly via tsx
npx tsx src/cli.ts --help
```

## Quick Start

```bash
# 1. Log in (phone + login code + optional 2FA password, or use --qr)
tg-export login

# 2. Launch the interactive chat picker (with category menu + "★ Export EVERYTHING")
tg-export
```

Or run directly with CLI flags:

```bash
# List all chats across all types with a per-type breakdown
tg-export list

# Filter listed chats by category alias or specific kinds
tg-export list --type dms
tg-export list --type channels,groups

# Export EVERYTHING across all chat types (organized into per-type subfolders)
tg-export export --all --format all --channel-comments inline --takeout --yes

# Export Saved Messages, a public channel (even if not in your dialogs), a phone contact, and a group
tg-export export --chats me,@telegram,+15551234567,-1001234567890 --format jsonl,json,html

# Re-render HTML and Markdown offline from an existing export folder
tg-export render ./exports/groups/Engineering_Team_-1001234567890 --format md,html
```

## Command Reference

### Global Options

Available on all commands:

| Option | Description |
| --- | --- |
| `--profile <name>` | Account profile name (default: `default`) |
| `--api-id <id>` | Telegram API ID (overrides env and saved credentials) |
| `--api-hash <hash>` | Telegram API Hash (overrides env and saved credentials) |

### `tg-export login`

Authenticate with Telegram and save a local SQLite session for the active profile.

```bash
tg-export login                  # Phone number + SMS/Telegram login code (+ 2FA if enabled)
tg-export login --qr             # Scan QR code from Telegram mobile (Settings -> Devices)
tg-export login --reconfigure    # Re-enter saved API ID and API Hash
```

### `tg-export whoami`

Display the authenticated account and session path for the active profile.

```bash
tg-export whoami
tg-export whoami --profile work
```

### `tg-export list`

Discover and list Telegram chats accessible by your account across all types, with a per-type count summary.

```bash
tg-export list
tg-export list --type dms
tg-export list --type groups
tg-export list --type channel,forum,bot
tg-export list --no-archived
tg-export list --json
```

Options:
- `--type <list>` — Filter by chat type or alias (default: `all`; see [Chat Type Filters](#chat-type-filters---type))
- `--no-archived` — Exclude archived chats
- `--json` — Print raw JSON array of discovered chats
- Plus all [rate-limit flags](#cli-flags-and-environment-variables) (`--rate-preset`, `--metadata-rate`, etc.)

### `tg-export export` (default command)

Select and export one or more chats (or your entire account). Running `tg-export` with no subcommand invokes `export`.

```bash
# Interactive category menu ("★ Export EVERYTHING", Private, Saved, Bots, Channels, Groups, Channel DMs)
tg-export

# Export EVERY accessible chat across all types (skips picker; confirms options unless --yes)
tg-export export --all
tg-export export --export-everything --format all --channel-comments both --takeout --yes

# Export only DMs and Saved Messages into a flat output directory
tg-export export --all --type dms --flat --out ./dm-backup --yes

# Export specific targets by ID, @username, +phone, or "me" (also resolves targets outside your dialogs!)
tg-export export --chats me,@public_channel,+15551234567,-1001234567890 --format all

# Export a broadcast channel with inline comments AND its linked discussion group separately
tg-export export --chats @my_channel --channel-comments both --format jsonl,html

# Backwards-compatible shortcut: export all group chats (group, supergroup, forum, gigagroup)
tg-export export --all-groups --from 2025-01-01 --max-media-size 50MB --takeout

# Export messages only (no media or avatars)
tg-export export --chats @mygroup --no-media --no-avatars

# Retry previously failed media downloads for an existing export
tg-export export --chats @mygroup --retry-failed

# Full re-export from scratch (ignores prior checkpoint)
tg-export export --chats @mygroup --full
```

Options:

| Option | Default | Description |
| --- | --- | --- |
| `--chats <targets>` | — | Comma-separated chat IDs, `@usernames`, `+phone` numbers, or `me`/`self` (automatically resolves chats outside dialogs) |
| `--all` | `false` | Export EVERY accessible chat across all types (respects `--type` and `--no-archived`) |
| `--export-everything` | `false` | Alias for `--all` |
| `--all-groups` | `false` | Export all discovered group chats (`group`, `supergroup`, `forum`, `gigagroup`) |
| `--type <list>` | `all` | Filter by chat kinds or aliases (comma-separated; see table below) |
| `--no-archived` | `false` | Exclude archived chats |
| `--out <dir>` | `./exports` | Root directory for exported chat folders |
| `--flat` | `false` | Write all chat folders directly under `--out` instead of per-type subfolders |
| `--format <list>` | `jsonl,json` | Comma-separated subset of `jsonl,json,md,html`, or `all` |
| `--channel-comments <mode>` | `none` | Broadcast channel comments handling: `none`, `inline`, `separate`, or `both` |
| `--no-media` | `false` | Skip downloading media attachments |
| `--no-avatars` | `false` | Skip downloading chat and sender profile avatars |
| `--media-types <list>` | all | Restrict downloads to specific categories: `photo`, `video`, `voice`, `video_note`, `audio`, `animation`, `sticker`, `document` |
| `--max-media-size <size>` | unlimited | Skip files larger than size (e.g. `50MB`, `1.5GB`, `512KB`) |
| `--from <date>` | — | Include messages on or after ISO 8601 date (e.g. `2024-01-01`) |
| `--to <date>` | — | Include messages on or before ISO 8601 date (e.g. `2025-12-31`) |
| `--no-migrated` | `false` | Do not include pre-migration basic-group history |
| `--takeout` | `false` | Use Telegram Takeout session for lower rate limits |
| `--concurrency <n>` | `3` | Concurrent media downloads per chat (`1`–`32`) |
| `--retry-failed` | `false` | Retry failed media records stored in `state.json` |
| `--full` | `false` | Ignore prior checkpoint and re-export from scratch |
| `--rate-preset <preset>` | `safe` | Rate-limit preset: `safe`, `balanced`, `fast`, or `unlimited` (see [Rate Limiting & Custom Limits](#rate-limiting--custom-limits)) |
| `--history-rate <rate>` | preset | Custom history request rate (e.g. `12/30s`, `0.5`, `30/min`, `unlimited`) |
| `--comments-rate <rate>` | preset | Custom channel comments request rate (e.g. `12/30s`) |
| `--members-rate <rate>` | preset | Custom member list request rate (e.g. `8/30s`) |
| `--media-rate <rate>` | preset | Custom media download request rate (e.g. `8/s`, `16/s`) |
| `--resolve-rate <rate>` | preset | Custom username/phone resolve rate (e.g. `10/30s`) |
| `--metadata-rate <rate>` | preset | Custom metadata request rate (e.g. `2/s`) |
| `--min-delay <ms>` | auto | Minimum delay in ms between history/comment requests (e.g. `1500`) |
| `--flood-wait-buffer <seconds>` | `2` | Extra safety seconds added to Telegram `FLOOD_WAIT` |
| `--max-flood-wait <seconds>` | `300` | Maximum single `FLOOD_WAIT` in seconds to auto-sleep |
| `--no-adaptive-rate-limit` | `false` | Keep exact configured rate instead of auto-slowing after `FLOOD_WAIT` |
| `-y, --yes` | `false` | Skip interactive option confirmation prompts |
| `--qr` | `false` | Use QR login if not already authenticated |

#### Chat Type Filters (`--type`)

You can pass `all`, any comma-separated combination of individual chat kinds, or convenient group aliases:

| Value / Alias | Expands To |
| --- | --- |
| `all` | All 9 chat types |
| `private` | 1:1 private user chats |
| `saved` | Saved Messages |
| `bot` | Bot chats |
| `channel` | Broadcast channels |
| `monoforum` | Channel DMs / Monoforums |
| `group`, `supergroup`, `forum`, `gigagroup` | Individual group types |
| `groups` | `group`, `supergroup`, `forum`, `gigagroup` |
| `dms` / `dm` | `private`, `saved` |
| `users` | `private`, `saved`, `bot` |
| `channels` | `channel` |
| `bots` | `bot` |
| `monoforums` | `monoforum` |

#### Channel Comment Modes (`--channel-comments`)

| Mode | Behavior |
| --- | --- |
| `none` | Export broadcast channel posts only (default) |
| `inline` | Fetch and attach comment threads directly to each channel post (including comment media & avatars) |
| `separate` | Automatically queue and export each channel's linked discussion group into its own folder under `groups/` |
| `both` | Attach inline comments directly to channel posts **and** export each linked discussion group separately |

### `tg-export rate-limits`

Inspect, save, or reset persistent rate-limit settings for the active profile (stored in `rate-limits.json`).

```bash
# Inspect active Normal & Takeout limits and where each value comes from (preset, saved, or env)
tg-export rate-limits
tg-export rate-limits --json

# Save custom defaults for the active profile (or a specific --profile)
tg-export rate-limits --preset balanced
tg-export rate-limits --history-rate 15/30s --media-rate 16/s --min-delay 1500
tg-export rate-limits --profile work --no-adaptive --flood-wait-buffer 3

# Reset saved overrides back to defaults
tg-export rate-limits --reset
```

### `tg-export render <exportDir>`

Re-generate JSON, Markdown, or HTML views offline from an already-exported folder (no Telegram connection required).

```bash
tg-export render ./exports/groups/Engineering_Team_-1001234567890 --format md,html
tg-export render ./exports/channels/Telegram_News_-1001006503122 --format all
```

### `tg-export logout`

Revoke the Telegram session remotely (when reachable) and delete local session files.

```bash
tg-export logout
tg-export logout --delete-credentials
```

## Rate Limiting & Custom Limits

Telegram enforces strict per-method sliding-window MTProto rate limits (commonly evaluated over 30-second windows for `messages.getHistory`, `messages.getReplies`, `channels.getParticipants`, and `contacts.resolve*`). Sending unthrottled bursts causes repeated `FLOOD_WAIT_X` pauses that slow down large exports.

### Proactive `safe` Pacing & `--takeout` Quotas

- **Zero-`FLOOD_WAIT` default (`safe`)**: Every MTProto request passes through a proactive per-bucket sliding-window rate limiter with smooth inter-request spacing calibrated to Telegram's 30-second windows, preventing bursts from tripping server flood limits in the first place.
- **Automatic Takeout scaling**: When you pass `--takeout`, Telegram relaxes export quotas under `invokeWithTakeout`. The rate limiter automatically switches each preset bucket from its **Normal** quota to its much higher **Takeout** quota (for example, `history` jumps from `12/30s` to `90/30s` in `safe` mode).
- **Clean live status line**: If Telegram ever requests a wait, TTY terminals update the single live progress line in place with a live countdown (and auto-pacing status) instead of flooding your terminal with repeated lines.

### Adaptive AIMD Auto-Tuning

By default (`adaptive: true`), if your account still encounters a `FLOOD_WAIT` (for example on a newer account or when running `balanced` / `fast`), the rate limiter uses **Additive Increase / Multiplicative Decrease (AIMD)** with server-calibrated ceilings:

1. **Immediate slow-down**: Cuts the affected bucket's effective rate multiplicatively (and caps it below the observed rate that triggered the wait) so the very next window stays safely under Telegram's threshold.
2. **Gentle recovery**: After sustained clean requests without flood waits, gradually steps the rate back up toward your configured target.

Pass `--no-adaptive-rate-limit` (or save `--no-adaptive` via `tg-export rate-limits`) to hold your exact configured rates without automatic slow-downs.

### Rate-Limit Presets (Normal vs. Takeout)

| Preset | Mode | `history` | `comments` | `members` | `media` | `resolve` | `metadata` | Recommended For |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **`safe`** *(default)* | Normal | `12/30s` | `12/30s` | `8/30s` | `8/s` | `10/30s` | `20/10s` | Default — avoids `FLOOD_WAIT` on standard accounts |
| **`safe`** *(default)* | `--takeout` | `90/30s` | `75/30s` | `30/30s` | `16/s` | `20/30s` | `40/10s` | Fast, flood-free large exports with Takeout |
| **`balanced`** | Normal | `18/30s` | `18/30s` | `12/30s` | `12/s` | `15/30s` | `30/10s` | Aged or Telegram Premium accounts |
| **`balanced`** | `--takeout` | `120/30s` | `90/30s` | `45/30s` | `24/s` | `25/30s` | `50/10s` | High-throughput Takeout backups |
| **`fast`** | Normal | `30/30s` | `30/30s` | `20/30s` | `20/s` | `25/30s` | `50/10s` | Aggressive pacing (relies on adaptive AIMD) |
| **`fast`** | `--takeout` | `180/30s` | `150/30s` | `60/30s` | `32/s` | `40/30s` | `80/10s` | Maximum Takeout throughput |
| **`unlimited`** | Both | `unlimited` | `unlimited` | `unlimited` | `unlimited` | `unlimited` | `unlimited` | Disables proactive pacing (reactive `FLOOD_WAIT` retries still respected) |

### Custom Rate Syntax

Any `--*-rate` flag or `TG_*_RATE` environment variable accepts:

- **Window syntax (`<count>/<duration><unit>`)**: `15/30s`, `20/30sec`, `30/min`, `10/m`, `8/s`, `100/1m`, `5/1000ms`
- **Requests per second (`<rps>`)**: `0.5` (1 req every 2s), `2` (2 req/s), `8` (8 req/s)
- **Disable pacing for a bucket**: `unlimited`, `off`, `none`, or `0`
- **Clear a saved bucket override** *(in `tg-export rate-limits`)*: `default`

### CLI Flags and Environment Variables

Configuration precedence (highest to lowest): **CLI flags** > **Environment variables** > **Saved profile (`rate-limits.json`)** > **Default (`safe` preset)**.

| CLI Flag (`export`, `list`) | Environment Variable | Example | Description |
| --- | --- | --- | --- |
| `--rate-preset <preset>` | `TG_RATE_PRESET` | `balanced` | Preset: `safe`, `balanced`, `fast`, `unlimited` |
| `--history-rate <rate>` | `TG_HISTORY_RATE` | `15/30s` | Message history request rate |
| `--comments-rate <rate>` | `TG_COMMENTS_RATE` | `12/30s` | Channel comment thread request rate |
| `--members-rate <rate>` | `TG_MEMBERS_RATE` | `8/30s` | Member directory request rate |
| `--media-rate <rate>` | `TG_MEDIA_RATE` | `16/s` | Media & avatar download request rate |
| `--resolve-rate <rate>` | `TG_RESOLVE_RATE` | `10/30s` | Username/phone lookup request rate |
| `--metadata-rate <rate>` | `TG_METADATA_RATE` | `2/s` | Dialogs, full-chat, and topic request rate |
| `--min-delay <ms>` | `TG_MIN_DELAY_MS` | `1500` | Minimum delay (ms) between history/comment calls |
| `--flood-wait-buffer <seconds>` | `TG_FLOOD_WAIT_BUFFER` | `2` | Extra safety buffer added to `FLOOD_WAIT` waits |
| `--max-flood-wait <seconds>` | `TG_MAX_FLOOD_WAIT` | `300` | Maximum single `FLOOD_WAIT` wait before failing |
| `--no-adaptive-rate-limit` | `TG_ADAPTIVE_RATE_LIMIT` | `false` | Disable adaptive AIMD auto-pacing |

### Examples

```bash
# Large chat export with relaxed Takeout limits (recommended for 10k+ messages)
tg-export export --chats @large_group --takeout

# One-off custom rate limits on a single export
tg-export export --chats @mygroup --rate-preset balanced --history-rate 15/30s --media-rate 16/s

# Conservative pacing with an explicit 2s minimum delay between history pages
tg-export export --chats @mygroup --history-rate 0.5 --min-delay 2000

# Save persistent rate limits for the active profile and verify effective Normal/Takeout quotas
tg-export rate-limits --preset balanced --history-rate 15/30s --media-rate 16/s
tg-export rate-limits

# Clear a single saved bucket override back to the preset, or reset everything to defaults
tg-export rate-limits --history-rate default
tg-export rate-limits --reset
```

## Export Directory Structure

By default (`organizeByType: true`), exported chats are organized into type-based subfolders under `<outDir>`:

- `private/` — 1:1 private chats
- `saved/` — Saved Messages
- `bots/` — Bot chats
- `channels/` — Broadcast channels
- `groups/` — Basic groups, supergroups, forums, and gigagroups
- `monoforums/` — Channel DMs / Monoforums

Passing `--flat` disables type subfolders and writes `<outDir>/<Sanitized_Title>_<chatId>/` directly.

```text
exports/
├── private/
│   └── Alice_Smith_123456789/
├── saved/
│   └── Saved_Messages_987654321/
├── bots/
│   └── BotFather_93372553/
├── channels/
│   └── Telegram_News_-1001006503122/
├── monoforums/
│   └── Channel_Inbox_-100222333444/
└── groups/
    └── Engineering_Team_-1001234567890/
        ├── manifest.json          # Export metadata, options, account info, and summary stats
        ├── chat.json              # Full chat/user details, bio/description, linked/migrated info, avatarPath
        ├── topics.json            # Forum topics (present for forum supergroups)
        ├── senders.json           # Deduplicated directory of all senders & participants
        ├── state.json             # Resumable checkpoint cursors, file/avatar dedup index, failed media
        ├── messages.jsonl         # Canonical chronologically sorted JSON Lines message archive
        ├── messages.json          # Single structured JSON export (when `json` selected)
        ├── export.md              # Human-readable Markdown transcript (when `md` selected)
        ├── export.html            # Self-contained offline HTML chat viewer (when `html` selected)
        └── media/
            ├── avatars/           # Chat and sender profile photos
            ├── photos/
            ├── videos/
            ├── video_notes/
            ├── voice/
            ├── audio/
            ├── animations/
            ├── stickers/
            └── documents/
```

All media paths stored in `messages.jsonl`, `messages.json`, `export.md`, and `export.html` are portable POSIX relative paths (e.g. `media/photos/msg_1234_ab12cd34.jpg`), so you can move or archive an exported folder anywhere and open `export.html` offline in any browser.

## Security & Privacy Notes

- **Credentials, sessions & rate-limit config**: Stored locally under `~/.config/telegram-exporter/profiles/<profile>/` (respecting `XDG_CONFIG_HOME` and overridable via `TG_EXPORT_CONFIG_DIR`) with `0700` directory permissions and `0600` file permissions on `credentials.json`, `session.db`, and `rate-limits.json`.
- **Never commit session or export files**: Your `session.db` grants full access to your Telegram account, and exported folders contain private messages and media. Keep both out of version control and shared backups unless encrypted.
- **Read-only exports**: `tg-export` only reads your chats, messages, comments, and media — it never sends messages, modifies chats, or alters read states.
- **Official MTProto API**: Connects directly from your machine to Telegram's MTProto servers via `@mtcute/node` with zero third-party proxy servers.
