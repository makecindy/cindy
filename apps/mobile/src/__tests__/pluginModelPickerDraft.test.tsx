// @vitest-environment jsdom
/**
 * Regression: plugin picks lost nonselected effort/Fast and wrote persistent
 * engine/favorite preferences even when cancelled. Mount the production plugin,
 * shared selector and preference hook; only native view/transport are replaced.
 * Minimal inputs: edit an ordinary row, edit the initial selection, cancel edits.
 * Observable results are the full host reply and zero persistent writes. Tier: unit.
 * Existing native-view tests replace ModelPickerSheet; unifiedMobilePicker tests
 * replace the preferences hook. This file needs both real layers in one environment.
 * Standalone wall time: 2.24s (2026-10-28).
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PluginModelPicker } from '@/plugins/PluginModelPicker';
import { clearPluginEngineCache, type MobilePluginEngine } from '@/session/pluginEngines';
import type { PluginModelPickerRequest } from '@cindy/device-link';

const state = vi.hoisted(() => ({
  view: null as any,
  invoke: vi.fn(),
  remoteCatalogs: [] as any[],
  setItem: vi.fn(async () => {}),
  saveFavorites: vi.fn(async () => {}),
  favorites: [] as any[],
  answer: vi.fn(async () => ({ handled: true, accepted: true })),
  maker: {
    getCapabilities: vi.fn(async () => ({ hasFastMode: true, availableModels: [] })),
    listPluginEngines: vi.fn(async (): Promise<MobilePluginEngine[]> => []),
    refreshPluginEngines: vi.fn(async () => {}),
  },
}));
// 小饼图(QuotaLeftPie)用到的 SVG 库拖着 react-native 的 Flow 语法，node 里读不了：换成普通元素。
// 混合余额是面板的辅助读取，不在这几条用例的范围里：读不到时面板照旧按单个账号显示。
vi.mock('@/session/useMobileMixedBalances', () => ({ useMobileMixedBalances: () => new Map() }));
vi.mock('react-native-svg', () => ({
  default: ({ children, ...props }: any) => createElement('svg', props, children),
  Circle: (props: any) => createElement('circle', props),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: state.invoke }) }));
vi.mock('@/session/useRemoteAgentCatalogs', () => ({ useRemoteAgentCatalogs: () => state.remoteCatalogs }));
vi.mock('react-native', () => ({ Platform: { OS: 'android' }, Alert: { alert: vi.fn() } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'draft-favorite' }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: state.setItem },
}));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ accountKey: 'owner', accountId: 'owner' }),
  isMobileAuthOwnerCurrent: () => true,
  subscribeMobileAuthOwner: () => () => {},
}));
vi.mock('@/device-link/useDeviceProviders', () => ({
  useDeviceProviders: () => ({ ready: true, providers: [{ id: 'account', name: 'Account', connected: true, models: {} }] }),
}));
vi.mock('@/device-link/useMobileMakerTransport', () => ({ useMobileMakerTransport: () => state.maker }));
vi.mock('@/session/ModelPickerSheet', async () => {
  const { UnifiedModelPickerSheet } = await import('@/session/UnifiedModelPickerSheet');
  return { ModelPickerSheet: (props: any) => createElement(UnifiedModelPickerSheet, props) };
});
vi.mock('@/session/UnifiedModelPickerView', () => ({
  UnifiedModelPickerView: (props: any) => { state.view = props; return null; },
}));
vi.mock('@/session/useRemoteMobileFavorites', () => ({
  useRemoteMobileFavorites: () => ({ ready: true, items: state.favorites, save: state.saveFavorites }),
}));
vi.mock('@/session/useMobileModelQuotas', () => ({ useMobileModelQuotas: () => ({ quotas: {}, now: 0, quotaOf: () => undefined }) }));
vi.mock('@/session/providerModelSections', () => ({ buildMobileModelSections: () => ({ activeSourceId: 'account' }) }));
vi.mock('@/session/draftModelMemory', () => ({ useDraftModelMemoryVersion: () => 0 }));
vi.mock('@/session/sessionModelMirror', () => ({ useSessionModelMirrorVersion: () => 0 }));
vi.mock('@/session/modelPickerRows', () => ({ budgetRowDisabled: () => false, presentPickerPrice: () => null }));
vi.mock('@/session/unifiedMobileModels', async (original) => ({
  ...await original<any>(),
  mobileUnifiedEntries: () => [{
    providerId: 'account', modelId: 'model', displayName: 'Model', candidates: ['codex', 'claude-code'],
    recommended: 'codex', nativeAgent: 'codex',
    capabilities: {
      codex: { wireModelId: 'codex/model', efforts: ['medium', 'high'], defaultEffort: 'medium', supportsFastMode: true },
      'claude-code': { wireModelId: 'model', efforts: ['medium', 'high'], defaultEffort: 'medium', supportsFastMode: true },
    },
  }],
}));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
const request: PluginModelPickerRequest = {
  requestId: 'request', ghostId: 'plugin', ghostName: 'Plugin', expiresAt: Date.now() + 90_000,
};
beforeEach(() => {
  clearPluginEngineCache();
  state.invoke.mockReset().mockResolvedValue([]);
  state.setItem.mockClear();
  state.saveFavorites.mockClear();
  state.answer.mockClear();
  state.maker.listPluginEngines.mockReset().mockResolvedValue([]);
  state.favorites = [];
  state.remoteCatalogs = [];
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));
async function mount(initial?: PluginModelPickerRequest['initial'], key = 'request', allowRemote = !!state.remoteCatalogs.length) {
  await act(async () => root.render(createElement(PluginModelPicker, {
    key, request: { ...request, requestId: key, initial, allowRemote }, deviceId: 'host', onAnswer: state.answer,
  })));
}
const ordinaryRow = () => state.view.groups.flatMap((group: any) => group.rows).find((row: any) => !row.favorite);
function expectNoWrites() {
  expect(state.setItem).not.toHaveBeenCalled();
  expect(state.saveFavorites).not.toHaveBeenCalled();
}
it('returns the effort and Fast edited on an initially unselected row', async () => {
  await mount();
  await act(async () => state.view.onOptions(ordinaryRow()));
  await act(async () => state.view.options.onChange({ ...state.view.options.row.config, effort: 'high', fast: true }));
  expect(ordinaryRow().config).toMatchObject({ effort: 'high', fast: true });
  expect(state.answer).not.toHaveBeenCalled();
  await act(async () => state.view.onSelect(ordinaryRow()));
  expect(state.answer).toHaveBeenCalledExactlyOnceWith({
    agentKind: 'codex', providerId: 'account', model: 'codex/model', effort: 'high', fastMode: true,
  });
  expectNoWrites();
});
it('edits an initial selection without answering until the user selects the row', async () => {
  await mount({ agentKind: 'codex', providerId: 'account', model: 'codex/model', effort: 'medium', fastMode: false });
  await act(async () => state.view.onOptions(ordinaryRow()));
  await act(async () => state.view.options.onChange({ ...state.view.options.row.config, effort: 'high', fast: true }));
  expect(state.answer).not.toHaveBeenCalled();
  expect(ordinaryRow().config).toMatchObject({ effort: 'high', fast: true });
  await act(async () => state.view.onSelect(ordinaryRow()));
  expect(state.answer).toHaveBeenCalledExactlyOnceWith({
    agentKind: 'codex', providerId: 'account', model: 'codex/model', effort: 'high', fastMode: true,
  });
  expectNoWrites();
});
it('discards engine and favorite edits on cancellation and starts the next request cleanly', async () => {
  await mount();
  await act(async () => state.view.onOptions(ordinaryRow()));
  await act(async () => state.view.options.onChange({
    ...state.view.options.row.config, agent: 'claude-code', modelId: 'model', effort: 'high',
  }));
  expect(ordinaryRow().config).toMatchObject({ agent: 'claude-code', effort: 'high' });
  await act(async () => state.view.options.onFavorite());
  expect(state.view.groups[0].key).toBe('favorites');
  await act(async () => state.view.onClose());
  expect(state.answer).toHaveBeenCalledExactlyOnceWith(null);
  expectNoWrites();
  await mount(undefined, 'next-request');
  expect(ordinaryRow().config).toMatchObject({ agent: 'codex', effort: 'medium', fast: false });
  expect(state.view.groups.some((group: any) => group.key === 'favorites')).toBe(false);
  expectNoWrites();
});

// Bug: mobile plugin selection did not expose or return the execution source. Unlike the
// local cases above, a share and the host deliberately offer the same provider+model. Tier: unit.
it('retains the share source when editing and selecting a remote model', async () => {
  state.remoteCatalogs = [{ deviceId: 'share:fixture', name: 'Shared', status: 'ready',
    providers: [{ id: 'account', name: 'Shared account', connected: true, models: {} }] }];
  await mount();
  const remoteRow = () => state.view.groups.flatMap((group: any) => group.rows)
    .find((row: any) => row.remoteDevice?.deviceId === 'share:fixture');
  expect(remoteRow()).toBeTruthy();
  await act(async () => state.view.onOptions(remoteRow()));
  await act(async () => state.view.options.onChange({ ...state.view.options.row.config, effort: 'high' }));
  await act(async () => state.view.onSelect(remoteRow()));
  expect(state.answer).toHaveBeenCalledWith(expect.objectContaining({
    agentDeviceId: 'share:fixture', providerId: 'account', model: 'codex/model', effort: 'high',
  }));
  expectNoWrites();
});

it('keeps ACP effort adjustments in draft until the user taps the plugin engine row', async () => {
  state.maker.listPluginEngines.mockResolvedValueOnce([{
    key: 'antigravity:agy',
    providerId: 'acp-plugin:antigravity:agy',
    name: 'Antigravity',
    availability: { state: 'available' },
    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'high'], defaultEffort: 'low' }],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  }]);
  await mount({
    agentKind: 'acp',
    providerId: 'acp-plugin:antigravity:agy',
    model: 'gemini-4-neon',
    effort: 'low',
    fastMode: false,
  });
  const acpRow = () => state.view.pluginEngines.groups[0].rows[0];
  expect(acpRow().effort).toBe('low');
  await act(async () => state.view.pluginEngines.onSelect(acpRow(), 'high'));
  expect(state.answer).not.toHaveBeenCalled();
  expect(acpRow().effort).toBe('high');
  await act(async () => state.view.pluginEngines.onSelect(acpRow()));
  expect(state.answer).toHaveBeenCalledExactlyOnceWith({
    agentKind: 'acp',
    providerId: 'acp-plugin:antigravity:agy',
    model: 'gemini-4-neon',
    effort: 'high',
    fastMode: false,
  });
  expectNoWrites();
});

// A host and a share offer identical ACP provider/model IDs. Exercise the real
// picker with only the Host catalog mocked. Tier: unit.
it('restores the shared ACP row, edits its effort, and returns its share ID', async () => {
  const engine: MobilePluginEngine = {
    key: 'fixture:engine', providerId: 'acp-plugin:fixture:engine', name: 'Engine',
    availability: { state: 'available' }, permissionModes: [], defaultPermissionMode: 'ask',
    models: [{ id: 'model', displayName: 'Model', efforts: ['low', 'high'] }],
  };
  const initial = { agentKind: 'acp' as const, providerId: engine.providerId, model: 'model',
    effort: 'low', fastMode: false, agentDeviceId: 'share:fixture' };
  state.maker.listPluginEngines.mockResolvedValue([engine]);
  state.invoke.mockImplementation(async (host, channel, [query]) => {
    expect([host, channel]).toEqual(['host', 'maker:model-catalog:read']);
    if (query.op === 'locations') return { locations: [{ agentDeviceId: initial.agentDeviceId, name: 'Shared' }] };
    expect(query.agentDeviceId).toBe(initial.agentDeviceId);
    return [{ ...engine, remoteUse: { supported: true, enabled: true } }];
  });
  await mount(initial);
  expect(state.invoke).not.toHaveBeenCalled();
  await mount(initial, 'remote', true);
  const rows = () => state.view.pluginEngines.groups.flatMap((group: any) => group.rows);
  const shared = () => rows().find((row: any) => row.deviceId === initial.agentDeviceId);
  expect(shared()).toMatchObject({ selected: true, effort: 'low' });
  // The picker opens on the selected share; search shows both matching sources.
  await act(async () => state.view.onQuery('Model'));
  expect(rows().find((row: any) => !row.deviceId && row.modelId === initial.model)).toMatchObject({ selected: false });
  expect(shared()).toMatchObject({ selected: true, effort: 'low' });
  await act(async () => state.view.pluginEngines.onSelect(shared(), 'high'));
  await act(async () => state.view.pluginEngines.onSelect(shared()));
  expect(state.answer).toHaveBeenCalledExactlyOnceWith({ ...initial, effort: 'high' });
  expectNoWrites();
});

it('reads each catalog once when opening with only a shared engine and no initial pick', async () => {
  state.invoke.mockImplementation(async (_host, _channel, [query]) => query.op === 'locations'
    ? { locations: [{ agentDeviceId: 'share:fixture', name: 'Shared' }] }
    : [{ key: 'fixture:engine', providerId: 'acp-plugin:fixture:engine', name: 'Engine',
      availability: { state: 'available' }, permissionModes: [], defaultPermissionMode: 'ask',
      models: [{ id: 'model', displayName: 'Model' }], remoteUse: { supported: true, enabled: true } }]);
  await mount(undefined, 'remote-only', true);
  expect(state.view.pluginEngines.groups.flatMap((group: any) => group.rows)).toEqual(
    expect.arrayContaining([expect.objectContaining({ deviceId: 'share:fixture' })]));
  expect(state.invoke).toHaveBeenCalledTimes(2);
  state.invoke.mockClear().mockImplementation(async (_host, _channel, [query]) => query.op === 'locations'
    ? { locations: [{ agentDeviceId: 'share:fixture', name: 'Shared' }] }
    : []);
  await mount(undefined, 'reopened', true);
  expect(state.invoke).toHaveBeenCalledTimes(2);
  expect(state.view.pluginEngines?.groups.flatMap((group: any) => group.rows) ?? []).toHaveLength(0);
});

it('preserves existing selection when onAnswer rejects a new choice', async () => {
  state.maker.listPluginEngines.mockResolvedValue([{
    key: 'demo:acp',
    providerId: 'acp-plugin:demo:acp',
    name: 'Demo ACP',
    availability: { state: 'available' },
    permissionModes: [],
    defaultPermissionMode: 'ask',
    models: [{ id: 'acp-m1', displayName: 'ACP M1', efforts: [] }],
  }]);
  state.answer.mockResolvedValueOnce({ handled: true, accepted: false });
  await mount({
    agentKind: 'codex',
    providerId: 'account',
    model: 'codex/model',
    effort: 'high',
    fastMode: false,
  }, 'reject-preserves');
  await act(async () => state.view.onFilter('all'));
  const selectedBefore = state.view.groups
    .flatMap((g: any) => g.rows)
    .find((r: any) => r.selected);
  expect(selectedBefore?.entry.modelId).toBe('model');
  const acpRow = state.view.pluginEngines.groups.flatMap((g: any) => g.rows)[0];
  expect(acpRow).toBeTruthy();
  await act(async () => state.view.pluginEngines.onSelect(acpRow));
  const selectedAfter = state.view.groups
    .flatMap((g: any) => g.rows)
    .find((r: any) => r.selected);
  expect(selectedAfter?.entry.modelId).toBe('model');
  expect(state.view.pluginEngines.groups.flatMap((g: any) => g.rows)[0].selected).toBe(false);
});
