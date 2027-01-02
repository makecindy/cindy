import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { RELAY_CONFIG_DIR, RELAY_CONFIG_FILE, RELAY_CONFIG_VERSION, RELAY_ID_PATTERN } from './selfHostedRelayConfigCore.js';
import { RELAY_HANDOVER_FILE } from './selfHostedRelayHandoverCore.js';

export type SelfHostedRelayActivity = 'active' | 'none' | 'unknown';
type JsonRead = { kind: 'missing' } | { kind: 'ok'; data: Record<string, unknown> } | { kind: 'error' };
const ACTIVE_PHASES = new Set(['stopping', 'released', 'host-running']);
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function readJsonNoFollow(filePath: string, maxBytes: number): JsonRead {
  let fd: number | undefined;
  try {
    const before = lstatSync(filePath, { bigint: true });
    if (!before.isFile() || before.size > BigInt(maxBytes)) return { kind: 'error' };
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > BigInt(maxBytes)) return { kind: 'error' };
    const parsed: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    return isObj(parsed) ? { kind: 'ok', data: parsed } : { kind: 'error' };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'error' };
  } finally { if (fd !== undefined) { try { closeSync(fd); } catch {} } }
}

const isValidActiveRelay = (raw: unknown): boolean => isObj(raw) && nonEmpty(raw.relayId) && RELAY_ID_PATTERN.test(raw.relayId)
  && nonEmpty(raw.baseUrl) && (raw.role === 'owner' || raw.role === 'member')
  && (raw.origin === 'host' || raw.origin === 'server' || raw.origin === 'join')
  && nonEmpty(raw.deviceId) && nonEmpty(raw.ownerPublicKey);

export function readSelfHostedRelayActivity(profileDir: string): SelfHostedRelayActivity {
  const roots = [profileDir];
  let enabled = false, unreadable = false;
  try {
    const ownersDir = path.join(profileDir, 'owners');
    const st = lstatSync(ownersDir, { bigint: true, throwIfNoEntry: false });
    if (st && !st.isDirectory()) unreadable = true;
    else if (st) for (const name of readdirSync(ownersDir).sort()) {
      const p = path.join(ownersDir, name);
      try {
        const entry = lstatSync(p, { bigint: true });
        if (entry.isDirectory()) roots.push(p);
        else if (entry.isSymbolicLink()) unreadable = true;
      } catch { unreadable = true; }
    }
  } catch { unreadable = true; }
  for (const root of roots) {
    const relayDir = path.join(root, RELAY_CONFIG_DIR);
    let st;
    try { st = lstatSync(relayDir, { bigint: true, throwIfNoEntry: false }); } catch { unreadable = true; continue; }
    if (!st) continue;
    if (!st.isDirectory()) { unreadable = true; continue; }
    const cfg = readJsonNoFollow(path.join(relayDir, RELAY_CONFIG_FILE), 1024 * 1024);
    if (cfg.kind === 'error' || (cfg.kind === 'ok' && cfg.data.version !== RELAY_CONFIG_VERSION)) unreadable = true;
    else if (cfg.kind === 'ok') {
      const { active, host } = cfg.data;
      if (active != null) { if (isValidActiveRelay(active)) enabled = true; else unreadable = true; }
      if (host != null && (!isObj(host) || (host.enabled !== undefined && typeof host.enabled !== 'boolean'))) unreadable = true;
      else if (isObj(host) && host.enabled === true) enabled = true;
    }
    const handover = readJsonNoFollow(path.join(relayDir, RELAY_HANDOVER_FILE), 64 * 1024);
    if (handover.kind === 'error' || (handover.kind === 'ok' && handover.data.version !== 1)) unreadable = true;
    else if (handover.kind === 'ok') {
      const { phase } = handover.data;
      if (typeof phase === 'string' && ACTIVE_PHASES.has(phase)) enabled = true;
      else if (phase !== 'returned') unreadable = true;
    }
  }
  return enabled ? 'active' : unreadable ? 'unknown' : 'none';
}
