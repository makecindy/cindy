import assert from 'node:assert/strict';
import net, { type AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyOriginalInteraction, upgradeEvents } from '../packaged-attach/upgrade/interaction.ts';
import { verifyDeferredThenApplied, withLaunchIsolation, type BannerProbe, type IsolationEvidence } from '../packaged-attach/upgrade/admission.ts';
import { verifyRecovery, verifyReplacement, verifySafeReplacement, type HandoffPorts, type Replacement, type RecoveryAttempt } from '../packaged-attach/upgrade/handoff.ts';
import { checkCandidatePair, serveUpgradePayload, type PackageSource } from '../packaged-attach/upgrade/candidate.ts';
import { preflight, guestRound, bannerNames } from '../packaged-attach/upgrade/mac-driver.ts';
import { checkLiveWindow, isMainDocument, waitForMacMainPage } from '../packaged-attach/upgrade/mac-renderer.ts';
import { runNativeRound, type MacRound, type RoundPorts } from '../packaged-attach/upgrade/mac-round.ts';
import { observeMacUpdate } from '../packaged-attach/upgrade/mac-update-log.ts';
import { Latch, replyText } from '../packaged-attach/latch.mts';
import type { Message } from '../packaged-attach/renderer.ts';
import { createEventHub } from '../../apps/host/src/events.mjs';
import { createHostServer } from '../../apps/host/src/server.mjs';
import { createInteractionBroker } from '../../apps/host/src/agent/interactions.mjs';

const host = { baseUrl: 'http://127.0.0.1:1', instance: 'fixture', owner: 'owner', generation: 3, pid: 101, started: '10' };
const pending = { sessionId: 'task-c', requestId: 'ask', kind: 'permission' };
const token = 'test-host-token';

