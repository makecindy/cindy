// @vitest-environment jsdom
import { act, createElement, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_NEW_SESSION_DRAFT,
  type NewSessionAgentKind,
  type NewSessionDraft,
  type NewSessionRuntime,
  type NewSessionStoredPreferences,
} from '@/session/newSession';
import type { NewSessionHostDefaults } from '@/session/newSessionHostDefaultsCache';
import { useNewSessionDefaultSelection } from '@/session/useNewSessionDefaultSelection';

const confirmFullAccessChange = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/session/fullAccessConfirmation', () => ({ confirmFullAccessChange }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: () => {} }));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  confirmFullAccessChange.mockReset().mockResolvedValue(true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function Probe({
  hostDraftDefaults,
  agentKind = 'claude-code',
  selectedDeviceId = 'pc-a',
  preferredDefaultDevice = null,
  newSessionPreferences = null,
  userTouchedRuntime = false,
  settleRuntime,
}: {
  hostDraftDefaults: NewSessionHostDefaults | null;
  agentKind?: NewSessionAgentKind;
  selectedDeviceId?: string;
  preferredDefaultDevice?: { deviceId: string } | null;
  newSessionPreferences?: NewSessionStoredPreferences | null;
  userTouchedRuntime?: boolean;
  settleRuntime: (source: string, deviceId: string) => void;
}) {
  const [draft, setDraft] = useState<NewSessionDraft>({ ...DEFAULT_NEW_SESSION_DRAFT, agentKind });
  const userTouchedRuntimeRef = useRef(userTouchedRuntime);
  const provider = {
    id: 'anthropic',
    name: 'Anthropic',
    connected: true,
    agents: ['claude-code', 'pi'],
    routing: { 'claude-code': { enabled: true }, pi: { enabled: true } },
    models: {
      'claude-code': [
        { id: 'claude-opus-4', name: 'Opus 4', efforts: ['high'], defaultEffort: 'high' },
        { id: 'claude-sonnet-4', name: 'Sonnet 4', efforts: ['high'], defaultEffort: 'high' },
      ],
      pi: [
        { id: 'deepseek-v4.1-flash-fast', name: 'DeepSeek V4.1 Flash Fast', efforts: ['high'], defaultEffort: 'high' },
      ],
    },
  } as any;
  const modelRows = [
    { provider, model: { id: 'claude-opus-4', displayName: 'Opus 4', efforts: ['high'], defaultEffort: 'high' } },
    { provider, model: { id: 'claude-sonnet-4', displayName: 'Sonnet 4', efforts: ['high'], defaultEffort: 'high' } },
  ] as any;
  const deviceProviders = {
    providers: [provider],
    ready: true,
    loading: false,
    unsupported: false,
    modelVisibilityOverrides: {},
  } as any;
  const deviceProvidersRef = useRef(deviceProviders);
  deviceProvidersRef.current = deviceProviders;
  const catalogReadyRef = useRef(true);
  const autoDefaultDeviceRef = useRef<string | null>(null);
  const appliedPermissionMemoryRef = useRef(false);
  const runtimeActionSeqRef = useRef(0);
  const selectedDeviceRef = useRef(selectedDeviceId);
  selectedDeviceRef.current = selectedDeviceId;

  useNewSessionDefaultSelection({
    newSessionPreferences,
    newSessionPreferencesLoaded: true,
    userTouchedRuntimeRef,
    preferredDefaultDevice,
    selectedDeviceId,
    hostDraftDefaults,
    hostDefaultsSettled: !!hostDraftDefaults && hostDraftDefaults.deviceId === selectedDeviceId && draft.agentKind in hostDraftDefaults.byAgent,
    hostRuntimeFor: (kind) => (hostDraftDefaults?.deviceId === selectedDeviceId ? (hostDraftDefaults.byAgent[kind] ?? null) : null),
    deviceProviders,
    deviceProvidersRef,
    catalogReadyRef,
    flatModelsForUnsupportedHost: () => undefined,
    targetAgentHasFast: () => false,
    draftMemory: {
      getEffort: () => undefined,
      setEffort: () => {},
      clearEffort: () => {},
      getFast: () => undefined,
      setFast: () => {},
      clearFast: () => {},
    },
    autoDefaultDeviceRef,
    setDraft,
    settleRuntime,
    appliedPermissionMemoryRef,
    draft,
    runtimeActionSeqRef,
    selectedDeviceRef,
    capabilities: null,
    modelRows,
    modelSections: { connected: [provider], activeSourceId: 'anthropic' } as any,
  });

  return createElement('span', {
    'data-model': draft.model,
    'data-agent': draft.agentKind,
    'data-permission': draft.permissionMode,
  });
}

