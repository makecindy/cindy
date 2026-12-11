import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import {
  COMPANION_CLOUD_CAPS_CHANNEL, COMPANION_CLOUD_MERGE_CHANNEL, COMPANION_CLOUD_MERGE_LEDGER_CHANNEL,
} from '@cindy/device-link';
import { registerCompanionCloudControl } from '../../../desktop/src/main/companion-cloud/control.js';
import { COMPANION_MEMORY_PREFIX } from '../../../desktop/src/main/companion-cloud/uploader.js';
import { createIsolatedCompanionMergeStore, type MergeCoordinationIntent } from './companion-merge-local.js';
import {
  createCompanionMergeCoordinator, createCompanionMergePeer, registerCompanionMergeLedgerControl,
} from './companionMergeCoordinatorCore.js';

const intent = {
  intentId: 'explicit-action', homeDeviceId: 'retained-device',
  keep: { actorId: 'keep', installationId: 'install-keep', sessionId: 'keep-session' },
  sources: ['a', 'b', 'c'].map(actorId => ({ actorId, installationId: 'install-' + actorId })),
} satisfies MergeCoordinationIntent;
const request = { ...intent, operationId: 'persisted-operation' };

async function fixture(t: TestContext, waitForSettlementRetry?: (delayMs: number) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-merge-coordinator-'));
  const scope = { ownerId: 'owner-a', ownerGeneration: 1, databaseIdentity: {}, holdGeneration: 1 };
  let held = false;
  let authorized = true;
  let delayedPatch: (() => Promise<void>) | undefined;
  let lostPatch: string | undefined;
  let lostResponse = false;
  let requesterCaps: unknown = { companionCloud: 5, companionCloudMergeLedger: 1 };
  let capsOffline = false;
  let capsFailure = false;
  let beforePatch: ((id: string) => void) | undefined;
  let afterArchive: (() => Promise<void>) | undefined;
  const sourceVersions = new Map<string, number>();
  const memory = new Map<string, string>();
  let conflictingMemory = false;
  let interruptedFlush: string | undefined;
  const handles = new Set<Database.Database>();
  const roster = new Map(['keep', 'a', 'b', 'c'].map(id => [id, {
    id, externalId: 'bot-' + id, name: id,
    installationId: 'install-' + id, homeDeviceId: id === 'keep' ? intent.homeDeviceId : `home-${id}`, disabled: false,
  }]));
  const calls: string[] = [];
  const patches: Array<{ route: string; body: unknown }> = [];
  const actorReads: string[] = [];
  const marks: Record<string, number> = { a: 1, b: 1, c: 1 };
  const requests: string[] = [];
  function assertWritable() {
    if (held) throw new Error('PROFILE_HELD');
    if (!authorized) throw new Error('REVOKED');
  }
  function open(side: 'caller' | 'executor', readonly = false) {
    const database = new Database(path.join(root, side + '.sqlite'), { timeout: 0, readonly });
    handles.add(database);
    const ledger = createIsolatedCompanionMergeStore({ database, readScope: () => scope, assertWritable, waitForSettlementRetry });
    if (!readonly) ledger.initialize();
    return { ledger, database };
  }
  let executor = open('executor');
  let caller = open('caller');
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const registration = { handle(channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) { handlers.set(channel, handler); } };
  registerCompanionCloudControl(registration, {
    caps: () => requesterCaps as { companionCloud: number },
    control: () => ({
      transferTargets: async () => [], transfer: async () => ({ ok: true }), flushHere: async () => ({ ok: true }),
      async mergeCindyHere() { calls.push('old-merge'); return { ok: false, code: 'FAILED' }; },
    }),
  });

  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const route = req.url ?? '';
      const input = [];
      for await (const chunk of req) input.push(chunk);
      const rawBody = Buffer.concat(input).toString();
      const body = rawBody ? JSON.parse(rawBody) : undefined;
      if (route.startsWith('/device/')) {
        const channel = decodeURIComponent(route.slice('/device/'.length));
        requests.push(channel === COMPANION_CLOUD_MERGE_LEDGER_CHANNEL ? body[0].action : channel);
        const handler = handlers.get(channel);
        if (!handler) { res.writeHead(404).end(); return; }
        const answer = await handler('authorized-peer', ...body);
        if (lostResponse && channel === COMPANION_CLOUD_MERGE_LEDGER_CHANNEL && body[0].action === 'start') {
          res.destroy(); return;
        }
        res.end(JSON.stringify(answer));
      } else if (route.startsWith('/actors/') && req.method === 'PATCH') {
        const id = route.slice('/actors/'.length);
        const actor = roster.get(id)!;
        patches.push({ route, body });
        calls.push('patch:' + id);
        actor.disabled = body.disabled;
        if (id === lostPatch) { res.destroy(); return; }
        res.end('{}');
      } else if (route.startsWith('/actors/')) {
        const id = route.slice('/actors/'.length);
        actorReads.push(id);
        res.end(JSON.stringify(roster.get(id) ?? null));
      } else if (route.startsWith('/preferences/')) {
        const actor = roster.get(route.slice('/preferences/'.length));
        if (!actor) { res.writeHead(404).end(); return; }
        calls.push('mark:' + actor.id);
        res.end(JSON.stringify([{ key: 'profile', value: null, revision: marks[actor.id] ?? 1 },
          ...(conflictingMemory ? [{ key: COMPANION_MEMORY_PREFIX + 'facts.md', value: { content: actor.name }, revision: 1 }] : [])]));
      } else if (route.includes('/messages')) {
        res.end('[]');
      } else {
        res.writeHead(500).end();
      }
    } catch {
      res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let draining: Promise<void> | undefined;
  function drain() {
    return draining ??= (async () => {
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
      for (const handle of handles) if (handle.open) handle.close();
      await fs.promises.rm(root, { recursive: true, force: true });
    })();
  }
  t.after(drain);
  async function api<T>(route: string, method = 'GET', body?: unknown, actor?: string, beforeDispatch?: () => void): Promise<T> {
    beforeDispatch?.();
    const response = await fetch(url + (actor && route === '/preferences' ? `${route}/${actor}` : route),
      { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) throw Object.assign(new Error('HTTP_FAILED'), { status: response.status });
    return response.json() as Promise<T>;
  }
  const readCopy = async (actor: string) => await api<NonNullable<ReturnType<typeof roster.get>> | null>('/actors/' + actor) ?? undefined;
  function makeCoordinator(ledger = executor.ledger) {
    return createCompanionMergeCoordinator({
      ledger, selfDeviceId: intent.homeDeviceId, readCopy, isHeld: () => held,
      assertReadable(input) {
        if (!authorized || input.homeDeviceId !== intent.homeDeviceId || input.keep.installationId !== intent.keep.installationId) {
          throw new Error('REVOKED');
        }
      },
      captureExecution(input) {
        return {
          assertWritable, readCopy,
          assertCopyCurrent(copy) {
            const current = roster.get(copy.id)!;
            if (current.homeDeviceId !== copy.homeDeviceId || current.installationId !== copy.installationId || current.disabled !== copy.disabled) {
              throw new Error('MERGE_COPY_CHANGED');
            }
          },
          sourceSync(copy, fence) {
            const flush = async () => {
              fence.assertCurrent();
              calls.push('flush:' + copy.id);
              if (copy.id === interruptedFlush) throw new Error('FLUSH_RESULT_UNKNOWN');
              return { ok: true as const };
            };
            return { flushLocal: flush, remote: {
              version: async () => sourceVersions.get(copy.id) ?? 5, flush,
              failure: () => ({ ok: false, code: 'REMOTE_RESULT_UNKNOWN' }),
            } };
          },
          mergeInputs(_keep, _from, fence, admission) {
            return {
              api, roomOf: async actor => actor.id, humanActorId: 'human',
              host: {
                readMemory: async (_target, name) => memory.get(name) ?? null,
                restoreMemory: async (_target, name, content, writeFence) => {
                  writeFence.assertCurrent(); memory.set(name, content);
                },
                readSkill: async () => null, saveSkill: async () => {},
              },
              async importHistory() {
                calls.push('import');
                marks.c += Number(changeAfterImport);
                fence.assertCurrent();
                ledger.importLocal({
                  operationId: input.operationId, source: input.sources[0], stepId: 'history',
                  entries: [{ kind: 'message', id: 'history-1', createdAt: 1, text: 'copied', role: 'user' }],
                }, admission);
              },
            };
          },
          async patch(route, body, check) {
            const id = route.slice('/actors/'.length);
            await delayedPatch?.();
            return api(route, 'PATCH', body, undefined, () => { check(); beforePatch?.(id); });
          },
          async confirmDisabled(copy, fence) { fence.assertCurrent(); calls.push('archive:' + copy.id); await afterArchive?.(); },
        };
      },
    });
  }
  let changeAfterImport = false;
  function makePeer() {
    return createCompanionMergePeer({
      ledger: caller.ledger, captureAccess: () => ({
        read() { if (!authorized) throw new Error('REVOKED'); }, write: assertWritable,
      }),
      async caps(device, check) {
        assert.equal(device, intent.homeDeviceId);
        if (capsFailure) throw new Error('CAPS_UNAVAILABLE');
        if (capsOffline) return { online: false };
        return { online: true, value: await api('/device/' + encodeURIComponent(COMPANION_CLOUD_CAPS_CHANNEL), 'POST', [], undefined, check) };
      },
      invoke(device, channel, command, check) {
        assert.equal(device, intent.homeDeviceId);
        return api('/device/' + encodeURIComponent(channel), 'POST', [command], undefined, check);
      },
    });
  }
  let coordinator = makeCoordinator();
  registerCompanionMergeLedgerControl(registration, event => {
    assert.equal(event, 'authorized-peer');
    return coordinator;
  });
  return {
    root, drain, calls, patches, actorReads, roster, requests, scope, makePeer, open, memory,
    readRecord: (id: string) => executor.ledger.readCoordination(id),
    active: (id: string) => executor.database.prepare('SELECT active FROM merge_local_coordination WHERE id = ?').pluck().get(id),
    readImport: (id: string) => executor.ledger.readOperation(id),
    start: (input = request) => coordinator.start(input),
    read: (id: string) => coordinator.read(id),
    recover: () => coordinator.recoverSettlements(),
    changes: (side: 'caller' | 'executor') => Number((side === 'caller' ? caller : executor).database.prepare('SELECT total_changes()').pluck().get()),
    reopen(readonly = true) {
      executor.database.close(); caller.database.close();
      executor = open('executor', readonly); caller = open('caller', readonly);
      coordinator = makeCoordinator();
    },
    setCaps(value: unknown) { requesterCaps = value; },
    setCapsFailure() { capsFailure = true; },
    setOffline() { capsOffline = true; },
    setHeld(value: boolean) { held = value; scope.holdGeneration++; },
    revoke() { authorized = false; },
    latchPatch(wait: () => Promise<void>) { delayedPatch = wait; },
    losePatch(id: string) { lostPatch = id; },
    loseResponse() { lostResponse = true; },
    dropNewEntrance() { handlers.delete(COMPANION_CLOUD_MERGE_LEDGER_CHANNEL); },
    beforePatch(callback: (id: string) => void) { beforePatch = callback; },
    afterArchive(callback: () => Promise<void>) { afterArchive = callback; },
    changeMarkAfterImport() { changeAfterImport = true; },
    setSourceVersion(id: string, version: number) { sourceVersions.set(id, version); },
    loseFlush(id: string) { interruptedFlush = id; },
    seedConflictingMemory() { conflictingMemory = true; },
  };
}

test('old or unverified coordinator caps forbid all merge dispatch', async t => {
  const f = await fixture(t);
  const client = f.makePeer();
  for (const caps of [{ companionCloud: 5 }, { companionCloud: 1, companionCloudMergeLedger: 1 },
    { companionCloud: 5, companionCloudMergeLedger: '1' }, { companionCloud: 5, companionCloudMergeLedger: 2 }]) {
    f.setCaps(caps);
    assert.deepEqual(await client.start(intent), { ok: false, code: 'HOME_OUTDATED' });
  }
  f.setOffline();
  assert.deepEqual(await client.start(intent), { ok: false, code: 'OFFLINE' });
  f.setCapsFailure();
  assert.deepEqual(await client.start(intent), { ok: false, code: 'HOME_OUTDATED' });
  assert.deepEqual(f.requests, Array(4).fill(COMPANION_CLOUD_CAPS_CHANNEL));
  assert.equal(f.requests.includes(COMPANION_CLOUD_MERGE_CHANNEL), false);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.patches, []);
});

