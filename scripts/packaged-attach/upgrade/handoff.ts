import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { compareAppUpdateVersions } from '../../../apps/desktop/src/main/updateVersionPolicy.ts';
import { checkCounts, countReplies } from '../latch.mts';
import type { Control } from '../contract.mts';
import type { Message, Projection } from '../renderer.ts';
import { checkRetainedMessages } from '../window-checks.ts';
import { completeWhileClosed } from '../window-task-latch.ts';
import type { verifyDeferredThenApplied } from './admission.ts';
import type { Subscription } from './interaction.ts';

export type UpgradeHost = Subscription & { pid: number; started: string };
export type Build = { version: string; commit: string; region: string; target: string; channel: string };
export type Candidate = Build & { bundle: string; executable: string };
export type WindowObservation = Candidate & { pid: number; started: string; rendererPidOwner: number;
  host: UpgradeHost; clientMode: boolean; protocol: number; attachedSeq: number };
type Snapshot = { messages: Message[]; queue: Projection };
export type Replacement = {
  old: WindowObservation; oldBuild: Candidate; newBuild: Candidate; host: UpgradeHost;
  session: string; queuedSession: string; turn: string; queuedTurn: string; request: string; oldSnapshot: Snapshot;
};
export interface HandoffPorts {
  control: Control;
  host(): Promise<UpgradeHost>;
  started(pid: number): string | undefined;
  waitForOldExit(): Promise<{ pid: number; started: string; cause: 'self' | 'forced' | 'driver' }>;
  observeReplacement(): Promise<WindowObservation>;
  pushAfterAttach(window: WindowObservation, marker: string): Promise<{ marker: string; windowPid: number; seq: number }>;
  persisted(session: string): Promise<Message[]>;
  readWindow(window: WindowObservation, session: string, queuedSession: string): Promise<Snapshot>;
}

function checkWindow(window: WindowObservation, build: Candidate, host: UpgradeHost) {
  for (const key of ['version', 'commit', 'region', 'target', 'channel', 'bundle', 'executable'] as const) {
    assert.ok(build[key] && window[key] === build[key], 'window build or path mismatch: ' + key);
  }
  const paths = build.target.startsWith('win32-') ? path.win32 : path.posix;
  const entry = paths.relative(build.bundle, build.executable);
  assert.ok(paths.isAbsolute(build.bundle) && paths.isAbsolute(build.executable) && entry && !paths.isAbsolute(entry) && entry.split(paths.sep)[0] !== '..', 'executable outside installation');
  assert.deepEqual(window.host, host, 'window attached to a different Host');
  assert.ok(window.clientMode && window.protocol === 2 && window.started && Number.isSafeInteger(window.attachedSeq) && window.attachedSeq >= 0);
  assert.ok(Number.isSafeInteger(window.pid) && window.pid > 0 && window.rendererPidOwner === window.pid, 'renderer belongs to another process');
  return entry;
}

export type WindowPair = Pick<Replacement, 'host' | 'old' | 'oldBuild' | 'newBuild'>;
type WindowPorts = Pick<HandoffPorts, 'host' | 'waitForOldExit' | 'observeReplacement' | 'pushAfterAttach'>;

function oldWindowEntry({ old, oldBuild, newBuild, host }: WindowPair) {
  assert.equal(compareAppUpdateVersions(newBuild.version, oldBuild.version), 'newer');
  for (const key of ['region', 'channel', 'target'] as const) assert.equal(oldBuild[key], newBuild[key]);
  assert.ok(host.started && host.pid > 0 && host.instance && host.owner && Number.isSafeInteger(host.generation) && host.generation >= 0);
  assert.equal(oldBuild.bundle, newBuild.bundle, 'update changed installation location');
  return checkWindow(old, oldBuild, host);
}

async function witnessOldExit(old: WindowObservation, ports: Pick<HandoffPorts, 'waitForOldExit'>) {
  const exit = await ports.waitForOldExit();
  assert.deepEqual(exit, { pid: old.pid, started: old.started, cause: 'self' });
  return exit;
}

