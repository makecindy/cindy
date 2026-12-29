import * as fs from 'node:fs/promises';
import type { RemoteHost } from '../RemoteHost.js';

export interface CcManagerProbeResult {
  nodeReady: boolean;
  ccManagerInstalled: boolean;
  ccManagerProtocolVersion: number | null;
  ccManagerVersion: string | null;
  proxyInstalled: boolean;
  ccManagerBinaryPath: string;
  proxyBinaryPath: string;
  nodeBinaryPath: string;
  installDir: string;
}

export type CcManagerInstallProgress =
  | { kind: 'probe' }
  | { kind: 'install-start'; what: 'cc-manager' | 'proxy' }
  | { kind: 'install-upload'; bytes: number; what: 'cc-manager' | 'proxy' }
  | { kind: 'install-done'; what: 'cc-manager' | 'proxy' }
  | { kind: 'ready' }
  | { kind: 'error'; message: string };

export type CcManagerInstallEventCallback = (event: CcManagerInstallProgress) => void;

export async function probeCcManager(host: Pick<RemoteHost, 'exec'>): Promise<CcManagerProbeResult> {
  const script = String.raw`#!/usr/bin/env bash
set -u
SERVER_VER="${'$'}{1:-v1}"
INSTALL_DIR="$HOME/.xdt-server/$SERVER_VER"
NODE_BIN="$INSTALL_DIR/node/bin/node"
MGR_DIR="$INSTALL_DIR/cc-manager"
MGR_BIN="$MGR_DIR/cc-mgr.mjs"
PROXY_BIN="$MGR_DIR/proxy.mjs"

mkdir -p "$INSTALL_DIR" "$MGR_DIR" && chmod 700 "$INSTALL_DIR" "$MGR_DIR"
printf 'INSTALL_DIR %s\n' "$INSTALL_DIR"
printf 'NODE_BIN %s\n' "$NODE_BIN"
printf 'MGR_BIN %s\n' "$MGR_BIN"
printf 'PROXY_BIN %s\n' "$PROXY_BIN"

# Bundled node?
if [ -x "$NODE_BIN" ]; then
  V="$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null || true)"
  if [ -n "$V" ]; then printf 'NODE_READY %s\n' "$V"; fi
else
  printf 'NODE_MISSING\n'
fi

# cc-manager?
if [ -f "$MGR_BIN" ]; then
  # cc-mgr.mjs --version emits one JSON line: {"managerVersion":"x.x.x","protocolVersion":N}
  V="$("$NODE_BIN" "$MGR_BIN" --version 2>/dev/null || true)"
  if [ -n "$V" ]; then printf 'MGR_READY %s\n' "$V"; fi
else
  printf 'MGR_MISSING\n'
fi

# proxy?
if [ -f "$PROXY_BIN" ]; then
  V="$("$NODE_BIN" "$PROXY_BIN" --version 2>/dev/null || true)"
  if [ -n "$V" ]; then printf 'PROXY_READY %s\n' "$V"; fi
else
  printf 'PROXY_MISSING\n'
fi
exit 0
`;
  const result = await host.exec(
    `bash -l -s -- v1`,
    {
      input: script,
      timeoutMs: 15_000,
      label: 'cc-manager-probe',
    },
  );

  return parseProbeOutput(result.stdout);
}

export async function installCcManagerBundle(
  host: Pick<RemoteHost, 'exec'>,
  opts: {
    ccManagerBundlePath: string;
    proxyBundlePath?: string;
    onEvent?: CcManagerInstallEventCallback;
  },
): Promise<{ ready: boolean; error?: string; probe: CcManagerProbeResult }> {
  const onEvent = opts.onEvent ?? ((): void => undefined);
  onEvent({ kind: 'probe' });

  const probe1 = await probeCcManager(host);
  if (!probe1.nodeReady) {
    const msg =
      'bundled node not installed on remote — run installRemoteAgent("claude-code" or "codex") first to bootstrap node';
    onEvent({ kind: 'error', message: msg });
    return { ready: false, error: msg, probe: probe1 };
  }

  onEvent({ kind: 'install-start', what: 'cc-manager' });
  const ccMgrBytes = await fs.readFile(opts.ccManagerBundlePath);
  onEvent({ kind: 'install-upload', bytes: ccMgrBytes.length, what: 'cc-manager' });
  try {
    await uploadBundle(host, ccMgrBytes, probe1.ccManagerBinaryPath);
  } catch (err) {
    const msg = `failed to upload cc-mgr.mjs: ${(err as Error).message}`;
    onEvent({ kind: 'error', message: msg });
    return { ready: false, error: msg, probe: probe1 };
  }
  onEvent({ kind: 'install-done', what: 'cc-manager' });

  if (opts.proxyBundlePath) {
    onEvent({ kind: 'install-start', what: 'proxy' });
    const proxyBytes = await fs.readFile(opts.proxyBundlePath);
    onEvent({ kind: 'install-upload', bytes: proxyBytes.length, what: 'proxy' });
    try {
      await uploadBundle(host, proxyBytes, probe1.proxyBinaryPath);
    } catch (err) {
      const msg = `failed to upload proxy.mjs: ${(err as Error).message}`;
      onEvent({ kind: 'error', message: msg });
      return { ready: false, error: msg, probe: probe1 };
    }
    onEvent({ kind: 'install-done', what: 'proxy' });
  }

  const probe2 = await probeCcManager(host);
  if (!probe2.ccManagerInstalled) {
    const msg = `cc-mgr installed but --version probe failed (uploaded ${ccMgrBytes.length} bytes; check node ${probe2.nodeBinaryPath})`;
    onEvent({ kind: 'error', message: msg });
    return { ready: false, error: msg, probe: probe2 };
  }

  onEvent({ kind: 'ready' });
  return { ready: true, probe: probe2 };
}

