#!/data/data/com.termux/files/usr/bin/bash
# Install (or uninstall) Claude Code on a 32-bit Android/Termux device by
# running the aarch64-musl build through an extracted Alpine musl loader and a
# local CONNECT relay (musl has no DNS on Android).
#
#   bash install.sh                # install latest
#   CLAUDE_VERSION=2.1.333 bash install.sh
#   bash install.sh --uninstall
set -euo pipefail

CLAUDE_HOME="${CLAUDE_HOME:-$HOME/.claude-arm64}"
MUSL_DIR="${MUSL_DIR:-$HOME/.opencode/musl}"
PROXY_DIR="${PROXY_DIR:-$HOME/.opencode}"
LAUNCHER="${LAUNCHER:-${PREFIX:-/data/data/com.termux/files/usr}/bin/claude}"
VERSION="${CLAUDE_VERSION:-latest}"
ALPINE_VER="${ALPINE_VER:-3.21.9}"
PKG="@anthropic-ai/claude-code-linux-arm64-musl"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

log()  { printf '[claude-termux] %s\n' "$*"; }
die()  { printf '[claude-termux] ERROR: %s\n' "$*" >&2; exit 1; }

uninstall() {
  log "removing launcher $LAUNCHER"
  rm -f "$LAUNCHER"
  log "removing $CLAUDE_HOME"
  rm -rf "$CLAUDE_HOME"
  # The relay and the musl loader are shared with other musl tools (opencode),
  # so they survive an uninstall unless --purge is given.
  if [ "${1:-}" = "purge" ]; then
    log "purging relay and musl loader"
    rm -f "$PROXY_DIR/proxy.mjs" "$PROXY_DIR/proxy.log"
    rm -rf "$MUSL_DIR"
  else
    log "kept: $MUSL_DIR and $PROXY_DIR/proxy.mjs (shared with opencode; use --purge)"
  fi
  log "kept: ~/.claude (user config/state) — delete manually if wanted"
  exit 0
}

case "${1:-}" in
  --uninstall) uninstall "${2:-}" ;;
  --purge)     uninstall purge ;;
esac

for c in node curl tar; do command -v "$c" >/dev/null || die "missing $c"; done

# ---------------------------------------------------------------- 1. musl loader
if [ -f "$MUSL_DIR/lib/ld-musl-aarch64.so.1" ]; then
  log "musl loader already present in $MUSL_DIR"
else
  log "fetching Alpine musl loader (aarch64) into $MUSL_DIR"
  mkdir -p "$MUSL_DIR"
  tmp="$(mktemp -d)"
  url="https://dl-cdn.alpinelinux.org/alpine/v${ALPINE_VER%.*}/releases/aarch64/alpine-minirootfs-${ALPINE_VER}-aarch64.tar.gz"
  curl -fL --retry 5 --retry-delay 2 -o "$tmp/rootfs.tgz" "$url" \
    || die "download failed: $url"
  tar xzf "$tmp/rootfs.tgz" -C "$MUSL_DIR" ./lib ./usr/lib 2>/dev/null || true
  rm -rf "$tmp"
  [ -f "$MUSL_DIR/lib/ld-musl-aarch64.so.1" ] || die "loader still missing after extract"
  chmod 755 "$MUSL_DIR/lib/ld-musl-aarch64.so.1"
fi

# ------------------------------------------------------------------- 2. binary
log "fetching $PKG@$VERSION (≈385 MB, this takes a while)"
work="$(mktemp -d)"
( cd "$work" && npm pack "$PKG@$VERSION" --silent >/dev/null 2>&1 ) \
  || die "npm pack failed (network? version $VERSION?)"
tgz="$(ls "$work"/*.tgz 2>/dev/null | head -1)"
[ -n "$tgz" ] || die "npm pack produced no tarball"
tar xzf "$tgz" -C "$work"
[ -f "$work/package/claude" ] || die "tarball has no package/claude entry"
mkdir -p "$CLAUDE_HOME"
cp -f "$work/package/claude" "$CLAUDE_HOME/claude"
chmod 755 "$CLAUDE_HOME/claude"
rm -rf "$work"
log "installed $CLAUDE_HOME/claude ($(du -h "$CLAUDE_HOME/claude" | cut -f1))"

# -------------------------------------------------------------------- 3. relay
mkdir -p "$PROXY_DIR"
if [ -f "$PROXY_DIR/proxy.mjs" ]; then
  log "relay already at $PROXY_DIR/proxy.mjs (left untouched)"
else
  cp "$REPO_DIR/proxy/proxy.mjs" "$PROXY_DIR/proxy.mjs"
  log "installed relay $PROXY_DIR/proxy.mjs"
fi

# ----------------------------------------------------------------- 4. launcher
install -m 700 "$REPO_DIR/bin/claude" "$LAUNCHER"
log "installed launcher $LAUNCHER"

# -------------------------------------------------------------- 5. smoke test
log "smoke test:"
"$LAUNCHER" --version || die "launcher failed — check $PROXY_DIR/proxy.log"

cat <<EOF

Done.

  claude                 # then /login
  claude auth login      # or sign in directly
  bash install.sh --uninstall        # keeps the shared musl loader + relay
  bash install.sh --purge            # removes those too

Reminder: DISABLE_AUTOUPDATER=1 is set by the launcher on purpose.
EOF
