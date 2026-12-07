import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import {
  HOST_INSTANCE_HEADER, HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, findHostIpcEntry, hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostFrameDecoder } from '@cindy/maker-shared/host-event-stream';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { setPrRefsChangedListener } from '../../../desktop/src/main/git-context/prRefsStore.js';
import { createHostGitWatchClient } from '../../../desktop/src/main/host-git-watch.js';
import { sessionPrRefs, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostWriteAdmission } from '../agent/profile-hold.js';
import { createHostReplyScopes } from '../assembly/manifest.js';
import { requiresNativeOwnerEvent } from '../assembly/native-owner-events.js';
import { createEventHub } from '../events.mjs';
import { gitGithubIpcBindings, gitGithubReplyClaim } from '../ipc-bindings/git-github.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServerApi } from '../server-api.js';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createHostGithubService, type GithubHostDeps } from './github.js';

const owner = { dataOwnerId: 'fixture-a', ownerGeneration: 1 };
const auth = { Authorization: 'Bearer fixture-host', [HOST_INSTANCE_HEADER]: 'fixture-instance' };
const deadline = { timeout: 7000 };
const watch = 'git-context:watch';
const unwatch = 'git-context:unwatch';
const refs = 'git-context:pr-refs:manage';

async function fixture(t: TestContext, ports: Partial<GithubHostDeps> = {}, beforeReply?: () => Promise<void>) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-git-watch-'));
  const repo = path.join(profile, 'project');
  const head = path.join(repo, '.git', 'HEAD');
  await fs.mkdir(path.dirname(head), { recursive: true });
  await fs.writeFile(head, 'ref: refs/heads/fixture-initial\n');
  configureUserDataDir(profile);
  let activeOwner = owner;
  let held = false;
  let holdGeneration = 0;
  const db = new Database(':memory:');
  for (const table of [sessions, sessionPrRefs]) {
    db.exec('CREATE TABLE ' + getTableName(table) + '(' + Object.values(getTableColumns(table))
      .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  }
  db.prepare('INSERT INTO sessions (id, source, status, workspace_kind, working_dir) VALUES (?, ?, ?, ?, ?)')
    .run('session-a', 'user', 'active', 'project', repo);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, owner.dataOwnerId);
  const events = createEventHub();
  const disconnected = Promise.withResolvers<void>();
  const subscribe = events.subscribe;
  events.subscribe = listener => {
    const unsubscribe = subscribe(listener);
    return () => {
      const removed = unsubscribe();
      disconnected.resolve();
      return removed;
    };
  };
  const { assertWritable: checkAdmission } = createHostWriteAdmission(() => held ? 'Fixture hold' : null, () => false);
  let onAdmission: (() => void) | undefined;
  const assertWritable = () => { checkAdmission(); onAdmission?.(); };
  const listeners = new Set<() => void>();
  const failures = new Set<() => void>();
  let started = 0;
  const github = createHostGithubService({
    profileDir: profile, owner: () => activeOwner, held: () => held, isBoundaryPending: () => false,
    profileHoldGeneration: () => holdGeneration, assertWritable,
    openExternal: async () => assert.fail('unexpected open'), changed: () => {},
    readGhToken: async () => ({ ok: true, token: 'fixture-gh' }),
    serverApi: createHostServerApi({ token: () => null, locale: () => 'en', refresh: async () => false, invalidate: async () => {} }),
    watchDirectory(_dir, changed, failed) {
      started++;
      listeners.add(changed);
      failures.add(failed);
      return () => { listeners.delete(changed); failures.delete(failed); };
    },
    headChanged: (gitWatchStream, ownerStamp, payload) =>
      events.publish({ type: 'plugin_push', channel: 'git-context:changed', gitWatchStream, ownerStamp, payload }),
    ...ports,
  });
  const ipcRoute = createHostIpcRoute({
    instanceId: 'fixture-instance', entries: HOST_IPC_FAMILIES['git-github'], bindings: gitGithubIpcBindings({ github }),
    assertWritable, readOwnerStamp: () => activeOwner,
    captureReplyScope: createHostReplyScopes(testAssemblyContext(), [], [gitGithubReplyClaim(() => github)]),
    log: event => assert.notEqual(event.outcome, 'result_mismatch', event.detail),
  });
  const server = createHostServer({
    token: 'fixture-host', instanceId: 'fixture-instance', probe: () => ({}), isOwnerReady: () => true, events,
    ipcRoute: {
      ...ipcRoute,
      async handle(request: Parameters<typeof ipcRoute.handle>[0]) {
        const reply = await ipcRoute.handle(request);
        await beforeReply?.();
        return reply;
      },
    },
    connectGitWatch: github.watches?.connect,
    requiresNativeOwnerEvent,
    readSessionOwnerStamp: () => activeOwner,
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    github.watches?.clear();
    clearCurrentDbClient(client);
    db.close();
    await fs.rm(profile, { recursive: true, force: true });
  });
  return {
    repo, db, listeners, watches: github.watches!, started: () => started, disconnected: disconnected.promise,
    failWatches() { for (const failed of failures) failed(); },
    isHeld: () => held,
    onAdmission(callback: () => void) { onAdmission = callback; },
    hold() { held = true; holdGeneration++; github.watches?.pause(); },
    release() { held = false; github.watches?.resume(); },
    changeOwner() { activeOwner = { dataOwnerId: 'fixture-b', ownerGeneration: 2 }; github.watches?.clear(); },
    async invoke(channel: string, args: unknown[], document = 'fixture-document') {
      const entry = findHostIpcEntry(channel);
      const response = await fetch(base + hostIpcPath(channel), {
        method: 'POST',
        headers: { ...auth, [HOST_IPC_CONTRACT_HEADER]: entry ? hostIpcFingerprint(entry) : 'fixture-parent',
          ...(document ? { [HOST_IPC_CALLER_DOCUMENT_HEADER]: document } : {}), 'Content-Type': 'application/json' },
        body: JSON.stringify({ owner: activeOwner, args }),
      });
      return { status: response.status, ...await response.json() };
    },
    async stream(id: string, native = true) {
      const abort = new AbortController();
      t.after(() => abort.abort());
      const response = await fetch(base + '/events?protocol=2', { signal: abort.signal, headers: {
        ...auth, ...(!native ? { Origin: base } : {}),
        'x-cindy-host-git-watch-stream': id,
        'x-cindy-host-owner': activeOwner.dataOwnerId, 'x-cindy-host-owner-generation': String(activeOwner.ownerGeneration),
      } });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      const frames: Record<string, unknown>[] = [];
      const decode = createHostFrameDecoder(frame => frames.push(frame));
      return {
        close: () => abort.abort(),
        async at(predicate: (frame: Record<string, unknown>) => boolean) {
          for (;;) {
            const frame = frames.find(predicate);
            if (frame) return frame;
            const next = await reader.read();
            assert.equal(next.done, false);
            decode(next.value!);
          }
        },
      };
    },
  };
}

