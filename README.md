# Claude Code on 32-bit Android (Termux, armv7l userspace)

Reproducible recipe for running Anthropic's **Claude Code** CLI on a 32-bit-only
Android device where the vendor ships no build for the platform.

Verified on: Android 10, `ro.zygote=zygote32`, kernel `armv8l`, Termux,
Claude Code **2.1.333** (linux-arm64-musl build).

Everything here is regenerate-on-demand: nothing but a ~385 MB binary and a
600 KB launcher is installed, and `install.sh` rebuilds all of it from npm and
Alpine's CDN in a few minutes.

---

## TL;DR

```sh
git clone https://github.com/<you>/claude-code-termux.git
cd claude-code-termux
bash install.sh            # fetch binary + musl loader + launcher
claude                     # then /login or `claude auth login`
```

Uninstall:

```sh
bash install.sh --uninstall   # removes binary + launcher, keeps shared musl libs
bash install.sh --purge       # also removes the musl loader and the relay
```

---

## Why the obvious approach fails

Two independent problems, and both have to be solved:

1. **No armv7 build.** The npm wrapper `@anthropic-ai/claude-code` has no
   `linux-armhf` artifact. The build you want is
   `@anthropic-ai/claude-code-linux-arm64-musl` (aarch64 + musl).

2. **The kernel is 64-bit, the userspace is not.** Android 10 on a 32-bit ROM
   has no `/system/bin/linker64`, so a *dynamically linked* aarch64 binary
   cannot start: the interpreter path baked into it
   (`/lib/ld-musl-aarch64.so.1`) does not exist and cannot be created (no root).
   The failure looks like this — note it is **ENOENT, not "Exec format error"**:

   ```
   $ ./claude
   bash: ./claude: cannot execute: required file not found
   ```

   The kernel itself happily execs aarch64 ELF; only the loader lookup fails.
   **Workaround: invoke the musl loader explicitly** with `--library-path`,
   which is exactly what `bin/claude` does.

3. **musl has no DNS on Android.** musl reads a fixed `/etc/resolv.conf` that
   Android does not provide, so even a working binary resolves nothing. The
   launcher therefore proxies everything through a tiny local Node relay
   (`proxy/proxy.mjs`) that resolves with the *host* resolver and speaks
   plain HTTP `CONNECT`.

4. **The network blackholes most new TCP connects to Anthropic's edge.**
   `160.79.104.10` serves `api.anthropic.com`, `platform.claude.com` and
   `claude.ai`, and roughly 60% of fresh connects to it hang until timeout while
   the successful ones land in 15–60 ms. The relay therefore **races 6 sockets in
   parallel** per `CONNECT` and keeps the first. Do not "simplify" this to a
   single `net.connect` or to sequential retries — sequential retries just stack
   the 8 s penalty past the client's own preflight timer.

---

## What `install.sh` does

| step | action |
|---|---|
| 1 | checks `node`, `curl`, `tar` |
| 2 | ensures `$MUSL_DIR/lib/ld-musl-aarch64.so.1` (Alpine minirootfs, ~3 MB) |
| 3 | `npm pack @anthropic-ai/claude-code-linux-arm64-musl@<ver>` and extracts `claude` to `~/.claude-arm64/claude` |
| 4 | copies `proxy/proxy.mjs` to `~/.opencode/proxy.mjs` (skipped if present) |
| 5 | installs `bin/claude` to `$PREFIX/bin/claude` |
| 6 | smoke-tests `claude --version` |

Layout produced:

```
~/.claude-arm64/claude          # the 385 MB aarch64-musl binary
~/.opencode/musl/lib/           # Alpine musl loader + libc (+ libstdc++/libgcc if present)
~/.opencode/proxy.mjs           # 6-way racing CONNECT relay
~/.opencode/proxy.log
$PREFIX/bin/claude              # launcher (loader + relay + creds)
```

Environment overrides: `CLAUDE_VERSION`, `CLAUDE_HOME`, `MUSL_DIR`,
`LAUNCHER`, `OPENCODE_PROXY_PORT`.