describe('useNewSessionDefaultSelection per-agent snapshot deduplication', () => {
  const claudeRuntime: NewSessionRuntime = {
    agentKind: 'claude-code',
    model: 'claude-opus-4',
    providerId: 'anthropic',
    effort: 'high',
  };
  const codexRuntime: NewSessionRuntime = {
    agentKind: 'codex',
    model: 'gpt-5.4',
    providerId: 'openai',
    effort: 'medium',
  };
  const piRuntime: NewSessionRuntime = {
    agentKind: 'pi',
    model: 'pi-1',
    providerId: 'pi',
    effort: 'medium',
  };

  it('does not recompute or re-confirm when unrelated engine defaults arrive in subsequent snapshots', async () => {
    const settleRuntime = vi.fn();

    await act(async () => {
      root.render(createElement(Probe, {
        hostDraftDefaults: { deviceId: 'pc-a', byAgent: { 'claude-code': claudeRuntime } },
        settleRuntime,
      }));
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(1);
    expect(settleRuntime).toHaveBeenCalledTimes(1);
    expect(container.querySelector('span')?.getAttribute('data-model')).toBe('claude-opus-4');

    await act(async () => {
      root.render(createElement(Probe, {
        hostDraftDefaults: { deviceId: 'pc-a', byAgent: { 'claude-code': { ...claudeRuntime }, codex: codexRuntime } },
        settleRuntime,
      }));
    });
    await act(async () => {
      root.render(createElement(Probe, {
        hostDraftDefaults: { deviceId: 'pc-a', byAgent: { 'claude-code': { ...claudeRuntime }, codex: codexRuntime, pi: piRuntime } },
        settleRuntime,
      }));
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(1);
    expect(settleRuntime).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(createElement(Probe, {
        hostDraftDefaults: {
          deviceId: 'pc-a',
          byAgent: { 'claude-code': { ...claudeRuntime, model: 'claude-sonnet-4' }, codex: codexRuntime, pi: piRuntime },
        },
        settleRuntime,
      }));
    });
    expect(settleRuntime).toHaveBeenCalledTimes(2);
    expect(container.querySelector('span')?.getAttribute('data-model')).toBe('claude-sonnet-4');
  });

  it('keeps a pending confirmation alive and settles once when unrelated engine snapshots arrive before resolution', async () => {
    const settleRuntime = vi.fn();
    const firstConfirmation = createDeferred<boolean>();
    confirmFullAccessChange.mockReset().mockReturnValueOnce(firstConfirmation.promise);

    await act(async () => {
      root.render(createElement(Probe, {
        hostDraftDefaults: { deviceId: 'pc-a', byAgent: { 'claude-code': claudeRuntime } },
        settleRuntime,
      }));
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(1);
    expect(settleRuntime).toHaveBeenCalledTimes(0);

    await act(async () => {
      root.render(createElement(Probe, {
        hostDraftDefaults: { deviceId: 'pc-a', byAgent: { 'claude-code': { ...claudeRuntime }, codex: codexRuntime } },
        settleRuntime,
      }));
    });
    await act(async () => {
      root.render(createElement(Probe, {
        hostDraftDefaults: { deviceId: 'pc-a', byAgent: { 'claude-code': { ...claudeRuntime }, codex: codexRuntime, pi: piRuntime } },
        settleRuntime,
      }));
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(1);
    expect(settleRuntime).toHaveBeenCalledTimes(0);

    await act(async () => {
      firstConfirmation.resolve(true);
      await firstConfirmation.promise;
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(1);
    expect(settleRuntime).toHaveBeenCalledTimes(1);
    expect(container.querySelector('span')?.getAttribute('data-model')).toBe('claude-opus-4');
  });

  it('cancels a pending confirmation and re-confirms only when the active target actually changes', async () => {
    const settleRuntime = vi.fn();
    const firstConfirmation = createDeferred<boolean>();
    const secondConfirmation = createDeferred<boolean>();
    confirmFullAccessChange
      .mockReset()
      .mockReturnValueOnce(firstConfirmation.promise)
      .mockReturnValueOnce(secondConfirmation.promise);

    await act(async () => {
      root.render(createElement(Probe, {
        hostDraftDefaults: { deviceId: 'pc-a', byAgent: { 'claude-code': claudeRuntime } },
        settleRuntime,
      }));
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(createElement(Probe, {
        hostDraftDefaults: {
          deviceId: 'pc-a',
          byAgent: { 'claude-code': { ...claudeRuntime, model: 'claude-sonnet-4' }, codex: codexRuntime },
        },
        settleRuntime,
      }));
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(2);

    await act(async () => {
      firstConfirmation.resolve(true);
      await firstConfirmation.promise;
    });
    expect(settleRuntime).toHaveBeenCalledTimes(0);
    expect(container.querySelector('span')?.getAttribute('data-model')).not.toBe('claude-opus-4');

    await act(async () => {
      secondConfirmation.resolve(true);
      await secondConfirmation.promise;
    });
    expect(settleRuntime).toHaveBeenCalledTimes(1);
    expect(container.querySelector('span')?.getAttribute('data-model')).toBe('claude-sonnet-4');
  });

  it('keeps stored-agent restore confirmation pending across unrelated engine snapshots without duplicate prompts', async () => {
    const settleRuntime = vi.fn();
    const restoreConfirmation = createDeferred<boolean>();
    confirmFullAccessChange.mockReset().mockReturnValueOnce(restoreConfirmation.promise);
    const prefs: NewSessionStoredPreferences = {
      agentKind: 'claude-code',
      device: null,
      workspaceKind: null,
      permissionModeByAgent: {},
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
    };

    await act(async () => {
      root.render(createElement(Probe, {
        agentKind: 'codex',
        preferredDefaultDevice: { deviceId: 'pc-a' },
        newSessionPreferences: prefs,
        hostDraftDefaults: { deviceId: 'pc-a', byAgent: { 'claude-code': claudeRuntime } },
        settleRuntime,
      }));
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(1);
    expect(settleRuntime).toHaveBeenCalledTimes(0);

    await act(async () => {
      root.render(createElement(Probe, {
        agentKind: 'codex',
        preferredDefaultDevice: { deviceId: 'pc-a' },
        newSessionPreferences: prefs,
        hostDraftDefaults: { deviceId: 'pc-a', byAgent: { 'claude-code': { ...claudeRuntime }, codex: codexRuntime, pi: piRuntime } },
        settleRuntime,
      }));
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(1);
    expect(settleRuntime).toHaveBeenCalledTimes(0);

    await act(async () => {
      restoreConfirmation.resolve(true);
      await restoreConfirmation.promise;
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(1);
    expect(settleRuntime).toHaveBeenCalledTimes(1);
    expect(settleRuntime).toHaveBeenCalledWith('stored-agent', 'pc-a');
    expect(container.querySelector('span')?.getAttribute('data-agent')).toBe('claude-code');
    expect(container.querySelector('span')?.getAttribute('data-model')).toBe('claude-opus-4');
  });

  it('applies the host new-task default permission without prompting to enable full access', async () => {
    const settleRuntime = vi.fn();
    await act(async () => {
      root.render(createElement(Probe, {
        hostDraftDefaults: {
          deviceId: 'pc-a',
          byAgent: { 'claude-code': claudeRuntime },
          permissionModeByAgent: { 'claude-code': 'bypassPermissions' },
        },
        settleRuntime,
      }));
    });
    expect(container.querySelector('span')?.getAttribute('data-permission')).toBe('bypassPermissions');
    expect(confirmFullAccessChange).toHaveBeenCalledWith('auto', 'bypassPermissions', {
      restoringRememberedChoice: true,
    });
  });

  it('lets the host new-task default permission override a stale local remembered choice', async () => {
    const settleRuntime = vi.fn();
    const prefs: NewSessionStoredPreferences = {
      agentKind: null,
      device: null,
      workspaceKind: null,
      lastPermissionMode: 'auto',
      permissionModeByAgent: { 'claude-code': 'auto' },
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
    };
    await act(async () => {
      root.render(createElement(Probe, {
        newSessionPreferences: prefs,
        hostDraftDefaults: {
          deviceId: 'pc-a',
          byAgent: { 'claude-code': claudeRuntime },
          permissionModeByAgent: { 'claude-code': 'bypassPermissions' },
        },
        settleRuntime,
      }));
    });
    expect(container.querySelector('span')?.getAttribute('data-permission')).toBe('bypassPermissions');
  });

  it('uses host permissionMode during stored-agent restore too', async () => {
    const settleRuntime = vi.fn();
    const prefs: NewSessionStoredPreferences = {
      agentKind: 'claude-code',
      device: null,
      workspaceKind: null,
      lastPermissionMode: 'auto',
      permissionModeByAgent: { 'claude-code': 'auto' },
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
    };
    await act(async () => {
      root.render(createElement(Probe, {
        agentKind: 'codex',
        preferredDefaultDevice: { deviceId: 'pc-a' },
        newSessionPreferences: prefs,
        hostDraftDefaults: {
          deviceId: 'pc-a',
          byAgent: { 'claude-code': claudeRuntime },
          permissionModeByAgent: { 'claude-code': 'bypassPermissions' },
        },
        settleRuntime,
      }));
    });
    expect(container.querySelector('span')?.getAttribute('data-agent')).toBe('claude-code');
    expect(container.querySelector('span')?.getAttribute('data-permission')).toBe('bypassPermissions');
  });

  it('follows the host app-default engine and its model instead of a stored local agent', async () => {
    const settleRuntime = vi.fn();
    const prefs: NewSessionStoredPreferences = {
      agentKind: 'claude-code',
      device: null,
      workspaceKind: null,
      lastPermissionMode: 'auto',
      permissionModeByAgent: { 'claude-code': 'auto' },
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
    };
    await act(async () => {
      root.render(createElement(Probe, {
        newSessionPreferences: prefs,
        hostDraftDefaults: {
          deviceId: 'pc-a',
          selectedAgentKind: 'pi',
          byAgent: {
            'claude-code': claudeRuntime,
            pi: {
              agentKind: 'pi',
              model: 'deepseek-v4.1-flash-fast',
              providerId: 'anthropic',
              effort: 'high',
            },
          },
          permissionModeByAgent: {
            'claude-code': 'auto',
            pi: 'bypassPermissions',
          },
        },
        settleRuntime,
      }));
    });
    expect(container.querySelector('span')?.getAttribute('data-agent')).toBe('pi');
    expect(container.querySelector('span')?.getAttribute('data-model')).toBe('deepseek-v4.1-flash-fast');
    expect(container.querySelector('span')?.getAttribute('data-permission')).toBe('bypassPermissions');
  });

  it('follows the host app-default engine on a fresh draft without stored prefs', async () => {
    const settleRuntime = vi.fn();
    await act(async () => {
      root.render(createElement(Probe, {
        hostDraftDefaults: {
          deviceId: 'pc-a',
          selectedAgentKind: 'pi',
          byAgent: {
            'claude-code': claudeRuntime,
            pi: {
              agentKind: 'pi',
              model: 'deepseek-v4.1-flash-fast',
              providerId: 'anthropic',
              effort: 'high',
            },
          },
        },
        settleRuntime,
      }));
    });
    expect(container.querySelector('span')?.getAttribute('data-agent')).toBe('pi');
    expect(container.querySelector('span')?.getAttribute('data-model')).toBe('deepseek-v4.1-flash-fast');
  });

  it('keeps a user-selected engine and model when the user already touched the draft', async () => {
    const settleRuntime = vi.fn();
    await act(async () => {
      root.render(createElement(Probe, {
        userTouchedRuntime: true,
        hostDraftDefaults: {
          deviceId: 'pc-a',
          selectedAgentKind: 'pi',
          byAgent: {
            'claude-code': claudeRuntime,
            pi: {
              agentKind: 'pi',
              model: 'deepseek-v4.1-flash-fast',
              providerId: 'anthropic',
              effort: 'high',
            },
          },
        },
        settleRuntime,
      }));
    });
    expect(container.querySelector('span')?.getAttribute('data-agent')).toBe('claude-code');
    expect(container.querySelector('span')?.getAttribute('data-model')).toBe('');
  });

  it('cancels a pending confirmation when switching devices so stale confirmation cannot settle the new device', async () => {
    const settleRuntime = vi.fn();
    const pcAConfirmation = createDeferred<boolean>();
    const pcBConfirmation = createDeferred<boolean>();
    confirmFullAccessChange
      .mockReset()
      .mockReturnValueOnce(pcAConfirmation.promise)
      .mockReturnValueOnce(pcBConfirmation.promise);

    await act(async () => {
      root.render(createElement(Probe, {
        selectedDeviceId: 'pc-a',
        hostDraftDefaults: { deviceId: 'pc-a', byAgent: { 'claude-code': claudeRuntime } },
        settleRuntime,
      }));
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(createElement(Probe, {
        selectedDeviceId: 'pc-b',
        hostDraftDefaults: {
          deviceId: 'pc-b',
          byAgent: { 'claude-code': { ...claudeRuntime, model: 'claude-sonnet-4' } },
        },
        settleRuntime,
      }));
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(2);

    await act(async () => {
      pcAConfirmation.resolve(true);
      await pcAConfirmation.promise;
    });
    expect(settleRuntime).toHaveBeenCalledTimes(0);

    await act(async () => {
      pcBConfirmation.resolve(true);
      await pcBConfirmation.promise;
    });
    expect(settleRuntime).toHaveBeenCalledTimes(1);
    expect(settleRuntime).toHaveBeenCalledWith('host-default', 'pc-b');
    expect(container.querySelector('span')?.getAttribute('data-model')).toBe('claude-sonnet-4');
  });
});
