import { afterEach, expect, it, vi } from 'vitest';
import { PluginDeviceSync } from '../deviceSyncSlot.js';
import { PluginSyncAccess } from '../../device-link/pluginSyncAccess.js';
import { generateDeviceSyncIdentity } from '../../device-sync-keys/crypto.js';
import {
  ghostPermissionItems,
  validateGhostManifest,
  type InstalledGhost,
} from '../../../shared/ghost.js';
import { validateGhostManifest as validateProtocolManifest } from '../../../../../../packages/plugin-protocol/src/manifest.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  vi.useRealTimers();
});
const manifest = {
  schemaVersion: 3,
  id: 'example-sync',
  name: 'Example',
  version: '1.0.0',
  minCindyVersion: '0.1.97',
  entry: 'main.js',
  deviceSync: true,
};
function pair(automationHost?: ConstructorParameters<typeof PluginDeviceSync>[0]['automationHost']) {
  vi.useFakeTimers();
  const frames: Array<{ from: string; to: string; data: unknown }> = [];
  const sides = new Map<string, ReturnType<typeof side>>();
  function side(id: string) {
    let scope = 'owner-a';
    const g = {
      manifest: { ...manifest },
      enabled: true,
      namespace: null,
      namespaceState: 'confirmed',
      instanceKey: 'example-sync',
      approval: { state: 'approved', revision: '1' },
    } as InstalledGhost;
    const identity = generateDeviceSyncIdentity(),
      pins = new Map<string, string>(),
      delivered: any[] = [];
    const blocked = new Set<string>();
    const keys = {
      prepare: vi.fn(async () => {}),
      getIdentity: () => identity,
      getPeerPublicKey: (p: string) => pins.get(p) ?? null,
      pinPeerPublicKey: vi.fn(async (p: string, k: string) => {
        if (pins.has(p) && pins.get(p) !== k) throw Error('pin');
        const fresh = !pins.has(p);
        pins.set(p, k);
        return fresh;
      }),
    };
    const deliver = vi.fn(async (_ghost: InstalledGhost, msg: unknown, valid: () => boolean) => {
      if (!valid()) return false;
      delivered.push(msg);
      return true;
    });
    const other = { ...g, manifest: { ...manifest, id: 'other-sync' }, instanceKey: 'other-sync' } as InstalledGhost;
    const ghosts = [g, other];
    const log = { warn: vi.fn() };
    const svc = new PluginDeviceSync({
      scope: () => scope,
      automationHost,
      keys,
      getGhost: (key) => ghosts.find(ghost => ghost.instanceKey === key) ?? null,
      listGhosts: () => ghosts,
      deliver,
      log,
    });
    const remoteBlocked = new Set<string>();
    const access: PluginSyncAccess = new PluginSyncAccess({
      eligible: peer => sides.has(peer) && peer !== id && !blocked.has(peer),
      revokedByRemote: peer => remoteBlocked.has(peer),
      invalidate: peer => svc.invalidatePeer(peer),
      send: (to, data) => { frames.push({ from: id, to, data }); },
    });
    svc.connect({
      self: () => id,
      peers: () =>
        [...sides.keys()]
          .filter(x => { access.probe(x); return access.allowed(x); })
          .map((deviceId) => ({ deviceId, deviceName: deviceId })),
      allowed: peer => access.allowed(peer),
      send: (to, data) => {
        frames.push({ from: id, to, data });
      },
    });
    svc.setActive(true);
    cleanups.push(() => svc.reset());
    return {
      svc,
      access,
      remoteBlocked,
      keys,
      deliver,
      log,
      addPlugin: (id: string) => ghosts.push({ ...g, manifest: { ...manifest, id }, instanceKey: id } as InstalledGhost),
      g,
      delivered,
      blocked,
      setScope: (v: string) => {
        scope = v;
      },
    };
  }
  const a = side('a');
  sides.set('a', a);
  const b = side('b');
  sides.set('b', b);
  async function flush() {
    while (frames.length) {
      const f = frames.shift()!;
      const side = sides.get(f.to)!;
      if (!side.access.receive(f.from, f.data)) await side.svc.receive(f.from, f.data);
    }
  }
  async function ready() {
    expect(
      await a.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} }),
    ).toMatchObject({ errorCode: 'SYNC_CONNECTING' });
    await flush();
  }
  return { a, b, frames, flush, ready, addPeer: (id: string) => { const peer = side(id); sides.set(id, peer); return peer; } };
}
it('declares the capability without changing legacy manifests and projects its permission', () => {
  for (const validate of [validateGhostManifest, validateProtocolManifest]) {
    expect(validate(manifest), JSON.stringify(validate(manifest))).toMatchObject({
      ok: true,
      manifest: { deviceSync: true },
    });
    expect(validate({ ...manifest, deviceSync: false }).ok).toBe(false);
  }
  expect(ghostPermissionItems(manifest as any)).toContainEqual(
    expect.objectContaining({ key: 'deviceSync' }),
  );
});
it('coalesces role reads within the current account and bounds simultaneous selections', async () => {
  const complete: Array<(value: unknown) => void> = [];
  const read = vi.fn(() => new Promise(resolve => complete.push(resolve)));
  const { a } = pair(read);
  a.g.manifest.agent = { schedule: true };
  const query = () => a.svc.handle('example-sync', { op: 'automationHost' });
  const choose = () => a.svc.handle('example-sync', { op: 'selectAutomationHost', revision: 0, useThisDevice: true });
  const reads = [query(), query(), query()];
  expect(read).toHaveBeenCalledTimes(1);
  const choice = choose();
  expect(await choose()).toMatchObject({ errorCode: 'SYNC_BUSY' });
  expect(await query()).toMatchObject({ errorCode: 'SYNC_BUSY' });
  complete[1]({ ok: true, revision: 1 });
  await expect(choice).resolves.toMatchObject({ revision: 1 });
  complete[0]({ ok: true, revision: 0 });
  for (const pending of reads) await expect(pending).resolves.toMatchObject({ errorCode: 'SYNC_RESULT_UNKNOWN' });
  const old = query();
  a.setScope('owner-b');
  a.svc.setActive(true);
  const fresh = query();
  expect(read).toHaveBeenCalledTimes(4);
  complete[2]({ ok: true, revision: 1 });
  await expect(old).resolves.toMatchObject({ errorCode: 'SYNC_RESULT_UNKNOWN' });
  complete[3]({ ok: true, revision: 0 });
  await expect(fresh).resolves.toMatchObject({ revision: 0 });
});
it('exchanges encrypted opaque data only with the same plugin, then confirms the reply', async () => {
  const { a, b, frames, flush, ready } = pair();
  await ready();
  const result = a.svc.handle('example-sync', {
    op: 'request',
    peer: 'b',
    data: { text: 'private example' },
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(JSON.stringify(frames)).not.toContain('private example');
  await flush();
  expect(b.delivered).toHaveLength(1);
  expect(b.delivered[0].data).toEqual({ text: 'private example' });
  expect(
    await b.svc.handle('example-sync', {
      op: 'reply',
      requestId: b.delivered[0].requestId,
      data: { persisted: true },
    }),
  ).toEqual({ ok: true });
  await flush();
  expect(await result).toEqual({ ok: true, data: { persisted: true } });
});
it('does not deliver across namespaces, revocation, disable or owner switches', async () => {
  const { a, b, flush, ready } = pair();
  await ready();
  b.g.namespace = 'example-org';
  const request = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} });
  await Promise.resolve();
  await Promise.resolve();
  await flush();
  expect(b.delivered).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(30001);
  expect(await request).toMatchObject({ errorCode: 'SYNC_RESULT_UNKNOWN' });
  b.g.namespace = null;
  b.blocked.add('a');
  const second = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} });
  await Promise.resolve();
  await Promise.resolve();
  await flush();
  expect(b.delivered).toHaveLength(0);
  a.svc.reset();
  expect(await second).toMatchObject({ errorCode: 'SYNC_RESULT_UNKNOWN' });
  b.g.enabled = false;
  expect(await b.svc.handle('example-sync', { op: 'status' })).toMatchObject({
    errorCode: 'SYNC_NOT_ALLOWED',
  });
  b.g.enabled = true;
  b.setScope('owner-b');
  expect(await b.svc.handle('example-sync', { op: 'status' })).toMatchObject({ online: false });
});
it('invalidates replies after plugin replacement and rejects ciphertext tampering', async () => {
  const { a, b, frames, flush, ready } = pair();
  await ready();
  const result = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} });
  await Promise.resolve();
  await Promise.resolve();
  const f = structuredClone(frames[0]);
  (f.data as any).tag = 'AAAAAAAAAAAAAAAAAAAAAA==';
  await b.svc.receive('a', f.data);
  expect(b.delivered).toHaveLength(0);
  await flush();
  expect(b.delivered).toHaveLength(1);
  b.g.approval = { state: 'approved', revision: '2' };
  expect(
    await b.svc.handle('example-sync', {
      op: 'reply',
      requestId: b.delivered[0].requestId,
      data: {},
    }),
  ).toMatchObject({ errorCode: 'SYNC_REQUEST_EXPIRED' });
  a.svc.reset();
  expect(await result).toMatchObject({ errorCode: 'SYNC_RESULT_UNKNOWN' });
});

