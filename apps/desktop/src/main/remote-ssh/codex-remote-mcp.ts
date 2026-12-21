import { app } from 'electron';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { RemoteHost } from '@cindy/maker-remote-ssh';

import { createLogger } from '../logger.js';
import {
  REMOTE_ALLOWED_SERVER_NAMES,
  REMOTE_COLLAB_SERVER_NAMES,
  REMOTE_BOT_HELPER_SERVER_NAME,
  withMcpRouteIdentity,
  computeRemoteMcpFingerprint,
  selectRemoteInjectableServerNames,
} from '../mcp-integrations/codexHttpBridge.desktop.js';
import { getRemoteMcpBridgeToken } from '../mcp-integrations/remoteMcpBridgeToken.js';
import { appServerIds } from '../mcp-apps/runtime.js';
import { isFrozenBuiltinPluginAllowed, isFrozenMcpServerAllowed } from '../mcp-integrations/codexBuiltinToolPolicy.js';

const log = createLogger('codex-remote-mcp');

const TOKEN_ENV = 'LIZI_MCP_TOKEN';
const CODEX_REMOTE_MCP_SERVER_NAMES = REMOTE_COLLAB_SERVER_NAMES;
const MANAGED_BEGIN = '# >>> cindy-remote-mcp (managed, do not edit) >>>';
const MANAGED_END = '# <<< cindy-remote-mcp <<<';
const TOKEN_FINGERPRINT_PREFIX = '# cindy-token-fingerprint:';
const DEFAULT_REMOTE_PORT_START = 47921;
const DEFAULT_INSTALL_ROOT = '$HOME/.xdt-server/v1';

export interface RemoteMcpBridgeEndpoint {
  port: number;
  serverNames: string[];
  bridgeInstanceId: string;
}

export interface EnsureRemoteCodexMcpResult {
  ok: boolean;
  reason?: string;
  daemonRebootstrapped?: boolean;
}

export interface StripRemoteCodexMcpConfigResult {
  daemonRebootstrapped: boolean;
}

type PortPrefs = Record<string, { remotePort: number; appliedFingerprint?: string; bridgeLocalPort?: number }>;

function portPrefsPath(): string {
  return path.join(app.getPath('userData'), 'remote-mcp-forwards.json');
}

let portPrefsCache: PortPrefs | null = null;

function parsePortPrefs(raw: unknown): PortPrefs {
  const out: PortPrefs = {};
  if (raw && typeof raw === 'object') {
    for (const [hostId, v] of Object.entries(raw as Record<string, unknown>)) {
      const port = (v as { remotePort?: unknown })?.remotePort;
      if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536) {
        out[hostId] = { remotePort: port };
        const fp = (v as { appliedFingerprint?: unknown })?.appliedFingerprint;
        if (typeof fp === 'string' && fp.length > 0) {
          out[hostId].appliedFingerprint = fp;
        }
        const blp = (v as { bridgeLocalPort?: unknown })?.bridgeLocalPort;
        if (typeof blp === 'number' && Number.isInteger(blp) && blp > 0 && blp < 65536) {
          out[hostId].bridgeLocalPort = blp;
        }
      }
    }
  }
  return out;
}

function readPortPrefs(): PortPrefs {
  if (portPrefsCache) return portPrefsCache;
  try {
    const file = portPrefsPath();
    portPrefsCache = fs.existsSync(file)
      ? parsePortPrefs(JSON.parse(fs.readFileSync(file, 'utf-8')))
      : {};
  } catch (err) {
    log.warn('remote-mcp-forwards.json read failed → falling back to empty', {
      error: err instanceof Error ? err.message : String(err),
    });
    portPrefsCache = {};
  }
  return portPrefsCache;
}

