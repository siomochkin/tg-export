#!/usr/bin/env bash
set -euo pipefail

PKG_NAME="telegram-exporter"
BIN_PRIMARY="tg-export"
BIN_ALIAS="telegram-exporter"
MIN_NODE_MAJOR=20

INSTALL_PREFIX=""
BIN_DIR=""
REPO_URL="${TG_EXPORT_REPO:-}"
MODIFY_PATH=1
UNINSTALL=0

usage() {
  cat <<'EOF'
Install or uninstall the Telegram Group Exporter CLI (`tg-export`).

Usage:
  ./install.sh [options]

Options:
  --prefix <dir>     Install into a custom directory (default: global npm prefix if writable,
                     otherwise ~/.local/share/telegram-exporter)
  --bin-dir <dir>    Directory for symlinks when using --prefix or user-local fallback
                     (default: ~/.local/bin)
  --repo <git-url>   Clone and install from a Git repository URL instead of current directory
  --no-modify-path   Do not edit shell profile files (~/.bashrc, ~/.zshrc, etc.)
  --uninstall        Uninstall `tg-export` and `telegram-exporter`
  -h, --help         Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix)
      [[ $# -ge 2 ]] || { echo "Error: --prefix requires a directory argument." >&2; exit 1; }
      INSTALL_PREFIX="$2"
      shift 2
      ;;
    --bin-dir)
      [[ $# -ge 2 ]] || { echo "Error: --bin-dir requires a directory argument." >&2; exit 1; }
      BIN_DIR="$2"
      shift 2
      ;;
    --repo)
      [[ $# -ge 2 ]] || { echo "Error: --repo requires a Git URL argument." >&2; exit 1; }
      REPO_URL="$2"
      shift 2
      ;;
    --no-modify-path)
      MODIFY_PATH=0
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

TMP_DIR=""
cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

is_in_path() {
  local target="${1%/}"
  case ":${PATH}:" in
    *":${target}:"*|*":${target}/:"*) return 0 ;;
    *) return 1 ;;
  esac
}

ensure_bin_in_shell_rc() {
  local target_bin="$1"
  if is_in_path "$target_bin"; then
    return 0
  fi

  if [[ "$MODIFY_PATH" -eq 0 ]]; then
    echo ""
    echo "Note: $target_bin is not in your PATH. Add this line to your shell config:"
    echo "  export PATH=\"${target_bin}:\$PATH\""
    return 0
  fi

  local shell_name
  shell_name="$(basename "${SHELL:-sh}")"
  local rc_file=""
  local export_line=""

  case "$shell_name" in
    zsh)
      rc_file="${ZDOTDIR:-$HOME}/.zshrc"
      export_line="export PATH=\"${target_bin}:\$PATH\""
      ;;
    bash)
      if [[ -f "$HOME/.bashrc" ]]; then
        rc_file="$HOME/.bashrc"
      elif [[ -f "$HOME/.bash_profile" ]]; then
        rc_file="$HOME/.bash_profile"
      else
        rc_file="$HOME/.bashrc"
      fi
      export_line="export PATH=\"${target_bin}:\$PATH\""
      ;;
    fish)
      rc_file="$HOME/.config/fish/config.fish"
      mkdir -p "$(dirname "$rc_file")"
      export_line="fish_add_path \"${target_bin}\""
      ;;
    *)
      rc_file="$HOME/.profile"
      export_line="export PATH=\"${target_bin}:\$PATH\""
      ;;
  esac

  if [[ -f "$rc_file" ]] && grep -Fq "$target_bin" "$rc_file"; then
    echo ""
    echo "PATH entry for $target_bin already exists in $rc_file."
  else
    {
      echo ""
      echo "# Added by telegram-exporter installer"
      echo "$export_line"
    } >> "$rc_file"
    echo ""
    echo "Added $target_bin to PATH in $rc_file."
  fi
  echo "Reload your shell or run:"
  echo "  export PATH=\"${target_bin}:\$PATH\""
}

do_uninstall() {
  local removed=0

  if [[ -z "$INSTALL_PREFIX" && -z "$BIN_DIR" ]] && command -v npm >/dev/null 2>&1; then
    if npm list -g --depth=0 "$PKG_NAME" >/dev/null 2>&1; then
      echo "Removing global npm package ${PKG_NAME}..."
      npm uninstall -g "$PKG_NAME" >/dev/null
      removed=1
    fi
  fi

  local local_prefix="${INSTALL_PREFIX:-$HOME/.local/share/$PKG_NAME}"
  local local_bin="${BIN_DIR:-$HOME/.local/bin}"

  for name in "$BIN_PRIMARY" "$BIN_ALIAS"; do
    if [[ -L "$local_bin/$name" || -f "$local_bin/$name" ]]; then
      rm -f "$local_bin/$name"
      echo "Removed $local_bin/$name"
      removed=1
    fi
  done

  if [[ -d "$local_prefix" ]]; then
    rm -rf "$local_prefix"
    echo "Removed $local_prefix"
    removed=1
  fi

  if [[ "$removed" -eq 1 ]]; then
    echo "Uninstalled ${PKG_NAME}."
  else
    echo "${PKG_NAME} does not appear to be installed."
  fi
}