it('expires in-flight work on stop even when the same install immediately restarts', async () => {
  const { a, b, flush, ready } = pair();
  await ready();
  const result = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} });
  await Promise.resolve();
  await Promise.resolve();
  await flush();
  expect(b.delivered).toHaveLength(1);
  b.svc.invalidate('example-sync');
  expect(
    await b.svc.handle('example-sync', {
      op: 'reply',
      requestId: b.delivered[0].requestId,
      data: {},
    }),
  ).toMatchObject({ errorCode: 'SYNC_REQUEST_EXPIRED' });
  a.svc.invalidate('example-sync');
  expect(await result).toMatchObject({ errorCode: 'SYNC_RESULT_UNKNOWN' });
  expect(await a.svc.handle('example-sync', { op: 'status' })).toMatchObject({ online: true });
});

it('queues concurrent same-peer frames across plugins while key preparation is pending', async () => {
  const { a, b, frames, ready, flush } = pair();
  await ready();
  const requests = ['example-sync', 'example-sync', 'other-sync'].map((plugin, n) =>
    a.svc.handle(plugin, { op: 'request', peer: 'b', data: { n } }));
  await Promise.resolve(); await Promise.resolve();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  b.keys.prepare.mockImplementationOnce(() => blocked);
  const receiving = frames.splice(0).map(f => b.svc.receive(f.from, f.data));
  expect(receiving).toHaveLength(3);
  expect(b.delivered).toHaveLength(0);
  release(); await Promise.all(receiving);
  expect(b.delivered.map(m => m.data.n)).toEqual([0, 1, 2]);
  for (const msg of b.delivered) await b.svc.handle(msg.data.n === 2 ? 'other-sync' : 'example-sync', {
    op: 'reply', requestId: msg.requestId, data: { persisted: msg.data.n },
  });
  await flush();
  expect(await Promise.all(requests)).toEqual([0, 1, 2].map(n => ({ ok: true, data: { persisted: n } })));
});

