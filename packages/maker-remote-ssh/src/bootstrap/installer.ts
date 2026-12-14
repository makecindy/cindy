import type { RemoteHost } from '../RemoteHost.js';
import claudeLatest from '../../../../tools/claude/latest.json';
import codexLatest from '../../../../tools/codex-package/latest.json';
import piLatest from '../../../../tools/pi/latest.json';
import {
  BOOTSTRAP_SH,
  CHECK_EXISTING_CODEX_SH,
  SELECT_DOWNLOADER_SH,
  BUNDLED_NODE_VERSION,
  NODE_DIST_BASE_URL_DEFAULT,
  PROBE_BUNDLED_NODE_SH,
  VERIFY_CODEX_LAYOUT_SH,
  REMOTE_SERVER_SCHEMA_VERSION,
} from './bootstrap-script.js';

export { REMOTE_SERVER_SCHEMA_VERSION };

export type RemoteAgentKind = 'claude-code' | 'codex' | 'pi';

export const PINNED_CLAUDE_CODE_VERSION = claudeLatest.version;
export const PINNED_CODEX_RELEASE_VERSION = codexLatest.version;
export const PINNED_PI_VERSION = piLatest.version;

export interface ProbeResult {
  agentKind: RemoteAgentKind;
  nodeReady: boolean;
  nodeVersion: string | null;
  installed: boolean;
  installedVersion: string | null;
  fromPath?: boolean;
  runtimeBinDir?: string | null;
  installDir: string;
  binaryPath: string | null;
  error: string | null;
}

export interface InstallResult extends ProbeResult {
  ready: boolean;
  codexCompletionMarkerFailed?: true;
}

export interface RemoteAgentInstallOptions {
  copyCodexLogin?: boolean;
  missingCodexOnly?: boolean;
}

export class RemoteCodexInstallPreflightError extends Error {
  constructor(readonly reason: 'incompatible' | 'busy' | 'probe-failed') {
    super(reason);
    this.name = 'RemoteCodexInstallPreflightError';
  }
}

function checkCodexPreflightExit(exitCode: number | null, stdout: string) {
  const lines = stdout.split(/\r?\n/);
  if (exitCode === 11 && lines.includes('CODEX_INSTALL_INCOMPATIBLE')) {
    throw new RemoteCodexInstallPreflightError('incompatible');
  }
  if (exitCode === 12 && lines.includes('CODEX_INSTALL_BUSY')) {
    throw new RemoteCodexInstallPreflightError('busy');
  }
}

export type InstallProgressEvent =
  | { kind: 'probe' }
  | { kind: 'install-dir'; path: string }
  | { kind: 'node-cached'; version: string }
  | { kind: 'node-install-start'; version: string }
  | { kind: 'node-download'; url: string }
  | { kind: 'node-extract'; basename: string }
  | { kind: 'node-install-done'; version: string }
  | { kind: 'already-installed'; version: string }
  | { kind: 'install-start'; pkg: string }
  | { kind: 'install-log'; line: string }
  | { kind: 'install-done' }
  | { kind: 'ready'; version: string }
  | { kind: 'error'; message: string };

const INSTALL_TIMEOUT_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 15_000;

const PI_PROBE_SH = String.raw`#!/usr/bin/env bash
set -u
SERVER_VER="${'$'}{1:-}"
PI_VERSION="${'$'}{2:-}"
INSTALL_DIR="$HOME/.xdt-server/$SERVER_VER"
BIN_PATH="$INSTALL_DIR/pi/pi"
printf 'INSTALL_DIR %s\n' "$INSTALL_DIR"
if [ -x "$BIN_PATH" ]; then
  V="$("$BIN_PATH" --version 2>/dev/null | head -1 || true)"
  # 取版本串末 token 精确比较(容忍 "pi 0.83.0" / "v0.83.0" 前缀, 拒绝
  # "10.83.0" 误匹配 "0.83.0" 的子串陷阱 —— R3 验证)。
  V_LAST="${'$'}{V##* }"
  [ "$V_LAST" = "$PI_VERSION" ] || [ "$V_LAST" = "v$PI_VERSION" ] && { printf 'READY %s\n' "$V"; exit 0; }
fi
printf 'NOT_INSTALLED\n'; exit 0
`;

