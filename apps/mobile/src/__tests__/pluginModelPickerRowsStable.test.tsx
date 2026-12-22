// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const model = (id: string) => ({ id, name: id.toUpperCase(), contextWindow: 500_000, efforts: [], defaultEffort: null });
const PROVIDERS: any[] = [
  {
    id: 'builtin-a', name: 'Builtin A', source: 'builtin', agents: ['claude-code', 'codex'],
    auth: { method: 'apiKey' }, connected: true, routing: { 'claude-code': {}, codex: {} },
    models: { 'claude-code': [model('a1'), model('a2')], codex: [model('a1'), model('a2')] },
  },
  {
    id: 'builtin-b', name: 'Builtin B', source: 'builtin', agents: ['codex'],
    auth: { method: 'apiKey' }, connected: true, routing: { codex: {} },
    models: { codex: [model('b1'), model('b2')] },
  },
];
const EMPTY_MAP = new Map();
const QUOTAS = { quotas: {}, pluginEngineQuotas: {}, now: 0, quotaOf: () => undefined, poolsReady: true, balancePoolOf: () => undefined };
const PREFS = { ready: true, favoritesReady: true, value: { favorites: [], engines: {} }, save: () => {} };
const TRANSLATION = { t: (key: string) => key, i18n: { language: 'en' } };

const engine = (key: string) => ({
  key, providerId: `acp-plugin:${key}`, name: key,
  availability: { state: 'available' },
  models: [{ id: 'acp-m1', displayName: 'ACP M1', efforts: ['low', 'high'] }],
  permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask',
});
const modelGroupsPayload = (sources: { providerId: string }[]) => ({
  routes: [{ id: 'g1', name: 'Workhorse', strategy: 'priority', candidates: [{ agentKind: 'codex', providerId: 'builtin-a', model: 'a1' }] }],
  sourceRoutes: [{ id: 'auto:a', name: 'Auto A', sources }],
  expandedRoutes: [{
    id: 'auto:a:a1', name: 'A1 merged', parent: { id: 'auto:a', name: 'Auto A', model: 'a1' },
    candidates: [{ agentKind: 'codex', providerId: 'builtin-a', model: 'a1' }, { agentKind: 'codex', providerId: 'builtin-b', model: 'b1' }],
  }],
});

const h = vi.hoisted(() => ({
  view: null as any,
  viewCalls: 0,
  pickerProps: [] as any[],
  resolveConfigCalls: 0,
  withSourceRouteCalls: 0,
  answer: vi.fn(async () => ({ handled: true, accepted: true })),
  invoke: vi.fn(async () => []),
  engines: [] as any[],
  modelGroups: null as any,
  maker: {
    getCapabilities: vi.fn(async () => ({ hasFastMode: true, availableModels: [], effortLevels: [], permissionModes: [], planModeSupported: false })),
    listPluginEngines: vi.fn(async (): Promise<any[]> => []),
    refreshPluginEngines: vi.fn(async () => {}),
    listModelGroups: vi.fn(async (): Promise<any> => null),
  },
}));