test('lost start reply recovers the original ID and queries only the unknown retirement', async t => {
  const f = await fixture(t);
  f.losePatch('b');
  f.loseResponse();
  f.beforePatch(id => {
    assert.equal(f.readRecord(request.operationId)?.progress.sources.find(item => item.source.actorId === id)?.request, 'RESULT_UNKNOWN');
    if (id === 'a') f.roster.get('a')!.disabled = true;
  });
  const client = f.makePeer();
  assert.deepEqual(await client.start(request), { ok: false, code: 'RESULT_UNKNOWN', operationId: request.operationId });
  assert.equal(f.readImport(request.operationId)?.stats.messages, 1);
  assert.deepEqual(f.patches, ['a', 'b'].map(id => ({ route: '/actors/' + id, body: { disabled: true } })));
  assert.equal(f.roster.get('a')?.homeDeviceId, 'home-a');
  f.reopen();
  f.setHeld(true);
  f.actorReads.length = 0;
  const answer = await f.makePeer().start(intent);
  assert.ok(answer.ok);
  assert.equal(answer.operationId, request.operationId);
  assert.equal(answer.progress.outcome, 'RESULT_UNKNOWN');
  assert.deepEqual(answer.progress.sources.map(item => [item.request, item.observed, item.attribution]), [
    ['accepted', 'disabled', 'unproven'], ['RESULT_UNKNOWN', 'disabled', 'unproven'], ['not-dispatched', 'not-checked', 'unproven'],
  ]);
  assert.deepEqual(f.actorReads, ['b']);
  assert.equal(f.calls.filter(call => call === 'archive:a').length, 1);
  assert.deepEqual(f.requests, [COMPANION_CLOUD_CAPS_CHANNEL, 'start', COMPANION_CLOUD_CAPS_CHANNEL, 'read']);
  await f.drain();
  assert.equal(fs.existsSync(f.root), false);
});

