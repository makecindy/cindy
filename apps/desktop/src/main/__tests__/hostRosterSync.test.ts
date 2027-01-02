import { bindRosterCallback } from '../cindy-brain/__tests__/rosterCallbackFixture.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { bindDelegatedMigrationAttachmentAuth, shouldResetMigrationAttachment } from '../delegatedHostAuth.js';
import { createHostClient } from '../host-delegation.js';
import { createHostRosterSync } from '../host-roster-sync.js';
import { ownerScopedPath } from '../dataOwnerPath.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-roster-'));
  roots.push(root);
  let owner = { dataOwnerId: 'one', ownerGeneration: 4 };
  let time = 0;
  const scheduled: Array<{ run(): void; ms: number }> = [];
  const capability = vi.fn(async () => ({ capabilities: ['ghosts-roster-sync'] }));
  const post = vi.fn(async (_body: unknown): Promise<unknown> => ({ applied: true }));
  const client = { request: (route: string, body?: unknown) => route === '/control/attachment' ? capability() : post(body) };
  const warn = vi.fn();
  const ports = { root, owner: () => owner, pending: () => false, now: () => time, warn, client,
    schedule: (run: () => void, ms: number) => {
      const item = { run, ms };
      scheduled.push(item);
      return () => { const i = scheduled.indexOf(item); if (i >= 0) scheduled.splice(i, 1); };
    } };
  const sync = createHostRosterSync(ports);
  const marker = (id = owner.dataOwnerId) => {
    const file = ownerScopedPath(root, id, 'host-roster-dirty.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  };
  return { sync, ports, capability, post, client, scheduled, marker, warn, change: (id = 'first') => sync.changed('update', [id], owner.dataOwnerId),
    move: (id: string, generation: number) => owner = { dataOwnerId: id, ownerGeneration: generation },
    advance: (ms: number) => { time += ms; } };
}

it('coalesces commits, keeps an overlapping commit durable through the older acknowledgement, and drains it', async () => {
  const f = fixture();
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  f.post.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  f.change('a'); f.change('b');
  await nextTurn();
  expect(f.post).toHaveBeenCalledTimes(1);
  expect(f.post).toHaveBeenCalledWith({ ownerId: 'one', ownerGeneration: 4, reason: 'update', instanceIds: ['a', 'b'] });
  f.change('c');
  first.resolve({ applied: true });
  await nextTurn();
  expect(f.marker()?.ids).toEqual(['a', 'b', 'c']);
  expect(f.post).toHaveBeenCalledTimes(2);
  second.resolve({ applied: true });
  await nextTurn();
  expect(f.marker()).toBeNull();
});

it.each([202, 403, 409])('keeps a %i response until a reattachment with the current instance and generation', async status => {
  const f = fixture();
  if (status === 202) f.post.mockResolvedValueOnce({ deferred: true });
  else f.post.mockRejectedValueOnce(Object.assign(new Error('refused'), { status }));
  f.change();
  await nextTurn();
  expect(f.marker()?.dataOwnerId).toBe('one');
  expect(f.scheduled).toHaveLength(0);
  const replacement = { request: vi.fn(f.client.request) };
  const signal = new AbortController().signal;
  const replay = f.sync.beginAttach(replacement, signal);
  replay(f.move('one', 1));
  await nextTurn();
  expect(replacement.request).toHaveBeenCalledWith('/api/ghosts/roster-changed',
    { ownerId: 'one', ownerGeneration: 1, reason: 'reattach', instanceIds: ['first'] }, expect.anything());
  expect(f.marker()).toBeNull();
  f.sync.beginAttach(replacement, signal)(f.ports.owner());
  await nextTurn();
  expect(f.post).toHaveBeenCalledTimes(2);
});

it('drops the previous account marker on account change and recovers the new account’s saved marker after Desktop restarts', async () => {
  const f = fixture();
  f.capability.mockResolvedValueOnce({ capabilities: [] });
  f.change();
  f.sync.changed('install', ['new'], 'two');
  await nextTurn();
  const fresh = createHostRosterSync(f.ports);
  const replay = fresh.beginAttach(f.client, new AbortController().signal);
  replay(f.move('two', 5));
  await nextTurn();
  expect(f.post.mock.calls).toEqual([[{ ownerId: 'two', ownerGeneration: 5, instanceIds: ['new'], reason: 'reattach' }]]);
  expect(f.marker('one')).toBeNull();
  expect(f.marker('two')).toBeNull();
});

it('rechecks unknown capabilities after cooldown and reuses a confirmed absence until the next connection', async () => {
  const f = fixture();
  f.capability.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ capabilities: [] });
  f.change(); await nextTurn();
  f.change(); await nextTurn();
  expect(f.capability).toHaveBeenCalledTimes(1);
  f.advance(30_000);
  f.change(); await nextTurn();
  f.advance(60_000);
  f.change(); await nextTurn();
  expect(f.capability).toHaveBeenCalledTimes(2);
  expect(f.post).not.toHaveBeenCalled();
  f.sync.beginAttach(f.client, new AbortController().signal)(f.ports.owner());
  await nextTurn();
  expect(f.post).toHaveBeenCalledOnce();
  expect(f.marker()).toBeNull();
});

