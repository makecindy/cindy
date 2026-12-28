import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { FILE_SERVICE_BUNDLE_VERSION } from '@cindy/remote-file-service/protocol';

import type { RemoteFsProbe } from '../file-browser/remote.js';
import { isSafePosixPath } from './wslPathCore.js';
import type { WslExecTransport } from './wslExecTransportCore.js';

export const WSL_NODE_MIN_MAJOR = 18;
export const WSL_NODE_UNAVAILABLE_CODE = 'WSL_NODE_UNAVAILABLE';
export const WSL_RG_PATH_ENV_KEY = 'CINDY_WSL_RG_PATH';

export const WSL_RESOLVE_NODE_SNIPPET = [
  'resolve_node_bin() {',
  '  for cand in \\',
  '    "$(command -v node 2>/dev/null || true)" \\',
  '    $(ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V -r) \\',
  '    "$HOME/.volta/bin/node" \\',
  '    $(ls -1d "$HOME"/.fnm/node-versions/*/installation/bin/node 2>/dev/null | sort -V -r) \\',
  '    /usr/local/bin/node \\',
  '    /usr/bin/node; do',
  '    [ -n "$cand" ] && [ -x "$cand" ] || continue',
  '    ver="$("$cand" -p \'process.versions.node\' 2>/dev/null || true)"',
  '    major="${ver%%.*}"',
  '    case "$major" in',
  '      \'\'|*[!0-9]*) continue ;;',
  '    esac',
  '    if [ "$major" -ge 18 ]; then',
  '      printf \'%s\\t%s\\n\' "$cand" "$ver"',
  '      return 0',
  '    fi',
  '  done',
  '  return 1',
  '}',
].join('\n');

const PROBE_SCRIPT = [
  'set -u',
  'BUNDLE_VER="$1"',
  'RG_OVERRIDE="${2:-}"',
  'BASE_DIR="$HOME/.xdt-server/wsl/file-service"',
  'FS_DIR="$BASE_DIR/$BUNDLE_VER"',
  'FS_BIN="$FS_DIR/file-service.mjs"',
  'mkdir -p "$BASE_DIR" "$FS_DIR" && chmod 700 "$HOME/.xdt-server" "$HOME/.xdt-server/wsl" "$BASE_DIR" "$FS_DIR" 2>/dev/null || true',
  'printf \'FS_BIN %s\\n\' "$FS_BIN"',
  WSL_RESOLVE_NODE_SNIPPET,
  'NODE_INFO="$(resolve_node_bin || true)"',
  'if [ -n "$NODE_INFO" ]; then',
  '  NODE_BIN="${NODE_INFO%%\t*}"',
  '  NODE_VER="${NODE_INFO#*\t}"',
  '  printf \'NODE_BIN %s\\n\' "$NODE_BIN"',
  '  printf \'NODE_READY %s\\n\' "$NODE_VER"',
  'else',
  '  NODE_BIN=""',
  '  printf \'NODE_MISSING\\n\'',
  'fi',
  'if [ -n "$NODE_BIN" ] && [ -f "$FS_BIN" ]; then',
  '  V="$("$NODE_BIN" "$FS_BIN" --version 2>/dev/null || true)"',
  '  if [ -n "$V" ]; then printf \'FS_READY %s\\n\' "$V"; fi',
  'else',
  '  printf \'FS_MISSING\\n\'',
  'fi',
  'RG_BIN=""',
  'for rg_cand in \\',
  '  "$RG_OVERRIDE" \\',
  '  "$(command -v rg 2>/dev/null || true)" \\',
  '  "$HOME/.local/bin/rg" \\',
  '  "$HOME/.cargo/bin/rg" \\',
  '  "$HOME/.nix-profile/bin/rg" \\',
  '  /home/linuxbrew/.linuxbrew/bin/rg \\',
  '  /usr/local/bin/rg \\',
  '  /usr/bin/rg \\',
  '  $(ls "$HOME"/.xdt-server/v1/claude-code/*/node_modules/@anthropic-ai/claude-code/vendor/ripgrep/*/rg 2>/dev/null | head -n 1 || true); do',
  '  if [ -n "$rg_cand" ] && [ -x "$rg_cand" ]; then',
  '    RG_BIN="$rg_cand"',
  '    break',
  '  fi',
  'done',
  'if [ -n "$RG_BIN" ]; then',
  '  printf \'RG_PATH %s\\n\' "$RG_BIN"',
  'fi',
  'exit 0',
].join('\n');

const UPLOAD_SCRIPT = [
  'set -eu',
  'TARGET_DIR="$1"',
  'TARGET_FILE="$2"',
  'EXPECTED_SHA="$3"',
  'NODE_BIN="$4"',
  'mkdir -p "$TARGET_DIR"',
  'chmod 700 "$TARGET_DIR" 2>/dev/null || true',
  'TMP_FILE="$TARGET_DIR/.file-service.tmp.$$"',
  'trap \'rm -f "$TMP_FILE"\' EXIT INT TERM',
  'cat > "$TMP_FILE"',
  'if command -v sha256sum >/dev/null 2>&1; then',
  '  ACTUAL_SHA="$(sha256sum "$TMP_FILE" | awk \'{print $1}\')"',
  'else',
  '  ACTUAL_SHA="$("$NODE_BIN" -e \'const fs=require("fs"),c=require("crypto");console.log(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))\' "$TMP_FILE")"',
  'fi',
  'if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then',
  '  printf \'SHA256_MISMATCH expected=%s actual=%s\\n\' "$EXPECTED_SHA" "$ACTUAL_SHA" >&2',
  '  exit 2',
  'fi',
  'chmod 600 "$TMP_FILE"',
  'mv -f "$TMP_FILE" "$TARGET_FILE"',
  'trap - EXIT INT TERM',
  'exit 0',
].join('\n');