test('Git watch closes on hold, last unwatch and native stream disconnect', deadline, async t => {
  const host = await fixture(t);
  const stream = randomUUID();
  const native = await host.stream(stream);
  const browser = await host.stream(stream, false);
  assert.equal((await host.invoke(watch, [host.repo, stream])).status, 200);
  assert.equal((await host.invoke(watch, [host.repo, stream], 'other-document')).status, 200);
  assert.equal(host.started(), 1);
  const first = await native.at(frame => frame.channel === 'git-context:changed');
  assert.equal((first.payload as { head: { branch: string } }).head.branch, 'fixture-initial');
  const hidden = await browser.at(frame => frame.seq === first.seq && frame.type !== 'host_stream');
  assert.deepEqual(hidden, { type: 'host_event_hidden', seq: first.seq });
  host.hold();
  assert.equal(host.listeners.size, 0);
  host.release();
  const resumed = await native.at(frame => frame.channel === 'git-context:changed' && Number(frame.seq) > Number(first.seq));
  assert.equal(host.listeners.size, 1);
  assert.equal((await host.invoke(unwatch, [host.repo, stream])).status, 200);
  assert.equal(host.listeners.size, 1);
  assert.equal((await host.invoke(unwatch, [host.repo, stream], 'other-document')).status, 200);
  assert.equal(host.listeners.size, 0);
  assert.equal((await host.invoke(watch, [host.repo, stream])).status, 200);
  assert.equal(host.listeners.size, 1);
  native.close();
  await host.disconnected;
  assert.equal(host.listeners.size, 0);
  assert.equal((await host.invoke(watch, [host.repo, stream])).status, 409);
  assert.ok(Number(resumed.seq) > Number(first.seq));
});

