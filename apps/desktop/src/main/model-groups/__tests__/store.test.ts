import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

const paths = vi.hoisted(() => ({ file: '' }));

vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));
vi.mock(import('../../ownerContext.js'), async original => ({ ...await original(), ownerScopedPath: () => paths.file }));

import {
  MODEL_GROUP_SOURCE_PREFERENCE_LIMIT,
  MODEL_GROUP_EXPANDED_PREFIX,
  MODEL_GROUP_LIMITS,
  modelGroupAutoSwitchOn,
  modelGroupSourceKey,
  type ModelGroupSource,
  modelGroupsConfigForRemote,
  normalizeModelGroupsConfig,
  sanitizeModelGroupNote,
  type ModelGroupRoute,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import {
  invalidateMenubarRemoteCatalog,
  onMenubarRouteConfigChanged,
  readMenubarRouteConfig,
  registerMenubarRouteCatalogRefresh,
} from '../../menubar/routeConfig.js';
import { botModelGroupsSignature } from '../botRoutes.js';
import { createModelGroupRuntime, type ModelGroupRuntime } from '../runtimeCore.js';
import { createModelGroupHandlers } from '../handlersCore.js';
import type { ModelGroupRouteNotePorts } from '../routeNote.js';
import {
  commitModelGroupsConfig,
  hasModelGroup,
  inspectModelGroupsRevision,
  inspectStoredModelGroups,
  onModelGroupsStoredChanged,
  readModelGroupsConfig,
  readModelGroupsConfigForSelected,
  readStoredModelGroupsConfig,
  replaceStoredModelGroups,
  setModelGroupSourceCatalog,
  writeModelGroupsConfig,
} from '../store.js';

const ROUTE = { id: 'r1', name: 'R', strategy: 'order' as const, candidates: [{ agentKind: 'codex' as const, providerId: 'a', model: 'gpt' }] };

const providerView = (id: string, modelId: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  source: 'builtin',
  agents: ['codex'],
  auth: { method: 'api-key' },
  connected: true,
  routing: { codex: {} },
  models: { codex: [{ id: modelId, name: modelId, contextWindow: 200_000, efforts: ['low', 'medium', 'high'] }] },
  ...extra,
}) as unknown as ProviderView;

const REMOTE_AGY = (providerId: string): PluginEngineView => ({
  key: providerId.slice('acp-plugin:'.length),
  providerId,
  ghostId: 'cindy-antigravity-acp',
  harnessId: 'agy',
  name: 'Antigravity',
  availability: { state: 'available' },
  models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
  permissionModes: [],
  defaultPermissionMode: 'ask',
  remoteUse: { supported: true, enabled: true, shareSupported: true },
});

afterEach(() => {
  if (paths.file) fs.rmSync(path.dirname(paths.file), { recursive: true, force: true });
});

