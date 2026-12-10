import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyOriginalInteraction, upgradeEvents } from '../packaged-attach/upgrade/interaction.ts';
import { verifyDeferredThenApplied, withLaunchIsolation, type BannerProbe, type IsolationEvidence } from '../packaged-attach/upgrade/admission.ts';
import { verifyRecovery, verifyReplacement, verifySafeReplacement, type HandoffPorts, type Replacement, type RecoveryAttempt } from '../packaged-attach/upgrade/handoff.ts';
import { checkCandidatePair, serveUpgradePayload } from '../packaged-attach/upgrade/candidate.ts';
import { Latch, replyText } from '../packaged-attach/latch.mts';
import type { Message } from '../packaged-attach/renderer.ts';
import { createEventHub } from '../../apps/host/src/events.mjs';
import { createHostServer } from '../../apps/host/src/server.mjs';
import { createInteractionBroker } from '../../apps/host/src/agent/interactions.mjs';

const host = { baseUrl: 'http://127.0.0.1:1', instance: 'fixture', owner: 'owner', generation: 3, pid: 101, started: '10' };
const pending = { sessionId: 'task-c', requestId: 'ask', kind: 'permission' };
const token = 'test-host-token';

test('original interaction survives window replacement; rejecting and rebuilding its ID fails before answering', { timeout: 5000 }, async t => {
  for (const scenario of ['original', 'rebuild', 'late duplicate', 'wrong choice']) {
    const rebuild = scenario === 'rebuild';
    const hub = createEventHub();
    const broker = createInteractionBroker({ hub });
    const server = createHostServer({ token, instanceId: host.instance, events: hub });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const scope = { ...host, baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port };
    t.after(() => { broker.dispose(); server.closeAllConnections(); server.close(); });
    const ask = () => broker.requestHost(pending.sessionId, { kind: pending.kind, requestId: pending.requestId },
      new AbortController().signal, { isCurrent: () => true });
    let original!: ReturnType<typeof ask>;
    let effects = 0, answers = 0, originalDecision = '';
    const handoff = replacement('', scope);
    const run = verifyOriginalInteraction(scope, token, pending, {
      start() {
        original = ask();
        const result = original.then(decision => {
          assert.ok('behavior' in decision);
          originalDecision = decision.behavior;
          if (decision.behavior === 'allow') effects++;
          return decision;
        });
        return { result, effects: () => effects };
      },
      pending: async () => {
        const [p] = broker.pending(pending.sessionId);
        return { sessionId: pending.sessionId, requestId: p.requestId, kind: p.request.kind };
      },
      replacement: handoff.input, handoff: handoff.ports,
      async confirmUpgrade(clickId) {
        const confirmed = { clickId, confirmationClickId: clickId, choice: scenario === 'wrong choice' ? 'later' as const : 'continue' as const, applyCount: 1 };
        if (!rebuild) return confirmed;
        assert.equal(broker.respond(pending.sessionId, pending.requestId, { behavior: 'deny' }), true);
        await original;
        void ask();
        return confirmed;
      },
      publishMarker: async (sessionId, title) => { hub.publish({ type: 'session_changed', sessionId, patch: { title } }); },
      respond: async decision => {
        answers++;
        const answer = broker.respond(pending.sessionId, pending.requestId, decision);
        if (answers === 2 && scenario === 'late duplicate') hub.publish({ type: 'interaction_dismissed', sessionId: pending.sessionId,
          requestId: pending.requestId, reason: 'resolved', decision });
        return answer;
      },
    }, AbortSignal.timeout(4000));
    if (rebuild) {
      await assert.rejects(run, /original request replaced/);
      assert.deepEqual([answers, effects, originalDecision], [0, 0, 'deny']);
    } else if (scenario === 'wrong choice') {
      await assert.rejects(run, /explicit confirmation required/);
      assert.equal(answers, 0);
    } else if (scenario === 'late duplicate') {
      await assert.rejects(run, { name: 'AssertionError' });
    } else {
      const receipt = await run;
      assert.equal(receipt.runtime, hub.replay({}).runtime);
      assert.deepEqual([receipt.readySeq, receipt.firstSeq, receipt.beforeAnswer, receipt.resolvedSeq, receipt.end], [0,1,2,3,4]);
      assert.deepEqual([answers, effects, originalDecision], [2, 1, 'allow']);
    }
  }
});