async function readPortPrefsAsync(check?: () => void): Promise<PortPrefs> {
  if (portPrefsCache) return portPrefsCache;
  let loaded: PortPrefs = {};
  try {
    loaded = parsePortPrefs(JSON.parse(await fs.promises.readFile(portPrefsPath(), 'utf-8')));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('remote-mcp-forwards.json read failed → falling back to empty', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  check?.();
  return portPrefsCache ??= loaded;
}

let portPrefsWriteChain: Promise<void> = Promise.resolve();

function writePortPrefs(next: PortPrefs, check?: () => void): Promise<void> {
  check?.();
  const previous = portPrefsCache;
  if (!check) portPrefsCache = next;
  const content = JSON.stringify(next, null, 2);
  const file = portPrefsPath();
  const write = portPrefsWriteChain.then(async () => {
    const tmp = `${file}.tmp`;
    check?.();
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    check?.();
    await fs.promises.writeFile(tmp, content, 'utf-8');
    check?.();
    await fs.promises.rename(tmp, file);
    if (check && portPrefsCache === previous) { check(); portPrefsCache = next; }
  });
  portPrefsWriteChain = write.catch(() => {});
  return write;
}

async function writeHostRemotePort(hostId: string, remotePort: number): Promise<void> {
  await writePortPrefs({ ...readPortPrefs(), [hostId]: { ...readPortPrefs()[hostId], remotePort } });
}

async function writeHostBridgeLocalPort(hostId: string, bridgeLocalPort: number): Promise<void> {
  const current = readPortPrefs()[hostId];
  if (!current) return;
  await writePortPrefs({ ...readPortPrefs(), [hostId]: { ...current, bridgeLocalPort } });
}

async function writeHostAppliedFingerprint(hostId: string, fingerprint: string): Promise<void> {
  const current = readPortPrefs()[hostId];
  if (!current) return;
  await writePortPrefs({ ...readPortPrefs(), [hostId]: { ...current, appliedFingerprint: fingerprint } });
}

async function clearHostAppliedFingerprint(hostId: string): Promise<void> {
  const current = readPortPrefs()[hostId];
  if (!current?.appliedFingerprint) return;
  const next = { ...readPortPrefs() };
  next[hostId] = { ...next[hostId] };
  delete next[hostId].appliedFingerprint;
  await writePortPrefs(next);
}

const DAEMON_ENV_INVALIDATED = 'daemon-env-invalidated';

const daemonEnvGenerations = new Map<string, number>();

function daemonEnvGeneration(hostId: string): number {
  return daemonEnvGenerations.get(hostId) ?? 0;
}

export async function invalidateRemoteCodexMcpDaemonEnv(hostId: string, check?: () => void): Promise<void> {
  check?.();
  daemonEnvGenerations.set(hostId, daemonEnvGeneration(hostId) + 1);
  const prefs = portPrefsCache ?? await readPortPrefsAsync(check);
  check?.();
  const current = prefs[hostId];
  if (!current?.appliedFingerprint) return;
  if (current.appliedFingerprint === DAEMON_ENV_INVALIDATED) {
    await portPrefsWriteChain;
    return;
  }
  const next = { ...prefs, [hostId]: { ...current, appliedFingerprint: DAEMON_ENV_INVALIDATED } };
  try {
    await writePortPrefs(next, check);
  } catch (err) {
    check?.();
    log.warn('failed to persist remote codex MCP daemon env invalidation', {
      host: hostId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function removeRemoteMcpForwardPref(hostId: string): Promise<void> {
  const current = readPortPrefs();
  if (!(hostId in current)) return;
  const next = { ...current };
  delete next[hostId];
  await writePortPrefs(next);
}

export async function invalidateRemoteCodexMcpEndpointState(hostId: string): Promise<void> {
  const current = readPortPrefs()[hostId];
  if (!current || (!current.appliedFingerprint && !current.bridgeLocalPort)) return;
  await writePortPrefs({
    ...readPortPrefs(),
    [hostId]: { remotePort: current.remotePort },
  });
}

export function buildRemoteCodexSessionMcpConfig(
  hostId: string,
  sessionInstanceId: string,
  opts: {
    bridgeInstanceId: string | null;
    serverNames: string[];
    collabEnabled: boolean;
    makerMemoryEnabled: boolean;
    vendorOptions?: Record<string, unknown>;
  },
): Record<string, unknown> {
  const prefs = readPortPrefs()[hostId];
  const token = getRemoteMcpBridgeToken();
  if (!prefs?.appliedFingerprint || !sessionInstanceId || !token || !opts.bridgeInstanceId) return {};
  const serverNames = selectRemoteInjectableServerNames(opts.serverNames, {
    collabEnabled: opts.collabEnabled,
    memoryEnabled: opts.makerMemoryEnabled,
    botHelperEnabled: true,
  });
  if (!serverNames.length || prefs.appliedFingerprint !== computeRemoteMcpFingerprint({
    token,
    bridgeInstanceId: opts.bridgeInstanceId,
    remotePort: prefs.remotePort,
    serverNames,
  })) return {};
  const apps = new Set(appServerIds());
  return Object.fromEntries(serverNames
    .filter((name) => name === REMOTE_BOT_HELPER_SERVER_NAME || apps.has(name))
    .flatMap((name) => [
      [`mcp_servers.${name}.url`, withMcpRouteIdentity(
        `http://127.0.0.1:${prefs.remotePort}/mcp/${name}`, { sessionInstanceId },
      )],
      [`mcp_servers.${name}.bearer_token_env_var`, TOKEN_ENV],
      [`mcp_servers.${name}.enabled`, name === REMOTE_BOT_HELPER_SERVER_NAME
        ? isFrozenBuiltinPluginAllowed(opts.vendorOptions, 'xdt_helper')
        : isFrozenMcpServerAllowed(opts.vendorOptions, name)],
    ]));
}

export function renderManagedMcpBlock(opts: {
  remotePort: number;
  serverNames: string[];
  tokenFingerprint: string;
}): string {
  const lines: string[] = [MANAGED_BEGIN, `${TOKEN_FINGERPRINT_PREFIX} ${opts.tokenFingerprint}`];
  for (const name of opts.serverNames) {
    lines.push(
      `[mcp_servers.${name}]`,
      `url = "http://127.0.0.1:${opts.remotePort}/mcp/${name}"`,
      `bearer_token_env_var = "${TOKEN_ENV}"`,
      ...(name === REMOTE_BOT_HELPER_SERVER_NAME || !REMOTE_ALLOWED_SERVER_NAMES.has(name) ? ['enabled = false'] : []),
      'startup_timeout_sec = 600',
      'tool_timeout_sec = 600',
      '',
    );
  }
  lines.push(MANAGED_END);
  return lines.join('\n');
}

function parseTableHeaderKey(line: string): string[] | null {
  const m = /^(\[+)([^\]]*?)(\]+)(?:\s*#.*)?$/.exec(line);
  if (!m) return null;
  const inner = m[2].trim();
  if (!inner) return null;
  return inner
    .split('.')
    .map((seg) => seg.trim().replace(/^(['"]?)(.*)\1$/, '$2').trim());
}

function userMcpServerHeader(line: string, serverNames: string[]): string | null {
  const segments = parseTableHeaderKey(line);
  if (!segments || segments[0] !== 'mcp_servers' || segments.length < 2) return null;
  const name = segments[1];
  return serverNames.includes(name) ? name : null;
}

function isManagedResidueLine(line: string): boolean {
  const t = line.trim();
  if (t === '') return true;
  if (t.startsWith(TOKEN_FINGERPRINT_PREFIX)) return true;
  const header = parseTableHeaderKey(t);
  if (header && header[0] === 'mcp_servers') return true;
  return isManagedScalarLine(t);
}

function isManagedScalarLine(t: string): boolean {
  return managedScalarKey(t) !== null;
}

function managedScalarKey(t: string): string | null {
  const m = /^(url|bearer_token_env_var|enabled|startup_timeout_sec|tool_timeout_sec)\s*=/.exec(t);
  return m ? m[1] : null;
}

function stripDuplicatedManagedScalarsBeforeBegin(kept: string[]): void {
  let start = kept.length;
  while (start > 0) {
    const t = kept[start - 1].trim();
    if (t !== '' && !isManagedScalarLine(t)) break;
    start -= 1;
  }
  const run = kept.slice(start);
  const counts = new Map<string, number>();
  for (const line of run) {
    const key = managedScalarKey(line.trim());
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (![...counts.values()].some((n) => n > 1)) return;
  const cleaned = run.filter((line) => {
    const key = managedScalarKey(line.trim());
    return !(key && (counts.get(key) ?? 0) > 1);
  });
  kept.length = start;
  kept.push(...cleaned);
}

export function mergeManagedMcpBlock(
  existing: string,
  block: string,
  opts?: { serverNames?: string[] },
): { next: string; changed: boolean; strippedUserServers: string[] } {
  const serverNames = opts?.serverNames ?? [];
  const stripped = new Set<string>();
  const kept: string[] = [];
  let inManaged = false;
  let afterManagedEnd = false;
  let inUserBlock = false;
  for (const line of existing.split('\n')) {
    const t = line.trim();
    if (t === MANAGED_BEGIN) {
      stripDuplicatedManagedScalarsBeforeBegin(kept);
      inManaged = true;
      afterManagedEnd = false;
      continue;
    }
    if (t === MANAGED_END) {
      inManaged = false;
      afterManagedEnd = true;
      continue;
    }
    if (inManaged) {
      if (isManagedResidueLine(line)) continue;
      inManaged = false;
    }
    if (afterManagedEnd) {
      if (t === '' || isManagedScalarLine(t)) continue;
      afterManagedEnd = false;
    }
    const hit = userMcpServerHeader(t, serverNames);
    if (hit) {
      stripped.add(hit);
      inUserBlock = true;
      continue;
    }
    if (inUserBlock) {
      if (parseTableHeaderKey(t)) {
        inUserBlock = false;
      } else {
        continue;
      }
    }
    kept.push(line);
  }
  const trimmed = kept.join('\n').replace(/\s+$/, '');
  const next =
    block === ''
      ? trimmed.length > 0
        ? `${trimmed}\n`
        : ''
      : trimmed.length > 0
        ? `${trimmed}\n\n${block}\n`
        : `${block}\n`;
  return { next, changed: next !== existing, strippedUserServers: [...stripped] };
}

function shellQuoteSh(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function codexHomePrefix(installRoot: string): string {
  return [
    `INSTALL_ROOT="${installRoot}"`,
    'export CODEX_HOME="$INSTALL_ROOT/codex-home"',
  ].join('; ');
}

function codexDaemonCmd(subArgs: string[], opts?: { envFromStdin?: boolean }): string {
  const lines = [
    codexHomePrefix(DEFAULT_INSTALL_ROOT),
    'CODEX="$CODEX_HOME/packages/standalone/current/codex"',
    'if [ ! -x "$CODEX" ]; then exit 127; fi',
    'if [ -f "$INSTALL_ROOT/agent-proxy.env" ]; then . "$INSTALL_ROOT/agent-proxy.env"; fi',
    ...(opts?.envFromStdin
      ? ['while IFS= read -r LINE; do [ -z "$LINE" ] && break; export "$LINE"; done']
      : []),
    `exec "$CODEX" ${subArgs.map(shellQuoteSh).join(' ')}`,
  ].join('\n');
  return `bash -c ${shellQuoteSh(lines)}`;
}

function readConfigCmd(): string {
  return `bash -c ${shellQuoteSh(
    `${codexHomePrefix(DEFAULT_INSTALL_ROOT)}; ` +
      `if [ -f "$CODEX_HOME/config.toml" ]; then cat "$CODEX_HOME/config.toml"; fi`,
  )}`;
}

function writeConfigCmd(): string {
  return `bash -c ${shellQuoteSh(
    `umask 077; ${codexHomePrefix(DEFAULT_INSTALL_ROOT)}; mkdir -p "$CODEX_HOME" && ` +
      `base64 -d > "$CODEX_HOME/config.toml.tmp" && ` +
      `mv "$CODEX_HOME/config.toml.tmp" "$CODEX_HOME/config.toml"`,
  )}`;
}

async function readRemoteConfig(host: RemoteHost): Promise<string> {
  const result = await host.exec(readConfigCmd(), { timeoutMs: 15_000, label: 'read codex config.toml' });
  if (result.exitCode !== 0) {
    throw new Error(`read remote config.toml failed: ${result.stderr.trim().slice(0, 200)}`);
  }
  return result.stdout;
}

async function writeRemoteConfig(host: RemoteHost, content: string): Promise<void> {
  const b64 = Buffer.from(content, 'utf-8').toString('base64');
  const result = await host.exec(writeConfigCmd(), {
    timeoutMs: 15_000,
    label: 'write codex config.toml',
    input: `${b64}\n`,
  });
  if (result.exitCode !== 0) {
    throw new Error(`write remote config.toml failed: ${result.stderr.trim().slice(0, 200)}`);
  }
}

async function isDaemonRunning(host: RemoteHost): Promise<boolean> {
  const result = await host.exec(codexDaemonCmd(['app-server', 'daemon', 'version']), {
    timeoutMs: 10_000,
    label: 'codex-daemon-version',
  });
  return result.exitCode === 0;
}

async function bootstrapDaemon(host: RemoteHost, token: string): Promise<void> {
  const result = await host.exec(
    codexDaemonCmd(['app-server', 'daemon', 'bootstrap', '--remote-control'], {
      envFromStdin: true,
    }),
    {
      timeoutMs: 30_000,
      label: 'codex-daemon-bootstrap',
      input: `${TOKEN_ENV}=${token}\n\n`,
    },
  );
  if (result.exitCode !== 0) {
    throw new Error(`daemon bootstrap exit=${result.exitCode}: ${result.stderr.trim().slice(0, 300)}`);
  }
}

async function ensureRemotePort(host: RemoteHost, localBridgePort: number): Promise<number> {
  const prefs = readPortPrefs()[host.id];
  const preferred = prefs?.remotePort;
  const staleBridgeLocalPort = prefs?.bridgeLocalPort;
  if (staleBridgeLocalPort !== undefined && staleBridgeLocalPort !== localBridgePort) {
    try {
      await host.closeRemoteForward('127.0.0.1', staleBridgeLocalPort);
      log.info('stale remote MCP forward closed after bridge port change', {
        host: host.id,
        staleLocalPort: staleBridgeLocalPort,
        localPort: localBridgePort,
      });
    } catch (err) {
      log.warn('close stale remote MCP forward failed (continuing)', {
        host: host.id,
        staleLocalPort: staleBridgeLocalPort,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const fwd = await host.ensureRemoteForward({
    localHost: '127.0.0.1',
    localPort: localBridgePort,
    preferredRemotePort: preferred ?? DEFAULT_REMOTE_PORT_START,
    onRearmed: (remotePort) => {
      void writeHostRemotePort(host.id, remotePort).catch((err) => {
        log.warn('failed to persist re-armed remote MCP port', {
          host: host.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      log.info('remote MCP forward port re-armed to new port after reconnect', {
        host: host.id,
        remotePort,
      });
      rearmedHook?.(host.id, remotePort);
    },
  });
  if (fwd.remotePort !== preferred) {
    await writeHostRemotePort(host.id, fwd.remotePort);
    log.info('remote MCP forward port (re)assigned', { host: host.id, remotePort: fwd.remotePort });
  }
  if (staleBridgeLocalPort !== localBridgePort) {
    await writeHostBridgeLocalPort(host.id, localBridgePort);
  }
  return fwd.remotePort;
}

let rearmedHook: ((hostId: string, remotePort: number) => void) | null = null;

export function setRemoteMcpForwardRearmedHook(fn: (hostId: string, remotePort: number) => void): void {
  rearmedHook = fn;
}

async function releaseRemoteMcpForwardIfAny(host: RemoteHost): Promise<void> {
  const stale = readPortPrefs()[host.id]?.bridgeLocalPort;
  if (stale === undefined) return;
  try {
    await host.closeRemoteForward('127.0.0.1', stale);
    log.info('remote MCP forward released on cleanup path', { host: host.id, staleLocalPort: stale });
  } catch (err) {
    log.warn('release remote MCP forward failed (continuing cleanup)', {
      host: host.id,
      staleLocalPort: stale,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const current = readPortPrefs()[host.id];
  if (!current?.bridgeLocalPort) return;
  const next = { ...readPortPrefs() };
  next[host.id] = { ...next[host.id] };
  delete next[host.id].bridgeLocalPort;
  await writePortPrefs(next);
}

const hostSerialChain = new Map<string, Promise<void>>();

function withHostSerial<T>(hostId: string, fn: () => Promise<T>): Promise<T> {
  const prev = hostSerialChain.get(hostId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  hostSerialChain.set(
    hostId,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

export function ensureRemoteMcpForward(
  host: RemoteHost,
  localBridgePort: number,
): Promise<number> {
  return withHostSerial(host.id, () => ensureRemotePort(host, localBridgePort));
}

export function stripRemoteCodexMcpConfig(
  host: RemoteHost,
  deps?: { hasLiveTurnOnHost?: (hostId: string) => boolean },
): Promise<StripRemoteCodexMcpConfigResult> {
  return withHostSerial(host.id, () => doStripRemoteCodexMcpConfig(host, deps));
}

async function doStripRemoteCodexMcpConfig(
  host: RemoteHost,
  deps?: { hasLiveTurnOnHost?: (hostId: string) => boolean },
): Promise<StripRemoteCodexMcpConfigResult> {
  {
    try {
      if (deps?.hasLiveTurnOnHost?.(host.id)) return { daemonRebootstrapped: false };
      const existing = await readRemoteConfig(host);
      const { next, changed } = mergeManagedMcpBlock(existing, '', { serverNames: [] });
      if (changed) {
        await writeRemoteConfig(host, next);
        log.info('remote codex config.toml managed block stripped on bridge shutdown', {
          host: host.id,
        });
      }
      const applied = readPortPrefs()[host.id]?.appliedFingerprint;
      const daemonRunning = await isDaemonRunning(host);
      if (daemonRunning && (changed || applied)) {
        await bootstrapDaemon(host, '');
        log.info('remote codex daemon rebootstrapped with empty MCP env on bridge shutdown', {
          host: host.id,
        });
        await clearHostAppliedFingerprint(host.id);
        await releaseRemoteMcpForwardIfAny(host);
        return { daemonRebootstrapped: true };
      }
      if (changed || applied) await clearHostAppliedFingerprint(host.id);
      await releaseRemoteMcpForwardIfAny(host);
      return { daemonRebootstrapped: false };
    } catch (err) {
      log.warn('strip remote codex MCP config on bridge shutdown failed', {
        host: host.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return { daemonRebootstrapped: false };
    }
  }
}

export function hasPendingRemoteMcpDrift(
  hostId: string,
  opts: {
    collabEnabled: boolean;
    makerMemoryEnabled: boolean;
    botHelperAvailable?: boolean;
    token: string | null;
    bridgeInstanceId: string | null;
  },
): boolean {
  const applied = readPortPrefs()[hostId]?.appliedFingerprint ?? null;
  if ((!opts.collabEnabled && !opts.makerMemoryEnabled && !opts.botHelperAvailable && appServerIds().length === 0) || !opts.token) {
    return applied !== null;
  }
  if (!opts.bridgeInstanceId) {
    return true;
  }
  const remotePort = readPortPrefs()[hostId]?.remotePort ?? DEFAULT_REMOTE_PORT_START;
  const desired = computeRemoteMcpFingerprint({
    token: opts.token,
    bridgeInstanceId: opts.bridgeInstanceId,
    remotePort,
    serverNames: selectRemoteInjectableServerNames([...REMOTE_ALLOWED_SERVER_NAMES, ...appServerIds()], {
      collabEnabled: opts.collabEnabled,
      memoryEnabled: opts.makerMemoryEnabled,
      botHelperEnabled: opts.botHelperAvailable,
    }),
  });
  return desired !== applied;
}

export function ensureRemoteCodexMcpBridge(
  host: RemoteHost,
  deps: {
    ensureBridgeStarted: () => Promise<RemoteMcpBridgeEndpoint | null>;
    hasLiveTurnOnHost?: (hostId: string) => boolean;
    isCollabEnabled?: () => boolean;
    isMakerMemoryEnabled?: () => boolean;
  },
): Promise<EnsureRemoteCodexMcpResult> {
  return withHostSerial(host.id, () => doEnsureRemoteCodexMcpBridge(host, deps));
}

async function doEnsureRemoteCodexMcpBridge(
  host: RemoteHost,
  deps: {
    ensureBridgeStarted: () => Promise<RemoteMcpBridgeEndpoint | null>;
    hasLiveTurnOnHost?: (hostId: string) => boolean;
    isCollabEnabled?: () => boolean;
    isMakerMemoryEnabled?: () => boolean;
  },
): Promise<EnsureRemoteCodexMcpResult> {
  try {
    let daemonRebootstrapped = false;
    const bridge = await deps.ensureBridgeStarted();
    if (!bridge) {
      const applied = readPortPrefs()[host.id]?.appliedFingerprint;
      const collabEnabled = deps.isCollabEnabled?.() ?? true;
      const memoryEnabled = deps.isMakerMemoryEnabled?.() ?? false;
      const token = getRemoteMcpBridgeToken();
      if (applied || (!collabEnabled && !memoryEnabled) || !token) {
        log.warn('bridge unavailable — running cleanup-only strip on remote host', {
          host: host.id,
          hadAppliedFingerprint: Boolean(applied),
          collabEnabled,
          memoryEnabled,
          hasToken: Boolean(token),
        });
        const stripResult = await doStripRemoteCodexMcpConfig(host, { hasLiveTurnOnHost: deps.hasLiveTurnOnHost });
        return { ok: true, daemonRebootstrapped: stripResult.daemonRebootstrapped };
      }
      log.warn('remote MCP injection skipped: http bridge unavailable', { host: host.id });
      return { ok: false, reason: 'bridge-unavailable' };
    }
    const token = getRemoteMcpBridgeToken();
    const collabEnabled = deps.isCollabEnabled?.() ?? true;
    let serverNames = selectRemoteInjectableServerNames(bridge.serverNames, {
      collabEnabled,
      memoryEnabled: deps.isMakerMemoryEnabled?.() ?? false,
      botHelperEnabled: true,
    });
    if (
      !collabEnabled &&
      serverNames.length === 0 &&
      bridge.serverNames.some((n) => CODEX_REMOTE_MCP_SERVER_NAMES.has(n))
    ) {
      log.info('collab globally disabled — cleaning remote managed block', { host: host.id });
    }
    if (serverNames.length > 0 && !token) {
      if (!readPortPrefs()[host.id]?.appliedFingerprint) {
        log.warn('remote MCP injection skipped: persistent token unavailable (safeStorage?)', {
          host: host.id,
        });
        return { ok: false, reason: 'token-unavailable' };
      }
      log.warn('remote MCP token lost after prior injection — cleaning remote managed block', {
        host: host.id,
      });
      serverNames = [];
    }
    const effectiveToken = token ?? '';

    const remotePort = serverNames.length > 0 ? await ensureRemotePort(host, bridge.port) : 0;

    const tokenFingerprint = createHash('sha256')
      .update(`${effectiveToken}|${bridge.bridgeInstanceId}`, 'utf8')
      .digest('hex')
      .slice(0, 12);
    const existing = await readRemoteConfig(host);
    const block = serverNames.length > 0
      ? renderManagedMcpBlock({
          remotePort,
          serverNames,
          tokenFingerprint,
        })
      : '';
    const { next, changed, strippedUserServers } = mergeManagedMcpBlock(existing, block, {
      serverNames,
    });
    if (strippedUserServers.length > 0) {
      log.warn('user-defined mcp_servers blocks taken over by managed block', {
        host: host.id,
        servers: strippedUserServers,
      });
    }
    if (changed) {
      await writeRemoteConfig(host, next);
      log.info('remote codex config.toml mcp_servers updated', {
        host: host.id,
        remotePort,
        servers: serverNames,
      });
    }

    const desiredFingerprint = serverNames.length > 0
      ? computeRemoteMcpFingerprint({
          token: effectiveToken,
          bridgeInstanceId: bridge.bridgeInstanceId,
          remotePort,
          serverNames,
        })
      : null;
    const appliedFingerprint = readPortPrefs()[host.id]?.appliedFingerprint ?? null;
    const driftUnapplied = desiredFingerprint !== appliedFingerprint;
    const needApply = changed || driftUnapplied;

    const daemonRunning = await isDaemonRunning(host);
    if (needApply && deps.hasLiveTurnOnHost?.(host.id)) {
      log.warn('remote MCP daemon bootstrap deferred: live turn in progress on host', {
        host: host.id,
      });
      return { ok: true, daemonRebootstrapped: false };
    }
    if (!daemonRunning || needApply) {
      const generation = daemonEnvGeneration(host.id);
      await bootstrapDaemon(host, effectiveToken);
      daemonRebootstrapped = true;
      const after = await readRemoteConfig(host);
      if (serverNames.length > 0 && !after.includes(MANAGED_BEGIN)) {
        log.warn('managed mcp block lost after bootstrap — rewriting once', { host: host.id });
        await writeRemoteConfig(host, next);
        await bootstrapDaemon(host, effectiveToken);
        daemonRebootstrapped = true;
      }
      if (generation !== daemonEnvGeneration(host.id)) {
        log.warn('remote codex daemon restarted during MCP bootstrap — keeping env invalidated', {
          host: host.id,
        });
      } else if (desiredFingerprint) await writeHostAppliedFingerprint(host.id, desiredFingerprint);
      else await clearHostAppliedFingerprint(host.id);
      if (serverNames.length === 0) {
        await releaseRemoteMcpForwardIfAny(host);
      }
      log.info('remote codex daemon (re)bootstrapped with MCP bridge env', {
        host: host.id,
        daemonWasRunning: daemonRunning,
        configChanged: changed,
      });
    }
    return { ok: true, daemonRebootstrapped };
  } catch (err) {
    log.error('ensureRemoteCodexMcpBridge failed', {
      host: host.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: (err as Error).message };
  }
}