it('rechecks device revocation after waiting for plugin startup and before delivery', async () => {
  const { a, b, frames, ready } = pair(); await ready();
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const loading = new Promise<void>(resolve => { release = resolve; });
  b.deliver.mockImplementation(async (_ghost, msg, valid) => {
    entered(); await loading;
    if (!valid()) return false;
    b.delivered.push(msg); return true;
  });
  const result = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} });
  await Promise.resolve(); await Promise.resolve();
  const frame = frames.shift()!;
  const receiving = b.svc.receive(frame.from, frame.data);
  await started; b.blocked.add('a'); release(); await receiving;
  expect(b.delivered).toHaveLength(0);
  a.svc.reset(); expect(await result).toMatchObject({ errorCode: 'SYNC_RESULT_UNKNOWN' });
});


it('keeps another peer flowing while a receive queue waits and discards queued frames on reset', async () => {
  const { a, b, frames, ready, flush, addPeer } = pair(); await ready();
  const c = addPeer('c');
  expect(await c.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} })).toMatchObject({ errorCode: 'SYNC_CONNECTING' });
  await flush();
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const loading = new Promise<void>(resolve => { release = resolve; });
  b.keys.prepare.mockImplementationOnce(() => { entered(); return loading; });
  const pending = [0, 1].map(n => a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { n } }));
  await Promise.resolve(); await Promise.resolve();
  const receiving = frames.splice(0).map(f => b.svc.receive(f.from, f.data));
  await started;
  const other = c.svc.handle('example-sync', { op: 'request', peer: 'b', data: { other: true } });
  await Promise.resolve(); await Promise.resolve(); await flush();
  expect(b.delivered.map(m => m.data)).toEqual([{ other: true }]);
  await b.svc.handle('example-sync', { op: 'reply', requestId: b.delivered[0].requestId, data: { persisted: true } });
  await flush(); expect(await other).toEqual({ ok: true, data: { persisted: true } });
  b.svc.reset(); b.svc.setActive(true); release(); await Promise.all(receiving);
  expect(b.delivered).toHaveLength(1);
  a.svc.reset();
  expect(await Promise.all(pending)).toEqual([0, 1].map(() => ({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' })));
});


it('reactivates under the new owner when account commit follows teardown', async () => {
  const { b } = pair();
  b.svc.reset(); b.setScope('owner-b'); b.svc.setActive(true);
  expect(await b.svc.handle('example-sync', { op: 'status' })).toMatchObject({ online: true });
});

it.each([4, 32])('counts incoming requests toward the combined %i request budget', async count => {
  const { a, b, ready, flush, addPeer } = pair(); await ready();
  const c = addPeer('c'); c.addPlugin('budget-0');
  expect(await c.svc.handle('budget-0', { op: 'request', peer: 'b', data: {} })).toMatchObject({ errorCode: 'SYNC_CONNECTING' });
  await flush();
  const requests: Array<Promise<unknown>> = [];
  for (let i = 0; i < count / 4; i++) {
    const id = `budget-${i}`; a.addPlugin(id); b.addPlugin(id);
    for (let n = 0; n < 4; n++) requests.push(a.svc.handle(id, { op: 'request', peer: 'b', data: { n } }));
  }
  await Promise.resolve(); await Promise.resolve(); await flush();
  expect(b.delivered).toHaveLength(count);
  const extra = c.svc.handle('budget-0', { op: 'request', peer: 'b', data: {} });
  await Promise.resolve(); await Promise.resolve(); await flush();
  expect(b.delivered).toHaveLength(count);
  const outbound = b.svc.handle(count === 4 ? 'budget-0' : 'example-sync', { op: 'request', peer: 'a', data: {} });
  expect(await extra).toEqual({ ok: false, errorCode: 'SYNC_BUSY' });
  await vi.advanceTimersByTimeAsync(30001);
  expect(await outbound).toMatchObject({ errorCode: 'SYNC_BUSY' });
  expect(await Promise.all(requests)).toEqual(Array.from({ length: count }, () => ({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' })));
});

it('preserves plugin-defined data even when it contains a busy error', async () => {
  const { a, b, ready, flush } = pair();
  await ready();
  const req = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} });
  await vi.advanceTimersByTimeAsync(0);
  await flush();
  const data = { error: 'SYNC_BUSY' };
  await b.svc.handle('example-sync', { op: 'reply', requestId: b.delivered[0].requestId, data });
  await flush();
  await expect(req).resolves.toEqual({ ok: true, data });
});

it('reports incoming sync failures by stage without logging exception text', async () => {
  const { a, b, ready, flush } = pair();
  await ready();
  b.keys.prepare.mockRejectedValueOnce(new Error('private fixture detail'));
  const req = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} });
  await vi.advanceTimersByTimeAsync(0);
  await flush();
  expect(b.delivered).toHaveLength(0);
  expect(b.log.warn.mock.calls).toEqual([['plugin-sync incoming frame dropped', {
    peer: 'a', kind: 'data', stage: 'key_prepare', reason: 'failed',
  }]]);
  a.svc.reset();
  await expect(req).resolves.toEqual({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
});

it('releases a timed-out startup so a later healthy plugin frame can proceed', async () => {
  const { a, b, frames, ready, flush } = pair(); await ready();
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const loading = new Promise<void>(resolve => { release = resolve; });
  b.deliver.mockImplementationOnce(async (_ghost, msg, valid) => {
    entered(); await loading;
    if (!valid()) return false;
    b.delivered.push(msg); return true;
  });
  const stuck = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { stuck: true } });
  await Promise.resolve(); await Promise.resolve();
  const first = frames.shift()!; let settled = false;
  const receiving = b.svc.receive(first.from, first.data).then(() => { settled = true; });
  await started; await vi.advanceTimersByTimeAsync(15000);
  const healthy = a.svc.handle('other-sync', { op: 'request', peer: 'b', data: { healthy: true } });
  await Promise.resolve(); await Promise.resolve();
  const second = frames.shift()!;
  const queued = b.svc.receive(second.from, second.data);
  await vi.advanceTimersByTimeAsync(15001);
  expect(settled).toBe(true);
  await receiving; await queued;
  expect(b.delivered.map(m => m.data)).toEqual([{ healthy: true }]);
  await b.svc.handle('other-sync', { op: 'reply', requestId: b.delivered[0].requestId, data: 'stored' });
  await flush(); expect(await healthy).toEqual({ ok: true, data: 'stored' });
  expect(await stuck).toMatchObject({ errorCode: 'SYNC_RESULT_UNKNOWN' });
  release(); await Promise.resolve(); await Promise.resolve();
  expect(b.delivered).toHaveLength(1);
});

