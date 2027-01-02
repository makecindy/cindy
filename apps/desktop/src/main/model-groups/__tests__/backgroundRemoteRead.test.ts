import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  file: '',
  binding: null as { selection: { type: 'route'; id: string }; pickedKey: string; at: number } | null,
}));

vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));
vi.mock(import('../../ownerContext.js'), async original => ({ ...await original(), ownerScopedPath: () => state.file }));
vi.mock('../sessionBindings.js', async importOriginal => ({
  ...await importOriginal<typeof import('../sessionBindings.js')>(),
  readModelGroupBindingForDispatch: vi.fn(async () => state.binding),
  isModelGroupSessionDetachedForDispatch: vi.fn(async () => false),
}));
vi.mock('../decisionLog.js', () => ({ recordModelGroupDecision: vi.fn() }));

import { modelGroupCandidateKey } from '../../../shared/modelGroups.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { createModelGroupHandlers } from '../handlersCore.js';
import type { ModelGroupRouteNotePorts } from '../routeNote.js';
import { createModelGroupRuntime, type ModelGroupRuntimePorts } from '../runtimeCore.js';
import { readModelGroupsConfig, writeModelGroupsConfig } from '../store.js';

const PEER = 'peer-mac';
const PROVIDER = 'acp-plugin:_root__cindy-antigravity-acp:agy';
const MODEL = 'gemini-4-neon';
const ENGINE: PluginEngineView = {
  key: PROVIDER.slice('acp-plugin:'.length),
  providerId: PROVIDER,
  ghostId: 'cindy-antigravity-acp',
  harnessId: 'agy',
  name: 'Antigravity',
  availability: { state: 'available' },
  models: [{ id: MODEL, displayName: 'Gemini 4 Neon' }],
  permissionModes: [],
  defaultPermissionMode: 'ask',
  remoteUse: { supported: true, enabled: true, shareSupported: true },
};
const LOCAL_ENGINE: PluginEngineView = { ...ENGINE, key: '_ns__local__agy-acp:agy', providerId: 'acp-plugin:_ns__local__agy-acp:agy' };
const CANDIDATE = { agentKind: 'acp' as const, providerId: PROVIDER, model: MODEL, agentDeviceId: PEER };
const ROUTE = { id: 'r1', name: 'R', strategy: 'order' as const, candidates: [CANDIDATE] };
const CURRENT = { source: 'user', ...CANDIDATE };

type Remote = 'on' | 'off' | 'suspended';

function setup() {
  const remote = { listed: 'on' as Remote, actual: 'on' as Remote };
  const reads: { background: boolean; finish(): void }[] = [];
  let hold = false;
  const viewsOf = (value: Remote) => (value === 'off' ? [] : [value === 'suspended' ? { ...ENGINE, suspended: true as const } : ENGINE]);
  const remotePluginEngines = vi.fn<NonNullable<ModelGroupRuntimePorts['remotePluginEngines']>>(async (_id, capture, options) => {
    const background = options?.background === true;
    const views = viewsOf(background ? remote.listed : remote.actual);
    if (hold) await new Promise<void>(finish => { reads.push({ background, finish }); });
    capture?.(views.map(view => ({ providerId: view.providerId, name: view.name, models: [], ...(view.suspended ? { suspended: true as const } : {}) })));
    return views;
  });
  const onRemoteCatalogUpdated = vi.fn();
  const runtime = createModelGroupRuntime({
    scope: () => state.file,
    localViews: async () => [],
    pluginEngines: () => [LOCAL_ENGINE],
    localAgents: () => ['codex'],
    localSubscriptionQuota: () => null,
    harnessInstalled: async () => true,
    quotaWindows: async () => new Map(),
    runningSessions: () => [],
    locations: async () => ({ status: 'complete', locations: [{ agentDeviceId: PEER }] }),
    remotePluginEngines,
    onRemoteCatalogUpdated,
    readSession: async () => null,
    isShared: () => false,
    hasGoal: async () => false,
  });
  const handlers = createModelGroupHandlers({
    runtime: () => runtime,
    isDeviceLink: () => true,
    deviceLinkOrigin: () => 'owner',
    readSessionTarget: async () => null,
    readTaskAccount: () => undefined,
    routeNotePorts: {} as ModelGroupRouteNotePorts,
  });
  const settle = async <T>(work: Promise<T>): Promise<T> => {
    await vi.advanceTimersByTimeAsync(5_000);
    return work;
  };
  const kinds = () => remotePluginEngines.mock.calls.map(call => (call[2]?.background === true ? 'background' : 'live'));
  const listed = () => readModelGroupsConfig().sourceRoutes?.some(route => route.id === 'auto:antigravity') ?? false;
  const refreshInBackground = async () => {
    await vi.advanceTimersByTimeAsync(61_000);
    await runtime.refreshAutoModelGroupRoutes();
    await vi.advanceTimersByTimeAsync(0);
  };
  return {
    remote, reads, runtime, handlers, remotePluginEngines, onRemoteCatalogUpdated, settle, kinds, listed, refreshInBackground,
    holdReads: () => { hold = true; },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  state.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-background-')), 'model-groups.json');
  state.binding = { selection: { type: 'route', id: ROUTE.id }, pickedKey: modelGroupCandidateKey(CANDIDATE), at: 1 };
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(path.dirname(state.file), { recursive: true, force: true });
});

