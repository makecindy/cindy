import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerUseColumnKey, type ProviderUseChoice } from '@cindy/model-providers/provider-use';
import { createAccountPreferences } from '../../account-preferences/accountPreferencesCore.js';
import { providerIdDigest, type LocalProviderFact } from '../localProviderFacts.js';
import { createProviderSync } from '../providerSyncCore.js';
import { createProviderUseRecorder } from '../providerUseRecorderCore.js';
import { buildProviderUseView, providerListingAllowed, providerUseDecisionFor, setProviderUseCell } from '../providerUseViewCore.js';
import { placeModelGroupRoute } from '../../model-groups/providerUseRoute.js';
import { createModelGroupResolver } from '../../model-groups/resolver.js';
import { recordRouteSourceFailure, resetRouteSourceCooldownsForTests } from '../../model-groups/sourceCooldown.js';
import { augmentRouteWithSameAccountRemoteFailovers } from '../../model-groups/sourceRoutes.js';
import { modelGroupCandidateKey, type ModelGroupRoute, type ModelGroupsConfig } from '../../../shared/modelGroups.js';
import type { ProviderView } from '@cindy/model-providers';
import type { ProviderUseSetCellInput } from '../../../shared/providerUseView.js';
import { chatServer, disk, type Session } from './providerSyncFixtures.js';

const STUDIO = 'studio-1';
const LAPTOP = 'laptop-2';
const START = 1_800_000_000_000;
const MINUTE = 60_000;
const ANTHROPIC = providerIdDigest('provider', 'anthropic');

type Server = ReturnType<typeof chatServer>;

const builtin = (id: string, use: ProviderUseChoice = { mode: 'direct' }): LocalProviderFact =>
  ({ localId: id, kind: 'builtin', name: id, family: id, presence: 'here', use, status: 'ready' });

function computer(server: Server, id: string) {
  const session: Session = { account: 'alice', online: true, deviceId: id };
  const log = { info() {}, warn() {} };
  const sync = createProviderSync({
    preferences: createAccountPreferences({ request: server.client(session), operationPrefix: 'providers' }),
    storage: disk().open(session),
    account: () => session.account,
    deviceId: () => session.deviceId,
    appVersion: () => '1.0.0',
    now: () => Date.now(),
    log,
  });
  const local = {
    providers: [builtin('anthropic')],
    applied: [] as Array<{ localId: string; choice: ProviderUseChoice }>,
    busy: false,
    access: new Map<string, boolean>(),
    depended: new Set<string>(),
    inUse: new Set<string>(),
    accessSets: [] as Array<{ localId: string; enabled: boolean }>,
  };
  const recorder = createProviderUseRecorder({
    sync,
    storage: disk().open(session),
    account: () => session.account,
    deviceId: () => session.deviceId,
    device: () => ({ name: id, platform: 'darwin' }),
    readLocalProviders: async () => local.providers,
    async applyLocal(fact, choice) {
      if (local.busy) throw Object.assign(new Error('store is busy'), { code: 'BUSY' });
      local.applied.push({ localId: fact.localId, choice });
      local.providers = local.providers.map((item) => (item.localId === fact.localId ? { ...item, use: choice } : item));
    },
    remoteAccess: {
      allowed: (fact) => local.access.get(fact.localId) === true,
      depended: (fact) => local.depended.has(fact.localId),
      inUse: (fact) => local.inUse.has(fact.localId),
      async set(fact, enabled) {
        local.accessSets.push({ localId: fact.localId, enabled });
        local.access.set(fact.localId, enabled);
      },
    },
    now: () => Date.now(),
    log,
  });
  const ports = {
    sync,
    recorder,
    switch: { state: () => ({ signedIn: true, on: true, known: true, forced: null }) },
    use: { running: () => true },
    deviceId: () => session.deviceId,
  };
  return {
    sync,
    recorder,
    local,
    ports,
    start() {
      sync.start();
      recorder.start();
    },
    async told(...keys: string[]) {
      for (const key of keys) sync.notifyPreferenceChanged(key);
      await vi.advanceTimersByTimeAsync(MINUTE);
    },
    async changed(providers: LocalProviderFact[]) {
      local.providers = providers;
      recorder.schedule();
      await vi.advanceTimersByTimeAsync(MINUTE);
    },
    set(input: Omit<ProviderUseSetCellInput, 'entryKey'> & { entryKey?: string }) {
      return setProviderUseCell(ports, { entryKey: ANTHROPIC, ...input });
    },
    listing: (requester: string, localId = 'anthropic') => providerListingAllowed(ports, requester, localId),
    decision: (localId = 'anthropic', agentDeviceId?: string | null) => providerUseDecisionFor(ports, localId, agentDeviceId),
    view: () => buildProviderUseView(ports),
  };
}