it('rejects pre-replacement frames waiting for keys or behind another frame', async () => {
  const { a, b, frames, ready, flush } = pair(); await ready();
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const loading = new Promise<void>(resolve => { release = resolve; });
  b.keys.prepare.mockImplementationOnce(() => { entered(); return loading; });
  const requests = [0, 1].map(n => a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { n } }));
  await Promise.resolve(); await Promise.resolve();
  const receiving = frames.splice(0).map(f => b.svc.receive(f.from, f.data));
  await started; b.g.approval = { state: 'approved', revision: '2' };
  release(); await Promise.all(receiving);
  expect(b.delivered).toHaveLength(0);
  a.svc.reset(); a.svc.setActive(true); await Promise.all(requests);
  const fresh = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { fresh: true } });
  await Promise.resolve(); await Promise.resolve(); await flush();
  expect(b.delivered.map(m => m.data)).toEqual([{ fresh: true }]);
  a.svc.reset(); await fresh;
});

it('does not revive old inbound or outbound requests when peer access is restored', async () => {
  const { a, b, frames, ready, flush } = pair(); await ready();
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const loading = new Promise<void>(resolve => { release = resolve; });
  b.deliver.mockImplementationOnce(async (_ghost, msg, valid) => {
    entered(); await loading;
    if (!valid()) return false;
    b.delivered.push(msg); return true;
  });
  const request = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} });
  await Promise.resolve(); await Promise.resolve();
  const frame = frames.shift()!;
  const receiving = b.svc.receive(frame.from, frame.data);
  await started; b.blocked.add('a'); b.svc.invalidatePeer('a'); b.blocked.delete('a');
  release(); await receiving;
  expect(b.delivered).toHaveLength(0);
  a.svc.reset(); a.svc.setActive(true); await request;
  let releaseKeys!: () => void;
  a.keys.prepare.mockImplementationOnce(() => new Promise<void>(resolve => { releaseKeys = resolve; }));
  const oldGrant = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} });
  a.blocked.add('b'); a.svc.invalidatePeer('b'); a.blocked.delete('b'); releaseKeys();
  expect(await oldGrant).toMatchObject({ errorCode: 'SYNC_OFFLINE' });
  expect(frames).toHaveLength(0);
  const fresh = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { fresh: true } });
  await Promise.resolve(); await Promise.resolve(); await flush();
  expect(b.delivered.map(m => m.data)).toEqual([{ fresh: true }]);
  a.svc.invalidatePeer('b'); expect(await fresh).toMatchObject({ errorCode: 'SYNC_RESULT_UNKNOWN' });
});