const PI_INSTALL_SH = String.raw`#!/usr/bin/env bash
set -u
SERVER_VER="${'$'}{1:-}"
PI_VERSION="${'$'}{2:-}"
SHA_DARWIN_ARM64="${'$'}{3:-}"
SHA_DARWIN_X64="${'$'}{4:-}"
SHA_LINUX_ARM64="${'$'}{5:-}"
SHA_LINUX_X64="${'$'}{6:-}"
INSTALL_DIR="$HOME/.xdt-server/$SERVER_VER"
BIN_PATH="$INSTALL_DIR/pi/pi"
printf 'INSTALL_DIR %s\n' "$INSTALL_DIR"
# 幂等:已装且版本匹配 → READY。取末 token 精确比较(容忍前缀, 拒绝子串误判 —— R3)。
if [ -x "$BIN_PATH" ]; then
  V="$("$BIN_PATH" --version 2>/dev/null | head -1 || true)"
  V_LAST="${'$'}{V##* }"
  [ "$V_LAST" = "$PI_VERSION" ] || [ "$V_LAST" = "v$PI_VERSION" ] && { printf 'READY %s\n' "$V"; exit 0; }
fi
# 探测远端 OS/arch → 选对应资产的 SHA256
case "$(uname -s)" in
  Darwin) OS_TAG="darwin" ;;
  Linux)  OS_TAG="linux"  ;;
  *)      printf 'ERROR unsupported OS: %s\n' "$(uname -s)"; exit 6 ;;
esac
case "$(uname -m)" in
  arm64|aarch64) ARCH_TAG="arm64" ;;
  x86_64|amd64)  ARCH_TAG="x64"   ;;
  *)             printf 'ERROR unsupported arch: %s\n' "$(uname -m)"; exit 6 ;;
esac
case "$OS_TAG-$ARCH_TAG" in
  darwin-arm64) SHA="$SHA_DARWIN_ARM64" ;;
  darwin-x64)   SHA="$SHA_DARWIN_X64"   ;;
  linux-arm64)  SHA="$SHA_LINUX_ARM64"  ;;
  linux-x64)    SHA="$SHA_LINUX_X64"    ;;
  *)            printf 'ERROR no asset for %s-%s\n' "$OS_TAG" "$ARCH_TAG"; exit 6 ;;
esac
URL="https://github.com/earendil-works/pi/releases/download/v${'$'}{PI_VERSION}/pi-${'$'}{OS_TAG}-${'$'}{ARCH_TAG}.tar.gz"
printf 'INSTALL_START pi\n'
${SELECT_DOWNLOADER_SH}
TMP="$INSTALL_DIR/pi-dl-$$"
rm -rf "$TMP"; mkdir -p "$TMP"
if [ "$DL" = curl ]; then
  curl -fsSL -o "$TMP/pi.tgz" "$URL" || { printf 'ERROR download failed\n'; rm -rf "$TMP"; exit 7; }
else
  wget -q -O "$TMP/pi.tgz" "$URL" || { printf 'ERROR download failed\n'; rm -rf "$TMP"; exit 7; }
fi
# SHA256 校验(shasum=macOS / sha256sum=Linux coreutils)
if command -v shasum >/dev/null 2>&1; then
  ( cd "$TMP" && echo "$SHA  pi.tgz" | shasum -a 256 -c - >/dev/null ) || { printf 'ERROR sha256 mismatch\n'; rm -rf "$TMP"; exit 7; }
elif command -v sha256sum >/dev/null 2>&1; then
  ( cd "$TMP" && echo "$SHA  pi.tgz" | sha256sum -c - >/dev/null ) || { printf 'ERROR sha256 mismatch\n'; rm -rf "$TMP"; exit 7; }
else
  printf 'ERROR no sha256 tool\n'; rm -rf "$TMP"; exit 7
fi
printf 'INSTALL_LOG sha256 ok\n'
# 解包:先解到临时目录,成功后再原子替换 —— 解压失败(磁盘满/权限)不会毁掉
# 旧 pi 二进制(R2 安装 B5)。tar 根即 pi/ 目录。
rm -rf "$TMP/extract"
mkdir -p "$TMP/extract"
tar xzf "$TMP/pi.tgz" -C "$TMP/extract" || { printf 'ERROR extract failed\n'; rm -rf "$TMP"; exit 7; }
# 原子换位(轮 42 P1 codex-connector):先删旧再 mv 会在 mv 失败时把正在用的
# 旧版删掉, 远端 Pi 会话全挂。旧目录先改名保留(同 FS 瞬时), 新目录就位
# 失败则回滚 —— 任何一步失败旧版都完好。
if [ -d "$INSTALL_DIR/pi" ]; then
  mv "$INSTALL_DIR/pi" "$INSTALL_DIR/pi.old-$$" || { printf 'ERROR backup failed\n'; rm -rf "$TMP"; exit 7; }
fi
mv "$TMP/extract/pi" "$INSTALL_DIR/pi" || { printf 'ERROR move failed\n'; rm -rf "$TMP"; [ -d "$INSTALL_DIR/pi.old-$$" ] && mv "$INSTALL_DIR/pi.old-$$" "$INSTALL_DIR/pi"; exit 7; }
rm -rf "$INSTALL_DIR/pi.old-$$"
rm -rf "$TMP"
chmod +x "$INSTALL_DIR/pi/pi"
touch "$INSTALL_DIR/.installed-pi"
V="$("$INSTALL_DIR/pi/pi" --version 2>/dev/null | head -1 || true)"
printf 'INSTALL_DONE\n'
printf 'READY %s\n' "$V"
exit 0
`;

