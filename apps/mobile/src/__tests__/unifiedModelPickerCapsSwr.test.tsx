// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testState = vi.hoisted(() => {
  const listProviders = vi.fn();
  const maker = { listProviders };
  const balances = new Map();
  const quotasResult = {
    quotas: {},
    pluginEngineQuotas: {},
    now: 0,
    quotaOf: () => undefined,
    balancePoolOf: () => undefined,
    poolsReady: true,
  };
  const prefsResult = {
    ready: true,
    favoritesReady: true,
    error: null,
    storageError: null,
    value: { favorites: [], engines: {} },
    save: vi.fn(async () => undefined),
  };
  return {
    views: [] as any[],
    listProviders,
    maker,
    balances,
    quotasResult,
    prefsResult,
    connectionEpoch: 1,
    status: 'online' as string,
  };
});

vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-uuid' }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));
vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: () => undefined }),
  },
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/device-link/deviceLinkStateStore', () => ({
  useDeviceLinkPeerRecovery: () => ({
    connectionEpoch: testState.connectionEpoch,
    status: testState.status,
    recovering: false,
  }),
}));
vi.mock('@/device-link/useMobileMakerTransport', () => ({
  useMobileMakerTransport: () => testState.maker,
}));
vi.mock('@/session/UnifiedModelPickerView', () => ({
  UnifiedModelPickerView: (props: any) => {
    testState.views.push(props);
    return null;
  },
}));
vi.mock('@/session/useMobileMixedBalances', () => ({
  useMobileMixedBalances: () => testState.balances,
}));
vi.mock('@/session/useMobileModelQuotas', () => ({
  useMobileModelQuotas: () => testState.quotasResult,
}));
vi.mock('@/session/mobileModelPreferences', () => ({
  useMobileModelPreferences: () => testState.prefsResult,
}));
vi.mock('@/session/draftModelMemory', () => ({ useDraftModelMemoryVersion: () => 0 }));
vi.mock('@/session/sessionModelMirror', () => ({ useSessionModelMirrorVersion: () => 0 }));
vi.mock('@/session/remoteAgentModelMemory', () => ({
  hydrateRemoteAgentModelMemory: vi.fn(async () => undefined),
  remoteAgentModelMemoryFor: () => undefined,
  useRemoteAgentModelMemoryVersion: () => 0,
}));
vi.mock('@/session/modelPickerRows', () => ({
  budgetRowDisabled: () => false,
  presentPickerPrice: () => null,
}));
vi.mock('@/device-link/deviceName', () => ({
  knownMobileDeviceName: () => null,
}));

import { clearAllDeviceProviders } from '@/device-link/deviceProvidersCache';
import { useDeviceProviders } from '@/device-link/useDeviceProviders';
import {
  commitAgentCapabilities,
  getAgentCapabilitiesGeneration,
  markAgentCapabilitiesStaleForDevice,
  resetAgentCapabilitiesCache,
} from '@/session/agentCapabilitiesCache';
import { UnifiedModelPickerSheet } from '@/session/UnifiedModelPickerSheet';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const makeCaps = (hasFastMode: boolean, modelId: string) => ({
  availableModels: [{
    id: modelId,
    label: modelId,
    efforts: ['high'],
    effortDisplayNames: {},
    defaultEffort: 'high' as const,
    supportsFastMode: hasFastMode,
  }],
  effortLevels: [{ id: 'high', label: 'High' }],
  permissionModes: [{ id: 'ask', label: 'Ask' }],
  hasFastMode,
  planModeSupported: true,
});

const providers = [{
  id: 'openai',
  name: 'OpenAI',
  source: 'builtin',
  connected: true,
  agents: ['codex', 'claude-code'],
  auth: { method: 'oauth' },
  routing: {
    codex: { upstream: '', authStrategy: 'none' },
    'claude-code': { upstream: '', authStrategy: 'none' },
  },
  models: {
    codex: [{
      id: 'gpt-5',
      name: 'GPT-5',
      efforts: ['high'],
      defaultEffort: 'high',
      effortDisplayNames: {},
      contextWindow: 200_000,
      supportsFastMode: true,
      supportsUltrafastMode: false,
      newSessionDefault: [],
      disabled: false,
    }],
    'claude-code': [{
      id: 'claude-4',
      name: 'Claude 4',
      efforts: ['high'],
      defaultEffort: 'high',
      effortDisplayNames: {},
      contextWindow: 200_000,
      supportsFastMode: true,
      supportsUltrafastMode: false,
      newSessionDefault: [],
      disabled: false,
    }],
  },
}] as any[];