vi.mock('@/session/useMobileMixedBalances', () => ({ useMobileMixedBalances: () => EMPTY_MAP }));
vi.mock('react-native', () => ({ Platform: { OS: 'android' }, Alert: { alert: vi.fn() } }));
vi.mock('react-i18next', () => ({ useTranslation: () => TRANSLATION }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'rows-stable-uuid' }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => {} },
}));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ accountKey: 'owner', accountId: 'owner', generation: 1 }),
  isMobileAuthOwnerCurrent: () => true,
  subscribeMobileAuthOwner: () => () => {},
  subscribeMobileAuthOwnerSafe: () => () => {},
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke }) }));
vi.mock('@/device-link/useDeviceProviders', () => ({
  useDeviceProviders: () => ({ ready: true, providers: PROVIDERS, modelVisibilityOverrides: undefined, loading: false, unsupported: false }),
}));
vi.mock('@/device-link/useMobileMakerTransport', () => ({ useMobileMakerTransport: () => h.maker }));
vi.mock('@/session/useRemoteAgentCatalogs', () => ({ useRemoteAgentCatalogs: () => [] }));
vi.mock('@/session/ModelPickerSheet', async () => {
  const { UnifiedModelPickerSheet } = await import('@/session/UnifiedModelPickerSheet');
  return {
    ModelPickerSheet: (props: any) => {
      h.pickerProps.push(props);
      return createElement(UnifiedModelPickerSheet, props);
    },
  };
});
vi.mock('@/session/UnifiedModelPickerView', () => ({
  UnifiedModelPickerView: (props: any) => { h.viewCalls += 1; h.view = props; return null; },
}));
vi.mock('@/session/useRemoteMobileFavorites', () => ({
  useRemoteMobileFavorites: () => ({ ready: true, items: [], save: async () => {} }),
}));
vi.mock('@/session/useMobileModelQuotas', () => ({ useMobileModelQuotas: () => QUOTAS }));
vi.mock('@/session/mobileModelPreferences', () => ({ useMobileModelPreferences: () => PREFS }));
vi.mock('@/session/draftModelMemory', () => ({ useDraftModelMemoryVersion: () => 0 }));
vi.mock('@/session/sessionModelMirror', () => ({ useSessionModelMirrorVersion: () => 0 }));
vi.mock('@/session/modelPickerRows', () => ({ budgetRowDisabled: () => false, presentPickerPrice: () => null }));
vi.mock('@/session/sourceRouteProviders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/session/sourceRouteProviders')>();
  return {
    ...actual,
    withMobileSourceRoutePluginEngines: (...args: Parameters<typeof actual.withMobileSourceRoutePluginEngines>) => {
      h.withSourceRouteCalls += 1;
      return actual.withMobileSourceRoutePluginEngines(...args);
    },
  };
});
vi.mock('@/session/unifiedMobileModels', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/session/unifiedMobileModels')>();
  return {
    ...actual,
    resolveMobileModelConfig: (...args: Parameters<typeof actual.resolveMobileModelConfig>) => {
      h.resolveConfigCalls += 1;
      return actual.resolveMobileModelConfig(...args);
    },
  };
});

import { PluginModelPicker } from '@/plugins/PluginModelPicker';
import { loadPluginEngines } from '@/session/pluginEngines';
import { markHostModelGroupsStale, refreshObservedHostModelGroups, resetHostModelGroupsCacheForTests } from '@/session/hostModelGroups';
import { clearPluginEngineCache } from '@/session/pluginEngines';
import type { PluginModelPickerRequest } from '@cindy/device-link';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;

const rowsOf = (props: any): any[] => (props?.groups ?? []).flatMap((group: any) => group.rows);
const lastUnified = () => h.pickerProps[h.pickerProps.length - 1].unified;
const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) {
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  }
};
const request = (initial?: PluginModelPickerRequest['initial']): PluginModelPickerRequest => ({
  requestId: 'request', ghostId: 'plugin', ghostName: 'Plugin', expiresAt: Date.now() + 90_000, initial,
});

