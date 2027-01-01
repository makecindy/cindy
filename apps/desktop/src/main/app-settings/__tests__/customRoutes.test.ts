import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ProviderView } from '@cindy/model-providers';
import { afterEach, describe, expect, it, vi } from 'vitest';

const paths = vi.hoisted(() => ({ file: '' }));
vi.mock('../../maker-host/logger-adapter.js', () => {
  const noop = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() };
  return {
    desktopMakerLogger: { child: () => noop },
    createMakerLogger: () => noop,
  };
});
vi.mock('../../ownerContext.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../ownerContext.js')>();
  return { ...actual, ownerScopedPath: () => paths.file };
});

import { modelGroupSourceKey } from '../../../shared/modelGroups.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { readModelGroupsConfig, readStoredModelGroupsConfig, setModelGroupSourceCatalog, writeModelGroupsConfig } from '../../model-groups/store.js';
import { configureModelSettingsActions, manageAppModels } from '../models.js';

afterEach(() => {
  if (paths.file) fs.rmSync(path.dirname(paths.file), { recursive: true, force: true });
});

describe('manageAppModels customRoutes', () => {
  it('allows reading existing routes but refuses writes when their catalog cannot refresh', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'app-models-routes-')), 'model-groups.json');
    writeModelGroupsConfig({ routes: [{ id: 'worker', name: 'Worker', strategy: 'expiring', candidates: [] }] });
    const broadcastChanged = vi.fn();
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      list: async () => ({ providers: [] }),
      broadcastChanged,
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
    const sources = { refresh: async () => { throw new Error('catalog offline'); } };
    await expect(manageAppModels({ operation: 'customRoutes', change: { action: 'list' } }, async () => {}, undefined, undefined, sources))
      .resolves.toMatchObject({ routes: [{ id: 'worker' }] });
    await expect(manageAppModels({ operation: 'customRoutes', change: { action: 'create', name: 'New' } }, async () => {}, undefined, undefined, sources))
      .resolves.toMatchObject({ ok: false, errorCode: 'ROUTE_CATALOG_UNAVAILABLE' });
    expect(readModelGroupsConfig().routes.map(route => route.id)).toEqual(['worker']);
    expect(broadcastChanged).not.toHaveBeenCalled();
  });

  it('lists custom routes, updates and clears route note, broadcasts change, and rejects missing routeId', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'app-models-routes-')), 'model-groups.json');
    writeModelGroupsConfig({
      routes: [
        {
          id: 'worker',
          name: '苦工',
          strategy: 'expiring',
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4-mini' }],
        },
      ],
    });

    const broadcastChanged = vi.fn();
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      list: async () => ({
        providers: [
          {
            id: 'openai',
            name: 'OpenAI',
            connected: true,
            models: { codex: [{ id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', disabled: false }] },
          },
        ] as unknown as ProviderView[],
        defaultProviderId: 'openai',
      }),
      broadcastChanged,
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);

    const listed = await manageAppModels(
      { operation: 'customRoutes', change: { action: 'list' } },
      async () => {},
    );
    expect(listed).toMatchObject({
      scope: 'local',
      routes: [{ id: 'worker', name: '苦工', models: ['GPT-5.4 Mini'], available: true }],
    });

    const updated = await manageAppModels(
      { operation: 'customRoutes', change: { action: 'setNote', routeId: 'worker', note: '  批量改写与日常杂活\x00  ' } },
      async () => {},
    );
    expect(updated).toMatchObject({
      scope: 'local',
      updated: true,
      route: { id: 'worker', name: '苦工', note: '批量改写与日常杂活' },
    });
    expect(readModelGroupsConfig().routes[0]?.note).toBe('批量改写与日常杂活');
    expect(broadcastChanged).toHaveBeenCalledTimes(1);

    const cleared = await manageAppModels(
      { operation: 'customRoutes', change: { action: 'setNote', routeId: 'worker', note: null } },
      async () => {},
    );
    expect(cleared).toMatchObject({ scope: 'local', updated: true });
    expect(readModelGroupsConfig().routes[0]?.note).toBeUndefined();
    expect(broadcastChanged).toHaveBeenCalledTimes(2);

    const missing = await manageAppModels(
      { operation: 'customRoutes', change: { action: 'setNote', routeId: 'nope', note: 'x' } },
      async () => {},
    );
    expect(missing).toMatchObject({ ok: false, errorCode: 'ROUTE_NOT_FOUND' });
    expect(broadcastChanged).toHaveBeenCalledTimes(2);
  });

  it('shows and keeps an existing source that may spend credits when its list is saved again', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'app-models-routes-')), 'model-groups.json');
    writeModelGroupsConfig({ routes: [{ id: 'worker', name: 'Worker', strategy: 'order',
      candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4-mini', allowCredits: true }] }] });
    configureModelSettingsActions({ owner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      list: async () => ({ providers: [] }), broadcastChanged: vi.fn() } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
    const read = await manageAppModels({ operation: 'customRoutes', change: { action: 'get', routeId: 'worker' } }, async () => {});
    expect(JSON.stringify(read)).toContain('"allowCredits":true');
    await manageAppModels({ operation: 'customRoutes', change: { action: 'update', routeId: 'worker',
      candidates: [{ agent: 'codex', providerId: 'openai', model: 'gpt-5.4-mini', weight: 2 }] } }, async () => {});
    expect(readModelGroupsConfig().routes[0]!.candidates[0]).toMatchObject({ allowCredits: true, weight: 2 });
  });

  it('preserves both route notes when two tasks save concurrently', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'app-models-routes-')), 'model-groups.json');
    writeModelGroupsConfig({ routes: [
      { id: 'worker', name: '苦工', strategy: 'expiring', candidates: [] },
      { id: 'expert', name: '专家', strategy: 'expiring', candidates: [] },
    ] });
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      list: async () => ({ providers: [] }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);

    const save = (routeId: string, note: string) => manageAppModels(
      { operation: 'customRoutes', change: { action: 'setNote', routeId, note } },
      async () => {},
    );
    const receipts = await Promise.all([save('worker', '批量改写'), save('expert', '排障')]);
    expect(receipts).toMatchObject([{ updated: true }, { updated: true }]);
    expect(readModelGroupsConfig().routes).toMatchObject([
      { id: 'worker', note: '批量改写' },
      { id: 'expert', note: '排障' },
    ]);
  });
});

