<img src="assets/icon.svg" width="64" height="64" alt="">

# telegram-exporter (`tg-export`)

A full-featured CLI tool to connect your personal Telegram account (via MTProto), interactively pick one or more group chats, and export complete message histories, members, avatars, and media attachments into structured archives and an offline searchable viewer.

## Features

- **All Telegram group types**: Supports basic groups, supergroups, forum groups (with full topic metadata and message-to-topic mapping), and gigagroups — plus archived groups.
- **Pre-migration history stitching**: Automatically detects supergroups upgraded from legacy basic groups and stitches their pre-migration history seamlessly in chronological order.
- **All participants including your own account**: Captures every member and message sender (with roles/ranks, `@usernames`, and bot/deleted flags) and explicitly marks messages sent by the authenticated account owner (`fromSelf: true`, `isSelf: true`).
- **Complete media & avatar downloads**: Downloads photos, videos, voice messages, round video notes, audio files, animations/GIFs, stickers, documents, group avatars, and member avatars with SHA/fileUniqueId deduplication, atomic `.part` writes, and automatic `FILE_REFERENCE_EXPIRED` recovery.
- **Rich structured metadata**: Preserves Telegram formatting entities, replies and quoted excerpts, forwards, reactions, polls, locations/venues, contacts, webpage previews, dice, todos, games, invoices, and service actions.
- **Multiple output formats**:
  - `messages.jsonl` — Canonical streaming JSON Lines archive (ideal for large histories, scripting, and incremental sync)
  - `messages.json` — Single structured JSON document
  - `export.md` — Clean, human-readable Markdown transcript with embedded relative media links
  - `export.html` — Self-contained, 100% offline Telegram-style HTML viewer with dark/light theme, live search, sender & topic filters, "My messages only" toggle, inline audio/video players, and photo lightbox
- **Resumable & incremental exports**: Checkpoints every batch to `state.json`. Press `Ctrl+C` safely at any time and re-run later to resume where you left off, or re-run after completion to fetch only new messages. Failed media items are tracked and can be retried with `--retry-failed`.
- **Rate-limit resilience & Takeout support**: Automatic `FLOOD_WAIT` backoff with live countdowns and optional Telegram Takeout session (`--takeout`) for reduced rate limiting on large archives.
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

# 2. Launch the interactive group picker and export wizard
tg-export
```

Or run non-interactively with flags:

```bash
# List all groups and their chat IDs / @usernames
tg-export list

# Export specific groups in all formats (JSONL, JSON, Markdown, HTML)
tg-export export --chats -1001234567890,@engineering_team --format all --out ./exports

# Re-render HTML and Markdown offline from an existing export folder
tg-export render ./exports/Engineering_Team_-1001234567890 --format md,html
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

Discover and list all Telegram group chats accessible by your account.

```bash
tg-export list
tg-export list --type forum
tg-export list --no-archived
tg-export list --json
```

Options:
- `--type <all|group|supergroup|forum|gigagroup>` — Filter by group type (default: `all`)
- `--no-archived` — Exclude archived group chats
- `--json` — Print raw JSON array of discovered groups

### `tg-export export` (default command)

Select and export one or more group chats. Running `tg-export` with no subcommand invokes `export`.

```bash
# Interactive multi-select picker (with search/filter when >15 groups) + option prompts
tg-export

# Export specific groups by chat ID or @username
tg-export export --chats -1001234567890,@mygroup --format jsonl,json,html

# Export all forum groups from 2025 onward, skipping files over 50MB
tg-export export --all-groups --type forum --from 2025-01-01 --max-media-size 50MB --takeout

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
| `--chats <ids>` | — | Comma-separated chat IDs or `@usernames` |
| `--all-groups` | `false` | Export all discovered group chats |
| `--type <kind>` | `all` | Filter by `all`, `group`, `supergroup`, `forum`, or `gigagroup` |
| `--no-archived` | `false` | Exclude archived group chats |
| `--out <dir>` | `./exports` | Root directory for exported group folders |
| `--format <list>` | `jsonl,json` | Comma-separated subset of `jsonl,json,md,html`, or `all` |
| `--no-media` | `false` | Skip downloading media attachments |
| `--no-avatars` | `false` | Skip downloading group and member avatars |
| `--media-types <list>` | all | Restrict downloads to specific categories: `photo`, `video`, `voice`, `video_note`, `audio`, `animation`, `sticker`, `document` |
| `--max-media-size <size>` | unlimited | Skip files larger than size (e.g. `50MB`, `1.5GB`, `512KB`) |
| `--from <date>` | — | Include messages on or after ISO 8601 date (e.g. `2024-01-01`) |
| `--to <date>` | — | Include messages on or before ISO 8601 date (e.g. `2025-12-31`) |
| `--no-migrated` | `false` | Do not include pre-migration basic-group history |
| `--takeout` | `false` | Use Telegram Takeout session for lower rate limits |
| `--concurrency <n>` | `3` | Concurrent media downloads per group (`1`–`32`) |
| `--retry-failed` | `false` | Retry failed media records stored in `state.json` |
| `--full` | `false` | Ignore prior checkpoint and re-export from scratch |
| `-y, --yes` | `false` | Skip interactive option confirmation prompts |
| `--qr` | `false` | Use QR login if not already authenticated |

### `tg-export render <exportDir>`

Re-generate JSON, Markdown, or HTML views offline from an already-exported folder (no Telegram connection required).

```bash
tg-export render ./exports/Engineering_Team_-1001234567890 --format md,html
tg-export render ./exports/Engineering_Team_-1001234567890 --format all
```

### `tg-export logout`

Revoke the Telegram session remotely (when reachable) and delete local session files.

```bash
tg-export logout
tg-export logout --delete-credentials
```

## Export Directory Structure

Each exported group is written into `<outDir>/<Sanitized_Title>_<chatId>/`:

```text
exports/
└── Engineering_Team_-1001234567890/
    ├── manifest.json          # Export metadata, options, account info, and summary stats
    ├── chat.json              # Full group details, description, linked/migrated info, avatarPath
    ├── topics.json            # Forum topics (present for forum supergroups)
    ├── senders.json           # Deduplicated directory of all members & message senders
    ├── state.json             # Resumable checkpoint cursors, file/avatar dedup index, failed media
    ├── messages.jsonl         # Canonical chronologically sorted JSON Lines message archive
    ├── messages.json          # Single structured JSON export (when `json` selected)
    ├── export.md              # Human-readable Markdown transcript (when `md` selected)
    ├── export.html            # Self-contained offline HTML chat viewer (when `html` selected)
    └── media/
        ├── avatars/           # Group and member profile photos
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

- **Credentials & sessions**: Stored locally under `~/.config/telegram-exporter/profiles/<profile>/` (respecting `XDG_CONFIG_HOME` and overridable via `TG_EXPORT_CONFIG_DIR`) with `0700` directory permissions and `0600` file permissions on `credentials.json` and `session.db`.
- **Never commit session or export files**: Your `session.db` grants full access to your Telegram account, and exported folders contain private group messages and media. Keep both out of version control and shared backups unless encrypted.
- **Read-only exports**: `tg-export` only reads your chats, messages, and media — it never sends messages, modifies chats, or alters read states.
- **Official MTProto API**: Connects directly from your machine to Telegram's MTProto servers via `@mtcute/node` with zero third-party proxy servers.