beforeEach(() => {
  clearPluginEngineCache();
  resetHostModelGroupsCacheForTests();
  h.view = null; h.viewCalls = 0; h.pickerProps = []; h.resolveConfigCalls = 0; h.withSourceRouteCalls = 0;
  h.answer.mockClear();
  h.engines = [engine('demo:acp')];
  h.modelGroups = modelGroupsPayload([{ providerId: 'builtin-a' }, { providerId: 'builtin-b' }]);
  h.maker.listPluginEngines.mockReset().mockImplementation(async () => h.engines);
  h.maker.listModelGroups.mockReset().mockImplementation(async () => h.modelGroups);
  h.maker.getCapabilities.mockClear();
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

const mount = async (props: { request: PluginModelPickerRequest; onAnswer: any }) => {
  await act(async () => root.render(createElement(PluginModelPicker, { ...props, deviceId: 'host' })));
  await settle();
};

it.each([
  ['no model group selected', undefined],
  ['a model group selected', { agentKind: 'codex' as const, providerId: 'builtin-a', model: 'a1', effort: 'high', fastMode: false, modelGroup: 'g1' }],
])('keeps every row and the groups when the host re-renders with unchanged inputs (%s)', async (_case, initial) => {
  const props = { request: request(initial), onAnswer: h.answer };
  await mount(props);
  const viewCalls = h.viewCalls;
  await settle();
  expect(h.viewCalls).toBe(viewCalls);
  expect(rowsOf(h.view).length).toBeGreaterThan(0);
  expect(lastUnified().modelGroups.rows.some((row: any) => row.selected)).toBe(initial?.modelGroup === 'g1');
  const groups = h.view.groups;
  const rows = rowsOf(h.view);
  const resolveCalls = h.resolveConfigCalls;
  const sourceRouteCalls = h.withSourceRouteCalls;

  await mount(props);
  await mount(props);

  expect(h.view.groups).toBe(groups);
  const rowsAfter = rowsOf(h.view);
  expect(rowsAfter).toHaveLength(rows.length);
  rows.forEach((row, index) => expect(rowsAfter[index]).toBe(row));
  expect(h.resolveConfigCalls).toBe(resolveCalls);
  expect(h.withSourceRouteCalls).toBe(sourceRouteCalls);
});

it('rebuilds the rows when the plugin engine list changes', async () => {
  await mount({ request: request(), onAnswer: h.answer });
  const groups = h.view.groups;
  const resolveCalls = h.resolveConfigCalls;
  const engineRows = () => h.view.pluginEngines.groups.flatMap((group: any) => group.rows.map((row: any) => row.providerId));
  expect(engineRows()).toEqual(['acp-plugin:demo:acp']);

  h.engines = [engine('demo:acp'), engine('peer:acp')];
  await act(async () => { await loadPluginEngines('host', h.maker as any); });
  await settle();

  expect(h.view.groups).not.toBe(groups);
  expect(h.resolveConfigCalls).toBeGreaterThan(resolveCalls);
  expect(engineRows()).toEqual(['acp-plugin:demo:acp', 'acp-plugin:peer:acp']);
});

it('rebuilds the rows when a source route changes', async () => {
  await mount({ request: request(), onAnswer: h.answer });
  const groups = h.view.groups;
  const modelGroups = lastUnified().modelGroups;
  const resolveCalls = h.resolveConfigCalls;

  h.modelGroups = modelGroupsPayload([{ providerId: 'builtin-b' }]);
  markHostModelGroupsStale('host');
  await act(async () => { await refreshObservedHostModelGroups('host', () => true); });
  await settle();

  expect(lastUnified().modelGroups).not.toBe(modelGroups);
  expect(h.view.groups).not.toBe(groups);
  expect(h.resolveConfigCalls).toBeGreaterThan(resolveCalls);
});

it('answers through the latest onAnswer after the parent passes a new closure, without rebuilding rows', async () => {
  h.modelGroups = modelGroupsPayload([{ providerId: 'builtin-a' }]);
  const first = vi.fn(async () => ({ handled: true, accepted: true }));
  const latest = vi.fn(async () => ({ handled: true, accepted: true }));
  await mount({ request: request(), onAnswer: first });
  const groups = h.view.groups;
  const resolveCalls = h.resolveConfigCalls;

  await mount({ request: request(), onAnswer: latest });

  expect(h.view.groups).toBe(groups);
  expect(h.resolveConfigCalls).toBe(resolveCalls);
  const row = rowsOf(h.view).find((item: any) => item.entry.providerId === 'builtin-b' && !item.favorite);
  expect(row).toBeDefined();
  await act(async () => { await h.view.onSelect(row); });
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledExactlyOnceWith({
    agentKind: row.config.agent === 'claude-code' ? 'cc' : row.config.agent,
    providerId: row.config.providerId,
    model: row.config.modelId,
    effort: row.config.effort ?? '',
    fastMode: row.config.fast,
  });
});
