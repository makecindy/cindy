import { describe, expect, it } from 'vitest';
import { modelGroupCandidateKey, type ModelGroupCandidate, type ModelGroupRoute } from '../../../shared/modelGroups.js';
import { pickRecoveryCandidate } from '../recoveryPick.js';

const current: ModelGroupCandidate = { providerId: 'current', agentKind: 'codex', model: 'model' };
const via = { key: 'merged', name: 'Merged', strategy: 'expiring' as const };
const local = { ...current, providerId: 'local' };
const remote = { ...local, agentDeviceId: 'remote' };
const other = { ...current, agentKind: 'cc' as const, providerId: 'other' };

function recover(strategy: ModelGroupRoute['strategy'], candidates: ModelGroupCandidate[], cooling?: ModelGroupCandidate) {
  const coolingKey = cooling && modelGroupCandidateKey(cooling.agentKind === 'cc' ? { ...cooling, agentKind: 'claude-code' } : cooling);
  return pickRecoveryCandidate(
    { id: 'r', name: 'Route', strategy, candidates },
    candidates.map(c => ({ available: true, windows: null, modelName: c.model, sourceName: c.providerId })),
    { current, now: 1_000, lastPickedKey: modelGroupCandidateKey(current), coolingRoutes: coolingKey ? [coolingKey] : undefined },
  )?.index;
}

describe('mixed recovery strategies', () => {
  it('keeps cooldown, engine and device priority when a disabled automatic group is present', () => {
    const disabled = { ...current, via, off: true as const };
    expect(recover('order', [local, other, disabled], local)).toBe(1);
    expect(recover('order', [other, { ...other, providerId: 'second' }, disabled], other)).toBe(1);
    expect(recover('order', [other, remote, disabled])).toBe(1);
    expect(recover('order', [remote, local, disabled])).toBe(1);
  });

  it('picks the primary representative before comparing its cooldown with other ordered rows', () => {
    const group = [{ ...local, via }, { ...remote, via, tier: 'fallback' as const }];
    expect(recover('order', group, local)).toBe(0);
    expect(recover('order', [...group, other], local)).toBe(2);
  });

  it('respects cooldown inside ordered groups before applying the outer automatic tier', () => {
    const ordered = { ...via, strategy: 'order' as const };
    const group = [{ ...local, via: ordered }, { ...remote, via: ordered }];
    expect(recover('expiring', [...group, { ...other, tier: 'fallback' }], local)).toBe(1);
    expect(recover('expiring', [{ ...other, via: ordered }, { ...remote, via: ordered }])).toBe(1);
    expect(recover('expiring', [{ ...remote, via: ordered }, { ...local, via: ordered }])).toBe(1);
  });

  it('picks a healthy credits fallback over a cooling quota-bearing source during recovery', () => {
    const now = 10_000;
    const coolingQuota: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', accountId: 'a1', model: 'gpt-6.2-sol' };
    const healthyCredits: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', accountId: 'a2', model: 'gpt-6.2-sol', allowCredits: true };
    const route: ModelGroupRoute = { id: 'r-credits', name: 'Route', strategy: 'order', candidates: [coolingQuota, healthyCredits] };
    const picked = pickRecoveryCandidate(
      route,
      [
        { available: true, modelName: 'Sol', sourceName: 'A1', windows: null, coolingUntilMs: now + 60_000 },
        { available: true, modelName: 'Sol', sourceName: 'A2', windows: [{ usedPercent: 100, resetAtMs: now + 3_600_000, windowMs: 604_800_000 }], credits: true },
      ],
      {
        now,
        lastPickedKey: modelGroupCandidateKey(coolingQuota),
        current: coolingQuota,
        allowCreditsFallback: true,
      },
    );
    expect(picked?.index).toBe(1);
    expect(picked?.trace[1]?.why).toBe('creditsFallback');

    const healthyQuotaPicked = pickRecoveryCandidate(
      route,
      [
        { available: true, modelName: 'Sol', sourceName: 'A1', windows: null },
        { available: true, modelName: 'Sol', sourceName: 'A2', windows: [{ usedPercent: 100, resetAtMs: now + 3_600_000, windowMs: 604_800_000 }], credits: true },
      ],
      {
        now,
        lastPickedKey: modelGroupCandidateKey(coolingQuota),
        current: coolingQuota,
        allowCreditsFallback: true,
      },
    );
    expect(healthyQuotaPicked?.index).toBe(0);

    const bothCoolingPicked = pickRecoveryCandidate(
      route,
      [
        { available: true, modelName: 'Sol', sourceName: 'A1', windows: null, coolingUntilMs: now + 60_000 },
        { available: true, modelName: 'Sol', sourceName: 'A2', windows: [{ usedPercent: 100, resetAtMs: now + 3_600_000, windowMs: 604_800_000 }], credits: true, coolingUntilMs: now + 30_000 },
      ],
      {
        now,
        lastPickedKey: modelGroupCandidateKey(coolingQuota),
        current: coolingQuota,
        allowCreditsFallback: true,
      },
    );
    expect(bothCoolingPicked?.index).toBe(0);
  });
});
