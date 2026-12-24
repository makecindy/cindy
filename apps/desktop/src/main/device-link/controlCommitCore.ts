import { closeControlSettingTarget, DEVICE_LINK_REVOCATION_COUNTS_V1 } from '@cindy/maker-shared/device-link-revocation';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated, peekCommittedAppSession } from '../appSessionState.js';
import { DEVICE_LINK_SETTINGS_FILE } from './newProfileDefaults.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import type { DeviceLinkSettings } from './settings-store.js';

function identity(file: string, directory = false) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) return;
  if (!stat.ino || !stat.dev) return;
  const node = [stat.dev, stat.ino, stat.birthtimeNs].join(':');
  return { node, version: [node, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') };
}

export type ControlCommit = Readonly<{ observer: string; seq: number; version: string; counts: Readonly<Record<string, number>> }>;
export type ControlAttestation = Readonly<{ observer: string; seq: number; version: string; digest: string; counts: Readonly<Record<string, number>> }>;

export function controlFileDigest(file: string, version: string) {
  try {
    if (identity(file)?.version !== version || fs.realpathSync.native(file) !== file) return;
    const bytes = readBoundedFileNoFollowSync(file, 64 * 1024);
    if (!bytes || identity(file)?.version !== version) return;
    return createHash('sha256').update(bytes).digest('hex');
  } catch {}
}

export function controlFileVersion(file: string) {
  try { return identity(file)?.version; } catch {}
}

export function observeControlCommits(profile: string) {
  const root = identity(profile, true)?.node;
  const session = peekCommittedAppSession();
  if (!root || fs.realpathSync.native(profile) !== profile || session?.mode !== 'cloud' || !session.dataOwnerId || isAppSessionBoundaryPending())
    throw new Error('Desktop settings owner unavailable');
  const owner = activeOwnerScopeKey();
  const file = path.join(profile, DEVICE_LINK_SETTINGS_FILE);
  const observer = randomUUID();
  const listeners = new Set<(commit: ControlCommit | null) => void>();
  let closed = false;
  let seq = 0;
  let receipt: { id: string; counts: Readonly<Record<string, number>> } | undefined;
  function notify(commit: ControlCommit | null) {
    for (const listener of [...listeners]) {
      try { listener(commit); } catch {}
    }
  }
  function retire() {
    const notifying = !closed;
    closed = true;
    receipt = undefined;
    off();
    if (!notifying) return;
    notify(null);
    listeners.clear();
  }
  const off = onAppSessionInvalidated(retire);
  function valid() {
    try {
      if (!closed && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner &&
          root === identity(profile, true)?.node && (!receipt || receipt.id === identity(file)?.version)) return true;
    } catch {}
    retire();
    return false;
  }
  function prepare(target: string, settings: DeviceLinkSettings) {
    if (!valid() || target !== file) {
      retire();
      return;
    }
    const disabled = new Set(settings.disabledControlDeviceIds);
    const enabled = settings.remoteControlEnabled;
    return (tmp: string, next: DeviceLinkSettings, serialized: string) => {
      try {
        if (!valid()) return;
        const draft = identity(tmp);
        if (!draft || fs.realpathSync.native(tmp) !== tmp) return retire();
        const counts = { ...receipt?.counts };
        function close(target: Parameters<typeof closeControlSettingTarget>[1]) {
          const { count } = closeControlSettingTarget({ disabledControlDeviceIds: [...disabled], revocationCounts: counts }, target);
          if (!Number.isSafeInteger(count.value)) throw new Error('Invalid revocation counter');
          counts[count.key] = count.value;
        }
        if (enabled && !next.remoteControlEnabled) close(['owner']);
        for (const id of new Set(next.disabledControlDeviceIds)) {
          if (typeof id !== 'string' || !id || id !== id.trim()) return retire();
          if (!disabled.has(id)) close(id.startsWith('share:') ? ['share', id.slice(6)] : ['device', id]);
        }
        return () => {
          try {
            const id = identity(file);
            if (id?.node === draft.node && fs.realpathSync.native(file) === file &&
                readBoundedFileNoFollowSync(file, 64 * 1024)?.equals(Buffer.from(serialized))) {
              receipt = { id: id.version, counts: Object.freeze(counts) };
              seq++;
              if (valid()) notify(latest()!);
              return;
            }
          } catch {}
          retire();
        };
      } catch { retire(); }
    };
  }
  function evidence() {
    if (!valid() || !receipt || !Object.keys(receipt.counts).length) return;
    return { format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: receipt.counts };
  }
  function attest(): ControlAttestation | undefined {
    if (!valid()) return;
    let version: string | undefined;
    try { version = identity(file)?.version; } catch {}
    const digest = version && controlFileDigest(file, version);
    if (!version || !digest || (receipt && receipt.id !== version) || !valid()) return;
    return Object.freeze({ observer, seq, version, digest, counts: receipt?.counts ?? Object.freeze({}) });
  }
  function latest(): ControlCommit | undefined {
    if (!valid()) return;
    return Object.freeze({ observer, seq, version: receipt?.id ?? '', counts: receipt?.counts ?? Object.freeze({}) });
  }
  function subscribe(listener: (commit: ControlCommit | null) => void) {
    if (closed) {
      listener(null);
      return () => {};
    }
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  return { prepare, evidence, retire, latest, attest, subscribe };
}