if [[ "$UNINSTALL" -eq 1 ]]; then
  do_uninstall
  exit 0
fi

# 1. Verify Node.js >= 20 and npm
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= ${MIN_NODE_MAJOR}) is required but not installed." >&2
  echo "Install Node.js from https://nodejs.org/ or via nvm, then re-run." >&2
  exit 1
fi

NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])")"
if [[ "$NODE_MAJOR" -lt "$MIN_NODE_MAJOR" ]]; then
  echo "Error: Node.js >= ${MIN_NODE_MAJOR} is required (found $(node -v))." >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm is required but not found on PATH." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"

# 2. Locate source directory (local checkout or remote git clone)
SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

SRC_DIR=""
if [[ -n "$REPO_URL" ]]; then
  command -v git >/dev/null 2>&1 || { echo "Error: git is required for --repo installs." >&2; exit 1; }
  SRC_DIR="$TMP_DIR/repo"
  echo "Cloning ${REPO_URL}..."
  git clone --depth 1 "$REPO_URL" "$SRC_DIR"
elif [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/package.json" ]]; then
  SRC_DIR="$SCRIPT_DIR"
elif [[ -f "$PWD/package.json" ]]; then
  SRC_DIR="$PWD"
else
  echo "Error: Could not find package.json. Run from the repository directory or pass --repo <git-url>." >&2
  exit 1
fi

# 3. Install dependencies (if needed), build, and pack standalone tarball
echo "Building ${PKG_NAME}..."
(
  cd "$SRC_DIR"
  if [[ ! -d node_modules ]]; then
    if [[ -f package-lock.json ]]; then
      npm ci --no-audit --no-fund
    else
      npm install --no-audit --no-fund
    fi
  fi
  npm run build
)

echo "Packaging CLI..."
TARBALL_NAME="$(cd "$SRC_DIR" && npm pack --silent --pack-destination "$TMP_DIR" | tail -n 1)"
TARBALL_PATH="$TMP_DIR/$TARBALL_NAME"
[[ -f "$TARBALL_PATH" ]] || { echo "Error: Failed to create package tarball." >&2; exit 1; }

# 4. Install globally if writable (and no custom --prefix), else install cleanly to ~/.local
GLOBAL_PREFIX="$(npm prefix -g)"
GLOBAL_BIN="${GLOBAL_PREFIX%/}/bin"

can_write_global=0
if [[ -z "$INSTALL_PREFIX" && -z "$BIN_DIR" ]]; then
  if [[ -w "$GLOBAL_PREFIX" && ( -w "$GLOBAL_BIN" || ! -e "$GLOBAL_BIN" ) ]] && \
     [[ ( -w "$GLOBAL_PREFIX/lib/node_modules" || ( ! -e "$GLOBAL_PREFIX/lib/node_modules" && -w "$GLOBAL_PREFIX" ) ) ]]; then
    can_write_global=1
  fi
fi

INSTALLED_BIN=""
TARGET_BIN_DIR=""

if [[ "$can_write_global" -eq 1 ]]; then
  echo "Installing globally into ${GLOBAL_PREFIX}..."
  npm install -g --no-audit --no-fund "$TARBALL_PATH"
  TARGET_BIN_DIR="$GLOBAL_BIN"
  INSTALLED_BIN="$GLOBAL_BIN/$BIN_PRIMARY"
else
  LOCAL_PREFIX="${INSTALL_PREFIX:-$HOME/.local/share/$PKG_NAME}"
  TARGET_BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
  echo "Installing into ${LOCAL_PREFIX} (linking into ${TARGET_BIN_DIR})..."
  mkdir -p "$LOCAL_PREFIX" "$TARGET_BIN_DIR"
  npm install --prefix "$LOCAL_PREFIX" --omit=dev --no-audit --no-fund "$TARBALL_PATH"
  CLI_TARGET="$LOCAL_PREFIX/node_modules/$PKG_NAME/dist/cli.js"
  chmod 0755 "$CLI_TARGET"
  ln -sf "$CLI_TARGET" "$TARGET_BIN_DIR/$BIN_PRIMARY"
  ln -sf "$CLI_TARGET" "$TARGET_BIN_DIR/$BIN_ALIAS"
  INSTALLED_BIN="$TARGET_BIN_DIR/$BIN_PRIMARY"
fi

# 5. Ensure PATH includes installed bin directory
ensure_bin_in_shell_rc "$TARGET_BIN_DIR"

# 6. Verify installation
VERSION="$("$INSTALLED_BIN" --version)"
echo ""
echo "Installed ${PKG_NAME} v${VERSION}!"
echo "  Commands: ${BIN_PRIMARY}, ${BIN_ALIAS}"
echo "  Binary:   ${INSTALLED_BIN}"
echo ""
echo "Get started:"
echo "  ${BIN_PRIMARY} login"
echo "  ${BIN_PRIMARY}"