describe('manageAppModels customRoutes editing', () => {
  const openai = (id: string, name: string, models = [{ id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' }]) => ({
    id, name, connected: true, agents: ['codex'], routing: { codex: {} }, logoKind: 'openai', models: { codex: models },
  }) as unknown as ProviderView;
  const engine = {
    key: 'ghost-a:harness', providerId: 'acp-plugin:ghost-a:harness', ghostId: 'ghost-a', harnessId: 'harness', name: 'Engine',
    availability: { state: 'available' }, models: [{ id: 'm1', displayName: 'M1', efforts: [] }],
  } as unknown as PluginEngineView;
  let providers: ProviderView[] = [];
  const broadcastChanged = vi.fn();
  const setup = () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'app-models-routes-')), 'model-groups.json');
    providers = [openai('openai', 'OpenAI'), openai('openai-work', 'OpenAI Work')];
    broadcastChanged.mockReset();
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
      list: async () => ({ providers }),
      broadcastChanged,
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
  };
  const refresh = vi.fn(async () => {});
  const call = (change: Record<string, unknown>, sources: Parameters<typeof manageAppModels>[4] = { refresh, pluginEngines: () => [engine] }) =>
    manageAppModels({ operation: 'customRoutes', change } as Parameters<typeof manageAppModels>[0], async () => {}, undefined, undefined, sources) as Promise<Record<string, any>>;
  const stored = () => readModelGroupsConfig().routes.filter((route) => !route.parent);

  it('only adds hosted plugin routes with a usable local provider and a catalog model', async () => {
    setup();
    const sources = { refresh, pluginEngines: () => [{ ...engine, hostModelRouting: { protocols: ['openai-responses' as const] } }] };
    const create = (id: string, agentDeviceId?: string) => call({
      action: 'create', name: 'Hosted', candidates: [{ agent: 'acp', providerId: engine.providerId + '@' + id, model: 'gpt-5.4-mini', agentDeviceId }],
    }, sources);
    providers.push({ ...openai('custom:connected', 'Connected'), source: 'user' });
    for (const id of ['custom:deleted', 'openai']) {
      expect(await create(id)).toMatchObject({ ok: false, errorCode: 'MODEL_NOT_AVAILABLE' });
    }
    expect(await create('custom:connected', 'mac-2')).toMatchObject({ ok: false, errorCode: 'MODEL_NOT_AVAILABLE' });
    expect(stored()).toHaveLength(0);
    expect(await create('custom:connected')).toMatchObject({ created: true, route: { available: true } });
    expect(broadcastChanged).toHaveBeenCalledTimes(1);
  });

  it('creates a route with the settings defaults and rejects sources the settings page could not add', async () => {
    setup();
    const created = await call({ action: 'create', name: '  苦工  ', candidates: [{ agent: 'codex', providerId: 'openai', model: 'gpt-5.4-mini' }] });
    expect(refresh).toHaveBeenCalled();
    expect(created).toMatchObject({ scope: 'local', created: true, route: { name: '苦工', models: ['GPT-5.4 Mini'], strategy: 'expiring', effort: 'medium', available: true } });
    expect(created.detail).toMatchObject({ autoSwitch: true, candidates: [{ agent: 'codex', providerId: 'openai', model: 'gpt-5.4-mini' }], exceptions: [] });
    expect(stored()).toEqual([expect.objectContaining({ id: created.route.id, name: '苦工', strategy: 'expiring', effort: 'medium',
      candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4-mini' }] })]);
    expect(broadcastChanged).toHaveBeenCalledTimes(1);

    const rejected = await Promise.all([
      call({ action: 'create', name: 'x', candidates: [{ agent: 'codex', providerId: 'openai', model: 'not-in-catalog' }] }),
      call({ action: 'create', name: 'x', candidates: [{ agent: 'claude-code', providerId: 'openai', model: 'gpt-5.4-mini' }] }),
      call({ action: 'create', name: 'x', candidates: [
        { agent: 'codex', providerId: 'openai', model: 'gpt-5.4-mini' }, { agent: 'codex', providerId: 'openai', model: 'gpt-5.4-mini', off: true },
      ] }),
      call({ action: 'create', name: 'x', candidates: [{ agent: 'codex', providerId: 'openai', model: 'gpt-5.4-mini', accountId: 'acct-1' }] }),
      call({ action: 'create', name: 'x', candidates: [{ agent: 'acp', providerId: 'acp-plugin:ghost-a:harness', model: 'm1' }] }, { refresh }),
      call({ action: 'create', name: 'x', candidates: [{ mergedRouteId: 'src:missing' }] }),
      call({ action: 'create', name: 'x', exceptions: [{ type: 'hours', from: 23, to: 8, routeId: 'nope' }] }),
    ]);
    expect(rejected.map((item) => item.errorCode)).toEqual([
      'MODEL_NOT_AVAILABLE', 'MODEL_NOT_AVAILABLE', 'DUPLICATE_SOURCE', 'ACCOUNT_NOT_SUPPORTED', 'PLUGIN_ENGINES_UNAVAILABLE',
      'MERGED_ROUTE_NOT_FOUND', 'EXCEPTION_TARGET_INVALID',
    ]);
    expect(rejected.every((item) => item.ok === false && typeof item.message === 'string')).toBe(true);
    expect(stored()).toHaveLength(1);
    expect(broadcastChanged).toHaveBeenCalledTimes(1);

    const remote = await call({ action: 'create', name: '远端', strategy: 'order', effort: 'high', autoSwitch: false, candidates: [
      { agent: 'codex', providerId: 'openai', model: 'gpt-remote-only', agentDeviceId: 'mac-2' },
      { agent: 'acp', providerId: 'acp-plugin:ghost-a:harness', model: 'm1', effort: 'low' },
    ] });
    expect(remote).toMatchObject({ created: true, detail: { strategy: 'order', effort: 'high', autoSwitch: false } });
    expect(stored()[1]).toMatchObject({ autoSwitch: false, candidates: [
      { agentKind: 'codex', model: 'gpt-remote-only', agentDeviceId: 'mac-2' }, { agentKind: 'acp', model: 'm1', effort: 'low' },
    ] });

    writeModelGroupsConfig({ routes: Array.from({ length: 32 }, (_, index) => ({ id: `r${index}`, name: `r${index}`, strategy: 'expiring' as const, candidates: [] })) });
    expect(await call({ action: 'create', name: 'full' })).toMatchObject({ ok: false, errorCode: 'ROUTE_LIMIT_REACHED' });
  });

  it('updates, keeps sources that became unavailable, validates exceptions and deletes like the settings page', async () => {
    setup();
    writeModelGroupsConfig({ routes: [
      { id: 'worker', name: '苦工', strategy: 'expiring', candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4-mini' }] },
      { id: 'night', name: '夜间', strategy: 'expiring', candidates: [] },
    ] });
    expect(await call({ action: 'update', routeId: 'worker' })).toMatchObject({ ok: false, errorCode: 'NOTHING_TO_UPDATE' });
    expect(await call({ action: 'update', routeId: 'nope', name: 'x' })).toMatchObject({ ok: false, errorCode: 'ROUTE_NOT_FOUND' });

    providers = [openai('openai', 'OpenAI', [{ id: 'gpt-5.5', name: 'GPT-5.5' }])];
    const updated = await call({
      action: 'update', routeId: 'worker', name: '杂活', note: '批量改写', strategy: 'weighted', effort: 'xhigh', autoSwitch: false,
      candidates: [
        { agent: 'codex', providerId: 'openai', model: 'gpt-5.5', weight: 3, tier: 'secondary' },
        { agent: 'codex', providerId: 'openai', model: 'gpt-5.4-mini', off: true, effort: 'low' },
      ],
      exceptions: [{ type: 'image' }, { type: 'hours', from: 23, to: 8, days: [5, 1, 1], routeId: 'night' }],
    });
    expect(updated).toMatchObject({ updated: true, route: { id: 'worker', name: '杂活', note: '批量改写', strategy: 'weighted' } });
    expect(updated.detail.candidates[1]).toMatchObject({ model: 'gpt-5.4-mini', off: true, available: false });
    expect(stored()[0]).toEqual({
      id: 'worker', name: '杂活', note: '批量改写', strategy: 'weighted', effort: 'xhigh', autoSwitch: false,
      candidates: [
        { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', weight: 3, tier: 'secondary' },
        { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4-mini', off: true, effort: 'low' },
      ],
      exceptions: [{ when: { type: 'image' }, use: 'vision' }, { when: { type: 'hours', from: 23, to: 8, days: [1, 5] }, use: { type: 'route', routeId: 'night' } }],
    });

    const invalid = await Promise.all([
      call({ action: 'update', routeId: 'worker', exceptions: [{ type: 'image' }, { type: 'image' }] }),
      call({ action: 'update', routeId: 'worker', exceptions: [{ type: 'hours', from: 3, to: 9, routeId: 'worker' }] }),
      call({ action: 'update', routeId: 'worker', exceptions: [{ type: 'hours', from: 9, to: 9, routeId: 'night' }] }),
    ]);
    expect(invalid.map((item) => item.errorCode)).toEqual(['DUPLICATE_EXCEPTION', 'EXCEPTION_TARGET_INVALID', 'INVALID_EXCEPTION']);

    await call({ action: 'update', routeId: 'worker', autoSwitch: true, note: null, exceptions: [] });
    expect(stored()[0]).not.toHaveProperty('autoSwitch');
    expect(stored()[0]).not.toHaveProperty('note');
    expect(stored()[0]).not.toHaveProperty('exceptions');

    await call({ action: 'update', routeId: 'worker', exceptions: [{ type: 'hours', from: 23, to: 8, routeId: 'night' }] });
    const deleted = await call({ action: 'delete', routeId: 'night' });
    expect(deleted).toMatchObject({ deleted: true, routeId: 'night', removedTimeExceptions: 1 });
    expect(stored().map((route) => route.id)).toEqual(['worker']);
    expect(stored()[0]).not.toHaveProperty('exceptions');
    expect(await call({ action: 'delete', routeId: 'night' })).toMatchObject({ ok: false, errorCode: 'ROUTE_NOT_FOUND' });
  });

  it('edits automatic and user merged provider routes within the settings page limits', async () => {
    setup();
    setModelGroupSourceCatalog({ views: providers, agents: ['codex'], available: () => true });
    const listed = await call({ action: 'list' });
    const auto = listed.mergedRoutes?.find((route: { auto: boolean }) => route.auto);
    expect(auto).toMatchObject({ auto: true, sources: 2 });
    const detail = (await call({ action: 'get', routeId: auto.id })).route;
    expect(detail).toMatchObject({ kind: 'merged', auto: true, sources: [{ providerId: 'openai' }, { providerId: 'openai-work' }] });
    const child = detail.models[0];
    expect(child.mergedRouteId).toMatch(/^src:/);

    const created = await call({ action: 'create', name: '合并引用', candidates: [{ mergedRouteId: child.mergedRouteId, tier: 'fallback' }] });
    expect(stored()[0]?.candidates).toEqual([expect.objectContaining({ merged: { id: auto.id, model: expect.any(String) }, tier: 'fallback' })]);
    const roundTrip = (await call({ action: 'get', routeId: created.route.id })).route.candidates;
    expect(roundTrip).toEqual([expect.objectContaining({ mergedRouteId: child.mergedRouteId, mergedSource: { routeId: auto.id, model: expect.any(String) } })]);
    const { mergedRouteId: _child, name: _name, ...keep } = roundTrip[0];
    void _child; void _name;
    expect(await call({ action: 'update', routeId: created.route.id, candidates: [{ ...keep, tier: 'primary' }] })).toMatchObject({ updated: true });
    expect(stored()[0]?.candidates).toEqual([expect.objectContaining({ merged: { id: auto.id, model: expect.any(String) }, tier: 'primary' })]);

    const autoErrors = await Promise.all([
      call({ action: 'updateMerged', routeId: auto.id, sources: [{ providerId: 'openai' }] }),
      call({ action: 'updateMerged', routeId: auto.id, sources: [{ providerId: 'openai' }, { providerId: 'openai-work' }, { providerId: 'other' }] }),
      call({ action: 'deleteMerged', routeId: auto.id }),
    ]);
    expect(autoErrors.map((item) => item.errorCode)).toEqual(['MEMBERS_FIXED', 'MEMBERS_FIXED', 'NOT_EDITABLE']);

    const renamedAuto = await call({ action: 'updateMerged', routeId: auto.id, name: '主力 OpenAI (2)' });
    expect(renamedAuto).toMatchObject({ updated: true, route: { id: auto.id, name: '主力 OpenAI (2)', auto: true, customName: true } });
    expect(readModelGroupsConfig().autoName).toEqual({ [auto.id]: '主力 OpenAI (2)' });
    const resetAuto = await call({ action: 'updateMerged', routeId: auto.id, name: null });
    expect(resetAuto).toMatchObject({ updated: true, route: { id: auto.id, name: auto.name, auto: true } });
    expect(resetAuto.route.customName).toBeUndefined();
    expect(readModelGroupsConfig().autoName).toBeUndefined();

    const reordered = await call({ action: 'updateMerged', routeId: auto.id, strategy: 'weighted', autoSwitch: false,
      sources: [{ providerId: 'openai-work', weight: 5 }, { providerId: 'openai', off: true }] });
    expect(reordered).toMatchObject({ updated: true, route: { strategy: 'weighted', autoSwitch: false,
      sources: [{ providerId: 'openai-work', weight: 5 }, { providerId: 'openai', off: true }] } });
    expect(readModelGroupsConfig()).toMatchObject({
      autoStrategy: { [auto.id]: 'weighted' }, autoSwitchOff: [auto.id],
      autoSources: { [auto.id]: [{ providerId: 'openai-work', weight: 5 }, { providerId: 'openai', off: true }] },
    });

    expect(await call({ action: 'updateMerged', routeId: auto.id, hidden: true })).toMatchObject({ updated: true, route: { hidden: true } });
    expect(readModelGroupsConfig().hiddenAuto).toEqual([auto.id]);
    expect(await call({ action: 'updateMerged', routeId: auto.id, strategy: 'order' })).toMatchObject({ ok: false, errorCode: 'ROUTE_HIDDEN' });
    expect(await call({ action: 'updateMerged', routeId: auto.id, hidden: false, strategy: 'order' })).toMatchObject({ updated: true, route: { strategy: 'order' } });
    expect(readModelGroupsConfig().hiddenAuto ?? []).toEqual([]);

    providers.push({ ...openai('openai-pool', 'Pool'), subscriptionAccountPool: 'openai' } as ProviderView);
    const mine = await call({ action: 'createMerged', name: '我的合并', sources: [{ providerId: 'openai' }] });
    expect(mine).toMatchObject({ created: true, route: { kind: 'merged', auto: false, name: '我的合并', strategy: 'expiring' } });
    const memberErrors = await Promise.all([
      call({ action: 'updateMerged', routeId: mine.route.id, sources: [{ providerId: 'openai-pool' }] }),
      call({ action: 'updateMerged', routeId: mine.route.id, sources: [{ providerId: 'missing' }] }),
      call({ action: 'updateMerged', routeId: mine.route.id, sources: [{ providerId: 'openai', accountId: 'acct-1' }] }),
      call({ action: 'updateMerged', routeId: mine.route.id, hidden: true }),
      call({ action: 'updateMerged', routeId: mine.route.id, name: null }),
    ]);
    expect(memberErrors.map((item) => item.errorCode)).toEqual(['MEMBER_NEEDS_SETTINGS', 'SOURCE_NOT_AVAILABLE', 'MEMBER_NEEDS_SETTINGS', 'NOT_EDITABLE', 'INVALID_INPUT']);
    expect(await call({ action: 'updateMerged', routeId: mine.route.id, name: '新名字',
      sources: [{ providerId: 'openai-work', tier: 'secondary' }, { providerId: 'relay', agentDeviceId: 'mac-2' }] })).toMatchObject({ updated: true });
    expect(readModelGroupsConfig().sourceRoutes?.find((route) => route.id === mine.route.id)).toMatchObject({
      name: '新名字', sources: [{ providerId: 'openai-work', tier: 'secondary' }, { providerId: 'relay', agentDeviceId: 'mac-2' }],
    });
    expect(await call({ action: 'deleteMerged', routeId: mine.route.id })).toMatchObject({ deleted: true });
    expect(readModelGroupsConfig().sourceRoutes?.some((route) => route.id === mine.route.id)).toBe(false);
  });

  it('keeps row preferences on rename and clears them when replacing merged members', async () => {
    setup();
    const a = { providerId: 'openai', accountId: 'acct-a' };
    const b = { providerId: 'openai', accountId: 'acct-b' };
    const route = { id: 'pool-route', name: 'Pool', strategy: 'order' as const, sources: [{ providerId: 'openai' }],
      accountSettings: [{ ...b, off: true }], sourceOrder: [b, a].map(modelGroupSourceKey) };
    writeModelGroupsConfig({ routes: [], sourceRoutes: [route] });
    setModelGroupSourceCatalog({ views: providers, agents: ['codex'], available: () => true,
      localAccounts: new Map([['openai', [a, b].map(source => ({ id: source.accountId, label: source.accountId }))]]) });
    const update = { action: 'updateMerged' as const, routeId: route.id };
    expect(await call({ ...update, name: 'Renamed' })).toMatchObject({ updated: true });
    expect(readModelGroupsConfig().sourceRoutes![0]!.sources).toEqual([{ ...b, off: true }, a]);
    expect(await call({ ...update, sources: [a, b] })).toMatchObject({ updated: true });
    expect(readStoredModelGroupsConfig().sourceRoutes![0]).toEqual({ id: route.id, name: 'Renamed', strategy: 'order', sources: [a, b] });
    expect(readModelGroupsConfig().sourceRoutes![0]!.sources).toEqual([a, b]);
  });

  it('keeps a whole-provider member stored when editing other routes while one of its accounts is paused', async () => {
    setup();
    writeModelGroupsConfig({
      routes: [{ id: 'worker', name: '苦工', strategy: 'expiring', candidates: [] }],
      sourceRoutes: [{ id: 'pool-route', name: '订阅池', strategy: 'expiring', sources: [{ providerId: 'openai' }] }],
    });
    const catalog = (paused: boolean) => setModelGroupSourceCatalog({
      views: providers, agents: ['codex'], available: () => true,
      localAccounts: new Map([['openai', [{ id: 'acct-a', label: 'A' }, { id: 'acct-b', label: 'B', paused }]]]),
    });
    catalog(true);

    expect(await call({ action: 'update', routeId: 'worker', name: '杂活' })).toMatchObject({ updated: true });
    expect(await call({ action: 'createMerged', name: '另一条', sources: [{ providerId: 'openai-work' }] })).toMatchObject({ created: true });

    catalog(false);
    const members = readModelGroupsConfig().sourceRoutes?.find((route) => route.id === 'pool-route')?.sources;
    expect(members?.map((source) => source.accountId)).toEqual(['acct-a', 'acct-b']);
  });
});