test('group mark recheck after both flush rounds prevents any retirement', async t => {
  const f = await fixture(t);
  f.changeMarkAfterImport();
  const answer = await f.start();
  assert.ok(answer.ok);
  assert.equal(answer.progress.outcome, 'stopped');
  assert.deepEqual(f.calls.filter(call => !call.startsWith('mark:')), ['flush:a', 'flush:b', 'flush:c', 'import', 'flush:a', 'flush:b', 'flush:c']);
  assert.deepEqual(f.patches, []);
  assert.equal(f.readImport(request.operationId)?.stats.messages, 1);
});

test('old sources can use cloud snapshots but a sent flush without a receipt stops the merge', async t => {
  const f = await fixture(t);
  f.setSourceVersion('a', 1);
  f.loseFlush('b');
  const answer = await f.start();
  assert.ok(answer.ok);
  assert.equal(answer.progress.outcome, 'RESULT_UNKNOWN');
  assert.deepEqual(await f.start({ ...request, operationId: 'other', intentId: 'other' }), { ok: false, code: 'BUSY' });
  assert.deepEqual(f.calls, ['flush:b']);
  assert.deepEqual(f.patches, []);
});

test('a temporarily missing executor record stays unknown and is never dispatched again', async t => {
  const f = await fixture(t);
  f.dropNewEntrance();
  const first = await f.makePeer().start(intent);
  assert.ok(!first.ok && first.code === 'RESULT_UNKNOWN' && first.operationId);
  const expected = { ok: false, code: 'RESULT_UNKNOWN', operationId: first.operationId };
  f.reopen();
  assert.deepEqual(await f.makePeer().start(intent), expected);
  assert.deepEqual(await f.read(first.operationId), expected);
  assert.deepEqual(f.requests, [COMPANION_CLOUD_CAPS_CHANNEL, 'start', COMPANION_CLOUD_CAPS_CHANNEL, 'read']);
  assert.deepEqual(f.patches, []);
});