describe('background remote plugin reads', () => {
  it('stops making the other computer recheck its accounts while this computer is idle', async () => {
    const { runtime, settle, kinds, onRemoteCatalogUpdated } = setup();
    await settle(runtime.refreshAutoModelGroupRoutes({ waitRemote: true }));
    for (let i = 0; i < 360; i += 1) {
      await runtime.refreshAutoModelGroupRoutes();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    const idle = kinds().slice(1);
    expect(idle.length).toBeGreaterThan(45);
    expect(idle.filter(kind => kind === 'live')).toEqual([]);
    expect(onRemoteCatalogUpdated).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it('checks live on first use and after an invalidation even when nobody waits', async () => {
    const { runtime, settle, kinds } = setup();
    await settle(runtime.refreshAutoModelGroupRoutes());
    runtime.invalidateRemoteCatalogs();
    await settle(runtime.refreshAutoModelGroupRoutes());
    expect(kinds()).toEqual(['live', 'live']);
    runtime.dispose();
  });

  it('asks for source status only when reading live, so background reads can reuse an unchanged reply', async () => {
    const { runtime, settle, kinds, remotePluginEngines, refreshInBackground } = setup();
    await settle(runtime.refreshAutoModelGroupRoutes({ waitRemote: true }));
    await refreshInBackground();
    await settle(runtime.refreshAutoModelGroupRoutes({ waitRemote: true }));
    expect(kinds()).toEqual(['live', 'background', 'live']);
    expect(remotePluginEngines.mock.calls.map(([, capture]) => capture)).toEqual([expect.any(Function), undefined, expect.any(Function)]);
    runtime.dispose();
  });

  it('checks live when settings open right after a background read, then reuses that check', async () => {
    const { runtime, handlers, remote, settle, kinds, listed, refreshInBackground } = setup();
    writeModelGroupsConfig({ routes: [ROUTE] });
    await settle(runtime.refreshAutoModelGroupRoutes({ waitRemote: true }));
    remote.actual = 'off';
    await refreshInBackground();
    expect(listed()).toBe(true);
    expect(kinds()).toEqual(['live', 'background']);
    await settle(handlers.readForSettings());
    expect(kinds()).toEqual(['live', 'background', 'live']);
    expect(listed()).toBe(false);
    await settle(handlers.readForSettings());
    expect(kinds()).toHaveLength(3);
    runtime.dispose();
  });

  it.each([
    { listed: 'on', actual: 'suspended', disabled: true },
    { listed: 'suspended', actual: 'on', disabled: false },
  ] as const)('decides whether a bound source is off from a live check ($listed listed, $actual in fact)', async ({ listed, actual, disabled }) => {
    const { runtime, remote, settle, kinds, refreshInBackground } = setup();
    writeModelGroupsConfig({ routes: [ROUTE] });
    await settle(runtime.refreshAutoModelGroupRoutes({ waitRemote: true }));
    Object.assign(remote, { listed, actual });
    await refreshInBackground();
    expect(kinds()).toEqual(['live', 'background']);
    await expect(settle(runtime.isBoundSourceDisabled('task', CURRENT))).resolves.toBe(disabled);
    expect(kinds()).toEqual(['live', 'background', 'live']);
    runtime.dispose();
  });

  it('does not send to, or fall back to, a source that only the background list still offers', async () => {
    const { runtime, remote, settle, kinds, listed, refreshInBackground } = setup();
    writeModelGroupsConfig({ routes: [ROUTE] });
    await settle(runtime.refreshAutoModelGroupRoutes({ waitRemote: true }));
    await expect(settle(runtime.pickModelGroupRoute(ROUTE.id, { dryRun: true }))).resolves.toMatchObject({ route: CANDIDATE });
    remote.actual = 'off';
    await refreshInBackground();
    expect(listed()).toBe(true);
    const before = kinds().length;
    await expect(settle(runtime.pickModelGroupRoute(ROUTE.id, { dryRun: true }))).resolves.toBeNull();
    expect(kinds().slice(before)).not.toContain('background');
    runtime.dispose();
  });

  it('does not let a waiting reader join a background read, and drops the late background result', async () => {
    const { runtime, handlers, remote, reads, settle, kinds, listed, holdReads, onRemoteCatalogUpdated } = setup();
    await settle(runtime.refreshAutoModelGroupRoutes({ waitRemote: true }));
    remote.actual = 'off';
    holdReads();
    await vi.advanceTimersByTimeAsync(61_000);
    await handlers.get({ includeSourceRoutes: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(reads.map(read => read.background)).toEqual([true]);

    let waited = false;
    const waiting = runtime.refreshAutoModelGroupRoutes({ waitRemote: true, forceRemote: true }).then(() => { waited = true; });
    const alsoWaiting = runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    void runtime.refreshAutoModelGroupRoutes();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads.map(read => read.background)).toEqual([true, false]);
    reads[0].finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(waited).toBe(false);
    expect(listed()).toBe(true);
    expect(onRemoteCatalogUpdated).not.toHaveBeenCalled();

    reads[1].finish();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([waiting, alsoWaiting]);
    expect(listed()).toBe(false);
    expect(onRemoteCatalogUpdated).toHaveBeenCalledTimes(1);
    expect(kinds()).toEqual(['live', 'background', 'live']);
    runtime.dispose();
  });

  it('keeps the live result when the replaced background read finishes last', async () => {
    const { runtime, remote, reads, settle, listed, holdReads } = setup();
    await settle(runtime.refreshAutoModelGroupRoutes({ waitRemote: true }));
    remote.actual = 'off';
    holdReads();
    await vi.advanceTimersByTimeAsync(61_000);
    await runtime.refreshAutoModelGroupRoutes();
    await vi.advanceTimersByTimeAsync(0);
    const waiting = runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    await vi.advanceTimersByTimeAsync(0);
    reads[1].finish();
    await waiting;
    expect(listed()).toBe(false);
    reads[0].finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(listed()).toBe(false);
    runtime.dispose();
  });
});