const verifyPr: NonNullable<GithubHostDeps['outbound']> = {
  guardedOutboundFetch: async () => assert.fail('unexpected download'),
  async outboundFetch(_url, _init, gate) {
    gate?.();
    return Response.json({ data: { repository: { pullRequest: {
      state: 'OPEN', title: 'Fixture', headRefOid: 'fixture-head',
    } } } });
  },
};
const task = { sessionId: 'session-a' };
const addPr = { ...task, action: 'add', url: 'https://github.com/fixture/demo/pull/1' };

test('pin commits in the same synchronous segment as final admission', deadline, async t => {
  const host = await fixture(t, { outbound: verifyPr });
  const added = await host.invoke(refs, [addPr]);
  assert.equal(added.status, 200);
  let checks = 0;
  const heldAtUpdate: boolean[] = [];
  host.onAdmission(() => {
    if (++checks === 4) queueMicrotask(() => host.hold());
  });
  host.db.function('record_hold', () => { heldAtUpdate.push(host.isHeld()); return 0; });
  host.db.exec('CREATE TEMP TRIGGER record_pin BEFORE UPDATE ON session_pr_refs BEGIN SELECT record_hold(); END');
  const pinned = await host.invoke(refs, [{ ...task, action: 'pin', id: added.result[0].id }]);
  assert.equal(checks, 4);
  assert.equal(host.isHeld(), true);
  assert.deepEqual(heldAtUpdate, [false]);
  assert.equal(pinned.status, 200);
  assert.equal(pinned.result[0].pinned, true);
});

test('add delivers its committed row and change notification across same-owner hold', deadline, async t => {
  const host = await fixture(t, { outbound: verifyPr });
  const changed: string[] = [];
  setPrRefsChangedListener(sessionId => changed.push(sessionId));
  t.after(() => setPrRefsChangedListener(() => {}));
  host.db.function('hold_after_insert', () => { queueMicrotask(() => host.hold()); return 0; });
  host.db.exec('CREATE TEMP TRIGGER hold_after_pr AFTER INSERT ON session_pr_refs BEGIN SELECT hold_after_insert(); END');
  const added = await host.invoke(refs, [addPr]);
  assert.equal(host.isHeld(), true);
  assert.equal(added.status, 200);
  assert.deepEqual(added.result.map((row: { prNumber: number }) => row.prNumber), [1]);
  assert.deepEqual(changed, [task.sessionId]);
  const listed = await host.invoke(refs, [{ ...task, action: 'list' }]);
  assert.deepEqual(listed.result, added.result);
});

for (const switched of [false, true]) {
  test('committed PR receipt at HTTP delivery after ' + (switched ? 'owner change' : 'hold'), deadline, async t => {
    let host: Awaited<ReturnType<typeof fixture>>;
    host = await fixture(t, { outbound: verifyPr }, async () => {
      if (switched) host.changeOwner();
      else host.hold();
    });
    const reply = await host.invoke(refs, [addPr]);
    assert.equal(reply.status, switched ? 409 : 200);
  });
}