---

## The launcher, line by line

`bin/claude` is a bash script; the interesting parts are:

```sh
M="$HOME/.opencode/musl"
BIN="$HOME/.claude-arm64/claude"

# reuse pi's Anthropic key if the user has one (never copied elsewhere)
if [ -z "${ANTHROPIC_API_KEY:-}" ] && [ -f "$HOME/.pi/agent/auth.json" ]; then
  _k=$(jq -r 'if .anthropic.type=="api_key" then .anthropic.key else empty end' \
        "$HOME/.pi/agent/auth.json" 2>/dev/null)
  [ -n "$_k" ] && export ANTHROPIC_API_KEY="$_k"
fi

# start the relay if its health endpoint is not answering
nohup node "$HOME/.opencode/proxy.mjs" >>"$HOME/.opencode/proxy.log" 2>&1 &

export HTTPS_PROXY="http://127.0.0.1:8899" HTTP_PROXY="$HTTPS_PROXY"
export DISABLE_AUTOUPDATER=1     # self-update would drop a non-runnable binary
export USE_BUILTIN_RIPGREP=0     # use the system `rg`

exec "$M/lib/ld-musl-aarch64.so.1" --library-path "$M/lib:$M/usr/lib" "$BIN" "$@"
```

Relay health is a magic token on `GET /__health` — no token, no reuse, so a
stale/broken relay is restarted instead of silently hanging.

---

## Manual install (if the script bores you)

```sh
# 1. musl loader
mkdir -p ~/.opencode/musl && cd ~/.opencode/musl
curl -LO https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/aarch64/alpine-minirootfs-3.21.9-aarch64.tar.gz
tar xzf alpine-minirootfs-3.21.9-aarch64.tar.gz ./lib ./usr/lib 2>/dev/null || true
rm alpine-minirootfs-*.tar.gz

# 2. the binary
mkdir -p ~/.claude-arm64 && cd "$(mktemp -d)"
npm pack @anthropic-ai/claude-code-linux-arm64-musl@latest
tar xzf anthropic-ai-claude-code-linux-arm64-musl-*.tgz
cp -f package/claude ~/.claude-arm64/claude && chmod +x ~/.claude-arm64/claude

# 3. relay + launcher
cp proxy/proxy.mjs ~/.opencode/proxy.mjs
install -m700 bin/claude "$PREFIX/bin/claude"

# 4. go
claude
```

---

## Signing in

The binary starts fine before login; auth is the one step that needs you.

```sh
claude auth login        # or: claude  →  /login
```

or export a key:

```sh
export ANTHROPIC_API_KEY=sk-ant-...
```

If the browser handshake hangs, it is almost always the edge blackholing:
watch `~/.opencode/proxy.log` for reconnects and retry — the racing relay will
usually get through on the second attempt by itself.

---

## Traps (all verified the hard way)

- `cannot execute: required file not found` = missing **interpreter**, not a bad
  binary. Never conclude "aarch64 doesn't run here".
- Do **not** try to write `/lib/ld-musl-aarch64.so.1`: no root, and Android's
  `/lib` is not a real filesystem you can extend.
- Do **not** enable the autoupdater. It replaces `~/.claude-arm64/claude` with a
  build whose loader path is not ours and the launcher breaks silently.
- `proot-distro` does not help: containers on a 32-bit ROM are armhf; the arch
  does not change.
- The relay must stay on `127.0.0.1` and set `NO_PROXY=localhost,127.0.0.1`,
  otherwise Claude Code's own local callbacks loop through it.
- Storage: budget ~400 MB for the binary. Check `df -h /data` first.

---

## Files

```
install.sh        # install / uninstall
bin/claude        # launcher (musl loader + relay + credential reuse)
proxy/proxy.mjs   # local CONNECT relay: host resolver + 6-way connect racing
```

## License

Scripts: MIT. Nothing Anthropic-authored is redistributed here — `install.sh`
pulls the binary from npm at your request, subject to Anthropic's terms.
