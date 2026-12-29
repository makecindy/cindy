export const REMOTE_SERVER_SCHEMA_VERSION = 'v1';
export const REMOTE_INSTALL_ROOT = '$HOME/.xdt-server';

export const SELECT_DOWNLOADER_SH = String.raw`if command -v curl >/dev/null 2>&1; then
  DL=curl
else
  if [ "${'$'}{CINDY_INSTALL_SOCKS:-}" = 1 ]; then
    # Wget can still serve this HTTPS URL directly when no_proxy covers
    # its host. Leave the actual request (including redirects) to wget.
    authority="${'$'}{URL#*://}"
    authority="${'$'}{authority%%/*}"
    case "$authority" in
      \[*\]*) host="${'$'}{authority#\[}"; host="${'$'}{host%%\]*}" ;;
      *) host="${'$'}{authority%%:*}" ;;
    esac
    if ! awk -v host="$host" -v bypass="${'$'}{no_proxy:-}" 'BEGIN {
      host = tolower(host)
      n = split(tolower(bypass), domains, ",")
      for (i = 1; i <= n; i++) {
        domain = domains[i]
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", domain)
        sub(/^\./, "", domain)
        if (domain != "" && (host == domain ||
            substr(host, length(host) - length(domain)) == "." domain)) exit 0
      }
      exit 1
    }'; then
      printf 'ERROR install curl on the remote host to download through a SOCKS proxy\n'; exit 7
    fi
  fi
  if ! command -v wget >/dev/null 2>&1; then
    printf 'ERROR neither curl nor wget found\n'; exit 7
  fi
  DL=wget
fi`;

export const BUNDLED_NODE_INSTALL_SH = String.raw`#!/usr/bin/env bash
set -u
SERVER_VER="${'$'}{1:-v1}"
NODE_VER="${'$'}{2:-22.13.0}"
INSTALL_DIR="$HOME/.xdt-server/$SERVER_VER"
NODE_DIR="$INSTALL_DIR/node"
NODE_BIN="$NODE_DIR/bin/node"
emit() { printf '%s\n' "$*"; }
# 幂等:已装且可跑 → 跳过下载
if [ -x "$NODE_BIN" ]; then
  V="$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null || echo '')"
  if [ -n "$V" ]; then emit "NODE_CACHED $V"; exit 0; fi
  rm -rf "$NODE_DIR"
fi
emit "NODE_INSTALL_START $NODE_VER"
case "$(uname -s)" in
  Darwin) OS_TAG="darwin" ;;
  Linux)  OS_TAG="linux"  ;;
  *)      emit "ERROR unsupported OS: $(uname -s)"; exit 6 ;;
esac
case "$(uname -m)" in
  arm64|aarch64) ARCH_TAG="arm64" ;;
  x86_64|amd64)  ARCH_TAG="x64"   ;;
  *)             emit "ERROR unsupported arch: $(uname -m)"; exit 6 ;;
esac
BASE="node-v${'$'}{NODE_VER}-${'$'}{OS_TAG}-${'$'}{ARCH_TAG}"
URL="https://nodejs.org/dist/v${'$'}{NODE_VER}/${'$'}{BASE}.tar.gz"
TMP="$INSTALL_DIR/.node-dl-$$.tar.gz"
mkdir -p "$INSTALL_DIR"
${SELECT_DOWNLOADER_SH}
emit "NODE_DOWNLOAD $URL"
if [ "$DL" = "curl" ]; then
  curl -fSL --connect-timeout 15 -o "$TMP" "$URL" 2>/dev/null || { rm -f "$TMP"; emit "ERROR download failed ($DL)"; exit 7; }
else
  wget -q -O "$TMP" "$URL" 2>/dev/null || { rm -f "$TMP"; emit "ERROR download failed ($DL)"; exit 7; }
fi
if [ ! -s "$TMP" ]; then rm -f "$TMP"; emit "ERROR downloaded file is empty"; exit 7; fi
emit "NODE_EXTRACT $BASE"
mkdir -p "$NODE_DIR"
tar -xzf "$TMP" -C "$NODE_DIR" --strip-components=1 2>/dev/null || { rm -f "$TMP"; emit "ERROR failed to extract tarball $BASE"; exit 7; }
rm -f "$TMP"
if [ ! -x "$NODE_BIN" ]; then emit "ERROR node binary missing after extract at $NODE_BIN"; exit 7; fi
V="$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null || echo '?')"
emit "NODE_INSTALL_DONE $V"
`;

export const PROBE_BUNDLED_NODE_SH = String.raw`if [ -x "$NODE_BIN" ]; then
  V="$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null || echo '')"
  if [ -n "$V" ]; then printf 'NODE_CACHED %s\n' "$V"; fi
else
  printf 'NODE_MISSING\n'
fi
`;

export const BUNDLED_NODE_VERSION = '22.13.0';
export const NPM_RENAME_CONFLICT = 'ENOTEMPTY (rename): check for files in use in the remote runtime directory, then retry installation.';

export const NODE_DIST_BASE_URL_DEFAULT = 'https://nodejs.org/dist';

export const CODEX_RELEASE_INSTALLER_URL_BASE = 'https://github.com/openai/codex/releases/download';
export const CODEX_LATEST_INSTALLER_URL = 'https://chatgpt.com/codex/install.sh';

