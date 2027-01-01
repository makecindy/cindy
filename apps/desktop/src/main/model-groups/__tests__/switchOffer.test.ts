import { testModelChoiceStore } from '../../maker-ipc/__tests__/helpers/modelChoiceStore';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  modelGroupCandidateKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSwitchOffer,
  type ModelGroupTraceQuota,
} from '../../../shared/modelGroups.js';
import { createIpcError } from '../../../shared/ipc-errors.js';
import type { ProviderView } from '@cindy/model-providers';
import type { ModelGroupCandidateFacts } from '../pick.js';
import { createModelGroupResolver, modelGroupQuotaKey } from '../resolver.js';
import { effectiveModelGroupsConfig } from '../sourceRoutes.js';
import { computeModelGroupSwitchOffer, isModelGroupRecoverySource, type ModelGroupSwitchOfferSessionRow } from '../switchOffer.js';
import {
  applyModelGroupSwitchOfferCore,
  buildManualSwitchOfferFallbackPlan,
  deriveSafetyRefusalRetryIds,
} from '../switchApplyCore.js';
import { applyModelGroupSwitchOffer } from '../switchOfferCore.js';

const paths = vi.hoisted(() => ({ file: '', owner: 'owner-1' as string | null }));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock(import('../../ownerContext.js'), async original => ({
  ...await original(),
  activeDataOwnerId: () => paths.owner,
  ownerScopedPath: () => paths.file,
}));