function cell(server: Server, deviceId: string, entryKey = ANTHROPIC): string | undefined {
  const cells = (server.value(providerUseColumnKey(deviceId)) as
    { cells?: Record<string, { mode: string; via?: string[] }> } | undefined)?.cells ?? {};
  const found = cells[entryKey];
  if (!found) return undefined;
  return found.mode === 'via' ? `via ${(found.via ?? []).join(',')}` : found.mode;
}

async function pair() {
  const server = chatServer();
  const studio = computer(server, STUDIO);
  studio.start();
  await vi.advanceTimersByTimeAsync(MINUTE);
  const laptop = computer(server, LAPTOP);
  laptop.start();
  await vi.advanceTimersByTimeAsync(MINUTE);
  await studio.told(providerUseColumnKey(LAPTOP), 'providers.use.v1');
  return { server, studio, laptop };
}

describe('the table and this computer follow each other', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('applies a change made for this computer from another one, and does not write it back', async () => {
    const { server, studio, laptop } = await pair();
    expect([cell(server, STUDIO), cell(server, LAPTOP)]).toEqual(['direct', 'direct']);

    await expect(laptop.set({ deviceId: STUDIO, choice: { mode: 'off' } })).resolves.toEqual({ status: 'saved' });
    expect(cell(server, STUDIO)).toBe('off');
    const before = server.log.filter((line) => line === `POST column:${STUDIO}`).length;
    await studio.told(providerUseColumnKey(STUDIO));
    expect(studio.local.applied).toEqual([{ localId: 'anthropic', choice: { mode: 'off' } }]);
    await studio.changed(studio.local.providers);
    expect(studio.local.applied).toHaveLength(1);
    expect(server.log.filter((line) => line === `POST column:${STUDIO}`).length).toBe(before);
    expect(cell(server, STUDIO)).toBe('off');
  });

  it('records a change made here instead of undoing it', async () => {
    const { server, studio } = await pair();
    await studio.changed([builtin('anthropic', { mode: 'off' })]);
    expect([cell(server, STUDIO), studio.local.applied]).toEqual(['off', []]);
  });

  it('applies the change for this computer when it is made here in the table', async () => {
    const { server, studio } = await pair();
    await expect(studio.set({ deviceId: STUDIO, choice: { mode: 'via', via: LAPTOP } })).resolves.toEqual({ status: 'saved' });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(cell(server, STUDIO)).toBe(`via ${LAPTOP}`);
    expect(studio.local.applied).toEqual([{ localId: 'anthropic', choice: { mode: 'via', via: [LAPTOP] } }]);
  });

  it('keeps the change waiting while this computer cannot take it, and applies it once it can', async () => {
    const { server, studio, laptop } = await pair();
    studio.local.busy = true;
    await laptop.set({ deviceId: STUDIO, choice: { mode: 'off' } });
    await studio.told(providerUseColumnKey(STUDIO));
    expect([cell(server, STUDIO), studio.local.applied]).toEqual(['off', []]);
    studio.local.busy = false;
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect([cell(server, STUDIO), studio.local.applied]).toEqual(['off', [{ localId: 'anthropic', choice: { mode: 'off' } }]]);
  });
});

