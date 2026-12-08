import fs from 'node:fs';
import path from 'node:path';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import { stageExclusiveFileSync } from '../utils/atomicWriteFile.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import {
  LEGACY_AGENT_PROXY_REMOTE_PORT,
  normalizeAgentProxyUrl,
  redactAgentProxyUrlForLog,
  type SshHostAgentProxyPref,
} from '../../shared/agentProxyConfig.js';

type PrefsLog = { warn(message: string, context: Record<string, unknown>): void };
type RawPrefs = Record<string, unknown>;

export interface SshHostPrefsPatch {
  displayName?: string;
  agentProxy?: SshHostAgentProxyPref | null;
  autoConnect?: boolean;
}

export type SshHostPrefsChange =
  | { type: 'patch'; hostId: string; patch: SshHostPrefsPatch }
  | { type: 'move'; from: string; to: string }
  | { type: 'remove'; hostId: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

export function sshHostPrefsPath(profileDir: string): string {
  return path.join(profileDir, 'ssh-host-prefs.json');
}

function isValidPort(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535;
}

export function isAllowedAgentProxyRemotePort(v: unknown): v is number {
  return isValidPort(v) && (v as number) >= 1024;
}

export function normalizeAgentProxyInput(raw: unknown): SshHostAgentProxyPref | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const obj = requireObject(raw, 'agentProxy');
  const enabled = obj.enabled === true;
  if (!enabled) return null;
  const mode = obj.mode === 'env' ? 'env' : 'tunnel';
  if (mode === 'env') {
    const proxyUrl = normalizeAgentProxyUrl(obj.proxyUrl);
    if (!proxyUrl) {
      throwIpcError(
        'INVALID_PARAMS',
        'agentProxy.proxyUrl must be a remote-reachable http(s)/socks5 URL without whitespace/quotes, e.g. http://127.0.0.1:7890',
      );
    }
    return { enabled: true, mode: 'env', proxyUrl };
  }
  const localHost = requireString(obj.localHost, 'agentProxy.localHost').trim();
  if (!localHost || /\s/.test(localHost) || localHost.includes("'") || localHost.includes('"')) {
    throwIpcError('INVALID_PARAMS', 'agentProxy.localHost must be a plain host (no whitespace/quotes), e.g. 127.0.0.1');
  }
  const localPort = typeof obj.localPort === 'number' && Number.isInteger(obj.localPort) && obj.localPort > 0 && obj.localPort < 65536
    ? obj.localPort
    : NaN;
  if (!Number.isInteger(localPort)) {
    throwIpcError('INVALID_PARAMS', 'agentProxy.localPort must be an integer in 1..65535');
  }
  const remotePortRaw = obj.remotePort === undefined ? LEGACY_AGENT_PROXY_REMOTE_PORT : obj.remotePort;
  if (!isAllowedAgentProxyRemotePort(remotePortRaw)) {
    throwIpcError('INVALID_PARAMS', 'agentProxy.remotePort must be an integer in 1024..65535 (privileged/service ports are rejected)');
  }
  return { enabled: true, mode: 'tunnel', localHost, localPort, remotePort: remotePortRaw };
}

export interface SshHostPref {
  displayName?: string;
  autoConnect: boolean;
  agentProxy?: SshHostAgentProxyPref;
}

export type SshHostPrefs = Record<string, SshHostPref>;