describe('model groups store', () => {
  it('keeps the saved groups when a save without a revision was prepared while the file could not be read', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    writeModelGroupsConfig({ routes: [ROUTE] });
    fs.appendFileSync(paths.file, '\n');
    const original = fs.statSync as (...args: unknown[]) => unknown;
    const spy = vi.spyOn(fs, 'statSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (target === paths.file) throw Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' });
      return original(target, ...rest);
    }) as never);
    expect(readStoredModelGroupsConfig().routes).toEqual([]);
    spy.mockRestore();

    expect(() => writeModelGroupsConfig({ routes: [{ ...ROUTE, id: 'r2' }] })).toThrow(/refusing to replace/);
    expect(hasModelGroup('r1')).toBe(true);
    writeModelGroupsConfig({ routes: [...readStoredModelGroupsConfig().routes, { ...ROUTE, id: 'r2' }] });
    expect([hasModelGroup('r1'), hasModelGroup('r2')]).toEqual([true, true]);
  });

  it('distinguishes an existing group from a deleted group without resolving its fallback model', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    writeModelGroupsConfig({ routes: [ROUTE] });
    expect(hasModelGroup('r1')).toBe(true);
    expect(hasModelGroup('missing')).toBe(false);
    writeModelGroupsConfig({ routes: [] });
    expect(hasModelGroup('r1')).toBe(false);
  });

  it('replaces the whole saved setup only while it is still the one that was read', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const empty = inspectStoredModelGroups()!;
    expect(empty.config.routes).toEqual([]);
    writeModelGroupsConfig({ routes: [ROUTE], autoName: { 'auto:openai': 'Mine' }, hiddenAuto: ['auto:xai'] });
    const changed = vi.fn();
    const off = onModelGroupsStoredChanged(changed);
    const next = { routes: [{ ...ROUTE, id: 'r2', name: 'From the account' }] };
    expect(await replaceStoredModelGroups(next, { expectedRevision: empty.revision, assertCurrent: () => {} })).toBe('conflict');
    expect(changed).not.toHaveBeenCalled();
    const current = inspectStoredModelGroups()!;
    expect(current.config.autoName).toEqual({ 'auto:openai': 'Mine' });
    await expect(replaceStoredModelGroups(next, { expectedRevision: current.revision, assertCurrent: () => { throw new Error('signed out'); } })).rejects.toThrow('signed out');
    expect(readStoredModelGroupsConfig().routes[0]?.id).toBe('r1');
    expect(await replaceStoredModelGroups(next, { expectedRevision: current.revision, assertCurrent: () => {} })).toBe('saved');
    off();
    expect(changed).toHaveBeenCalledTimes(1);
    const saved = readStoredModelGroupsConfig();
    expect(saved.routes.map((route) => route.name)).toEqual(['From the account']);
    expect([saved.autoName, saved.hiddenAuto]).toEqual([undefined, undefined]);
    fs.writeFileSync(paths.file, '{ broken');
    expect(inspectStoredModelGroups()).toBeNull();
  });

  it('tells a setup that was cleared on purpose from a file that is gone', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    writeModelGroupsConfig({ routes: [] });
    expect(inspectStoredModelGroups()).toMatchObject({ missing: true });
    expect(fs.existsSync(paths.file)).toBe(false);
    writeModelGroupsConfig({ routes: [ROUTE] });
    expect(inspectStoredModelGroups()).toMatchObject({ missing: false });
    writeModelGroupsConfig({ routes: [] });
    const cleared = inspectStoredModelGroups()!;
    expect([cleared.config.routes, cleared.missing]).toEqual([[], false]);
    expect(await replaceStoredModelGroups({ routes: [ROUTE] }, { expectedRevision: cleared.revision, assertCurrent: () => {} })).toBe('saved');
    const saved = inspectStoredModelGroups()!;
    expect(await replaceStoredModelGroups({ routes: [] }, { expectedRevision: saved.revision, assertCurrent: () => {} })).toBe('saved');
    expect(inspectStoredModelGroups()).toMatchObject({ missing: false });
    fs.unlinkSync(paths.file);
    expect(inspectStoredModelGroups()).toMatchObject({ missing: true });
  });

  it('reloads newly discovered local models after model catalog invalidation', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    let modelId = 'gpt-old';
    const localViews = vi.fn(async () => [
      providerView('openai', modelId),
      providerView('byok-openai', modelId, { source: 'organization', logoKind: 'openai-spectrum' }),
    ]);
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
      scope: () => paths.file,
      localViews,
      localAgents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => 100_000,
    });

    await runtime.refreshAutoModelGroupRoutes();
    expect(readModelGroupsConfig().sourceRoutes?.some((route) => route.id === 'auto:openai')).toBe(true);
    expect(readModelGroupsConfig().routes.some((route) => route.parent?.id === 'auto:openai' && route.parent.model === 'gpt-old')).toBe(true);

    modelId = 'gpt-new';
    runtime.invalidateLocalCatalog();
    await runtime.refreshAutoModelGroupRoutes();
    expect(readModelGroupsConfig().routes.some((route) => route.parent?.id === 'auto:openai' && route.parent.model === 'gpt-new')).toBe(true);
    expect(localViews).toHaveBeenCalledTimes(2);

    localViews.mockRejectedValueOnce(new Error('catalog unavailable'));
    runtime.invalidateLocalCatalog();
    await expect(runtime.refreshAutoModelGroupRoutes()).resolves.toBeUndefined();
    expect(readModelGroupsConfig().routes.some((route) => route.parent?.model === 'gpt-new')).toBe(true);
    await expect(runtime.refreshAutoModelGroupRoutes({ requireLocalCatalog: true })).rejects.toThrow('MODEL_GROUP_LOCAL_CATALOG_UNAVAILABLE');
    expect(localViews).toHaveBeenCalledTimes(3);

    runtime.invalidateLocalCatalog();
    await expect(runtime.refreshAutoModelGroupRoutes({ requireLocalCatalog: true })).resolves.toBeUndefined();
  });

  it('refreshes again when invalidated while local accounts are warming', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    let modelId = 'gpt-old';
    let warmCall = 0;
    let releaseWarm: (() => void) | undefined;
    let markWarmStarted: (() => void) | undefined;
    const warmStarted = new Promise<void>((resolve) => { markWarmStarted = resolve; });
    const localViews = vi.fn(async () => [
      providerView('openai', modelId),
      providerView('byok-openai', modelId, { source: 'organization', logoKind: 'openai-spectrum' }),
    ]);
    const warmLocalAccounts = vi.fn(async () => {
      if (warmCall++ > 0) return;
      markWarmStarted?.();
      await new Promise<void>((resolve) => { releaseWarm = resolve; });
    });
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
      scope: () => paths.file,
      localViews,
      warmLocalAccounts,
      localAgents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => 100_000,
    });

    const firstRefresh = runtime.refreshAutoModelGroupRoutes();
    await warmStarted;
    expect(localViews).toHaveBeenCalledTimes(1);

    modelId = 'gpt-new';
    runtime.invalidateLocalCatalog();
    releaseWarm?.();
    await firstRefresh;

    expect(localViews).toHaveBeenCalledTimes(2);
    expect(readModelGroupsConfig().routes.some((route) => route.parent?.id === 'auto:openai' && route.parent.model === 'gpt-new')).toBe(true);
  });

  it('keeps one mode\'s auto switch off once the user turns it off, and clears it when turned back on', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const save = (change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => writeModelGroupsConfig(change(readModelGroupsConfig()));
    const editRoute = (patch: (r: ModelGroupRoute) => ModelGroupRoute) => save((latest) => ({ ...latest, routes: latest.routes.map(patch) }));
    save(() => ({ routes: [ROUTE, { ...ROUTE, id: 'r2' }] }));
    expect(readModelGroupsConfig().routes.map(modelGroupAutoSwitchOn)).toEqual([true, true]);
    editRoute((r) => (r.id === 'r1' ? { ...r, autoSwitch: false } : r));
    expect(readModelGroupsConfig().routes.map(modelGroupAutoSwitchOn)).toEqual([false, true]);
    editRoute((r) => (r.id === 'r1' ? { ...r, name: 'R2' } : r));
    expect(readModelGroupsConfig().routes[0]).toMatchObject({ name: 'R2', autoSwitch: false });
    editRoute(({ autoSwitch: _was, ...rest }) => rest);
    expect(readModelGroupsConfig().routes.map(modelGroupAutoSwitchOn)).toEqual([true, true]);
    expect(JSON.stringify(JSON.parse(fs.readFileSync(paths.file, 'utf8')))).not.toContain('autoSwitch');
  });

  it('commits a remote smart routing save only against the revision it was read at', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const pool = { id: 'pool', name: 'Pool', strategy: 'order' as const, sources: [{ providerId: 'fixture' }] };
    writeModelGroupsConfig({ routes: [ROUTE], sourceRoutes: [pool], autoName: { 'auto:codex': 'Daily' } });
    const read = inspectModelGroupsRevision()!;
    const renamed = { ...pool, name: 'Team pool' };
    const saved = await commitModelGroupsConfig({ routes: [], sourceRoutes: [renamed] }, ['autoName'],
      [{ id: pool.id, change: 'metadata' }], { expectedRevision: read, assertCurrent: () => {} });
    expect(saved.config.routes.filter((route) => !route.parent)).toEqual([]);
    expect(readStoredModelGroupsConfig()).toMatchObject({ routes: [], sourceRoutes: [renamed], autoName: { 'auto:codex': 'Daily' } });
    expect(saved.revision).toBe(inspectModelGroupsRevision());
    expect(saved.revision).not.toBe(read);

    const onDisk = fs.readFileSync(paths.file, 'utf8');
    await expect(commitModelGroupsConfig({ routes: [ROUTE] }, [], undefined, { expectedRevision: read, assertCurrent: () => {} }))
      .rejects.toThrow(/^\[REVISION_CONFLICT\]/);
    await expect(commitModelGroupsConfig({ routes: [ROUTE] }, [], undefined, {
      expectedRevision: saved.revision,
      assertCurrent: () => { throw new Error('[OWNER_CHANGED] the instance account changed'); },
    })).rejects.toThrow('[OWNER_CHANGED]');
    expect(fs.readFileSync(paths.file, 'utf8')).toBe(onDisk);
  });

  it('reports a damaged smart routing file to remote settings as unreadable and leaves the file on disk', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    fs.writeFileSync(paths.file, '{"routes": [');
    const refreshAutoModelGroupRoutes = vi.fn(async () => undefined);
    const handlers = createModelGroupHandlers({
      runtime: () => ({ refreshAutoModelGroupRoutes, autoModelPriorities: async () => undefined }) as unknown as ModelGroupRuntime,
      isDeviceLink: () => true,
      deviceLinkOrigin: () => 'owner',
      readSessionTarget: async () => null,
      readTaskAccount: () => undefined,
      routeNotePorts: {} as ModelGroupRouteNotePorts,
    });
    await expect(handlers.readForSettings()).resolves.toBeNull();
    expect(fs.readFileSync(paths.file, 'utf8')).toBe('{"routes": [');
    expect(refreshAutoModelGroupRoutes).not.toHaveBeenCalled();
  });

  it('applies explicit settings member edits, creates and removals by id while keeping unedited routes', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const route = { id: 'edit', name: 'Pool', strategy: 'order' as const, sources: [{ providerId: 'fixture' }] };
    const pinned = { ...route, sources: [{ providerId: 'fixture', accountId: 'slot-a' }] };
    const removed = { ...route, id: 'remove' };
    const added = { ...pinned, id: 'new' };
    const elsewhere = { ...route, id: 'added-in-another-window' };
    writeModelGroupsConfig({ routes: [], sourceRoutes: [route, removed, elsewhere] });
    const saved = writeModelGroupsConfig({ routes: [], sourceRoutes: [added, pinned] }, [], [
      { id: removed.id, change: 'remove' },
      { id: pinned.id, change: 'members' },
      { id: added.id, change: 'members' },
    ]);
    expect(saved.sourceRoutes).toEqual([pinned, elsewhere, added]);
  });

  it.each(['openai', 'acp-plugin:fixture:pool'])('keeps %s pool membership and individual settings through reorder, pause and new accounts', (providerId) => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const whole = { providerId, weight: 5, tier: 'secondary' as const };
    const route = { id: 'pool', name: 'Pool', strategy: 'order' as const, sources: [whole] };
    const publish = (...ids: string[]) => setModelGroupSourceCatalog({
      views: [], agents: [], available: () => true,
      localAccounts: new Map([[providerId, ids.map(id => ({ id, label: id }))]]),
    });
    const read = () => readModelGroupsConfig().sourceRoutes![0]!;
    const edit = (field: 'weight' | 'tier', patch: Partial<ModelGroupSource>) => writeModelGroupsConfig({
      routes: [], sourceRoutes: [{ ...read(), sources: read().sources.map(row => row.accountId === 'a' ? { ...row, ...patch } : row) }],
    }, [], [{ id: route.id, change: 'setting', key: modelGroupSourceKey({ providerId, accountId: 'a' }), field }]);
    writeModelGroupsConfig({ routes: [], sourceRoutes: [route] });
    publish('a', 'b');
    edit('weight', { weight: undefined });
    edit('tier', { tier: 'fallback' });
    writeModelGroupsConfig({ routes: [], sourceRoutes: [{ ...read(), sources: [...read().sources].reverse() }] },
      [], [{ id: route.id, change: 'order' }]);
    expect(readStoredModelGroupsConfig().sourceRoutes![0]!.sources).toEqual([whole]);
    publish('a');
    expect(read().sources).toEqual([{ providerId, accountId: 'a', weight: 1, tier: 'fallback' }]);
    publish('a', 'b', 'c');
    expect(read().sources).toEqual([
      { ...whole, accountId: 'b' }, { providerId, accountId: 'a', weight: 1, tier: 'fallback' }, { ...whole, accountId: 'c' },
    ]);
    writeModelGroupsConfig({ routes: [], sourceRoutes: [{ ...read(), sources: [] }] }, [], [{ id: route.id, change: 'members' }]);
    expect(readStoredModelGroupsConfig().sourceRoutes).toEqual([{ ...route, sources: [] }]);
  });

  it('saves a credits preference only for the edited account and route', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const source = { providerId: 'openai' };
    const route = { id: 'with-credits', name: 'Work', strategy: 'order' as const, sources: [source] };
    const other = { ...route, id: 'without-credits', name: 'Personal' };
    writeModelGroupsConfig({ routes: [], sourceRoutes: [route, other] });
    setModelGroupSourceCatalog({
      views: [providerView('openai', 'gpt')], agents: ['codex'], available: () => true,
      localAccounts: new Map([['openai', [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]]]),
    });
    const edit = (allowCredits: true | undefined) => {
      const config = readModelGroupsConfig();
      const routes = config.sourceRoutes!.map(item => item.id === route.id ? {
        ...item, sources: item.sources.map(row => row.accountId === 'a' ? { ...row, allowCredits } : row),
      } : item);
      return writeModelGroupsConfig({ ...config, sourceRoutes: routes }, [], [{
        id: route.id, change: 'setting', key: modelGroupSourceKey({ ...source, accountId: 'a' }), field: 'allowCredits',
      }]);
    };
    const result = edit(true);
    expect(readStoredModelGroupsConfig().sourceRoutes?.[0]?.accountSettings)
      .toEqual([{ ...source, accountId: 'a', allowCredits: true }]);
    expect(result.sourceRoutes?.filter(item => item.sources.some(row => row.allowCredits)).map(item => item.id)).toEqual([route.id]);
    expect(result.routes.flatMap(item => item.candidates.filter(row => row.allowCredits).map(row => row.accountId))).toEqual(['a']);
    expect(JSON.stringify(modelGroupsConfigForRemote(result, { includeSourceRoutes: true }))).not.toContain('allowCredits');
    expect(edit(undefined).sourceRoutes?.flatMap(item => item.sources.filter(row => row.allowCredits))).toEqual([]);
    expect(readStoredModelGroupsConfig().sourceRoutes?.[0]?.accountSettings).toBeUndefined();
  });

  it('saves credits opt-in for its own remote source and omits it from remote config and received shares', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const remote = { providerId: 'openai', agentDeviceId: 'studio', allowCredits: true as const };
    const share = { ...remote, agentDeviceId: 'share:demo' };
    writeModelGroupsConfig({
      routes: [{ id: 'model-route', name: 'Model', strategy: 'order',
        candidates: [remote, share].map(source => ({ ...source, agentKind: 'codex', model: 'gpt' })) }],
      sourceRoutes: [{ id: 'provider-route', name: 'Provider', strategy: 'order', sources: [remote, share] }],
      autoSources: { 'auto:openai': [remote, share] },
    });
    const stored = readStoredModelGroupsConfig();
    const expected = [true, undefined];
    expect(stored.routes[0]?.candidates.map(row => row.allowCredits)).toEqual(expected);
    expect(stored.sourceRoutes?.[0]?.sources.map(row => row.allowCredits)).toEqual(expected);
    expect(stored.autoSources?.['auto:openai']?.map(row => row.allowCredits)).toEqual(expected);
    expect(JSON.stringify(modelGroupsConfigForRemote(stored, { includeSourceRoutes: true }))).not.toContain('allowCredits');
  });

  it('keeps a reordered account behind another provider after its sibling is removed', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const pool = { providerId: 'openai' };
    const other = { providerId: 'other' };
    const route = { id: 'pool', name: 'Pool', strategy: 'order' as const, sources: [pool, other] };
    const publish = (...ids: string[]) => setModelGroupSourceCatalog({
      views: [], agents: [], available: () => true,
      localAccounts: new Map([[pool.providerId, ids.map(id => ({ id, label: id }))]]),
    });
    writeModelGroupsConfig({ routes: [], sourceRoutes: [route] });
    publish('a', 'b');
    const [a, b] = readModelGroupsConfig().sourceRoutes![0]!.sources;
    writeModelGroupsConfig({ routes: [], sourceRoutes: [{ ...route, sources: [other, b!, a!] }] },
      [], [{ id: route.id, change: 'order' }]);
    publish('b');
    expect(readModelGroupsConfig().sourceRoutes![0]!.sources).toEqual([other, b]);
    expect(readStoredModelGroupsConfig().sourceRoutes![0]!.sources).toEqual([pool, other]);
  });

  it('preserves new account order beyond the visible window and rejects stale or over-capacity row edits', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const providerId = 'openai';
    const old = Array.from({ length: MODEL_GROUP_SOURCE_PREFERENCE_LIMIT }, (_, i) => ({ providerId, accountId: `old-${i}`, off: true }));
    const route = { id: 'pool', name: 'Pool', strategy: 'order' as const, sources: [{ providerId }],
      sourceOrder: old.slice(0, MODEL_GROUP_LIMITS.candidates).map(modelGroupSourceKey), accountSettings: old };
    writeModelGroupsConfig({ routes: [], sourceRoutes: [route] });
    const publish = (...active: string[]) => setModelGroupSourceCatalog({
      views: [], agents: [], available: () => true,
      localAccounts: new Map([[providerId, ['a', 'b', 'c'].map(id => ({ id, label: id, paused: !active.includes(id) }))]]),
    });
    publish('a', 'b');
    const rows = readModelGroupsConfig().sourceRoutes![0]!.sources;
    const update = { routes: [], sourceRoutes: [{ ...route, sources: [...rows].reverse() }] };
    writeModelGroupsConfig(update, [], [{ id: route.id, change: 'order' }]);
    expect(readModelGroupsConfig().sourceRoutes![0]!.sources.map(row => row.accountId)).toEqual(['b', 'a']);
    const setting = { id: route.id, change: 'setting' as const, key: modelGroupSourceKey(rows[0]!), field: 'off' as const };
    const stop = { routes: [], sourceRoutes: [{ ...route, sources: [{ ...rows[0]!, off: true }] }] };
    expect(() => writeModelGroupsConfig(stop, [], [setting])).toThrow(/limit/);
    publish('b', 'c');
    expect(() => writeModelGroupsConfig(stop, [], [setting])).toThrow(/changed/);
    expect(() => writeModelGroupsConfig(update, [], [{ id: route.id, change: 'order' }])).toThrow(/changed/);
    expect(readStoredModelGroupsConfig().sourceRoutes![0]!.accountSettings).toEqual(old);
  });

  it('keeps the exceptions of an automatic provider route on disk', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const vision = { when: { type: 'image' as const }, use: 'vision' as const };
    writeModelGroupsConfig({ routes: [], autoExceptions: { 'auto:openai': [vision] } });
    expect(readModelGroupsConfig().autoExceptions).toEqual({ 'auto:openai': [vision] });
    expect(JSON.parse(fs.readFileSync(paths.file, 'utf8')).autoExceptions).toEqual({ 'auto:openai': [vision] });
  });

  it('keeps what the user set to show or hide on an automatic provider route on disk, also across a write that does not carry it', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const shown = { 'auto:openai': { 'gpt-5.5': false, 'gpt-6-luna': true } };
    writeModelGroupsConfig({ routes: [], autoModelShown: shown });
    expect(JSON.parse(fs.readFileSync(paths.file, 'utf8')).autoModelShown).toEqual(shown);
    writeModelGroupsConfig({ routes: [] }, ['autoModelShown']);
    expect(readModelGroupsConfig().autoModelShown).toEqual(shown);
    writeModelGroupsConfig({ routes: [], autoModelShown: {} });
    expect(readModelGroupsConfig().autoModelShown).toBeUndefined();
  });

  it('keeps companion routing stable across remote completion orders and honors saved source order', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const plugin = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const devices = ['share:a', 'share:b'];
    let slow = devices[0];
    const runtime = createModelGroupRuntime({
      scope: () => paths.file,
      localViews: async () => [],
      localAgents: () => ['codex'],
      localSubscriptionQuota: () => null,
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations: async () => ({ locations: devices.map(agentDeviceId => ({ agentDeviceId })) }),
      remoteViews: async id => {
        if (id === slow) await Promise.resolve();
        return { views: [providerView('openai', 'gpt')], stale: false };
      },
      remotePluginEngines: async () => [REMOTE_AGY(plugin)],
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
    });
    const route = { ...ROUTE, candidates: [
      { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt', merged: { id: 'auto:openai', model: 'gpt' } },
      { agentKind: 'acp' as const, providerId: plugin, model: 'gemini-4-neon', merged: { id: 'auto:antigravity', model: 'gemini-4-neon' } },
    ] };
    const signature = () => botModelGroupsSignature([
      { harness: 'codex', providerId: 'openai', model: 'gpt', effort: '', fastMode: false, modelGroup: route.id },
    ], readModelGroupsConfigForSelected());
    writeModelGroupsConfig({ routes: [route] });
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    const first = signature();
    slow = devices[1];
    runtime.invalidateRemoteCatalogs();
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    expect(signature()).toBe(first);
    for (const id of ['auto:openai', 'auto:antigravity']) {
      expect(readModelGroupsConfig().sourceRoutes?.find(r => r.id === id)?.sources.map(s => s.agentDeviceId)).toEqual(devices);
    }
    writeModelGroupsConfig({ routes: [route], autoSources: {
      'auto:antigravity': [...devices].reverse().map(agentDeviceId => ({ providerId: plugin, agentDeviceId })),
    } });
    expect(signature()).not.toBe(first);
  });

  it('retains auto:antigravity across transient remotePluginEngines failures and degraded locations, and filters share probes via favoriteSource', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    let clock = 100_000;
    let mode: 'ok' | 'plugin-fail' | 'degraded' = 'ok';
    const remoteViews = vi.fn(async () => ({ views: [], stale: false }));
    const remotePluginEngines = vi.fn(async (deviceId: string) => {
      if (mode === 'plugin-fail' && deviceId === 'share:agy-1') throw new Error('timeout');
      if (deviceId === 'share:agy-1') return [REMOTE_AGY('acp-plugin:_root__cindy-antigravity-acp:agy')];
      if (deviceId === 'peer-mac') return [REMOTE_AGY('acp-plugin:_ns__local__agy-acp:agy')];
      return [];
    });
    const locations = vi.fn(async () => ({
      status: (mode === 'degraded' ? 'degraded' : 'complete') as 'complete' | 'degraded',
      locations: [
        ...(mode === 'degraded' ? [] : [{ agentDeviceId: 'peer-mac' }]),
        { agentDeviceId: 'share:agy-1', favoriteSource: { providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy' } },
        { agentDeviceId: 'share:anthropic-1', favoriteSource: { providerId: 'anthropic' } },
      ],
    }));
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
      scope: () => paths.file,
      localViews: async () => [],
      pluginEngines: () => [],
      localAgents: () => ['codex', 'claude-code', 'pi'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations,
      remoteViews,
      remotePluginEngines,
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => clock,
    });

    const flushRemote = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    expect(readModelGroupsConfig().sourceRoutes?.map((route) => route.id)).toContain('auto:antigravity');
    expect(remoteViews).not.toHaveBeenCalledWith('share:agy-1');
    expect(remotePluginEngines).not.toHaveBeenCalledWith('share:anthropic-1');

    clock += 65_000;
    mode = 'plugin-fail';
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    await flushRemote();
    expect(locations).toHaveBeenCalledTimes(2);
    expect(remotePluginEngines).toHaveBeenCalledTimes(4);
    const afterFail = writeModelGroupsConfig({
      ...readModelGroupsConfig(),
      autoStrategy: { 'auto:antigravity': 'weighted' },
    });
    expect(afterFail.sourceRoutes?.find((route) => route.id === 'auto:antigravity')?.strategy).toBe('weighted');

    clock += 65_000;
    mode = 'degraded';
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    await flushRemote();
    expect(locations).toHaveBeenCalledTimes(3);
    expect(readModelGroupsConfig().sourceRoutes?.find((route) => route.id === 'auto:antigravity')?.strategy).toBe('weighted');
  });

  it('discovers remote catalogs after consecutive empty location reads at startup', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    let clock = 100_000;
    let ready = false;
    const locations = vi.fn(async () => ({
      status: 'complete' as const,
      locations: ready ? [
        { agentDeviceId: 'peer-mac' },
        { agentDeviceId: 'share:agy-1', favoriteSource: { providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy' } },
      ] : [],
    }));
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
      scope: () => paths.file,
      localViews: async () => [],
      pluginEngines: () => [],
      localAgents: () => ['codex', 'claude-code', 'pi'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations,
      remotePluginEngines: async (deviceId) => (
        deviceId === 'share:agy-1'
          ? [REMOTE_AGY('acp-plugin:_root__cindy-antigravity-acp:agy')]
          : [REMOTE_AGY('acp-plugin:_ns__local__agy-acp:agy')]
      ),
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => clock,
    });

    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    clock += 10_000;
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    expect(readModelGroupsConfig().sourceRoutes ?? []).toEqual([]);
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    expect(locations).toHaveBeenCalledTimes(2);

    ready = true;
    clock += 10_000;
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    expect(readModelGroupsConfig().sourceRoutes?.map((route) => route.id) ?? []).toContain('auto:antigravity');
  });

  it('replaces an in-flight shared catalog read after a burst of invalidations', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const clock = 200_000;
    let hasShare = false;
    let releaseInitialRead: () => void = () => undefined;
    const initialRead = new Promise<void>((resolve) => { releaseInitialRead = resolve; });
    const locationSnapshot = () => ({
      status: 'complete' as const,
      locations: hasShare
        ? [{ agentDeviceId: 'share:agy-1', favoriteSource: { providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy' } }]
        : [],
    });
    const firstSnapshot = locationSnapshot();
    const locations = vi.fn(async () => locationSnapshot())
      .mockImplementationOnce(async () => { await initialRead; return firstSnapshot; });
    const remotePluginEngines = vi.fn(async (deviceId: string) =>
      deviceId === 'share:agy-1' ? [REMOTE_AGY('acp-plugin:_root__cindy-antigravity-acp:agy')] : [],
    );
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
      scope: () => paths.file,
      localViews: async () => [],
      pluginEngines: () => [REMOTE_AGY('acp-plugin:_ns__local__agy-acp:agy')],
      localAgents: () => ['codex', 'claude-code', 'pi'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations,
      remotePluginEngines,
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => clock,
    });

    const firstRefresh = runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    await vi.waitFor(() => expect(locations).toHaveBeenCalledOnce());
    expect(readModelGroupsConfig().sourceRoutes ?? []).toEqual([]);

    hasShare = true;
    runtime.invalidateRemoteCatalogs();
    runtime.invalidateRemoteCatalogs();
    const secondRefresh = runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    releaseInitialRead();
    await Promise.all([firstRefresh, secondRefresh]);
    expect(locations).toHaveBeenCalledTimes(2);
    expect(readModelGroupsConfig().sourceRoutes?.map((route) => route.id) ?? []).toContain('auto:antigravity');
    expect(remotePluginEngines).toHaveBeenCalledWith('share:agy-1');
  });

  it('persists and sanitizes custom route note, strips it on merged parent routes, and forwards it remotely', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    expect(sanitizeModelGroupNote('  复杂架构\x00设计\r\n排障  ')).toBe('复杂架构设计\n排障');
    expect(sanitizeModelGroupNote('   ')).toBeUndefined();
    expect(sanitizeModelGroupNote('a'.repeat(400))?.length).toBe(MODEL_GROUP_LIMITS.note);

    const expandedId = `${MODEL_GROUP_EXPANDED_PREFIX}auto:openai:gpt`;
    const normalized = normalizeModelGroupsConfig({
      routes: [
        { ...ROUTE, id: 'expert', name: '专家', note: '  架构与评审\x07  ' },
        {
          ...ROUTE,
          id: expandedId,
          name: 'GPT',
          parent: { id: 'auto:openai', name: 'OpenAI', model: 'gpt' },
          note: '不应该保留在合并路由上',
        },
      ],
    });
    expect(normalized.routes.find((r) => r.id === 'expert')?.note).toBe('架构与评审');
    expect(normalized.routes.find((r) => r.id === expandedId)?.note).toBeUndefined();

    writeModelGroupsConfig({ routes: [{ ...ROUTE, id: 'expert', name: '专家', note: '复杂架构设计' }] });
    const reread = readModelGroupsConfig();
    expect(reread.routes[0]?.note).toBe('复杂架构设计');
    const remote = modelGroupsConfigForRemote(reread);
    expect(remote.routes[0]?.note).toBe('复杂架构设计');
  });

  it('persists the note of a converted provider route without sending it to other devices', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const route = { id: 'expert', name: '专家', strategy: 'order' as const, sources: [] };
    writeModelGroupsConfig(normalizeModelGroupsConfig({
      routes: [],
      sourceRoutes: [{ ...route, note: '  复杂架构设计\x07  ' }, { ...route, id: 'plain', note: '   ' }],
    }), [], [{ id: 'expert', change: 'members' }, { id: 'plain', change: 'members' }]);

    const stored = readStoredModelGroupsConfig();
    expect(stored.sourceRoutes?.find((item) => item.id === 'expert')?.note).toBe('复杂架构设计');
    expect(stored.sourceRoutes?.find((item) => item.id === 'plain')).not.toHaveProperty('note');
    const remote = modelGroupsConfigForRemote(stored, { includeSourceRoutes: true });
    expect(remote.sourceRoutes?.map((item) => item.id)).toEqual(['expert', 'plain']);
    expect(JSON.stringify(remote)).not.toContain('复杂架构设计');
  });

  it('waits for an in-flight refresh of a previously populated remote catalog', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    let clock = 200_000;
    const locations = vi.fn(async () => ({
      status: 'complete' as const,
      locations: [{ agentDeviceId: 'peer-mac' }],
    }));
    let release!: () => void;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const remoteViews = vi.fn(async () => ({ views: [providerView('openai', 'gpt-old')], stale: false }))
      .mockImplementationOnce(async () => ({ views: [providerView('openai', 'gpt-old')], stale: false }))
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => { release = resolve; started(); });
        return { views: [providerView('openai', 'gpt-new')], stale: false };
      });
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
      scope: () => paths.file,
      localViews: async () => [providerView('openai', 'gpt-local')],
      localAgents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations,
      remoteViews,
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => clock,
    });

    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    const models = () => readModelGroupsConfigForSelected().routes.flatMap((route) => route.candidates.map((candidate) => candidate.model));
    expect(models()).toContain('gpt-old');
    clock += 65_000;
    await runtime.refreshAutoModelGroupRoutes();
    await reading;
    const nextModels = runtime.refreshAutoModelGroupRoutes({ waitRemote: true }).then(models);
    await Promise.resolve();
    release();
    expect(await nextModels).toContain('gpt-new');
    expect(remoteViews).toHaveBeenCalledTimes(2);
  });

  it('rechecks remote sources when picking a route for application', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    writeModelGroupsConfig({
      routes: [{
        id: 'remote-pick', name: 'Remote pick', strategy: 'order',
        candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-remote', agentDeviceId: 'peer-mac' }],
      }],
    });
    let remoteReady = false;
    let remoteReads = 0;
    const locations = vi.fn(async () => ({ status: 'complete' as const, locations: [{ agentDeviceId: 'peer-mac' }] }));
    const remoteViews = vi.fn(async () => {
      remoteReads += 1;
      if (remoteReads >= 3) remoteReady = true;
      return { views: remoteReady ? [providerView('openai', 'gpt-remote')] : [], stale: false };
    });
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
      scope: () => paths.file,
      localViews: async () => [],
      localAgents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations,
      remoteViews,
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => 100_000,
    });
    const picked = await runtime.pickModelGroupRoute('remote-pick', { dryRun: false });
    expect(picked?.route).toMatchObject({ providerId: 'openai', model: 'gpt-remote', agentDeviceId: 'peer-mac' });
    expect(remoteViews.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('rebuilds menubar groups on a late remote catalog without delaying first paint or re-reading unchanged devices', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    vi.useFakeTimers();
    const openai = (key: string) => providerView('openai', 'gpt', { subscriptionAccountKeys: [key] });
    const remoteViews = vi.fn(async () => ({ views: [openai('remote')], stale: false }))
      .mockImplementationOnce(() => new Promise<never>(() => {}))
      .mockResolvedValueOnce({ views: [], stale: true });
    const runtime = createModelGroupRuntime({
      scope: () => paths.file,
      localViews: async () => [openai('local')],
      localAgents: () => ['codex'],
      localSubscriptionQuota: () => null,
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations: async () => ({ locations: [{ agentDeviceId: 'peer-mac' }] }),
      remoteViews,
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
    });
    registerMenubarRouteCatalogRefresh(runtime.refreshAutoModelGroupRoutes, runtime);
    const read = () => readMenubarRouteConfig({ remoteMaxAgeMs: 10 * 60_000 });
    const changed = vi.fn(() => readModelGroupsConfig().sourceRoutes?.find(route => route.id === 'auto:openai')?.sources);
    const unsubscribe = onMenubarRouteConfigChanged(changed);
    try {
      expect((await read()).sourceRoutes ?? []).toEqual([]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(changed).toHaveBeenCalledTimes(1);
      expect(runtime.needsRemoteCatalogRecovery('peer-mac')).toBe(true);
      await runtime.refreshAutoModelGroupRoutes();
      expect(remoteViews).toHaveBeenCalledTimes(1);
      await read();
      await vi.advanceTimersByTimeAsync(0);
      await read();
      expect(remoteViews).toHaveBeenCalledTimes(2);
      expect(changed).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await read();
      await vi.advanceTimersByTimeAsync(0);
      expect(changed).toHaveBeenCalledTimes(2);
      expect(changed).toHaveReturnedWith([
        { providerId: 'openai' }, { providerId: 'openai', agentDeviceId: 'peer-mac' },
      ]);
      await read();
      expect(remoteViews).toHaveBeenCalledTimes(3);
      expect(runtime.needsRemoteCatalogRecovery('peer-mac')).toBe(false);
      expect(runtime.needsRemoteCatalogRecovery('another-mac')).toBe(true);
      expect(runtime.needsRemoteCatalogRecovery(null)).toBe(false);
      invalidateMenubarRemoteCatalog();
      await read();
      await vi.advanceTimersByTimeAsync(0);
      expect(remoteViews).toHaveBeenCalledTimes(4);
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      registerMenubarRouteCatalogRefresh(async () => undefined);
      runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('lets a display-only refresh draw from an older remote catalog while routing keeps the shared TTL', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    let clock = 300_000;
    const remoteViews = vi.fn(async () => ({ views: [providerView('openai', 'gpt')], stale: false }));
    const remotePluginEngines = vi.fn(async () => [] as PluginEngineView[]);
    let localFails = false;
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
      scope: () => paths.file,
      localViews: async () => { if (localFails) throw new Error('local catalog unavailable'); return []; },
      localAgents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations: async () => ({ status: 'complete' as const, locations: [{ agentDeviceId: 'peer-mac' }] }),
      remoteViews,
      remotePluginEngines,
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => clock,
    });
    const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    expect(remoteViews).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 27; i++) {
      clock += 20_000;
      await runtime.refreshAutoModelGroupRoutes({ remoteMaxAgeMs: 10 * 60_000 });
      await settle();
    }
    expect(remoteViews).toHaveBeenCalledTimes(1);
    expect(remotePluginEngines).toHaveBeenCalledTimes(1);
    await runtime.refreshAutoModelGroupRoutes();
    await settle();
    expect(remoteViews).toHaveBeenCalledTimes(2);
    clock += 30_000;
    await runtime.refreshAutoModelGroupRoutes({ remoteMaxAgeMs: 1_000 });
    await settle();
    expect(remoteViews).toHaveBeenCalledTimes(2);
    clock += 10 * 60_000;
    await runtime.refreshAutoModelGroupRoutes({ remoteMaxAgeMs: 10 * 60_000 });
    await settle();
    expect(remoteViews).toHaveBeenCalledTimes(3);
    localFails = true;
    clock += 10 * 60_000;
    await runtime.refreshAutoModelGroupRoutes({ remoteMaxAgeMs: 10 * 60_000 });
    await settle();
    await runtime.refreshAutoModelGroupRoutes();
    await settle();
    await expect(runtime.refreshAutoModelGroupRoutes({ requireLocalCatalog: true })).rejects.toThrow('MODEL_GROUP_LOCAL_CATALOG_UNAVAILABLE');
    await settle();
    expect(remoteViews).toHaveBeenCalledTimes(3);
  });

  it('serves cached remote catalogs immediately on model-groups:get after TTL expiry while refreshing in the background, and still waits on cold start or scope change', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-swr-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-swr-b-'));
    paths.file = path.join(dirA, 'model-groups.json');
    let clock = 100_000;
    let releaseSlowPeer: (() => void) | null = null;
    const releasePeer = () => {
      const fn = releaseSlowPeer;
      releaseSlowPeer = null;
      fn?.();
    };
    let slowNextRead = false;
    let peerHasEngine = true;
    const onRemoteCatalogUpdated = vi.fn();
    const remotePluginEngines = vi.fn(async (deviceId: string) => {
      if (slowNextRead) {
        await new Promise<void>((resolve) => { releaseSlowPeer = resolve; });
      }
      return deviceId === 'peer-mac' && peerHasEngine ? [REMOTE_AGY('acp-plugin:_root__cindy-antigravity-acp:agy')] : [];
    });
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
      scope: () => paths.file,
      localViews: async () => [],
      pluginEngines: () => [REMOTE_AGY('acp-plugin:_ns__local__agy-acp:agy')],
      localAgents: () => ['codex', 'claude-code', 'pi'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations: async () => ({ status: 'complete', locations: [{ agentDeviceId: 'peer-mac' }] }),
      remoteViews: async () => ({ views: [], stale: false }),
      remotePluginEngines,
      onRemoteCatalogUpdated,
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => clock,
    });
    const handlers = createModelGroupHandlers({
      runtime: () => runtime,
      isDeviceLink: () => true,
      deviceLinkOrigin: () => 'owner',
      readSessionTarget: async () => null,
      readTaskAccount: () => undefined,
      routeNotePorts: {} as ModelGroupRouteNotePorts,
    });
    try {
      const cold = await handlers.get({ includeSourceRoutes: true });
      expect(cold.sourceRoutes?.map((route) => route.id)).toContain('auto:antigravity');
      expect(remotePluginEngines).toHaveBeenCalledTimes(1);
      expect(onRemoteCatalogUpdated).not.toHaveBeenCalled();

      clock += 65_000;
      slowNextRead = true;
      const warmUnchanged = await handlers.get({ includeSourceRoutes: true });
      expect(warmUnchanged.sourceRoutes?.map((route) => route.id)).toContain('auto:antigravity');
      await vi.waitFor(() => expect(remotePluginEngines).toHaveBeenCalledTimes(2));
      expect(releaseSlowPeer).not.toBeNull();
      releasePeer();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(onRemoteCatalogUpdated).not.toHaveBeenCalled();

      clock += 65_000;
      peerHasEngine = false;
      const warmRemoved = await handlers.get({ includeSourceRoutes: true });
      expect(warmRemoved.sourceRoutes?.map((route) => route.id)).toContain('auto:antigravity');
      await vi.waitFor(() => expect(remotePluginEngines).toHaveBeenCalledTimes(3));
      releasePeer();
      await vi.waitFor(() => expect(onRemoteCatalogUpdated).toHaveBeenCalledTimes(1));
      const rereadRemoved = await handlers.get({ includeSourceRoutes: true });
      expect(rereadRemoved.sourceRoutes?.map((route) => route.id) ?? []).not.toContain('auto:antigravity');
      expect(remotePluginEngines).toHaveBeenCalledTimes(3);

      clock += 65_000;
      peerHasEngine = true;
      const warmAdded = await handlers.get({ includeSourceRoutes: true });
      expect(warmAdded.sourceRoutes?.map((route) => route.id) ?? []).not.toContain('auto:antigravity');
      await vi.waitFor(() => expect(remotePluginEngines).toHaveBeenCalledTimes(4));
      releasePeer();
      await vi.waitFor(() => expect(onRemoteCatalogUpdated).toHaveBeenCalledTimes(2));
      const rereadAdded = await handlers.get({ includeSourceRoutes: true });
      expect(rereadAdded.sourceRoutes?.map((route) => route.id)).toContain('auto:antigravity');

      peerHasEngine = false;
      runtime.invalidateRemoteCatalogs();
      void runtime.refreshAutoModelGroupRoutes();
      await vi.waitFor(() => expect(remotePluginEngines).toHaveBeenCalledTimes(5));
      const joinedStale = await handlers.get({ includeSourceRoutes: true });
      expect(joinedStale.sourceRoutes?.map((route) => route.id)).toContain('auto:antigravity');
      runtime.invalidateRemoteCatalogs();
      releasePeer();
      await vi.waitFor(() => expect(remotePluginEngines).toHaveBeenCalledTimes(6));
      releasePeer();
      await vi.waitFor(() => expect(onRemoteCatalogUpdated).toHaveBeenCalledTimes(3));
      const rereadAfterInvalidate = await handlers.get({ includeSourceRoutes: true });
      expect(rereadAfterInvalidate.sourceRoutes?.map((route) => route.id) ?? []).not.toContain('auto:antigravity');

      peerHasEngine = true;
      paths.file = path.join(dirB, 'model-groups.json');
      let scopeBSettled = false;
      const scopeBRead = handlers.get({ includeSourceRoutes: true }).then((result) => {
        scopeBSettled = true;
        return result;
      });
      await vi.waitFor(() => expect(remotePluginEngines).toHaveBeenCalledTimes(7));
      expect(scopeBSettled).toBe(false);
      releasePeer();
      const scopeBResult = await scopeBRead;
      expect(scopeBResult.sourceRoutes?.map((route) => route.id)).toContain('auto:antigravity');
      expect(onRemoteCatalogUpdated).toHaveBeenCalledTimes(3);
    } finally {
      releasePeer();
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  it('persists, preserves via keep, normalizes, and clears autoName overrides', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-model-groups-autoname-'));
    paths.file = path.join(dir, 'model-groups.json');
    try {
      const saved = writeModelGroupsConfig(normalizeModelGroupsConfig({
        routes: [ROUTE],
        autoName: { 'auto:openai': '  主力 OpenAI  ', 'manual:bad': 'ignored', 'auto:empty': '   ' },
      }));
      expect(saved.autoName).toEqual({ 'auto:openai': '主力 OpenAI' });
      expect(readModelGroupsConfig().autoName).toEqual({ 'auto:openai': '主力 OpenAI' });

      const kept = writeModelGroupsConfig({ routes: [ROUTE] }, ['autoName']);
      expect(kept.autoName).toEqual({ 'auto:openai': '主力 OpenAI' });

      const cleared = writeModelGroupsConfig({ routes: [ROUTE], autoName: {} });
      expect(cleared.autoName).toBeUndefined();
      expect(readModelGroupsConfig().autoName).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists, preserves via keep, normalizes, and clears autoEffort', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-model-groups-effort-'));
    paths.file = path.join(dir, 'model-groups.json');
    try {
      const saved = writeModelGroupsConfig(normalizeModelGroupsConfig({
        routes: [ROUTE],
        autoEffort: { 'auto:anthropic': 'max', 'auto:ultra': 'ultra', 'auto:empty': '', 'manual:bad': 'high' },
      }));
      expect(saved.autoEffort).toEqual({ 'auto:anthropic': 'max' });
      expect(readModelGroupsConfig().autoEffort).toEqual({ 'auto:anthropic': 'max' });

      const kept = writeModelGroupsConfig({ routes: [ROUTE] }, ['autoEffort']);
      expect(kept.autoEffort).toEqual({ 'auto:anthropic': 'max' });

      const cleared = writeModelGroupsConfig({ routes: [ROUTE], autoEffort: {} });
      expect(cleared.autoEffort).toBeUndefined();
      expect(readModelGroupsConfig().autoEffort).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists, preserves via keep, normalizes, and clears reservePercent and autoReservePercent', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-model-groups-reserve-'));
    paths.file = path.join(dir, 'model-groups.json');
    try {
      const saved = writeModelGroupsConfig(normalizeModelGroupsConfig({
        routes: [{ ...ROUTE, reservePercent: 10 }],
        sourceRoutes: [{ id: 'sr-1', name: 'Claude Pool', strategy: 'order', reservePercent: 20, sources: [{ providerId: 'anthropic' }] }],
        autoReservePercent: { 'auto:anthropic': 15, 'auto:zero': 0, 'auto:over': 100, 'auto:float': 12.5, 'manual:bad': 10 },
      }));
      expect(saved.routes[0]?.reservePercent).toBe(10);
      expect(saved.sourceRoutes?.[0]?.reservePercent).toBe(20);
      expect(saved.autoReservePercent).toEqual({ 'auto:anthropic': 15 });
      expect(readModelGroupsConfig().autoReservePercent).toEqual({ 'auto:anthropic': 15 });

      const kept = writeModelGroupsConfig({ routes: [{ ...ROUTE, reservePercent: 10 }] }, ['autoReservePercent']);
      expect(kept.autoReservePercent).toEqual({ 'auto:anthropic': 15 });

      const cleared = writeModelGroupsConfig({ routes: [ROUTE], autoReservePercent: {} });
      expect(cleared.routes[0]?.reservePercent).toBeUndefined();
      expect(cleared.autoReservePercent).toBeUndefined();
      expect(readModelGroupsConfig().autoReservePercent).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
