import { describe, expect, it } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import {
  modelGroupCandidateKey,
  normalizeModelGroupsConfig,
  type ModelGroupCandidate,
  type ModelGroupSource,
  type ModelGroupStrategy,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups.js';
import { resolveBoundScheduleModelGroup } from '../boundScheduleRouting.js';
import type { ModelGroupProviderUseDecision } from '../providerUseRoute.js';
import { createModelGroupResolver } from '../resolver.js';
import { computeModelGroupSwitchOffer } from '../switchOffer.js';
import { evaluateModelGroupBeforeSend, type ModelGroupTurnCurrentRoute, type ModelGroupTurnRoutingDeps } from '../turnRouting.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const STUDIO = 'studio';
const MINI = 'mini';
const MODEL = 'claude-sonnet-4-6';
const SELECTION = { type: 'route' as const, id: 'route-1' };

const direct: ModelGroupProviderUseDecision = { mode: 'direct' };
const off: ModelGroupProviderUseDecision = { mode: 'off' };
const via = (deviceId: string): ModelGroupProviderUseDecision => ({ mode: 'via', via: deviceId });

const row = (providerId: string, extra: Partial<ModelGroupCandidate> = {}): ModelGroupCandidate =>
  ({ agentKind: 'cc', providerId, model: MODEL, ...extra });

const view = (id: string, connected: boolean): ProviderView => ({
  id, name: id, source: 'custom', connected, agents: ['claude-code'], remoteInvocationEnabled: true,
  auth: { method: 'apiKey', authenticated: connected },
  models: { 'claude-code': [{ id: MODEL, name: 'Sonnet', defaultEnabled: true, contextWindow: 200_000 }] },
  routing: { 'claude-code': { enabled: true, upstream: 'https://example.invalid' } },
} as unknown as ProviderView);

function world(options: {
  table?: Record<string, ModelGroupProviderUseDecision>;
  here?: string[];
  remote?: Record<string, string[]>;
  rows?: ModelGroupCandidate[];
  strategy?: ModelGroupStrategy;
  members?: ModelGroupSource[];
}) {
  const table = options.table ?? {};
  const here = options.here ?? ['cur', 'other'];
  const remote = options.remote ?? { [STUDIO]: ['cur', 'other'], [MINI]: ['cur', 'other'] };
  const stored = normalizeModelGroupsConfig({
    routes: [{ id: SELECTION.id, name: 'Smart', strategy: options.strategy ?? 'order', candidates: options.rows ?? [row('cur'), row('other')] }],
  });
  const config: ModelGroupsConfig = options.members ? {
    routes: stored.routes.map((route) => ({ ...route, parent: { id: 'mine', name: 'Mine', model: MODEL } })),
    sourceRoutes: [{ id: 'mine', name: 'Mine', strategy: options.strategy ?? 'order', sources: options.members }],
  } : stored;
  const providerUseFor = (providerId: string) => table[providerId] ?? null;
  const resolver = createModelGroupResolver({
    config: () => config,
    views: async () => ['cur', 'other'].map((id) => view(id, here.includes(id))),
    agents: () => ['claude-code'],
    harnessInstalled: async () => true,
    quotaWindows: async () => new Map(),
    locations: async () => ({ locations: Object.keys(remote).map((agentDeviceId) => ({ agentDeviceId })) }),
    remoteViews: async (deviceId) => ({ views: (remote[deviceId] ?? []).map((id) => view(id, true)), stale: false }),
    providerUseFor,
    scope: () => 'provider-use-route',
    now: () => NOW,
  });
  const running = (agentDeviceId?: string, extra: Partial<ModelGroupTurnCurrentRoute> = {}): ModelGroupTurnCurrentRoute => ({
    source: 'desktop', agentKind: 'cc', providerId: 'cur', model: MODEL, agentDeviceId: agentDeviceId ?? null,
    sdkSessionId: 'native', lastTurnEndedAt: NOW - 60_000, contextTokens: 1_000, contextWindow: 200_000, ...extra,
  });
  const binding = (current: ModelGroupTurnCurrentRoute) => ({
    selection: SELECTION,
    at: NOW,
    pickedKey: modelGroupCandidateKey({ ...current, agentDeviceId: current.agentDeviceId ?? undefined }),
  });
  return {
    send: (current: ModelGroupTurnCurrentRoute, extra: { alignTo?: ModelGroupCandidate; facts?: ModelGroupTurnRoutingDeps['candidateFacts'] } = {}) => evaluateModelGroupBeforeSend({
      readBinding: () => ({
        ...binding(current),
        ...(extra.alignTo ? { alignment: { id: 'plan', routeId: SELECTION.id, targetKey: modelGroupCandidateKey(extra.alignTo), expiresAt: NOW + HOUR } } : {}),
      }),
      config: () => config,
      candidateFacts: extra.facts ?? ((...args) => resolver.candidateFacts(...args)),
      pickWithRouteState: (input) => resolver.pickWithRouteState(input),
      providerUseFor,
      sourceStatus: (source) => (!source.agentDeviceId && table[source.providerId]?.mode === 'off'
        ? { kind: 'disabled', reason: 'suspended', sourceName: source.providerId }
        : { kind: 'normal' }),
      now: () => NOW,
    }, 'task', current),
    recover: (current: ModelGroupTurnCurrentRoute) => computeModelGroupSwitchOffer({
      readBinding: () => binding(current),
      readSession: async () => ({ ...current, agentDeviceId: current.agentDeviceId ?? null, remoteHostId: null }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => config,
      candidateFacts: (...args) => resolver.candidateFacts(...args),
      providerUseFor,
      now: () => NOW,
    } as Parameters<typeof computeModelGroupSwitchOffer>[0], 'task', {
      current: { agentKind: 'cc', providerId: current.providerId, model: MODEL, agentDeviceId: current.agentDeviceId ?? null },
      visited: new Set<string>(),
      accountUnavailable: true,
      recordUnavailable: () => undefined,
    } as unknown as Parameters<typeof computeModelGroupSwitchOffer>[2]),
    schedule: (agentDeviceId: string | null) => resolveBoundScheduleModelGroup({
      readPermanentBinding: async () => null,
      config: () => config,
      candidateFacts: (...args) => resolver.candidateFacts(...args),
      resolve: (...args) => resolver.resolve(...args),
      providerUseFor,
      now: () => NOW,
    }, {
      sessionId: 'task',
      groupId: SELECTION.id,
      target: {
        source: 'desktop', agentKind: 'claude-code', providerId: 'cur', model: MODEL, agentDeviceId, remoteHostId: null,
        sdkSessionId: 'native', lastTurnEndedAt: NOW - 60_000, contextTokens: 1_000,
        scheduledModelBaseline: JSON.stringify({ scopeId: 'scope', agentKind: 'claude-code', providerId: 'base', model: 'base', effort: null, fastMode: false }),
      },
    } as unknown as Parameters<typeof resolveBoundScheduleModelGroup>[1]),
    running,
  };
}

describe('a running task and the provider use table', () => {
  it.each([
    ['direct → via another computer', undefined, via(STUDIO)],
    ['via → direct', STUDIO, direct],
    ['via → via a third computer', STUDIO, via(MINI)],
  ])('stays where it runs when the table only names another computer: %s', async (_name, runsOn, cur) => {
    const tasks = world({ table: { cur, other: direct } });
    await expect(tasks.send(tasks.running(runsOn))).resolves.toMatchObject({ action: 'keep', reason: 'cache-warm' });
    await expect(tasks.send(tasks.running(runsOn, { lastTurnEndedAt: NOW - 48 * HOUR, contextTokens: 150_000 })))
      .resolves.toMatchObject({ action: 'keep' });
    await expect(tasks.schedule(runsOn ?? null))
      .resolves.toMatchObject({ kind: 'route', route: { providerId: 'cur', agentDeviceId: runsOn ?? null } });
  });

  it.each([
    ['direct → off', undefined, 'source-disabled'],
    ['via → off', STUDIO, 'preflight-unavailable'],
  ])('moves to another provider on the next message once the table says off: %s', async (_name, runsOn, cause) => {
    const tasks = world({ table: { cur: off, other: direct } });
    await expect(tasks.send(tasks.running(runsOn))).resolves.toMatchObject({
      action: 'switch', cause, target: { providerId: 'other', agentDeviceId: null },
    });
    await expect(tasks.schedule(runsOn ?? null))
      .resolves.toMatchObject({ kind: 'route', route: { providerId: 'other', agentDeviceId: null } });
  });

  it('does not treat its own source on the newly chosen computer as a better pick after a long pause', async () => {
    const tasks = world({ table: { cur: via(STUDIO), other: direct }, strategy: 'expiring' });
    const facts: ModelGroupTurnRoutingDeps['candidateFacts'] = async (route) => route.candidates.map((candidate) => ({
      available: true, modelName: candidate.model, sourceName: candidate.providerId, contextWindow: 200_000,
      windows: [candidate.agentDeviceId === STUDIO
        ? { usedPercent: 10, windowMs: 168 * HOUR, resetAtMs: NOW + 6 * HOUR }
        : { usedPercent: 70, windowMs: 168 * HOUR, resetAtMs: NOW + 160 * HOUR }],
    }));
    const paused = tasks.running(undefined, { lastTurnEndedAt: NOW - 48 * HOUR, contextTokens: 150_000 });
    await expect(tasks.send(paused, { facts })).resolves.toMatchObject({ action: 'keep' });
  });

  it('stays when the group also names other computers for the same provider', async () => {
    const tasks = world({ table: { cur: via(MINI) }, rows: [row('cur'), row('cur', { agentDeviceId: STUDIO }), row('other')] });
    await expect(tasks.send(tasks.running())).resolves.toMatchObject({ action: 'keep' });
    await expect(tasks.send(tasks.running(STUDIO))).resolves.toMatchObject({ action: 'keep' });
  });

  it('moves to the computer the table names once its own source really stops working', async () => {
    const other = world({ table: { cur: direct, other: via(STUDIO) }, here: [] });
    await expect(other.send(other.running())).resolves.toMatchObject({
      action: 'switch', cause: 'preflight-unavailable', crossLocation: true, target: { providerId: 'other', agentDeviceId: STUDIO },
    });
    await expect(other.recover(other.running())).resolves.toMatchObject({ providerId: 'other', agentDeviceId: STUDIO, crossLocation: true });

    const same = world({ table: { cur: via(STUDIO) }, here: [], rows: [row('cur')] });
    await expect(same.send(same.running())).resolves.toMatchObject({
      action: 'switch', target: { providerId: 'cur', agentDeviceId: STUDIO },
    });
    await expect(same.recover(same.running())).resolves.toMatchObject({ providerId: 'cur', agentDeviceId: STUDIO });

    const back = world({ table: { cur: direct, other: direct }, remote: { [STUDIO]: [] } });
    await expect(back.send(back.running(STUDIO))).resolves.toMatchObject({
      action: 'switch', target: { providerId: 'cur', agentDeviceId: null },
    });
  });

  it('never switches to a provider that is off here', async () => {
    const tasks = world({ table: { cur: direct, other: off }, here: ['other'] });
    await expect(tasks.send(tasks.running())).resolves.toMatchObject({ action: 'keep', reason: 'no-alternative' });
    await expect(tasks.recover(tasks.running())).resolves.toBeNull();
    const broken = world({ table: { cur: off, other: direct }, here: ['other'] });
    await expect(broken.send(broken.running())).resolves.toMatchObject({ action: 'switch', target: { providerId: 'other', agentDeviceId: null } });
  });

  it.each([
    ['direct → via a computer without this model', undefined, via(STUDIO)],
    ['via → direct without this model here', STUDIO, direct],
  ])('stays in a provider route when the newly chosen computer lacks its model: %s', async (_name, runsOn, cur) => {
    const members = [{ providerId: 'cur' }, { providerId: 'other' }];
    const tasks = world({ table: { cur, other: direct }, rows: [row('other')], members });
    await expect(tasks.send(tasks.running(runsOn))).resolves.toMatchObject({ action: 'keep' });
    await expect(tasks.send(tasks.running(runsOn, { lastTurnEndedAt: NOW - 48 * HOUR, contextTokens: 150_000 })))
      .resolves.toMatchObject({ action: 'keep' });
    const stopped = world({ table: { cur: off, other: direct }, rows: [row('other')], members });
    await expect(stopped.send(stopped.running(runsOn))).resolves.toMatchObject({ action: 'switch', target: { providerId: 'other' } });
    const removed = world({ table: { cur, other: direct }, rows: [row('other')], members: [{ providerId: 'other' }] });
    await expect(removed.send(removed.running(runsOn))).resolves.toMatchObject({ action: 'switch', target: { providerId: 'other' } });
  });

  it('keeps a remote task in a provider route with the settings of the account that is on, not of the first account row', async () => {
    const members = [{ providerId: 'cur', accountId: 'a', off: true }, { providerId: 'cur', accountId: 'b' }, { providerId: 'other' }];
    const tasks = world({ table: { cur: direct, other: direct }, rows: [row('other')], members });
    await expect(tasks.send(tasks.running(STUDIO))).resolves.toMatchObject({ action: 'keep' });
    const allOff = world({
      table: { cur: direct, other: direct }, rows: [row('other')],
      members: [{ providerId: 'cur', accountId: 'a', off: true }, { providerId: 'cur', accountId: 'b', off: true }, { providerId: 'other' }],
    });
    await expect(allOff.send(allOff.running(STUDIO))).resolves.toMatchObject({ action: 'switch', target: { providerId: 'other' } });
  });

  it('still leaves a source the group itself no longer has', async () => {
    const tasks = world({ table: { cur: via(STUDIO), other: direct }, rows: [row('other')] });
    await expect(tasks.send(tasks.running())).resolves.toMatchObject({ action: 'switch', target: { providerId: 'other' } });
  });

  it('carries a planned rebalance to the computer the table names, and drops one the task already meets', async () => {
    const planned = world({ table: { cur: direct, other: via(STUDIO) }, strategy: 'weighted' });
    await expect(planned.send(planned.running(), { alignTo: row('other') })).resolves.toMatchObject({
      action: 'switch', cause: 'alignment', target: { providerId: 'other', agentDeviceId: STUDIO },
    });
    const met = world({ table: { cur: via(STUDIO), other: direct }, strategy: 'weighted' });
    await expect(met.send(met.running(), { alignTo: row('cur') })).resolves.toMatchObject({ action: 'keep' });
  });
});