test('lost watch reply releases the accepted watch when the document closes', deadline, async t => {
  const host = await fixture(t);
  const stream = randomUUID();
  await host.stream(stream);
  const document = new AbortController();
  const accepted = Promise.withResolvers<void>();
  const loseReply = Promise.withResolvers<void>();
  const cleaned = Promise.withResolvers<void>();
  const client = createHostGitWatchClient({
    async invoke(entry, args, caller) {
      assert.equal((await host.invoke(entry.channel, [...args], caller?.id)).status, 200);
      if (entry.channel === watch) {
        accepted.resolve();
        await loseReply.promise;
        throw new Error('failed to receive watch reply');
      }
      cleaned.resolve();
    },
  }, () => owner, () => assert.fail('the unwatch succeeded'));
  client.update({ id: stream, owner, signal: new AbortController().signal });
  const attaching = client.change({ id: 'lost-reply', signal: document.signal }, host.repo, 'consumer', true);
  await Promise.race([accepted.promise, attaching.then(() => assert.fail('watch did not dispatch'))]);
  assert.equal(host.listeners.size, 1);
  loseReply.resolve();
  await assert.rejects(attaching, /failed to receive watch reply/);
  await cleaned.promise;
  document.abort();
  assert.equal(host.listeners.size, 0);
});

for (const persistent of [false, true]) {
  test('failed unwatch releases the Host watch with ' + (persistent ? 'one reconnect' : 'one retry'), deadline, async t => {
    const host = await fixture(t);
    const stream = randomUUID();
    const native = await host.stream(stream);
    const connection = new AbortController();
    const document = new AbortController();
    const survivor = { id: 'surviving-watch', signal: new AbortController().signal };
    const restored = Promise.withResolvers<void>();
    let attempts = 0;
    let reconnects = 0;
    const client = createHostGitWatchClient({
      async invoke(entry, args, caller) {
        if (entry.channel === unwatch && (++attempts === 1 || persistent)) throw new Error('unwatch could not reach Host');
        assert.equal((await host.invoke(entry.channel, [...args], caller?.id)).status, 200);
        if (entry.channel === watch && args[1] !== stream && caller?.id === survivor.id) restored.resolve();
      },
    }, () => owner, () => {
      reconnects++;
      connection.abort();
      native.close();
    });
    client.update({ id: stream, owner, signal: connection.signal });
    const doc = { id: 'failed-unwatch', signal: document.signal };
    await client.change(doc, host.repo, 'consumer', true);
    if (persistent) await client.change(survivor, host.repo, 'consumer', true);
    assert.equal(host.listeners.size, 1);
    const removing = client.change(doc, host.repo, 'consumer', false);
    if (persistent) {
      await assert.rejects(removing, /unwatch could not reach Host/);
      await host.disconnected;
    } else await removing;
    document.abort();
    assert.equal(attempts, 2);
    assert.equal(reconnects, persistent ? 1 : 0);
    assert.equal(host.listeners.size, 0);
    if (persistent) {
      const next = randomUUID();
      await host.stream(next);
      client.update({ id: next, owner, signal: new AbortController().signal });
      await restored.promise;
      assert.equal(host.listeners.size, 1);
      assert.equal(host.started(), 2);
    }
  });
}

test('concurrent watch callers share a failure and a new call can attach', deadline, async t => {
  const host = await fixture(t);
  const stream = randomUUID();
  await host.stream(stream);
  const entered = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  let attaches = 0;
  const client = createHostGitWatchClient({
    async invoke(entry, args, caller) {
      if (entry.channel === watch && ++attaches === 1) {
        entered.resolve();
        await fail.promise;
        throw new Error('failed to attach');
      }
      assert.equal((await host.invoke(entry.channel, [...args], caller?.id)).status, 200);
    },
  }, () => owner, () => assert.fail('the unwatch succeeded'));
  client.update({ id: stream, owner, signal: new AbortController().signal });
  const doc = { id: 'concurrent-watch', signal: new AbortController().signal };
  const first = client.change(doc, host.repo, 'first', true);
  await Promise.race([entered.promise, first.then(() => assert.fail('watch did not dispatch'))]);
  const both = Promise.allSettled([first, client.change(doc, host.repo, 'second', true)]);
  fail.resolve();
  assert.deepEqual((await both).map(result => result.status), ['rejected', 'rejected']);
  await client.change(doc, host.repo, 'first', true);
  assert.equal(attaches, 2);
  assert.equal(host.listeners.size, 1);
});