test('on reconnection the versioned stream fills the cursor gap or rejects incomplete history', { timeout: 5000 }, async t => {
  for (const loseHistory of [false,true]) {
    const hub = createEventHub();
    const server = createHostServer({ token, instanceId: host.instance, events: hub });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const scopes: string[][] = [];
    server.prependListener('request', (req: { headers: Record<string,string> }) =>
      scopes.push(['x-cindy-host-instance','x-cindy-host-owner','x-cindy-host-owner-generation'].map(k => req.headers[k])));
    const stream = upgradeEvents({ ...host, baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port }, token, AbortSignal.timeout(4000));
    t.after(async () => { server.closeAllConnections(); server.close(); await stream.return(); });
    await stream.next();
    hub.publish({ type: 'unrelated' });
    assert.equal((await stream.next()).value?.seq, 1);
    server.closeAllConnections();
    hub.publish({ type: 'unrelated' });
    if (loseHistory) hub.clear();
    if (loseHistory) await assert.rejects(stream.next(), /reset replay cursor/);
    else {
      assert.equal((await stream.next()).value?.seq, 2);
      for (const seq of [3,4,5]) {
        server.closeAllConnections();
        hub.publish({ type: 'unrelated' });
        assert.equal((await stream.next()).value?.seq, seq);
      }
    }
    assert.deepEqual(scopes, Array(loseHistory ? 2 : 5).fill([host.instance,host.owner,String(host.generation)]));
  }
});