export async function uninstallCcManager(host: Pick<RemoteHost, 'exec'>): Promise<void> {
  await host.exec(
    `bash -c 'rm -rf "$HOME/.xdt-server/v1/cc-manager"'`,
    { timeoutMs: 10_000, label: 'cc-manager-uninstall' },
  );
}

async function uploadBundle(host: Pick<RemoteHost, 'exec'>, bytes: Buffer, remotePath: string): Promise<void> {
  const script = buildUploadScript(remotePath, bytes.length);
  const result = await host.exec(`bash -c ${shellQuote(script)}`, {
    input: bytes,
    timeoutMs: 60_000,
    label: 'cc-manager-upload',
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `remote bash exit=${result.exitCode}: ${result.stderr.trim().slice(0, 200) || '(no stderr)'}`,
    );
  }
}

export function buildUploadScript(remotePath: string, expectedBytes: number): string {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) {
    throw new RangeError(`invalid expectedBytes: ${expectedBytes}`);
  }
  return [
    `set -euo pipefail`,
    `REMOTE_PATH=${shellQuote(remotePath)}`,
    `case "$REMOTE_PATH" in`,
    `  '$HOME'/*) REMOTE_PATH="$HOME/\${REMOTE_PATH#\\$HOME/}" ;;`,
    `  -*) REMOTE_PATH="./$REMOTE_PATH" ;;`,
    `esac`,
    `[ ! -d "$REMOTE_PATH" ] || { echo "upload target is a directory: $REMOTE_PATH" >&2; exit 1; }`,
    `REMOTE_DIR="$(dirname "$REMOTE_PATH")"`,
    `mkdir -p "$REMOTE_DIR"`,
    `umask 077`,
    `TMP_PATH=""`,
    `cleanup() { if [ -n "$TMP_PATH" ]; then rm -f "$TMP_PATH"; fi; }`,
    `trap cleanup EXIT`,
    `trap 'exit 129' HUP`,
    `trap 'exit 130' INT`,
    `trap 'exit 143' TERM`,
    `TMP_PATH="$(mktemp "$REMOTE_DIR/.xdt-upload.XXXXXX")"`,
    `cat > "$TMP_PATH"`,
    `EXPECTED=${expectedBytes}`,
    `ACTUAL=$(wc -c < "$TMP_PATH" | tr -d '[:space:]')`,
    `[ "$ACTUAL" = "$EXPECTED" ] || { echo "size mismatch: expected $EXPECTED got $ACTUAL" >&2; exit 1; }`,
    `chmod 644 "$TMP_PATH"`,
    `[ ! -d "$REMOTE_PATH" ] || { echo "upload target is a directory: $REMOTE_PATH" >&2; exit 1; }`,
    `mv -f "$TMP_PATH" "$REMOTE_PATH"`,
    `TMP_PATH=""`,
    `trap - EXIT HUP INT TERM`,
  ].join('\n');
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function parseProbeOutput(stdout: string): CcManagerProbeResult {
  const lines = stdout.split(/\r?\n/);
  const get = (prefix: string): string | null => {
    for (const line of lines) {
      if (line.startsWith(prefix + ' ')) {
        return line.slice(prefix.length + 1).trim();
      }
      if (line === prefix) return '';
    }
    return null;
  };

  const installDir = get('INSTALL_DIR') ?? '$HOME/.xdt-server/v1';
  const nodeBinaryPath = get('NODE_BIN') ?? `${installDir}/node/bin/node`;
  const ccManagerBinaryPath = get('MGR_BIN') ?? `${installDir}/cc-manager/cc-mgr.mjs`;
  const proxyBinaryPath = get('PROXY_BIN') ?? `${installDir}/cc-manager/proxy.mjs`;

  const nodeReady = get('NODE_READY') !== null;
  const mgrReadyRaw = get('MGR_READY');
  const proxyReadyRaw = get('PROXY_READY');

  let ccManagerProtocolVersion: number | null = null;
  let ccManagerVersion: string | null = null;
  let ccManagerInstalled = false;
  if (mgrReadyRaw) {
    try {
      const j = JSON.parse(mgrReadyRaw) as { managerVersion?: string; protocolVersion?: number };
      ccManagerVersion = j.managerVersion ?? null;
      ccManagerProtocolVersion = typeof j.protocolVersion === 'number' ? j.protocolVersion : null;
      ccManagerInstalled = ccManagerProtocolVersion !== null;
    } catch {
      ccManagerInstalled = false;
    }
  }

  const proxyInstalled = proxyReadyRaw !== null && proxyReadyRaw.length > 0;

  return {
    nodeReady,
    ccManagerInstalled,
    ccManagerProtocolVersion,
    ccManagerVersion,
    proxyInstalled,
    ccManagerBinaryPath,
    proxyBinaryPath,
    nodeBinaryPath,
    installDir,
  };
}