import {
  bindModelGroupSession,
  markModelGroupSessionTaskEffort,
  clearModelGroupSessionState,
  isModelGroupSessionDetached,
  isModelGroupSessionDetachedForDispatch,
  MODEL_GROUP_SESSION_BINDINGS_MAX,
  matchingModelGroupBinding,
  projectModelGroupSessionBinding,
  projectModelGroupSessionListBinding,
  readModelGroupSessionBinding,
  readActiveModelGroupBindingForDispatch,
  readModelGroupBindingForDispatch,
  readModelGroupRoutedAccount,
  readScheduledBaselineModelGroupState,
  subscribeModelGroupSessionBindings,
  unbindModelGroupSession,
} from '../sessionBindings.js';
import { createModelGroupHandlers } from '../handlersCore.js';
import * as atomicFiles from '../../utils/atomicWriteFile.js';
import * as modelGroupStore from '../store.js';
import { runDeviceLinkInvokeContext, runOutsideDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { runModelGroupBeforeSend, type RunModelGroupBeforeSendPorts, type RunModelGroupBeforeSendSessionRow } from '../applyTurnRouting.js';
import { evaluateModelGroupBeforeSend } from '../turnRouting.js';
import {
  applyPendingAgentSwitchIfIdle,
  createPendingAgentSwitchRegistry,
  performSessionAgentSwitch,
  projectPendingModelGroupTarget,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../../maker-ipc/sessionAgentSwitchHandler.js';

import {
  clearSessionRuntimeControlState,
  getSessionRuntimeControlSnapshot,
  recordSessionRuntimeRouteChange,
} from '../../maker-ipc/sessionRuntimeControl.js';

const NOW = Date.UTC(2026, 10, 11, 4);
const HOUR = 3_600_000;
const used = (usedPercent: number): ModelGroupTraceQuota[] =>
  [{ usedPercent, resetAtMs: NOW + 20 * HOUR, windowMs: 7 * 24 * HOUR }];

const CANDIDATES: ModelGroupCandidate[] = [
  { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' },
  { agentKind: 'codex', providerId: 'acct-a', model: 'gpt-mini' },
  { agentKind: 'cc', providerId: 'anthropic', model: 'opus' },
  { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' },
];
const route = (strategy: ModelGroupRoute['strategy'], off: number[] = []): ModelGroupRoute => ({
  id: 'r1', name: '主力编程', strategy,
  candidates: CANDIDATES.map((candidate, index) => (off.includes(index) ? { ...candidate, off: true } : candidate)),
});
const fact = (sourceName: string, windows: ModelGroupTraceQuota[] | null, available = true): ModelGroupCandidateFacts =>
  ({ available, modelName: 'M', sourceName, windows });
const FACTS = [fact('A', used(100)), fact('A', null), fact('Claude', used(10)), fact('B', used(30))];

const ROW: ModelGroupSwitchOfferSessionRow = {
  source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
  remoteHostId: null, agentDeviceId: null, orcaRole: null,
};
const CURRENT = modelGroupCandidateKey({ agentKind: 'codex', providerId: 'acct-a', model: 'gpt' });

function deps(overrides: {
  config?: ModelGroupsConfig;
  facts?: ModelGroupCandidateFacts[];
  row?: Partial<ModelGroupSwitchOfferSessionRow>;
  pickedKey?: string | null;
  shared?: boolean;
  goal?: boolean;
  readProviderGroupBinding?: Parameters<typeof computeModelGroupSwitchOffer>[0]['readProviderGroupBinding'];
  localDeviceId?: Parameters<typeof computeModelGroupSwitchOffer>[0]['localDeviceId'];
  readExhaustedProviderGroup?: Parameters<typeof computeModelGroupSwitchOffer>[0]['readExhaustedProviderGroup'];
} = {}) {
  const pickedKey = overrides.pickedKey === undefined ? CURRENT : overrides.pickedKey;
  return {
    readBinding: vi.fn(() => (pickedKey ? { selection: { type: 'route' as const, id: 'r1' }, pickedKey, at: 1 } : null)),
    readSession: vi.fn(async () => ({ ...ROW, ...overrides.row })),
    isShared: () => overrides.shared === true,
    hasGoal: async () => overrides.goal === true,
    config: () => overrides.config ?? { routes: [route('order')] },
    candidateFacts: vi.fn(async (_route: ModelGroupRoute) => overrides.facts ?? FACTS),
    ...(overrides.readProviderGroupBinding ? { readProviderGroupBinding: overrides.readProviderGroupBinding } : {}),
    ...(overrides.localDeviceId ? { localDeviceId: overrides.localDeviceId } : {}),
    ...(overrides.readExhaustedProviderGroup ? { readExhaustedProviderGroup: overrides.readExhaustedProviderGroup } : {}),
    now: () => NOW,
  };
}

describe('automatic recovery and preflight routing', () => {
  const current = CANDIDATES[0];
  const request = { current, visited: new Set<string>(), accountUnavailable: true, recordUnavailable: vi.fn() };
  const matchingPeers = () => {
    const peers = [current, CANDIDATES[3], { ...current, providerId: 'acct-c' }];
    const base = deps({
      config: { routes: [{ ...route('expiring'), candidates: peers }] },
      facts: [
        FACTS[0],
        { ...fact('B', null), effort: 'high', fastMode: true },
        { ...fact('C', null), effort: 'xhigh', fastMode: 'ultrafast' },
      ],
    });
    return { ...base, readBinding: () => ({ ...base.readBinding()!, taskEffort: true as const, taskEffortLevel: 'xhigh' }) };
  };

  it.each(['effort', 'speed'] as const)('scores pinned %s on preflight and runtime recovery', async axis => {
    const peers = matchingPeers();
    const source = { ...current, effort: 'high', fastMode: axis === 'speed' ? 'ultrafast' as const : false };
    const d = axis === 'effort' ? peers : {
      ...peers, readBinding: () => ({ selection: { type: 'route' as const, id: 'r1' }, pickedKey: CURRENT, at: 1 }),
    };
    expect(await evaluateModelGroupBeforeSend(d, 's1', source)).toMatchObject({
      action: 'switch', target: { providerId: 'acct-c' },
    });
    expect(await computeModelGroupSwitchOffer(d, 's1', { ...request, current: source })).toMatchObject({ providerId: 'acct-c' });
  });

  it('keeps the preview and manual retry on the same speed, respecting an explicit reset', async () => {
    const peers = matchingPeers();
    const d = {
      ...peers,
      readBinding: () => ({ selection: { type: 'route' as const, id: 'r1' }, pickedKey: CURRENT, at: 1 }),
      readSession: async () => ({ ...ROW, fastMode: 'ultrafast' as const }),
    };
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({ providerId: 'acct-c' });
    const manual = (fastMode: false | 'ultrafast') => computeModelGroupSwitchOffer(d, 's1', {
      ...request, manual: true, current: { ...current, fastMode },
    });
    expect(await manual('ultrafast')).toMatchObject({ providerId: 'acct-c' });
    expect(await manual(false)).toMatchObject({ providerId: 'acct-b' });
  });

  it('does not inherit pinned effort from an unrelated binding on a recovery override', async () => {
    const peers = matchingPeers();
    const d = { ...peers, readBinding: () => ({ ...peers.readBinding(), pickedKey: 'stale' }) };
    const offer = await computeModelGroupSwitchOffer(d, 's1', { ...request, overrideSelection: { type: 'route', id: 'r1' } });
    expect(offer).toMatchObject({ providerId: 'acct-b' });
    expect(d.candidateFacts).toHaveBeenCalledWith(expect.anything(), {}, undefined);
  });

  const checkBoth = async (d: ReturnType<typeof deps>, expected: string, hasImages = false, contextTokens = 0) => {
    const decision = await evaluateModelGroupBeforeSend(d, 's1', { ...current, contextTokens }, { hasImages });
    expect(decision).toMatchObject({ action: 'switch', target: { providerId: expected } });
    const offer = await computeModelGroupSwitchOffer(d, 's1', { ...request, hasImages });
    expect(offer).toMatchObject({ providerId: expected });
  };

  it.each([
    ['primary', 'secondary', 'anthropic'],
    ['secondary', 'fallback', 'anthropic'],
    ['primary', 'primary', 'acct-b'],
  ] as const)('compares cross-engine %s with same-engine %s before favoring continuity', async (cross, same, expected) => {
    const group = route('expiring');
    group.candidates[2] = { ...CANDIDATES[2], tier: cross };
    group.candidates[3] = { ...CANDIDATES[3], tier: same };
    await checkBoth(deps({ config: { routes: [group] } }), expected);
  });

  it('checks both merged source tiers and member tiers before preferring a local engine', async () => {
    const group = route('expiring');
    const via = { key: 'merged', strategy: 'expiring' as const, name: 'Merged' };
    group.candidates[2] = { ...CANDIDATES[2], via, tier: 'primary' };
    group.candidates[3] = { ...CANDIDATES[3], via, tier: 'fallback' };
    await checkBoth(deps({ config: { routes: [group] } }), 'anthropic');
    group.candidates[2] = { ...CANDIDATES[2], tier: 'secondary' };
    group.candidates[3] = { ...CANDIDATES[3], via: { ...via, tier: 'fallback' }, tier: 'primary' };
    await checkBoth(deps({ config: { routes: [group] } }), 'anthropic');
  });

  it.each(['order', 'expiring'] as const)('keeps the available vision model across engines under %s', async strategy => {
    const group = route(strategy);
    group.candidates[2] = { ...CANDIDATES[2], tier: 'fallback' };
    const facts = FACTS.map((f, i) => ({ ...f, acceptsImage: i === 2 }));
    const d = deps({ config: { routes: [group] }, facts });
    await checkBoth(d, 'anthropic', true);
    expect(await computeModelGroupSwitchOffer(d, 's1', {
      ...request, hasImages: true, coolingRoutes: [modelGroupCandidateKey(CANDIDATES[2])],
    })).toMatchObject({ providerId: 'anthropic' });
  });

  it('requires a fitting context window before comparing automatic tiers', async () => {
    const group = route('expiring');
    group.candidates[2] = { ...CANDIDATES[2], tier: 'secondary' };
    const facts = FACTS.map((f, i) => ({ ...f, contextWindow: i === 2 ? 200_000 : 64_000 }));
    const d = deps({ config: { routes: [group] }, row: { contextTokens: 100_000 }, facts });
    await checkBoth(d, 'anthropic', false, 100_000);
  });

  it.each([
    ['primary', 'anthropic'],
    ['secondary', 'acct-b'],
  ] as const)('considers cooling only within a tier when the alternative is %s', async (tier, expected) => {
    const group = route('expiring');
    group.candidates[2] = { ...CANDIDATES[2], tier };
    const d = deps({ config: { routes: [group] } });
    expect(await computeModelGroupSwitchOffer(d, 's1', {
      ...request, coolingRoutes: [modelGroupCandidateKey(CANDIDATES[3])],
    })).toMatchObject({ providerId: expected });
  });
});

describe('computeModelGroupSwitchOffer', () => {
  it.each([false, true])('limits retry exhaustion to the retried candidate on a lost connection (discard %s)', async discard => {
    const current = { agentKind: 'acp' as const, providerId: 'acp-plugin:b:b', model: 'two' };
    const previous = { ...current, model: 'one' };
    const other = { ...current, model: 'opencode/other-untried-model' };
    const candidates = [previous, current, other, { ...current, model: 'four', off: true }];
    const d = deps({ config: { routes: [{ ...route('order'), candidates }] }, row: current, pickedKey: modelGroupCandidateKey(current) });
    const failures = new Map([[modelGroupCandidateKey(previous), 'limited' as const]]);
    const recordStop = vi.fn();
    const recordUnavailable = vi.fn();
    expect(await computeModelGroupSwitchOffer(d, 's1', {
      current, visited: new Set(failures.keys()), accountUnavailable: true, connectionUnreachable: true,
      discardUnavailableOnNull: discard || undefined, recordUnavailable,
      diagnostics: { failureReason: 'retryLimit', failures, recordStop },
    })).toBeNull();
    expect(recordStop).toHaveBeenCalledExactlyOnceWith({ stop: 'candidates-exhausted', candidates: [
      { modelName: 'one', reason: 'limited' }, { modelName: 'two', reason: 'retryLimit' },
      { modelName: other.model, reason: 'unavailable' }, { modelName: 'four', reason: 'off' },
    ] });
    expect(failures.get(modelGroupCandidateKey(other))).toBe(discard ? undefined : 'unavailable');
    expect(recordUnavailable).toHaveBeenCalledTimes(discard ? 0 : candidates.length);
  });

  it('explains an exhausted route even when every entry is excluded before checking quota', async () => {
    const one = { agentKind: 'acp' as const, providerId: 'acp-plugin:a:a', model: 'one' };
    const two = { ...one, model: 'two' };
    const three = { ...one, model: 'three', off: true };
    const d = deps({
      config: { routes: [{ ...route('order'), candidates: [one, two, three] }] },
      row: two, pickedKey: modelGroupCandidateKey(two),
    });
    const recordStop = vi.fn();
    expect(await computeModelGroupSwitchOffer(d, 's1', {
      current: two, visited: new Set([modelGroupCandidateKey(one)]),
      accountUnavailable: false, recordUnavailable: vi.fn(),
      diagnostics: { failureReason: 'retryLimit', failures: new Map([[modelGroupCandidateKey(one), 'limited']]), recordStop },
    })).toBeNull();
    expect(d.candidateFacts).not.toHaveBeenCalled();
    expect(recordStop).toHaveBeenCalledExactlyOnceWith({ stop: 'candidates-exhausted', candidates: [
      { modelName: 'one', reason: 'limited' }, { modelName: 'two', reason: 'retryLimit' }, { modelName: 'three', reason: 'off' },
    ] });
  });

  it('reports why each ordered candidate was skipped when recovery runs out of candidates', async () => {
    const current = { agentKind: 'acp' as const, providerId: 'acp-plugin:a:a', model: 'one' };
    const visited = { ...current, providerId: 'acp-plugin:b:b', model: 'two' };
    const unavailable = { agentKind: 'pi' as const, providerId: 'pi', model: 'three' };
    const limited = { ...current, model: 'four' };
    const recordExhaustion = vi.fn();
    const request = { current: { ...current, effort: 'high' }, visited: new Set([modelGroupCandidateKey(visited)]),
      recordUnavailable: vi.fn(), recordExhaustion, accountUnavailable: false };
    const d = deps({
      config: { routes: [{ ...route('order'), candidates: [current, visited, unavailable, limited] }] },
      row: current, pickedKey: modelGroupCandidateKey(current),
      facts: [fact('One', null), fact('Two', null), { ...fact('Three', null), available: false }, fact('Four', used(100))],
    });

    expect(await computeModelGroupSwitchOffer(d, 's1', request)).toBeNull();
    expect(request.recordUnavailable.mock.calls).toEqual([[current]]);
    expect(recordExhaustion).toHaveBeenCalledWith({
      stop: 'candidates-exhausted', candidates: ['failed', 'visited', 'unavailable', 'limited'],
    });
  });

  it('skips all models on an incompatible plugin engine for the group turn, without marking the account down', async () => {
    const current = { agentKind: 'acp' as const, providerId: 'acp-plugin:p:h', model: 'one', agentDeviceId: 'mini' };
    const other = { ...current, model: 'two' };
    const otherAccount = { ...current, providerId: 'acp-plugin:p:h~abcd1234', model: 'three' };
    const hostRouted = { ...current, providerId: 'acp-plugin:p:h@custom', model: 'four' };
    const differentPlugin = { ...current, providerId: 'acp-plugin:p2:other', model: 'five' };
    const remote = { ...current, agentDeviceId: 'other' };
    const recordUnavailable = vi.fn();
    const lookup = (
      candidates: ModelGroupCandidate[],
      strategy: ModelGroupRoute['strategy'] = 'order',
      coolingRoutes?: string[],
    ) => computeModelGroupSwitchOffer(deps({
      config: { routes: [{ ...route(strategy), candidates }] },
      row: { ...current, source: 'telegram' }, pickedKey: modelGroupCandidateKey(current),
      facts: candidates.map(() => fact('available', null)),
    }), 's1', {
      current, visited: new Set(), recordUnavailable, accountUnavailable: false, turnPolicyUnsupported: true, coolingRoutes,
    });
    const builtIn = CANDIDATES[0];
    const peers = [current, other, otherAccount, hostRouted, remote, builtIn];
    expect(await lookup(peers)).toMatchObject({ agentKind: 'codex' });
    expect(await lookup(peers, 'expiring')).toMatchObject({ agentKind: 'codex' });
    expect(await lookup(peers, 'expiring', [modelGroupCandidateKey(builtIn)])).toMatchObject({ agentDeviceId: 'other' });
    const lowerTier = [current, other, otherAccount, hostRouted, remote, { ...builtIn, tier: 'fallback' as const }];
    expect(await lookup(lowerTier, 'expiring')).toMatchObject({ agentDeviceId: 'other' });
    expect(await lookup([current, other, otherAccount, hostRouted, remote])).toMatchObject({ agentDeviceId: 'other' });
    expect(await lookup([current, other, otherAccount, hostRouted, differentPlugin])).toMatchObject({ providerId: 'acp-plugin:p2:other' });
    expect(await lookup([current, other, otherAccount, hostRouted])).toBeNull();
    expect(recordUnavailable).not.toHaveBeenCalled();
  });

  it('honors a disabled group during recovery and keeps the manual switch offer', async () => {
    const d = deps({ config: { routes: [{ ...route('order'), autoSwitch: false }] } });
    expect(await computeModelGroupSwitchOffer(d, 's1', {
      current: CANDIDATES[0], visited: new Set(), accountUnavailable: true, recordUnavailable: vi.fn(),
    })).toBeNull();
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({ providerId: 'anthropic' });
  });

  it('applies the clicked banner offer through recovery with the manual order, even with auto-switch off', async () => {
    for (const autoSwitch of [undefined, false] as const) {
      const d = deps({ config: { routes: [{ ...route('order'), ...(autoSwitch === false ? { autoSwitch } : {}) }] } });
      const banner = await computeModelGroupSwitchOffer(d, 's1');
      const clicked = await computeModelGroupSwitchOffer(d, 's1', {
        current: CANDIDATES[0], visited: new Set(), accountUnavailable: true, recordUnavailable: vi.fn(), manual: true,
      });
      expect(banner).toMatchObject({ agentKind: 'cc', providerId: 'anthropic', model: 'opus' });
      expect(clicked).toMatchObject({ agentKind: banner!.agentKind, providerId: banner!.providerId, model: banner!.model });
    }
    expect(await computeModelGroupSwitchOffer(deps(), 's1', {
      current: CANDIDATES[0], visited: new Set(), accountUnavailable: true, recordUnavailable: vi.fn(),
    })).toMatchObject({ providerId: 'acct-b' });
  });

  it('skips the same provider on other own computers after the provider group refused the whole pool', async () => {
    const groupRoute: ModelGroupRoute = {
      id: 'r1', name: '主力编程', strategy: 'order',
      candidates: [
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'mini' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'fable', accountId: 'sub3' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'fable', agentDeviceId: 'share:friend' },
        { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' },
      ],
    };
    const facts = [fact('Claude', null), fact('Claude · sub3', used(10)), fact('Friend', used(10)), fact('B', used(10))];
    const d = deps({
      config: { routes: [groupRoute] }, facts,
      row: { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'mini' },
      pickedKey: modelGroupCandidateKey(groupRoute.candidates[0]),
    });
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({ model: 'fable', accountId: 'sub3' });
    expect(await computeModelGroupSwitchOffer(d, 's1', undefined, { providerGroupExhausted: true }))
      .toMatchObject({ providerId: 'anthropic', agentDeviceId: 'share:friend' });
    const auto = await computeModelGroupSwitchOffer(d, 's1', {
      current: groupRoute.candidates[0], visited: new Set(), accountUnavailable: true, recordUnavailable: vi.fn(),
      providerGroupExhausted: true,
    });
    expect(auto?.agentDeviceId).toBe('share:friend');
    expect(auto?.accountId).toBeUndefined();
  });

  it('excludes same canonical model across accounts and gateways when excludeCurrentModel is set, while allowing a different model on the same gateway', async () => {
    const mixedRoute: ModelGroupRoute = {
      id: 'r1',
      name: '主力编程',
      strategy: 'order',
      candidates: [
        { agentKind: 'pi', providerId: 'xd', model: 'openai/gpt-5.4' },
        { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
        { agentKind: 'codex', providerId: 'openai', model: 'openai-codex/gpt-5.4', accountId: 'sub2' },
        { agentKind: 'pi', providerId: 'xd', model: 'claude-opus-4-6' },
      ],
    };
    const facts = [
      fact('GPT-5.4 · XD', used(10)),
      fact('GPT-5.4 · OpenAI', used(10)),
      fact('GPT-5.4 · OpenAI sub2', used(10)),
      fact('Claude Opus 4.6 · XD', used(10)),
    ];
    const d = deps({
      config: { routes: [mixedRoute] },
      facts,
      row: { agentKind: 'pi', providerId: 'xd', model: 'openai/gpt-5.4' },
      pickedKey: modelGroupCandidateKey(mixedRoute.candidates[0]),
    });

    expect(await computeModelGroupSwitchOffer(d, 's1', undefined, { excludeCurrentModel: true }))
      .toMatchObject({ providerId: 'xd', model: 'claude-opus-4-6' });

    const auto = await computeModelGroupSwitchOffer(d, 's1', {
      current: mixedRoute.candidates[0],
      visited: new Set(),
      accountUnavailable: false,
      excludeCurrentModel: true,
      recordUnavailable: vi.fn(),
    });
    expect(auto).toMatchObject({ providerId: 'xd', model: 'claude-opus-4-6' });

    const visitedBoth = new Set([
      modelGroupCandidateKey(mixedRoute.candidates[0]),
      modelGroupCandidateKey(mixedRoute.candidates[3]),
    ]);
    expect(await computeModelGroupSwitchOffer(d, 's1', {
      current: mixedRoute.candidates[3],
      visited: visitedBoth,
      accountUnavailable: false,
      excludeCurrentModel: true,
      recordUnavailable: vi.fn(),
    })).toBeNull();
  });

  it('treats OpenRouter Auto Router as a different model from Cindy auto when excluding the current model', async () => {
    const autoRoute: ModelGroupRoute = {
      id: 'r1',
      name: 'Auto',
      strategy: 'order',
      candidates: [
        { agentKind: 'pi', providerId: 'xd', model: 'auto' },
        { agentKind: 'pi', providerId: 'openrouter', model: 'openrouter/auto' },
      ],
    };
    const d = deps({
      config: { routes: [autoRoute] },
      facts: [fact('Cindy Auto', used(10)), fact('OpenRouter Auto Router', used(10))],
      row: { agentKind: 'pi', providerId: 'xd', model: 'auto' },
      pickedKey: modelGroupCandidateKey(autoRoute.candidates[0]),
    });
    expect(await computeModelGroupSwitchOffer(d, 's1', undefined, { excludeCurrentModel: true }))
      .toMatchObject({ providerId: 'openrouter', model: 'openrouter/auto' });
  });

  it('returns null on excludeCurrentModel when the route only contains the same model on multiple accounts', async () => {
    const sameModelRoute: ModelGroupRoute = {
      id: 'r1',
      name: 'GPT-5.4',
      strategy: 'order',
      candidates: [
        { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', accountId: 'sub1' },
        { agentKind: 'codex', providerId: 'openai', model: 'openai-codex/gpt-5.4', accountId: 'sub2' },
      ],
    };
    const d = deps({
      config: { routes: [sameModelRoute] },
      facts: [fact('Sub 1', used(10)), fact('Sub 2', used(10))],
      row: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
      pickedKey: modelGroupCandidateKey(sameModelRoute.candidates[0]),
    });
    expect(await computeModelGroupSwitchOffer(d, 's1', undefined, { excludeCurrentModel: true })).toBeNull();
  });

  it('keeps a paused member of an exhausted remote provider group and unrelated own computers eligible in Smart Routing', async () => {
    const groupRoute: ModelGroupRoute = {
      id: 'r1', name: '主力编程', strategy: 'order',
      candidates: [
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'mini' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'studio' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'macbook' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'share:friend' },
      ],
    };
    const facts = [
      fact('Mac mini', null),
      fact('Mac Studio', used(10)),
      fact('MacBook', used(20)),
      fact('Friend', used(30)),
    ];
    const studioPausedDeps = deps({
      config: { routes: [groupRoute] },
      facts,
      row: { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'mini' },
      pickedKey: modelGroupCandidateKey(groupRoute.candidates[0]),
      readExhaustedProviderGroup: async () => ({
        ownerDeviceId: 'mini',
        providerId: 'anthropic',
        activeMemberKeys: new Set(['local']),
        localDeviceId: 'laptop',
      }),
    });
    expect(await computeModelGroupSwitchOffer(studioPausedDeps, 's1', undefined, { providerGroupExhausted: true }))
      .toMatchObject({ providerId: 'anthropic', model: 'opus', agentDeviceId: 'studio' });
    expect(await computeModelGroupSwitchOffer(studioPausedDeps, 's1', {
      current: groupRoute.candidates[0],
      visited: new Set(),
      accountUnavailable: true,
      recordUnavailable: vi.fn(),
      providerGroupExhausted: true,
    })).toMatchObject({ providerId: 'anthropic', model: 'opus', agentDeviceId: 'studio' });

    const studioActiveDeps = deps({
      config: { routes: [groupRoute] },
      facts,
      row: { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'mini' },
      pickedKey: modelGroupCandidateKey(groupRoute.candidates[0]),
      readExhaustedProviderGroup: async () => ({
        ownerDeviceId: 'mini',
        providerId: 'anthropic',
        activeMemberKeys: new Set(['local', 'device:studio:anthropic']),
        localDeviceId: 'laptop',
      }),
    });
    expect(await computeModelGroupSwitchOffer(studioActiveDeps, 's1', {
      current: groupRoute.candidates[0],
      visited: new Set(),
      accountUnavailable: true,
      recordUnavailable: vi.fn(),
      providerGroupExhausted: true,
    })).toMatchObject({ providerId: 'anthropic', model: 'opus', agentDeviceId: 'macbook' });
  });

  it('detaches onto standalone target in Smart Routing when a delegated provider-group member becomes blocked', async () => {
    const groupRoute: ModelGroupRoute = {
      id: 'r1', name: '主力编程', strategy: 'order',
      candidates: [
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'mini' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'studio' },
      ],
    };
    const facts = [fact('Mac mini', used(100)), fact('Mac Studio', used(15))];
    const d = deps({
      config: { routes: [groupRoute] },
      facts,
      row: { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'studio' },
      pickedKey: modelGroupCandidateKey(groupRoute.candidates[0]),
      readProviderGroupBinding: () => ({
        providerId: 'anthropic',
        memberKey: 'device:studio:anthropic',
        groupDeviceId: 'mini',
      }),
      localDeviceId: () => 'laptop',
    });
    const unavailable: string[] = [];
    const offer = await computeModelGroupSwitchOffer(d, 's1', {
      current: groupRoute.candidates[1],
      visited: new Set(),
      accountUnavailable: true,
      providerGroupMemberBlocked: true,
      recordUnavailable: (c) => unavailable.push(modelGroupCandidateKey(c)),
    });
    expect(offer).toMatchObject({
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'opus',
      agentDeviceId: 'studio',
      fromLabel: 'M · Mac mini',
      modelName: 'M',
      sourceName: 'Mac Studio',
    });
    expect(unavailable).toEqual([modelGroupCandidateKey(groupRoute.candidates[0])]);
  });

  it('skips every candidate on an offline remote location in one hop without affecting local locations', async () => {
    const multiLocationRoute: ModelGroupRoute = {
      id: 'r1', name: '多机路由', strategy: 'order',
      candidates: [
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'offline-mini' },
        { agentKind: 'codex', providerId: 'openai', model: 'gpt', agentDeviceId: 'offline-mini' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus' },
      ],
    };
    const facts = [fact('Mini Claude', used(10)), fact('Mini Codex', used(10)), fact('Local Claude', used(10))];
    const d = deps({
      config: { routes: [multiLocationRoute] }, facts,
      row: { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'offline-mini' },
      pickedKey: modelGroupCandidateKey(multiLocationRoute.candidates[0]),
    });
    const recorded: string[] = [];
    const offer = await computeModelGroupSwitchOffer(d, 's1', {
      current: multiLocationRoute.candidates[0],
      visited: new Set(),
      accountUnavailable: true,
      unavailableDeviceId: 'offline-mini',
      recordUnavailable: (c) => recorded.push(`${c.agentDeviceId ?? 'local'}:${c.providerId}:${c.model}`),
    });
    expect(offer).toMatchObject({ providerId: 'anthropic', model: 'opus' });
    expect(offer?.agentDeviceId).toBeUndefined();
    expect(recorded).toContain('offline-mini:openai:gpt');

    const localOffer = await computeModelGroupSwitchOffer(deps(), 's1', {
      current: CANDIDATES[0],
      visited: new Set(),
      accountUnavailable: true,
      unavailableDeviceId: 'offline-mini',
      recordUnavailable: vi.fn(),
    });
    expect(localOffer).toMatchObject({ providerId: 'acct-b' });
  });

  it.each(['high', undefined])('keeps the route effort only when the fallback supports it: %s', async effort => {
    const d = deps({
      config: { routes: [{ ...route('order'), effort: 'high' }] },
      facts: FACTS.map(fact => ({ ...fact, effort })),
    });
    const offer = await computeModelGroupSwitchOffer(d, 's1', {
      current: CANDIDATES[0], visited: new Set(), accountUnavailable: false, recordUnavailable: vi.fn(),
    });
    expect(offer?.providerId).toBe('acct-a');
    expect(offer?.effort).toBe(effort);
  });

  it('replays an image turn on the next vision candidate when the route has an image exception', async () => {
    const d = deps({
      config: { routes: [{ ...route('order'), exceptions: [{ when: { type: 'image' }, use: 'vision' }] }] },
      facts: FACTS.map((fact, index) => ({ ...fact, acceptsImage: index === 0 || index === 3 })),
    });
    const offer = await computeModelGroupSwitchOffer(d, 's1', {
      current: CANDIDATES[0], visited: new Set(), accountUnavailable: false, hasImages: true, recordUnavailable: vi.fn(),
    });
    expect(offer).toMatchObject({ providerId: 'acct-b', model: 'gpt' });
  });

  it('advances an automatic recovery past both failed candidates', async () => {
    const visited = new Set<string>();
    const recover = (index: number, accountUnavailable: boolean) => computeModelGroupSwitchOffer(deps(), 's1', {
      current: CANDIDATES[index], accountUnavailable, visited,
      recordUnavailable: candidate => visited.add(modelGroupCandidateKey(candidate)),
    });
    expect(await recover(0, true)).toMatchObject({ providerId: 'acct-b', crossEngine: false, fromLabel: 'M · A' });
    expect(await recover(3, false)).toMatchObject({ providerId: 'anthropic', crossEngine: true, fromLabel: 'M · B' });
    expect(await recover(2, false)).toBeNull();
    visited.clear();
    const crossDeps = deps({ facts: [FACTS[0], FACTS[1], FACTS[2], fact('B', used(100))] });
    expect(await computeModelGroupSwitchOffer(crossDeps, 's1', {
      current: CANDIDATES[0], accountUnavailable: true, visited: new Set(), recordUnavailable: vi.fn(),
    })).toMatchObject({ providerId: 'anthropic', crossEngine: true });
    expect(await recover(0, false)).toMatchObject({ providerId: 'acct-a', model: 'gpt-mini' });
  });

  it.each([
    ['skips the same account and offers the next source, across engines', {}, { providerId: 'anthropic', agentKind: 'cc', crossEngine: true, sourceName: 'Claude' }],
    ['skips a source whose quota is used up', { facts: [FACTS[0], FACTS[1], fact('Claude', used(100)), FACTS[3]] }, { providerId: 'acct-b', crossEngine: false }],
    ['skips a source the route has turned off', { config: { routes: [route('order', [2])] } }, { providerId: 'acct-b' }],
    ['skips a source that cannot be picked now', { facts: [FACTS[0], FACTS[1], fact('Claude', null, false), FACTS[3]] }, { providerId: 'acct-b' }],
    ['rotate counts on from the source in use', {
      config: { routes: [route('rotate')] }, row: { providerId: 'anthropic', agentKind: 'cc', model: 'opus' },
      pickedKey: modelGroupCandidateKey({ agentKind: 'cc', providerId: 'anthropic', model: 'opus' }),
      facts: [fact('A', used(10)), fact('A', used(10)), fact('Claude', used(100)), fact('B', used(10))],
    }, { providerId: 'acct-b', crossEngine: true }],
  ] as const)('%s', async (_name, input, expected) => {
    const offer = await computeModelGroupSwitchOffer(deps(input as Parameters<typeof deps>[0]), 's1');
    expect(offer).toMatchObject({ groupName: '主力编程', selection: { type: 'route', id: 'r1' }, ...expected });
  });

  it('prefers the same location first, then falls back to sources on another computer or share', async () => {
    const remote: ModelGroupCandidate = { agentKind: 'codex', providerId: 'acct-c', model: 'gpt', agentDeviceId: 'dev-2' };
    const candidates = [CANDIDATES[0], remote, CANDIDATES[3]];
    const d = deps({ config: { routes: [{ ...route('order'), candidates }] }, facts: [FACTS[0], fact('C', used(10)), FACTS[3]] });
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({ providerId: 'acct-b', crossEngine: false });
    const onlyRemote = deps({ config: { routes: [{ ...route('order'), candidates: [CANDIDATES[0], remote] }] }, facts: [FACTS[0], fact('C', used(10))] });
    expect(await computeModelGroupSwitchOffer(onlyRemote, 's1')).toMatchObject({
      providerId: 'acct-c',
      agentDeviceId: 'dev-2',
      crossLocation: true,
    });
  });

  it('uses the configured recovery route for a local Worker after account exhaustion', async () => {
    const d = deps({ row: { orcaRole: 'worker' } });
    expect(await computeModelGroupSwitchOffer(d, 's1', {
      visited: new Set(), accountUnavailable: true, recordUnavailable: vi.fn(),
      current: { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' },
    })).toMatchObject({ providerId: 'acct-b' });
  });

  it('gives the same answer when asked again (no rotate cursor or decision is advanced)', async () => {
    const d = deps({ config: { routes: [route('rotate')] } });
    const first = await computeModelGroupSwitchOffer(d, 's1');
    expect(await computeModelGroupSwitchOffer(d, 's1')).toEqual(first);
    expect(first).toMatchObject({ providerId: 'anthropic' });
  });

  it.each([
    ['every other source is used up or the same account', { facts: [FACTS[0], FACTS[1], fact('Claude', used(100)), fact('B', used(100))] }],
    ['the route was deleted', { config: { routes: [] } }],
    ['a locked review task', { row: { source: 'review' } }],
  ] as const)('offers nothing for %s', async (_name, input) => {
    const d = deps(input as Parameters<typeof deps>[0]);
    expect(await computeModelGroupSwitchOffer(d, 's1')).toBeNull();
  });

  it.each([
    ['a goal task', { goal: true }],
    ['a shared task', { shared: true }],
    ['an IM task', { row: { source: 'feishu' } }],
    ['a companion', { row: { source: 'bot' } }],
    ['a collaboration lead', { row: { orcaRole: 'lead' } }],
    ['an automation task', { row: { source: 'scheduler' } }],
  ] as const)('offers recovery for %s', async (_name, input) => {
    const d = deps(input as Parameters<typeof deps>[0]);
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({ providerId: 'anthropic' });
    expect(isModelGroupRecoverySource('scheduler')).toBe(true);
    expect(isModelGroupRecoverySource('bot')).toBe(true);
    expect(isModelGroupRecoverySource('review')).toBe(false);
  });

  it('keeps SSH tasks on local/SSH-compatible sources and blocks cross-device candidates', async () => {
    const remote: ModelGroupCandidate = { agentKind: 'codex', providerId: 'acct-c', model: 'gpt', agentDeviceId: 'dev-2' };
    const d = deps({
      row: { remoteHostId: 'host-1' },
      config: { routes: [{ ...route('order'), candidates: [CANDIDATES[0], remote, CANDIDATES[3]] }] },
      facts: [FACTS[0], fact('C', used(10)), FACTS[3]],
    });
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({ providerId: 'acct-b' });
    expect(d.candidateFacts).toHaveBeenCalledWith(
      expect.objectContaining({ candidates: expect.arrayContaining([expect.objectContaining({ agentDeviceId: 'dev-2', off: true })]) }),
      undefined,
      { sshHostId: 'host-1' },
    );

    const crossEngineOnly = deps({
      row: { remoteHostId: 'host-1', agentKind: 'codex', providerId: 'acct-a', model: 'gpt' },
      config: { routes: [{ ...route('order'), candidates: [CANDIDATES[0], CANDIDATES[2]] }] },
      facts: [FACTS[0], FACTS[2]],
    });
    expect(await computeModelGroupSwitchOffer(crossEngineOnly, 's1', {
      current: CANDIDATES[0], accountUnavailable: false, excludeCurrentModel: true,
      visited: new Set(), recordUnavailable: vi.fn(),
    })).toBeNull();
    expect(await computeModelGroupSwitchOffer(crossEngineOnly, 's1', undefined, { excludeCurrentModel: true })).toBeNull();
  });

  it('recovers a read-only guest lane only onto sources this computer can run read-only', async () => {
    const remote: ModelGroupCandidate = { agentKind: 'codex', providerId: 'acct-c', model: 'gpt', agentDeviceId: 'dev-2' };
    const plugin: ModelGroupCandidate = { agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'default' };
    const d = deps({
      config: { routes: [{ ...route('order'), candidates: [CANDIDATES[0], remote, plugin, CANDIDATES[3]] }] },
      facts: [FACTS[0], fact('C', used(10)), fact('Agy', used(10)), FACTS[3]],
    });
    const recovery = (readOnlyLocal?: true) => ({
      current: CANDIDATES[0], accountUnavailable: true, visited: new Set<string>(), recordUnavailable: vi.fn(),
      ...(readOnlyLocal ? { readOnlyLocal } : {}),
    });
    expect(await computeModelGroupSwitchOffer(d, 's1', recovery(true))).toMatchObject({ providerId: 'acct-b' });
    const onlyElsewhere = deps({
      config: { routes: [{ ...route('order'), candidates: [CANDIDATES[0], remote, plugin] }] },
      facts: [FACTS[0], fact('C', used(10)), fact('Agy', used(10))],
    });
    expect(await computeModelGroupSwitchOffer(onlyElsewhere, 's1', recovery())).not.toBeNull();
    expect(await computeModelGroupSwitchOffer(onlyElsewhere, 's1', recovery(true))).toBeNull();
  });

  it('recovers a task currently running on another computer back to a healthy local or remote source', async () => {
    const remoteCurrent: ModelGroupCandidate = { agentKind: 'codex', providerId: 'acct-a', model: 'gpt', agentDeviceId: 'dev-2' };
    const localBackup: ModelGroupCandidate = { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' };
    const d = deps({
      row: { agentDeviceId: 'dev-2' },
      pickedKey: modelGroupCandidateKey(remoteCurrent),
      config: { routes: [{ ...route('order'), candidates: [remoteCurrent, localBackup] }] },
      facts: [fact('A · dev-2', used(100)), fact('B', used(10))],
    });
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({
      providerId: 'acct-b',
      crossLocation: true,
    });
  });

  it('offers nothing without a record or scheduled model group and skips candidate facts', async () => {
    const d = deps({ pickedKey: null });
    expect(await computeModelGroupSwitchOffer(d, 's1')).toBeNull();
    expect(d.candidateFacts).not.toHaveBeenCalled();
  });

  it('uses the active scheduled baseline modelGroupId for manual and automatic recovery even when the session has a different permanent binding', async () => {
    const acpCandidate: ModelGroupCandidate = {
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'claude-sonnet-5-5',
      agentDeviceId: 'mac-mini',
    };
    const localClaude: ModelGroupCandidate = {
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-sonnet-5-5',
    };
    const scheduledRoute: ModelGroupRoute = {
      id: 'src:sonnet',
      name: 'Sonnet 5.5',
      strategy: 'order',
      candidates: [acpCandidate, localClaude],
    };
    const baseline = JSON.stringify({
      scopeId: 'sched-1',
      modelGroupId: 'src:sonnet',
      agentKind: 'codex',
      agentDeviceId: null,
      model: 'gpt',
      providerId: 'acct-a',
      effort: 'high',
      fastMode: false,
    });
    const d = deps({
      config: { routes: [route('order'), scheduledRoute] },
      row: {
        agentKind: 'acp',
        providerId: acpCandidate.providerId,
        model: acpCandidate.model,
        agentDeviceId: acpCandidate.agentDeviceId,
        scheduledModelBaseline: baseline,
      },
      facts: [fact('Antigravity', used(100)), fact('Anthropic', used(20))],
    });
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({
      selection: { type: 'route', id: 'src:sonnet' },
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-sonnet-5-5',
      crossEngine: true,
      crossLocation: true,
    });
    expect(await computeModelGroupSwitchOffer(d, 's1', {
      current: acpCandidate,
      visited: new Set(),
      accountUnavailable: true,
      recordUnavailable: vi.fn(),
    })).toMatchObject({
      selection: { type: 'route', id: 'src:sonnet' },
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-sonnet-5-5',
      crossEngine: true,
      crossLocation: true,
    });

    const unbound = deps({
      pickedKey: null,
      config: { routes: [scheduledRoute] },
      row: {
        agentKind: 'acp',
        providerId: acpCandidate.providerId,
        model: acpCandidate.model,
        agentDeviceId: acpCandidate.agentDeviceId,
        scheduledModelBaseline: baseline,
      },
      facts: [fact('Antigravity', used(100)), fact('Anthropic', used(20))],
    });
    expect(await computeModelGroupSwitchOffer(unbound, 's1')).toMatchObject({
      selection: { type: 'route', id: 'src:sonnet' },
      providerId: 'anthropic',
    });

    const fixedOverride = deps({
      row: {
        scheduledModelBaseline: JSON.stringify({
          scopeId: 'sched-fixed',
          agentKind: 'codex',
          agentDeviceId: null,
          model: 'gpt',
          providerId: 'acct-a',
          effort: 'high',
          fastMode: false,
        }),
      },
    });
    expect(await computeModelGroupSwitchOffer(fixedOverride, 's1')).toBeNull();
    expect(fixedOverride.candidateFacts).not.toHaveBeenCalled();

    expect(readScheduledBaselineModelGroupState(baseline)).toEqual({
      active: true,
      selection: { type: 'route', id: 'src:sonnet' },
    });
    expect(readScheduledBaselineModelGroupState(JSON.stringify({
      scopeId: 'sched-fixed',
      agentKind: 'codex',
      model: 'gpt',
      providerId: 'acct-a',
      effort: null,
      fastMode: false,
    }))).toEqual({ active: true, selection: null });
    expect(readScheduledBaselineModelGroupState(JSON.stringify({
      scopeId: 'pending-bot',
      pendingBotProfileVersion: 2,
      modelGroupId: 'src:sonnet',
      agentKind: 'codex',
      model: 'gpt',
      providerId: 'acct-a',
      effort: null,
      fastMode: false,
    }))).toEqual({ active: false });
  });

  it('offers nothing while the task is on another model, and offers again once it is on the recorded one', async () => {
    const elsewhere = deps({ row: { providerId: 'acct-b' } });
    expect(await computeModelGroupSwitchOffer(elsewhere, 's1')).toBeNull();
    expect(elsewhere.candidateFacts).not.toHaveBeenCalled();
    expect(await computeModelGroupSwitchOffer(deps(), 's1')).not.toBeNull();
  });

  it('treats distinct plugin engines as cross-engine and same plugin engine models as same-engine', async () => {
    const dshA: ModelGroupCandidate = { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'deepseek-v4' };
    const dshB: ModelGroupCandidate = { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'deepseek-r1' };
    const agy: ModelGroupCandidate = { agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro' };
    const acpRoute: ModelGroupRoute = {
      id: 'r1',
      name: '插件主力',
      strategy: 'order',
      candidates: [dshA, agy, dshB],
    };
    const acpDeps = deps({
      config: { routes: [acpRoute] },
      row: { agentKind: 'acp', providerId: dshA.providerId, model: dshA.model },
      pickedKey: modelGroupCandidateKey(dshA),
      facts: [fact('DSH', used(100)), fact('AGY', used(20)), fact('DSH', used(20))],
    });
    const bannerOffer = await computeModelGroupSwitchOffer(acpDeps, 's1');
    expect(bannerOffer).toMatchObject({
      agentKind: 'acp',
      providerId: agy.providerId,
      model: agy.model,
      crossEngine: true,
    });
    const sameEngineRecovery = await computeModelGroupSwitchOffer(acpDeps, 's1', {
      current: dshA,
      visited: new Set(),
      accountUnavailable: false,
      recordUnavailable: vi.fn(),
    });
    expect(sameEngineRecovery).toMatchObject({
      agentKind: 'acp',
      providerId: dshB.providerId,
      model: dshB.model,
      crossEngine: false,
    });
  });
});

function bindPendingRoute(
  registry: ReturnType<typeof createPendingAgentSwitchRegistry>,
  sessionId: string,
  route: { agentKind: 'codex'; providerId: string; model: string; agentDeviceId?: string },
) {
  const handlers = createModelGroupHandlers({
    runtime: () => { throw new Error('Unexpected runtime lookup'); },
    readSessionTarget: async () => null,
    readTaskAccount: () => undefined,
    routeNotePorts: {} as never,
    isDeviceLink: () => false,
    deviceLinkOrigin: () => undefined,
    markPendingModelGroupPick: registry.markModelGroupPick,
  });
  handlers.bindSession({ sessionId, selection: { type: 'route', id: 'r1' }, route }, () => {});
}

describe('model group session bindings', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-group-bindings-'));
    paths.file = path.join(dir, 'model-group-session-bindings.json');
    paths.owner = 'owner-1';
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([true, false])('rejects a failed route write before canceling or pinning without a stored choice (confirm=%s)', async confirmBinding => {
    const sessionId = 'route-write';
    const route = { agentKind: 'acp' as const, providerId: 'acp-plugin:test:engine', model: 'B' };
    const request = { sessionId, selection: { type: 'route' as const, id: 'next' }, route, taskEffort: true, taskEffortLevel: 'high', confirmBinding };
    const cancelDeferredRouteChoice = vi.fn(async () => true);
    const markPendingModelGroupPick = vi.fn();
    const pinLocalSource = vi.fn();
    const handlers = createModelGroupHandlers({
      isDeviceLink: () => true,
      deviceLinkOrigin: () => 'owner',
      readTaskAccount: () => undefined,
      runtime: () => { throw new Error('Unexpected runtime lookup'); },
      readSessionTarget: async () => ({ status: 'active', ...route }),
      routeNotePorts: {} as never,
      cancelDeferredRouteChoice, markPendingModelGroupPick, pinLocalSource,
      hasLiveSession: () => false, rebuildForAccountChange: vi.fn(),
    });
    expect(bindModelGroupSession(sessionId, { type: 'route', id: 'old' }, modelGroupCandidateKey(route))).toBe(true);
    const write = vi.spyOn(atomicFiles, 'atomicWriteFileSync').mockImplementationOnce(() => {
      throw new Error('Disk full');
    });
    try {
      await expect(handlers.bindSession(request)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(write).toHaveBeenCalledOnce();
    } finally {
      write.mockRestore();
    }
    expect(readModelGroupSessionBinding(sessionId)?.selection.id).toBe('old');
    expect(cancelDeferredRouteChoice).not.toHaveBeenCalled();
    expect(markPendingModelGroupPick).not.toHaveBeenCalled();
    expect(pinLocalSource).not.toHaveBeenCalled();

    await expect(handlers.bindSession(request)).resolves.toEqual(confirmBinding ? {
      deferred: false, sessionId, selection: request.selection, pickedKey: modelGroupCandidateKey(route),
      taskEffort: true, taskEffortLevel: 'high',
    } : undefined);
    expect(readModelGroupSessionBinding(sessionId)).toMatchObject({
      selection: request.selection, taskEffort: true, taskEffortLevel: 'high',
    });
    expect(cancelDeferredRouteChoice).not.toHaveBeenCalled();
    expect(markPendingModelGroupPick).toHaveBeenCalledExactlyOnceWith(sessionId, modelGroupCandidateKey(route));
    expect(pinLocalSource).toHaveBeenCalledExactlyOnceWith(sessionId, { providerId: route.providerId });
  });

  it.each([undefined, 'native-a'])('keeps a deferred ACP route across accounts (native session %s)', async sdkSessionId => {
    const sessionId = 'deferred-account-change';
    const store = testModelChoiceStore(() => 'owner-1');
    const providerId = 'acp-plugin:test:engine';
    const selection = { type: 'route' as const, id: 'next' };
    const current = { status: 'active', agentKind: 'acp', providerId, model: 'B', sdkSessionId };
    await store.write(sessionId, { kind: 'route', selection, options: {} });
    const target = { agentKind: 'acp' as const, providerId, model: 'B', accountId: 'account-B' };
    const cancelDeferredRouteChoice = vi.fn(async () => true);
    const markPendingModelGroupPick = vi.fn();
    const readTaskAccount = vi.fn(() => 'account-A');
    const handlers = createModelGroupHandlers({
      isDeviceLink: () => true,
      deviceLinkOrigin: () => 'owner',
      readTaskAccount,
      runtime: () => { throw new Error('Unexpected runtime lookup'); },
      readSessionTarget: async () => current,
      readSessionModelChoice: store.read,
      routeNotePorts: {} as never,
      cancelDeferredRouteChoice,
      markPendingModelGroupPick,
    });

    expect(await handlers.bindSession({ sessionId, selection, route: target })).toBeUndefined();
    if (sdkSessionId) expect(readTaskAccount).toHaveBeenCalledExactlyOnceWith(sessionId, providerId, sdkSessionId);
    else expect(readTaskAccount).toHaveBeenCalledExactlyOnceWith(sessionId, providerId);
    expect(cancelDeferredRouteChoice).not.toHaveBeenCalled();
    const bound = sdkSessionId ? { ...target, accountId: 'account-A' } : target;
    expect(markPendingModelGroupPick).toHaveBeenCalledExactlyOnceWith(sessionId, modelGroupCandidateKey(bound));
  });

  it('reconciles a late bind against an active native account while letting pre-create binds replace stale pins', async () => {
    const providerId = 'acp-plugin:test:engine';
    const baseRoute = { agentKind: 'acp' as const, providerId, model: 'B', accountId: 'acct-b' };
    const selection = { type: 'route' as const, id: 'pool-route' };
    let target: {
      status: 'active';
      agentKind: 'acp';
      providerId: string;
      model: string;
      sdkSessionId: string | null;
    } | null = null;
    const cancelDeferredRouteChoice = vi.fn(async () => true);
    const pinLocalSource = vi.fn();
    const readTaskAccount = vi.fn((_sid: string, _providerId: string, nativeSessionId?: string | null) => (
      nativeSessionId === 'native-a' ? 'acct-a' : undefined
    ));
    const handlers = createModelGroupHandlers({
      isDeviceLink: () => true,
      deviceLinkOrigin: () => 'owner',
      readTaskAccount,
      runtime: () => { throw new Error('Unexpected runtime lookup'); },
      readSessionTarget: async () => target,
      routeNotePorts: {} as never,
      cancelDeferredRouteChoice,
      pinLocalSource,
      hasLiveSession: () => false,
      rebuildForAccountChange: vi.fn(),
    });

    await handlers.bindSession({ sessionId: 'prebind-task', selection, route: baseRoute });
    expect(readModelGroupSessionBinding('prebind-task')?.pickedKey).toBe(modelGroupCandidateKey(baseRoute));
    expect(pinLocalSource).toHaveBeenLastCalledWith('prebind-task', {
      providerId,
      accountId: 'acct-b',
      replace: true,
    });

    target = { status: 'active', agentKind: 'acp', providerId, model: 'B', sdkSessionId: null };
    await handlers.bindSession({ sessionId: 'deferred-task', selection, route: baseRoute });
    expect(readModelGroupSessionBinding('deferred-task')?.pickedKey).toBe(modelGroupCandidateKey(baseRoute));
    expect(pinLocalSource).toHaveBeenLastCalledWith('deferred-task', {
      providerId,
      accountId: 'acct-b',
    });

    cancelDeferredRouteChoice.mockClear();
    target = { status: 'active', agentKind: 'acp', providerId, model: 'B', sdkSessionId: 'native-a' };
    await handlers.bindSession({ sessionId: 'legacy-remote-task', selection, route: baseRoute });
    expect(readTaskAccount).toHaveBeenLastCalledWith('legacy-remote-task', providerId, 'native-a');
    expect(readModelGroupSessionBinding('legacy-remote-task')?.pickedKey).toBe(
      modelGroupCandidateKey({ ...baseRoute, accountId: 'acct-a' }),
    );
    expect(pinLocalSource).toHaveBeenLastCalledWith('legacy-remote-task', {
      providerId,
      accountId: 'acct-a',
    });
    expect(cancelDeferredRouteChoice).not.toHaveBeenCalled();
  });

  it.each(['match', 'other-device', 'other-model', 'deferred-route', 'unmarked'])(
    'confirms only the persisted and marked pending remote candidate (%s)', async (mode) => {
      const sessionId = 'pending-recovery';
      const selection = { type: 'route' as const, id: 'r1' };
      const target = { ...CANDIDATES[0]!, agentDeviceId: 'worker' };
      const store = testModelChoiceStore(() => 'owner-1');
      const registry = createPendingAgentSwitchRegistry(store);
      const intent = {
        targetAgentKind: 'codex' as const, providerId: target.providerId, model: target.model,
        targetAgentDeviceId: target.agentDeviceId, rememberRemoteSelection: true as const,
      };
      await registry.set(sessionId, intent);
      if (mode === 'other-device') await store.write(sessionId, { kind: 'manual', intent: { ...intent, targetAgentDeviceId: 'other' } });
      if (mode === 'other-model') await store.write(sessionId, { kind: 'manual', intent: { ...intent, model: 'other' } });
      if (mode === 'deferred-route') await store.write(sessionId, { kind: 'route', selection, options: {} });
      const handlers = createModelGroupHandlers({
        isDeviceLink: () => true, deviceLinkOrigin: () => 'owner',
        runtime: () => ({ refreshAutoModelGroupRoutes: vi.fn() }) as never,
        readTaskAccount: () => undefined, routeNotePorts: {} as never,
        readSessionTarget: async () => ROW, readSessionModelChoice: store.read,
        readPendingSessionTarget: id => projectPendingModelGroupTarget(registry.get(id)),
        markPendingModelGroupPick: mode === 'unmarked' ? undefined : registry.markModelGroupPick,
      });
      const receipt = await handlers.bindSession({ sessionId, selection, route: target, confirmBinding: true });
      if (mode !== 'match') {
        expect(receipt).toBeUndefined();
        return;
      }
      expect(receipt).toEqual({ deferred: false, sessionId, selection, pickedKey: modelGroupCandidateKey(target) });
      expect(registry.get(sessionId)?.modelGroupPickedKey).toBe(readModelGroupSessionBinding(sessionId)?.pickedKey);
      expect(await handlers.getSessionBinding({ sessionId })).toBeNull();
    },
  );

  it.each(['account', 'retry', 'ordinary', 'detached', 'reselected'])('applies a pending return to the task computer with the matching history (%s)', async mode => {
    const sessionId = 'return-to-local';
    const target = { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt' };
    const row = { ...target, id: sessionId, status: 'active' as const, agentDeviceId: 'worker',
      remoteHostId: null, orcaRole: null, sdkSessionId: 'remote-id', workingDir: '/project' };
    const store = testModelChoiceStore(() => 'owner-1');
    const pendingSwitches = createPendingAgentSwitchRegistry(store);
    const deps: MakerSessionAgentSwitchHandlerDeps = {
      pendingSwitches, getSessionRow: async () => row, getLiveSession: () => null, closeSession: vi.fn(),
      assertStoredLocalModelAvailable: vi.fn(),
      listMessagesForHandoff: async () => [
        { role: 'user', content: 'saved history', createdAt: 1 },
        { role: 'user', clientId: 'original', content: 'failed request', createdAt: 2 },
      ],
      relocateNativeHistory: vi.fn(async () => 'copied-id'), applyAgentSwitchToDb: vi.fn(),
      setSessionProvider: vi.fn(), insertBoundaryMessage: vi.fn(async () => 'boundary'),
      applyResumeFallbackAtomically: vi.fn(), setPendingHandoff: vi.fn(), bootstrapSwitchedSession: vi.fn(),
      withCloseSuppressed: async (_id, run) => run(), log: { info: vi.fn(), warn: vi.fn() },
    };
    await performSessionAgentSwitch(deps, {
      sessionId, targetAgentKind: target.agentKind, providerId: target.providerId, model: target.model, agentDeviceId: null,
    });
    expect(pendingSwitches.get(sessionId)?.targetAgentDeviceId).toBeNull();
    const route = { ...target, accountId: mode === 'ordinary' ? undefined : 'next' };
    const key = modelGroupCandidateKey(route);
    const selection = { type: 'route' as const, id: 'r' };
    const handlers = createModelGroupHandlers({
      isDeviceLink: () => true, deviceLinkOrigin: () => 'owner',
      runtime: () => { throw new Error('unexpected runtime lookup'); }, routeNotePorts: {} as never,
      readTaskAccount: () => route.accountId, pinLocalSource: async () => true,
      hasLiveSession: () => false, rebuildForAccountChange: vi.fn(),
      readSessionTarget: async () => row, readSessionModelChoice: store.read,
      readPendingSessionTarget: id => projectPendingModelGroupTarget(pendingSwitches.get(id)),
      markPendingModelGroupPick: pendingSwitches.markModelGroupPick,
    });
    expect(await handlers.bindSession({ sessionId, selection, route, confirmBinding: true })).toMatchObject({ pickedKey: key });
    if (mode === 'detached') unbindModelGroupSession(sessionId);
    if (mode === 'reselected') await store.write(sessionId, { kind: 'manual', intent: {
      targetAgentKind: target.agentKind, model: target.model, providerId: target.providerId, targetAgentDeviceId: null,
    } });
    const restarted = createPendingAgentSwitchRegistry(store);
    await restarted.restore!(sessionId);
    deps.pendingSwitches = restarted;
    const matched = mode !== 'detached' && mode !== 'reselected';
    expect(restarted.get(sessionId)?.modelGroupPickedKey).toBe(matched ? key : undefined);
    await applyPendingAgentSwitchIfIdle(deps, sessionId, mode === 'retry' ? {
      accountReplay: { sourceClientIds: ['original'], retryClientId: 'failed-replay' },
    } : undefined);
    const rebuild = mode === 'account' || mode === 'retry';
    expect(deps.relocateNativeHistory).toHaveBeenCalledTimes(Number(!rebuild));
    expect(vi.mocked(deps.applyAgentSwitchToDb).mock.calls[0]?.[1]).toMatchObject({
      agentDeviceId: null, sdkSessionId: rebuild ? null : 'copied-id',
    });
    if (mode === 'retry') {
      const [, full, , replay] = vi.mocked(deps.setPendingHandoff).mock.calls[0]!;
      expect(full).toContain('failed request');
      expect(replay?.userClientId).toBe('failed-replay');
      expect(replay?.text).toContain('saved history');
      expect(replay?.text).not.toContain('failed request');
      expect(vi.mocked(deps.insertBoundaryMessage).mock.calls[0]?.[1]).toMatchObject({ handoff: full, accountReplay: replay });
    }
    if (mode === 'account') expect(deps.setPendingHandoff).toHaveBeenCalledWith(sessionId, expect.stringContaining('saved history'), undefined);
    expect(vi.mocked(deps.applyAgentSwitchToDb).mock.calls[0]?.[2]?.binding).toEqual(matched ? { selection, pickedKey: key } : null);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(matched ? key : undefined);
  });

  it('rejects a failed detach even when a pending route was canceled', async () => {
    const id = 'failed-detach';
    const route = { agentKind: 'codex' as const, providerId: 'openai', model: 'initial' };
    expect(bindModelGroupSession(id, { type: 'route', id: 'old' }, modelGroupCandidateKey(route))).toBe(true);
    const handlers = createModelGroupHandlers({
      readTaskAccount: () => undefined, runtime: () => { throw new Error('unexpected runtime'); },
      isDeviceLink: () => true, deviceLinkOrigin: () => 'owner',
      readSessionTarget: async () => null, routeNotePorts: {} as never, cancelDeferredRouteChoice: async () => true,
    });
    const write = vi.spyOn(atomicFiles, 'atomicWriteFileSync').mockImplementationOnce(() => { throw new Error('full'); });
    try {
      await expect(handlers.unbindSession({ sessionId: id })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(readModelGroupSessionBinding(id)?.selection.id).toBe('old');
      await expect(handlers.unbindSession({ sessionId: id })).resolves.toMatchObject({ unbound: true });
      expect(readModelGroupSessionBinding(id)).toBeNull();
    } finally {
      write.mockRestore();
    }
  });

  it('publishes a binding change when unbinding only cancels a deferred route on an already detached task', async () => {
    const sessionId = 'detached-task';
    expect(unbindModelGroupSession(sessionId)).toBe(false);
    const cancelDeferredRouteChoice = vi.fn(async (_sessionId: string) => false).mockResolvedValueOnce(true);
    const handlers = createModelGroupHandlers({
      readTaskAccount: () => undefined,
      runtime: () => { throw new Error('Unbind does not use the route runtime'); },
      isDeviceLink: () => false,
      deviceLinkOrigin: () => undefined,
      readSessionTarget: async () => null,
      routeNotePorts: {} as never,
      cancelDeferredRouteChoice,
    });
    const changed = vi.fn();
    const unsubscribe = subscribeModelGroupSessionBindings(changed);
    try {
      await expect(handlers.unbindSession({ sessionId })).resolves.toMatchObject({ unbound: true });
      expect(changed).toHaveBeenCalledExactlyOnceWith(sessionId);
      await expect(handlers.unbindSession({ sessionId })).resolves.toMatchObject({ unbound: false });
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('routes a remote-controlled task with local sources; only an explicit remote run needs the grant', async () => {
    const closed = { agentKind: 'codex', providerId: 'closed', model: 'gpt' } as const;
    const open = { ...closed, providerId: 'open' };
    const config = () => ({ routes: [{ id: 'r', name: 'Route', strategy: 'order' as const, candidates: [closed, open] }] });
    const view = (id: string) => ({ id, name: id, connected: true, source: 'user',
      agents: ['codex'], routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt', name: 'GPT', efforts: [] }] },
    }) as unknown as ProviderView;
    const remoteInvocable = vi.fn((id: string) => id === 'open');
    const resolver = createModelGroupResolver({
      config, views: async () => [view('closed'), view('open')],
      agents: () => ['codex'], harnessInstalled: async () => true, quotaWindows: async () => new Map(),
      remoteInvocable, scope: () => 'owner', now: () => NOW,
    });
    const handlers = createModelGroupHandlers({
      readTaskAccount: () => undefined,
      readSessionTarget: async () => null,
      routeNotePorts: {} as never,
      isDeviceLink: () => true, deviceLinkOrigin: () => 'owner',
      runtime: () => ({ resolver } as ReturnType<Parameters<typeof createModelGroupHandlers>[0]['runtime']>),
    });
    const resolve = (dryRun: boolean, remoteInvocableOnly?: true) =>
      handlers.resolve({ selection: { type: 'route', id: 'r' }, dryRun, ...(remoteInvocableOnly ? { remoteInvocableOnly } : {}) });
    expect(await resolve(true)).toMatchObject({ outcome: 'routed', route: closed });
    expect(await resolve(false)).toMatchObject({ outcome: 'routed', route: closed });
    expect(remoteInvocable).not.toHaveBeenCalled();
    expect(await resolve(false, true)).toMatchObject({ outcome: 'routed', route: open });
  });

  it.each(['route-last', 'manual-last', 'route-fast-off'] as const)('keeps the last explicit choice (%s)', async (last) => {
    const sessionId = 'restart-choice';
    const selection = { type: 'route' as const, id: 'r' };
    const a = { agentKind: 'pi', providerId: 'a', model: 'model-a' } as const;
    const b = { agentKind: 'pi', providerId: 'b', model: 'model-b', agentDeviceId: 'computer-b' } as const;
    const currentRow = { ...a, source: 'desktop', agentDeviceId: null, fastMode: last === 'route-fast-off' };
    let bExcluded = false;
    const config = () => ({ routes: [{ id: 'r', name: 'Route', strategy: 'order' as const,
      candidates: [{ ...b, ...(bExcluded ? { off: true } : {}) }, a] }] });
    const view = (id: string, model: string) => ({ id, name: id, connected: true, source: 'user',
      agents: ['pi'], routing: { pi: { enabled: true } },
      models: { pi: [{ id: model, name: model, efforts: [] }] },
    }) as unknown as ProviderView;
    const resolver = createModelGroupResolver({
      config, views: async () => [view('a', a.model)], agents: () => ['pi'],
      locations: async () => ({ status: 'ready', locations: [{ agentDeviceId: 'computer-b' }] }),
      remoteViews: async () => ({ views: [view('b', b.model)], stale: false }),
      harnessInstalled: async () => true, quotaWindows: async () => new Map(),
      remoteInvocable: () => false, scope: () => 'owner-1', now: () => NOW,
    });
    const store = testModelChoiceStore(() => 'owner-1');
    const newRegistry = () => createPendingAgentSwitchRegistry(store);
    const first = newRegistry();
    const pickB = () => first.set(sessionId, {
      targetAgentKind: 'pi', providerId: b.providerId, model: b.model, targetAgentDeviceId: b.agentDeviceId,
      rememberRemoteSelection: true,
    });
    const handlers = createModelGroupHandlers({
      readTaskAccount: () => undefined,
      isDeviceLink: () => true, deviceLinkOrigin: () => 'owner', runtime: () => ({ resolver }),
      readSessionTarget: async () => currentRow,
      readPendingSessionTarget: (id: string) => projectPendingModelGroupTarget(first.get(id)),
      readSessionModelChoice: store.read,
      saveDeferredRouteChoice: async (...[id, choice, options]: Parameters<NonNullable<Parameters<typeof createModelGroupHandlers>[0]['saveDeferredRouteChoice']>>) => {
        await store.write(id, { kind: 'route', selection: choice, options });
        first.forget(id);
      },
    } as unknown as Parameters<typeof createModelGroupHandlers>[0]);
    await pickB();
    const selected = await handlers.resolve({ selection, existingSession: true });
    expect(selected).toMatchObject({ outcome: 'routed', route: b, supportsDeferredSessionSelection: true });
    const readConfig = vi.spyOn(modelGroupStore, 'readModelGroupsConfigForSelected').mockImplementation(config);
    try {
      await expect(handlers.bindSession({ sessionId, selection, deferSelection: last === 'route-fast-off' ? { fastMode: false } : {} })).resolves.toEqual({ deferred: true });
    } finally {
      readConfig.mockRestore();
    }
    if (last === 'manual-last') await pickB();
    bExcluded = true;

    const reloaded = newRegistry();
    await reloaded.restore?.(sessionId);
    const projection = async () => {
      const saved = await store.read(sessionId);
      return projectModelGroupSessionBinding({
      readTaskAccount: () => undefined,
      deferredRoute: saved?.choice.kind === 'route' ? saved.choice.selection : undefined,
      binding: readModelGroupSessionBinding(sessionId), config: config(), current: currentRow,
      pending: projectPendingModelGroupTarget(reloaded.get(sessionId)),
      });
    };
    if (last === 'manual-last') {
      expect(await projection()).toBeNull();
      expect(reloaded.get(sessionId)).toMatchObject({ model: b.model, providerId: b.providerId, targetAgentDeviceId: b.agentDeviceId });
      const dispatch = vi.fn();
      await applyPendingAgentSwitchIfIdle({
        pendingSwitches: reloaded,
        getSessionRow: async () => ({
          id: sessionId, ...currentRow, status: 'active', remoteHostId: null, orcaRole: null, sdkSessionId: null,
        }),
        getLiveSession: () => null,
        closeSession: async () => {},
        listMessagesForHandoff: async () => [],
        applyAgentSwitchToDb: async (_id, change) => {
          dispatch({ providerId: change.providerId, agentDeviceId: change.agentDeviceId });
        },
        setSessionProvider: () => {},
        insertBoundaryMessage: async () => 'boundary-1',
        applyResumeFallbackAtomically: async () => {},
        setPendingHandoff: () => {},
        bootstrapSwitchedSession: async () => {},
        withCloseSuppressed: async (_id, run) => run(),
        log: { info: vi.fn(), warn: vi.fn() },
      }, sessionId);
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({ providerId: b.providerId, agentDeviceId: b.agentDeviceId });
      expect(reloaded.get(sessionId)).toBeUndefined();
      return;
    }
    expect(await projection()).toMatchObject({ routeName: 'Route', selection, pendingSwitch: true });
    expect(reloaded.get(sessionId)).toBeUndefined();
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const applySameEngineRoute = vi.fn<Parameters<typeof runModelGroupBeforeSend>[0]['applySameEngineRoute']>(
      async ({ modelChoiceCommit }) => {
        if (modelChoiceCommit) store.land(sessionId, modelChoiceCommit);
        return {};
      },
    );
    await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => currentRow,
      readDeferredChoice: store.read,
      commitUnchangedDeferredChoice: async (id, commit) => {
        await store.write(id, { kind: 'applied', binding: commit.binding }, commit.expected);
      },
      settleAppliedChoice: async (id) => {
        const record = await store.read(id);
        if (record?.choice.kind !== 'applied' || !record.choice.binding) throw new Error('missing receipt');
        bindModelGroupSession(id, record.choice.binding.selection, record.choice.binding.pickedKey);
        await store.clear(id, record.raw);
      },
      resolveDeferredSelection: resolver.resolve,
      commitDeferredSelection: resolver.commit,
      evaluateTurnRouting: async () => ({ action: 'keep', reason: 'unbound' }),
      performCrossSwitch, applySameEngineRoute,
    }, sessionId);
    const bound = await readActiveModelGroupBindingForDispatch(sessionId, currentRow);
    expect(bound).toMatchObject({ selection, pickedKey: modelGroupCandidateKey(a) });
    expect(await store.read(sessionId)).toBeNull();
    expect(performCrossSwitch).not.toHaveBeenCalled();
    if (last === 'route-fast-off') {
      expect(applySameEngineRoute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fastMode: false }));
    } else {
      expect(applySameEngineRoute).not.toHaveBeenCalled();
    }
  });

  it('keeps only the newest records', () => {
    const bindings = Object.fromEntries(Array.from({ length: MODEL_GROUP_SESSION_BINDINGS_MAX }, (_, n) =>
      [`s${n}`, { selection: { type: 'route', id: 'r1' }, pickedKey: CURRENT, at: n + 1 }]));
    fs.writeFileSync(paths.file, JSON.stringify({ bindings }));
    bindModelGroupSession('new', { type: 'route', id: 'r2' }, CURRENT, 10_000);
    const saved = JSON.parse(fs.readFileSync(paths.file, 'utf8')) as { bindings: Record<string, unknown> };
    expect(Object.keys(saved.bindings)).toHaveLength(MODEL_GROUP_SESSION_BINDINGS_MAX);
    expect(readModelGroupSessionBinding('s0')).toBeNull();
    expect(readModelGroupSessionBinding('new')).toEqual({ selection: { type: 'route', id: 'r2' }, pickedKey: CURRENT, at: 10_000 });
  });

  it.each([
    ['bind', 'EBUSY'], ['bind', 'EIO'], ['detach', 'EIO'],
  ])('preserves other tasks when %s cannot read the file (%s)', async (action, code) => {
    const selection = { type: 'route', id: 'r1' } as const;
    expect(bindModelGroupSession('a', selection, CURRENT, 1, { taskEffort: true, taskEffortLevel: 'high' })).toBe(true);
    expect(bindModelGroupSession('b', selection, CURRENT, 2)).toBe(true);
    unbindModelGroupSession('detached', 3);
    const original = fs.readFileSync(paths.file, 'utf8');
    const changed = vi.fn();
    const unsubscribe = subscribeModelGroupSessionBindings(changed);
    const read = vi.spyOn(atomicFiles, 'readAtomicFileSync').mockImplementation(() => {
      throw Object.assign(new Error('read failed'), { code });
    });
    try {
      if (action === 'bind') {
        expect.soft(bindModelGroupSession('c', selection, CURRENT, 4)).toBe(false);
      } else {
        expect.soft(() => unbindModelGroupSession('b', 5, { throwOnFailure: true }))
          .toThrow(expect.objectContaining({ code: 'PRECONDITION_FAILED' }));
      }
      expect(fs.readFileSync(paths.file, 'utf8')).toBe(original);
      expect(changed).not.toHaveBeenCalled();
      expect(await readModelGroupBindingForDispatch('a')).toMatchObject({ taskEffortLevel: 'high' });
      expect(await readModelGroupBindingForDispatch('c')).toBeNull();
    } finally {
      read.mockRestore();
      unsubscribe();
    }
    expect(bindModelGroupSession('c', selection, CURRENT, 6)).toBe(true);
    expect(readModelGroupSessionBinding('a')).toMatchObject({ taskEffortLevel: 'high' });
    expect(readModelGroupSessionBinding('b')).toMatchObject({ at: 2 });
    expect(readModelGroupSessionBinding('c')).toMatchObject({ at: 6 });
    expect(isModelGroupSessionDetached('detached')).toBe(true);
  });

  it('retries a failed cold read and preserves recovered backup entries on the next save', () => {
    const selection = { type: 'route', id: 'r1' } as const;
    const entry = { selection, pickedKey: CURRENT, at: 1 };
    fs.writeFileSync(paths.file + '.bak', JSON.stringify({ bindings: { a: entry }, detached: { b: 2 } }));
    const read = vi.spyOn(atomicFiles, 'readAtomicFileSync').mockImplementationOnce(() => {
      throw new atomicFiles.AtomicBackupUnrecoverableError(paths.file);
    });
    try {
      expect(isModelGroupSessionDetached('b')).toBe(false);
      expect(isModelGroupSessionDetached('b')).toBe(true);
    } finally {
      read.mockRestore();
    }
    expect(bindModelGroupSession('c', selection, CURRENT, 3)).toBe(true);
    expect(readModelGroupSessionBinding('a')).toEqual(entry);
    expect(isModelGroupSessionDetached('b')).toBe(true);
  });

  it('reads a damaged file or a record left by an old mode as no record, and overwrites it on the next write', () => {
    fs.writeFileSync(paths.file, JSON.stringify({ bindings: { s1: { selection: { type: 'mode', id: 'm1' }, pickedKey: CURRENT, at: 1 } } }));
    expect(readModelGroupSessionBinding('s1')).toBeNull();
    fs.writeFileSync(paths.file, '{not json');
    expect(readModelGroupSessionBinding('s1')).toBeNull();
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 5);
    expect(readModelGroupSessionBinding('s1')).toMatchObject({ pickedKey: CURRENT });
  });

  it('loads a cold backup for dispatch, caches misses, and publishes writes only to the matching owner', async () => {
    const entry = { selection: { type: 'route' as const, id: 'r1' }, pickedKey: CURRENT, at: 1 };
    fs.writeFileSync(paths.file + '.bak', JSON.stringify({ bindings: { task: entry } }));
    expect(await readModelGroupBindingForDispatch('task')).toEqual(entry);
    fs.unlinkSync(paths.file + '.bak');
    expect(await readModelGroupBindingForDispatch('task')).toEqual(entry);
    expect(await readModelGroupBindingForDispatch('other')).toBeNull();
    bindModelGroupSession('other', entry.selection, CURRENT, 2);
    expect(await readModelGroupBindingForDispatch('other')).toMatchObject({ at: 2 });
    paths.owner = 'owner-2';
    paths.file = path.join(dir, 'other-owner.json');
    expect(await readModelGroupBindingForDispatch('other')).toBeNull();
  });

  it('keeps taskEffortLevel across same-route rebinds, clears on explicit reset or route change', () => {
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 5, { taskEffort: true, taskEffortLevel: 'xhigh' });
    expect(readModelGroupSessionBinding('s1')).toMatchObject({ taskEffort: true, taskEffortLevel: 'xhigh' });
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 6);
    expect(readModelGroupSessionBinding('s1')).toMatchObject({ at: 6, taskEffort: true, taskEffortLevel: 'xhigh' });
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 7, { taskEffort: false });
    expect(readModelGroupSessionBinding('s1')).toEqual({ selection: { type: 'route', id: 'r1' }, pickedKey: CURRENT, at: 7 });
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 8, { taskEffort: true, taskEffortLevel: 'max' });
    bindModelGroupSession('s1', { type: 'route', id: 'r2' }, CURRENT, 9);
    expect(readModelGroupSessionBinding('s1')).toEqual({ selection: { type: 'route', id: 'r2' }, pickedKey: CURRENT, at: 9 });
  });

  it('marks a managed task and remembers its target effort level, and never creates a binding', () => {
    expect(markModelGroupSessionTaskEffort('none', 'high')).toBe(false);
    expect(readModelGroupSessionBinding('none')).toBeNull();
    bindModelGroupSession('s2', { type: 'route', id: 'r1' }, CURRENT, 5);
    expect(markModelGroupSessionTaskEffort('s2', 'xhigh')).toBe(true);
    expect(readModelGroupSessionBinding('s2')).toMatchObject({ pickedKey: CURRENT, taskEffort: true, taskEffortLevel: 'xhigh' });
    expect(projectModelGroupSessionBinding({
      readTaskAccount: () => undefined,
      binding: readModelGroupSessionBinding('s2'),
      config: { routes: [route('order')] },
      current: { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' },
    })).toMatchObject({
      routeName: '主力编程',
      taskEffort: true,
      taskEffortLevel: 'xhigh',
    });
    expect(projectModelGroupSessionBinding({
      readTaskAccount: () => undefined,
      binding: null,
      deferredRoute: { type: 'route', id: 'r1' },
      deferredEffort: 'max',
      deferredFastMode: true,
      config: { routes: [route('order')] },
      current: { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' },
    })).toMatchObject({
      routeName: '主力编程',
      pendingSwitch: true,
      deferredEffort: 'max',
      deferredFastMode: true,
    });
  });

  it.each([true, false])('passes stored taskEffortLevel (or current effort) to the next turn only for a marked binding (marked=%s)', async (marked) => {
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, NOW - 1, marked ? { taskEffort: true, taskEffortLevel: 'xhigh' } : {});
    const contexts: unknown[] = [];
    await evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch, config: () => ({ routes: [route('expiring')] }), now: () => NOW,
      candidateFacts: async (_route, context) => { contexts.push(context); return FACTS; },
    }, 's1', { source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt', effort: 'high' });
    expect(contexts[0]).toEqual(marked ? { effort: 'xhigh', taskEffort: true } : { effort: 'high' });
  });

  it('neither reads nor writes before an account is signed in', () => {
    paths.owner = null;
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 5);
    expect(fs.existsSync(paths.file)).toBe(false);
    expect(readModelGroupSessionBinding('s1')).toBeNull();
  });

  it('unbinds a session binding and projects active route metadata only when current model matches', () => {
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 5);
    const stored = readModelGroupSessionBinding('s1');
    expect(projectModelGroupSessionBinding({
      readTaskAccount: () => undefined,
      binding: stored,
      config: { routes: [route('order')] },
      current: { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' },
    })).toEqual({
      selection: { type: 'route', id: 'r1' },
      routeName: '主力编程',
      autoSwitch: true,
    });
    expect(projectModelGroupSessionBinding({
      readTaskAccount: () => undefined,
      binding: stored,
      config: { routes: [route('order')] },
      current: { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' },
    })).toBeNull();
    expect(unbindModelGroupSession('s1')).toBe(true);
    expect(readModelGroupSessionBinding('s1')).toBeNull();
    expect(isModelGroupSessionDetached('s1')).toBe(true);
    expect(unbindModelGroupSession('s1')).toBe(false);
    clearModelGroupSessionState('s1');
    expect(isModelGroupSessionDetached('s1')).toBe(false);
  });

  it.each(['auto:openai', 'manual-openai'])('projects the current local account for a managed source route (%s)', parentId => {
    const current = { agentKind: 'codex' as const, providerId: 'acct-a', model: 'gpt' };
    const selected = { ...route('order'), parent: { id: parentId, name: 'OpenAI' } };
    const binding = {
      selection: { type: 'route' as const, id: selected.id },
      pickedKey: modelGroupCandidateKey({ ...current, accountId: 'recorded' }),
      at: 5,
    };
    const params = { current, binding, config: { routes: [selected] } };
    const readTaskAccount = vi.fn(() => 'active');
    expect(projectModelGroupSessionBinding({ ...params, readTaskAccount: () => undefined })?.currentAccountId).toBe('recorded');
    expect(projectModelGroupSessionBinding({ ...params, readTaskAccount })?.currentAccountId).toBe('active');
    expect(readTaskAccount).toHaveBeenCalledExactlyOnceWith('acct-a');
    expect(projectModelGroupSessionBinding({
      readTaskAccount: () => undefined,
      ...params, current: { ...current, providerId: 'outside' }, pending: current,
    })?.currentAccountId).toBeUndefined();
  });

  it('projects the still-effective selection and account while a route choice is deferred', () => {
    const current = { agentKind: 'codex' as const, providerId: 'acct-a', model: 'gpt' };
    const currentRoute = { ...route('order'), parent: { id: 'auto:openai', name: 'OpenAI' } };
    const binding = {
      selection: { type: 'route' as const, id: currentRoute.id },
      pickedKey: modelGroupCandidateKey({ ...current, accountId: 'old' }),
      at: 5,
    };
    const deferredRoute = { type: 'route' as const, id: 'deferred' };
    const params = {
      current, binding, deferredRoute,
      config: { routes: [currentRoute, { ...currentRoute, id: deferredRoute.id, parent: { id: 'auto:other', name: 'Other' } }] },
      readTaskAccount: () => 'default',
    };
    expect(projectModelGroupSessionBinding(params)).toMatchObject({
      selection: deferredRoute, currentSelection: binding.selection, currentAccountId: 'default', pendingSwitch: true,
    });
    expect(projectModelGroupSessionListBinding(params)).toMatchObject({
      modelGroupBinding: { selection: deferredRoute, parentId: 'auto:other' },
      modelGroupCurrentBinding: { currentSelection: binding.selection, parentId: 'auto:openai' },
    });
    expect(projectModelGroupSessionListBinding({ ...params, binding: null }).modelGroupCurrentBinding).toBeNull();
  });

  it('keeps the effective route for the task list while a direct source choice is pending', () => {
    const current = { agentKind: 'codex' as const, providerId: 'acct-a', model: 'gpt' };
    const pending = { ...current, providerId: 'acct-b', pickedKey: null };
    const sourceRoute = { ...route('order'), parent: { id: 'auto:openai', name: 'OpenAI' } };
    const selection = { type: 'route' as const, id: sourceRoute.id };
    const params = {
      binding: { selection, pickedKey: modelGroupCandidateKey({ ...current, accountId: 'old' }), at: 5 },
      current, config: { routes: [sourceRoute] }, readTaskAccount: () => 'default',
    };
    const view = {
      modelGroupBinding: null,
      modelGroupCurrentBinding: { currentSelection: selection, parentId: 'auto:openai', currentAccountId: 'default' },
    };

    expect(projectModelGroupSessionBinding({ ...params, pending })).toBeNull();
    expect(projectModelGroupSessionListBinding({ ...params, pending })).toEqual(view);
    expect(projectModelGroupSessionListBinding({ ...params, deferredManual: true })).toEqual(view);
    expect(projectModelGroupSessionListBinding({ ...params, current: pending, pending })).toEqual({
      modelGroupBinding: null, modelGroupCurrentBinding: null,
    });
    expect(projectModelGroupSessionListBinding({ ...params, pending: null })).toMatchObject({
      modelGroupBinding: { selection }, modelGroupCurrentBinding: null,
    });
  });

  it('uses pending switch target to project managed state across ACP and smart-route transitions', () => {
    bindModelGroupSession('s-pending', { type: 'route', id: 'r1' }, CURRENT, 10);
    const stored = readModelGroupSessionBinding('s-pending');
    const config = { routes: [route('order')] };
    const acpTarget = { agentKind: 'acp', providerId: 'acp-plugin:echo:echo', model: 'default' };
    const codexMember = { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' };

    expect(projectModelGroupSessionBinding({
      readTaskAccount: () => undefined,
      binding: stored,
      config,
      current: acpTarget,
      pending: codexMember,
    })).toEqual({
      selection: { type: 'route', id: 'r1' },
      routeName: '主力编程',
      autoSwitch: true,
      pendingSwitch: true,
    });

    expect(projectModelGroupSessionBinding({
      readTaskAccount: () => undefined,
      binding: stored,
      config,
      current: codexMember,
      pending: acpTarget,
    })).toBeNull();

    expect(matchingModelGroupBinding('s-pending', codexMember)).not.toBeNull();
    expect(matchingModelGroupBinding('s-pending', acpTarget)).toBeNull();
  });

  it('unbinds on manual pending switch to ACP and preserves binding when landing a routed switch from ACP', async () => {
    const pendingSwitches = createPendingAgentSwitchRegistry();
    let row: {
      id: string;
      agentKind: 'cc' | 'codex' | 'pi' | 'acp';
      model: string;
      providerId: string | null;
      status: 'active';
      remoteHostId: null;
      orcaRole: null;
      sdkSessionId: string | null;
    } = {
      id: 's-switch',
      agentKind: 'codex',
      model: 'gpt',
      providerId: 'acct-a',
      status: 'active',
      remoteHostId: null,
      orcaRole: null,
      sdkSessionId: null,
    };
    const deps: MakerSessionAgentSwitchHandlerDeps = {
      getSessionRow: async () => row,
      getLiveSession: () => null,
      closeSession: async () => {},
      listMessagesForHandoff: async () => [],
      findParkedEngineSession: async () => null,
      applyAgentSwitchToDb: async (_sid, patch) => {
        row = {
          ...row,
          agentKind: patch.agentKind,
          model: patch.model,
          providerId: patch.providerId ?? null,
        };
      },
      setSessionProvider: () => {},
      insertBoundaryMessage: async () => 'boundary-1',
      applyResumeFallbackAtomically: async () => {},
      setPendingHandoff: () => {},
      readPendingHandoffGeneration: () => 0,
      bootstrapSwitchedSession: async () => {},
      withCloseSuppressed: async (_sid, fn) => fn(),
      admitPluginEngineTarget: (input) => ({
        engineKey: 'echo:echo',
        engineName: 'Echo ACP',
        providerId: input.providerId,
        model: input.model || 'default',
        effort: '',
        fastMode: false,
        permissionMode: 'auto',
      }),
      pendingSwitches,
      log: { info: vi.fn(), warn: vi.fn() },
    };

    bindModelGroupSession('s-switch', { type: 'route', id: 'r1' }, CURRENT, 20);
    expect(readModelGroupSessionBinding('s-switch')).not.toBeNull();
    await performSessionAgentSwitch(deps, {
      sessionId: 's-switch',
      targetAgentKind: 'acp',
      providerId: 'acp-plugin:echo:echo',
      model: 'default',
    });
    expect(readModelGroupSessionBinding('s-switch')).toBeNull();

    await applyPendingAgentSwitchIfIdle(deps, 's-switch');
    expect(row.agentKind).toBe('acp');
    await performSessionAgentSwitch(deps, {
      sessionId: 's-switch',
      targetAgentKind: 'codex',
      providerId: 'acct-a',
      model: 'gpt',
    });
    bindPendingRoute(pendingSwitches, 's-switch', { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' });
    await applyPendingAgentSwitchIfIdle(deps, 's-switch');
    expect(row.agentKind).toBe('codex');
    expect(readModelGroupSessionBinding('s-switch')).toMatchObject({
      selection: { type: 'route', id: 'r1' },
      pickedKey: CURRENT,
    });
  });

  it.each([
    { agentDeviceId: undefined, routed: false },
    { agentDeviceId: 'computer-a', routed: true },
  ])('lands a same-model selection with $agentDeviceId (routed=$routed)', async ({ agentDeviceId, routed }) => {
    const sessionId = 's-remote';
    const current = { agentKind: 'codex' as const, providerId: 'acct-a', model: 'gpt', agentDeviceId };
    const selection = { type: 'route' as const, id: 'r1' };
    const pickedKey = modelGroupCandidateKey(current);
    bindModelGroupSession(sessionId, selection, pickedKey);
    const pendingSwitches = createPendingAgentSwitchRegistry();
    pendingSwitches.set(sessionId, {
      targetAgentKind: 'codex', providerId: current.providerId, model: current.model, sameAgentSelection: true,
    });
    if (routed) bindPendingRoute(pendingSwitches, sessionId, current);
    expect(Boolean(projectModelGroupSessionBinding({
      readTaskAccount: () => undefined,
      binding: readModelGroupSessionBinding(sessionId),
      config: { routes: [route('order')] },
      current,
      pending: projectPendingModelGroupTarget(pendingSwitches.get(sessionId)),
    }))).toBe(routed);
    const deps: MakerSessionAgentSwitchHandlerDeps = {
      pendingSwitches,
      getSessionRow: async () => ({
        id: sessionId, ...current, status: 'active', remoteHostId: null, orcaRole: null, sdkSessionId: null,
      }),
      getLiveSession: () => null,
      closeSession: async () => {},
      listMessagesForHandoff: async () => [],
      applyAgentSwitchToDb: async () => {},
      setSessionProvider: () => {},
      insertBoundaryMessage: async () => 'boundary-1',
      applyResumeFallbackAtomically: async () => {},
      setPendingHandoff: () => {},
      bootstrapSwitchedSession: async () => {},
      withCloseSuppressed: async (_id, run) => run(),
      selectSameAgentModel: async (_id, intent) => {
        if (!intent.preserveModelGroupBinding) unbindModelGroupSession(sessionId);
        return { deferred: false };
      },
      log: { info: vi.fn(), warn: vi.fn() },
    };
    await applyPendingAgentSwitchIfIdle(deps, sessionId);
    expect(Boolean(readModelGroupSessionBinding(sessionId))).toBe(routed);
  });

  it.each(['same engine', 'cross computer', 'automatic'] as const)(
    'records the pre-send route change origin (%s)',
    async (scenario) => {
      const sessionId = 'presend-attribution';
      const selection = { type: 'route', id: 'r1' } as const;
      const from = { agentKind: 'pi', providerId: 'a', model: 'model-a', agentDeviceId: null } as const;
      const target = {
        agentKind: 'pi', providerId: 'b', model: 'model-b',
        agentDeviceId: scenario === 'cross computer' ? 'computer-b' : null,
      } as const;
      const store = testModelChoiceStore(() => 'owner-1');
      if (scenario !== 'automatic') {
        await store.write(sessionId, { kind: 'route', selection, options: {} });
      }
      const insertBoundaryMessage = vi.fn<MakerSessionAgentSwitchHandlerDeps['insertBoundaryMessage']>(async () => 'boundary');
      const switchDeps: MakerSessionAgentSwitchHandlerDeps = {
        getSessionRow: async () => ({ id: sessionId, ...from, status: 'active', remoteHostId: null, orcaRole: null, sdkSessionId: null }),
        getLiveSession: () => null,
        assertAgentDeviceRouteUsable: async () => null,
        closeSession: async () => {},
        listMessagesForHandoff: async () => [],
        applyAgentSwitchToDb: async (id, _patch, commit) => {
          if (commit) store.land(id, commit);
        },
        setSessionProvider: () => {}, insertBoundaryMessage,
        applyResumeFallbackAtomically: async () => {}, setPendingHandoff: () => {},
        bootstrapSwitchedSession: async () => {},
        withCloseSuppressed: async (_id, run) => run(),
        log: { info: vi.fn(), warn: vi.fn() },
      };
      const applySameEngineRoute = vi.fn<RunModelGroupBeforeSendPorts['applySameEngineRoute']>(async ({
        sessionId: id, model, providerId, routeChangeAttribution, modelChoiceCommit,
      }) => {
        if (modelChoiceCommit) store.land(id, modelChoiceCommit);
        recordSessionRuntimeRouteChange(id, {
          ...routeChangeAttribution, from, to: { ...from, model, providerId },
        });
        return {};
      });

      try {
        const a = { agentKind: from.agentKind, providerId: from.providerId, model: from.model };
        const b = { ...target, agentDeviceId: target.agentDeviceId ?? undefined };
        const evaluateTurnRouting = vi.fn<RunModelGroupBeforeSendPorts['evaluateTurnRouting']>((id, current, turn) =>
          evaluateModelGroupBeforeSend({
            readBinding: () => ({ selection, pickedKey: modelGroupCandidateKey(a), at: NOW }),
            config: () => ({ routes: [{ ...route('order'), candidates: [a, b] }] }),
            candidateFacts: async () => [fact('A', null, false), fact('B', null)],
            now: () => NOW,
          }, id, current, turn),
        );
        const result = await runModelGroupBeforeSend({
          hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
          applySameEngineRoute,
          performCrossSwitch: (params) => performSessionAgentSwitch(switchDeps, {
            ...params, applyNow: true, configStaged: true, preserveModelGroupBinding: true,
          }),
          readSession: async () => ({ ...from, source: 'desktop' }),
          readDeferredChoice: store.read,
          resolveDeferredSelection: async () => ({
            outcome: 'routed', groupName: 'Route', route: b,
            modelName: b.model, sourceName: b.providerId, why: 'only', quota: null, trace: [],
          }),
          evaluateTurnRouting,
        }, sessionId);
        const attribution = scenario === 'automatic'
          ? { by: 'model-group', reason: 'preflight-unavailable' }
          : { by: 'user', reason: 'explicit' };
        expect(result.switched).toBe(true);
        expect(evaluateTurnRouting).toHaveBeenCalledTimes(scenario === 'automatic' ? 1 : 0);
        if (scenario === 'cross computer') {
          expect(applySameEngineRoute).not.toHaveBeenCalled();
          expect(insertBoundaryMessage).toHaveBeenCalledTimes(1);
          expect(insertBoundaryMessage.mock.calls[0]?.[1].attribution).toMatchObject(attribution);
        } else {
          expect(applySameEngineRoute).toHaveBeenCalledTimes(1);
          expect(insertBoundaryMessage).not.toHaveBeenCalled();
        }
        expect(getSessionRuntimeControlSnapshot(sessionId).lastRouteChange).toMatchObject({ ...attribution, from, to: target });
      } finally {
        clearSessionRuntimeControlState(sessionId);
      }
    },
  );

  it.each([
    { from: 'named', to: 'named', switched: true }, { from: undefined, to: undefined, switched: true },
    { from: 'named', to: undefined, switched: false }, { from: undefined, to: 'named', switched: false },
    { from: 'named', to: 'other', switched: false },
  ])('replaces a disabled model while its Codex account is awaited only on the same account ($from -> $to)', async ({ from, to, switched }) => {
    const sessionId = 'presend-awaited-account';
    const candidate = (model: string, accountId: string | undefined) =>
      ({ agentKind: 'codex' as const, providerId: 'openai', model, ...(accountId ? { accountId } : {}) });
    const current = candidate('old', from);
    bindModelGroupSession(sessionId, { type: 'route', id: 'r1' }, modelGroupCandidateKey(current), NOW);
    const applySameEngineRoute = vi.fn<RunModelGroupBeforeSendPorts['applySameEngineRoute']>(async () => ({ persistedRoute: true }));
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const result = await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false,
      commitRoutePick: () => {},
      readSession: async () => ({ agentKind: 'codex', providerId: 'openai', model: 'old', agentDeviceId: null, source: 'desktop', sdkSessionId: 'native' }),
      isAwaitingCodexAccount: () => true,
      evaluateTurnRouting: (id, row, turn) => evaluateModelGroupBeforeSend({
        readBinding: readModelGroupSessionBinding,
        config: () => ({ routes: [{ ...route('order'), candidates: [current, candidate('new', to)] }] }),
        candidateFacts: async () => [fact('Old', null, false), fact('New', null)],
        now: () => NOW,
      }, id, row, turn),
      applySameEngineRoute, performCrossSwitch, writeSwitchNote: async () => {},
    }, sessionId);
    expect(result.switched).toBe(switched);
    expect(applySameEngineRoute).toHaveBeenCalledTimes(switched ? 1 : 0);
    expect(performCrossSwitch).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(modelGroupCandidateKey(switched ? candidate('new', to) : current));
  });

  it.each([
    { outcome: 'rebuilt', failure: null },
    { outcome: 'unknown context', failure: 'MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN' },
    { outcome: 'unsupported remote rebuild', failure: 'MODEL_WINDOW_REMOTE_REBUILD_UNSUPPORTED' },
  ] as const)('applies an unavailable same-engine route through unattended window selection ($outcome)', async ({ failure }) => {
    const sessionId = 'presend-window-handoff';
    const selection = { type: 'route', id: 'r1' } as const;
    const from = { agentKind: 'pi', providerId: 'a', model: 'large' } as const;
    const target = { agentKind: 'pi', providerId: 'b', model: 'small' } as const;
    const row = {
      ...from, agentDeviceId: null, source: 'desktop', sdkSessionId: 'large-native-session', contextTokens: 48_000,
    };
    bindModelGroupSession(sessionId, selection, modelGroupCandidateKey(from), NOW);
    const evaluateTurnRouting = vi.fn<RunModelGroupBeforeSendPorts['evaluateTurnRouting']>((id, current, turn) =>
      evaluateModelGroupBeforeSend({
        readBinding: readModelGroupSessionBinding,
        config: () => ({ routes: [{ ...route('order'), candidates: [from, target] }] }),
        candidateFacts: async () => [
          { ...fact('A', null, false), contextWindow: 128_000 },
          { ...fact('B', null), contextWindow: 24_000 },
        ],
        now: () => NOW,
      }, id, current, turn),
    );
    const applySameEngineRoute = vi.fn<RunModelGroupBeforeSendPorts['applySameEngineRoute']>(async (input) => {
      if (failure) throw createIpcError(failure, 'The smaller window could not be prepared');
      if (!input.applyingUnattendedSelection) return { contextWindowConfirmationRequired: 24_000 };
      Object.assign(row, { model: input.model, providerId: input.providerId, sdkSessionId: null });
      return { persistedRoute: true };
    });
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const writeSwitchNote = vi.fn(async () => {});

    const result = await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => ({ ...row }),
      evaluateTurnRouting,
      applySameEngineRoute,
      performCrossSwitch,
      writeSwitchNote,
    }, sessionId);

    const decision = await evaluateTurnRouting.mock.results[0]?.value;
    expect(decision).toMatchObject({
      action: 'switch',
      cause: 'preflight-unavailable',
      target: { ...target, agentDeviceId: null },
      crossEngine: false,
      crossLocation: false,
      requiresHandoffForWindow: true,
    });
    expect(decision).not.toHaveProperty('crossAccount');
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(applySameEngineRoute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId, model: target.model, providerId: target.providerId, applyingUnattendedSelection: true,
      routeChangeAttribution: { by: 'model-group', reason: 'preflight-unavailable' },
    }));
    expect(performCrossSwitch).not.toHaveBeenCalled();
    expect(result.switched).toBe(!failure);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(modelGroupCandidateKey(failure ? from : target));
    if (failure) {
      expect(row).toMatchObject({ ...from, sdkSessionId: 'large-native-session' });
      expect(writeSwitchNote).not.toHaveBeenCalled();
    } else {
      expect(row).toMatchObject({ ...target, sdkSessionId: null });
      expect(writeSwitchNote).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    { readOnlyLocal: false, agentDeviceId: null },
    { readOnlyLocal: true, agentDeviceId: null },
    { readOnlyLocal: true, agentDeviceId: 'other-computer' },
  ])('applies a deferred model group (readOnlyLocal=$readOnlyLocal, location=$agentDeviceId)', async ({ readOnlyLocal, agentDeviceId }) => {
    const store = testModelChoiceStore(() => 'owner');
    const sessionId = 'saved-local-route';
    const selection = { type: 'route', id: 'r1' } as const;
    const plugin = { agentKind: 'acp', providerId: 'acp-plugin:echo:echo', model: 'default' } as const;
    const native = { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' } as const;
    await store.write(sessionId, { kind: 'route', selection, options: { location: { agentDeviceId } } });
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [{ ...route('order'), candidates: [plugin, native] }] }),
      views: async () => [{
        id: native.providerId, name: 'B', source: 'user', connected: true, agents: ['codex'],
        routing: { codex: { enabled: true } },
        models: { codex: [{ id: native.model, name: 'GPT', efforts: [] }] },
      } as unknown as ProviderView],
      agents: () => ['codex'], harnessInstalled: async () => true,
      quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW,
      pluginEngines: () => [{
        key: 'echo:echo', providerId: plugin.providerId, ghostId: 'echo', harnessId: 'echo', name: 'Echo',
        availability: { state: 'available' }, models: [{ id: plugin.model, displayName: 'Echo' }],
        permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask',
      }],
    });
    const applySameEngineRoute = vi.fn(async () => ({}));
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const result = await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => ({ ...ROW, source: readOnlyLocal ? 'bot' : 'desktop', readOnlyLocal }),
      readDeferredChoice: store.read,
      resolveDeferredSelection: resolver.resolve,
      applySameEngineRoute, performCrossSwitch, evaluateTurnRouting: vi.fn(),
    }, sessionId);
    expect(result).toMatchObject({
      switched: true,
      decision: { target: { ...(readOnlyLocal ? native : plugin), agentDeviceId: null } },
    });
    if (readOnlyLocal) {
      expect(applySameEngineRoute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: native.providerId }));
      expect(performCrossSwitch).not.toHaveBeenCalled();
    } else {
      expect(performCrossSwitch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetAgentKind: 'acp', providerId: plugin.providerId }));
      expect(applySameEngineRoute).not.toHaveBeenCalled();
    }
  });

  it.each(['missing', 'unavailable'] as const)('handles a saved route resolving to %s', async outcome => {
    const store = testModelChoiceStore(() => 'owner');
    const id = 'saved-route';
    const selection = { type: 'route', id: 'old' } as const;
    await store.write(id, { kind: 'route', selection, options: {} });
    const resolver = createModelGroupResolver({
      config: () => ({ routes: outcome === 'missing' ? [] : [{
        ...route('order'), id: selection.id, name: 'My route', candidates: [{ ...CANDIDATES[0], off: true }],
      }] }),
      views: async () => [], agents: () => ['pi'], harnessInstalled: async () => true,
      quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW,
    });
    const send = runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => ROW, readDeferredChoice: store.read, clearDeferredChoice: store.clear,
      resolveDeferredSelection: request => resolver.resolve(request),
      applySameEngineRoute: vi.fn(), performCrossSwitch: vi.fn(), evaluateTurnRouting: vi.fn(),
    }, id);
    if (outcome === 'missing') {
      await expect(send).resolves.toEqual({ switched: false });
      expect(await store.read(id)).toBeNull();
    } else {
      await expect(send).rejects.toThrow(/My route.*off/);
      expect((await store.read(id))?.choice.kind).toBe('route');
    }
  });

  it('keeps the saved expanded route and blocks sending when its only source disconnects', async () => {
    const store = testModelChoiceStore(() => 'owner');
    const id = 'saved-expanded-route';
    const provider = {
      id: 'acct-b', name: 'B', source: 'user', connected: true, agents: ['codex'],
      routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt', name: 'GPT', efforts: [] }] },
    } as unknown as ProviderView;
    const config: ModelGroupsConfig = {
      routes: [],
      sourceRoutes: [{ id: 'merged', name: 'Merged', strategy: 'order', sources: [{ providerId: provider.id }] }],
    };
    let views = [provider];
    const readConfig = () => effectiveModelGroupsConfig(config, {
      views, agents: ['codex'], available: () => true,
    }, { forSelected: true });
    const selection = { type: 'route', id: readConfig().routes[0]!.id } as const;
    const raw = await store.write(id, { kind: 'route', selection, options: {} });
    views = [{ ...provider, connected: false }];
    const resolver = createModelGroupResolver({
      config: readConfig, views: async () => views, agents: () => ['codex'], harnessInstalled: async () => true,
      quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW,
    });
    const applySameEngineRoute = vi.fn(async () => ({}));
    const send = () => runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => ROW, readDeferredChoice: store.read, clearDeferredChoice: store.clear,
      resolveDeferredSelection: resolver.resolve, applySameEngineRoute,
      performCrossSwitch: vi.fn(), evaluateTurnRouting: vi.fn(),
    }, id);
    await expect(send()).rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*Route unavailable:/);
    expect((await store.read(id))?.raw).toBe(raw);
    expect(applySameEngineRoute).not.toHaveBeenCalled();

    views = [provider];
    await send();
    expect(applySameEngineRoute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      providerId: provider.id, modelChoiceCommit: expect.objectContaining({ expected: raw }),
    }));
  });

  it('keeps the selected account when matching an ordinary task for recovery', async () => {
    const pickedKey = modelGroupCandidateKey({ ...CANDIDATES[0]!, accountId: 'first' });
    const selection = { type: 'route', id: 'r1' } as const;
    bindModelGroupSession('ordinary', selection, pickedKey, 10);
    expect(await readActiveModelGroupBindingForDispatch('ordinary', ROW)).toEqual({ selection, pickedKey, at: 10 });
    expect(await readActiveModelGroupBindingForDispatch('ordinary', { ...ROW, agentDeviceId: 'other-device' })).toBeNull();
    expect(await readActiveModelGroupBindingForDispatch('ordinary', { ...ROW, model: 'gpt-mini' })).toBeNull();
  });

  it.each([false, true])('publishes the account at the pre-send switch commit (committed=%s)', async committed => {
    const sessionId = 'presend-account';
    const selection = { type: 'route', id: 'r1' } as const;
    bindModelGroupSession(sessionId, selection, modelGroupCandidateKey({ ...CANDIDATES[0]!, accountId: 'first' }), 10);
    const bootstrapAccount = vi.fn();
    const result = await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => ROW,
      evaluateTurnRouting: async () => ({
        action: 'switch', selection, groupName: 'OpenAI', cause: 'preflight-unavailable',
        target: { ...CANDIDATES[0]!, accountId: 'second', agentDeviceId: null },
        fromLabel: 'first', toLabel: 'second', crossEngine: false, crossLocation: false, crossAccount: true,
      }),
      applySameEngineRoute: vi.fn(async () => ({})),
      performCrossSwitch: async ({ commitLocalRoute, skipBootstrap }) => {
        expect(skipBootstrap).toBe(false);
        if (committed) {
          commitLocalRoute?.();
          bootstrapAccount(await readModelGroupRoutedAccount(sessionId, ROW.providerId!));
        }
        return { switched: committed };
      },
    }, sessionId, { bootstrapAfterSwitch: true });
    expect(result.switched).toBe(committed);
    expect(bootstrapAccount.mock.calls).toEqual(committed ? [['second']] : []);
    expect(await readModelGroupRoutedAccount(sessionId, ROW.providerId!)).toBe(committed ? 'second' : 'first');
  });

  it.each(['saved', 'auto:openai'])('respects account switches at first dispatch of %s', async (id) => {
    const a = { agentKind: 'codex', providerId: 'openai', accountId: 'a', model: 'gpt' } as const;
    const oldB = { agentKind: 'codex', providerId: 'old-b', model: 'gpt' } as const;
    const group: ModelGroupRoute = {
      id, name: 'OpenAI', strategy: 'order',
      candidates: [oldB, { ...a, accountId: 'b', off: true }, a],
    };
    const config = () => ({ routes: [group] });
    const view = (providerId: string) => ({
      id: providerId, name: providerId, connected: true, source: 'user', agents: ['codex'],
      routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt', name: 'GPT', efforts: [] }] },
    }) as unknown as ProviderView;
    let remoteAllowed = true;
    let allowA = true;
    const readLiveRemoteAccess = vi.fn((providerId: string) => providerId === 'old-b' ? remoteAllowed : allowA);
    const resolver = createModelGroupResolver({
      config,
      views: async () => [view('openai'), { ...view('old-b'), subscriptionPoolAlias: true }],
      agents: () => ['codex'], harnessInstalled: async () => true,
      remoteInvocable: (providerId) => readLiveRemoteAccess(providerId),
      localAccount: (_id, accountId) => ({ available: true, label: accountId }),
      quotaWindows: async (options) => new Map([
        [modelGroupQuotaKey(undefined, 'openai', 'a'), used(options?.cached ? 100 : 10)],
      ]),
      scope: () => 'owner', now: () => NOW,
    });
    const selection = { type: 'route', id } as const;
    const resolved = await resolver.resolve({ selection });
    expect(resolved).toMatchObject({ outcome: 'routed', route: a });
    if (resolved.outcome !== 'routed') throw new Error('Expected initial route');
    bindModelGroupSession('new', selection, modelGroupCandidateKey(resolved.route), NOW);
    bindModelGroupSession('old', selection, modelGroupCandidateKey(oldB), NOW - HOUR);
    const applySameEngineRoute = vi.fn(async () => ({ persistedRoute: true }));
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const pinLocalSource = vi.fn();
    const run = (sessionId: string, row: RunModelGroupBeforeSendSessionRow) =>
      runModelGroupBeforeSend({
        hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
        runAsOwner: runOutsideDeviceLinkInvokeContext,
        readSession: async () => row,
        evaluateTurnRouting: (sid, current, turn) => evaluateModelGroupBeforeSend({
          readBinding: readModelGroupBindingForDispatch, config,
          candidateFacts: (route, context, options) =>
            resolver.candidateFacts(route, context, { ...options, cachedQuota: sessionId === 'new' }),
          now: () => NOW,
        }, sid, current, turn),
        applySameEngineRoute, performCrossSwitch, pinLocalSource,
      }, sessionId);
    expect(await run('new', { ...a, sdkSessionId: 'bootstrap-without-turn' })).toEqual({ switched: false });
    expect(await readModelGroupRoutedAccount('new', 'openai')).toBe('a');
    expect(pinLocalSource).not.toHaveBeenCalled();
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(performCrossSwitch).not.toHaveBeenCalled();

    const historyDeps: Parameters<typeof evaluateModelGroupBeforeSend>[0] = {
      readBinding: readModelGroupBindingForDispatch, config,
      candidateFacts: (route: ModelGroupRoute, context, options) => resolver.candidateFacts(route, context, { ...options, cachedQuota: false }),
      now: () => NOW,
    };
    expect(await evaluateModelGroupBeforeSend(historyDeps, 'old', {
      ...oldB, sdkSessionId: 'existing-thread', lastTurnEndedAt: NOW - 1,
    })).toEqual({ action: 'keep', reason: 'cache-warm' });
    expect(await evaluateModelGroupBeforeSend(historyDeps, 'old', {
      ...oldB, sdkSessionId: 'bootstrap-without-turn',
    })).toMatchObject({ action: 'switch', target: a });
    remoteAllowed = false;
    allowA = false;
    readLiveRemoteAccess.mockClear();
    await runDeviceLinkInvokeContext({ controllerDeviceId: 'owner-phone', channel: 'maker:send' }, async () => {
      expect(await run('old', { ...oldB, sdkSessionId: 'existing-thread', lastTurnEndedAt: NOW - 1 })).toEqual({ switched: false });
      expect(applySameEngineRoute).not.toHaveBeenCalled();
      expect(await run('old', { ...oldB, sdkSessionId: 'bootstrap-without-turn' })).toMatchObject({ switched: true, decision: { target: a } });
    });
    expect(readLiveRemoteAccess).not.toHaveBeenCalled();
    expect(pinLocalSource).toHaveBeenCalledWith('old', { providerId: 'openai', accountId: 'a' });
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'openai' }));
    expect(await resolver.resolve({ selection, remoteInvocableOnly: true })).toMatchObject({ outcome: 'unavailable' });
  });

  it('persists detached state for companion sessions so bot profile modelGroup does not re-manage them', async () => {
    expect(await isModelGroupSessionDetachedForDispatch('bot-s1')).toBe(false);
    const readBotProfileModelGroup = vi.fn(async () => ({ type: 'route' as const, id: 'r1' }));
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'current-optimal' as const }));
    const run = () => runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => ({ source: 'bot', agentKind: 'codex', providerId: 'acct-a', model: 'gpt' }),
      readBotProfileModelGroup,
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({})),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
    }, 'bot-s1');

    await run();
    expect(readBotProfileModelGroup).toHaveBeenCalledTimes(1);
    expect(evaluateTurnRouting).toHaveBeenLastCalledWith(
      'bot-s1',
      expect.anything(),
      expect.objectContaining({ overrideSelection: { type: 'route', id: 'r1' } }),
    );

    expect(unbindModelGroupSession('bot-s1')).toBe(false);
    expect(await isModelGroupSessionDetachedForDispatch('bot-s1')).toBe(true);
    await run();
    expect(readBotProfileModelGroup).toHaveBeenCalledTimes(1);
    expect(evaluateTurnRouting).toHaveBeenLastCalledWith(
      'bot-s1',
      expect.anything(),
      expect.objectContaining({ overrideSelection: null }),
    );

    bindModelGroupSession('bot-s1', { type: 'route', id: 'r1' }, CURRENT, 10);
    expect(await isModelGroupSessionDetachedForDispatch('bot-s1')).toBe(false);
  });

  it.each([
    { outcome: 'applied', result: { persistedRoute: true }, switched: true },
    { outcome: 'deferred', result: { deferred: true }, switched: false },
    { outcome: 'superseded', result: { superseded: true }, switched: false },
    { outcome: 'handoff refused', result: { contextWindowConfirmationRequired: 100_000 }, switched: false },
    { outcome: 'persistence failed', result: null, switched: false },
  ])('releases a local computer-group binding only after a successful same-engine route ($outcome)', async ({ result, switched }) => {
    const sessionId = 'local-route-group-release';
    const selection = { type: 'route', id: 'r1' } as const;
    bindModelGroupSession(sessionId, selection, CURRENT, NOW);
    const order: string[] = [];
    const pinLocalSource = vi.fn(async () => { order.push('pin account'); });
    const releaseLocalProviderGroup = vi.fn(async () => { order.push('release group'); });
    const applySameEngineRoute = vi.fn(async () => {
      order.push('apply route');
      expect(releaseLocalProviderGroup).not.toHaveBeenCalled();
      if (!result) throw new Error('route persistence failed');
      return result;
    });
    const performCrossSwitch = vi.fn(async () => ({ switched: false }));

    const applied = await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => ({ ...ROW, agentDeviceId: null }),
      evaluateTurnRouting: async () => ({
        action: 'switch', cause: 'cache-expired', crossEngine: false, crossLocation: false,
        selection, groupName: '主力', fromLabel: 'GPT · A', toLabel: 'GPT · B',
        target: { ...CANDIDATES[3], agentDeviceId: null },
      }),
      pinLocalSource, releaseLocalProviderGroup, applySameEngineRoute, performCrossSwitch,
    }, sessionId);

    expect(applied.switched).toBe(switched);
    expect(performCrossSwitch).not.toHaveBeenCalled();
    expect(order).toEqual(switched ? ['pin account', 'apply route', 'release group'] : ['pin account', 'apply route']);
    if (switched) {
      expect(releaseLocalProviderGroup).toHaveBeenCalledExactlyOnceWith(sessionId, 'acct-b');
    } else {
      expect(releaseLocalProviderGroup).not.toHaveBeenCalled();
    }
  });

  it.each([
    { outcome: 'applied', result: { effectiveProviderId: 'anthropic-sub' }, switched: true },
    { outcome: 'deferred', result: { deferred: true }, switched: false },
    { outcome: 'superseded', result: { superseded: true }, switched: false },
    { outcome: 'persistence failed', result: null, switched: false },
  ])('releases a foreign provider-group binding only after a successful same-engine remote switch ($outcome)', async ({ result, switched }) => {
    const sessionId = 'remote-route-group-release';
    const selection = { type: 'route', id: 'r1' } as const;
    bindModelGroupSession(sessionId, selection, modelGroupCandidateKey({
      agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'studio',
    }), NOW);
    const order: string[] = [];
    const releaseForeignProviderGroup = vi.fn(async () => { order.push('release foreign group'); });
    const applySameEngineRoute = vi.fn(async () => {
      order.push('apply route');
      expect(releaseForeignProviderGroup).not.toHaveBeenCalled();
      if (!result) throw new Error('route persistence failed');
      return result;
    });
    const performCrossSwitch = vi.fn(async () => ({ switched: false }));

    const applied = await runModelGroupBeforeSend({
      readSession: async () => ({
        source: 'desktop', agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'studio',
      }),
      evaluateTurnRouting: async () => ({
        action: 'switch', cause: 'cache-expired', crossEngine: false, crossLocation: false,
        selection, groupName: '主力', fromLabel: 'Studio', toLabel: 'Studio · Sub',
        target: { agentKind: 'cc', providerId: 'anthropic-sub', model: 'opus', agentDeviceId: 'studio' },
      }),
      releaseForeignProviderGroup,
      applySameEngineRoute,
      performCrossSwitch,
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
    }, sessionId);

    expect(applied.switched).toBe(switched);
    expect(order).toEqual(switched ? ['apply route', 'release foreign group'] : ['apply route']);
    if (switched) {
      expect(releaseForeignProviderGroup).toHaveBeenCalledExactlyOnceWith(sessionId, {
        agentDeviceId: 'studio',
        providerId: 'anthropic-sub',
      });
    } else {
      expect(releaseForeignProviderGroup).not.toHaveBeenCalled();
    }
  });

  it('releases a foreign provider-group binding when committing an unchanged deferred Smart Route choice on a remote device', async () => {
    const sessionId = 'remote-deferred-unchanged-release';
    const selection = { type: 'route', id: 'r1' } as const;
    const raw = JSON.stringify({ kind: 'route', selection, options: {} });
    const releaseForeignProviderGroup = vi.fn(async () => {});
    const commitUnchangedDeferredChoice = vi.fn(async () => {});
    const applied = await runModelGroupBeforeSend({
      readSession: async () => ({
        source: 'desktop', agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'studio',
      }),
      readDeferredChoice: async () => ({
        raw,
        revision: '1',
        choice: { kind: 'route', selection, options: {} },
      }),
      resolveDeferredSelection: async () => ({
        outcome: 'routed',
        groupName: '主力',
        modelName: 'M',
        sourceName: 'Studio',
        why: 'order',
        quota: null,
        route: { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'studio' },
        trace: [],
      }),
      commitUnchangedDeferredChoice,
      releaseForeignProviderGroup,
      evaluateTurnRouting: vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const })),
      applySameEngineRoute: vi.fn(async () => ({})),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
    }, sessionId);

    expect(applied).toEqual({ switched: false });
    expect(commitUnchangedDeferredChoice).toHaveBeenCalledOnce();
    expect(releaseForeignProviderGroup).toHaveBeenCalledExactlyOnceWith(sessionId, {
      agentDeviceId: 'studio',
      providerId: 'anthropic',
    });
  });

  it('evaluates and switches bound model group before send on scheduled runs without model override', async () => {
    bindModelGroupSession('sched-s1', { type: 'route', id: 'r1' }, CURRENT, 10);
    const evaluateTurnRouting = vi.fn(async () => ({
      action: 'switch' as const,
      cause: 'preflight-unavailable' as const,
      crossEngine: false,
      crossLocation: false,
      selection: { type: 'route' as const, id: 'r1' },
      groupName: '主力',
      fromLabel: 'GPT · A',
      toLabel: 'GPT · B',
      target: { ...CANDIDATES[3], agentDeviceId: null },
    }));
    const applySameEngineRoute = vi.fn(async () => ({}));
    const switched = await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => ({ source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt' }),
      evaluateTurnRouting,
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
    }, 'sched-s1', { scheduled: true });

    expect(switched).toMatchObject({ switched: true });
    expect(evaluateTurnRouting).toHaveBeenCalledWith(
      'sched-s1',
      expect.anything(),
      expect.objectContaining({ scheduled: true }),
    );
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'acct-b' }));

    evaluateTurnRouting.mockClear();
    const skipped = await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => null,
      evaluateTurnRouting,
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
    }, 'sched-s1', { scheduled: true });
    expect(skipped).toEqual({ switched: false });
    expect(evaluateTurnRouting).not.toHaveBeenCalled();
  });

  it('applies deferred smart route with empty old model and marks inherited effort/fastMode non-explicit', async () => {
    const applySameEngineRoute = vi.fn(async () => ({}));
    const commitDeferredSelection = vi.fn();
    const settleAppliedChoice = vi.fn(async () => {});
    const choiceRaw = JSON.stringify({ kind: 'route', selection: { type: 'route', id: 'r1' }, options: {} });

    const inherited = await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => ({
        source: 'desktop',
        agentKind: 'codex',
        providerId: 'dead-acct',
        model: '',
        effort: 'xhigh',
        fastMode: true,
      }),
      evaluateTurnRouting: vi.fn(),
      readDeferredChoice: async () => ({
        raw: choiceRaw,
        revision: '1',
        choice: { kind: 'route', selection: { type: 'route', id: 'r1' }, options: {} },
      }),
      resolveDeferredSelection: async () => ({
        outcome: 'routed',
        groupName: '备用路由',
        modelName: 'GPT',
        sourceName: 'B',
        why: 'order',
        quota: null,
        decisionId: 'dec-1',
        route: { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' },
        trace: [],
      }),
      commitDeferredSelection,
      settleAppliedChoice,
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
    }, 'dead-empty-model-s1');

    expect(inherited.switched).toBe(true);
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'acct-b',
      model: 'gpt',
      effort: 'xhigh',
      fastMode: true,
      effortExplicit: false,
      fastExplicit: false,
    }));
    expect(commitDeferredSelection).toHaveBeenCalledWith('dec-1');
    expect(settleAppliedChoice).toHaveBeenCalledWith('dead-empty-model-s1');

    applySameEngineRoute.mockClear();
    const resolveDeferredSelection = vi.fn(async ({ context }: { context?: { fastMode?: true | 'ultrafast' } }) => ({
      outcome: 'routed' as const,
      groupName: '备用路由',
      modelName: 'GPT',
      sourceName: 'B',
      why: 'order' as const,
      quota: null,
      route: { agentKind: 'codex' as const, providerId: 'acct-b', model: 'gpt', effort: 'high', fastMode: context?.fastMode },
      trace: [],
    }));
    const explicit = await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => ({
        source: 'desktop',
        agentKind: 'codex',
        providerId: 'acct-a',
        model: 'gpt',
        effort: 'low',
        fastMode: false,
      }),
      evaluateTurnRouting: vi.fn(),
      readDeferredChoice: async () => ({
        raw: choiceRaw,
        revision: '1',
        choice: { kind: 'route', selection: { type: 'route', id: 'r1' }, options: { fastMode: true, location: { agentDeviceId: null } } },
      }),
      resolveDeferredSelection,
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
    }, 'explicit-axes-s1');

    expect(explicit.switched).toBe(true);
    expect(resolveDeferredSelection).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({ effort: undefined, fastMode: true }),
      location: { agentDeviceId: null },
    }), undefined);
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({
      effort: 'high',
      fastMode: true,
      effortExplicit: true,
      fastExplicit: true,
    }));
  });

  it('rechecks remote sources once before telling the user a route has nothing available', async () => {
    const skipped = (why: 'unavailable' | 'limited', agentDeviceId?: string) => ({
      ...CANDIDATES[0], ...(agentDeviceId ? { agentDeviceId } : {}),
      modelName: 'GPT', sourceName: 'A', quota: null, state: 'skipped' as const, why,
    });
    const unavailable = (...trace: ReturnType<typeof skipped>[]) => ({ outcome: 'unavailable' as const, groupName: 'A', trace });
    const routed = { outcome: 'routed' as const, groupName: 'A', modelName: 'GPT', sourceName: 'B', why: 'order' as const, quota: null, route: CANDIDATES[3], trace: [] };
    const run = async (first: ReturnType<typeof unavailable>, second: typeof routed | ReturnType<typeof unavailable>, request: Record<string, unknown> = {}) => {
      const refreshAutoModelGroupRoutes = vi.fn(async () => {});
      const resolve = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      const handlers = createModelGroupHandlers({
        readTaskAccount: () => undefined,
        runtime: () => ({ resolver: { resolve }, refreshAutoModelGroupRoutes }) as never,
        isDeviceLink: () => true,
        deviceLinkOrigin: () => 'owner',
        readSessionTarget: async () => null,
        routeNotePorts: {} as never,
      });
      const result = await handlers.resolve({ selection: { type: 'route', id: 'r1' }, ...request });
      return { result, refreshAutoModelGroupRoutes, resolve };
    };

    const recovered = await run(unavailable(skipped('limited'), skipped('unavailable', 'dev-2')), routed);
    expect(recovered.result).toMatchObject({ outcome: 'routed' });
    expect(recovered.refreshAutoModelGroupRoutes).toHaveBeenCalledExactlyOnceWith({ waitRemote: true, forceRemote: true });

    const still = await run(unavailable(skipped('unavailable', 'dev-2')), unavailable(skipped('unavailable', 'dev-2')));
    expect(still.result).toMatchObject({ outcome: 'unavailable' });
    expect(still.resolve).toHaveBeenCalledTimes(2);

    for (const [first, request] of [
      [unavailable(skipped('unavailable')), {}],
      [unavailable(skipped('limited', 'dev-2')), {}],
      [unavailable(skipped('unavailable', 'dev-2')), { dryRun: true }],
      [unavailable(skipped('unavailable', 'dev-2')), { cachedQuota: true }],
      [unavailable(skipped('unavailable', 'dev-2')), { passiveQuota: true }],
    ] as const) {
      const once = await run(first, routed, request);
      expect(once.result).toMatchObject({ outcome: 'unavailable' });
      expect(once.resolve).toHaveBeenCalledOnce();
      expect(once.refreshAutoModelGroupRoutes).not.toHaveBeenCalled();
    }
  });

  it('refreshes remote/auto routes when resolve or deferred bindSession initially misses a route', async () => {
    const sampleRoute = route('order');
    let refreshed = false;
    const refreshAutoModelGroupRoutes = vi.fn(async () => {
      refreshed = true;
      modelGroupStore.writeModelGroupsConfig({ routes: [sampleRoute] });
    });
    const resolve = vi.fn(async () => (refreshed
      ? { outcome: 'routed' as const, groupName: sampleRoute.name, modelName: 'GPT', sourceName: 'B', why: 'order' as const, quota: null, route: CANDIDATES[3], trace: [] }
      : { outcome: 'missing' as const, groupName: '', trace: [] }));
    const saveDeferredRouteChoice = vi.fn(async () => {});
    modelGroupStore.writeModelGroupsConfig({ routes: [] });

    const handlers = createModelGroupHandlers({
      readTaskAccount: () => undefined,
      runtime: () => ({ resolver: { resolve }, refreshAutoModelGroupRoutes }) as never,
      isDeviceLink: () => false,
      deviceLinkOrigin: () => undefined,
      readSessionTarget: async () => ({ status: 'active', agentKind: 'codex', providerId: 'acct-a', model: 'gpt' }),
      saveDeferredRouteChoice,
      routeNotePorts: {} as never,
    });

    const resolved = await handlers.resolve({ selection: { type: 'route', id: sampleRoute.id }, existingSession: true });
    expect(resolved).toMatchObject({ outcome: 'routed', supportsDeferredSessionSelection: true });
    expect(refreshAutoModelGroupRoutes).toHaveBeenCalledWith({ waitRemote: true });
    expect(resolve).toHaveBeenCalledTimes(2);

    modelGroupStore.writeModelGroupsConfig({ routes: [] });
    refreshAutoModelGroupRoutes.mockClear();
    const bound = await handlers.bindSession({
      sessionId: 'cold-bind-s1',
      selection: { type: 'route', id: sampleRoute.id },
      deferSelection: {},
    });
    expect(bound).toEqual({ deferred: true });
    expect(refreshAutoModelGroupRoutes).toHaveBeenCalledWith({ waitRemote: true });
    expect(saveDeferredRouteChoice).toHaveBeenCalledTimes(1);
  });

  it('stages a route for an archived task and refuses only a deleted or missing one', async () => {
    const sampleRoute = route('order');
    modelGroupStore.writeModelGroupsConfig({ routes: [sampleRoute] });
    let target: { status: 'active' | 'archived' | 'deleted'; agentKind: 'codex'; providerId: string; model: string } | null =
      { status: 'archived', agentKind: 'codex', providerId: 'acct-a', model: 'gpt' };
    const saveDeferredRouteChoice = vi.fn(async () => {});
    const handlers = createModelGroupHandlers({
      readTaskAccount: () => undefined,
      runtime: () => ({ refreshAutoModelGroupRoutes: vi.fn(async () => {}) }) as never,
      isDeviceLink: () => false,
      deviceLinkOrigin: () => undefined,
      readSessionTarget: async () => target,
      saveDeferredRouteChoice,
      routeNotePorts: {} as never,
    });
    const stage = () => handlers.bindSession({
      sessionId: 'archived-s1', selection: { type: 'route', id: sampleRoute.id }, deferSelection: {},
    });

    await expect(stage()).resolves.toEqual({ deferred: true });
    expect(saveDeferredRouteChoice).toHaveBeenCalledExactlyOnceWith('archived-s1', { type: 'route', id: sampleRoute.id }, {});

    target = { status: 'deleted', agentKind: 'codex', providerId: 'acct-a', model: 'gpt' };
    await expect(stage()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    target = null;
    await expect(stage()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(saveDeferredRouteChoice).toHaveBeenCalledTimes(1);
  });
});