test('watch waiters follow a replacement SSE stream and both failed attaches leave no lease', deadline, async t => {
  const host = await fixture(t);
  const original = randomUUID();
  const replacement = randomUUID();
  const native = await host.stream(original);
  const connection = new AbortController();
  const document = { id: 'cross-stream', signal: new AbortController().signal };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const failedReplacement = Promise.withResolvers<void>();
  let attaches = 0;
  const client = createHostGitWatchClient({
    async invoke(entry, args, caller) {
      if (entry.channel === watch) {
        attaches++;
        if (attaches === 1) {
          entered.resolve();
          await release.promise;
          throw new Error('old stream gone');
        }
        if (attaches === 2) {
          failedReplacement.resolve();
          throw new Error('replacement attach unavailable');
        }
      }
      assert.equal((await host.invoke(entry.channel, [...args], caller?.id)).status, 200);
    },
  }, () => owner, () => assert.fail('unexpected reconnect'));
  client.update({ id: original, owner, signal: connection.signal });
  const first = client.change(document, host.repo, 'consumer', true);
  const firstResult = Promise.allSettled([first]);
  await Promise.race([entered.promise, first.then(() => assert.fail('watch did not dispatch'))]);
  connection.abort();
  native.close();
  await host.disconnected;
  await host.stream(replacement);
  client.update({ id: replacement, owner, signal: new AbortController().signal });
  release.resolve();

  await failedReplacement.promise;
  const [initial] = await firstResult;
  assert.equal(host.listeners.size, 0);
  await client.change(document, host.repo, 'consumer', true);
  assert.equal(host.listeners.size, 1);
  await client.change(document, host.repo, 'consumer', false);
  assert.equal(attaches, 3);
  assert.equal(host.listeners.size, 0);
  assert.equal(initial.status, 'rejected');
  assert.match(String(initial.reason), /replacement attach unavailable/);
});

test('Git watch retries a missing HEAD location rather than confirming it', deadline, async t => {
  const host = await fixture(t);
  const stream = randomUUID();
  await host.stream(stream);
  const gitDir = path.join(host.repo, '.git');
  const movedDir = path.join(host.repo, '.git-away');
  await fs.rename(gitDir, movedDir);
  assert.equal((await host.invoke(watch, [host.repo, stream])).status, 409);
  assert.equal(host.listeners.size, 0);
  await fs.rename(movedDir, gitDir);
  assert.equal((await host.invoke(watch, [host.repo, stream])).status, 200);
  assert.equal(host.listeners.size, 1);
});

test('concurrent Git watch documents share startup failure and successful retry', deadline, async t => {
  const host = await fixture(t);
  const stream = randomUUID();
  await host.stream(stream);
  const gitDir = path.join(host.repo, '.git');
  const movedDir = path.join(host.repo, '.git-away');
  await fs.rename(gitDir, movedDir);
  const change = (callerDocument: string, enabled: boolean) => host.watches.change({
    owner, caller: 'local', callerDocument, signal: new AbortController().signal,
  }, stream, host.repo, enabled);
  const concurrentWatch = () => [change('document-a', true), change('document-b', true)];
  const failed = await Promise.allSettled(concurrentWatch());
  assert.deepEqual(failed.map(result => result.status), ['rejected', 'rejected']);
  assert.equal(host.listeners.size, 0);

  await fs.rename(movedDir, gitDir);
  await Promise.all(concurrentWatch());
  assert.equal(host.started(), 1);
  assert.equal(host.listeners.size, 1);
  await change('document-a', false);
  assert.equal(host.listeners.size, 1);
  await change('document-b', false);
  assert.equal(host.listeners.size, 0);
});