test('a same-owner hold preserves an accepted receipt and stops later sources', async t => {
  const f = await fixture(t);
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.afterArchive(async () => { waiting.resolve(); await release.promise; });
  const run = f.start();
  try {
    await Promise.race([waiting.promise, run.then(() => assert.fail('archive did not reach latch'))]);
    f.setHeld(true);
  } finally { release.resolve(); }
  const answer = await run;
  assert.ok(answer.ok);
  assert.deepEqual(answer.progress.sources.map(item => item.request), ['accepted', 'not-dispatched', 'not-dispatched']);
  assert.equal(f.patches.length, 1);
  await f.drain();
  assert.equal(fs.existsSync(f.root), false);
});

for (const change of ['hold', 'home', 'owner', 'db', 'authorization'] as const) {
  test(`${change} changes while retirement is waiting block dispatch`, async t => {
    const f = await fixture(t);
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.latchPatch(async () => { waiting.resolve(); await release.promise; });
    const run = f.start();
    try {
      await Promise.race([waiting.promise, run.then(() => assert.fail('retirement did not reach latch'))]);
      const duplicate = await f.start();
      assert.ok(duplicate.ok);
      assert.deepEqual(await f.start({ ...request, operationId: 'different', intentId: 'other' }), { ok: false, code: 'BUSY' });
      if (change === 'hold') { f.setHeld(true); f.setHeld(false); }
      if (change === 'home') f.roster.get('a')!.homeDeviceId = 'moved-to';
      if (change === 'owner') f.scope.ownerGeneration++;
      if (change === 'db') f.scope.databaseIdentity = {};
      if (change === 'authorization') f.revoke();
    } finally { release.resolve(); }
    if (change === 'owner' || change === 'db' || change === 'authorization') await assert.rejects(run, /MERGE_OWNER_CHANGED|REVOKED/);
    else {
      const answer = await run;
      assert.ok(answer.ok);
      assert.deepEqual(answer.progress.sources.map(item => item.request), Array(3).fill('not-dispatched'));
    }
    assert.deepEqual(f.patches, []);
    await f.drain();
    assert.equal(fs.existsSync(f.root), false);
  });
}