function normalizeAgentProxy(raw: unknown, log: PrefsLog): SshHostAgentProxyPref | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const v = raw as Record<string, unknown>;
  if (v.mode === 'env') {
    const proxyUrl = normalizeAgentProxyUrl(v.proxyUrl);
    if (!proxyUrl) {
      log.warn('invalid agentProxy.proxyUrl in prefs — dropping (was it hand-edited?)', {
        proxyUrl: redactAgentProxyUrlForLog(v.proxyUrl),
      });
      return undefined;
    }
    return { enabled: v.enabled === true, mode: 'env', proxyUrl };
  }
  const localHost = typeof v.localHost === 'string' ? v.localHost.trim() : '';
  const localPort = typeof v.localPort === 'number' ? v.localPort : NaN;
  if (!localHost || /\s/.test(localHost) || localHost.includes("'") || localHost.includes('"')) {
    log.warn('invalid agentProxy.localHost in prefs — dropping (was it hand-edited?)', {
      localHost: '[redacted]',
    });
    return undefined;
  }
  if (!isValidPort(localPort)) {
    log.warn('invalid agentProxy.localPort in prefs — dropping (was it hand-edited?)', {
      localPort: v.localPort,
    });
    return undefined;
  }
  if (!isAllowedAgentProxyRemotePort(v.remotePort ?? LEGACY_AGENT_PROXY_REMOTE_PORT)) {
    log.warn('agentProxy.remotePort in privileged/service range — dropping (must be >=1024)', {
      remotePort: v.remotePort,
    });
    return undefined;
  }
  const remotePort = isValidPort(v.remotePort) ? v.remotePort : LEGACY_AGENT_PROXY_REMOTE_PORT;
  return { enabled: v.enabled === true, mode: 'tunnel', localHost, localPort, remotePort };
}