it('denies new and queued frames for the entire plugin mutation, including rollback', async () => {
  const { a, b, frames, ready, flush } = pair(); await ready();
  let releaseKeys!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  b.keys.prepare.mockImplementationOnce(() => { entered(); return new Promise<void>(resolve => { releaseKeys = resolve; }); });
  const stale = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: 'stale' });
  await Promise.resolve(); await Promise.resolve();
  const frame = frames.shift()!;
  const receiving = b.svc.receive(frame.from, frame.data); await started;
  const release = b.svc.beginMutation('example-sync');
  const nested = b.svc.beginMutation('example-sync'); release();
  const during = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: 'during' });
  await Promise.resolve(); await Promise.resolve();
  const next = frames.shift()!;
  const queued = b.svc.receive(next.from, next.data);
  expect(await b.svc.handle('example-sync', { op: 'request', peer: 'a', data: {} }))
    .toMatchObject({ errorCode: 'SYNC_NOT_ALLOWED' });
  nested(); releaseKeys(); await receiving; await queued;
  expect(b.delivered).toHaveLength(0);
  a.svc.reset(); a.svc.setActive(true); await Promise.all([stale, during]);
  const fresh = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: 'fresh' });
  await Promise.resolve(); await Promise.resolve(); await flush();
  expect(b.delivered.map(m => m.data)).toEqual(['fresh']);
  a.svc.reset(); await fresh;
});

it('restores sync through a fresh authenticated challenge without restoring control access', async () => {
  const { a, b, ready, flush, frames } = pair(); await ready();
  b.blocked.add('a'); a.remoteBlocked.add('b'); a.access.invalidate('b');
  expect(await a.svc.handle('example-sync', { op: 'status' })).toMatchObject({ peers: [] });
  await flush();
  expect(a.access.allowed('b')).toBe(false);
  b.blocked.delete('a');
  await vi.advanceTimersByTimeAsync(30001);
  await a.svc.handle('example-sync', { op: 'status' });
  const probe = frames.shift()!;
  b.access.receive(probe.from, probe.data);
  const ack = frames.shift()!;
  a.access.invalidate('b'); a.access.receive('b', ack.data);
  expect(a.access.allowed('b')).toBe(false);
  await a.svc.handle('example-sync', { op: 'status' });
  const freshProbe = frames.shift()!;
  await vi.advanceTimersByTimeAsync(5001);
  b.access.receive(freshProbe.from, freshProbe.data);
  const freshAck = frames.shift()!;
  a.access.receive('unknown', freshAck.data);
  expect(a.access.allowed('b')).toBe(false);
  a.access.receive('b', freshAck.data);
  expect(a.remoteBlocked.has('b')).toBe(true);
  expect(await a.svc.handle('example-sync', { op: 'status' })).toMatchObject({ peers: [{ deviceId: 'b' }] });
  const request = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: 'restored' });
  await Promise.resolve(); await Promise.resolve(); await flush();
  expect(b.delivered.map(m => m.data)).toEqual(['restored']);
  await b.svc.handle('example-sync', { op: 'reply', requestId: b.delivered[0].requestId, data: 'stored' });
  await flush(); expect(await request).toEqual({ ok: true, data: 'stored' });
  a.access.reset(); a.access.receive('b', freshAck.data);
  expect(a.access.allowed('b')).toBe(false);
});