export const VERIFY_CODEX_LAYOUT_SH = String.raw`verify_codex_layout() {
  local root
  root="$(dirname "$BIN_PATH")"
  [ -f "$root/codex-package.json" ] &&
    [ -x "$root/bin/codex" ] &&
    [ -x "$root/bin/codex-code-mode-host" ] &&
    [ -x "$root/codex-path/rg" ] &&
    [ -d "$root/codex-resources" ] || return 1
  if [ "$(uname -s)" = "Linux" ]; then
    [ -x "$root/codex-resources/bwrap" ] || return 1
  fi
}
`;

export const CHECK_EXISTING_CODEX_SH = String.raw`if [ -e "$SENTINEL" ] || [ -L "$SENTINEL" ] ||
   [ -e "$CODEX_HOME_DIR/packages/standalone" ] || [ -L "$CODEX_HOME_DIR/packages/standalone" ]; then
  if [ -f "$SENTINEL" ] && [ -x "$BIN_PATH" ] && verify_codex_layout; then
    V="$("$BIN_PATH" --version 2>/dev/null | head -1 || true)"
    if [ "${'$'}{V##* }" = "$CODEX_RELEASE" ]; then
      emit "READY $CODEX_RELEASE"
      exit 0
    fi
  fi
  emit "CODEX_INSTALL_INCOMPATIBLE"
  exit 11
fi`;

export const CODEX_INSTALL_LOCK_SH = String.raw`INSTALL_LOCK="$INSTALL_DIR/.codex-install-lock"
INSTALL_GUARD="$INSTALL_DIR/.codex-install-guard"
KERNEL_LOCK_TOOL=
codex_lock_guard() {
  [ ! -L "$INSTALL_GUARD" ] && { [ -f "$INSTALL_GUARD" ] || [ ! -e "$INSTALL_GUARD" ]; } || return 1
  exec 9>>"$INSTALL_GUARD" || return 1
  # Only contention is busy. A filesystem that cannot lock relies on the owner record.
  if command -v flock >/dev/null 2>&1; then
    flock -n 9 2>/dev/null
    case $? in 0) KERNEL_LOCK_TOOL=flock ;; 1) return 1 ;; esac
  elif command -v lockf >/dev/null 2>&1; then
    lockf -s -t 0 9 2>/dev/null
    case $? in 0) KERNEL_LOCK_TOOL=lockf ;; 75) return 1 ;; esac
  fi
  return 0
}
codex_process_id() {
  local STAT= BOOT=
  if [ -r /proc/self/stat ]; then
    { IFS= read -r STAT < "/proc/$1/stat" && IFS= read -r BOOT < /proc/sys/kernel/random/boot_id; } 2>/dev/null || return 1
    set -- ${'$'}{STAT##*) }
    case "$BOOT" in *[0-9A-Za-z]*) ;; *) return 1 ;; esac
    case "${'$'}{20:-}" in ''|*[!0-9]*) return 1 ;; esac
    printf '%s-%s' "$BOOT" "${'$'}{20}"
  else
    STAT="$(LC_ALL=C TZ=UTC0 ps -p "$1" -o lstart= 2>/dev/null)" || return 1
    STAT="${'$'}{STAT//[!0-9A-Za-z]/_}"
    case "$STAT" in *[0-9A-Za-z]*) ;; *) return 1 ;; esac
    printf '%s' "$STAT"
  fi
}
codex_process_pgid() {
  local STAT= PGID=
  if [ -r /proc/self/stat ]; then
    IFS= read -r STAT < "/proc/$1/stat" 2>/dev/null || return 1
    set -- ${'$'}{STAT##*) }
    PGID="${'$'}{3:-}"
  else
    PGID="$(LC_ALL=C ps -p "$1" -o pgid= 2>/dev/null)" || return 1
    PGID="${'$'}{PGID//[!0-9]/}"
  fi
  case "$PGID" in ''|*[!0-9]*|0) return 1 ;; esac
  printf '%s' "$PGID"
}
codex_boot_changed() {
  local BOOT=
  [ -r /proc/sys/kernel/random/boot_id ] || return 1
  IFS= read -r BOOT < /proc/sys/kernel/random/boot_id 2>/dev/null || return 1
  case "$BOOT" in *[0-9A-Za-z]*) ;; *) return 1 ;; esac
  case "$1" in
    ????????-????-????-????-????????????-[0-9]*)
      case "${'$'}{1##*-}" in ''|*[!0-9]*) return 1 ;; esac
      [ "${'$'}{1%-*}" != "$BOOT" ]
      ;;
    *) return 1 ;;
  esac
}
codex_target_absent() {
  local ERR=
  if ERR="$(LC_ALL=C kill -0 -- "$1" 2>&1)"; then
    return 1
  fi
  case "$ERR" in
    *"No such process"*) return 0 ;;
    *) return 1 ;;
  esac
}
codex_lock_held() {
  local RECORD MODE= HOST= PID= ID= EXTRA= CUR_ID= FOUND=
  [ ! -L "$INSTALL_LOCK" ] && [ -d "$INSTALL_LOCK" ] || return 0
  for RECORD in "$INSTALL_LOCK"/*; do
    [ -e "$RECORD" ] || [ -L "$RECORD" ] || continue
    FOUND=1
    [ ! -L "$RECORD" ] || return 0
    case "${'$'}{RECORD##*/}" in owner@*) ;; *) return 0 ;; esac
    IFS=@ read -r _ MODE HOST PID ID EXTRA <<< "${'$'}{RECORD##*/}"
    [ -z "${'$'}{EXTRA:-}" ] || return 0
    case "$MODE" in
      flock|lockf)
        # Reclaim a kernel-guarded record only after holding the same guard lock.
        [ "$KERNEL_LOCK_TOOL" = "$MODE" ] || return 0
        ;;
      pgrp)
        [ "$HOST" = "$(uname -n)" ] && [ -n "$ID" ] || return 0
        case "$PID" in ''|*[!0-9]*|0) return 0 ;; esac
        if codex_boot_changed "$ID"; then
          :
        elif CUR_ID="$(codex_process_id "$PID")"; then
          # Non-empty differing start id proves reuse; POSIX kernels never reuse a live PGID.
          case "$CUR_ID" in *[0-9A-Za-z]*) ;; *) return 0 ;; esac
          [ "$CUR_ID" != "$ID" ] || return 0
        else
          # Distinguish confirmed ESRCH (both parent and its process group) from query failures.
          { [ ! -r /proc/self/stat ] || [ ! -e "/proc/$PID" ]; } &&
            codex_target_absent "$PID" &&
            codex_target_absent "-$PID" || return 0
        fi
        ;;
      pid)
        # Shared process group without a kernel lock cannot prove orphaned writers exited.
        [ "$HOST" = "$(uname -n)" ] && [ -n "$ID" ] && codex_boot_changed "$ID" || return 0
        ;;
      *)
        return 0
        ;;
    esac
    # Remove only proven-dead names; another caller may already have written a live one.
    [ -z "${'$'}{1:-}" ] || rm -f "$RECORD"
  done
  # An empty marker comes from an earlier installer, which records no owner.
  [ -n "$FOUND" ] || [ -n "$(find "$INSTALL_LOCK" -maxdepth 0 -mmin +30 2>/dev/null)" ] || return 0
  return 1
}
codex_lock_acquire() {
  local MODE=pid SELF_ID= MY_PGID=
  codex_lock_guard || return 1
  if ! mkdir "$INSTALL_LOCK" 2>/dev/null; then
    codex_lock_held reclaim && return 1
  fi
  if [ -n "$KERNEL_LOCK_TOOL" ]; then
    MODE="$KERNEL_LOCK_TOOL"
    SELF_ID=kernel
  else
    SELF_ID="$(codex_process_id $$)" || SELF_ID=
    MY_PGID="$(codex_process_pgid $$)" || MY_PGID=
    if [ -n "$SELF_ID" ] && [ "$MY_PGID" = "$$" ]; then
      MODE=pgrp
    fi
  fi
  CODEX_LOCK_OWNER="$INSTALL_LOCK/owner@$MODE@$(uname -n)@$$@$SELF_ID"
  : > "$CODEX_LOCK_OWNER" || { rmdir "$INSTALL_LOCK" 2>/dev/null; return 1; }
  trap 'rm -f "$CODEX_LOCK_OWNER"; rmdir "$INSTALL_LOCK" 2>/dev/null || true' EXIT
  # Without a kernel lock two callers can reclaim at once; only a sole record wins.
  set -- "$INSTALL_LOCK"/*
  [ "$#" -eq 1 ] && [ "$1" = "$CODEX_LOCK_OWNER" ]
}`;