for (const abortFirst of [false, true]) test('aborting one startup waiter releases its unconfirmed document only: ' + (abortFirst ? 'first' : 'second'), deadline, async t => {
  const host = await fixture(t);
  const stream = randomUUID();
  await host.stream(stream);
  const cancelled = new AbortController();
  const change = (callerDocument: string, enabled: boolean, signal = new AbortController().signal) => host.watches.change({
    owner, caller: 'local', callerDocument, signal,
  }, stream, host.repo, enabled);
  const pending = Promise.allSettled([
    change('document-a', true, abortFirst ? cancelled.signal : undefined),
    change('document-b', true, abortFirst ? undefined : cancelled.signal),
  ]);
  cancelled.abort();
  assert.deepEqual((await pending).map(result => result.status), abortFirst ? ['rejected', 'fulfilled'] : ['fulfilled', 'rejected']);
  assert.equal(host.listeners.size, 1);
  await change(abortFirst ? 'document-b' : 'document-a', false);
  assert.equal(host.listeners.size, 0);
});

test('retired watch calls do not remove a confirmed or replacement document registration', deadline, async t => {
  const host = await fixture(t);
  const stream = randomUUID();
  await host.stream(stream);
  const change = (callerDocument: string, enabled: boolean, signal = new AbortController().signal) => host.watches.change({
    owner, caller: 'local', callerDocument, signal,
  }, stream, host.repo, enabled);
  const duplicate = new AbortController();
  const retired = new AbortController();
  const active = change('first', true);
  const cancelledDuplicate = assert.rejects(change('first', true, duplicate.signal), { name: 'AbortError' });
  const cancelledRegistration = assert.rejects(change('second', true, retired.signal), { name: 'AbortError' });
  duplicate.abort();
  retired.abort();
  await change('second', false);
  await Promise.all([active, cancelledDuplicate, cancelledRegistration, change('second', true)]);
  assert.equal(host.started(), 1);
  await change('second', false);
  assert.equal(host.listeners.size, 1);
  await change('first', false);
  assert.equal(host.listeners.size, 0);
});

test('same-directory renewal restarts a stopped Host watch without adding a consumer', deadline, async t => {
  const host = await fixture(t);
  const stream = randomUUID();
  await host.stream(stream);
  const doc = { id: 'renewing-watch', signal: new AbortController().signal };
  const client = createHostGitWatchClient({
    async invoke(entry, args, caller) {
      assert.equal((await host.invoke(entry.channel, [...args], caller?.id)).status, 200);
    },
  }, () => owner, () => assert.fail('the watch and unwatch succeeded'));
  client.update({ id: stream, owner, signal: new AbortController().signal });
  await client.change(doc, host.repo, 'first', true);
  await client.change(doc, host.repo, 'second', true);
  assert.equal(host.listeners.size, 1);
  host.failWatches();
  assert.equal(host.listeners.size, 0);

  await client.change(doc, host.repo, 'first', true);
  assert.equal(host.started(), 2);
  assert.equal(host.listeners.size, 1);
  await client.change(doc, host.repo, 'first', false);
  assert.equal(host.listeners.size, 1);
  await client.change(doc, host.repo, 'second', false);
  assert.equal(host.listeners.size, 0);
});