test('original interaction survives window replacement; rejecting and rebuilding its ID fails before answering', { timeout: 5000 }, async t => {
  for (const scenario of ['original', 'rebuild', 'late duplicate', 'wrong choice', 'window timeout']) {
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
    if (scenario === 'window timeout') handoff.ports.observeReplacement = () => waitForMacMainPage(0, () => undefined);
    const originalProbe: RoundPorts['original'] = {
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
    };
    const run = runNativeRound('continuity', roundFixture(originalProbe), AbortSignal.timeout(4000)).then(row => {
      assert.ok('readySeq' in row.evidence);
      return row.evidence;
    });
    if (rebuild) {
      await assert.rejects(run, /original request replaced/);
      assert.deepEqual([answers, effects, originalDecision], [0, 0, 'deny']);
    } else if (scenario === 'wrong choice') {
      await assert.rejects(run, /explicit confirmation required/);
      assert.equal(answers, 0);
    } else if (scenario === 'window timeout') {
      await assert.rejects(run, { message: 'window-not-ready' });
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

test('a dropped connection before response headers resumes from the delivered cursor', { timeout: 5000 }, async t => {
  const cursors: (string | null)[] = [];
  const cursor = (phase: string, seq: number, reason: string | null) =>
    'data: ' + JSON.stringify({ type: 'host_stream', phase, runtime: 'same', seq, reason }) + '\n\n';
  const event = (seq: number) => 'id: ' + seq + '\ndata: ' + JSON.stringify({ type: 'sample', seq }) + '\n\n';
  const server = createServer((req, res) => {
    cursors.push(new URL(req.url!, 'http://localhost').searchParams.get('since'));
    if (cursors.length === 2 || cursors.length === 3) { req.socket.destroy(); return; }
    res.writeHead(200, { 'x-cindy-event-protocol': '2' });
    if (cursors.length === 1) res.end(cursor('start', 0, 'initial') + cursor('ready', 0, 'initial') + event(1));
    else res.end(cursor('start', 2, null) + event(2) + cursor('ready', 2, null));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const stream = upgradeEvents({ ...host, baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port },
    token, AbortSignal.timeout(4000));
  t.after(async () => { server.closeAllConnections(); server.close(); await stream.return(); });
  for (const seq of [0,1,2]) assert.equal((await stream.next()).value?.seq, seq);
  assert.deepEqual(cursors, [null, '1', '1', '1']);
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
  await writeFile(file, body);
  const linux = await serveUpgradePayload(dir, file, { ...pair.next, target: 'linux-x64' }, pin, 'installer');
  try { assert.deepEqual((await (await fetch(linux.baseUrl + '/manifest-linux-x64.json')).json()).app.installer, { file: 'cindy-update.deb', ...pin });
    assert.deepEqual(Buffer.from(await (await fetch(linux.baseUrl + '/cindy-update.deb')).arrayBuffer()), body); } finally { await linux.close(); }
});

test('native swap evidence is scoped to fresh log bytes, the installation and the original process', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mac-update-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'update.log');
  const bundle = '/fixture/Applications/Test App.app';
  const old = { pid: 17, started: 'old', bundle, executable: bundle + '/Contents/MacOS/Test' };
  const prefix = ['Update script started, waiting for PID 17', 'target app="' + bundle + '" appName="Test App"',
    'Process 17 exited, waiting for filesystem to settle', 'ditto exit code: 0', 'Removing old app: ' + bundle,
    'Moving new app into place', 'mv exit code: 0', 'Starting app: open "' + bundle + '" --args "--xdt-update-relaunch"'];
  const lines = (values: string[]) => values.map(s => '[fixture] ' + s + '\n').join('');
  const success = [...prefix, 'open exit code: 0', 'PROCESS VERIFIED: Test App main process is running; window activation is a separate presentation state', 'Cleanup done'];
  await writeFile(file, lines(success));
  let alive = true;
  const witness = () => observeMacUpdate(file, old, Date.now() + 1000, () => alive ? { ...old, parent: 1 } : null);
  const observer = await witness();
  await appendFile(file, lines([...prefix, 'open exit code: 1', 'initial open failed (exit 1), still not up after 15s — retrying open',
    'PROCESS START FAILED: Test App NOT running 30s after open — likely Gatekeeper-blocked or new bundle is corrupt', 'Cleanup done']));
  await assert.rejects(observer.waitForOldExit(), /still alive/);
  alive = false;
  assert.deepEqual(await observer.waitForOldExit(), { pid: 17, started: 'old', cause: 'self' });
  assert.deepEqual(await observer.finish(), { firstOpenExit: 1, updaterRetried: true, processStartFailed: true });
  for (const [index, bad] of [[0, 'Update script started, waiting for PID 18'], [1, 'target app="another" appName="Test App"'],
    [2, 'PID 17 still alive after 120s — exit appears hung, sending SIGKILL'], [6, 'mv exit code: 1']] as const) {
    alive = true;
    const fresh = await witness();
    await appendFile(file, lines(success.map((s, i) => index === i ? bad : s)));
    await assert.rejects(fresh.finish());
  }
  await t.test('rejects replacement of the initial bytes on the same inode', async () => {
    await writeFile(file, 'A' + 'x'.repeat(10999));
    const fresh = await witness();
    await writeFile(file, 'B' + 'x'.repeat(10999) + lines(success));
    await assert.rejects(fresh.finish(), /boundary/);
  });
  await t.test('requires one complete product outcome for this application', async () => {
    const complete = await witness();
    await appendFile(file, lines(success));
    assert.deepEqual(await complete.finish(), { firstOpenExit: 0, updaterRetried: false, processStartFailed: false });
    for (const outcomes of [['PROCESS VERIFIED:'], [success.at(-2)!.replace('Test App', 'Other')],
      [success.at(-2)!, 'PROCESS START FAILED: Test App NOT running']]) {
      const fresh = await witness();
      await appendFile(file, lines([...prefix, 'open exit code: 0', ...outcomes, 'Cleanup done']));
      await assert.rejects(fresh.finish(), /outcome/);
    }
  });
});

test('a live image challenge precedes first open and unsigned or stale observations leave it blocked', async t => {
  const { withMacUpgradeGuest, macPolicyDigest } = await import('../packaged-attach/upgrade/mac-observers.ts');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'upgrade-share-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keys = generateKeyPairSync('ed25519');
  const rawKey = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const expected = { uid: 501, image: 'a'.repeat(64), policyDigest: macPolicyDigest(), bundle: '/Users/lab/Applications/Test App.app',
    tag: 'up-' + randomUUID().replaceAll('-', ''), publicKey: rawKey };
  const local = { uid: 501, consoleUid: 501, guest: true, tag: expected.tag, fileSystem: 'virtiofs', home: '/Users/lab', targetBundle: expected.bundle };
  let opens = 0;
  for (const defect of ['none', 'unsigned', 'replay', 'network', 'share', 'socket', 'usb', 'disk', 'image', 'ordinary-file', 'console', 'symlink', 'switch', 'wrong-tag', 'missing', 'purpose', 'version', 'ambiguous', 'extra', 'envelope', 'duplicate-envelope']) {
    let inspections = 0;
    const result = await withMacUpgradeGuest(expected, dir, () => { opens++; return Promise.resolve('opened'); }, {
      local: async () => ({ ...local, ...(defect === 'symlink' && { targetBundle: '/outside' }),
        ...(defect === 'switch' && ++inspections > 1 && { consoleUid: 503 }), ...(defect === 'ordinary-file' && { fileSystem: 'apfs' }),
        ...(defect === 'wrong-tag' && { tag: 'other' }), ...(defect === 'console' && { consoleUid: 502 }) }),
      async waitReply(nonce, file) {
        if (defect === 'missing') throw Error('no witness');
        assert.equal(await readFile(path.join(dir, 'ask-' + nonce), 'utf8'), '');
        const fields = { purpose: defect === 'purpose' ? 'other-job' : 'cindy.mac-upgrade.image-witness',
          version: defect === 'version' ? 2 : 1, ...(defect === 'extra' && { protocolVersion: 9 }), nonce: defect === 'replay' ? randomUUID() : nonce, tag: expected.tag,
          disk: defect === 'image' ? 'f'.repeat(64) : expected.image, running: true,
          network: Number(defect === 'network'), sockets: Number(defect === 'socket'), consoles: 0, usb: Number(defect === 'usb'),
          shares: defect === 'share' ? 2 : 1, disks: defect === 'disk' ? 2 : 1 };
        const json = JSON.stringify(fields);
        const body = Buffer.from(defect === 'ambiguous' ? '{"version":2,' + json.slice(1) : json);
        const signature = sign(null, body, defect === 'unsigned' ? generateKeyPairSync('ed25519').privateKey : keys.privateKey);
        const envelope = JSON.stringify({ payload: body.toString('base64'), signature: signature.toString('base64'), ...(defect === 'envelope' && { purpose: 'other-job' }) });
        await writeFile(file, defect === 'duplicate-envelope' ? '{"payload":"other",' + envelope.slice(1) : envelope);
      },
    });
    assert.equal(result.status, defect === 'none' ? 'opened' : 'blocked', defect);
    assert.equal(opens, 1, defect);
  }
});

test('only the successor PID and its standard main web window can witness a fresh marker', async () => {
  const { observeMacSuccessor } = await import('../packaged-attach/upgrade/mac-observers.ts');
  const bundle = '/Users/lab/Applications/Test App.app', executable = bundle + '/Contents/MacOS/Test';
  const expected = { bundle, executable, version: '2.0', commit: 'b'.repeat(40), pid: 102, oldPid: 101, started: 'os-start-2' };
  const frame = { pid: 102, axPid: 102, bundle, executable, started: expected.started, bundleVersion: '2.0',
    commit: expected.commit, main: true, standard: true, document: bundle + '/Contents/Resources/app.asar/.vite/renderer/main_window/index.html' };
  for (const defect of ['none', 'missing', 'lost', 'old-pid', 'other-owner', 'reused-pid', 'aux-window', 'not-main', 'stale-marker', 'wrong-document', 'wrong-bundle', 'disk-version', 'wrong-commit', 'changed-after']) {
    let sent = 0;
    const result = await observeMacSuccessor(expected, async () => { sent++; }, async (_target, marker) => {
      if (defect === 'missing' || defect === 'lost') return undefined;
      return { ...frame, ...(defect === 'old-pid' && { pid: 101 }), ...(defect === 'other-owner' && { axPid: 77 }),
        ...((defect === 'reused-pid' || defect === 'changed-after' && marker) && { started: 'other' }),
        ...(defect === 'aux-window' && { standard: false }), ...(defect === 'not-main' && { main: false }),
        ...(defect === 'wrong-document' && { document: bundle + '/else/main_window/index.html' }),
        ...(defect === 'wrong-bundle' && { bundle: '/other.app' }), ...(defect === 'disk-version' && { bundleVersion: '1.0' }),
        ...(defect === 'wrong-commit' && { commit: 'c'.repeat(40) }), marker: defect === 'stale-marker' ? '' : marker };
    }, defect === 'missing' ? 'preflight' : 'replacement');
    assert.equal(result.status, defect === 'none' ? 'observed' : defect === 'missing' ? 'blocked' : 'failed', defect);
    assert.equal(sent, Number(['none','stale-marker','changed-after'].includes(defect)), defect);
  }
  const original = { ...expected };
  const reads: number[] = [];
  const frozen: boolean[] = [];
  const swapped = await observeMacSuccessor(original, async () => {
    Object.assign(original, { pid: original.oldPid, started: 'old' });
  }, async (pin, marker) => {
    reads.push(pin.pid);
    frozen.push(Object.isFrozen(pin));
    return { ...frame, marker, pid: original.pid, axPid: original.pid, started: original.started };
  });
  assert.equal(swapped.status, 'failed', JSON.stringify(swapped));
  assert.deepEqual(reads, [expected.pid, expected.pid]);
  assert.deepEqual(frozen, [true, true]);
});

test('the image witness measures cloned bytes and emits a guest-verifiable envelope', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64' || Number.parseInt(os.release()) < 24, timeout: 60_000,
}, async t => {
  const { withMacUpgradeGuest, macPolicyDigest } = await import('../packaged-attach/upgrade/mac-observers.ts');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'upgrade-image-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'image-fixture');
  await promisify(execFile)('/usr/bin/xcrun', ['swiftc', '-target', 'arm64-apple-macos15.0', '-parse-as-library',
    'scripts/packaged-attach/upgrade/MacUpgradeImageWitness.swift', 'scripts/__tests__/fixtures/mac-upgrade-image.swift', '-o', binary]);
  const archive = path.join(dir, 'archive-fixture');
  await promisify(execFile)('/usr/bin/xcrun', ['swiftc', '-D', 'UPGRADE_RECEIPT_TEST', '-target', 'arm64-apple-macos15.0', '-parse-as-library',
    'scripts/packaged-attach/upgrade/MacUpgradeImageWitness.swift', 'scripts/packaged-attach/upgrade/mac-vm-run.swift',
    'scripts/__tests__/fixtures/mac-upgrade-receipt.swift', '-o', archive]);
  await promisify(execFile)(archive);
  const windowFixture = path.join(dir, 'window-fixture');
  const entry = path.join(dir, 'main.swift');
  await copyFile('scripts/packaged-attach/upgrade/mac-guest-observation.swift', entry);
  await promisify(execFile)('/usr/bin/xcrun', ['swiftc', '-D', 'MAC_UPGRADE_WINDOW_FIXTURE', entry, 'scripts/__tests__/fixtures/mac-upgrade-window.swift', '-o', windowFixture]);
  assert.equal((await promisify(execFile)(windowFixture)).stdout.trim(), '[0, 0, 0, 1]', 'AXValue reads per window');
  const tag = 'up-' + randomUUID().replaceAll('-', '');
  const bundle = '/Users/lab/Applications/Test.app';
  const expected = { uid: 501, bundle, image: createHash('sha256').update('synthetic disk').digest('hex'),
    policyDigest: macPolicyDigest(), tag, publicKey: (await promisify(execFile)(binary, [dir, 'prepare'])).stdout.trim() };
  const result = await withMacUpgradeGuest(expected, dir, async () => 1, {
    local: async () => ({ uid: 501, consoleUid: 501, guest: true, tag, fileSystem: 'virtiofs', home: '/Users/lab', targetBundle: bundle }),
    async waitReply(nonce) {
      await promisify(execFile)(binary, [dir, tag, nonce]);
    },
  });
  assert.deepEqual(result, { status: 'opened', result: 1 });
});

function roundFixture(original: RoundPorts['original']): RoundPorts {
  const state = { host: original.replacement.host, pending, history: original.replacement.oldSnapshot, modelRequests: 1, modelCommits: 0 };
  const fail: RecoveryAttempt = { source: 'updater', openExit: 1, processObserved: false, windowReady: false };
  const ok: RecoveryAttempt = { ...fail, openExit: 0, processObserved: true, windowReady: true };
  return { original, banner: banner(), blocker, token, log: {
    waitForOldExit: async () => { const exit = await original.handoff.waitForOldExit(); assert.equal(exit.cause, 'self'); return { ...exit, cause: 'self' }; },
    finish: async () => ({ firstOpenExit: 0, updaterRetried: false, processStartFailed: false }) },
    failureSnapshot: async () => state, observeFirstFailure: async () => state, launchAttempts: async () => [fail, ok],
    manualOpen: async () => ({ ...ok, source: 'user' }), readRecovered: async () => state, seal: async () => {} };
}

test('native upgrade binds safe application, old exit, automatic retry and one eligible manual reopen', async () => {
  for (const round of ['safe','updater-retry','manual-reopen'] as const) {
    for (const fault of ['', 'old alive', 'wrong log', 'early manual', 'process without window', 'log observed process', 'window timeout']) {
      if (['early manual','process without window','log observed process'].includes(fault) && round !== 'manual-reopen') continue;
      if (fault === 'window timeout' && round !== 'safe') continue;
      const { input, ports } = replacement(fault === 'old alive' ? 'killed' : '');
      if (fault === 'window timeout') ports.observeReplacement = () => waitForMacMainPage(0, () => undefined);
      const unused = () => { throw Error('unexpected call'); };
      const p = roundFixture({ replacement: input, handoff: ports, start: unused, pending: unused, publishMarker: unused, respond: unused,
        confirmUpgrade: async id => ({ clickId: id, confirmationClickId: id, choice: 'continue', applyCount: 1 }) });
      let manual = 0;
      const open = p.manualOpen;
      p.manualOpen = () => { manual++; return open(); };
      const retry = round !== 'safe', failed = round === 'manual-reopen';
      p.log.finish = async () => ({ firstOpenExit: fault === 'wrong log' ? 2 : Number(retry), updaterRetried: retry, processStartFailed: failed && fault !== 'log observed process' });
      if (failed && fault !== 'early manual') {
        const [first] = await p.launchAttempts(2);
        p.launchAttempts = async () => [first, { ...first, processObserved: fault === 'process without window' }];
      }
      const run = runNativeRound(round, p, AbortSignal.timeout(3000));
      if (fault === 'process without window' || fault === 'window timeout') await assert.rejects(run, { message: 'window-not-ready' });
      else if (fault) await assert.rejects(run);
      else assert.equal((await run).round, round);
      assert.equal(manual, Number(failed && !fault));
    }
  }
});

test('pins, dedicated image and live renderer version are independent prerequisites', async () => {
  const pins = { candidate: 'a'.repeat(40), baseline: 'b'.repeat(40), artifact: '12', candidateArtifact: '13', round: 'safe' as const };
  const image = { driver: pins.candidate, profile: '', log: '', hostDigest: '', old: {} as PackageSource, next: {} as PackageSource,
    share: '/fixture/share', target: { uid: 501, bundle: '/fixture/Test.app', image: 'image', policyDigest: '', tag: 'tag', publicKey: 'key' } };
  for (const key of ['candidate','baseline','artifact','candidateArtifact','round'])
    assert.equal(preflight({ ...pins, [key]: '' }, image)?.reason, 'immutable-candidates');
  for (const change of [{ share: '' }, ...['image','tag','publicKey'].map(key => ({ target: { ...image.target, [key]: '' } }))])
    assert.equal(preflight(pins, { ...image, ...change })?.reason, 'dedicated-image-or-mailbox');
  assert.equal(preflight(pins)?.status, 'blocked');
  if (process.env.CINDY_TEST_HEADLESS_ONLY === '1') assert.equal((await guestRound(pins)).status, 'blocked');
  const document = 'file:///Applications/Test.app/Contents/Resources/app.asar/.vite/renderer/main_window/index.html';
  assert.ok(isMainDocument(document + '#/cc-agent/new', document));
  for (const url of [document + '?q=1#/cc-agent/new', document + '.bak#/cc-agent/new', 'https://localhost/#/cc-agent/new'])
    assert.equal(isMainDocument(url, document), false);
  assert.ok(bannerNames(['ariaExpanded'], '2.0').includes('重启以应用更新 2.0'));
  assert.ok(bannerNames(['cancelAria'], '').includes('取消更新'));
  const build = replacement().input.newBuild;
  const live = { owner: host.owner, client: true, version: build.version };
  checkLiveWindow(live, build, host);
  assert.throws(() => checkLiveWindow({ ...live, version: '1.0' }, build, host), /running app version/);
  assert.throws(() => checkLiveWindow({ ...live, owner: 'another' }, build, host));
});

test('guest measurement socket is private from its first bind', { skip: process.platform === 'win32' }, async t => {
  const { serveGuestMeasurements } = await import('../packaged-attach/upgrade/mac-guest-entry.ts');
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'obs-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  await chmod(base, 0o755);
  await assert.rejects(serveGuestMeasurements(path.join(base, 'wide.sock'), randomUUID(), 'safe'));
  const listen = net.Server.prototype.listen, mask = process.umask(0), modes: number[] = [];
  net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
    const server = Reflect.apply(listen, this, args) as net.Server;
    modes.push(lstatSync(String(args[0])).mode & 0o777);
    return server;
  } as typeof listen;
  try {
    await mkdir(path.join(base, 'existing'), { mode: 0o700 });
    for (const dir of ['existing', 'created']) await (await serveGuestMeasurements(path.join(base, dir, 'observer.sock'), randomUUID(), 'safe'))();
  } finally { net.Server.prototype.listen = listen; process.umask(mask); }
  assert.deepEqual(modes, [0o600, 0o600]);
  assert.equal(lstatSync(path.join(base, 'created')).mode & 0o777, 0o700);
});

const guestScenarios = ['safe','continuity','updater-retry','manual-reopen','mixed apply','replay click','unknown origin','window without readiness',
  'changed at first failure','no sources','retry other process','manual other process','late apply','late manual events','manual never ends','concurrent prepare'] as const;
for (const scenario of guestScenarios) test('guest measurement socket ' + scenario, { timeout: 20000, skip: process.platform === 'win32' }, async t => {
  const { serveGuestMeasurements } = await import('../packaged-attach/upgrade/mac-guest-entry.ts');
  const { startImageObserver } = await import('../packaged-attach/upgrade/mac-guest-entry.ts');
  const { instrumentation } = await import('../packaged-attach/upgrade/mac-driver.ts');
  const dir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'obs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  {
    const round = ['window without readiness','changed at first failure','manual other process','late manual events','manual never ends'].includes(scenario)
      ? 'manual-reopen' : scenario === 'retry other process' ? 'updater-retry'
      : ['mixed apply','replay click','unknown origin','no sources','late apply','concurrent prepare'].includes(scenario) ? 'safe' : scenario as MacRound;
    const hub = createEventHub(), broker = createInteractionBroker({ hub });
    const server = createHostServer({ token, instanceId: host.instance, events: hub });
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    const scope = { ...host, baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port };
    const { input, ports } = replacement('', scope), abort = t.signal;
    const entered = Promise.withResolvers<void>();
    const snapshot = () => ({ host:scope, pending, history:input.oldSnapshot, modelRequests:1, modelCommits:0 });
    const run = randomUUID(), socket = path.join(dir, 'observer.sock');
    let emit!: Parameters<import('../packaged-attach/upgrade/mac-guest-entry.ts').GuestSources['arm']>[1];
    let lastId = '';
    const ok: RecoveryAttempt = { source:'updater',openExit:0,processObserved:true,windowReady:true };
    const fail: RecoveryAttempt = { source:'updater',openExit:1,processObserved:false,windowReady:false };
    let attempt = 0;
    const calls = { prepare: 0, resolve: 0 }, held = Promise.withResolvers<void>(), launched = scenario.endsWith('other process') ? { pid:31, birth:'other' } : { pid:29, birth:'t2' };
    function sample(a: RecoveryAttempt) {
      attempt++;
      emit({kind:'open-start',attempt,source:a.source});
      const firstState = snapshot();
      if (attempt === 1 && scenario === 'changed at first failure') firstState.modelCommits++;
      emit({kind:'open-exit',attempt,code:a.openExit,failureState:firstState});
      if (a.processObserved) emit({kind:'main-start',attempt,...launched});
      if (a.windowReady) emit({kind:'main-ready',attempt,...launched});
      emit({kind:'observation-end',attempt,failureState:snapshot()});
    }
    const child = scenario === round || scenario === 'late apply' || scenario === 'late manual events';
    const start = child ? startImageObserver : (...args: Parameters<typeof startImageObserver>) => serveGuestMeasurements(...args, 300);
    const close = scenario === 'no sources' ? await serveGuestMeasurements(socket,run,round) : await start(socket, run, round, {
      capabilities: async () => ['native-launch-events','renderer-inspector','original-invocation','click-correlation','synthetic-owner','model-queue-latches','native-open-fault'],
      arm: async (_, listener) => { emit = listener; },
      nextLaunch: async old => ({ pid:old ? 29 : 17,birth:old ? 't2':'t1',inspectorPort:9222 }),
      subscription: async () => ({ protocol:2,seq:12,instance:scope.instance,generation:scope.generation }),
      prepare: async () => {
        calls.prepare++;
        if (calls.prepare > 1) held.resolve();
        if (scenario === 'concurrent prepare') await held.promise;
        return { ...input, blocker };
      },
      observeClick: async id => { lastId = id; },
      bannerState: async () => ({ pid:17,versionReady:'2.0.0',taskReadable:true,active:broker.hasPending(pending.sessionId) ? [blocker] : [],
        pending:broker.hasPending(pending.sessionId) ? [pending] : [],confirmVisible:false,replacements:0 }),
      resolve: async () => { calls.resolve++; assert.ok(broker.respond(pending.sessionId,pending.requestId,{ kind:'permission',behavior:'allow' })); return 1; },
      snapshot: async () => snapshot(), latch: value => ports.control(value as Record<string,string>), waitPending:() => entered.promise,
      requestPermission: async request => {
        const result = broker.requestHost(pending.sessionId, request, abort, {isCurrent:() => true});
        entered.resolve();
        return await result as {kind:string; behavior:string};
      },
      seal: async () => {},
    });
    const call = instrumentation(socket, run, abort);
    try {
      const caps = await call<string[]>('capabilities',{round});
      if (scenario === 'no sources') { assert.deepEqual(caps,[]); await assert.rejects(call('next-launch',{})); return; }
      assert.ok(caps.includes('original-invocation'));
      await call('arm-launch-observer',{ ...scope, round, bundle:input.old.bundle });
      await call('next-launch',{oldPid:0,bundle:input.old.bundle});
      if (scenario === 'concurrent prepare') {
        const settled = async (op: string, value: object) => {
          const both = [call(op,value), call(op,value)];
          for (const reply of both) reply.catch(() => {}).finally(() => held.resolve());
          return (await Promise.allSettled(both)).map(r => r.status).sort();
        };
        assert.deepEqual(await settled('prepare-business',{round,pid:17}), ['fulfilled','rejected']);
        assert.deepEqual(await settled('resolve-blocker',pending), ['fulfilled','rejected']);
        assert.deepEqual(calls, { prepare: 1, resolve: 1 });
        return;
      }
      await call('prepare-business',{round,pid:17});
      const click = async <T,>(id:string, choice:'later'|'continue') => {
        await call('observe-banner-click',{id,pid:17});
        assert.equal(lastId,id);
        const busy = broker.hasPending(pending.sessionId), pid = 17;
        emit({kind:'click-query',pid,id,busy,categories:busy ? ['conversation'] : []});
        if (busy) emit({kind:'confirmation',pid,id,action:'shown'});
        if (await call('banner-confirmation-shown',{id})) emit({kind:'confirmation',pid,id,action:choice});
        if (!busy || choice === 'continue') {
          emit({kind:'apply',pid,id:scenario === 'unknown origin' ? null : id});
          if (scenario === 'mixed apply') emit({kind:'apply',pid,id:null});
          if (round === 'updater-retry' || round === 'manual-reopen') {
            sample(fail);
            sample(round === 'updater-retry' ? ok : { ...fail, processObserved:scenario === 'window without readiness' });
          }
        }
        const result = await call<T>('observed-banner-result',{id,choice});
        if (scenario === 'replay click') await assert.rejects(call('observe-banner-click',{id,pid:17}));
        return result;
      };
      const original: RoundPorts['original'] = {
        replacement:input, handoff:{ ...ports, control: value => call('model-latch',value), async observeReplacement() {
          const w = await ports.observeReplacement(), launch = await call<{pid:number; birth:string}>('next-launch',{oldPid:17,bundle:input.old.bundle});
          assert.ok(launch.pid === w.pid && launch.birth === w.started);
          return w;
        } },
        start:() => ({result:call('invoke-original',pending),effects:() => call('original-effect-count',pending)}),
        pending:async () => { assert.equal(broker.pending(pending.sessionId)[0].requestId,pending.requestId); return pending; },
        confirmUpgrade:id => click(id,'continue'),respond:async d => broker.respond(pending.sessionId,pending.requestId,d),
        publishMarker:async (sessionId,title) => { hub.publish({type:'session_changed',sessionId,patch:{title}}); },
      };
      const rp = roundFixture(original);
      rp.banner = { state:() => call('banner-state'),click,resolve:p => call('resolve-blocker',p),applySources:() => call('apply-sources') };
      rp.failureSnapshot = () => call('business-snapshot');
      rp.observeFirstFailure = () => call('snapshot-at-first-open-failure');
      rp.launchAttempts = count => call('native-open-attempts',{count});
      rp.manualOpen = () => {
        // real-wait: 复现评审中晚 80 ms 到达的合法手工启动事件，验证有界等待
        if (scenario === 'late manual events') setTimeout(() => sample({...ok,source:'user'}), 80);
        else if (scenario !== 'manual never ends') sample({...ok,source:'user'});
        return call('manual-launch-attempt');
      };
      rp.readRecovered = () => call('business-snapshot');
      let sealed: { effects: number } | undefined;
      rp.seal = async attempts => { sealed = await call('seal-observation',{round,attempts}); };
      rp.log.finish = async () => {
        if (scenario === 'late apply') emit({kind:'apply',pid:17,id:lastId});
        return {firstOpenExit:round.includes('retry') || round === 'manual-reopen' ? 1:0,
          updaterRetried:round.includes('retry') || round === 'manual-reopen',processStartFailed:round === 'manual-reopen'};
      };
      const receipt = runNativeRound(round,rp,abort);
      const refused = { 'window without readiness': /window-not-ready/, 'mixed apply': /contradicting-evidence/, 'unknown origin': /contradicting-evidence/,
        'late apply': /contradicting-evidence/, 'manual never ends': /observation-timeout/, 'retry other process': /measurement rejected/,
        'manual other process': /measurement rejected/ } as Record<string, RegExp>;
      if (child && scenario !== 'late apply' || scenario === 'replay click') {
        assert.equal((await receipt).round,round);
        assert.equal(sealed?.effects,Number(round === 'continuity' || round === 'safe'));
        await assert.rejects(call('apply-sources',{}), /rejected/);
      } else await assert.rejects(receipt, refused[scenario] ?? Error);
    } finally {
      broker.dispose(); await close();
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});