test('review: caller selection order survives an interrupted retirement', async t => {
  const f = await fixture(t);
  f.losePatch('b');
  f.seedConflictingMemory();
  const input = { ...request, sources: [...request.sources].reverse() };
  const answer = await f.start(input);
  assert.ok(answer.ok);
  const routes = f.patches.map(p => p.route);
  t.diagnostic(JSON.stringify(routes));
  assert.deepEqual(routes, ['/actors/c', '/actors/b']);
  assert.deepEqual(f.calls.filter(call => call.startsWith('flush:')), ['flush:c', 'flush:b', 'flush:a', 'flush:c', 'flush:b', 'flush:a']);
  assert.equal(f.memory.get('facts.md'), 'c');
  assert.equal(f.memory.get('facts-b.md'), 'b');
  assert.equal(f.memory.get('facts-a.md'), 'a');
  f.reopen();
  const found = await f.start(request);
  assert.ok(found.ok);
  assert.deepEqual(found.progress.sources.map(item => [item.source.actorId, item.request]), [
    ['c', 'accepted'], ['b', 'RESULT_UNKNOWN'], ['a', 'not-dispatched'],
  ]);
  assert.equal(f.patches.length, 2);
});

test('review: a completed hold cycle before any side effect releases a stopped claim', async t => {
  const f = await fixture(t);
  const read = globalThis.fetch;
  let first = true;
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof read>) => {
    const answer = await read(...args);
    if (first && String(args[0]).endsWith('/actors/keep')) {
      first = false; f.setHeld(true); f.setHeld(false);
    }
    return answer;
  });
  const old = await f.start();
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.patches, []);
  const next = await f.start({ ...request, operationId: 'fresh-operation', intentId: 'fresh-intent' });
  t.diagnostic(JSON.stringify({ old, next, calls: f.calls, patches: f.patches }));
  assert.ok(old.ok && old.progress.outcome === 'stopped');
  assert.ok(next.ok);
});

test('a preflight exit recorded during hold is reclaimed under new admission after reopening', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  let first = true;
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    const answer = await fetch(...args);
    if (first && String(args[0]).endsWith('/actors/keep')) {
      first = false;
      entered.resolve();
      await resume.promise;
    }
    return answer;
  });
  const running = f.start();
  try {
    await Promise.race([entered.promise, running.then(() => assert.fail('preflight did not reach latch'))]);
    f.setHeld(true);
  } finally { resume.resolve(); }
  const stopped = await running;
  assert.ok(stopped.ok && stopped.progress.outcome === 'stopped');
  assert.equal(f.active(request.operationId), 1);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.patches, []);
  f.reopen();
  assert.deepEqual(await f.read(request.operationId), stopped);
  f.setHeld(false);
  f.reopen(false);
  const next = await f.start({ ...request, operationId: 'reopen-operation', intentId: 'reopen-intent' });
  assert.ok(next.ok && next.progress.outcome === 'completed');
  assert.equal(f.active(request.operationId), 0);
  await f.drain();
  assert.equal(fs.existsSync(f.root), false);
});

test('review: authoritative PATCH success arriving in same-owner hold stays accepted', async t => {
  const f = await fixture(t);
  const read = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof read>) => {
    const answer = await read(...args);
    if (String(args[0]).endsWith('/actors/a') && args[1]?.method === 'PATCH') {
      assert.equal(answer.status, 200); f.setHeld(true);
    }
    return answer;
  });
  const reply = await f.start();
  const found = await f.read(request.operationId);
  t.diagnostic(JSON.stringify({reply, found, patches:f.patches}));
  assert.ok(reply.ok && found.ok);
  assert.deepEqual(reply.progress.sources.map(item => item.request), ['accepted', 'not-dispatched', 'not-dispatched']);
  assert.equal(found.progress.sources[0].request, 'accepted');
  assert.equal(found.progress.sources[0].attribution, 'unproven');
  assert.equal(f.patches.length, 1);
  f.reopen();
  assert.deepEqual(await f.read(request.operationId), found);
});

test('review: a definite busy response remains distinguishable from a lost response', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.latchPatch(async () => { entered.resolve(); await resume.promise; });
  const first = f.start();
  const waiting = {...intent, operationId: 'second-id', intentId: 'second-intent' };
  const peer = f.makePeer();
  let busy;
  try {
    await entered.promise;
    busy = await peer.start(waiting);
    assert.ok(!busy.ok && busy.code === 'BUSY');
  } finally { resume.resolve(); await first; }
  f.reopen();
  const reopened = await f.makePeer().read(waiting.operationId);
  t.diagnostic(JSON.stringify({busy, reopened, calls:f.requests}));
  assert.ok(!reopened.ok && reopened.code === 'BUSY');
  assert.deepEqual(await f.makePeer().start(waiting), reopened);
  assert.deepEqual(f.requests, [COMPANION_CLOUD_CAPS_CHANNEL, 'start']);
});