async function newWindow(pair: WindowPair, ports: WindowPorts) {
  const next = await ports.observeReplacement();
  const newEntry = checkWindow(next, pair.newBuild, pair.host);
  assert.notEqual(next.pid, pair.old.pid, 'stale window receipt');
  assert.deepEqual(await ports.host(), pair.host, 'Host changed on attachment');
  const marker = randomUUID();
  const push = await ports.pushAfterAttach(next, marker);
  assert.ok(push.marker === marker && push.windowPid === next.pid && Number.isSafeInteger(push.seq) && push.seq > next.attachedSeq,
    'missing fresh business event in new renderer');
  return { next, newEntry, pushSeq: push.seq };
}

export async function verifySafeReplacement(pair: WindowPair, ports: WindowPorts,
  apply: () => Promise<Awaited<ReturnType<typeof verifyDeferredThenApplied>>>) {
  const oldEntry = oldWindowEntry(pair);
  assert.deepEqual(await ports.host(), pair.host);
  const banner = await apply();
  assert.equal(banner.oldPid, pair.old.pid);
  assert.equal(banner.version, pair.newBuild.version);
  await witnessOldExit(pair.old, ports);
  assert.deepEqual(await ports.host(), pair.host);
  const { next, newEntry, pushSeq } = await newWindow(pair, ports);
  assert.deepEqual(await ports.host(), pair.host);
  return { ...banner, newPid: next.pid, instance: pair.host.instance, hostPid: pair.host.pid, oldEntry, newEntry, pushSeq };
}

export async function verifyReplacement(input: Replacement, ports: HandoffPorts, apply: () => Promise<void>,
  onReopened?: () => Promise<void>) {
  const { host, old, session, queuedSession, turn, queuedTurn } = input;
  assert.ok(session && queuedSession && session !== queuedSession && turn && queuedTurn && queuedTurn !== turn);
  const oldEntry = oldWindowEntry(input);
  const checkpoints: string[] = [];
  async function checkHost(stage: string) {
    assert.deepEqual(await ports.host(), host, 'Host changed at ' + stage);
    checkpoints.push(stage);
  }
  await checkHost('before');
  const snapshot = (await ports.control({ op: 'status' })).latch;
  checkCounts(snapshot, 'held turn', turn, { requests: 1, commits: 0 });
  assert.ok(snapshot.holds.some((h: { turn: string; id: string; released: boolean }) =>
    h.turn === turn && h.id === input.request && !h.released), 'wrong model request');
  await apply();
  await completeWhileClosed({ before: { hostInstance: host.instance, hostPid: host.pid, hostStarted: host.started },
    session, turn, request: input.request, started: pid => ports.started(pid),
    close: async () => {
      await witnessOldExit(old, ports);
      await checkHost('old-exit');
    },
    control: async command => {
      if (command.op === 'release') await checkHost('model-release');
      return ports.control(command);
    } });
  const committed = await ports.persisted(session);
  checkRetainedMessages(input.oldSnapshot.messages, committed);
  assert.equal(countReplies(committed, turn), 1);
  const { next, newEntry, pushSeq } = await newWindow(input, ports);
  checkpoints.push('new-attached');
  const reopened = await ports.readWindow(next, session, queuedSession);
  checkRetainedMessages(committed, reopened.messages);
  assert.equal(countReplies(reopened.messages, turn), 1);
  const ids = input.oldSnapshot.queue.pendingQueue.map(row => row.clientId);
  assert.ok(ids.length && ids.every(Boolean) && new Set(ids).size === ids.length);
  assert.deepEqual(reopened.queue.pendingQueue.map(row => row.clientId), ids);
  checkCounts((await ports.control({ op: 'status' })).latch, 'before queue release', queuedTurn, { requests: 0, commits: 0 });
  await onReopened?.();
  await ports.control({ op: 'release-queue', session: queuedSession, turn: queuedTurn });
  const queued = await ports.control({ op: 'wait', event: 'turn-held', turn: queuedTurn });
  assert.ok(queued.requestId && queued.requestId !== input.request);
  assert.equal((await ports.control({ op: 'release', request: queued.requestId })).released, true);
  await ports.control({ op: 'wait', event: 'turn-committed', session: queuedSession, turn: queuedTurn });
  assert.equal((await ports.control({ op: 'release', request: input.request })).released, false);
  assert.equal(countReplies((await ports.readWindow(next, queuedSession, queuedSession)).messages, queuedTurn), 1);
  const final = (await ports.control({ op: 'status' })).latch;
  for (const name of [turn, queuedTurn]) checkCounts(final, 'final counts', name, { requests: 1, commits: 1 });
  await checkHost('settled');
  return { hostPid: host.pid, instance: host.instance, generation: host.generation, started: host.started,
    oldPid: old.pid, newPid: next.pid, oldStarted: old.started, newStarted: next.started,
    oldEntry, newEntry, oldVersion: old.version, newVersion: next.version, commit: next.commit, pushSeq, checkpoints,
    modelSession: session, modelRequest: input.request, queuedSession, heldCommits: 1, queuedCommits: 1 };
}

