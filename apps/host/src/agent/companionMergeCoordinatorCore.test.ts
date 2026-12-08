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

async function fixture(t: TestContext) {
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
    const ledger = createIsolatedCompanionMergeStore({ database, readScope: () => scope, assertWritable });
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
        const actor = route.slice('/preferences/'.length);
        calls.push('mark:' + actor);
        res.end(JSON.stringify([{ key: 'profile', value: null, revision: marks[actor] ?? 1 }]));
      } else if (route.includes('/messages')) {
        res.end('[]');
      } else {
        res.writeHead(500).end();
      }
    } catch (error) {
      res.writeHead(500).end(JSON.stringify({ message: (error as Error).message }));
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
      ledger, selfDeviceId: intent.homeDeviceId, readCopy,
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
                readMemory: async () => null, restoreMemory: async () => {},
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
    root, drain, calls, patches, actorReads, roster, requests, scope, makePeer, open,
    readRecord: (id: string) => executor.ledger.readCoordination(id),
    readImport: (id: string) => executor.ledger.readOperation(id),
    start: (input = request) => coordinator.start(input),
    read: (id: string) => coordinator.read(id),
    reopen() {
      executor.database.close(); caller.database.close();
      executor = open('executor', true); caller = open('caller', true);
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
  assert.equal(answer.progress.outcome, 'stopped');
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