test('confirmed watch renews after a failed reattach and does not migrate across owners', async () => {
  const active = new Set<string>();
  const calls: { stream: string; enabled: boolean }[] = [];
  const entered = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  let currentOwner = owner;
  const client = createHostGitWatchClient({
    async invoke(entry, args) {
      const stream = String(args[1]);
      const enabled = entry.channel === watch;
      calls.push({ stream, enabled });
      if (stream === 'reconnected' && calls.filter(call => call.stream === stream).length === 1) {
        entered.resolve();
        await fail.promise;
        throw new Error('reattach failed');
      }
      if (enabled) active.add(stream);
      else active.delete(stream);
    },
  }, () => currentOwner, () => assert.fail('unexpected reconnect'));
  const doc = { id: 'switching-watch', signal: new AbortController().signal };
  const directory = os.tmpdir();
  const update = (id: string) => client.update({ id, owner: currentOwner, signal: new AbortController().signal });
  update('first');
  await client.change(doc, directory, 'consumer', true);
  active.clear();
  update('reconnected');
  await entered.promise;
  const renewing = client.change(doc, directory, 'consumer', true);
  fail.resolve();
  await assert.rejects(renewing, /reattach failed/);
  await client.change(doc, directory, 'consumer', true);
  assert.deepEqual([...active], ['reconnected']);

  active.clear();
  currentOwner = { dataOwnerId: 'fixture-b', ownerGeneration: 2 };
  update('next-owner');
  await client.change(doc, directory, 'consumer', false);
  assert.equal(calls.some(call => call.stream === 'next-owner'), false);
  await client.change(doc, directory, 'consumer', true);
  assert.deepEqual([...active], ['next-owner']);
  await client.change(doc, directory, 'consumer', false);
  assert.equal(active.size, 0);
});

test('Git watch rejects missing document or unowned workdir and stops on owner change', deadline, async t => {
  const host = await fixture(t);
  const stream = randomUUID();
  await host.stream(stream);
  assert.equal((await host.invoke(watch, [host.repo, stream], '')).status, 409);
  assert.equal((await host.invoke(watch, [path.dirname(host.repo), stream])).status, 403);
  assert.equal(host.started(), 0);
  assert.equal((await host.invoke(watch, [host.repo, stream])).status, 200);
  host.changeOwner();
  assert.equal(host.listeners.size, 0);
  assert.equal((await host.invoke(watch, [host.repo, stream])).status, 409);
});

test('PR association list works held and a verified add cannot cross a hold cycle', deadline, async t => {
  const accepted = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const host = await fixture(t, { outbound: {
    guardedOutboundFetch: async () => assert.fail(),
    async outboundFetch(_input, _init, gate) {
      gate?.();
      accepted.resolve();
      await reply.promise;
      return Response.json({ data: { repository: { pullRequest: {
        state: 'OPEN', title: 'Fixture PR', headRefOid: 'fixture-head',
      } } } });
    },
  } });
  const list = () => host.invoke(refs, [{ action: 'list', sessionId: 'session-a' }]);
  const add = () => host.invoke(refs, [{ action: 'add', sessionId: 'session-a', url: 'https://github.com/fixture/demo/pull/1' }]);
  host.hold();
  assert.deepEqual(await list(), { status: 200, ok: true, result: [] });
  assert.equal((await add()).status, 409);
  host.release();
  const pending = add();
  await Promise.race([accepted.promise, pending.then(() => assert.fail('verification did not dispatch'))]);
  host.hold();
  host.release();
  reply.resolve();
  assert.equal((await pending).status, 409);
  assert.deepEqual((await list()).result, []);
  const retry = await add();
  assert.equal(retry.status, 200);
  assert.equal(retry.result[0].manuallyAdded, true);
  assert.equal(retry.result[0].prNumber, 1);
});

test('PR refs finalizeReply refuses a retired endpoint', deadline, async t => {
  let endpoint = 'https://first.fixture.invalid';
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const host = await fixture(t, { webhookBaseUrl: () => endpoint }, async () => {
    entered.resolve();
    await reply.promise;
  });
  const pending = host.invoke(refs, [{ action: 'list', sessionId: 'session-a' }]);
  await entered.promise;
  endpoint = 'https://second.fixture.invalid';
  reply.resolve();
  assert.equal((await pending).status, 409);
});