it.each([undefined, 503])('limits retries for transport failure %s', async status => {
  const f = fixture();
  f.post.mockRejectedValue(Object.assign(new Error('unavailable'), { status }));
  f.change(); await nextTurn();
  for (const delay of [1000, 5000, 30000]) {
    expect(f.scheduled.map(s => s.ms)).toEqual([delay]);
    f.scheduled.shift()!.run();
    await nextTurn();
  }
  expect(f.scheduled).toHaveLength(0);
  expect(f.post).toHaveBeenCalledTimes(4);
  expect(f.marker()?.ids).toEqual(['first']);
});


it('reconnects the real event callback to the new instance and replays after applying its auth stamp', async () => {
  const f = fixture();
  f.post.mockResolvedValueOnce({ deferred: true });
  f.change();
  await nextTurn();
  const auth = { dataOwnerId: 'one', ownerGeneration: 0 };
  const replacement = { request: vi.fn((route: string, body?: unknown) => route === '/api/auth/state'
    ? Promise.resolve(auth) : f.client.request(route, body)) };
  const applyAuth = vi.fn(() => f.move('one', 0));
  const attachRoster = vi.fn<(stamp: typeof auth) => void>();
  const invalidateIpcProxy = vi.fn();
  const resetHostAppearanceProjection = vi.fn();
  const replayPinnedMode = vi.fn(async () => {});
  const replayTerminal = vi.fn(async () => {});
  const rosterSync = {
    beginAttach(...args: Parameters<typeof f.sync.beginAttach>) {
      attachRoster.mockImplementation(f.sync.beginAttach(...args));
      return attachRoster;
    },
  };
  const callback = bindRosterCallback(new URL('../bootstrap-electron.ts', import.meta.url), 'beforeEvents', {
    sidebarHostAttachment: undefined,
    confirmedMigrationClient: undefined, migrationConfirmations: { emit: vi.fn() },
    bindDelegatedMigrationAttachmentAuth, connectedInstance: 'original', migrationAttachment: new AbortController(),
    shouldResetMigrationAttachment, resetHostAppearanceProjection,
    ipcProxy: { invalidate: invalidateIpcProxy }, delegation: { instanceId: 'original' }, hostClient: f.client,
    createHostClient: () => replacement, rosterSync, projectWindowOwnerStamp: f.ports.owner,
    matchesHostIpcOwnerStamp: () => false, applyHostAuthStateImpl: applyAuth,
    pinnedCardMode: { replay: replayPinnedMode }, hostTerminalLifecycle: { replay: replayTerminal },
  });
  await callback(new AbortController().signal, 'replacement');
  await nextTurn();
  expect(resetHostAppearanceProjection).toHaveBeenCalledOnce();
  expect(resetHostAppearanceProjection).toHaveBeenCalledBefore(invalidateIpcProxy);
  expect(resetHostAppearanceProjection).toHaveBeenCalledBefore(applyAuth);
  expect(resetHostAppearanceProjection).toHaveBeenCalledBefore(attachRoster);
  expect(attachRoster).toHaveBeenCalledWith(auth);
  expect(applyAuth).toHaveBeenCalledBefore(attachRoster);
  expect(attachRoster).toHaveBeenCalledBefore(replayPinnedMode);
  expect(replayPinnedMode).toHaveBeenCalledBefore(replayTerminal);
  expect(replacement.request).toHaveBeenCalledWith('/api/ghosts/roster-changed', {
    ownerId: 'one', ownerGeneration: 0, reason: 'reattach', instanceIds: ['first'],
  }, expect.anything());
  expect(f.marker()).toBeNull();
});

