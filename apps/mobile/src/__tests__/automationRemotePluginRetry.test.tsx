// @vitest-environment jsdom
import { act, createElement, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMobileScheduleDraft } from '@cindy/maker-shared/schedule-form';
import { __testing as authOwnerTesting, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { clearPluginEngineCache } from '@/session/pluginEngines';
import { AutomationModelPickerSheet } from '@/scheduler/AutomationModelPickerSheet';

const h = vi.hoisted(() => ({
  picker: null as any,
  invoke: vi.fn(),
  getCapabilities: vi.fn(async () => ({ supportsScheduleAgentDeviceSelection: true })),
  maker: null as any,
}));
h.maker = {
  getCapabilities: h.getCapabilities,
  listPluginEngines: async () => [],
  refreshPluginEngines: async () => {},
};

vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  Platform: { OS: 'ios' },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1' } }),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ invoke: h.invoke, connectionEpoch: 1 }),
}));
vi.mock('@/device-link/useDeviceProviders', () => ({
  useDeviceProviders: () => ({
    providers: [], ready: true, loading: false, unsupported: false, modelVisibilityOverrides: {},
  }),
}));
vi.mock('@/device-link/useMobileMakerTransport', () => ({
  useMobileMakerTransport: () => h.maker,
}));
vi.mock('@/session/hostModelGroups', () => ({
  useHostModelGroupsPayload: () => null,
  useHostModelGroupPickerOptions: () => undefined,
  resolveHostModelGroup: vi.fn(),
}));
vi.mock('@/session/useRemoteAgentCatalogs', () => ({
  useRemoteAgentCatalogs: () => [],
}));
vi.mock('@/session/ModelPickerSheet', () => ({
  ModelPickerSheet: (props: any) => {
    h.picker = props;
    const visible = props.visible === true;
    const onOpen = props.unified?.pluginEngines?.onOpen;
    const openedScopeRef = useRef<string | null>(null);
    useEffect(() => {
      if (!visible) {
        openedScopeRef.current = null;
        return;
      }
      if (!onOpen || openedScopeRef.current === props.unified.scope) return;
      openedScopeRef.current = props.unified.scope;
      onOpen();
    }, [visible, props.unified?.scope, onOpen]);
    return null;
  },
}));

const engineReply = [{
  providerId: 'acp-plugin:fixture:engine',
  ghostId: 'fixture',
  harnessId: 'engine',
  name: 'Fixture',
  availability: { state: 'available' },
  remoteUse: { supported: true, enabled: true },
  models: [{ id: 'remote-model', displayName: 'Remote model' }],
}];

async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  }
}

describe('AutomationModelPickerSheet remote plugin engine rediscovery', () => {
  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
    authOwnerTesting.reset();
    clearPluginEngineCache();
    setMobileAuthOwner('automation-remote-retry');
    h.picker = null;
    h.invoke.mockReset();
    h.getCapabilities.mockClear();
  });

  afterEach(() => {
    clearPluginEngineCache();
    authOwnerTesting.reset();
    setMobileAuthOwner(null);
    vi.useRealTimers();
  });

  it('rediscovers remote models on reopen even when the first read failed and left the picker empty', async () => {
    let failLocations = true;
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, payload: unknown) => {
      const op = Array.isArray(payload) ? (payload[0] as { op?: string } | undefined)?.op : undefined;
      if (op === 'locations') {
        if (failLocations) {
          failLocations = false;
          throw Object.assign(new Error('timeout'), { code: 'DEVICE_LINK_TIMEOUT' });
        }
        return { locations: [{ agentDeviceId: 'remote', name: 'Remote' }] };
      }
      return engineReply;
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    const render = (visible: boolean) => act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible,
      deviceId: 'controlled',
      draft: createMobileScheduleDraft(),
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    const locationReads = () => h.invoke.mock.calls.filter((call) => {
      const payload = call[2] as Array<{ op?: string }> | undefined;
      return payload?.[0]?.op === 'locations';
    }).length;
    const readOps = () => h.invoke.mock.calls.map((call) => {
      const payload = call[2] as Array<{ op?: string }> | undefined;
      return payload?.[0]?.op;
    });
    try {
      await render(true);
      await flush();
      expect(h.invoke).toHaveBeenCalledExactlyOnceWith('controlled', 'maker:model-catalog:read', [{ op: 'locations' }]);
      expect(h.picker.unified.pluginEngines).toBeUndefined();

      await render(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      await render(true);
      await flush();
      expect(locationReads()).toBe(2);
      expect(readOps()).toEqual(['locations', 'locations', 'read']);
      expect(h.picker.unified.pluginEngines?.engines.flatMap((engine: any) =>
        engine.models.map((model: any) => model.id))).toContain('remote-model');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
