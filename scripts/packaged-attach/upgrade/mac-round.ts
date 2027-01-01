import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { verifyDeferredThenApplied, type BannerProbe } from './admission.ts';
import { verifyRecovery, verifySafeReplacement, type FailedLaunchState, type RecoveryAttempt, type WindowObservation } from './handoff.ts';
import { verifyOriginalInteraction, type InteractionProbe } from './interaction.ts';
import type { observeMacUpdate } from './mac-update-log.ts';

export const rounds = ['safe', 'continuity', 'updater-retry', 'manual-reopen'] as const;
export type MacRound = typeof rounds[number];
type Blocker = Parameters<typeof verifyDeferredThenApplied>[1];
type Trace = Awaited<ReturnType<typeof observeMacUpdate>>;
export interface RoundPorts {
  original: InteractionProbe;
  blocker: Blocker;
  token: string;
  banner: BannerProbe;
  log: Trace;
  failureSnapshot(): Promise<FailedLaunchState>;
  observeFirstFailure(): Promise<FailedLaunchState>;
  launchAttempts(count: number): Promise<RecoveryAttempt[]>;
  seal(attempts?: number): Promise<unknown>;
  manualOpen(): Promise<RecoveryAttempt>;
  readRecovered(window: WindowObservation): Promise<FailedLaunchState>;
}

export async function runNativeRound(round: MacRound, p: RoundPorts, signal: AbortSignal) {
  const { original, blocker, log } = p;
  const pair = original.replacement;
  const ports = { ...original.handoff, waitForOldExit: log.waitForOldExit };
  const { category, ...interaction } = blocker;
  const sealed = async <T,>(evidence: T, attempts?: number) => { await p.seal(attempts); return { round, evidence }; };
  if (round === 'safe' || round === 'continuity') {
    const evidence = round === 'safe' ? await verifySafeReplacement(pair, ports,
      () => verifyDeferredThenApplied(p.banner, blocker, pair.newBuild.version))
      : await verifyOriginalInteraction(pair.host, p.token, interaction, { ...original, handoff: ports }, signal);
    assert.deepEqual(await log.finish(), { firstOpenExit: 0, updaterRetried: false, processStartFailed: false });
    return sealed(evidence);
  }
  const expected = await p.failureSnapshot();
  assert.deepEqual(expected.pending, interaction);
  const failed = p.observeFirstFailure();
  void failed.catch(() => {});
  const clickId = randomUUID();
  assert.deepEqual(await original.confirmUpgrade(clickId), { clickId, confirmationClickId: clickId, choice: 'continue', applyCount: 1 });
  assert.deepEqual(await log.waitForOldExit(), { pid: pair.old.pid, started: pair.old.started, cause: 'self' });
  const atFailure = await failed;
  assert.deepEqual(atFailure, expected);
  const outcome = await log.finish();
  const attempts = await p.launchAttempts(outcome.updaterRetried ? 2 : 1);
  assert.ok(attempts.length === (outcome.updaterRetried ? 2 : 1) && attempts.every(a => a.source === 'updater'));
  assert.equal(attempts[0].openExit, outcome.firstOpenExit);
  if (attempts.some(a => a.processObserved && !a.windowReady)) throw Error('window-not-ready');
  if (round === 'manual-reopen') {
    assert.ok(outcome.processStartFailed === true && attempts.every(a => a.processObserved === false && a.windowReady === false), 'automatic process observed or window readiness unproven');
    assert.ok(outcome.firstOpenExit === 0 || outcome.updaterRetried, 'missing automatic retry');
    assert.deepEqual(await ports.host(), pair.host);
    attempts.push(await p.manualOpen());
  } else assert.ok(outcome.updaterRetried);
  const evidence = await verifyRecovery(attempts, outcome.processStartFailed, expected, atFailure,
    { pair, ports, readRecovered: p.readRecovered });
  if (evidence.status === 'window-not-ready') throw Error(evidence.status);
  assert.equal(evidence.status, round);
  return sealed(evidence, attempts.length);
}