test('a PATCH reply loses settlement authority if the peer is revoked during hold', async t => {
  const f = await fixture(t);
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    const answer = await fetch(...args);
    if (String(args[0]).endsWith('/actors/a') && args[1]?.method === 'PATCH') {
      assert.equal(answer.status, 200);
      f.setHeld(true);
      f.revoke();
    }
    return answer;
  });
  await assert.rejects(f.start(), /REVOKED/);
  assert.equal(f.readRecord(request.operationId)?.progress.sources[0].request, 'RESULT_UNKNOWN');
  assert.equal(f.patches.length, 1);
});

test('review: recovery distinguishes a legacy cloud snapshot from a successful flush', async t => {
  const f = await fixture(t);
  f.setSourceVersion('a', 1);
  const answer = await f.start();
  assert.ok(answer.ok);
  const saved = f.readRecord(request.operationId)!;
  t.diagnostic(JSON.stringify({events:f.calls.filter(s => s.startsWith('flush:')), sourceA:saved.progress.sources[0]}));
  assert.deepEqual(saved.progress.sources.map(item => item.sync), [
    { initial: 'cloud-snapshot', recheck: 'cloud-snapshot' },
    { initial: 'flushed', recheck: 'flushed' },
    { initial: 'flushed', recheck: 'flushed' },
  ]);
  f.reopen();
  assert.deepEqual(await f.read(request.operationId), answer);
});

for (const phase of ['preflight','receipt'] as const) {
  test('review temporary ledger contention at '+phase, async t => {
    const f=await fixture(t);
    const writer=f.open('executor').database;
    const released=Promise.withResolvers<void>();
    const original=globalThis.fetch;
    let locked=false;
    t.mock.method(globalThis,'fetch',async (...args: Parameters<typeof original>)=>{
      const reply=await original(...args);
      const hit=phase==='preflight' ? String(args[0]).endsWith('/actors/keep') :
        String(args[0]).endsWith('/actors/a') && args[1]?.method==='PATCH' && reply.status===200;
      if(hit && !locked){
        locked=true;
        writer.exec('BEGIN IMMEDIATE');
        f.setHeld(true);
        // real-wait: reproduce the review's short competing SQLite write while production backoff runs on real timers.
        setTimeout(()=>{writer.exec('COMMIT');released.resolve();},40);
      }
      return reply;
    });
    const result=await f.start().catch(e=>({error:e.code??e.message}));
    await released.promise;
    assert.deepEqual(f.patches.map(item => item.route), phase === 'preflight' ? [] : ['/actors/a']);
    assert.equal(f.calls.filter(call => call.startsWith('flush:')).length, phase === 'preflight' ? 0 : 6);
    assert.equal(f.calls.filter(call => call === 'import').length, phase === 'preflight' ? 0 : 1);
    f.setHeld(false);
    f.reopen(false);
    const saved=await f.read(request.operationId);
    const next=await f.start({...request,intentId:'follow-up',operationId:'follow-up'});
    t.diagnostic(JSON.stringify({phase,result,saved,next,patches:f.patches.length}));
    assert.ok(saved.ok);
    if(phase==='preflight'){
      assert.equal(saved.progress.outcome,'stopped');
      assert.ok(next.ok);
    } else assert.equal(saved.progress.sources[0].request,'accepted');
  });
}

for (const mode of ['IMMEDIATE', 'EXCLUSIVE', 'EXCLUSIVE deferred'] as const) {
  test(`review temporary ledger contention at definite caller BUSY (${mode})`, async t => {
    const deferred = mode === 'EXCLUSIVE deferred';
    const backoff: number[] = [];
    const f = await fixture(t, deferred ? async delay => { backoff.push(delay); } : undefined);
    const writer = f.open('caller').database;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    f.latchPatch(async () => { entered.resolve(); await resume.promise; });
    const original = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof original>) => {
      const response = await original(...args);
      if (String(args[0]).includes('/device/') && (await response.clone().json()).code === 'BUSY') {
        writer.exec(mode === 'IMMEDIATE' ? 'BEGIN IMMEDIATE' : 'BEGIN EXCLUSIVE');
        if (!deferred) {
          // real-wait: keep the caller's SQLite lock briefly to exercise the real settlement backoff.
          setTimeout(() => { writer.exec('COMMIT'); released.resolve(); }, 40);
        }
      }
      return response;
    });
    const first = f.start();
    const waiting = { ...intent, intentId: 'other-intent', operationId: 'other-id' };
    const peer = f.makePeer();
    let immediate;
    try {
      await Promise.race([entered.promise, first.then(() => assert.fail('retirement did not reach latch'))]);
      immediate = await peer.start(waiting).catch(error => ({ error: error.code ?? error.message }));
      if (deferred) {
        assert.equal(writer.inTransaction, true);
        assert.ok(backoff.length > 0 && backoff.reduce((sum, delay) => sum + delay, 0) <= 2_000);
      }
    } finally {
      if (deferred && writer.inTransaction) writer.exec('COMMIT');
      resume.resolve();
      await first;
    }
    if (deferred) {
      await peer.recoverSettlements();
      assert.deepEqual(await peer.read(waiting.operationId), { ok: false, code: 'BUSY' });
    } else {
      await released.promise;
    }
    f.reopen();
    const saved = await f.makePeer().read(waiting.operationId);
    t.diagnostic(JSON.stringify({ immediate, saved }));
    assert.deepEqual(immediate, { ok: false, code: 'BUSY' });
    assert.deepEqual(saved, { ok: false, code: 'BUSY' });
    assert.deepEqual(f.requests, [COMPANION_CLOUD_CAPS_CHANNEL, 'start']);
    assert.equal(f.calls.filter(call => call.startsWith('flush:')).length, 6);
    assert.equal(f.calls.filter(call => call === 'import').length, 1);
    assert.deepEqual(f.patches.map(item => item.route), ['/actors/a', '/actors/b', '/actors/c']);
  });
}