export const BOOTSTRAP_SH = String.raw`#!/usr/bin/env bash
set -u
set -o pipefail

AGENT_KIND="${'$'}{1:-}"
SERVER_VER="${'$'}{2:-v1}"
NODE_VER="${'$'}{3:-22.13.0}"
NODE_BASE_URL="${'$'}{4:-https://nodejs.org/dist}"
CODEX_RELEASE="${'$'}{5:-}"
CLAUDE_RELEASE="${'$'}{6:-}"
COPY_CODEX_LOGIN="${'$'}{7:-1}"
MISSING_CODEX_ONLY="${'$'}{8:-0}"

emit() { printf '%s\n' "$*"; }

# Per-agent install method:
#  - claude-code: npm install into our isolated $INSTALL_DIR/node_modules/
#  - codex:       official install.sh full package, redirected via CODEX_HOME
#                 to our isolated $INSTALL_DIR/codex-home/. Why managed install:
#                 codex daemon mode (app-server daemon bootstrap --remote-control)
#                 requires a "managed install" at $CODEX_HOME/packages/standalone/current/codex.
#                 The npm @openai/codex package does NOT create that layout
#                 (see codex-rs/app-server-daemon/src/managed_install.rs).
case "$AGENT_KIND" in
  claude-code)
    if [ -z "$CLAUDE_RELEASE" ]; then
      emit "ERROR missing Claude Code release"
      exit 4
    fi
    NPM_PKG="@anthropic-ai/claude-code@$CLAUDE_RELEASE"
    BIN_NAME="claude"
    ;;
  codex)       NPM_PKG="";                          BIN_NAME="codex"  ;;
  *) emit "ERROR unknown agent kind: $AGENT_KIND"; exit 10 ;;
esac

emit "PROBE_START"

INSTALL_DIR="$HOME/.xdt-server/$SERVER_VER"
NODE_DIR="$INSTALL_DIR/node"
NODE_BIN="$NODE_DIR/bin/node"
NPM_BIN="$NODE_DIR/bin/npm"
SENTINEL="$INSTALL_DIR/.installed-$AGENT_KIND"
# codex 走完整 codex-package (install.sh), 保留 current/codex 兼容入口;
# claude-code 走 npm,binary 在 isolated node_modules/.bin 下。
# 所有路径都在 ~/.xdt-server/$SERVER_VER/ 下,卸载只需 rm -rf 这一棵树。
if [ "$AGENT_KIND" = "codex" ]; then
  CODEX_HOME_DIR="$INSTALL_DIR/codex-home"
  CODEX_INSTALL_BIN="$CODEX_HOME_DIR/bin"
  BIN_PATH="$CODEX_HOME_DIR/packages/standalone/current/codex"
else
  BIN_PATH="$INSTALL_DIR/node_modules/.bin/$BIN_NAME"
fi
${VERIFY_CODEX_LAYOUT_SH}
if [ "$AGENT_KIND" = "codex" ] && [ "$MISSING_CODEX_ONLY" = "1" ]; then
  ${CHECK_EXISTING_CODEX_SH}
  mkdir -p "$INSTALL_DIR" || { emit "ERROR cannot prepare install directory"; exit 4; }
  ${CODEX_INSTALL_LOCK_SH}
  if ! codex_lock_acquire; then
    emit "CODEX_INSTALL_BUSY"
    exit 12
  fi
  # Another installer may have completed while this caller acquired the lock.
  ${CHECK_EXISTING_CODEX_SH}
else
  mkdir -p "$INSTALL_DIR"
fi
emit "INSTALL_DIR $INSTALL_DIR"

# ── ensure bundled Node ────────────────────────────────────────────────────
# Always use our own Node. System node is ignored entirely — too many ways
# for it to be missing / broken / version-mismatched / hidden behind shell
# init.

check_node() {
  local bin="$1/bin" npm_version
  [ -x "$bin/node" ] && [ -x "$bin/npm" ] &&
    V="$("$bin/node" -p 'process.versions.node' 2>/dev/null)" && [ -n "$V" ] &&
    npm_version="$(PATH="$bin:$PATH" "$bin/npm" --version 2>/dev/null)" && [ -n "$npm_version" ]
}

ensure_node() {
  if check_node "$NODE_DIR"; then
    emit "NODE_CACHED $V"
    return 0
  fi

  emit "NODE_INSTALL_START $NODE_VER"

  # Map uname to Node's release naming.
  OS_TAG=""
  ARCH_TAG=""
  case "$(uname -s)" in
    Darwin) OS_TAG="darwin" ;;
    Linux)  OS_TAG="linux"  ;;
    *)      emit "ERROR unsupported OS: $(uname -s)"; exit 6 ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) ARCH_TAG="arm64" ;;
    x86_64|amd64)  ARCH_TAG="x64"   ;;
    *)             emit "ERROR unsupported arch: $(uname -m)"; exit 6 ;;
  esac

  BASE="node-v${'$'}{NODE_VER}-${'$'}{OS_TAG}-${'$'}{ARCH_TAG}"
  URL="${'$'}{NODE_BASE_URL}/v${'$'}{NODE_VER}/${'$'}{BASE}.tar.gz"
  STAGE="$(mktemp -d "$INSTALL_DIR/.node-stage.XXXXXXXX")" || { emit "ERROR cannot stage Node"; exit 7; }
  trap 'rm -rf "$STAGE"' EXIT
  TMP="$STAGE/node.tar.gz"

  # Need a downloader. curl ships with every macOS & most Linux; wget is
  # the common fallback. Bail clearly if neither is present.
  ${SELECT_DOWNLOADER_SH}

  emit "NODE_DOWNLOAD $URL"
  if [ "$DL" = "curl" ]; then
    # -fSL: fail on HTTP errors, show server errors, follow redirects.
    # --connect-timeout: don't hang forever on broken networks.
    if ! curl -fSL --connect-timeout 15 -o "$TMP" "$URL" 2>&1 \
        | while IFS= read -r line; do emit "INSTALL_LOG [curl] $line"; done; then
      rm -f "$TMP"
      emit "ERROR download failed ($DL): $URL"
      exit 7
    fi
  else
    if ! wget -q -O "$TMP" "$URL" 2>&1 \
        | while IFS= read -r line; do emit "INSTALL_LOG [wget] $line"; done; then
      rm -f "$TMP"
      emit "ERROR download failed ($DL): $URL"
      exit 7
    fi
  fi

  if [ ! -s "$TMP" ]; then
    rm -f "$TMP"
    emit "ERROR downloaded file is empty: $URL"
    exit 7
  fi

  emit "NODE_EXTRACT $BASE"
  mkdir "$STAGE/new" || { emit "ERROR cannot stage Node"; exit 7; }
  if ! tar -xzf "$TMP" -C "$STAGE/new" --strip-components=1 2>&1 \
      | while IFS= read -r line; do emit "INSTALL_LOG [tar] $line"; done; then
    rm -f "$TMP"
    emit "ERROR failed to extract tarball $BASE"
    exit 7
  fi
  rm -f "$TMP"

  if ! check_node "$STAGE/new"; then
    emit "ERROR node or npm unusable after extracting $BASE"
    exit 7
  fi
  if [ -e "$NODE_DIR" ] || [ -L "$NODE_DIR" ]; then
    mv "$NODE_DIR" "$STAGE/old" || { emit "ERROR cannot replace bundled Node"; exit 7; }
  fi
  if ! mv "$STAGE/new" "$NODE_DIR"; then
    if { [ -e "$STAGE/old" ] || [ -L "$STAGE/old" ]; } && ! mv "$STAGE/old" "$NODE_DIR"; then
      trap 'rm -rf "$STAGE/new"' EXIT
      emit "ERROR cannot restore bundled Node; backup at $STAGE/old"
      exit 7
    fi
    emit "ERROR cannot install bundled Node"
    exit 7
  fi
  emit "NODE_INSTALL_DONE $V"
}

# ensure_node moved into the claude-code branch below — codex doesn't need Node.

# (PATH-prepend bundled node was here; moved into the claude-code install branch.)

# ── verify existing agent install (idempotent re-run case) ─────────────────
# 永远先直接 exec $BIN_PATH (兼容两种形态):
#   - native binary (Mach-O / ELF): 唯一可行路径 — node 会因为 .exe / 别的
#     非 .js 后缀 throw ERR_UNKNOWN_FILE_EXTENSION。注意 @anthropic-ai/claude-code
#     的 bin/claude.exe 在 macOS 上是 Mach-O arm64, 名字误导
#   - JS shim (#!/usr/bin/env node ...): shebang 走 PATH 找 node; 如果系统
#     PATH 没 node (mac CI 账户常见), 走 fallback 用 bundled $NODE_BIN
# chmod +x real target 兜底 — npm 装 native binary 偶尔丢 +x mode。
# 失败时把 stderr + ls / file / head 几行 emit 到 INSTALL_LOG (silent install
# pipeline 透传到 desktop main log), 不用 ssh 进远端调试。
verify_binary() {
  if [ ! -L "$BIN_PATH" ] && [ ! -x "$BIN_PATH" ] && [ ! -f "$BIN_PATH" ]; then return 1; fi
  if [ "$AGENT_KIND" = "codex" ] && ! verify_codex_layout; then
    emit "INSTALL_LOG incomplete Codex package layout"
    return 1
  fi
  _STDERR_LOG="$INSTALL_DIR/.verify-stderr-$$"

  # Make sure the real binary (follow symlink) is executable — npm shim 创建
  # 时偶尔丢 +x 位 (尤其在 npm 把 .exe 名 file 当 Windows-only 后)。
  _REAL_TARGET="$(readlink -f "$BIN_PATH" 2>/dev/null || echo "$BIN_PATH")"
  chmod +x "$_REAL_TARGET" 2>/dev/null || true

  # Try direct exec first — works for native binaries (the common case for
  # claude-code on real platforms after optional dep installs) AND for JS
  # shims whose shebang can find node on PATH.
  V="$("$BIN_PATH" --version 2>"$_STDERR_LOG" | head -1 || true)"

  # Fallback (claude-code only): if direct exec produced no output, the bin
  # might be a JS shim and shebang 'env node' couldn't find node. Try with
  # bundled $NODE_BIN explicitly. Append stderr (don't overwrite) so both
  # attempts' errors are captured for diagnostics.
  if [ -z "$V" ] && [ "$AGENT_KIND" = "claude-code" ]; then
    V="$("$NODE_BIN" "$BIN_PATH" --version 2>>"$_STDERR_LOG" | head -1 || true)"
  fi

  if [ -n "$V" ] &&
     { [ "$AGENT_KIND" != "claude-code" ] || [ "${'$'}{V%% *}" = "$CLAUDE_RELEASE" ]; } &&
     { [ "$AGENT_KIND" != "codex" ] || [ "${'$'}{V##* }" = "$CODEX_RELEASE" ]; }; then
    rm -f "$_STDERR_LOG"
    return 0
  fi
  if [ -n "$V" ]; then
    emit "INSTALL_LOG [verify-fail] $AGENT_KIND version $V does not match managed pin"
    # The binary ran and identified a stale release. Reinstall without launching
    # binary-failure diagnostics (notably file's magic database on Git Bash).
    rm -f "$_STDERR_LOG"
    return 1
  fi
  # Diagnostics on failure — these go to INSTALL_LOG so the desktop main process
  # logs them (silent install pipeline forwards INSTALL_LOG lines verbatim).
  emit "INSTALL_LOG [verify-fail] AGENT_KIND=$AGENT_KIND BIN_PATH=$BIN_PATH NODE_BIN=$NODE_BIN"
  if [ -s "$_STDERR_LOG" ]; then
    while IFS= read -r _line; do
      emit "INSTALL_LOG [verify-stderr] $_line"
    done < "$_STDERR_LOG"
  else
    emit "INSTALL_LOG [verify-fail] (no stderr captured; binary may have exited 0 with empty stdout)"
  fi
  ls -la "$BIN_PATH" 2>&1 | while IFS= read -r _line; do
    emit "INSTALL_LOG [verify-fail ls] $_line"
  done
  if command -v file >/dev/null 2>&1; then
    file "$BIN_PATH" 2>&1 | while IFS= read -r _line; do
      emit "INSTALL_LOG [verify-fail file] $_line"
    done
  fi
  # If it's a symlink (npm bin shim), follow it and dump the real file's shebang
  _REAL="$(readlink -f "$BIN_PATH" 2>/dev/null || echo "$BIN_PATH")"
  if [ "$_REAL" != "$BIN_PATH" ]; then
    emit "INSTALL_LOG [verify-fail readlink] $BIN_PATH -> $_REAL"
  fi
  head -3 "$_REAL" 2>&1 | while IFS= read -r _line; do
    emit "INSTALL_LOG [verify-fail head] $_line"
  done
  rm -f "$_STDERR_LOG"
  return 1
}

if [ -f "$SENTINEL" ]; then
  if verify_binary; then emit "READY $V"; exit 0; fi
  # sentinel present but binary unrunnable → fall through to reinstall
fi

# ── install agent ─────────────────────────────────────────────────────────
# claude-code: bundled-Node + npm install (agent shim needs node at runtime).
# codex:       official install.sh standalone, isolated under our CODEX_HOME
#              (daemon mode requires the standalone layout — see top-of-script comment).
if [ "$AGENT_KIND" = "claude-code" ]; then
  ensure_node
  # PATH-prepend bundled node so the agent CLI's shebang (#!/usr/bin/env node)
  # finds bundled node at runtime + npm postinstall scripts see sandboxed node.
  export PATH="$NODE_DIR/bin:$PATH"

  cd "$INSTALL_DIR" || { emit "ERROR cannot cd to $INSTALL_DIR"; exit 4; }
  if [ ! -f "package.json" ]; then
    printf '%s\n' '{"name":"xdt-server","private":true}' > package.json
  fi

  QUARANTINE_ROOT=""
  QUARANTINE_COUNT=0
  QUARANTINE_HAS_NFS=0
  quarantine_anthropic_tree() {
    local force="${'$'}{1:-0}"
    local package_root="node_modules/@anthropic-ai"
    local stale_temp=""
    local stale_nfs=""
    local candidate=""
    local suffix=0
    if [ ! -d "$package_root" ]; then return 1; fi
    for candidate in node_modules/@anthropic-ai/.claude-code-*; do
      if [ -e "$candidate" ] || [ -L "$candidate" ]; then stale_temp="$candidate"; break; fi
    done
    stale_nfs="$(find "$package_root" -name '.nfs*' -print 2>/dev/null | awk 'NR == 1 { first = $0 } END { if (first != "") print first }')"
    if [ "$force" != "1" ] && [ -z "$stale_temp" ] && [ -z "$stale_nfs" ]; then return 1; fi
    if [ -n "$stale_nfs" ]; then
      if [ "$QUARANTINE_HAS_NFS" != "1" ]; then
        emit "INSTALL_LOG stale .nfs files detected in the remote runtime directory: on an NFS home directory, an old process still holding binaries can leave .nfs files and cause directory rename conflicts during upgrade; when possible, deploy the runtime directory on a local disk"
      fi
      QUARANTINE_HAS_NFS=1
    fi
    if [ -z "$QUARANTINE_ROOT" ]; then
      candidate="$INSTALL_DIR/.anthropic-ai-retired-$$"
      while [ -e "$candidate" ]; do
        suffix=$((suffix + 1))
        candidate="$INSTALL_DIR/.anthropic-ai-retired-$$-$suffix"
      done
      if ! mkdir "$candidate" 2>/dev/null; then return 1; fi
      QUARANTINE_ROOT="$candidate"
    fi
    QUARANTINE_COUNT=$((QUARANTINE_COUNT + 1))
    if ! mv "$package_root" "$QUARANTINE_ROOT/tree-$QUARANTINE_COUNT" 2>/dev/null; then return 1; fi
    emit "INSTALL_LOG stale @anthropic-ai tree quarantined"
    return 0
  }
  cleanup_anthropic_quarantine() {
    if [ -n "$QUARANTINE_ROOT" ]; then
      if [ "$QUARANTINE_HAS_NFS" = "1" ]; then
        emit "INSTALL_LOG stale @anthropic-ai tree retained because files are still in use"
        return 0
      fi
      if ! rm -rf "$QUARANTINE_ROOT" 2>/dev/null; then
        emit "INSTALL_LOG stale @anthropic-ai tree retained because files are still in use"
      fi
    fi
  }
  is_npm_rename_conflict() {
    awk '
      /^npm (error|ERR!) code / { conflict = ($0 ~ /^npm (error|ERR!) code ENOTEMPTY$/) }
      /^npm (error|ERR!) syscall / { rename = ($0 ~ /^npm (error|ERR!) syscall rename$/) }
      END { exit !(conflict && rename) }
    ' "$1"
  }

  # Detect & quarantine stale "claude.exe placeholder" state. Background: when a
  # previous install ran without --include=optional (or with a host npmrc
  # that suppressed optional deps), @anthropic-ai/claude-code's
  # @anthropic-ai/claude-cli-<plat>-<arch> native CLI optional dep didn't
  # install, leaving node_modules/.bin/claude symlinked to a placeholder
  # bin/claude.exe (a sh script that just prints "Error: claude native binary
  # not installed"). npm's idempotent install sees node_modules "satisfying"
  # package.json and won't re-resolve the optional even when --include=optional
  # is now passed. Solution: quarantine @anthropic-ai/ to force a fresh resolve.
  if [ -L "node_modules/.bin/claude" ]; then
    _LINK_TARGET="$(readlink "node_modules/.bin/claude" 2>/dev/null || echo '')"
    case "$_LINK_TARGET" in
      *.exe)
        if dd if="node_modules/.bin/claude" bs=512 count=1 2>/dev/null | grep -q "claude native binary not installed"; then
          emit "INSTALL_LOG previous install left placeholder native CLI ($_LINK_TARGET); quarantining node_modules/@anthropic-ai for fresh install"
          if ! quarantine_anthropic_tree 1; then
            emit "ERROR cannot quarantine placeholder @anthropic-ai tree"
            exit 4
          fi
        fi
        ;;
    esac
  fi

  quarantine_anthropic_tree || true

  emit "INSTALL_START $NPM_PKG"
  # Absolute path to bundled npm — don't rely on PATH inside npm's child
  # processes (some postinstall scripts mess with PATH).
  #
  # Flag rationale:
  #   --include=optional: @anthropic-ai/claude-code ships per-platform native
  #     CLI binary via optionalDependencies (@anthropic-ai/claude-cli-<plat>-<arch>).
  #     Some macOS / CI accounts have a global npmrc that omits optional, which
  #     leaves only the bin/claude.exe sh-script placeholder ("Error: claude
  #     native binary not installed"). Forcing --include=optional bypasses this.
  #   --foreground-scripts: surface postinstall output (the placeholder echo
  #     above hints "Either postinstall did not run" — making postinstall
  #     visible lets us diagnose silently-skipped postinstall hooks).
  #   no --prefix: we're already cd'd into $INSTALL_DIR. --prefix on some npm
  #     versions skips postinstall when the prefix differs from cwd.
  # Redirect (2>&1): merge stderr into stdout so INSTALL_LOG captures
  # postinstall output — the old "2>&1 1>/dev/null" silently dropped stdout,
  # masking the actual install failure for ~6 months on macOS hosts.
  # Capture npm's exit status before capping log output. A direct pipe to head
  # reports the pipe status, which can hide npm failures on repair paths.
  NPM_ATTEMPT=1
  NPM_LOG="$INSTALL_DIR/.npm-install-$$-$NPM_ATTEMPT.log"
  while :; do
    "$NPM_BIN" install --no-audit --no-fund --include=optional --foreground-scripts "$NPM_PKG" >"$NPM_LOG" 2>&1
    NPM_EXIT=$?
    if [ "$NPM_EXIT" -eq 0 ] || [ "$NPM_ATTEMPT" -ge 2 ] || ! is_npm_rename_conflict "$NPM_LOG"; then
      break
    fi
    if ! quarantine_anthropic_tree; then
      break
    fi
    emit "INSTALL_LOG npm rename conflict recovered; retrying once"
    rm -f "$NPM_LOG"
    NPM_ATTEMPT=$((NPM_ATTEMPT + 1))
    NPM_LOG="$INSTALL_DIR/.npm-install-$$-$NPM_ATTEMPT.log"
  done
  if [ "$NPM_EXIT" -ne 0 ] && is_npm_rename_conflict "$NPM_LOG"; then
    rm -f "$NPM_LOG"
    emit "ERROR npm install failed (exit $NPM_EXIT): ${NPM_RENAME_CONFLICT}"
    exit 4
  fi
  head -200 "$NPM_LOG" | while IFS= read -r line; do
    emit "INSTALL_LOG $line"
  done
  rm -f "$NPM_LOG"
  cleanup_anthropic_quarantine
  if [ "$NPM_EXIT" -ne 0 ]; then
    emit "ERROR npm install failed (exit $NPM_EXIT)"
    exit 4
  fi
  emit "INSTALL_DONE"

elif [ "$AGENT_KIND" = "codex" ]; then
  # codex standalone — no bundled Node needed (binary is self-contained).
  if ! command -v curl >/dev/null 2>&1; then
    emit "ERROR curl required for codex standalone install"
    exit 7
  fi
  # Preflight: OpenAI 的 install.sh 用 /^[0-9a-fA-F]{64}$/ 校验 SHA256, 而
  # mawk (Debian/Ubuntu 默认 awk) 不支持 ERE interval quantifier {n}, 跑到
  # SHA256 校验那一步会永远不 match, 报 "Could not find SHA-256 digest..."。
  # 提前一句话拒了, 给用户清晰的修复命令, 比让 install.sh 跑半天再失败友好。
  if ! awk 'BEGIN{ if ("aaaa" ~ /^a{4}$/) exit 0; exit 1 }' 2>/dev/null; then
    emit "ERROR 远端 awk 不支持 ERE interval quantifier (大概率是 mawk, Debian/Ubuntu 默认)。codex 官方 install.sh 的 SHA256 校验依赖 {n} 量词, 在 mawk 上必失败。请在远端跑: sudo apt install -y gawk && sudo update-alternatives --set awk /usr/bin/gawk"
    exit 4
  fi
  mkdir -p "$CODEX_HOME_DIR" "$CODEX_INSTALL_BIN"

  # One-time auth mirror: if user already has ~/.codex/auth.json, copy it
  # into our isolated CODEX_HOME (cp -n = never clobber). We never touch
  # user's ~/.codex/. Subsequent re-installs skip (file exists).
  if [ "$COPY_CODEX_LOGIN" = "1" ] && [ -f "$HOME/.codex/auth.json" ] && [ ! -f "$CODEX_HOME_DIR/auth.json" ]; then
    cp -n "$HOME/.codex/auth.json" "$CODEX_HOME_DIR/auth.json" 2>/dev/null \
      && emit "INSTALL_LOG mirrored existing $HOME/.codex/auth.json -> $CODEX_HOME_DIR/auth.json"
  fi

  emit "INSTALL_START codex-package"
  # install.sh respects three env vars to keep everything in our tree:
  #   CODEX_HOME            → tarball extract target + daemon state + auth
  #   CODEX_INSTALL_DIR     → "visible command" symlink dir (we don't add to PATH; daemon uses absolute path)
  #   CODEX_NON_INTERACTIVE=1 → never prompt; declines all yes/no (won't uninstall user's system codex, won't auto-launch)
  export CODEX_HOME="$CODEX_HOME_DIR"
  export CODEX_INSTALL_DIR="$CODEX_INSTALL_BIN"
  export CODEX_NON_INTERACTIVE=1
  # Stage 1: fetch install.sh to disk (so we can separate curl failures from sh failures).
  # When installing a pinned older Codex release, use that release's installer too:
  # the latest installer may expect a newer package layout.
  INSTALLER_TMP="$INSTALL_DIR/codex-install.sh"
  if [ -n "$CODEX_RELEASE" ]; then
    INSTALLER_URL="${CODEX_RELEASE_INSTALLER_URL_BASE}/rust-v$CODEX_RELEASE/install.sh"
  else
    INSTALLER_URL="${CODEX_LATEST_INSTALLER_URL}"
  fi
  if ! curl -fsSL --connect-timeout 30 --max-time 120 -o "$INSTALLER_TMP" \
       "$INSTALLER_URL" 2>&1 \
       | while IFS= read -r line; do emit "INSTALL_LOG [curl install.sh] $line"; done; then
    CURL_EXIT=${'$'}{PIPESTATUS[0]:-1}
    emit "ERROR failed to download codex install.sh (curl exit=$CURL_EXIT)"
    exit 4
  fi
  CURL_EXIT=${'$'}{PIPESTATUS[0]:-1}
  if [ "$CURL_EXIT" -ne 0 ]; then
    emit "ERROR failed to download codex install.sh (curl exit=$CURL_EXIT)"
    exit 4
  fi
  if [ ! -s "$INSTALLER_TMP" ]; then
    emit "ERROR codex install.sh downloaded but empty"
    exit 4
  fi
  emit "INSTALL_LOG downloaded install.sh ($(wc -c < "$INSTALLER_TMP") bytes)"

  # The upstream installer may append PATH blocks even in non-interactive mode.
  # Give those edits a disposable home. CODEX_HOME and CODEX_INSTALL_DIR above
  # already point to the managed installation, and no user dotfile is opened.
  if ! INSTALLER_HOME="$(mktemp -d "$INSTALL_DIR/.codex-installer-home.XXXXXX")"; then
    emit "ERROR cannot prepare temporary Codex installer home"
    exit 4
  fi
  if [ -n "$CODEX_RELEASE" ]; then
    emit "INSTALL_LOG using pinned Codex release $CODEX_RELEASE"
    HOME="$INSTALLER_HOME" ZDOTDIR="$INSTALLER_HOME" XDG_CONFIG_HOME="$INSTALLER_HOME" \
      sh "$INSTALLER_TMP" --release "$CODEX_RELEASE" 2>&1 | while IFS= read -r line; do
      emit "INSTALL_LOG [install.sh] $line"
    done
  else
    HOME="$INSTALLER_HOME" ZDOTDIR="$INSTALLER_HOME" XDG_CONFIG_HOME="$INSTALLER_HOME" \
      sh "$INSTALLER_TMP" 2>&1 | while IFS= read -r line; do
      emit "INSTALL_LOG [install.sh] $line"
    done
  fi
  SH_EXIT=${'$'}{PIPESTATUS[0]:-1}
  rm -rf "$INSTALLER_HOME"
  rm -f "$INSTALLER_TMP" 2>/dev/null || true
  if [ "$SH_EXIT" -ne 0 ]; then
    emit "ERROR install.sh exit=$SH_EXIT"
    exit 4
  fi
  # New installs must be the full package. The official installer supplies
  # the compatibility symlink used by existing daemon / one-shot callers.
  if [ ! -f "$CODEX_HOME_DIR/packages/standalone/current/codex-package.json" ] || ! verify_codex_layout; then
    emit "ERROR install.sh did not produce a complete Codex package"
    exit 5
  fi

  if [ ! -x "$BIN_PATH" ]; then
    emit "ERROR install.sh succeeded but $BIN_PATH not executable"
    exit 5
  fi
  emit "INSTALL_DONE"
fi

if ! verify_binary; then
  emit "ERROR installed but $BIN_PATH not runnable"
  exit 5
fi

if ! touch "$SENTINEL"; then
  if [ "$AGENT_KIND" = "codex" ]; then
    emit "ERROR Codex package installed but completion marker could not be saved"
    exit 13
  fi
fi
emit "READY $V"
exit 0
`;