let root: Root;

beforeEach(() => {
  testState.views = [];
  testState.listProviders.mockReset();
  testState.connectionEpoch = 1;
  testState.status = 'online';
  resetAgentCapabilitiesCache();
  clearAllDeviceProviders();
  root = createRoot(document.createElement('div'));
});

afterEach(() => {
  act(() => root.unmount());
  resetAgentCapabilitiesCache();
  clearAllDeviceProviders();
});

describe('UnifiedModelPickerSheet capabilities SWR seeding & subscription', () => {
  it('seeds cached capabilities for all agents on frame 0 without blanking and updates via subscription', async () => {
    const gen = getAgentCapabilitiesGeneration('mac-1');
    commitAgentCapabilities('mac-1', 'codex', gen, makeCaps(true, 'gpt-5'));
    commitAgentCapabilities('mac-1', 'claude-code', gen, makeCaps(false, 'claude-4'));
    markAgentCapabilitiesStaleForDevice('mac-1');

    const loadCapabilities = vi.fn(() => new Promise<never>(() => undefined));

    await act(async () => {
      root.render(createElement(UnifiedModelPickerSheet, {
        visible: true,
        onClose: () => undefined,
        agentKind: 'codex',
        providers,
        providersReady: true,
        flatOptions: [],
        capabilities: null,
        activeModelId: 'gpt-5',
        selectedProviderId: 'openai',
        selectedEffort: 'high',
        selectedFastMode: true,
        loading: false,
        disabled: false,
        activePermissionMode: 'ask',
        permissionOptions: [],
        onSelectPermissionMode: () => undefined,
        onSelectFlatModel: () => undefined,
        onSelectProviderRow: () => undefined,
        keyboardAvoidingBehavior: 'padding',
        unified: {
          scope: JSON.stringify(['u1', 'mac-1']),
          agents: ['codex', 'claude-code'],
          loadCapabilities,
          onSelect: async () => true,
          remote: undefined,
        },
      }));
    });

    const firstView = testState.views[0];
    expect(firstView).toBeTruthy();
    const allFirstRows = firstView.groups.flatMap((g: any) => g.rows);
    const gptRow = allFirstRows.find((r: any) => r.entry.modelId === 'gpt-5');
    expect(gptRow).toBeTruthy();
    expect(firstView.rowQuick?.optionsOf(gptRow)?.speeds).toContain('fast');

    const claudeRow = allFirstRows.find((r: any) => r.entry.modelId === 'claude-4');
    expect(claudeRow).toBeTruthy();
    expect(firstView.rowQuick?.optionsOf(claudeRow)?.speeds ?? []).not.toContain('fast');

    await act(async () => {
      commitAgentCapabilities(
        'mac-1',
        'claude-code',
        getAgentCapabilitiesGeneration('mac-1'),
        makeCaps(true, 'claude-4'),
      );
    });

    const updatedView = testState.views.at(-1);
    const updatedClaudeRow = updatedView.groups.flatMap((g: any) => g.rows).find((r: any) => r.entry.modelId === 'claude-4');
    expect(updatedView.rowQuick?.optionsOf(updatedClaudeRow)?.speeds).toContain('fast');
  });
});

describe('useDeviceProviders enabled toggle preservation', () => {
  it('preserves cached providers and frame-0 ready=true across enabled true -> false -> true without refetching', async () => {
    testState.listProviders.mockResolvedValue({ providers });
    const frames: Array<{ ready: boolean; count: number }> = [];

    function Probe({ enabled }: { enabled: boolean }) {
      const result = useDeviceProviders('mac-1', enabled, undefined, undefined, enabled);
      frames.push({ ready: result.ready, count: result.providers.length });
      return null;
    }

    await act(async () => root.render(createElement(Probe, { enabled: true })));
    expect(testState.listProviders).toHaveBeenCalledTimes(1);
    expect(frames.at(-1)).toEqual({ ready: true, count: 1 });

    await act(async () => root.render(createElement(Probe, { enabled: false })));
    expect(frames.at(-1)?.count).toBe(1);

    frames.length = 0;
    await act(async () => root.render(createElement(Probe, { enabled: true })));
    expect(frames[0]).toEqual({ ready: true, count: 1 });
    expect(testState.listProviders).toHaveBeenCalledTimes(1);
  });
});