for (const opportunity of ['recovery', 'write', 'restart'] as const) {
  test(`exhausted preflight settlement stays unknown on read until ${opportunity}`, async t => {
    const backoff: number[] = [];
    const f = await fixture(t, async delay => { backoff.push(delay); });
    const writer = f.open('executor').database;
    const fetch = globalThis.fetch;
    let first = true;
    t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
      const response = await fetch(...args);
      if (first && String(args[0]).endsWith('/actors/keep')) {
        first = false;
        writer.exec('BEGIN IMMEDIATE');
        f.setHeld(true);
      }
      return response;
    });
    try {
      const effect = await f.start();
      assert.ok(effect.ok && effect.progress.outcome === 'RESULT_UNKNOWN');
      assert.equal(backoff.length, 7);
      assert.ok(backoff.reduce((sum, delay) => sum + delay, 0) <= 2_000);
      assert.deepEqual(await f.read(request.operationId), effect);
      assert.equal(f.calls.length, 0);
      assert.equal(f.patches.length, 0);
    } finally {
      if (writer.inTransaction) writer.exec('COMMIT');
    }
    const duringHold = f.changes('executor');
    await assert.rejects(f.recover(), /PROFILE_HELD/);
    assert.equal(f.changes('executor'), duringHold);
    f.setHeld(false);
    if (opportunity === 'restart') f.reopen(false);
    const released = f.changes('executor');
    const pending = await f.read(request.operationId);
    assert.equal(f.changes('executor'), released);
    assert.ok(pending.ok && pending.progress.outcome === 'RESULT_UNKNOWN');
    assert.equal(f.active(request.operationId), 1);
    const next = { ...request, operationId: 'retry-after-stop', intentId: 'retry-after-stop' };
    if (opportunity === 'recovery') await f.recover();
    if (opportunity === 'write') {
      const restarted = await f.start(next);
      assert.ok(restarted.ok && restarted.progress.outcome === 'completed');
    }
    const known = await f.read(request.operationId);
    assert.ok(known.ok);
    if (opportunity === 'restart') {
      assert.equal(known.progress.outcome, 'RESULT_UNKNOWN');
      assert.deepEqual(await f.start(next), { ok: false, code: 'BUSY' });
    } else {
      assert.equal(known.progress.outcome, 'stopped');
      assert.equal(f.active(request.operationId), 0);
    }
    if (opportunity === 'write') {
      assert.equal(f.calls.filter(call => call.startsWith('flush:')).length, 6);
      assert.equal(f.calls.filter(call => call === 'import').length, 1);
      assert.deepEqual(f.patches.map(item => item.route), ['/actors/a', '/actors/b', '/actors/c']);
    } else {
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.patches, []);
    }
  });
}

