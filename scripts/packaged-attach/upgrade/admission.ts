import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { RelaunchActivityCategory } from '../../../apps/desktop/src/shared/relaunchActivitySummary.ts';
import type { Interaction } from './interaction.ts';

type Blocking = Interaction & { category: RelaunchActivityCategory };
type State = { pid: number; versionReady: string; taskReadable: boolean; active: Blocking[]; pending: Interaction[];
  confirmVisible: boolean; applyCount: number; replacements: number };
type Click = { clickId: string; query: { clickId: string; busy: boolean; categories: RelaunchActivityCategory[] } | null;
  confirmation: { clickId: string; action: 'later' | 'continue' } | null };
export interface BannerProbe {
  state(): Promise<State>;
  click(id: string, whenConfirmed: 'later'): Promise<Click>;
  resolve(blocker: Interaction): Promise<number>;
  applySources(): Promise<readonly (string | null)[]>;
}
export async function verifyDeferredThenApplied(probe: BannerProbe, blocker: Blocking, version: string) {
  const { category, ...request } = blocker;
  const before = await probe.state();
  assert.ok(request.requestId && request.kind && request.sessionId && category && version && before.pid > 0);
  assert.deepEqual(before.active, [blocker], 'expected a single attributable blocker');
  assert.deepEqual(before.pending, [request]);
  assert.ok(before.versionReady === version && before.taskReadable && before.confirmVisible === false && before.applyCount === 0 && before.replacements === 0);
  const busyId = randomUUID();
  const busy = await probe.click(busyId, 'later');
  assert.equal(busy.clickId, busyId);
  assert.deepEqual(busy.confirmation, { clickId: busyId, action: 'later' });
  assert.deepEqual(busy.query, { clickId: busyId, busy: true, categories: [category] }, 'click did not identify blocker');
  assert.deepEqual(await probe.state(), before, 'deferral changed task or applied update');
  assert.equal(await probe.resolve(request), 1);
  const safe = { ...before, active: [], pending: [] };
  assert.deepEqual(await probe.state(), safe);
  const safeId = randomUUID();
  const apply = await probe.click(safeId, 'later');
  assert.equal(apply.clickId, safeId);
  assert.deepEqual(apply.query, { clickId: safeId, busy: false, categories: [] });
  assert.equal(apply.confirmation, null, 'safe click opened another confirmation');
  assert.deepEqual(await probe.applySources(), [safeId], 'expected a single apply from the safe click');
  return { deferredCategory: category, applyClickId: safeId, version, oldPid: before.pid, applyCount: 1 };
}

export type LaunchScope = { uid: number; image: string; policyDigest: string };
export type IsolationEvidence = LaunchScope & { source: 'effective-policy' | 'argv'; launch: 'LaunchServices' | 'shell';
  targetBundle: string; coversHelpers: boolean; realCredentialsDenied: boolean; externalNetworkDenied: boolean;
  defaultKeychainUntouched: boolean; searchListUntouched: boolean };
export async function withLaunchIsolation<T>(expected: LaunchScope & { bundle: string },
  inspect: () => Promise<IsolationEvidence | undefined>, open: () => Promise<T>) {
  let proof: IsolationEvidence | undefined;
  try { proof = await inspect(); } catch { return { status: 'blocked' as const, reason: 'launch-isolation-unproven' as const }; }
  if (!proof || proof.source !== 'effective-policy' || proof.launch !== 'LaunchServices' ||
      !Number.isSafeInteger(expected.uid) || expected.uid <= 0 || proof.uid !== expected.uid ||
      !expected.image || proof.image !== expected.image || !/^[\da-f]{64}$/.test(expected.policyDigest) ||
      proof.policyDigest !== expected.policyDigest || !expected.bundle || proof.targetBundle !== expected.bundle ||
      proof.coversHelpers !== true || proof.realCredentialsDenied !== true || proof.externalNetworkDenied !== true ||
      proof.defaultKeychainUntouched !== true || proof.searchListUntouched !== true)
    return { status: 'blocked' as const, reason: 'launch-isolation-unproven' as const };
  return { status: 'opened' as const, result: await open() };
}
