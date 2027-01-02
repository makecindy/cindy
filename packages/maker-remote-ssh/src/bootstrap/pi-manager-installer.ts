import * as fs from 'node:fs/promises';
import type { RemoteHost } from '../RemoteHost.js';

const CREDENTIAL_SCRUB_RE =
  /(?<![A-Za-z0-9])(sk-(?:ant|or|proj|admin|svcacct)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|LTAI[A-Za-z0-9]{16,}|A(?:KIA|SIA)[A-Z0-9]{16}|Bearer\s+[A-Za-z0-9._~+/=-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|-----BEGIN OPENSSH PRIVATE KEY-----|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})/g;

function redactSensitiveText(text: string): string {
  return text.replace(CREDENTIAL_SCRUB_RE, '[REDACTED]');
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface PiManagerProbeResult {
  nodeReady: boolean;
  piManagerInstalled: boolean;
  piManagerProtocolVersion: number | null;
  piManagerVersion: string | null;
  piManagerBinaryPath: string;
  piManagerSockPath: string;
  nodeBinaryPath: string;
  installDir: string;
}

export type PiManagerInstallProgress =
  | { kind: 'probe' }
  | { kind: 'install-start' }
  | { kind: 'install-upload'; bytes: number }
  | { kind: 'install-done' }
  | { kind: 'ready' }
  | { kind: 'install-log'; line: string }
  | { kind: 'error'; message: string };

export type PiManagerInstallEventCallback = (event: PiManagerInstallProgress) => void;

export async function probePiManager(host: Pick<RemoteHost, 'exec' | 'id'>): Promise<PiManagerProbeResult> {
  const script = String.raw`#!/usr/bin/env bash
set -u
SERVER_VER="${'$'}{1:-v1}"
INSTALL_DIR="$HOME/.xdt-server/$SERVER_VER"
NODE_BIN="$INSTALL_DIR/node/bin/node"
MGR_DIR="$INSTALL_DIR/pi-manager"
MGR_BIN="$MGR_DIR/pi-manager.mjs"
MGR_SOCK="$MGR_DIR/pi-manager.sock"

mkdir -p "$INSTALL_DIR" "$MGR_DIR" && chmod 700 "$INSTALL_DIR" "$MGR_DIR"
printf 'INSTALL_DIR %s\n' "$INSTALL_DIR"
printf 'NODE_BIN %s\n' "$NODE_BIN"
printf 'MGR_BIN %s\n' "$MGR_BIN"
printf 'MGR_SOCK %s\n' "$MGR_SOCK"

# Bundled node?
if [ -x "$NODE_BIN" ]; then
  V="$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null || true)"
  if [ -n "$V" ]; then printf 'NODE_READY %s\n' "$V"; fi
else
  printf 'NODE_MISSING\n'
fi

# pi-manager?
if [ -f "$MGR_BIN" ]; then
  V="$("$NODE_BIN" "$MGR_BIN" --version 2>/dev/null || true)"
  if [ -n "$V" ]; then printf 'MGR_READY %s\n' "$V"; fi
else
  printf 'MGR_MISSING\n'
fi
exit 0
`;
  const result = await host.exec(
    `bash -l -s -- v1`,
    {
      input: script,
      timeoutMs: 15_000,
      label: 'pi-manager-probe',
    },
  );
  return parsePiManagerProbeOutput(result.stdout);
}

export async function installPiManagerBundle(
  host: Pick<RemoteHost, 'exec' | 'id'>,
  opts: {
    piManagerBundlePath: string;
    onEvent?: PiManagerInstallEventCallback;
  },
): Promise<{ ready: boolean; error?: string; probe: PiManagerProbeResult }> {
  const onEvent = opts.onEvent ?? ((): void => undefined);
  onEvent({ kind: 'probe' });

  const probe1 = await probePiManager(host);
  if (!probe1.nodeReady) {
    const msg =
      'bundled node not installed on remote — run installRemoteAgent("claude-code" or "codex") first to bootstrap node';
    onEvent({ kind: 'error', message: msg });
    return { ready: false, error: msg, probe: probe1 };
  }

  onEvent({ kind: 'install-start' });
  const bytes = await fs.readFile(opts.piManagerBundlePath);
  onEvent({ kind: 'install-upload', bytes: bytes.length });
  try {
    await uploadBundle(host, bytes, probe1.piManagerBinaryPath);
  } catch (err) {
    const msg = `failed to upload pi-manager.mjs: ${(err as Error).message}`;
    onEvent({ kind: 'error', message: msg });
    return { ready: false, error: msg, probe: probe1 };
  }
  onEvent({ kind: 'install-done' });

  const sizeScript = [
    'stat --format=%s',
    shellQuote(probe1.piManagerBinaryPath),
    '2>/dev/null || wc -c <',
    shellQuote(probe1.piManagerBinaryPath),
    '2>/dev/null',
  ].join(' ');
  const sizeResult = await host.exec(
    `bash -c ${shellQuote(sizeScript)}`,
    { timeoutMs: 10_000, label: 'pi-manager-upload-size-check' },
  );
  const remoteSize = parseInt(sizeResult.stdout.trim().split(/\s+/).pop() ?? '0', 10);
  if (remoteSize !== bytes.length) {
    const msg = `pi-manager upload size mismatch (expected ${bytes.length}, got ${remoteSize}) — likely truncated write`;
    onEvent({ kind: 'error', message: msg });
    return { ready: false, error: msg, probe: probe1 };
  }

  const probe2 = await probePiManager(host);
  if (!probe2.piManagerInstalled) {
    const msg = `pi-manager installed but --version probe failed (uploaded ${bytes.length} bytes; check node ${probe2.nodeBinaryPath})`;
    onEvent({ kind: 'error', message: msg });
    return { ready: false, error: msg, probe: probe2 };
  }

  onEvent({ kind: 'ready' });
  return { ready: true, probe: probe2 };
}

export async function uninstallPiManager(host: Pick<RemoteHost, 'exec' | 'id'>): Promise<void> {
  const probe = await probePiManager(host);
  const script = `rm -rf ${shellQuote(`${probe.installDir}/pi-manager`)}`;
  await host.exec(
    `bash -c ${shellQuote(script)}`,
    { timeoutMs: 10_000, label: 'pi-manager-uninstall' },
  );
}

const piManagerEnsureInFlight = new Map<Pick<RemoteHost, 'exec' | 'id'>, Promise<void>>();

export function ensurePiManagerDaemon(
  host: Pick<RemoteHost, 'exec' | 'id'>,
  opts?: { protocolVersion?: number; probe?: PiManagerProbeResult },
): Promise<void> {
  const key = host;
  const inFlight = piManagerEnsureInFlight.get(key);
  if (inFlight) {
    return inFlight;
  }
  const promise = ensurePiManagerDaemonInner(host, opts)
    .finally(() => { if (piManagerEnsureInFlight.get(key) === promise) piManagerEnsureInFlight.delete(key); });
  piManagerEnsureInFlight.set(key, promise);
  return promise;
}

export function resetPiManagerEnsureInFlight(): void {
  piManagerEnsureInFlight.clear();
}

async function ensurePiManagerDaemonInner(
  host: Pick<RemoteHost, 'exec' | 'id'>,
  opts?: { protocolVersion?: number; probe?: PiManagerProbeResult },
): Promise<void> {
  const probe = opts?.probe ?? (await probePiManager(host));
  if (!probe.nodeReady) {
    throw new Error('bundled node not installed on remote — run installRemoteAgent("claude-code" or "codex") first');
  }
  if (!probe.piManagerInstalled) {
    throw new Error('pi-manager bundle not installed on remote — installPiManagerBundle first');
  }

  const expectedProtocol = opts?.protocolVersion;
  const checkScript = [
    `MGR_SOCK=${shellQuote(probe.piManagerSockPath)}`,
    `PID_FILE=${shellQuote(`${probe.installDir}/pi-manager/pi-manager.pid`)}`,
    `NODE_BIN=${shellQuote(probe.nodeBinaryPath)}`,
    `if [ -S "$MGR_SOCK" ]; then`,
    `  if [ -f "$PID_FILE" ]; then`,
    `    PID=$(cat "$PID_FILE" 2>/dev/null || true)`,
    `    case "$PID" in`,
    `      *[!0-9]*|'') PID_OK=0 ;;`,
    `      *) if kill -0 "$PID" 2>/dev/null && (ps -p "$PID" -o command= 2>/dev/null | grep -F -- "pi-manager.mjs" | grep -F -- "--socket $MGR_SOCK" >/dev/null); then PID_OK=1; else PID_OK=0; fi ;;`,
    `    esac`,
    `  else`,
    `    PID_OK=1`,
    `  fi`,
    `  "$NODE_BIN" -e 'const s=require("net").createConnection(process.argv[1]);s.on("connect",()=>process.exit(0)).on("error",e=>process.exit(e.code==="ECONNREFUSED"||e.code==="ENOENT"?42:1)).setTimeout(3000,()=>process.exit(1))' "$MGR_SOCK" >/dev/null 2>&1`,
    `  case "$?" in`,
    `    0) if [ "$PID_OK" = 1 ]; then echo ALIVE; else echo UNVERIFIED_PID; fi ;;`,
    `    42) echo DEAD ;;`,
    `    *) echo UNKNOWN ;;`,
    `  esac`,
    `  exit 0`,
    `fi`,
    `echo DEAD`,
  ].join('\n');
  const checkResult = await host.exec(`bash -c ${shellQuote(checkScript)}`, {
    timeoutMs: 10_000,
    label: 'pi-manager-daemon-check',
  });
  const state = checkResult.stdout.trim().split(/\r?\n/).at(-1);
  const needsHello = state === 'UNVERIFIED_PID' && expectedProtocol !== undefined;
  if (checkResult.exitCode !== 0 || (state !== 'ALIVE' && state !== 'DEAD' && !needsHello)) {
    throw new Error('Cannot verify whether the Pi manager is running');
  }
  if (state === 'ALIVE' || needsHello) {
    if (expectedProtocol !== undefined) {
      const protoCheckScript = [
        `MGR_SOCK=${shellQuote(probe.piManagerSockPath)}`,
        `NODE_BIN=${shellQuote(probe.nodeBinaryPath)}`,
        `EXPECTED=${shellQuote(String(expectedProtocol))}`,
        `"$NODE_BIN" -e '`,
        `const n = require("net"), s = n.createConnection(process.argv[1]), expected = Number(process.argv[2]);`,
        `const nl = String.fromCharCode(10);`,
        `let buffer = "";`,
        `setTimeout(() => process.exit(1), 3000);`,
        `s.on("error", () => process.exit(1)).on("end", () => process.exit(1));`,
        `s.on("connect", () => s.write(JSON.stringify({type:"request", id:1, method:"protocol/hello", params:{protocolVersion:expected}}) + nl));`,
        `s.setEncoding("utf8");`,
        `s.on("data", chunk => {`,
        `  buffer += chunk;`,
        `  if (buffer.length > 64 * 1024 * 1024) process.exit(1);`,
        `  let end;`,
        `  while ((end = buffer.indexOf(nl)) >= 0) {`,
        `    const line = buffer.slice(0, end);`,
        `    buffer = buffer.slice(end + 1);`,
        `    const reply = JSON.parse(line);`,
        `    if (reply.type === "notification" && typeof reply.method === "string") continue;`,
        `    if (reply.type !== "response" || reply.id !== 1) process.exit(1);`,
        `    if (reply.error?.code === "INVALID_PROTOCOL_VERSION" && reply.result === undefined) process.exit(42);`,
        `    const version = reply.result?.protocolVersion;`,
        `    if (reply.error !== undefined || !Number.isSafeInteger(version) || version < 1) process.exit(1);`,
        `    process.exit(version === expected ? 0 : 42);`,
        `  }`,
        `});`,
        `' "$MGR_SOCK" "$EXPECTED" >/dev/null 2>&1`,
        `case "$?" in 0) echo PROTOCOL_OK ;; 42) echo PROTOCOL_MISMATCH ;; *) echo PROTOCOL_UNKNOWN ;; esac`,
      ].join('\n');
      const protoResult = await host.exec(`bash -c ${shellQuote(protoCheckScript)}`, {
        timeoutMs: 10_000,
        label: 'pi-manager-protocol-check',
      });
      const protocol = protoResult.stdout.trim().split(/\r?\n/).at(-1);
      if (protoResult.exitCode === 0 && protocol === 'PROTOCOL_OK') return;
      if (needsHello || protoResult.exitCode !== 0 || protocol !== 'PROTOCOL_MISMATCH') {
        throw new Error('Cannot verify the running Pi manager protocol');
      }
    } else {
      return;
    }
  }

  const spawnScript = [
    `MGR_SOCK=${shellQuote(probe.piManagerSockPath)}`,
    `LOG=${shellQuote(`${probe.installDir}/pi-manager/pi-manager.log`)}`,
    `PID_FILE=${shellQuote(`${probe.installDir}/pi-manager/pi-manager.pid`)}`,
    `mkdir -p "$(dirname "$MGR_SOCK")" && chmod 700 "$(dirname "$MGR_SOCK")"`,
    `if [ -f "$PID_FILE" ]; then`,
    `  PID=$(cat "$PID_FILE" 2>/dev/null || true)`,
    `  case "$PID" in`,
    `    *[!0-9]*|'') ;;`,
    `    *) if kill -0 "$PID" 2>/dev/null && (ps -p "$PID" -o command= 2>/dev/null | grep -F -- "pi-manager.mjs" | grep -F -- "--socket $MGR_SOCK"); then`,
    `         kill "$PID" >/dev/null 2>&1 || true`,
    `         for i in $(seq 1 20); do kill -0 "$PID" 2>/dev/null || break; sleep 0.1; done`,
    `         if kill -0 "$PID" 2>/dev/null; then`,
    `           kill -9 "$PID" >/dev/null 2>&1 || true`,
    `           for i in $(seq 1 25); do kill -0 "$PID" 2>/dev/null || break; sleep 0.2; done`,
    `           if kill -0 "$PID" 2>/dev/null; then echo "ERROR: old pi-manager daemon (PID $PID) survived SIGKILL — refusing to respawn" >&2; exit 8; fi`,
    `         fi`,
    `       fi ;;`,
    `  esac`,
    `fi`,
    `if [ -S "$MGR_SOCK" ]; then`,
    `  ORPHAN_LEFT=0`,
    `  for ORPHAN in $(ps -axo pid=,command= | grep -F -- "pi-manager.mjs daemon --socket $MGR_SOCK" | awk '{print $1}'); do`,
    `    kill "$ORPHAN" >/dev/null 2>&1 || true`,
    `    for i in $(seq 1 15); do kill -0 "$ORPHAN" 2>/dev/null || break; sleep 0.2; done`,
    `    if kill -0 "$ORPHAN" 2>/dev/null; then`,
    `      kill -9 "$ORPHAN" >/dev/null 2>&1 || true`,
    `      for i in $(seq 1 25); do kill -0 "$ORPHAN" 2>/dev/null || break; sleep 0.2; done`,
    `      if kill -0 "$ORPHAN" 2>/dev/null; then echo "ERROR: socket daemon (PID $ORPHAN) survived SIGKILL — refusing to respawn" >&2; exit 8; fi`,
    `    fi`,
    `  done`,
    `fi`,
    `rm -f "$MGR_SOCK" "$PID_FILE"`,
    `PID=$(${shellQuote(probe.nodeBinaryPath)} ${shellQuote(probe.piManagerBinaryPath)} daemon --socket "$MGR_SOCK" --detach --log-file "$LOG")`,
    `if [ -n "$PID" ]; then echo "$PID" > "$PID_FILE"; echo STARTED; else echo FAILED; exit 1; fi`,
  ].join('\n');
  let spawnResult: Awaited<ReturnType<RemoteHost['exec']>> | undefined;
  try {
    spawnResult = await host.exec(`bash -c ${shellQuote(spawnScript)}`, {
      timeoutMs: 20_000,
      label: 'pi-manager-daemon-spawn',
    });
  } catch {
  }
  if (spawnResult && (spawnResult.exitCode !== 0 || !spawnResult.stdout.trim().includes('STARTED'))) {
    throw new Error(
      `pi-manager daemon spawn failed: ${spawnResult.stderr.trim().slice(0, 300) || spawnResult.stdout.trim().slice(0, 300)}`,
    );
  }

  const waitScript = [
    `MGR_SOCK=${shellQuote(probe.piManagerSockPath)}`,
    `for i in $(seq 1 50); do`,
    `  [ -S "$MGR_SOCK" ] && { echo READY; exit 0; }`,
    `  sleep 0.2`,
    `done`,
    `echo TIMEOUT; exit 1`,
  ].join('\n');
  const waitResult = await host.exec(`bash -c ${shellQuote(waitScript)}`, {
    timeoutMs: 15_000,
    label: 'pi-manager-daemon-wait',
  });
  if (waitResult.exitCode !== 0 || !waitResult.stdout.trim().includes('READY')) {
    const cleanupScript = [
      `PID_FILE=${shellQuote(`${probe.installDir}/pi-manager/pi-manager.pid`)}`,
      `MGR_SOCK=${shellQuote(probe.piManagerSockPath)}`,
      `if [ -f "$PID_FILE" ]; then`,
      `  PID=$(cat "$PID_FILE" 2>/dev/null || true)`,
      `  case "$PID" in`,
      `    *[!0-9]*|'') ;;`,
      `    *) if kill -0 "$PID" 2>/dev/null && (ps -p "$PID" -o command= 2>/dev/null | grep -F -- "pi-manager.mjs" | grep -F -- "--socket $MGR_SOCK"); then`,
      `         kill "$PID" >/dev/null 2>&1 || true`,
      `         for i in $(seq 1 15); do`,
      `           kill -0 "$PID" 2>/dev/null || break`,
      `           sleep 0.2`,
      `         done`,
      `         if kill -0 "$PID" 2>/dev/null; then`,
      `           kill -9 "$PID" >/dev/null 2>&1 || true`,
      `           for i in $(seq 1 25); do kill -0 "$PID" 2>/dev/null || break; sleep 0.2; done`,
      `           if kill -0 "$PID" 2>/dev/null; then echo "WARN: pi-manager daemon (PID $PID) survived SIGKILL — keeping state for next ensure" >&2; exit 8; fi`,
      `         fi`,
      `       fi ;;`,
      `  esac`,
      `fi`,
      `ORPHAN_LEFT=0`,
      `for ORPHAN in $(ps -axo pid=,command= | grep -F -- "pi-manager.mjs daemon --socket ${probe.piManagerSockPath}" | grep -v -F "grep" | awk '{print $1}'); do`,
      `  [ "$ORPHAN" = "$$" ] && continue`,
      `  kill "$ORPHAN" >/dev/null 2>&1 || true`,
      `  for i in $(seq 1 15); do kill -0 "$ORPHAN" 2>/dev/null || break; sleep 0.2; done`,
      `  if kill -0 "$ORPHAN" 2>/dev/null; then`,
      `    kill -9 "$ORPHAN" >/dev/null 2>&1 || true`,
      `    for i in $(seq 1 25); do kill -0 "$ORPHAN" 2>/dev/null || break; sleep 0.2; done`,
      `    if kill -0 "$ORPHAN" 2>/dev/null; then echo "WARN: orphan pi-manager (PID $ORPHAN) survived SIGKILL — keeping state" >&2; ORPHAN_LEFT=1; fi`,
      `  fi`,
      `done`,
      `if [ "$ORPHAN_LEFT" = "1" ]; then exit 8; fi`,
      `rm -f "$PID_FILE" "$MGR_SOCK"`,
      `echo CLEANED`,
    ].join('\n');
    try {
      await host.exec(`bash -c ${shellQuote(cleanupScript)}`, {
        timeoutMs: 10_000,
        label: 'pi-manager-daemon-cleanup',
      });
    } catch (err) {
    }
    throw new Error(`pi-manager daemon did not become ready; log tail: ${await tailDaemonLog(host, probe)}`);
  }
}

export async function tailDaemonLog(host: Pick<RemoteHost, 'exec' | 'id'>, probe: PiManagerProbeResult): Promise<string> {
  const script = `tail -10 ${shellQuote(`${probe.installDir}/pi-manager/pi-manager.log`)} 2>/dev/null || true`;
  const result = await host.exec(`bash -c ${shellQuote(script)}`, {
    timeoutMs: 10_000,
    label: 'pi-manager-daemon-log',
  });
  return redactSensitiveText(result.stdout.trim()).slice(0, 300);
}

async function uploadBundle(host: Pick<RemoteHost, 'exec' | 'id'>, bytes: Buffer, remotePath: string): Promise<void> {
  const script = [
    `REMOTE_PATH=${shellQuote(remotePath)}`,
    `case "$REMOTE_PATH" in`,
    `  '$HOME'/*) REMOTE_PATH="$HOME/\${REMOTE_PATH#\\$HOME/}" ;;`,
    `esac`,
    `TMP_PATH="$REMOTE_PATH.tmp.$$"`,
    `trap 'rm -f "$TMP_PATH"' EXIT`,
    `mkdir -p "$(dirname "$REMOTE_PATH")"`,
    `umask 077`,
    `cat > "$TMP_PATH"`,
    `EXPECTED=${bytes.length}`,
    `ACTUAL=$(wc -c < "$TMP_PATH" 2>/dev/null | tr -d '[:space:]' || echo 0)`,
    `[ "$ACTUAL" = "$EXPECTED" ] || { echo "size mismatch: expected $EXPECTED got $ACTUAL" >&2; exit 1; }`,
    `chmod 644 "$TMP_PATH"`,
    `mv -f "$TMP_PATH" "$REMOTE_PATH"`,
    `trap - EXIT`,
  ].join('\n');
  const result = await host.exec(`bash -c ${shellQuote(script)}`, {
    input: bytes,
    timeoutMs: 60_000,
    label: 'pi-manager-upload',
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `remote bash exit=${result.exitCode}: ${result.stderr.trim().slice(0, 200) || '(no stderr)'}`,
    );
  }
}

export function parsePiManagerProbeOutput(stdout: string): PiManagerProbeResult {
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
  const piManagerBinaryPath = get('MGR_BIN') ?? `${installDir}/pi-manager/pi-manager.mjs`;
  const piManagerSockPath = get('MGR_SOCK') ?? `${installDir}/pi-manager/pi-manager.sock`;

  const nodeReady = get('NODE_READY') !== null;
  const mgrReadyRaw = get('MGR_READY');

  let piManagerProtocolVersion: number | null = null;
  let piManagerVersion: string | null = null;
  let piManagerInstalled = false;
  if (mgrReadyRaw) {
    try {
      const j = JSON.parse(mgrReadyRaw) as { managerVersion?: string; protocolVersion?: number };
      piManagerVersion = j.managerVersion ?? null;
      piManagerProtocolVersion = typeof j.protocolVersion === 'number' ? j.protocolVersion : null;
      piManagerInstalled = piManagerProtocolVersion !== null;
    } catch {
      piManagerInstalled = false;
    }
  }

  return {
    nodeReady,
    piManagerInstalled,
    piManagerProtocolVersion,
    piManagerVersion,
    piManagerBinaryPath,
    piManagerSockPath,
    nodeBinaryPath,
    installDir,
  };
}