describe('evaluateModelGroupBeforeSend', () => {
  const turnDeps = (overrides: Parameters<typeof deps>[0] = {}) => {
    const base = deps(overrides);
    return {
      readBinding: base.readBinding,
      config: base.config,
      candidateFacts: base.candidateFacts,
      now: base.now,
    };
  };

  it('switches before send when the bound source is exhausted or unavailable (preflight)', async () => {
    const decision = await evaluateModelGroupBeforeSend(turnDeps(), 's1', {
      source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
    }, { hasImages: false });
    expect(decision).toMatchObject({
      action: 'switch',
      cause: 'preflight-unavailable',
      crossEngine: false,
      target: { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' },
    });
  });

  it('switches to a vision-capable source on an image turn when current source lacks vision', async () => {
    const d = turnDeps({
      facts: [
        { ...fact('A', used(10)), acceptsImage: false },
        { ...fact('A', used(10)), acceptsImage: false },
        { ...fact('Claude', used(10)), acceptsImage: true },
        { ...fact('B', used(10)), acceptsImage: true },
      ],
    });
    const decision = await evaluateModelGroupBeforeSend(d, 's1', {
      source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
    }, { hasImages: true });
    expect(decision).toMatchObject({
      action: 'switch',
      cause: 'image-input',
      crossEngine: false,
      target: { providerId: 'acct-b', model: 'gpt' },
    });
  });

  const WINDOW = 200_000;
  const HEAVY = 150_000;
  const sized = (f: ModelGroupCandidateFacts): ModelGroupCandidateFacts => ({ ...f, contextWindow: WINDOW });

  it('keeps a continuing task on its source until it is both long idle and context-heavy', async () => {
    const d = turnDeps({
      config: { routes: [route('headroom')] },
      facts: [fact('A', used(80)), fact('A', used(80)), fact('Claude', used(30)), fact('B', used(10))].map(sized),
    });
    const at = (idleMs: number, contextTokens: number) => evaluateModelGroupBeforeSend(d, 's1', {
      source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
      lastTurnEndedAt: NOW - idleMs, contextTokens,
    }, { hasImages: false });
    expect(await at(30 * 60_000, HEAVY)).toEqual({ action: 'keep', reason: 'cache-warm' });
    expect(await at(5 * HOUR, HEAVY)).toEqual({ action: 'keep', reason: 'cache-warm' });
    expect(await at(25 * HOUR, 20_000)).toEqual({ action: 'keep', reason: 'cache-warm' });
    expect(await at(25 * HOUR, HEAVY)).toMatchObject({
      action: 'switch',
      cause: 'cache-expired',
      target: { providerId: 'acct-b' },
    });
  });

  it.each(['expiring', 'rotate', 'weighted', 'drain'] as const)(
    'never rotates a continuing task away from an equally good source (%s)',
    async (strategy) => {
      const local: ModelGroupCandidate = { agentKind: 'cc', providerId: 'relay', model: 'opus' };
      const sameSeat: ModelGroupCandidate = { agentKind: 'cc', providerId: 'relay-2', model: 'opus' };
      const remote: ModelGroupCandidate = { agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini', agentDeviceId: 'dev-2' };
      const d = turnDeps({
        config: { routes: [{ id: 'r1', name: '主力', strategy, candidates: [local, remote, sameSeat] }] },
        facts: [
          sized(fact('Relay', null)),
          { ...fact('Antigravity', null), contextWindow: 256_000 },
          { ...fact('Relay 2', null), contextWindow: 256_000 },
        ],
        pickedKey: modelGroupCandidateKey(local),
      });
      for (const idleMs of [10 * 60_000, 30 * HOUR]) {
        expect(await evaluateModelGroupBeforeSend(d, 's1', {
          source: 'desktop', agentKind: 'cc', providerId: 'relay', model: 'opus',
          sdkSessionId: 'thread', lastTurnEndedAt: NOW - idleMs, contextTokens: 184_000,
        }, { hasImages: false })).toMatchObject({ action: 'keep' });
      }
    },
  );

  it.each([
    { bestUsed: 89, idleUsed: 95 },
    { bestUsed: 10, idleUsed: 12 },
  ])('picks the quota winner despite concurrent work ($bestUsed% used)', async ({ bestUsed, idleUsed }) => {
    const d = turnDeps({
      config: { routes: [{ ...route('expiring'), candidates: [CANDIDATES[0], CANDIDATES[2], CANDIDATES[3]] }] },
      facts: [
        { ...sized(fact('A', used(95))), running: 1 },
        { ...sized(fact('Claude', used(bestUsed))), running: 4 },
        sized(fact('B', used(idleUsed))),
      ],
    });
    expect(await evaluateModelGroupBeforeSend(d, 's1', {
      source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
      lastTurnEndedAt: NOW - 25 * HOUR, contextTokens: HEAVY,
    }, { hasImages: false })).toMatchObject({
      action: 'switch', cause: 'cache-expired', target: { providerId: 'anthropic' },
    });
  });

  it('changes engine on a long idle only when the context is already heavy', async () => {
    const claude = CANDIDATES[2];
    const d = turnDeps({
      config: { routes: [{ id: 'r1', name: '主力', strategy: 'order', candidates: [claude, CANDIDATES[0]] }] },
      facts: [fact('Claude', used(10)), fact('A', used(10))].map(sized),
    });
    const at = (idleMs: number, contextTokens: number) => evaluateModelGroupBeforeSend(d, 's1', {
      source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
      lastTurnEndedAt: NOW - idleMs, contextTokens,
    }, { hasImages: false });
    expect(await at(3 * 24 * HOUR, 30_000)).toMatchObject({ action: 'keep' });
    expect(await at(25 * HOUR, HEAVY)).toMatchObject({
      action: 'switch', cause: 'cache-expired', crossEngine: true, target: { providerId: 'anthropic' },
    });
  });

  it('prefers a candidate whose contextWindow fits current contextTokens', async () => {
    const d = turnDeps({
      facts: [
        { ...fact('A', used(100)), contextWindow: 200_000 },
        { ...fact('A', used(100)), contextWindow: 200_000 },
        { ...fact('Claude', used(10)), contextWindow: 200_000 },
        { ...fact('B', used(10)), contextWindow: 64_000 },
      ],
    });
    const decision = await evaluateModelGroupBeforeSend(d, 's1', {
      source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
      contextTokens: 100_000,
    }, { hasImages: false });
    expect(decision).toMatchObject({
      action: 'switch',
      cause: 'preflight-unavailable',
      target: { providerId: 'anthropic' },
    });
  });

  it('fails over from an exhausted flat local account to the sibling account on the same provider', async () => {
    const flatRoute: ModelGroupRoute = {
      id: 'src:openai-gpt',
      name: 'GPT-6.2',
      strategy: 'order',
      parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [
        { agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'gpt-6.2' },
        { agentKind: 'codex', providerId: 'openai', accountId: 'second', model: 'gpt-6.2' },
      ],
    };
    const pickedAccount1 = modelGroupCandidateKey({
      agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'gpt-6.2',
    });
    const offer = await computeModelGroupSwitchOffer({
      readBinding: () => ({ selection: { type: 'route', id: 'src:openai-gpt' }, pickedKey: pickedAccount1, at: NOW }),
      readSession: async () => ({ source: 'desktop', agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2' }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => ({ routes: [flatRoute] }),
      candidateFacts: async () => [
        { available: true, modelName: 'GPT-6.2', sourceName: 'OpenAI · first@example.com', windows: [{ usedPercent: 100, resetAtMs: NOW + 60_000, windowMs: 18_000_000 }] },
        { available: true, modelName: 'GPT-6.2', sourceName: 'OpenAI · second@example.com', windows: [{ usedPercent: 15, resetAtMs: NOW + 60_000, windowMs: 18_000_000 }] },
      ],
      now: () => NOW,
    }, 's-flat-1');
    expect(offer).toMatchObject({
      providerId: 'openai',
      accountId: 'second',
      sourceName: 'OpenAI · second@example.com',
      crossEngine: false,
    });
  });

  it.each([
    {
      name: 'same-engine relative to temporary DB row (local codex target)',
      target: { agentKind: 'codex' as const, providerId: 'acct-b', model: 'gpt', agentDeviceId: null },
      expectCross: false,
    },
    {
      name: 'cross-engine relative to temporary DB row (local cc target)',
      target: { agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: null },
      expectCross: true,
    },
    {
      name: 'same-engine route needs unattended window preparation',
      target: { agentKind: 'codex' as const, providerId: 'acct-b', model: 'gpt', agentDeviceId: null },
      expectCross: false,
      requiresWindowConfirmation: true,
    },
  ])('recovers an un-restored offline scheduledModelBaseline through its bound route ($name)', async (example) => {
    const sid = `sched-baseline-recover-${example.expectCross ? 'cross' : 'same'}`;
    const offlineRemote = {
      agentKind: 'cc' as const,
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      agentDeviceId: 'offline-mac',
    };
    const rawBaseline = JSON.stringify({
      scopeId: 'sched-run-1',
      agentKind: 'claude-code',
      agentDeviceId: 'offline-mac',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: true,
      permissionMode: 'bypassPermissions',
    });
    bindModelGroupSession(sid, { type: 'route', id: 'r-work' }, modelGroupCandidateKey(offlineRemote), NOW);

    const route: ModelGroupRoute = {
      id: 'r-work',
      name: '工作主力',
      strategy: 'order',
      candidates: [
        offlineRemote,
        {
          agentKind: example.target.agentKind,
          providerId: example.target.providerId,
          model: example.target.model,
        },
      ],
    };
    const evaluateTurnRouting: RunModelGroupBeforeSendPorts['evaluateTurnRouting'] = (id, current, turn) =>
      evaluateModelGroupBeforeSend({
        readBinding: () => ({
          selection: { type: 'route', id: 'r-work' },
          pickedKey: modelGroupCandidateKey(offlineRemote),
          at: NOW,
        }),
        config: () => ({ routes: [route] }),
        candidateFacts: async () => [
          { available: false, modelName: 'Claude Opus 5.5', sourceName: 'Anthropic · Mac mini', windows: [] },
          { available: true, modelName: example.target.model, sourceName: 'Local', windows: [] },
        ],
        now: () => NOW,
      }, id, current, turn);

    const tempRow: RunModelGroupBeforeSendSessionRow = {
      source: 'desktop',
      agentKind: 'codex',
      providerId: 'xd',
      model: 'auto',
      effort: 'low',
      fastMode: false,
      agentDeviceId: null,
      scheduledModelBaseline: rawBaseline,
      permissionMode: 'default',
    };

    const applySameEngineRoute = vi.fn<RunModelGroupBeforeSendPorts['applySameEngineRoute']>(async (input) =>
      example.requiresWindowConfirmation && !input.applyingUnattendedSelection
        ? { contextWindowConfirmationRequired: 100_000 }
        : {});
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const retireScheduledBaseline = vi.fn(async () => true);

    const scheduledResult = await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => tempRow,
      evaluateTurnRouting,
      applySameEngineRoute,
      performCrossSwitch,
      retireScheduledBaseline,
    }, sid, { scheduled: true });
    expect(scheduledResult).toEqual({ switched: false });
    expect(retireScheduledBaseline).not.toHaveBeenCalled();

    const recovered = await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => tempRow,
      evaluateTurnRouting,
      applySameEngineRoute,
      performCrossSwitch,
      retireScheduledBaseline,
    }, sid, { scheduled: false });

    expect(recovered.switched).toBe(true);
    if (example.expectCross) {
      expect(performCrossSwitch).toHaveBeenCalledWith(expect.objectContaining({
        targetAgentKind: 'claude-code',
        providerId: example.target.providerId,
        model: example.target.model,
        agentDeviceId: null,
        effort: 'high',
        fastMode: true,
      }));
    } else {
      expect(performCrossSwitch).not.toHaveBeenCalled();
    }
    if (example.expectCross) {
      expect(applySameEngineRoute).not.toHaveBeenCalled();
    } else {
      expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({
        applyingUnattendedSelection: true,
        providerId: example.target.providerId,
        model: example.target.model,
        effort: 'high',
        fastMode: true,
      }));
    }
    expect(retireScheduledBaseline).toHaveBeenCalledWith(sid, rawBaseline, {
      agentKind: example.target.agentKind,
      providerId: example.target.providerId,
      model: example.target.model,
      agentDeviceId: null,
    });
  });

  it('keeps scheduledModelBaseline untouched when no alternative candidate is available', async () => {
    const sid = 'sched-baseline-no-alt';
    const rawBaseline = JSON.stringify({
      scopeId: 'sched-run-2',
      agentKind: 'claude-code',
      agentDeviceId: 'offline-mac',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: false,
    });
    const retireScheduledBaseline = vi.fn(async () => true);
    const result = await runModelGroupBeforeSend({
      hasPendingCredentialSwitch: () => false, commitRoutePick: () => {},
      readSession: async () => ({
        source: 'desktop',
        agentKind: 'codex',
        providerId: 'xd',
        model: 'auto',
        agentDeviceId: null,
        scheduledModelBaseline: rawBaseline,
      }),
      evaluateTurnRouting: async () => ({ action: 'keep', reason: 'unbound' }),
      applySameEngineRoute: vi.fn(async () => ({})),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      retireScheduledBaseline,
    }, sid, { scheduled: false });
    expect(result).toEqual({ switched: false });
    expect(retireScheduledBaseline).not.toHaveBeenCalled();
  });
});

