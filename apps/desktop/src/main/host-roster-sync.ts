import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedPath } from './dataOwnerPath.js';
import { atomicWriteFileSync, readAtomicFileSync } from './utils/atomicWriteFile.js';
import { readHostCapabilities, readHostCapability, type HostClient } from './host-delegation.js';

import type { RosterChangeReason, NotifyRosterChange } from './cindy-brain/hostRosterNotifications.js';

interface Marker {
  dataOwnerId: string;
  ids: string[];
  since: number;
  revision: string;
}

export function createHostRosterSync(ports: {
  root: string;
  owner(): HostIpcOwnerStamp;
  pending(): boolean;
  client: HostClient;
  warn(error: unknown): void;
  now?: () => number;
  schedule?: (callback: () => void, ms: number) => () => void;
}) {
  const now = ports.now ?? Date.now;
  const schedule = ports.schedule ?? ((callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return () => clearTimeout(timer);
  });
  let confirmedInstance: string | undefined;
  const connection = (client: HostClient) => ({
    client,
    capability: (client.instanceId && client.instanceId === confirmedInstance ? true : undefined) as boolean | undefined,
    nextProbe: 0, sending: false, again: false,
    reason: 'reattach' as RosterChangeReason, ready: true, queued: false, attempts: 0, cancel: undefined as (() => void) | undefined,
  });
  let active = connection(ports.client);
  let lastAttachment: { signal: AbortSignal; stamp: HostIpcOwnerStamp } | undefined;
  const file = (id: string) => ownerScopedPath(ports.root, id, 'host-roster-dirty.json');
  function read(id: string | null): Marker | undefined {
    if (!id) return;
    try {
      const raw = readAtomicFileSync(file(id));
      if (raw === null) return;
      const value = JSON.parse(raw) as Marker;
      if (value?.dataOwnerId === id && Array.isArray(value.ids) && typeof value.revision === 'string') return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') ports.warn(error);
    }
  }
  function clear(marker: Marker) {
    try {
      if (read(marker.dataOwnerId)?.revision !== marker.revision) return;
      const main = file(marker.dataOwnerId);
      fs.rmSync(main + '.bak', { force: true });
      fs.rmSync(main, { force: true });
    } catch (error) { ports.warn(error); }
  }
  async function flush(c: typeof active) {
    if (c !== active || !c.ready || ports.pending()) return;
    if (c.sending) { c.again = true; return; }
    const owner = ports.owner();
    const marker = read(owner.dataOwnerId);
    if (!marker) return;
    const current = () => c === active && c.ready && !ports.pending() && ports.owner().dataOwnerId === owner.dataOwnerId &&
      ports.owner().ownerGeneration === owner.ownerGeneration;
    c.sending = true;
    try {
      if (c.capability === undefined && now() >= c.nextProbe) {
        const probed = await readHostCapability(c.client, 'ghosts-roster-sync');
        c.capability ??= probed;
        if (c.capability === undefined) c.nextProbe = now() + 30_000;
      }
      if (!current() || !c.capability) return;
      const result = await c.client.request('/api/ghosts/roster-changed', {
        ownerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration, reason: c.reason,
        ...(Buffer.byteLength(JSON.stringify(marker.ids)) <= 8192 ? { instanceIds: marker.ids } : {}),
      }, AbortSignal.timeout(10_000)) as { applied?: boolean; updating?: boolean } | null;
      if (current() && result?.applied === true) clear(marker);
      if (current() && result?.updating === true) {
        c.cancel?.();
        c.cancel = schedule(() => { c.cancel = undefined; kick(c); }, 5000);
      }
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (current() && (status === undefined || status >= 500) && c.attempts < 3) {
        c.cancel = schedule(() => { c.cancel = undefined; kick(c); }, [1000, 5000, 30000][c.attempts++]);
      }
    } finally {
      c.sending = false;
      if (c.again && c === active) {
        c.again = false;
        c.cancel?.();
        kick(c);
      }
    }
  }
  function kick(c: typeof active) {
    if (c.queued) return;
    c.queued = true;
    queueMicrotask(() => { c.queued = false; void flush(c).catch(ports.warn); });
  }
  const changed: NotifyRosterChange = (reason, ids, id) => {
    if (!id || !ids.length) return;
    try {
      const old = read(id);
      atomicWriteFileSync(file(id), JSON.stringify({
        dataOwnerId: id, ids: [...new Set([...(old?.ids ?? []), ...ids])], since: old?.since ?? now(), revision: randomUUID(),
      }));
      if (id === ports.owner().dataOwnerId) {
        active.reason = reason;
        active.attempts = 0;
        active.cancel?.();
        kick(active);
      }
    } catch (error) { ports.warn(error); }
  };
  return {
    changed,
    readStartupCapabilities() {
      return readHostCapabilities(ports.client, (capabilities, instanceId) => {
        if (!capabilities.has('ghosts-roster-sync')) return;
        confirmedInstance = instanceId ?? ports.client.instanceId;
        if (active.client !== ports.client && (!confirmedInstance || active.client.instanceId !== confirmedInstance)) return;
        if (active.capability === true) return;
        active.capability = true;
        if (!active.sending) kick(active);
      });
    },
    ownerChanged(previous: HostIpcOwnerStamp, next: HostIpcOwnerStamp) {
      if (previous.dataOwnerId === next.dataOwnerId) return;
      const marker = read(previous.dataOwnerId);
      if (marker) clear(marker);
    },
    beginAttach(client: HostClient, signal: AbortSignal) {
      const previous = read(ports.owner().dataOwnerId);
      const attached = active;
      if (lastAttachment?.signal !== signal) active.ready = false;
      return (owner: HostIpcOwnerStamp) => {
        if (signal.aborted || attached !== active || ports.pending() || owner.dataOwnerId !== ports.owner().dataOwnerId ||
            owner.ownerGeneration !== ports.owner().ownerGeneration) return;
        if (lastAttachment?.signal === signal && owner.dataOwnerId === lastAttachment.stamp.dataOwnerId &&
            owner.ownerGeneration === lastAttachment.stamp.ownerGeneration) return;
        lastAttachment = { signal, stamp: owner };
        active.cancel?.();
        const c = active = connection(client);
        if (previous && previous.dataOwnerId !== owner.dataOwnerId) clear(previous);
        c.ready = true;
        c.reason = 'reattach';
        kick(c);
      };
    },
  };
}
