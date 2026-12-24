import { describe, expect, it } from 'vitest';
import { modelGroupCandidateBaseKey, modelGroupCandidateKey, type ModelGroupRoute } from '../../../shared/modelGroups.js';
import { pickModelGroupCandidate, type ModelGroupCandidateFacts } from '../pick.js';
import { computeModelGroupSwitchOffer } from '../switchOffer.js';

const fact = (left: number): ModelGroupCandidateFacts => ({
  available: true, modelName: 'GPT', sourceName: 'Relay',
  windows: [{ usedPercent: 100 - left, resetAtMs: 3_600_000, windowMs: 7 * 24 * 3_600_000 }],
});

describe('multi-channel upstream policy', () => {
  it('uses a visual standby for images but keeps the local channel when neither supports images', () => {
    const route: ModelGroupRoute = {
      id: 'src:images', name: 'GPT', strategy: 'expiring', parent: { id: 'sources', name: 'Sources' },
      candidates: [
        { agentKind: 'codex', providerId: 'relay', model: 'text/gpt' },
        { agentKind: 'codex', providerId: 'relay', agentDeviceId: 'desk', model: 'remote/gpt', tier: 'fallback' },
      ],
    };
    const local = { ...fact(40), acceptsImage: false };
    const standby = { ...fact(40), sameAccountFailoverFor: [modelGroupCandidateKey(route.candidates[0])] };
    const options = { now: 0, needsImage: true };
    const visual = pickModelGroupCandidate(route, [local, { ...standby, acceptsImage: true }], options);
    expect(visual).toMatchObject({ index: 1, image: 'applied' });
    expect(visual.trace[0].why).toBe('noVision');
    const text = pickModelGroupCandidate(route, [local, { ...standby, acceptsImage: false }], options);
    expect(text).toMatchObject({ index: 0, image: 'fallback' });
    expect(text.trace[1].state).toBe('standby');
  });

  it('applies each remote channel reserve independently while keeping the outer floor', () => {
    const route: ModelGroupRoute = {
      id: 'src:remote', name: 'GPT', strategy: 'order', reservePercent: 10,
      parent: { id: 'sources', name: 'Sources' },
      candidates: ['first/gpt', 'second/gpt'].map((model, index) => ({
        agentKind: 'codex', providerId: 'relay', agentDeviceId: 'desk', model, reservePercent: index === 0 ? 30 : 5,
      })),
    };
    const picked = pickModelGroupCandidate(route, [fact(20), fact(20)], { now: 0 });
    expect(picked.index).toBe(1);
    expect(picked.trace[0]).toMatchObject({ why: 'belowReserve', reservePercent: 30 });
    expect(pickModelGroupCandidate(route, [fact(20), fact(9)], { now: 0 }).index).toBeNull();
  });

  it('keeps an ordinary remote channel eligible when its previously used standby sibling is inactive', () => {
    const route: ModelGroupRoute = {
      id: 'src:standby', name: 'GPT', strategy: 'rotate', parent: { id: 'sources', name: 'Sources' },
      candidates: [
        { agentKind: 'codex', providerId: 'relay', model: 'first/gpt' },
        { agentKind: 'codex', providerId: 'relay', agentDeviceId: 'desk', model: 'second/gpt' },
        { agentKind: 'codex', providerId: 'relay', agentDeviceId: 'desk', model: 'first/gpt', tier: 'fallback' },
      ],
    };
    const local = modelGroupCandidateKey(route.candidates[0]);
    const standby = modelGroupCandidateKey(route.candidates[2]);
    const facts = [fact(40), fact(40), { ...fact(40), sameAccountFailoverFor: [local] }];
    const picked = pickModelGroupCandidate(route, facts, { now: 0, keepKey: standby, lastPickedKey: local });
    expect(picked.index).toBe(1);
    expect(picked.trace[2]).toMatchObject({ state: 'standby', why: 'standby' });
    expect(pickModelGroupCandidate(route, [{ ...fact(40), coolingUntilMs: 100 }, ...facts.slice(1)], {
      now: 0, keepKey: standby,
    }).index).toBe(2);
  });

  it.each([
    ['order', false], ['order', true], ['weighted', false], ['weighted', true],
  ] as const)('keeps the effective reserve floor while picking a channel (%s, nested: %s)', (strategy, nested) => {
    const route: ModelGroupRoute = {
      id: 'src:reserve', name: 'GPT', strategy, reservePercent: nested ? 10 : 20,
      ...(nested ? {} : { parent: { id: 'sources', name: 'Sources' } }),
      candidates: ['first/gpt', 'second/gpt'].map(model => ({
        agentKind: 'codex', providerId: 'relay', model,
        ...(nested ? { via: { key: 'merged', name: 'Merged', strategy, reservePercent: 20 } } : {}),
      })),
    };
    const picked = pickModelGroupCandidate(route, [fact(15), fact(40)], { now: 0 });
    expect(picked.index).toBe(1);
    expect(picked.trace[0]).toMatchObject({ state: 'skipped', why: 'belowReserve', reservePercent: 20 });
  });

  it('does not let a below-reserve vision channel hide its usable sibling', () => {
    const route: ModelGroupRoute = {
      id: 'src:vision', name: 'GPT', strategy: 'order', reservePercent: 20,
      parent: { id: 'sources', name: 'Sources' },
      candidates: ['vision/gpt', 'text/gpt'].map(model => ({ agentKind: 'codex', providerId: 'relay', model })),
    };
    const picked = pickModelGroupCandidate(route, [{ ...fact(15), acceptsImage: true }, fact(40)], { now: 0, needsImage: true });
    expect(picked.index).toBe(1);
    expect(picked.image).toBe('fallback');
  });

  it('keeps native context when choosing between equivalent channels', () => {
    const route: ModelGroupRoute = {
      id: 'src:context', name: 'GPT', strategy: 'expiring', parent: { id: 'sources', name: 'Sources' },
      candidates: ['first/gpt', 'second/gpt'].map(model => ({ agentKind: 'codex', providerId: 'relay', model })),
    };
    const picked = pickModelGroupCandidate(route, [fact(40), fact(40)], {
      now: 0, keepKey: 'previous', preservesContext: candidate => candidate.model === 'second/gpt',
    });
    expect(picked.index).toBe(1);
  });

  it('applies recovery priorities inside a merged multi-channel source row', () => {
    const route: ModelGroupRoute = {
      id: 'outer', name: 'Outer', strategy: 'order',
      candidates: ['a', 'b'].flatMap(providerId => ['first/gpt', 'second/gpt'].map(model => ({
        agentKind: 'codex' as const, providerId, model,
        via: { key: 'merged', name: 'Merged', strategy: 'expiring' as const },
      }))),
    };
    const picked = pickModelGroupCandidate(route, route.candidates.map(() => fact(40)), {
      now: 0, recoveryPriority: candidate => candidate.providerId === 'b' ? 0 : 1,
    });
    expect(picked.trace[picked.index!].providerId).toBe('b');
  });

  it('uses the logical source model when a delegated account on another computer refuses', async () => {
    const route: ModelGroupRoute = {
      id: 'src:delegated', name: 'GPT', strategy: 'order', parent: { id: 'sources', name: 'Sources', model: 'gpt-6.1-sol' },
      candidates: ['codex-only/gpt-6.1-sol', 'coding/gpt-6.1-sol'].map(model => ({
        agentKind: 'codex' as const, providerId: 'relay', agentDeviceId: 'mini', model,
      })),
    };
    const current = { ...route.candidates[0], agentDeviceId: 'studio' };
    const offer = await computeModelGroupSwitchOffer({
      readBinding: () => ({ selection: { type: 'route', id: route.id }, pickedKey: modelGroupCandidateKey(route.candidates[0]), at: 0 }),
      readSession: async () => ({ source: 'desktop', ...current }),
      readProviderGroupBinding: () => ({ providerId: 'relay', memberKey: 'device:studio:relay', groupDeviceId: 'mini' }),
      localDeviceId: () => 'laptop',
      isShared: () => false, hasGoal: async () => false, config: () => ({ routes: [route] }), now: () => 0,
      candidateFacts: async () => route.candidates.map(() => fact(40)),
    }, 's', { current, visited: new Set(), accountUnavailable: false, excludeCurrentModel: true, recordUnavailable: () => {} });
    expect(offer).toBeNull();
  });

  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ] as const)('excludes the refused current model while retaining an older binding (base key: %s, hint: %s)', async (baseKey, hint) => {
    const route: ModelGroupRoute = { id: 'stale', name: 'Stale', strategy: 'order', candidates: [
      { agentKind: 'codex', providerId: 'a', model: 'gpt-a', accountId: 'one' },
      { agentKind: 'codex', providerId: 'b', model: 'gpt-b' },
      { agentKind: 'codex', providerId: 'c', model: 'gpt-b' },
    ] };
    const boundKey = modelGroupCandidateKey(route.candidates[0]);
    const current = route.candidates[1];
    const deps = {
      readBinding: () => ({ selection: { type: 'route' as const, id: route.id }, pickedKey: boundKey, at: 0 }),
      readSession: async () => ({ source: 'desktop', ...current }),
      isShared: () => false, hasGoal: async () => false, config: () => ({ routes: [route] }), now: () => 0,
      candidateFacts: async (candidateRoute: ModelGroupRoute) => candidateRoute.candidates.map(() => fact(40)),
    };
    const recovery = { current, visited: new Set([baseKey ? modelGroupCandidateBaseKey(boundKey) : boundKey]),
      accountUnavailable: false, recordUnavailable: () => {} };
    expect(await computeModelGroupSwitchOffer(deps, 's', recovery)).toMatchObject({ selection: { type: 'route', id: route.id } });
    const refusal = { ...recovery, ...(hint ? {} : { excludeCurrentModel: true as const }) };
    const refusalHint = hint ? { excludeCurrentModel: true } : undefined;
    expect(await computeModelGroupSwitchOffer(deps, 's', refusal, refusalHint)).toBeNull();
    route.candidates.push({ agentKind: 'codex', providerId: 'b', model: 'gpt-c' });
    expect(await computeModelGroupSwitchOffer(deps, 's', refusal, refusalHint)).toMatchObject({ providerId: 'b', model: 'gpt-c' });
    expect(await computeModelGroupSwitchOffer(deps, 's', { ...refusal, accountUnavailable: true }, refusalHint)).toBeNull();
  });

  it.each([false, true])('excludes the same underlying model across channels and providers after a safety refusal (nested: %s)', async nested => {
    const mergedKey = modelGroupCandidateKey({ agentKind: 'codex', providerId: 'sroute:sources', model: 'gpt-6.1-sol',
      merged: { id: 'sources', model: 'gpt-6.1-sol' } });
    const route: ModelGroupRoute = {
      id: 'src:safety', name: 'GPT', strategy: 'order',
      ...(nested ? {} : { parent: { id: 'sources', name: 'Sources', model: 'gpt-6.1-sol' } }),
      candidates: ['a', 'b'].flatMap(providerId => ['codex-only/gpt-6.1-sol', 'coding/gpt-6.1-sol'].map(model => ({
        agentKind: 'codex' as const, providerId, model,
        ...(providerId === 'b' ? { agentDeviceId: 'laptop' } : { accountId: 'main' }),
        ...(nested ? { via: { key: mergedKey, name: 'Sources', strategy: 'order' as const } } : {}),
      }))),
    };
    let current = route.candidates[0];
    const deps = {
      readBinding: () => ({ selection: { type: 'route' as const, id: route.id }, pickedKey: modelGroupCandidateKey(current), at: 0 }),
      readSession: async () => ({ source: 'desktop', ...current }),
      isShared: () => false, hasGoal: async () => false, config: () => ({ routes: [route] }), now: () => 0,
      candidateFacts: async () => route.candidates.map(() => fact(40)),
    };
    const recovery = { visited: new Set<string>(), accountUnavailable: false, excludeCurrentModel: true as const, recordUnavailable: () => {} };
    const offer = await computeModelGroupSwitchOffer(deps, 's', { ...recovery, current });
    expect(offer).toBeNull();
    if (nested) {
      route.candidates.push({ agentKind: 'codex', providerId: 'c', model: 'gpt-6-astra' });
      expect(await computeModelGroupSwitchOffer(deps, 's', { ...recovery, current })).toMatchObject({ model: 'gpt-6-astra' });
      current = route.candidates[route.candidates.length - 1];
      expect(await computeModelGroupSwitchOffer(deps, 's', {
        ...recovery, current, visited: new Set([modelGroupCandidateKey(route.candidates[0])]),
      })).toBeNull();
    }
  });
});