function normalize(raw: RawPrefs, log: PrefsLog): SshHostPrefs {
  const out: SshHostPrefs = Object.create(null);
  for (const [hostId, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue;
    const v = value;
    const agentProxy = normalizeAgentProxy(v.agentProxy, log);
    out[hostId] = {
      ...(typeof v.displayName === 'string' && v.displayName.trim()
        ? { displayName: v.displayName.trim() }
        : {}),
      autoConnect: v.autoConnect === true,
      ...(agentProxy ? { agentProxy } : {}),
    };
  }
  return out;
}

function readRaw(file: string | null, followLink = false): {
  revision: string | null; mode: number; identity: string | null;
} {
  const missing = { revision: null, mode: 0o600, identity: null };
  if (file === null) return missing;
  try {
    const noFollow = followLink ? 0 : (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile()) throw new Error('SSH host preferences are not a regular file');
      return {
        revision: fs.readFileSync(fd, 'utf8'),
        mode: Number(stat.mode & 0o777n),
        identity: `${stat.dev}:${stat.ino}:${stat.ctimeNs}`,
      };
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return missing;
  }
}

function parse(raw: string | null): RawPrefs {
  if (raw === null) return {};
  const result: unknown = JSON.parse(raw);
  if (!isRecord(result)) throw new Error('SSH host preferences must be a JSON object');
  return result;
}

export function readSshHostPrefsSnapshot(profileDir: string, log: PrefsLog, strict = false): {
  revision: string | null;
  prefs: SshHostPrefs;
} {
  const { revision } = strict
    ? readRaw(resolvePrefsTarget(profileDir, true).source)
    : readRaw(sshHostPrefsPath(profileDir), true);
  return { revision, prefs: normalize(parse(revision), log) };
}

function applyChange(current: RawPrefs, change: SshHostPrefsChange, log: PrefsLog): void {
  if (change.type === 'move') {
    if (change.from !== change.to && Object.hasOwn(current, change.from)) {
      current[change.to] = current[change.from];
      delete current[change.from];
    }
    return;
  }
  const { hostId } = change;
  if (change.type === 'remove') {
    delete current[hostId];
    return;
  }
  const { patch } = change;
  const saved = current[hostId];
  const next: RawPrefs = isRecord(saved) ? { ...saved } : { autoConnect: false };
  if (patch.autoConnect !== undefined) next.autoConnect = patch.autoConnect;
  if (patch.displayName !== undefined) {
    const name = patch.displayName.trim();
    if (name && name !== hostId) next.displayName = name;
    else delete next.displayName;
  }
  if (patch.agentProxy !== undefined) {
    if (patch.agentProxy === null) delete next.agentProxy;
    else {
      const proxy = normalizeAgentProxy(patch.agentProxy, log);
      if (!proxy) throw new Error('invalid agentProxy pref: localHost/localPort malformed');
      const previous = next.agentProxy;
      next.agentProxy = isRecord(previous) && (previous.mode ?? 'tunnel') === proxy.mode
        ? { ...previous, ...proxy } : proxy;
    }
  }
  current[hostId] = next;
}

export class SshHostPrefsConflictError extends Error {
  constructor() {
    super('SSH host preferences changed; reload before editing');
    this.name = 'SshHostPrefsConflictError';
  }
}

interface CommitOptions {
  assertWritable?: () => void;
  expectedRevision?: string | null;
}

interface PrefsTarget {
  destination: string;
  source: string | null;
  linkIdentity?: string;
}

function resolvePrefsTarget(profileDir: string, strict: boolean): PrefsTarget {
  const profile = fs.realpathSync.native(profileDir);
  const destination = sshHostPrefsPath(profile);
  const entry = fs.lstatSync(destination, { bigint: true, throwIfNoEntry: false });
  if (!entry?.isSymbolicLink()) return { destination, source: destination };

  const linkIdentity = `${entry.dev}:${entry.ino}:${entry.ctimeNs}`;
  let source: string | null = null;
  try {
    source = fs.realpathSync.native(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (source !== null) {
    const relative = path.relative(profile, source);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      if (strict) throw new Error('SSH preferences link points outside the profile');
      return { destination, source, linkIdentity };
    }
    const owner = process.geteuid?.();
    const file = fs.lstatSync(source, { bigint: true });
    const parent = fs.statSync(path.dirname(source), { bigint: true });
    if (owner !== undefined && file.isFile() && file.uid === BigInt(owner) && parent.uid === BigInt(owner)) {
      return { destination: source, source, linkIdentity };
    }
  }
  if (strict) throw new Error('Cannot verify ownership of the linked SSH preferences target');
  return { destination, source, linkIdentity };
}

function writePrefs(profileDir: string, change: SshHostPrefsChange, log: PrefsLog,
  options: CommitOptions, strict: boolean, target: PrefsTarget,
): SshHostPrefs {
  const { destination, source, linkIdentity } = target;
  const assertTarget = () => {
    const current = resolvePrefsTarget(profileDir, strict);
    if (current.destination !== destination || current.source !== source || current.linkIdentity !== linkIdentity) {
      throw new SshHostPrefsConflictError();
    }
  };
  options.assertWritable?.();
  assertTarget();
  const { revision, mode, identity } = readRaw(source);
  if (options.expectedRevision !== undefined && options.expectedRevision !== revision) {
    throw new SshHostPrefsConflictError();
  }
  const current: RawPrefs = Object.assign(Object.create(null), parse(revision));
  const previous = JSON.stringify(current);
  applyChange(current, change, log);
  const prefs = normalize(current, log);
  if (JSON.stringify(current) === previous) return prefs;

  const parent = path.dirname(destination);
  const directory = fs.statSync(parent, { bigint: true });
  const stage = stageExclusiveFileSync(destination, JSON.stringify(current, null, 2), mode);
  try {
    fs.chmodSync(stage, mode);
    assertTarget();
    const dir = fs.statSync(parent, { bigint: true });
    const latest = readRaw(source);
    if (dir.dev !== directory.dev || dir.ino !== directory.ino ||
        latest.revision !== revision || latest.mode !== mode || latest.identity !== identity) {
      throw new SshHostPrefsConflictError();
    }
    options.assertWritable?.();
    fs.renameSync(stage, destination);
  } finally {
    try { fs.rmSync(stage, { force: true }); } catch { }
  }
  return prefs;
}

export function updateSshHostPrefsSync(profileDir: string, change: SshHostPrefsChange, log: PrefsLog,
  options: CommitOptions = {},
): SshHostPrefs {
  return writePrefs(profileDir, change, log, options, false, resolvePrefsTarget(profileDir, false));
}

export async function commitSshHostPrefs(profileDir: string, change: SshHostPrefsChange, log: PrefsLog,
  options: CommitOptions & { assertWritable: () => void },
): Promise<SshHostPrefs> {
  options.assertWritable();
  const target = resolvePrefsTarget(profileDir, true);
  return withSecurityBoundaryLock(`${target.destination}.lock`, {
    label: 'ssh-host-prefs',
    beforeAttempt: options.assertWritable,
  }, async status => {
    if (!status.held) throw new Error('SSH host preferences lock unavailable');
    return writePrefs(profileDir, change, log, options, true, target);
  });
}