it('denies sync during revoke persistence and releases the temporary deny on failure', async () => {
  const { a, b, ready, flush, frames } = pair(); await ready();
  const release = b.access.beginRevocation('a');
  const secondRelease = b.access.beginRevocation('a'); release();
  expect(b.access.allowed('a')).toBe(false);
  const request = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: 'during-write' });
  await Promise.resolve(); await Promise.resolve(); await flush();
  expect(b.delivered).toHaveLength(0);
  a.remoteBlocked.add('b'); a.access.invalidate('b');
  await a.svc.handle('example-sync', { op: 'status' }); await flush();
  expect(a.access.allowed('b')).toBe(false); expect(frames).toHaveLength(0);
  secondRelease();
  expect(b.access.allowed('a')).toBe(true);
  a.svc.reset(); a.svc.setActive(true); await request;
  await vi.advanceTimersByTimeAsync(30001);
  await a.svc.handle('example-sync', { op: 'status' }); await flush();
  const fresh = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: 'after-rollback' });
  await Promise.resolve(); await Promise.resolve(); await flush();
  expect(b.delivered.map(m => m.data)).toEqual(['after-rollback']);
  a.svc.reset(); await fresh;
  const committed = b.access.beginRevocation('a'); b.blocked.add('a'); committed();
  expect(b.access.allowed('a')).toBe(false);
});

it('only a confirmed schedule-enabled sync plugin can request its own account role', async () => {
  const handle = vi.fn(async () => ({ ok: true, selected: false }));
  const { a } = pair(handle);
  const request = { op: 'selectAutomationHost', key: 'public/someone-else', revision: 0, useThisDevice: true };
  expect(await a.svc.handle('example-sync', request)).toMatchObject({ errorCode: 'UNSUPPORTED_CAPABILITY' });
  a.g.manifest.agent = { schedule: true };
  expect(await a.svc.handle('example-sync', request)).toMatchObject({ ok: true });
  expect(handle).toHaveBeenCalledWith(a.g, 'public/example-sync', { revision: 0, useThisDevice: true }, expect.any(Function));
  expect(await a.svc.handle('example-sync', { ...request, revision: -1 })).toMatchObject({ errorCode: 'INVALID_PARAMS' });
  expect(handle).toHaveBeenCalledTimes(1);
});

it.each(['script', 'node'])('allows a resident %s sync plugin to read, switch and clear its host', async (runtime) => {
  const handle = vi.fn(async () => ({ ok: true, selected: true, isPrimary: false, deviceId: 'b', deviceName: 'b', revision: 2 }));
  const { a } = pair(handle);
  if (runtime === 'script') a.g.manifest.launch = 'resident';
  else a.g.manifest.node = { entry: 'node.cjs', protocol: 'json-rpc-stdio', lifecycle: 'resident' };
  expect(await a.svc.handle('example-sync', { op: 'automationHost' })).toMatchObject({ ok: true });
  expect(await a.svc.handle('example-sync', { op: 'selectAutomationHost', revision: 1, useThisDevice: false, targetDeviceId: 'b' }))
    .toMatchObject({ ok: true, deviceId: 'b' });
  expect(handle).toHaveBeenLastCalledWith(
    a.g,
    'public/example-sync',
    { revision: 1, useThisDevice: false, targetDeviceId: 'b', targetDeviceName: 'b' },
    expect.any(Function),
  );
  expect(await a.svc.handle('example-sync', { op: 'selectAutomationHost', revision: 2, useThisDevice: false, clearAnyDevice: true }))
    .toMatchObject({ ok: true });
  expect(handle).toHaveBeenLastCalledWith(
    a.g,
    'public/example-sync',
    { revision: 2, useThisDevice: false, clearAnyDevice: true },
    expect.any(Function),
  );
  expect(await a.svc.handle('example-sync', { op: 'selectAutomationHost', revision: 1, useThisDevice: true, targetDeviceId: 'b' }))
    .toMatchObject({ errorCode: 'INVALID_PARAMS' });
  expect(await a.svc.handle('example-sync', { op: 'selectAutomationHost', revision: 1, useThisDevice: false, targetDeviceId: 'b', clearAnyDevice: true }))
    .toMatchObject({ errorCode: 'INVALID_PARAMS' });
  expect(await a.svc.handle('example-sync', { op: 'selectAutomationHost', revision: 1, useThisDevice: false, targetDeviceId: '工作电脑 😀' }))
    .toMatchObject({ ok: true });
  expect(handle).toHaveBeenLastCalledWith(a.g, 'public/example-sync',
    { revision: 1, useThisDevice: false, targetDeviceId: '工作电脑 😀', targetDeviceName: null }, expect.any(Function));
  for (const targetDeviceId of ['', 'a\0b', '\uD800', 'a'.repeat(129)]) {
    expect(await a.svc.handle('example-sync', { op: 'selectAutomationHost', revision: 1, useThisDevice: false, targetDeviceId }))
      .toMatchObject({ errorCode: 'INVALID_PARAMS' });
  }
});