for (const entry of ['write', 'recovery'] as const) {
  test(`an exhausted accepted receipt stays unknown on read until ${entry} settles it`, async t => {
    let duringBackoff: (() => void) | undefined;
    const f = await fixture(t, async () => { duringBackoff?.(); });
    const writer = f.open('executor').database;
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
      const response = await fetch(...args);
      if (String(args[0]).endsWith('/actors/a') && args[1]?.method === 'PATCH') {
        assert.equal(response.status, 200);
        writer.exec('BEGIN IMMEDIATE');
      }
      return response;
    });
    try {
      const initial = await f.start();
      assert.ok(initial.ok && initial.progress.sources[0].request === 'RESULT_UNKNOWN');
    } finally {
      if (writer.inTransaction) writer.exec('COMMIT');
    }
    const released = f.changes('executor');
    const pending = await f.read(request.operationId);
    assert.equal(f.changes('executor'), released);
    assert.ok(pending.ok && pending.progress.outcome === 'RESULT_UNKNOWN');
    assert.deepEqual(pending.progress.sources.map(item => item.request), ['RESULT_UNKNOWN', 'not-dispatched', 'not-dispatched']);
    if (entry === 'recovery') {
      writer.exec('BEGIN IMMEDIATE');
      try {
        await f.recover();
        duringBackoff = () => { duringBackoff = undefined; f.setHeld(true); f.setHeld(false); };
        await assert.rejects(f.recover(), /MERGE_HOLD_CHANGED/);
      } finally { writer.exec('COMMIT'); }
      assert.equal(f.changes('executor'), released);
      await f.recover();
    } else {
      const next = await f.start({ ...request, operationId: 'after-receipt', intentId: 'after-receipt' });
      assert.ok(next.ok && next.progress.outcome === 'stopped');
    }
    assert.ok(f.changes('executor') > released);
    const found = await f.read(request.operationId);
    assert.ok(found.ok && found.progress.outcome === 'stopped');
    assert.deepEqual(found.progress.sources.map(item => [item.request, item.attribution]), [
      ['accepted', 'unproven'], ['not-dispatched', 'unproven'], ['not-dispatched', 'unproven'],
    ]);
    f.reopen();
    assert.deepEqual(await f.read(request.operationId), found);
    assert.deepEqual(f.patches.map(item => item.route), ['/actors/a']);
    assert.equal(f.calls.filter(call => call.startsWith('flush:')).length, 6);
    assert.equal(f.calls.filter(call => call === 'import').length, 1);
  });

  test(`a deferred caller BUSY stays unrecorded on read until ${entry} settles it`, async t => {
    const f = await fixture(t, async () => {});
    f.loseFlush('b');
    const first = await f.start();
    assert.ok(first.ok && first.progress.outcome === 'RESULT_UNKNOWN');
    const effects = [...f.calls];
    const writer = f.open('caller').database;
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
      const response = await fetch(...args);
      if (String(args[0]).includes('/device/') && (await response.clone().json()).code === 'BUSY') writer.exec('BEGIN EXCLUSIVE');
      return response;
    });
    const waiting = { ...intent, intentId: 'busy-intent', operationId: 'busy-operation' };
    const peer = f.makePeer();
    try {
      assert.deepEqual(await peer.start(waiting), { ok: false, code: 'BUSY' });
    } finally {
      if (writer.inTransaction) writer.exec('COMMIT');
    }
    const released = [f.changes('caller'), f.changes('executor')];
    const pending = await peer.read(waiting.operationId);
    assert.deepEqual([f.changes('caller'), f.changes('executor')], released);
    assert.deepEqual(pending, { ok: false, code: 'RESULT_UNKNOWN', operationId: waiting.operationId });
    if (entry === 'recovery') await peer.recoverSettlements();
    else {
      f.setOffline();
      assert.deepEqual(await peer.start({ ...intent, intentId: 'offline-intent' }), { ok: false, code: 'OFFLINE' });
    }
    assert.ok(f.changes('caller') > released[0]);
    assert.deepEqual(await peer.read(waiting.operationId), { ok: false, code: 'BUSY' });
    f.reopen();
    assert.deepEqual(await f.makePeer().read(waiting.operationId), { ok: false, code: 'BUSY' });
    assert.deepEqual(f.requests, [COMPANION_CLOUD_CAPS_CHANNEL, 'start', COMPANION_CLOUD_CAPS_CHANNEL, 'read']);
    assert.deepEqual(f.calls, effects);
    assert.deepEqual(f.patches, []);
  });
}

for (const change of ['owner', 'db', 'authorization'] as const) {
  test(`${change} change during local settlement backoff prevents the receipt write`, async t => {
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const f = await fixture(t, async () => { waiting.resolve(); await resume.promise; });
    const writer = f.open('executor').database;
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
      const response = await fetch(...args);
      if (String(args[0]).endsWith('/actors/a') && args[1]?.method === 'PATCH') {
        assert.equal(response.status, 200);
        writer.exec('BEGIN IMMEDIATE');
        f.setHeld(true);
      }
      return response;
    });
    const run = f.start();
    try {
      await Promise.race([waiting.promise, run.then(() => assert.fail('settlement did not reach backoff'))]);
      if (change === 'owner') f.scope.ownerGeneration++;
      if (change === 'db') f.scope.databaseIdentity = {};
      if (change === 'authorization') f.revoke();
    } finally {
      if (writer.inTransaction) writer.exec('COMMIT');
      resume.resolve();
    }
    await assert.rejects(run, /MERGE_OWNER_CHANGED|REVOKED/);
    f.reopen();
    assert.equal(f.readRecord(request.operationId)?.progress.sources[0].request, 'RESULT_UNKNOWN');
    assert.deepEqual(f.patches.map(item => item.route), ['/actors/a']);
    assert.equal(f.calls.filter(call => call.startsWith('flush:')).length, 6);
    assert.equal(f.calls.filter(call => call === 'import').length, 1);
  });
}