describe('opening this computer to the ones that use a provider through it', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens remote use when another computer starts using it through here, and closes it again when none does', async () => {
    const { studio, laptop } = await pair();
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    expect(studio.local.accessSets).toEqual([{ localId: 'anthropic', enabled: true }]);
    expect(studio.recorder.local().get(ANTHROPIC)?.autoOpened).toBe(true);
    expect(studio.view().entries.find((entry) => entry.key === ANTHROPIC)?.autoOpened).toBe(true);

    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'direct' } });
    await studio.told(providerUseColumnKey(LAPTOP));
    expect(studio.local.accessSets).toEqual([
      { localId: 'anthropic', enabled: true },
      { localId: 'anthropic', enabled: false },
    ]);
    expect(studio.recorder.local().get(ANTHROPIC)?.autoOpened).toBe(false);
  });

  it('never closes remote use that was already open', async () => {
    const { studio, laptop } = await pair();
    studio.local.access.set('anthropic', true);
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'off' } });
    await studio.told(providerUseColumnKey(LAPTOP));
    expect([studio.local.accessSets, studio.local.access.get('anthropic')]).toEqual([[], true]);
  });

  it('leaves remote use closed when it is closed by hand, until another computer newly asks for it', async () => {
    const { studio, laptop } = await pair();
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    studio.local.access.set('anthropic', false);
    await studio.changed(studio.local.providers);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(studio.local.accessSets).toEqual([{ localId: 'anthropic', enabled: true }]);
    expect(studio.recorder.local().get(ANTHROPIC)?.autoOpened).toBe(false);

    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'off' } });
    vi.setSystemTime(Date.now() + MINUTE);
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    expect(studio.local.accessSets.at(-1)).toEqual({ localId: 'anthropic', enabled: true });
  });

  it('keeps auto-opened remote use open while a share or group depends on it, then closes once clear', async () => {
    const { studio, laptop } = await pair();
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    expect(studio.local.access.get('anthropic')).toBe(true);

    studio.local.depended.add('anthropic');
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'off' } });
    await studio.told(providerUseColumnKey(LAPTOP));
    expect(studio.local.access.get('anthropic')).toBe(true);
    expect(studio.local.accessSets).toEqual([{ localId: 'anthropic', enabled: true }]);

    studio.local.depended.delete('anthropic');
    await studio.changed(studio.local.providers);
    expect(studio.local.access.get('anthropic')).toBe(false);
    expect(studio.local.accessSets).toEqual([
      { localId: 'anthropic', enabled: true },
      { localId: 'anthropic', enabled: false },
    ]);
  });

  it('waits for a reply another computer is still running here before closing what it opened', async () => {
    const { studio, laptop } = await pair();
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    studio.local.inUse.add('anthropic');
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'direct' } });
    await studio.told(providerUseColumnKey(LAPTOP));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(studio.local.access.get('anthropic')).toBe(true);

    studio.local.inUse.delete('anthropic');
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(studio.local.access.get('anthropic')).toBe(false);
  });
});

describe('changing the table by hand', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks before turning off the computer others use it through, and turns them off too once agreed', async () => {
    const { server, studio, laptop } = await pair();
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    await expect(studio.set({ deviceId: STUDIO, choice: { mode: 'off' } })).resolves.toEqual({ status: 'confirm', dependents: [LAPTOP] });
    expect(cell(server, STUDIO)).toBe('direct');
    await expect(studio.set({ deviceId: STUDIO, choice: { mode: 'off' }, alsoOff: [LAPTOP] })).resolves.toEqual({ status: 'saved' });
    expect([cell(server, STUDIO), cell(server, LAPTOP)]).toEqual(['off', 'off']);
  });

  it('refuses what cannot work', async () => {
    const { studio } = await pair();
    await expect(studio.set({ deviceId: STUDIO, choice: { mode: 'via', via: STUDIO } }))
      .resolves.toEqual({ status: 'refused', reason: 'self' });
    await expect(studio.set({ deviceId: 'nowhere', choice: { mode: 'off' } }))
      .resolves.toEqual({ status: 'refused', reason: 'unavailable' });
    await expect(studio.set({ entryKey: providerIdDigest('provider', 'missing'), deviceId: STUDIO, choice: { mode: 'off' } }))
      .resolves.toEqual({ status: 'refused', reason: 'removed' });
    await expect(setProviderUseCell({ ...studio.ports, use: { running: () => false } }, {
      entryKey: ANTHROPIC, deviceId: STUDIO, choice: { mode: 'off' },
    })).resolves.toEqual({ status: 'refused', reason: 'unavailable' });
  });

  it('shows every computer with what each one does', async () => {
    const { studio, laptop } = await pair();
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    const view = studio.view();
    expect([view.enabled, view.ready, view.selfDeviceId]).toEqual([true, true, STUDIO]);
    expect(view.devices.map((device) => [device.deviceId, device.self])).toEqual([[STUDIO, true], [LAPTOP, false]]);
    const entry = view.entries.find((item) => item.key === ANTHROPIC)!;
    expect([entry.localProviderId, entry.cells[STUDIO]?.mode, entry.cells[LAPTOP]?.mode, entry.cells[LAPTOP]?.via])
      .toEqual(['anthropic', 'direct', 'via', [STUDIO]]);
  });
});