export function parseWslFileServiceProbeOutput(stdout: string): RemoteFsProbe {
  const lines = stdout.split(/\r?\n/);
  const get = (prefix: string): string | null => {
    for (const line of lines) {
      if (line.startsWith(`${prefix} `)) return line.slice(prefix.length + 1).trim();
      if (line === prefix) return '';
    }
    return null;
  };

  const binaryPath =
    get('FS_BIN') ??
    `$HOME/.xdt-server/wsl/file-service/${FILE_SERVICE_BUNDLE_VERSION}/file-service.mjs`;
  const nodeBinaryPath = get('NODE_BIN') ?? '';
  const nodeReady = get('NODE_READY') !== null && nodeBinaryPath.length > 0;
  const rgRaw = get('RG_PATH');
  const rgPath = rgRaw && rgRaw.length > 0 ? rgRaw : null;

  const readyRaw = get('FS_READY');
  let installed = false;
  let schemaVersion: number | null = null;
  let bundleVersion: string | null = null;
  if (readyRaw) {
    try {
      const parsed = JSON.parse(readyRaw) as { bundleVersion?: unknown; schemaVersion?: unknown };
      bundleVersion = typeof parsed.bundleVersion === 'string' ? parsed.bundleVersion : null;
      schemaVersion = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : null;
      installed = schemaVersion !== null;
    } catch {
      installed = false;
    }
  }

  return {
    nodeReady,
    installed,
    schemaVersion,
    bundleVersion,
    binaryPath,
    nodeBinaryPath,
    rgPath,
  };
}

export async function probeWslFileService(
  transport: WslExecTransport,
  opts: { bundleVersion?: string; coldStart?: boolean; rgPathOverride?: string } = {},
): Promise<RemoteFsProbe> {
  const bundleVersion = opts.bundleVersion ?? FILE_SERVICE_BUNDLE_VERSION;
  const rawRgOverride = opts.rgPathOverride ?? process.env[WSL_RG_PATH_ENV_KEY]?.trim() ?? '';
  const safeRgOverride = rawRgOverride && isSafePosixPath(rawRgOverride) ? rawRgOverride : '';
  const result = await transport.execArgv(
    ['/bin/sh', '-c', PROBE_SCRIPT, 'sh', bundleVersion, safeRgOverride],
    {
      coldStart: opts.coldStart,
    },
  );
  if (result.timedOut) {
    throw new Error(`WSL_PROBE_TIMEOUT: probing file-service timed out in ${transport.distro}`);
  }
  if (result.exitCode !== 0 && !result.stdout.trim()) {
    throw new Error(
      `WSL_PROBE_FAILED: exit=${result.exitCode} ${result.stderr.trim().slice(0, 200)}`,
    );
  }
  return parseWslFileServiceProbeOutput(result.stdout);
}

export interface InstallWslFileServiceOptions {
  readonly bundlePath: string;
  readonly bundleVersion?: string;
  readonly readBundleBytes?: (bundlePath: string) => Promise<Buffer>;
}

export interface InstallWslFileServiceResult {
  readonly ready: boolean;
  readonly code?: string;
  readonly error?: string;
  readonly probe: RemoteFsProbe;
}

export async function installWslFileServiceBundle(
  transport: WslExecTransport,
  opts: InstallWslFileServiceOptions,
): Promise<InstallWslFileServiceResult> {
  const bundleVersion = opts.bundleVersion ?? FILE_SERVICE_BUNDLE_VERSION;
  const probe1 = await probeWslFileService(transport, { bundleVersion });
  if (!probe1.nodeReady) {
    return {
      ready: false,
      code: WSL_NODE_UNAVAILABLE_CODE,
      error: `${WSL_NODE_UNAVAILABLE_CODE}: Node.js >= ${WSL_NODE_MIN_MAJOR} not found in WSL distro ${transport.distro}`,
      probe: probe1,
    };
  }

  const readBytes = opts.readBundleBytes ?? ((p: string) => fs.readFile(p));
  const bytes = await readBytes(opts.bundlePath);
  const expectedSha = createHash('sha256').update(bytes).digest('hex');
  const targetDir = path.posix.dirname(probe1.binaryPath);

  const upload = await transport.execArgv(
    [
      '/bin/sh',
      '-c',
      UPLOAD_SCRIPT,
      'sh',
      targetDir,
      probe1.binaryPath,
      expectedSha,
      probe1.nodeBinaryPath,
    ],
    {
      input: bytes,
      timeoutMs: 60_000,
    },
  );
  if (upload.timedOut || upload.exitCode !== 0) {
    return {
      ready: false,
      code: 'WSL_UPLOAD_FAILED',
      error: `WSL_UPLOAD_FAILED: exit=${upload.exitCode} timedOut=${upload.timedOut} ${upload.stderr.trim().slice(0, 200)}`,
      probe: probe1,
    };
  }

  const probe2 = await probeWslFileService(transport, { bundleVersion });
  if (!probe2.installed) {
    return {
      ready: false,
      code: 'WSL_INSTALL_VERIFY_FAILED',
      error: `WSL_INSTALL_VERIFY_FAILED: uploaded ${bytes.length} bytes but --version probe failed`,
      probe: probe2,
    };
  }

  return { ready: true, probe: probe2 };
}