it('keeps the appearance projection when reconnecting to the same Host instance', async () => {
  const f = fixture();
  const auth = { dataOwnerId: 'one', ownerGeneration: 4 };
  const client = { request: vi.fn((route: string, body?: unknown) => route === '/api/auth/state'
    ? Promise.resolve(auth) : f.client.request(route, body)) };
  const resetHostAppearanceProjection = vi.fn();
  const invalidateIpcProxy = vi.fn();
  const applyAuth = vi.fn();
  const attachRoster = vi.fn();
  const callback = bindRosterCallback(new URL('../bootstrap-electron.ts', import.meta.url), 'beforeEvents', {
    sidebarHostAttachment: undefined,
    confirmedMigrationClient: undefined, migrationConfirmations: { emit: vi.fn() },
    bindDelegatedMigrationAttachmentAuth, connectedInstance: 'original', migrationAttachment: new AbortController(),
    shouldResetMigrationAttachment, resetHostAppearanceProjection,
    ipcProxy: { invalidate: invalidateIpcProxy }, delegation: { instanceId: 'original' }, hostClient: client,
    createHostClient: () => client, rosterSync: { beginAttach: () => attachRoster },
    projectWindowOwnerStamp: f.ports.owner, matchesHostIpcOwnerStamp: () => true,
    applyHostAuthStateImpl: applyAuth, ghostsSync: null, ghostMirrors: null,
    pinnedCardMode: { replay: vi.fn(async () => {}) }, hostTerminalLifecycle: { replay: vi.fn(async () => {}) },
  });
  await callback(new AbortController().signal, 'original');
  expect(resetHostAppearanceProjection).not.toHaveBeenCalled();
  expect(invalidateIpcProxy).toHaveBeenCalledOnce();
  expect(applyAuth).toHaveBeenCalledOnce();
  expect(attachRoster).toHaveBeenCalledWith(auth);
});

it.each(['during', 'after'])('replays a saved change when the capability is confirmed %s a failed probe', async when => {
  const f = fixture();
  const probe = Promise.withResolvers<{ capabilities: string[] }>();
  f.capability.mockReturnValueOnce(probe.promise);
  f.change();
  await nextTurn();
  if (when === 'during') await f.sync.readStartupCapabilities();
  probe.reject(new Error('interrupted'));
  await nextTurn();
  if (when === 'after') await f.sync.readStartupCapabilities();
  await nextTurn();
  expect(f.post).toHaveBeenCalledOnce();
  expect(f.marker()).toBeNull();
});

it('recovers a backup-only marker and cannot replay an older backup after acknowledgement', async () => {
  const f = fixture();
  f.capability.mockResolvedValueOnce({ capabilities: [] });
  f.change();
  await nextTurn();
  const file = ownerScopedPath(f.ports.root, 'one', 'host-roster-dirty.json');
  fs.renameSync(file, file + '.bak');
  const ack = Promise.withResolvers<unknown>();
  f.post.mockReturnValueOnce(ack.promise);
  const attach = () => createHostRosterSync(f.ports).beginAttach(f.client, new AbortController().signal)(f.ports.owner());
  attach();
  await nextTurn();
  expect(f.post).toHaveBeenCalledOnce();
  fs.copyFileSync(file, file + '.bak');
  ack.resolve({ applied: true });
  await nextTurn();
  attach();
  await nextTurn();
  expect(f.post).toHaveBeenCalledOnce();
  expect(f.marker()).toBeNull();
  expect(fs.existsSync(file + '.bak')).toBe(false);
});

