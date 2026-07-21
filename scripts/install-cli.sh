#!/usr/bin/env bash
# Install BeanAlis CLI globally — one command, then just run: beanalis
#
#   curl -fsSL ${BEANALIS_INSTALL_SCRIPT:-https://raw.githubusercontent.com/japality/beanalis/main/scripts/install-cli.sh} | sh
#   curl -fsSL https://YOUR-SERVER/install-cli.sh | BEANALIS_INSTALL_BASE=https://YOUR-SERVER/releases sh
#
# From git checkout:
#   ./scripts/install-cli.sh --local
#
set -euo pipefail

VERSION="${BEANALIS_VERSION:-latest}"
GITHUB_REPO="${BEANALIS_GITHUB_REPO:-japality/beanalis}"
INSTALL_BASE="${BEANALIS_INSTALL_BASE:-https://github.com/${GITHUB_REPO}/releases/download}"
INSTALL_SCRIPT_RAW="${BEANALIS_INSTALL_SCRIPT:-https://raw.githubusercontent.com/${GITHUB_REPO}/main/scripts/install-cli.sh}"
PREFIX="${BEANALIS_HOME:-$HOME/.beanalis}"
BIN_DIR="${BEANALIS_BIN_DIR:-$HOME/.local/bin}"
LOCAL=0
DRY_RUN=0

usage() {
  cat <<EOF
BeanAlis CLI installer

Usage:
  curl -fsSL .../install-cli.sh | sh
  ./scripts/install-cli.sh [--local] [--prefix DIR] [--bin-dir DIR] [--version VER]

Env:
  BEANALIS_HOME          Install root (default: ~/.beanalis)
  BEANALIS_BIN_DIR       Symlink target (default: ~/.local/bin)
  BEANALIS_INSTALL_BASE  Release URL base (self-hosted mirror)
  BEANALIS_VERSION       Release tag, e.g. cli-v0.0.1 or latest

After install:
  beanalis              # REPL
  beanalis agent "task" # coding agent
  ba doctor              # alias for beanalis
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local) LOCAL=1; shift ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1"; usage; exit 1 ;;
  esac
done

need_node() {
  if command -v node >/dev/null 2>&1; then
    major="$(node -p "process.versions.node.split('.')[0]")"
    if [[ "$major" -ge 20 ]]; then
      return 0
    fi
  fi
  echo "❌ Node.js 20+ required."
  echo "   Install: https://nodejs.org  or  curl -fsSL https://fnm.vercel.app/install | bash"
  exit 1
}

detect_platform() {
  OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64|amd64) ARCH="x64" ;;
    aarch64|arm64) ARCH="arm64" ;;
    *) echo "Unsupported architecture: $ARCH"; exit 1 ;;
  esac
  case "$OS" in
    linux) OS="linux" ;;
    darwin) OS="darwin" ;;
    *) echo "Unsupported OS: $OS (use WSL or Linux/macOS)"; exit 1 ;;
  esac
  PLATFORM="${OS}-${ARCH}"
}

install_payload() {
  SRC_DIR="$1"
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "Dry run — would install from $SRC_DIR into $PREFIX"
    find "$SRC_DIR" -type f
    return
  fi
  echo "▶ Installing to $PREFIX"
  mkdir -p "$PREFIX/lib" "$PREFIX/bin" "$BIN_DIR"
  cp -f "$SRC_DIR/lib/beanalis.cjs" "$PREFIX/lib/" 2>/dev/null || cp -f "$SRC_DIR/lib/beanalis.mjs" "$PREFIX/lib/"
  cp -f "$SRC_DIR/lib/routing.config.yaml" "$PREFIX/lib/" 2>/dev/null || true
  cp -f "$SRC_DIR/lib/beanalis.cjs.map" "$PREFIX/lib/" 2>/dev/null || cp -f "$SRC_DIR/lib/beanalis.mjs.map" "$PREFIX/lib/" 2>/dev/null || true
  cp -f "$SRC_DIR/VERSION" "$PREFIX/VERSION" 2>/dev/null || true
  install -m 755 "$SRC_DIR/bin/beanalis" "$PREFIX/bin/beanalis"
  ln -sf "$PREFIX/bin/beanalis" "$BIN_DIR/beanalis"
  ln -sf "$PREFIX/bin/beanalis" "$BIN_DIR/ba"
}

install_from_local() {
  REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
  echo "▶ Building CLI from $REPO_ROOT ..."
  bash "$REPO_ROOT/scripts/build-cli-release.sh" "$REPO_ROOT/dist/releases"
  VER="$(node -p "require('$REPO_ROOT/apps/cli/package.json').version")"
  TAR="$REPO_ROOT/dist/releases/beanalis-cli-${VER}-universal.tar.gz"
  [[ -f "$TAR" ]] || { echo "Build failed: $TAR"; exit 1; }
  TMP="$(mktemp -d)"
  tar -xzf "$TAR" -C "$TMP"
  install_payload "$TMP"
  rm -rf "$TMP"
}

download_and_install() {
  detect_platform
  local ver="0.0.1"
  if [[ "$VERSION" != "latest" ]]; then
    ver="${VERSION#cli-v}"
  fi
  local url
  if [[ "$VERSION" == "latest" ]]; then
    url="${INSTALL_BASE%/}/latest/download/beanalis-cli-${ver}-${PLATFORM}.tar.gz"
  else
    url="${INSTALL_BASE%/}/${VERSION}/beanalis-cli-${ver}-${PLATFORM}.tar.gz"
  fi
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  echo "▶ Downloading"
  echo "   $url"
  if command -v curl >/dev/null 2>&1; then
    if ! curl -fsSL "$url" -o "$TMP/archive.tar.gz"; then
      echo "❌ Download failed (no release yet?). Use: ./scripts/install-cli.sh --local"
      exit 1
    fi
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$TMP/archive.tar.gz" "$url" || exit 1
  else
    echo "❌ curl or wget required"; exit 1
  fi
  mkdir -p "$TMP/extract"
  tar -xzf "$TMP/archive.tar.gz" -C "$TMP/extract"
  install_payload "$TMP/extract"
}

path_hint() {
  case ":$PATH:" in
    *":$BIN_DIR:"*) return 0 ;;
  esac
  echo ""
  echo "Add to PATH (once):"
  echo "  export PATH=\"$BIN_DIR:\$PATH\""
}

main() {
  echo "╔══════════════════════════════════════════╗"
  echo "║   BeanAlis CLI — install                  ║"
  echo "╚══════════════════════════════════════════╝"
  need_node
  if [[ $LOCAL -eq 1 ]]; then
    install_from_local
  else
    download_and_install
  fi
  path_hint
  echo ""
  echo "✅ Installed: $PREFIX/bin/beanalis  (symlink: $BIN_DIR/beanalis)"
  echo ""
  echo "Next:"
  echo "  export BEANALIS_API_KEY=your-key   # or ~/.beanalis/.env"
  echo "  beanalis doctor"
  echo "  beanalis agent \"fix the tests\""
}

main