export async function probeRemoteAgent(
  host: Pick<RemoteHost, 'exec'>,
  agentKind: RemoteAgentKind,
  options?: Pick<RemoteAgentInstallOptions, 'missingCodexOnly'>,
): Promise<ProbeResult> {
  if (agentKind === 'pi') return probeRemotePi(host);
  const probeScript = String.raw`#!/usr/bin/env bash
set -u
AGENT_KIND="${'$'}{1:-}"
SERVER_VER="${'$'}{2:-v1}"
CLAUDE_RELEASE="${'$'}{3:-}"
CODEX_RELEASE="${'$'}{4:-}"
MISSING_CODEX_ONLY="${'$'}{5:-0}"
case "$AGENT_KIND" in
  claude-code) BIN_NAME="claude" ;;
  codex)       BIN_NAME="codex"  ;;
  *) printf 'ERROR unknown agent kind\n'; exit 10 ;;
esac
INSTALL_DIR="$HOME/.xdt-server/$SERVER_VER"
NODE_DIR="$INSTALL_DIR/node"
NODE_BIN="$NODE_DIR/bin/node"
SENTINEL="$INSTALL_DIR/.installed-$AGENT_KIND"
# codex: official full package via install.sh -> isolated CODEX_HOME.
# current/codex is the installer's compatibility symlink to bin/codex;
# legacy standalone installs use the same entrypoint. claude-code: npm install
#        -> node_modules/.bin/claude. Stay in sync with bootstrap-script.ts.
if [ "$AGENT_KIND" = "codex" ]; then
  CODEX_HOME_DIR="$INSTALL_DIR/codex-home"
  BIN_PATH="$CODEX_HOME_DIR/packages/standalone/current/codex"
else
  BIN_PATH="$INSTALL_DIR/node_modules/.bin/$BIN_NAME"
fi
printf 'INSTALL_DIR %s\n' "$INSTALL_DIR"
${PROBE_BUNDLED_NODE_SH}
# PATH-prepend bundled node so the agent shim's \`env node\` resolves to it
# when we run --version. If bundled node is missing, the version check will
# silently fail and we'll report NOT_INSTALLED, which is the right outcome.
export PATH="$NODE_DIR/bin:$PATH"
${VERIFY_CODEX_LAYOUT_SH}
if [ "$AGENT_KIND" = "codex" ] && [ "$MISSING_CODEX_ONLY" = "1" ]; then
  emit() { printf '%s\n' "$*"; }
  if [ -e "$INSTALL_DIR/.codex-install-lock" ] || [ -L "$INSTALL_DIR/.codex-install-lock" ]; then
    emit "CODEX_INSTALL_BUSY"
    exit 12
  fi
  ${CHECK_EXISTING_CODEX_SH}
  emit "NOT_INSTALLED"
  exit 0
fi
if [ -f "$SENTINEL" ] && { [ -x "$BIN_PATH" ] || [ -f "$BIN_PATH" ]; }; then
  if [ "$AGENT_KIND" = "codex" ] && ! verify_codex_layout; then
    printf 'NOT_INSTALLED\n'; exit 0
  fi
  V="$("$BIN_PATH" --version 2>/dev/null | head -1 || true)"
  if [ -n "$V" ]; then
    if { [ "$AGENT_KIND" != "claude-code" ] || [ "${'$'}{V%% *}" = "$CLAUDE_RELEASE" ]; } &&
       { [ "$AGENT_KIND" != "codex" ] || [ "${'$'}{V##* }" = "$CODEX_RELEASE" ]; }; then
      printf 'READY %s\n' "$V"
      exit 0
    fi
  fi
fi
if [ "$AGENT_KIND" = "claude-code" ] && [ ! -f "$SENTINEL" ]; then
  find_mise_cmd() {
    local M_CMD
    M_CMD="$(type -P mise 2>/dev/null || true)"
    [ -z "$M_CMD" ] && [ -x "$HOME/.local/bin/mise" ] && M_CMD="$HOME/.local/bin/mise"
    [ -z "$M_CMD" ] && [ -x /opt/homebrew/bin/mise ] && M_CMD=/opt/homebrew/bin/mise
    [ -z "$M_CMD" ] && [ -x /usr/local/bin/mise ] && M_CMD=/usr/local/bin/mise
    printf '%s' "$M_CMD"
  }
  try_claude_candidate() {
    local CAND="$1"
    local EXTRA_DIR="${'$'}{2:-}"
    [ -n "$CAND" ] || return 1
    case "$CAND" in
      /*) ;;
      *) return 1 ;;
    esac
    case "$CAND" in
      "$INSTALL_DIR"/*) return 1 ;;
    esac
    local RESOLVED=""
    local IS_MISE_SHIM=0
    case "$CAND" in */mise/shims/*) IS_MISE_SHIM=1 ;; esac
    local LINK_TARGET
    LINK_TARGET="$(readlink "$CAND" 2>/dev/null || true)"
    if [ -n "$LINK_TARGET" ] && [ "$(basename "$LINK_TARGET")" = "mise" ]; then IS_MISE_SHIM=1; fi
    if [ "$IS_MISE_SHIM" = "1" ]; then
      local MISE_CMD
      MISE_CMD="$(find_mise_cmd)"
      if [ -n "$MISE_CMD" ]; then
        local M
        M="$("$MISE_CMD" which claude 2>/dev/null || true)"
        [ -n "$M" ] && RESOLVED="$M"
      fi
    else
      RESOLVED="$CAND"
      local R
      R="$(readlink -f "$CAND" 2>/dev/null || true)"
      if [ -n "$R" ] && [ "$(basename "$R")" != "mise" ]; then
        RESOLVED="$R"
      fi
    fi
    case "$RESOLVED" in
      /*)
        case "$RESOLVED" in
          "$INSTALL_DIR"/*) return 1 ;;
        esac
        ;;
      *) return 1 ;;
    esac
    if [ "$(basename "$RESOLVED")" = "mise" ]; then return 1; fi
    if ! { [ -x "$RESOLVED" ] || [ -f "$RESOLVED" ]; }; then return 1; fi
    local RUN_PATH
    RUN_PATH="$(dirname "$RESOLVED"):$(dirname "$CAND")"
    if [ -n "$EXTRA_DIR" ]; then
      RUN_PATH="$RUN_PATH:$EXTRA_DIR"
    fi
    local V
    V="$(PATH="$RUN_PATH:$PATH" "$RESOLVED" --version 2>/dev/null | head -1 || true)"
    if [ -n "$V" ]; then
      local NODE_CAND NODE_CAND_DIR
      NODE_CAND="$(PATH="$RUN_PATH:$PATH" type -P node 2>/dev/null || true)"
      case "$NODE_CAND" in
        /*) NODE_CAND_DIR="$(dirname "$NODE_CAND")" ;;
        *) NODE_CAND_DIR="" ;;
      esac
      if [ -n "$NODE_CAND_DIR" ]; then
        printf 'PATH_RUNTIME_DIR %s\n' "$NODE_CAND_DIR"
      fi
      printf 'PATH_READY %s\t%s\n' "$RESOLVED" "$V"
      return 0
    fi
    return 1
  }
  PATH_BIN="$(type -P claude 2>/dev/null || true)"
  if try_claude_candidate "$PATH_BIN"; then exit 0; fi
  case "${'$'}{SHELL:-}" in
    */zsh)
      if [ -x "${'$'}{SHELL}" ] && { [ -f "$HOME/.zprofile" ] || [ -f "$HOME/.zshrc" ]; }; then
        ZSH_OUT="$("${'$'}{SHELL}" -lic 'C="$(whence -p claude 2>/dev/null || command -v claude 2>/dev/null || true)"; N="$(whence -p node 2>/dev/null || command -v node 2>/dev/null || true)"; [ -n "$C" ] && printf "__CINDY_CLAUDE__=%s\n" "$C"; [ -n "$N" ] && printf "__CINDY_NODE__=%s\n" "$N"' </dev/null 2>/dev/null || true)"
        ZSH_CAND="$(printf '%s\n' "$ZSH_OUT" | sed -n 's/^__CINDY_CLAUDE__=//p' | tail -1 || true)"
        ZSH_NODE="$(printf '%s\n' "$ZSH_OUT" | sed -n 's/^__CINDY_NODE__=//p' | tail -1 || true)"
        ZSH_NODE_DIR=""
        case "$ZSH_NODE" in
          /*) ZSH_NODE_DIR="$(dirname "$ZSH_NODE")" ;;
        esac
        if try_claude_candidate "$ZSH_CAND" "$ZSH_NODE_DIR"; then exit 0; fi
      fi
      ;;
  esac
  for CAND in "$HOME/.local/share/mise/shims/claude" "$HOME/.local/bin/claude"; do
    if [ -x "$CAND" ] || [ -L "$CAND" ]; then
      if try_claude_candidate "$CAND"; then exit 0; fi
    fi
  done
  MISE_CMD="$(find_mise_cmd)"
  if [ -n "$MISE_CMD" ]; then
    M="$("$MISE_CMD" which claude 2>/dev/null || true)"
    if try_claude_candidate "$M"; then exit 0; fi
  fi
fi
printf 'NOT_INSTALLED\n'; exit 0
`;

  const args = [
    agentKind,
    REMOTE_SERVER_SCHEMA_VERSION,
    PINNED_CLAUDE_CODE_VERSION,
    PINNED_CODEX_RELEASE_VERSION,
    ...(options?.missingCodexOnly ? ['1'] : []),
  ].map(shellQuoteArg).join(' ');
  const shell = options?.missingCodexOnly ? 'bash -s' : 'bash -l -s';
  const result = await host.exec(`${shell} -- ${args}`, {
    input: probeScript,
    timeoutMs: PROBE_TIMEOUT_MS,
  });

  const state = blankState(agentKind);
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    parseProbeLine(line, state, agentKind);
  }
  if (options?.missingCodexOnly) {
    checkCodexPreflightExit(result.exitCode, result.stdout);
    const decisions = result.stdout.split(/\r?\n/).filter(line => line === 'NOT_INSTALLED' || line.startsWith('READY '));
    if (result.exitCode !== 0 || result.truncated || state.error
        || decisions.length !== 1
        || (decisions[0] !== 'NOT_INSTALLED' && decisions[0] !== `READY ${PINNED_CODEX_RELEASE_VERSION}`)) {
      throw new RemoteCodexInstallPreflightError('probe-failed');
    }
  }
  if (result.exitCode !== 0 && !state.error) {
    state.error = result.stderr.trim() || `probe exited ${result.exitCode}`;
  }
  return state;
}