it('automatically retries a notification deferred by an active installation', async () => {
  const f = fixture();
  f.post.mockResolvedValueOnce({ deferred: true, updating: true });
  f.change();
  await nextTurn();
  expect(f.marker()?.ids).toEqual(['first']);
  expect(f.scheduled.map(s => s.ms)).toEqual([5000]);
  f.scheduled.shift()!.run();
  await nextTurn();
  expect(f.post).toHaveBeenCalledTimes(2);
  expect(f.marker()).toBeNull();
});

it.each(['discovered', 'pinned', 'replaced'])('delivers a late capability reply only to the attached Host (%s)', async mode => {
  const f = fixture();
  const startupId = mode === 'replaced' ? 'old-host' : 'active-host';
  const opened = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const posts: unknown[] = [];
  let probes = 0;
  const owner = f.ports.owner();
  const server = http.createServer(async (req, res) => {
    if (req.url === '/control/attachment' && ++probes === 1) {
      opened.resolve();
      await release.promise;
      res.end(JSON.stringify({ protocol: 1, instanceId: startupId, capabilities: ['ghosts-roster-sync'] }));
    } else if (req.url === '/control/attachment') {
      res.writeHead(503).end();
    } else if (req.url === '/api/auth/state') {
      res.end(JSON.stringify(owner));
    } else if (req.url === '/api/ghosts/roster-changed') {
      posts.push(req.headers['x-cindy-host-instance']);
      res.end(JSON.stringify({ applied: true }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const delegation = { baseUrl: 'http://127.0.0.1:' + port, token: 'fixture',
      instanceId: mode === 'pinned' ? 'active-host' : undefined };
    const client = createHostClient(delegation);
    const eventClient = mode === 'pinned' ? client : createHostClient({ ...delegation, instanceId: 'active-host' });
    const request = vi.spyOn(eventClient, 'request');
    const sync = createHostRosterSync({ ...f.ports, client });
    const startup = sync.readStartupCapabilities();
    await opened.promise;
    const resetHostAppearanceProjection = vi.fn();
    const beforeEvents = bindRosterCallback(new URL('../bootstrap-electron.ts', import.meta.url), 'beforeEvents', {
      sidebarHostAttachment: undefined,
      confirmedMigrationClient: undefined, migrationConfirmations: { emit: vi.fn() },
      bindDelegatedMigrationAttachmentAuth, connectedInstance: delegation.instanceId,
      migrationAttachment: new AbortController(), shouldResetMigrationAttachment, resetHostAppearanceProjection,
      ipcProxy: { invalidate() {} }, delegation, hostClient: client, createHostClient: () => eventClient,
      rosterSync: sync, projectWindowOwnerStamp: f.ports.owner, matchesHostIpcOwnerStamp: () => true,
      applyHostAuthStateImpl: () => {}, ghostsSync: null, ghostMirrors: null, hostTerminalLifecycle: { replay() {} },
      pinnedCardMode: { replay: vi.fn(async () => {}) },
    });
    const attach = beforeEvents(new AbortController().signal, 'active-host');
    sync.changed('install', ['example'], owner.dataOwnerId);
    await attach;
    expect(resetHostAppearanceProjection).not.toHaveBeenCalled();
    const probe = request.mock.calls.findLastIndex(([route]) => route === '/control/attachment');
    expect(probe).toBeGreaterThanOrEqual(0);
    await expect(request.mock.results[probe]!.value).rejects.toThrow('503');
    await nextTurn();
    expect(f.marker()?.ids).toEqual(['example']);
    expect(posts).toEqual([]);
    release.resolve();
    await startup;
    await nextTurn();
    const sends = request.mock.calls.flatMap(([route], i) =>
      route === '/api/ghosts/roster-changed' ? [request.mock.results[i]!.value] : []);
    expect(sends).toHaveLength(mode === 'replaced' ? 0 : 1);
    await Promise.all(sends);
    await nextTurn();
    expect(posts).toEqual(mode === 'replaced' ? [] : ['active-host']);
    expect(f.marker()?.ids ?? null).toEqual(mode === 'replaced' ? ['example'] : null);
    expect(f.scheduled).toHaveLength(0);
  } finally {
    release.resolve();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