it('keeps automationHost polling isolated from bidirectional sync data traffic', async () => {
  let resolveHost!: (value: unknown) => void;
  const hostReq = vi.fn(() => new Promise(resolve => { resolveHost = resolve; }));
  const { a, b, ready, flush } = pair(hostReq);
  await ready();
  b.g.manifest.agent = { schedule: true };
  const hostPending = b.svc.handle('example-sync', { op: 'automationHost' });
  const aToB = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: 'from-a' });
  const bToA = b.svc.handle('example-sync', { op: 'request', peer: 'a', data: 'from-b' });
  await Promise.resolve(); await Promise.resolve(); await flush();
  expect(b.delivered.map(m => m.data)).toEqual(['from-a']);
  expect(a.delivered.map(m => m.data)).toEqual(['from-b']);
  await b.svc.handle('example-sync', { op: 'reply', requestId: b.delivered[0].requestId, data: 'ack-a' });
  await a.svc.handle('example-sync', { op: 'reply', requestId: a.delivered[0].requestId, data: 'ack-b' });
  await flush();
  expect(await aToB).toEqual({ ok: true, data: 'ack-a' });
  expect(await bToA).toEqual({ ok: true, data: 'ack-b' });
  resolveHost({ ok: true, revision: 1, selected: true, isPrimary: false, localSchedule: 'none' });
  expect(await hostPending).toMatchObject({ ok: true, revision: 1 });
});

it('surfaces SYNC_KEY_MISMATCH fast when a peer presents a different public key after TOFU pin', async () => {
  const { a, b, ready, flush } = pair();
  await ready();
  const rotated = generateDeviceSyncIdentity();
  await a.svc.receive('b', { version: 1, kind: 'key', publicKey: rotated.publicKey });
  expect(await a.svc.handle('example-sync', { op: 'request', peer: 'b', data: 'hello' }))
    .toMatchObject({ ok: false, errorCode: 'SYNC_KEY_MISMATCH' });
  a.svc.invalidatePeer('b');
  const req = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: 'after-reset' });
  await Promise.resolve(); await Promise.resolve(); await flush();
  expect(b.delivered.map(m => m.data)).toEqual(['after-reset']);
  a.svc.reset();
  expect(await req).toMatchObject({ errorCode: 'SYNC_RESULT_UNKNOWN' });
});

it.each(['reset', 'revoke', 'deadline'] as const)('ignores a late pin rejection after %s', async (end) => {
  const { a, b, ready, flush } = pair();
  await ready();
  let rejectPin!: (error: Error) => void;
  let started!: () => void;
  const pinStarted = new Promise<void>(resolve => { started = resolve; });
  a.keys.pinPeerPublicKey.mockImplementationOnce(() => new Promise((_, reject) => {
    rejectPin = reject;
    started();
  }));
  const stale = a.svc.receive('b', { version: 1, kind: 'key', publicKey: generateDeviceSyncIdentity().publicKey });
  await pinStarted;
  if (end === 'reset') { a.svc.reset(); a.svc.setActive(true); }
  if (end === 'revoke') a.svc.invalidatePeer('b');
  if (end === 'deadline') await vi.advanceTimersByTimeAsync(30001);
  rejectPin(new Error('pin'));
  await stale;
  const req = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: 'fresh' });
  await vi.advanceTimersByTimeAsync(0);
  await flush();
  expect(b.delivered.map(m => m.data)).toEqual(['fresh']);
  a.svc.reset();
  await expect(req).resolves.toEqual({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
});

it('does not let an old successful pin clear a mismatch reported after reset', async () => {
  const { a, b, ready } = pair();
  await ready();
  let finishPin!: (isNew: boolean) => void;
  let started!: () => void;
  const pinStarted = new Promise<void>(resolve => { started = resolve; });
  a.keys.pinPeerPublicKey.mockImplementationOnce(() => new Promise(resolve => {
    finishPin = resolve;
    started();
  }));
  const stale = a.svc.receive('b', { version: 1, kind: 'key', publicKey: b.keys.getIdentity().publicKey });
  await pinStarted;
  a.svc.reset();
  a.svc.setActive(true);
  await a.svc.receive('b', { version: 1, kind: 'key', publicKey: generateDeviceSyncIdentity().publicKey });
  finishPin(false);
  await stale;
  await expect(a.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} }))
    .resolves.toEqual({ ok: false, errorCode: 'SYNC_KEY_MISMATCH' });
});