describe('what this computer offers to another one', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('leaves a source pinned to another computer out of the table, and keeps following it for this computer and unpinned sources', async () => {
    const { laptop } = await pair();
    expect(laptop.decision('anthropic')).toEqual({ mode: 'direct' });
    expect(laptop.decision('anthropic', LAPTOP)).toEqual({ mode: 'direct' });
    expect(laptop.decision('anthropic', STUDIO)).toBeNull();
  });

  it('leaves a plugin engine pinned to another computer out of the table too', async () => {
    const { laptop } = await pair();
    const engineId = 'acp-plugin:ghost-1:harness-1';
    await laptop.changed([builtin('anthropic'), {
      localId: engineId, kind: 'plugin-engine', name: 'Engine', presence: 'here', use: { mode: 'direct' }, status: 'ready',
      plugin: { ghostId: 'ghost-1', harnessId: 'harness-1' },
    }]);
    expect(laptop.decision(engineId)).toEqual({ mode: 'direct' });
    expect(laptop.decision(engineId, STUDIO)).toBeNull();
  });

  it('hides its copy from a computer the table says uses it some other way, and from no one else', async () => {
    const { studio, laptop } = await pair();
    expect(studio.listing(LAPTOP)).toBe(false);
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    expect(studio.listing(LAPTOP)).toBe(true);
    expect(studio.listing(STUDIO)).toBe(true);
    expect(studio.listing('phone-3')).toBe(true);
    expect(studio.listing(LAPTOP, 'something-else')).toBe(true);
    expect(providerListingAllowed({ ...studio.ports, use: { running: () => false } }, LAPTOP, 'anthropic')).toBe(true);
  });

  it('tracks an unlogged builtin already in the account list and applies explicit table choices', async () => {
    const server = chatServer();
    const studio = computer(server, STUDIO);
    studio.start();
    await vi.advanceTimersByTimeAsync(MINUTE);

    const laptop = computer(server, LAPTOP);
    laptop.local.providers = [
      { localId: 'anthropic', kind: 'builtin', name: 'Anthropic', family: 'anthropic', presence: 'known', use: { mode: 'direct' }, status: 'needs-login' },
    ];
    laptop.start();
    await vi.advanceTimersByTimeAsync(MINUTE);

    const view = laptop.view();
    const entry = view.entries.find((item) => item.key === ANTHROPIC);
    expect(entry?.localProviderId).toBe('anthropic');
    expect(entry?.cells[LAPTOP]?.mode).toBe('via');
    expect(entry?.cells[LAPTOP]?.via).toEqual([STUDIO]);
    expect(laptop.decision('anthropic')).toEqual({ mode: 'via', via: STUDIO });

    await studio.told(providerUseColumnKey(LAPTOP), 'providers.use.v1');
    await expect(studio.set({ deviceId: LAPTOP, choice: { mode: 'off' } })).resolves.toEqual({ status: 'saved' });
    await laptop.told(providerUseColumnKey(LAPTOP));
    expect(laptop.local.applied).toEqual([{ localId: 'anthropic', choice: { mode: 'off' } }]);
    expect(laptop.decision('anthropic')).toEqual({ mode: 'off' });
  });
});