test('interrupted replay restarts at the last delivered sequence and idle retries obey the deadline', { timeout: 5000 }, async t => {
  const cursors: (string | null)[] = [];
  const cursor = (phase: string, seq: number, reason: string | null) =>
    'data: ' + JSON.stringify({ type: 'host_stream', phase, runtime: 'r', seq, reason }) + '\n\n';
  const event = (seq: number) => 'id: ' + seq + '\ndata: ' + JSON.stringify({ type: 'sample', seq }) + '\n\n';
  const server = createServer((req, res) => {
    cursors.push(new URL(req.url!, 'http://localhost').searchParams.get('since'));
    res.writeHead(200, { 'x-cindy-event-protocol': '2' });
    if (cursors.length === 1) res.end(cursor('start', 0, 'initial') + cursor('ready', 0, 'initial') + event(1));
    else if (cursors.length === 2) res.end(cursor('start', 3, null) + event(2));
    else res.end(cursor('start', 3, null) + (cursors.length === 3 ? event(2) + event(3) : '') + cursor('ready', 3, null));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const cancel = new AbortController();
  const scope = { ...host, baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port };
  const stream = upgradeEvents(scope, token, cancel.signal);
  t.after(async () => { cancel.abort(); server.closeAllConnections(); server.close(); await stream.return(); });
  for (const seq of [0,1,2,3]) assert.equal((await stream.next()).value?.seq, seq);
  assert.deepEqual(cursors, [null, '1', '1']);
  const budget = AbortSignal.timeout(150);
  budget.addEventListener('abort', () => cancel.abort(budget.reason), { once: true });
  await assert.rejects(stream.next(), { name: /AbortError|TimeoutError/ });
  assert.ok(cursors.length <= 6, 'empty reconnects must back off');
});

const blocker = { ...pending, category: 'conversation' as const };
function banner(fault?: string): BannerProbe {
  let busy = true, applies = 0;
  const applySources: (string | null)[] = [];
  return {
    applySources: async () => applySources,
    state: async () => ({ pid: 17, versionReady: '2.0.0', taskReadable: true, active: busy ? [blocker] : [],
      pending: busy ? [pending] : [], confirmVisible: false, applyCount: applies, replacements: 0 }),
    resolve: async () => { busy = false; return 1; },
    click: async id => {
      if (!busy || fault === 'early apply') {
        applies++;
        applySources.push(fault === 'other source' ? null : id);
        if (fault === 'both sources') { applies++; applySources.push(null); }
      }
      const query = { clickId: fault === 'preread' ? 'poll' : id, busy, categories: busy && fault !== 'uncategorized' ? [blocker.category] : [] };
      return { clickId: id, query: busy && fault === 'failed query' ? null : query,
        confirmation: busy || fault === 'second confirmation' ? { clickId: id, action: 'later' } : null };
    },
  };
}
test('only the activity query caused by this click can prove deferral followed by one direct apply', async () => {
  const { input, ports } = replacement();
  const receipt = await verifySafeReplacement(input, ports, () => verifyDeferredThenApplied(banner(), blocker, '2.0.0'));
  assert.deepEqual([receipt.oldPid, receipt.newPid, receipt.applyCount], [17,29,1]);
  for (const fault of ['failed query', 'uncategorized', 'preread', 'early apply', 'second confirmation'])
    await assert.rejects(verifyDeferredThenApplied(banner(fault), blocker, '2.0.0'), { name: 'AssertionError' });
});

test('safe click rejects apply from another source even when the global count is one', async () => {
  for (const fault of ['other source', 'both sources'])
    await assert.rejects(verifyDeferredThenApplied(banner(fault), blocker, '2.0.0'), { name: 'AssertionError' }, fault);
});

test('first LaunchServices open requires effective isolation for this UID, bundle and helpers', async () => {
  const expected = { uid: 750, bundle: '/fixture/Installed App.app', image: 'ci-image', policyDigest: 'a'.repeat(64) };
  const proof: IsolationEvidence = { ...expected, targetBundle: expected.bundle, source: 'effective-policy', launch: 'LaunchServices',
    coversHelpers: true, realCredentialsDenied: true, externalNetworkDenied: true, defaultKeychainUntouched: true, searchListUntouched: true };
  let opens = 0;
  for (const delta of [{ source: 'argv' }, { launch: 'shell' }, { uid: 1 }, { targetBundle: '/other' }, { image: '' },
    { policyDigest: '' }, { coversHelpers: false }, { realCredentialsDenied: false }, { externalNetworkDenied: false },
    { defaultKeychainUntouched: false }, { searchListUntouched: false }] as Partial<IsolationEvidence>[]) {
    assert.equal((await withLaunchIsolation(expected, async () => ({ ...proof, ...delta }), async () => ++opens)).status, 'blocked');
  }
  assert.equal((await withLaunchIsolation(expected, async () => undefined, async () => ++opens)).status, 'blocked');
  assert.equal(opens, 0);
  assert.equal((await withLaunchIsolation(expected, async () => proof, async () => ++opens)).result, 1);
  await assert.rejects(withLaunchIsolation(expected, async () => proof, async () => { throw Error('open failed'); }), /open failed/);
});

function replacement(fault = '', observedHost = host) {
  const host = observedHost;
  const oldBuild = { commit: '1'.repeat(40), version: '1.0.0', target: 'darwin-arm64', region: 'cn', channel: 'release',
    bundle: '/fixture/Installed App.app', executable: '/fixture/Installed App.app/Contents/MacOS/App' };
  const newBuild = { ...oldBuild, commit: '2'.repeat(40), version: '2.0.0' };
  const old = { ...oldBuild, host, pid: 17, started: 't1', rendererPidOwner: 17, clientMode: true, protocol: 2, attachedSeq: 12 };
  const next = { ...old, ...newBuild, pid: 29, rendererPidOwner: 29, started: 't2' };
  const messages: Message[] = [{ id: 3, clientId: 'c', role: 'user' }];
  const queue = { pendingQueue: [{ clientId: 'q' }, { clientId: 'q2' }] };
  const latch = new Latch();
  const input: Replacement = { host, oldBuild, newBuild, old, session: 'task', queuedSession: 'queue',
    turn: 'first', queuedTurn: 'queued', request: latch.hold('first'), oldSnapshot: { messages, queue } };
  let reads = 0, exited = false;
  const history = (turn: string) => [...messages, { id: 4, role: 'assistant', content: replyText(turn) }];
  const ports: HandoffPorts = {
    host: async () => ++reads === 4 && fault === 'restarted' ? { ...host, instance: 'replacement' } : host,
    started: () => host.started,
    waitForOldExit: async () => { exited = true; return { pid: old.pid, started: old.started, cause: fault === 'killed' ? 'forced' : 'self' }; },
    observeReplacement: async () => fault === 'stale PID' ? { ...next, pid: old.pid, rendererPidOwner: old.pid } :
      fault === 'old version' ? { ...next, version: old.version } : fault === 'wrong executable' ? { ...next, executable: 'other' } : next,
    pushAfterAttach: async (win, marker) => ({ marker, windowPid: win.pid, seq: win.attachedSeq + (fault === 'stale push' ? 0 : 1) }),
    persisted: async () => history('first'),
    readWindow: async (_win, session) => {
      const rows = history(session === input.session ? input.turn : input.queuedTurn);
      if (fault === 'row replaced') rows[0] = { ...rows[0], id: 33 };
      return { messages: rows, queue: fault === 'queue reversed' ? { pendingQueue: queue.pendingQueue.slice().reverse() } : queue };
    },
    control: async op => {
      if (op.op === 'status') return { host: { pid: host.pid, instanceId: host.instance }, latch: latch.snapshot() };
      if (op.op === 'release') { assert.ok(exited); return { released: latch.release(op.request) }; }
      if (op.op === 'release-queue') return latch.hold(input.queuedTurn);
      if (op.event === 'turn-held') return { requestId: latch.holds.at(-1)!.id };
      assert.equal(op.event, 'turn-committed');
      latch.committed(op.turn, fault === 'double commit' ? 2 : 1);
    },
  };
  return { input, ports };
}
test('new renderer proves identity, fresh push, retained rows and ordered queue on the same Host', async () => {
  for (const fault of ['', 'restarted', 'killed', 'stale PID', 'old version', 'wrong executable', 'stale push', 'row replaced', 'queue reversed', 'double commit']) {
    const { input, ports } = replacement(fault);
    const run = verifyReplacement(input, ports, async () => {});
    if (fault) await assert.rejects(run, { name: /AssertionError|Error/ }, fault);
    else assert.deepEqual((await run).checkpoints, ['before', 'old-exit', 'model-release', 'new-attached', 'settled']);
  }
});

test('installation and executable receipts use the target platform path rules', async () => {
  for (const [target, bundle, executable] of [
    ['linux-x64', '/tmp/test app', '/tmp/test app/cindy'],
    ['win32-x64', 'C:\\Test App', 'C:\\Test App\\Cindy.exe'],
  ]) {
    const { input, ports } = replacement();
    const paths = { target, bundle, executable };
    const pair = { ...input, old: { ...input.old, ...paths }, oldBuild: { ...input.oldBuild, ...paths },
      newBuild: { ...input.newBuild, ...paths } };
    const window = await ports.observeReplacement();
    const probe = { ...ports, observeReplacement: async () => ({ ...window, ...paths }) };
    const apply = () => verifyDeferredThenApplied(banner(), blocker, pair.newBuild.version);
    assert.equal((await verifySafeReplacement(pair, probe, apply)).newPid, window.pid);
    const wrong = { ...paths, executable: 'Cindy' };
    await assert.rejects(verifySafeReplacement({ ...pair, old: { ...pair.old, ...wrong }, oldBuild: { ...pair.oldBuild, ...wrong } },
      probe, apply), /outside installation/);
  }
});

test('updater retry and manual recovery both require a usable replacement and business readback', async () => {
  const fail: RecoveryAttempt = { source: 'updater', openExit: 1, processObserved: false, windowReady: false };
  const ok = { ...fail, openExit: 0, processObserved: true, windowReady: true };
  const state = { host, pending, history: replacement().input.oldSnapshot, modelRequests: 1, modelCommits: 1 };
  const { input: pair, ports } = replacement();
  const verify = { pair, ports, readRecovered: async () => state };
  const retry = await verifyRecovery([fail,ok], false, state, state, verify);
  assert.equal(retry.status, 'updater-retry');
  assert.deepEqual(retry.continuity.oldExit, { pid: pair.old.pid, started: pair.old.started, cause: 'self' });
  assert.equal((await verifyRecovery([fail,fail,{ ...ok, source: 'user' }], true, state, state, verify)).status, 'manual-reopen');
  assert.equal((await verifyRecovery([{ ...fail, openExit: 0 }], true, state, state, verify)).status, 'process-not-started');
  assert.equal((await verifyRecovery([{ ...ok, windowReady: false }], false, state, state, verify)).status, 'window-not-ready');
  await assert.rejects(verifyRecovery([{ ...fail, openExit: 0 },ok], false, state, state, verify), /ineligible/);
  await assert.rejects(verifyRecovery([fail,ok], false, state, { ...state, pending: { ...pending, requestId: 'other' } }, verify), /did not survive/);
  await assert.rejects(verifyRecovery([fail,ok], false, state, state, { ...verify, readRecovered: async () => ({ ...state, modelCommits: 2 }) }), /did not read back/);
});

test('neither updater retry nor manual reopen can certify recovery while the old window is alive', async () => {
  const fail: RecoveryAttempt = { source: 'updater', openExit: 1, processObserved: false, windowReady: false };
  const ok = { ...fail, openExit: 0, processObserved: true, windowReady: true };
  const outcomes = [];
  for (const attempts of [[fail, ok], [fail, fail, { ...ok, source: 'user' as const }]]) {
    const { input: pair, ports } = replacement();
    const state = { host, pending, history: pair.oldSnapshot, modelRequests: 1, modelCommits: 1 };
    const probe = { pair, ports: { ...ports, waitForOldExit: async () => { throw Error('W0 still alive'); } }, readRecovered: async () => state };
    outcomes.push(await verifyRecovery(attempts, attempts.length === 3, state, state, probe).then(r => r.status, e => e.message));
  }
  assert.deepEqual(outcomes, ['W0 still alive', 'W0 still alive']);
});

test('update manifest and download refer to the same pinned payload in a strictly newer candidate', async t => {
  const { input } = replacement();
  const old = { ...input.oldBuild, repository: 'test/repo', workflow: 'desktop-package', indexSha256: 'b'.repeat(64), runId: '2', artifactId: '8', archiveSha256: 'd'.repeat(64) };
  const pair = { old, next: { ...old, ...input.newBuild, artifactId: '9' } };
  checkCandidatePair(pair, structuredClone(pair));
  assert.throws(() => checkCandidatePair(pair, { ...pair, next: { ...pair.next, runId: '3' } }));
  assert.throws(() => checkCandidatePair({ old, next: old }, { old, next: old }));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'upgrade-candidate-'));
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => { try { await stop?.(); } finally { await rm(dir, { recursive: true, force: true }); } });
  const file = path.join(dir, 'fixture.zip');
  const body = Buffer.from('synthetic package');
  await writeFile(file, body);
  const pin = { sha256: createHash('sha256').update(body).digest('hex'), size: body.length };
  await assert.rejects(async () => {
    const invalid = await serveUpgradePayload(dir, file, old, { ...pin, sha256: '0'.repeat(64) });
    await invalid.close();
  }, /differs from pin/);
  const service = await serveUpgradePayload(dir, file, pair.next, pin);
  stop = service.close;
  await writeFile(file, 'changed source');
  const manifest = await (await fetch(service.baseUrl + '/manifest-darwin-arm64.json?t=1')).json();
  assert.deepEqual(manifest.app, { version: '2.0.0', hotfix: { file: 'payload.zip', ...pin } });
  assert.equal((await fetch(service.baseUrl + '/manifest-darwin-arm64-beta.json')).status, 404);
  const bytes = await (await fetch(service.baseUrl + '/' + manifest.app.hotfix.file)).arrayBuffer();
  assert.deepEqual(Buffer.from(bytes), body);
  assert.deepEqual(await service.receipt(), { manifests: 1, downloads: 1, ...pin });
});