describe('switchApplyCore', () => {
  const offer: ModelGroupSwitchOffer = {
    groupName: '主力路由',
    agentKind: 'cc',
    providerId: 'anthropic',
    model: 'claude-sonnet-4-6',
    modelName: 'Claude Sonnet 4.6',
    sourceName: 'Anthropic',
    selection: { type: 'route', id: 'r1' },
    crossEngine: true,
    crossLocation: false,
  };

  it('derives safety refusal retry and refused turn clientIds consistently across normal, multi-hop and continue turns', () => {
    expect(deriveSafetyRefusalRetryIds({ clientId: 'u1' })).toEqual({
      retryClientId: 'u1',
      refusedTurnClientId: 'u1',
    });
    expect(deriveSafetyRefusalRetryIds({
      clientId: 'u1-retry',
      retrySourceClientId: 'u1',
    })).toEqual({
      retryClientId: 'u1',
      refusedTurnClientId: 'u1-retry',
    });
    expect(deriveSafetyRefusalRetryIds({
      clientId: 'u-cont',
      retrySourceClientId: 'u1',
      originalSyntheticTrigger: 'continue',
    })).toEqual({
      retryClientId: 'u-cont',
      refusedTurnClientId: 'u-cont',
    });
    expect(deriveSafetyRefusalRetryIds({
      clientId: 'u-cont-retry',
      retrySourceClientId: 'u1',
      supersedesUserClientId: 'u-cont',
      originalSyntheticTrigger: 'continue',
    }, 'u-cont')).toEqual({
      retryClientId: 'u-cont',
      refusedTurnClientId: 'u-cont',
    });
    expect(deriveSafetyRefusalRetryIds({
      clientId: 'u-cont-2',
      retrySourceClientId: 'u1',
      supersedesUserClientId: 'u-cont-1',
      originalSyntheticTrigger: 'continue',
    })).toEqual({
      retryClientId: 'u-cont-2',
      refusedTurnClientId: 'u-cont-2',
    });
  });

  it('builds excludeCurrentModel-aware recovery options and applies offers via pure ports', async () => {
    const safetyPlan = buildManualSwitchOfferFallbackPlan(
      offer,
      { excludeCurrentModel: true },
      {
        kind: 'active-turn',
        item: {
          clientId: 'u-cont-2',
          retrySourceClientId: 'u1',
          supersedesUserClientId: 'u-cont-1',
          originalSyntheticTrigger: 'continue',
        },
      },
    );
    expect(safetyPlan).toEqual({
      recovery: {
        retrySameSource: false,
        accountUnavailable: false,
        hasImages: false,
        manual: true,
        manualOffer: offer,
        excludeCurrentModel: true,
        retryClientId: 'u-cont-2',
        refusedTurnClientId: 'u-cont-2',
      },
      fallbackReason: 'provider_safety_refusal',
    });

    const queueHeadPlan = buildManualSwitchOfferFallbackPlan(
      offer,
      { excludeCurrentModel: true },
      { kind: 'queue-head', clientId: 'u-head' },
    );
    expect(queueHeadPlan.recovery).toMatchObject({
      accountUnavailable: false,
      excludeCurrentModel: true,
      retryClientId: 'u-head',
    });
    expect(queueHeadPlan.recovery.refusedTurnClientId).toBeUndefined();

    const normalPlan = buildManualSwitchOfferFallbackPlan(
      offer,
      { providerGroupExhausted: true },
      { kind: 'active-turn', item: { clientId: 'u1' } },
    );
    expect(normalPlan).toEqual({
      recovery: {
        retrySameSource: false,
        accountUnavailable: true,
        hasImages: false,
        manual: true,
        manualOffer: offer,
        providerGroupExhausted: true,
      },
    });

    const readRecovery = vi.fn(() => ({ kind: 'active-turn' as const, item: { clientId: 'u2' } }));
    const applyFallback = vi.fn(async () => ({ outcome: 'switched' }));
    const logWarn = vi.fn();

    expect(await applyModelGroupSwitchOfferCore({
      readOffer: async () => offer,
      readRecovery,
      applyFallback,
      logWarn,
    }, 's1', offer, { excludeCurrentModel: true })).toBe('switched');
    expect(readRecovery).toHaveBeenCalledWith('s1');
    expect(applyFallback).toHaveBeenCalledWith('s1', expect.objectContaining({
      fallbackReason: 'provider_safety_refusal',
      recovery: expect.objectContaining({
        accountUnavailable: false,
        excludeCurrentModel: true,
        retryClientId: 'u2',
        refusedTurnClientId: 'u2',
      }),
    }));

    expect(await applyModelGroupSwitchOfferCore({
      readOffer: async () => ({ ...offer, model: 'different-model' }),
      readRecovery,
      applyFallback,
      logWarn,
    }, 's1', offer, { excludeCurrentModel: true })).toBe('stale');

    expect(await applyModelGroupSwitchOfferCore({
      readOffer: async () => offer,
      applyFallback: async () => {
        throw new Error('boom');
      },
      logWarn,
    }, 's1', offer, {})).toBe('failed');
    expect(logWarn).toHaveBeenCalled();

    const applier = vi.fn(async () => 'switched' as const);
    expect(await applyModelGroupSwitchOffer(
      { sessionId: 's1', offer, providerGroupExhausted: true, excludeCurrentModel: true },
      false,
      () => applier,
    )).toBe('switched');
    expect(applier).toHaveBeenCalledWith('s1', offer, {
      providerGroupExhausted: true,
      excludeCurrentModel: true,
    });
  });
});