it('backs off exponentially after consecutive timeouts per (instance, peer) and clears on reply', async () => {
  const { a, b, frames, flush, ready, addPeer } = pair();
  const c = addPeer('c');
  await ready();
  expect(await a.svc.handle('example-sync', { op: 'request', peer: 'c', data: {} }))
    .toMatchObject({ errorCode: 'SYNC_CONNECTING' });
  await flush();

  const first = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { seq: 1 } });
  await vi.advanceTimersByTimeAsync(30_001);
  expect(await first).toEqual({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
  expect(a.log.warn).toHaveBeenCalledTimes(1);

  const second = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { seq: 2 } });
  await vi.advanceTimersByTimeAsync(30_001);
  expect(await second).toEqual({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
  expect(a.log.warn).toHaveBeenCalledTimes(2);
  expect(a.log.warn).toHaveBeenLastCalledWith(
    'plugin-sync request timed out',
    expect.objectContaining({ consecutiveTimeouts: 2, backoffMs: 30_000 }),
  );

  frames.length = 0;
  expect(await a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { seq: 3 } }))
    .toEqual({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
  expect(frames).toHaveLength(0);
  expect(a.log.warn).toHaveBeenCalledTimes(2);

  const otherPlugin = a.svc.handle('other-sync', { op: 'request', peer: 'b', data: { seq: 1 } });
  await vi.advanceTimersByTimeAsync(0);
  expect(frames).toHaveLength(1);
  await flush();
  await b.svc.handle('other-sync', { op: 'reply', requestId: b.delivered.at(-1)!.requestId, data: { ok: 'other' } });
  await flush();
  expect(await otherPlugin).toEqual({ ok: true, data: { ok: 'other' } });

  const otherPeer = a.svc.handle('example-sync', { op: 'request', peer: 'c', data: { seq: 1 } });
  await vi.advanceTimersByTimeAsync(0);
  await flush();
  await c.svc.handle('example-sync', { op: 'reply', requestId: c.delivered.at(-1)!.requestId, data: { ok: 'peer-c' } });
  await flush();
  expect(await otherPeer).toEqual({ ok: true, data: { ok: 'peer-c' } });

  await vi.advanceTimersByTimeAsync(30_001);
  const probeTimeout = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { seq: 4 } });
  await vi.advanceTimersByTimeAsync(30_001);
  expect(await probeTimeout).toEqual({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
  expect(a.log.warn).toHaveBeenLastCalledWith(
    'plugin-sync request timed out',
    expect.objectContaining({ consecutiveTimeouts: 3, backoffMs: 60_000 }),
  );

  frames.length = 0;
  await vi.advanceTimersByTimeAsync(45_000);
  expect(await a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { seq: 5 } }))
    .toEqual({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
  expect(frames).toHaveLength(0);

  await vi.advanceTimersByTimeAsync(15_001);
  const recovered = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { seq: 6 } });
  await vi.advanceTimersByTimeAsync(0);
  await flush();
  await b.svc.handle('example-sync', { op: 'reply', requestId: b.delivered.at(-1)!.requestId, data: { alive: true } });
  await flush();
  expect(await recovered).toEqual({ ok: true, data: { alive: true } });

  const postRecoveryTimeout = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { seq: 7 } });
  await vi.advanceTimersByTimeAsync(30_001);
  expect(await postRecoveryTimeout).toEqual({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
  expect(a.log.warn).toHaveBeenLastCalledWith(
    'plugin-sync request timed out',
    expect.objectContaining({ consecutiveTimeouts: 1 }),
  );
});

it('clears timeout backoff on incoming plugin request, invalidatePeer, invalidate, and reset', async () => {
  const { a, b, frames, flush, ready } = pair();
  await ready();

  const triggerBackoff = async () => {
    for (let i = 0; i < 2; i++) {
      const req = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { i } });
      await vi.advanceTimersByTimeAsync(30_001);
      expect(await req).toEqual({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
    }
    frames.length = 0;
    expect(await a.svc.handle('example-sync', { op: 'request', peer: 'b', data: {} }))
      .toEqual({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
    expect(frames).toHaveLength(0);
  };

  await triggerBackoff();
  const inbound = b.svc.handle('example-sync', { op: 'request', peer: 'a', data: { ping: true } });
  await vi.advanceTimersByTimeAsync(0);
  await flush();
  await a.svc.handle('example-sync', { op: 'reply', requestId: a.delivered.at(-1)!.requestId, data: { pong: true } });
  await flush();
  expect(await inbound).toEqual({ ok: true, data: { pong: true } });

  const afterInbound = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { ok: 1 } });
  await vi.advanceTimersByTimeAsync(0);
  expect(frames).toHaveLength(1);
  await flush();
  await b.svc.handle('example-sync', { op: 'reply', requestId: b.delivered.at(-1)!.requestId, data: { ok: 1 } });
  await flush();
  expect(await afterInbound).toEqual({ ok: true, data: { ok: 1 } });

  await triggerBackoff();
  a.svc.invalidatePeer('b');
  const afterPeerInvalidate = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { ok: 2 } });
  await vi.advanceTimersByTimeAsync(0);
  expect(frames).toHaveLength(1);
  a.svc.invalidate('example-sync');
  expect(await afterPeerInvalidate).toEqual({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });

  await triggerBackoff();
  a.svc.invalidate('example-sync');
  const afterInstanceInvalidate = a.svc.handle('example-sync', { op: 'request', peer: 'b', data: { ok: 3 } });
  await vi.advanceTimersByTimeAsync(0);
  expect(frames).toHaveLength(1);
  a.svc.reset();
  expect(await afterInstanceInvalidate).toEqual({ ok: false, errorCode: 'SYNC_RESULT_UNKNOWN' });
});