export async function installRemoteAgent(
  host: Pick<RemoteHost, 'exec'>,
  agentKind: RemoteAgentKind,
  onEvent: (event: InstallProgressEvent) => void = () => {},
  getProxySetup?: () => Promise<string>,
  options?: RemoteAgentInstallOptions,
): Promise<InstallResult> {
  if (getProxySetup) {
    const probe = await probeRemoteAgent(host, agentKind);
    if (probe.installed && probe.installedVersion && !probe.fromPath) {
      onEvent({ kind: 'ready', version: probe.installedVersion });
      return { ...probe, ready: true };
    }
  }
  const proxySetup = await getProxySetup?.() ?? '';
  if (agentKind === 'pi') return installRemotePi(host, onEvent, proxySetup);
  const state = blankState(agentKind);
  onEvent({ kind: 'probe' });

  const args = [
    agentKind,
    REMOTE_SERVER_SCHEMA_VERSION,
    BUNDLED_NODE_VERSION,
    NODE_DIST_BASE_URL_DEFAULT,
    PINNED_CODEX_RELEASE_VERSION,
    PINNED_CLAUDE_CODE_VERSION,
    ...(options ? [options.copyCodexLogin === false ? '0' : '1', options.missingCodexOnly ? '1' : '0'] : []),
  ].map(shellQuoteArg).join(' ');

  const shell = options?.missingCodexOnly ? 'bash -s' : 'bash -l -s';
  const result = await host.exec(`${shell} -- ${args}`, {
    input: proxySetup + BOOTSTRAP_SH,
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
  if (options?.missingCodexOnly) checkCodexPreflightExit(result.exitCode, result.stdout);

  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const event = parseInstallLine(line, state, agentKind);
    if (event) onEvent(event);
  }

  const ready = result.exitCode === 0 && state.installed;
  if (!ready && !state.error) {
    state.error = result.stderr.trim() || `install exited ${result.exitCode}`;
    onEvent({ kind: 'error', message: state.error });
  }
  return {
    ...state, ready,
    ...(agentKind === 'codex' && result.exitCode === 13 ? { codexCompletionMarkerFailed: true } : {}),
  };
}

export async function uninstallRemoteAgent(
  host: Pick<RemoteHost, 'exec'>,
  agentKind: RemoteAgentKind,
): Promise<void> {
  const kind: RemoteAgentKind = agentKind === 'codex' ? 'codex' : agentKind === 'pi' ? 'pi' : 'claude-code';
  if (agentKind === 'pi') {
    const instDir = `"$HOME/.xdt-server/${REMOTE_SERVER_SCHEMA_VERSION}"`;
    const killDaemons = [
      `if [ -f ${instDir}/pi-manager/pi-manager.pid ]; then`,
      `  PID=$(cat ${instDir}/pi-manager/pi-manager.pid 2>/dev/null || true)`,
      `  case "$PID" in`,
      `    *[!0-9]*|'') ;;`,
      `    *) if kill -0 "$PID" 2>/dev/null && (ps -p "$PID" -o command= 2>/dev/null | grep -F -- "pi-manager.mjs" | grep -F -- "--socket ${instDir}/pi-manager/pi-manager.sock" || (grep -aq pi-manager.mjs /proc/$PID/cmdline 2>/dev/null && grep -aq -- "--socket ${instDir}/pi-manager/pi-manager.sock" /proc/$PID/cmdline 2>/dev/null)); then`,
      `         kill "$PID" >/dev/null 2>&1 || true`,
      `         # 等 daemon 退出(最多 3s) —— daemon 的 shutdownAll 要杀所有 pi 子进程`,
      `         # + 清理 env-file/socket 后再 exit; 不等的话 rm -rf 会和 shutdown 竞态`,
      `         # (轮 10 M-1, 对齐 killRemotePiManagerDaemon 的等待循环)。`,
      `         # 轮 18-T4 CONFIRMED:循环里用 break 而非 exit —— 原 exit 0 会`,
      `         # 直接退出整个 bash 脚本, daemon 正常退出时 rm -rf 被跳过, 卸载`,
      `         # 提前成功但目录/凭证文件全残留。`,
      `         for i in $(seq 1 15); do`,
      `           kill -0 "$PID" 2>/dev/null || break`,
      `           sleep 0.2`,
      `         done`,
      `         # 3s 内未退出 → 补 SIGKILL(对齐 killRemotePiManagerDaemon 升级序列),`,
      `         # 再等 2s; 仍存活(D 状态)记 stderr 警告 —— 不阻断 rm(与「kill 失败`,
      `         # 不阻断 uninstall, 残留由空闲超时兜底」语义一致, 文件删除不影响`,
      `         # 进程内存中的凭证, 下次 ensure 会按版本/存活检测重建)。`,
      `         if kill -0 "$PID" 2>/dev/null; then`,
      `           kill -9 "$PID" >/dev/null 2>&1 || true`,
      `           for i in $(seq 1 10); do`,
      `             kill -0 "$PID" 2>/dev/null || break`,
      `             sleep 0.2`,
      `           done`,
      `           if kill -0 "$PID" 2>/dev/null; then echo "WARN: pi-manager daemon (PID $PID) still alive after SIGKILL — leftover process holds credentials" >&2; fi`,
      `         fi`,
      `       fi ;;`,
      `  esac`,
      `fi`,
      `if [ -S ${instDir}/pi-manager/pi-manager.sock ]; then`,
      `  for ORPHAN in $(ps -axo pid=,command= | grep -F -- "pi-manager.mjs daemon --socket ${instDir}/pi-manager/pi-manager.sock" | grep -v -F "grep" | awk '{print $1}'); do`,
      `    [ "$ORPHAN" = "$$" ] && continue`,
      `    kill "$ORPHAN" >/dev/null 2>&1 || true`,
      `    for i in $(seq 1 15); do kill -0 "$ORPHAN" 2>/dev/null || break; sleep 0.2; done`,
      `    if kill -0 "$ORPHAN" 2>/dev/null; then`,
      `      kill -9 "$ORPHAN" >/dev/null 2>&1 || true`,
      `      for i in $(seq 1 10); do kill -0 "$ORPHAN" 2>/dev/null || break; sleep 0.2; done`,
      `      if kill -0 "$ORPHAN" 2>/dev/null; then echo "WARN: socket daemon (PID $ORPHAN) survived SIGKILL — leftover process holds credentials" >&2; fi`,
      `    fi`,
      `  done`,
      `fi`,
    ].join('\n');
    await host.exec(`bash -c ${shellQuoteArg(killDaemons)}`, {
      timeoutMs: 20_000,
      label: 'uninstall-pi-kill-daemons',
    });
    await host.exec(
      `rm -rf ${instDir}/pi ${instDir}/pi-manager ${instDir}/pi-daemon ${instDir}/../pi-oneshot && rm -f ${instDir}/.installed-pi`,
      { timeoutMs: 10_000, label: 'uninstall-pi' },
    );
    return;
  }
  await host.exec(
    `rm -f "$HOME/.xdt-server/${REMOTE_SERVER_SCHEMA_VERSION}/.installed-${kind}"`,
    { timeoutMs: 10_000, label: 'uninstall' },
  );
}

async function probeRemotePi(host: Pick<RemoteHost, 'exec'>): Promise<ProbeResult> {
  const state = blankState('pi');
  const args = [
    REMOTE_SERVER_SCHEMA_VERSION,
    PINNED_PI_VERSION,
  ].map(shellQuoteArg).join(' ');
  const result = await host.exec(`bash -l -s -- ${args}`, {
    input: PI_PROBE_SH,
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    parseProbeLine(line, state, 'pi');
  }
  if (result.exitCode !== 0 && !state.error) {
    state.error = result.stderr.trim() || `probe exited ${result.exitCode}`;
  }
  return state;
}

async function installRemotePi(
  host: Pick<RemoteHost, 'exec'>,
  onEvent: (event: InstallProgressEvent) => void,
  proxySetup: string,
): Promise<InstallResult> {
  const state = blankState('pi');
  onEvent({ kind: 'probe' });

  const args = [
    REMOTE_SERVER_SCHEMA_VERSION,
    PINNED_PI_VERSION,
    piRuntimeAssetSha256('darwin-arm64'),
    piRuntimeAssetSha256('darwin-x64'),
    piRuntimeAssetSha256('linux-arm64'),
    piRuntimeAssetSha256('linux-x64'),
  ].map(shellQuoteArg).join(' ');

  const result = await host.exec(`bash -l -s -- ${args}`, {
    input: proxySetup + PI_INSTALL_SH,
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const event = parseInstallLine(line, state, 'pi');
    if (event) onEvent(event);
  }

  const ready = result.exitCode === 0 && state.installed;
  if (!ready && !state.error) {
    state.error = result.stderr.trim() || `install exited ${result.exitCode}`;
    onEvent({ kind: 'error', message: state.error });
  }
  return { ...state, ready };
}

function piRuntimeAssetSha256(key: string): string {
  const asset = (piLatest as {
    runtimeAssets?: Record<string, { sha256?: string }>;
  }).runtimeAssets?.[key];
  const sha = asset?.sha256;
  if (!sha) throw new Error(`tools/pi/latest.json missing sha256 for runtime asset "${key}"`);
  return sha;
}

export interface CodexAuthState {
  remoteExists: boolean;
  remoteMtime: string | null;
}

export async function checkRemoteCodexAuth(host: Pick<RemoteHost, 'exec'>): Promise<CodexAuthState> {
  const script = String.raw`#!/usr/bin/env bash
set -u
F="$HOME/.xdt-server/v1/codex-home/auth.json"
if [ ! -f "$F" ]; then
  printf 'NOT_EXISTS\n'
  exit 0
fi
M=$(stat -f '%m' "$F" 2>/dev/null || stat -c '%Y' "$F" 2>/dev/null || echo '')
printf 'EXISTS %s\n' "$M"
`;
  const result = await host.exec('bash -l -s', {
    input: script,
    timeoutMs: 10_000,
    label: 'check codex auth',
  });
  const line = result.stdout.trim().split(/\r?\n/).pop() ?? '';
  if (line === 'NOT_EXISTS') return { remoteExists: false, remoteMtime: null };
  if (line.startsWith('EXISTS ')) {
    const epoch = parseInt(line.slice('EXISTS '.length).trim(), 10);
    const mtime = Number.isFinite(epoch) && epoch > 0
      ? new Date(epoch * 1000).toISOString()
      : null;
    return { remoteExists: true, remoteMtime: mtime };
  }
  return { remoteExists: false, remoteMtime: null };
}

export async function pushRemoteCodexAuth(
  host: Pick<RemoteHost, 'exec'>,
  authJsonContent: string,
): Promise<void> {
  if (!authJsonContent.trim()) {
    throw new Error('refusing to push empty auth.json content');
  }
  const script = String.raw`#!/usr/bin/env bash
set -eu
DIR="$HOME/.xdt-server/v1/codex-home"
F="$DIR/auth.json"
mkdir -p "$DIR"
chmod 700 "$DIR" 2>/dev/null || true
# Atomic write via tmp + rename — never have a half-written auth.json on disk.
umask 077
TMP=$(mktemp "$DIR/.auth.XXXXXXXX")
trap 'rm -f "$TMP"' EXIT
cat > "$TMP"
[ "$(wc -c < "$TMP")" -eq ${Buffer.byteLength(authJsonContent, 'utf8')} ]
mv "$TMP" "$F"
printf 'OK\n'
`;
  const result = await host.exec(`bash -c ${shellQuoteArg(script)}`, {
    input: authJsonContent,
    timeoutMs: 15_000,
    label: 'push codex auth',
  });
  if (result.exitCode !== 0) {
    throw new Error(`remote write failed (exit ${result.exitCode}): ${result.stderr.trim()}`);
  }
  if (!result.stdout.includes('OK')) {
    throw new Error(`remote write completed without OK marker: ${result.stdout.trim()}`);
  }
}

function blankState(agentKind: RemoteAgentKind): ProbeResult {
  return {
    agentKind,
    nodeReady: false,
    nodeVersion: null,
    installed: false,
    installedVersion: null,
    fromPath: false,
    installDir: '',
    binaryPath: null,
    error: null,
  };
}

function shellQuoteArg(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function binaryName(kind: RemoteAgentKind): string {
  if (kind === 'codex') return 'codex';
  if (kind === 'pi') return 'pi';
  return 'claude';
}

function binaryPathFor(kind: RemoteAgentKind, installDir: string): string {
  if (kind === 'codex') {
    return `${installDir}/codex-home/packages/standalone/current/codex`;
  }
  if (kind === 'pi') {
    return `${installDir}/pi/pi`;
  }
  return `${installDir}/node_modules/.bin/${binaryName(kind)}`;
}

function parseProbeLine(line: string, state: ProbeResult, kind: RemoteAgentKind): void {
  if (line.startsWith('INSTALL_DIR ')) {
    state.installDir = line.slice('INSTALL_DIR '.length).trim();
    state.binaryPath = binaryPathFor(kind, state.installDir);
  } else if (line.startsWith('NODE_CACHED ')) {
    state.nodeReady = true;
    state.nodeVersion = line.slice('NODE_CACHED '.length).trim();
  } else if (line.startsWith('NODE_MISSING')) {
    state.nodeReady = false;
  } else if (line.startsWith('READY ')) {
    state.installed = true;
    state.installedVersion = line.slice('READY '.length).trim();
    state.fromPath = false;
    delete state.runtimeBinDir;
  } else if (line.startsWith('PATH_RUNTIME_DIR ')) {
    const dir = line.slice('PATH_RUNTIME_DIR '.length).trim();
    if (dir.startsWith('/')) {
      state.runtimeBinDir = dir;
    }
  } else if (line.startsWith('PATH_READY ')) {
    const rest = line.slice('PATH_READY '.length);
    const tab = rest.indexOf('\t');
    const binaryPath = (tab === -1 ? rest : rest.slice(0, tab)).trim();
    if (binaryPath.startsWith('/')) {
      state.binaryPath = binaryPath;
      state.installedVersion = tab === -1 ? null : rest.slice(tab + 1).trim() || null;
      state.installed = true;
      state.fromPath = true;
    }
  } else if (line.startsWith('NOT_INSTALLED')) {
    state.installed = false;
  } else if (line.startsWith('ERROR ')) {
    state.error = line.slice('ERROR '.length).trim();
  }
}

function parseInstallLine(
  line: string,
  state: ProbeResult,
  kind: RemoteAgentKind,
): InstallProgressEvent | null {
  if (line === 'PROBE_START') return { kind: 'probe' };

  if (line.startsWith('INSTALL_DIR ')) {
    const path = line.slice('INSTALL_DIR '.length).trim();
    state.installDir = path;
    state.binaryPath = binaryPathFor(kind, path);
    return { kind: 'install-dir', path };
  }

  if (line.startsWith('NODE_CACHED ')) {
    const version = line.slice('NODE_CACHED '.length).trim();
    state.nodeReady = true;
    state.nodeVersion = version;
    return { kind: 'node-cached', version };
  }
  if (line.startsWith('NODE_INSTALL_START ')) {
    return { kind: 'node-install-start', version: line.slice('NODE_INSTALL_START '.length).trim() };
  }
  if (line.startsWith('NODE_DOWNLOAD ')) {
    return { kind: 'node-download', url: line.slice('NODE_DOWNLOAD '.length).trim() };
  }
  if (line.startsWith('NODE_EXTRACT ')) {
    return { kind: 'node-extract', basename: line.slice('NODE_EXTRACT '.length).trim() };
  }
  if (line.startsWith('NODE_INSTALL_DONE ')) {
    const version = line.slice('NODE_INSTALL_DONE '.length).trim();
    state.nodeReady = true;
    state.nodeVersion = version;
    return { kind: 'node-install-done', version };
  }

  if (line.startsWith('ALREADY_INSTALLED ')) {
    const version = line.slice('ALREADY_INSTALLED '.length).trim();
    state.installed = true;
    state.installedVersion = version;
    return { kind: 'already-installed', version };
  }
  if (line.startsWith('INSTALL_START ')) {
    return { kind: 'install-start', pkg: line.slice('INSTALL_START '.length).trim() };
  }
  if (line.startsWith('INSTALL_LOG ')) {
    return { kind: 'install-log', line: line.slice('INSTALL_LOG '.length) };
  }
  if (line === 'INSTALL_DONE') {
    return { kind: 'install-done' };
  }
  if (line.startsWith('READY ')) {
    const version = line.slice('READY '.length).trim();
    state.installed = true;
    state.installedVersion = version;
    return { kind: 'ready', version };
  }
  if (line.startsWith('ERROR ')) {
    const message = line.slice('ERROR '.length).trim();
    state.error = message;
    return { kind: 'error', message };
  }
  return null;
}
