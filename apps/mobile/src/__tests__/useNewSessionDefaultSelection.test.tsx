// @vitest-environment jsdom
import { act, createElement, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_NEW_SESSION_DRAFT, type NewSessionAgentKind, type NewSessionDraft, type NewSessionRuntime } from '@/session/newSession';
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

function Probe({
  hostDraftDefaults,
  agentKind = 'claude-code',
  settleRuntime,
}: {
  hostDraftDefaults: NewSessionHostDefaults | null;
  agentKind?: NewSessionAgentKind;
  settleRuntime: (source: string, deviceId: string) => void;
}) {
  const [draft, setDraft] = useState<NewSessionDraft>({ ...DEFAULT_NEW_SESSION_DRAFT, agentKind });
  const userTouchedRuntimeRef = useRef(false);
  const provider = {
    id: 'anthropic',
    name: 'Anthropic',
    connected: true,
    models: {
      'claude-code': [
        { id: 'claude-opus-4', name: 'Opus 4', efforts: ['high'], defaultEffort: 'high' },
        { id: 'claude-sonnet-4', name: 'Sonnet 4', efforts: ['high'], defaultEffort: 'high' },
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
  const selectedDeviceRef = useRef('pc-a');

  useNewSessionDefaultSelection({
    newSessionPreferences: null,
    newSessionPreferencesLoaded: true,
    userTouchedRuntimeRef,
    preferredDefaultDevice: null,
    selectedDeviceId: 'pc-a',
    hostDraftDefaults,
    hostDefaultsSettled: !!hostDraftDefaults && agentKind in hostDraftDefaults.byAgent,
    hostRuntimeFor: (kind) => hostDraftDefaults?.byAgent[kind] ?? null,
    deviceProviders,
    deviceProvidersRef,
    catalogReadyRef,
    flatModelsForUnsupportedHost: () => undefined,
    targetAgentHasFast: () => false,
    draftMemory: {
      getEffort: () => undefined,
      setEffort: () => {},
      getFast: () => undefined,
      setFast: () => {},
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

  return createElement('span', { 'data-model': draft.model });
}

describe('useNewSessionDefaultSelection per-agent snapshot deduplication', () => {
  it('does not recompute or re-confirm when unrelated engine defaults arrive in subsequent snapshots', async () => {
    const settleRuntime = vi.fn();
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

    await act(async () => {
      root.render(createElement(Probe, {
        hostDraftDefaults: { deviceId: 'pc-a', byAgent: { 'claude-code': claudeRuntime } },
        settleRuntime,
      }));
    });
    expect(confirmFullAccessChange).toHaveBeenCalledTimes(1);
    expect(settleRuntime).toHaveBeenCalledTimes(1);
    expect(container.querySelector('span')?.getAttribute('data-model')).toBe('claude-opus-4');

    // Separate engines arrive with new outer object references; active agent's runtime is identical.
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

    // When the active agent's own runtime changes, recomputation still runs.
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
});