describe('smart routing follows the provider use table', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const modelProvider = (id: string, connected: boolean, remoteInvocationEnabled = false): ProviderView => ({
    id,
    name: id,
    source: id === 'anthropic' ? 'builtin' : 'custom',
    connected,
    agents: ['claude-code'],
    auth: { method: id === 'anthropic' ? 'oauth' : 'apiKey', authenticated: connected },
    models: {
      'claude-code': [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', defaultEnabled: true }],
    },
    routing: {
      'claude-code': { enabled: true, upstream: 'https://example.invalid' },
    },
    ...(remoteInvocationEnabled ? { remoteInvocationEnabled: true } : {}),
  } as unknown as ProviderView);

  it('routes a local candidate through another computer when the table says via, and skips with notUsedHere when off', async () => {
    const config: ModelGroupsConfig = {
      routes: [{
        id: 'route-1',
        name: 'Smart',
        strategy: 'order',
        candidates: [
          { agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet-4-6' },
          { agentKind: 'cc', providerId: 'my-relay', model: 'claude-sonnet-4-6' },
        ],
      }],
    };
    let decision: { mode: 'direct' } | { mode: 'via'; via: string } | { mode: 'off' } | null = { mode: 'via', via: STUDIO };
    const resolver = createModelGroupResolver({
      config: () => config,
      views: async () => [modelProvider('anthropic', false), modelProvider('my-relay', true)],
      agents: () => ['claude-code'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      locations: async () => ({ locations: [{ agentDeviceId: STUDIO }] }),
      remoteViews: async () => ({ views: [modelProvider('anthropic', true, true)], stale: false }),
      providerUseFor: (providerId) => (providerId === 'anthropic' ? decision : null),
      scope: () => 's1',
      now: () => START,
    });

    const viaResult = await resolver.resolve({ selection: { type: 'route', id: 'route-1' }, dryRun: true });
    expect(viaResult.outcome).toBe('routed');
    if (viaResult.outcome === 'routed') {
      expect(viaResult.route).toMatchObject({ providerId: 'anthropic', agentDeviceId: STUDIO });
    }
    expect(config.routes[0]!.candidates[0]!.agentDeviceId).toBeUndefined();

    decision = { mode: 'off' };
    const offResult = await resolver.resolve({ selection: { type: 'route', id: 'route-1' }, dryRun: true });
    expect(offResult.outcome).toBe('routed');
    if (offResult.outcome === 'routed') {
      expect(offResult.route).toMatchObject({ providerId: 'my-relay' });
      expect(offResult.route.agentDeviceId).toBeUndefined();
      expect(offResult.trace[0]).toMatchObject({ providerId: 'anthropic', state: 'skipped', why: 'notUsedHere' });
    }
  });

  it('keeps the same-account backup on its own computer, and drops it when the provider is off here', async () => {
    const view = {
      id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], auth: { method: 'oauth' }, connected: true,
      routing: { codex: {} }, subscriptionAccountKeys: ['acct-shared'],
      models: { codex: [{ id: 'gpt-x', name: 'GPT X', group: 'gpt', sortOrder: 0, contextWindow: 200_000, efforts: ['medium'], defaultEffort: 'medium' }] },
    } as unknown as ProviderView;
    const catalog = { views: [view], agents: ['codex'] as const, remote: new Map([[STUDIO, [view]]]), available: () => true };
    const route: ModelGroupRoute = {
      id: 'route-1', name: 'Route', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-x' }],
    };
    const localKey = modelGroupCandidateKey(route.candidates[0]!);
    let decision: { mode: 'direct' } | { mode: 'via'; via: string } | { mode: 'off' } = { mode: 'direct' };
    const remoteViews = vi.fn(async () => ({ views: [view], stale: false }));
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [route] }),
      views: async () => [view],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      locations: async () => ({ locations: [{ agentDeviceId: STUDIO }] }),
      remoteViews,
      providerUseFor: () => decision,
      augmentFailoverRoute: (target, config) => augmentRouteWithSameAccountRemoteFailovers(target, catalog, config),
      scope: () => 'provider-use-backup',
      now: () => START,
    });
    recordRouteSourceFailure('provider-use-backup', { providerId: 'openai' }, 'connection', { now: START, providerWide: true });

    const backup = await resolver.resolve({ selection: { type: 'route', id: 'route-1' }, dryRun: true });
    expect(backup).toMatchObject({ outcome: 'routed', route: { providerId: 'openai', agentDeviceId: STUDIO } });

    const placed = placeModelGroupRoute({
      providerUseFor: () => decision,
      augmentFailoverRoute: (target, config) => augmentRouteWithSameAccountRemoteFailovers(target, catalog, config),
    }, route, { routes: [route] }, { table: true, backups: true });
    const direct = await resolver.candidateFacts(placed.route, undefined, { failoverCovers: placed.failoverCovers });
    expect(direct).toMatchObject([{ available: true }, { available: true, sameAccountFailoverFor: [localKey] }]);

    decision = { mode: 'off' };
    remoteViews.mockClear();
    const off = await resolver.resolve({ selection: { type: 'route', id: 'route-1' }, dryRun: true });
    expect(off).toMatchObject({ outcome: 'unavailable', trace: [{ why: 'notUsedHere' }, { why: 'notUsedHere' }] });
    expect(remoteViews).not.toHaveBeenCalled();
    resetRouteSourceCooldownsForTests();
  });
});