export type RecoveryAttempt = { source: 'updater' | 'user'; openExit: number; processObserved: boolean; windowReady: boolean };
export type FailedLaunchState = { host: UpgradeHost; pending: { sessionId: string; requestId: string; kind: string };
  history: Snapshot; modelRequests: number; modelCommits: number };
type RecoveryProbe = {
  pair: WindowPair;
  ports: WindowPorts;
  readRecovered(window: WindowObservation): Promise<FailedLaunchState>;
};
export async function verifyRecovery(attempts: readonly RecoveryAttempt[], processStartFailed: boolean,
  expected: FailedLaunchState, observedAtFailure: FailedLaunchState, probe: RecoveryProbe) {
  assert.ok(expected.pending.requestId && expected.pending.kind && expected.pending.sessionId && expected.history.messages.length);
  assert.deepEqual(observedAtFailure, expected, 'Host tasks did not survive failed launch');
  assert.ok(attempts.length >= 1 && attempts.length <= 3);
  const [first, second] = attempts;
  assert.equal(first.source, 'updater');
  assert.ok(!first.windowReady, 'first window actually succeeded');
  for (const a of attempts) {
    assert.ok(Number.isInteger(a.openExit) && a.openExit >= 0);
    assert.ok(!a.windowReady || a.processObserved, 'no process for window');
  }
  if (second?.source === 'updater') assert.ok(first.openExit !== 0 && !first.processObserved, 'ineligible automatic retry');
  if (attempts.length === 3) assert.deepEqual(attempts.map(a => a.source), ['updater','updater','user']);
  const last = attempts.at(-1)!;
  const failedStarts = attempts.filter(a => a.source === 'updater');
  assert.equal(processStartFailed, !failedStarts.some(a => a.processObserved), 'process observation and update log differ');
  if (first.openExit !== 0 && !first.processObserved) assert.equal(second?.source, 'updater', 'missing updater retry');
  assert.ok(attempts.slice(0,-1).every(a => !a.windowReady));
  if (!last.windowReady) return { status: last.processObserved ? 'window-not-ready' as const : 'process-not-started' as const, attempts };
  assert.deepEqual(probe.pair.host, expected.host);
  const oldEntry = oldWindowEntry(probe.pair);
  const oldExit = await witnessOldExit(probe.pair.old, probe.ports);
  const { next, newEntry, pushSeq } = await newWindow(probe.pair, probe.ports);
  const recovered = await probe.readRecovered(next);
  assert.deepEqual(recovered, expected, 'recovered window did not read back original pending, history, queue and model counts');
  assert.deepEqual(await probe.ports.host(), expected.host);
  const fingerprint = (s: FailedLaunchState) => createHash('sha256').update(JSON.stringify([s.pending.requestId, s.pending.sessionId, s.pending.kind,
    s.history.messages.map(m => [m.id, m.clientId]), s.history.queue.pendingQueue.map(q => q.clientId), s.modelRequests, s.modelCommits])).digest('hex');
  const continuity = { snapshots: [expected, observedAtFailure, recovered].map(fingerprint), oldExit, oldPid: probe.pair.old.pid, newPid: next.pid, version: next.version, oldEntry, newEntry, pushSeq,
    hostPid: expected.host.pid, instance: expected.host.instance, requestId: expected.pending.requestId };
  return { status: last.source === 'user' ? 'manual-reopen' as const : 'updater-retry' as const, attempts, continuity };
}
