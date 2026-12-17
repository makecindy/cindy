// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { localNetworkStore } from '@/device-link/localNetworkStatus';
import {
  AGENT_NET_REENROLLMENT_APPROVAL_REASON,
  clearMobileAgentNetRefusal,
  mobileAgentNetIdentityRefusalReason,
  mobileAgentNetRefusalVisibleReason,
  recordMobileAgentNetRefusal,
} from '@/device-link/agentNetRefusal';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { registerMobileDeviceRejoin, type MobileDeviceRejoinResult } from '@/device-link/deviceRejoin';
import { i18n } from '@/i18n';

const pushMock = vi.hoisted(() => vi.fn());
const prefsState = vi.hoisted(() => ({
  value: { ready: true, enabled: true, onlyEncrypted: false, removed: false, generation: 1 },
  listeners: new Set<() => void>(),
}));

vi.mock('expo-router', () => ({ useFocusEffect: () => {} }));
vi.mock('react-native', () => ({
  Alert: { alert: () => {} },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children),
  StyleSheet: { create: (s: unknown) => s },
}));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => pushMock }));
vi.mock('@/components/ConnectionNoticeOverlay', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/ConnectionNoticeOverlay')>(),
  ConnectionNoticeOverlay: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('span', { 'data-testid': testID }, children),
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: { onPress(): void; label: string; testID: string } }) =>
    createElement('button', { onClick: action.onPress, 'data-testid': action.testID }, action.label),
  StatusDot: () => null,
}));
vi.mock('@/theme', () => ({ useThemedStyles: () => ({}) }));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ deviceId: 'phone-1', getAccessToken: async () => 'tok', apiFetch: vi.fn() }),
}));
vi.mock('@/config/env', () => ({
  MOBILE_VISUAL_MOCK_ENABLED: false,
  getOfficialAgentNetApiBaseUrl: () => 'https://agent-net.example.test',
  getOfficialDeviceLinkApiBaseUrl: () => 'https://dl.example.test',
  setDeviceLinkApiBaseOverride: vi.fn(),
}));
vi.mock('@/device-link/agentNetNative', () => ({
  MobileAgentNetEngine: { available: () => true },
}));
vi.mock('@/device-link/agentNetIdentity', () => ({
  ensureMobileAgentNetIdentity: vi.fn(),
}));
vi.mock('@/device-link/agentNetDirectoryCache', () => ({
  readMobileAgentNetDirectory: vi.fn(async () => null),
  writeMobileAgentNetDirectory: vi.fn(async () => undefined),
}));
vi.mock('@/device-link/agentNetPreferences', () => ({
  getMobileAgentNetPreferences: () => prefsState.value,
  setMobileAgentNetPreferences: vi.fn(async () => undefined),
  subscribeMobileAgentNetPreferences: (listener: () => void) => {
    prefsState.listeners.add(listener);
    return () => { prefsState.listeners.delete(listener); };
  },
  useMobileAgentNetPreferences: () => prefsState.value,
  waitForMobileAgentNetPreferences: async () => prefsState.value,
}));
vi.mock('@/session/SettingsGroupRows', () => ({
  SettingsGroup: ({ messages, children }: { messages?: Array<{ text: string; testID?: string } | null>; children?: ReactNode }) =>
    createElement(
      'div',
      null,
      ...(messages ?? []).filter(Boolean).map((item) =>
        createElement('p', { key: item!.testID ?? item!.text, 'data-testid': item!.testID }, item!.text),
      ),
      children,
    ),
  SettingsSwitchRow: () => null,
  ActionInfoRow: ({ label, onPress, testID }: { label: string; onPress(): void; testID?: string }) =>
    createElement('button', { onClick: onPress, 'data-testid': testID }, label),
}));

import { AgentNetRefusalBanner } from '@/device-link/AgentNetRefusalBanner';
import { AgentNetSettingsGroup } from '@/device-link/AgentNetSettingsGroup';

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  await i18n.changeLanguage('zh-CN');
  setMobileAuthOwner('user-1');
  setActiveSelfHostedRelay(null);
  prefsState.value = { ready: true, enabled: true, onlyEncrypted: false, removed: false, generation: 1 };
  localNetworkStore.update({ type: 'WIFI', isConnected: true });
  clearMobileAgentNetRefusal();
  pushMock.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  clearMobileAgentNetRefusal();
  setActiveSelfHostedRelay(null);
  setMobileAuthOwner(null);
  vi.useRealTimers();
});

describe('AgentNetRefusalBanner and AgentNetSettingsGroup', () => {
  it('surfaces refusal banner with deep-link to connection settings and hides when suppressed, offline, self-hosted, or cleared', () => {
    act(() => root.render(createElement(AgentNetRefusalBanner)));
    act(() => vi.advanceTimersByTime(3_000));
    expect(container.querySelector('[data-testid="agentNetRefusal.banner"]')).toBeNull();

    act(() => { recordMobileAgentNetRefusal(AGENT_NET_REENROLLMENT_APPROVAL_REASON); });
    act(() => vi.advanceTimersByTime(3_000));
    expect(mobileAgentNetIdentityRefusalReason()).toBe(AGENT_NET_REENROLLMENT_APPROVAL_REASON);
    expect(mobileAgentNetRefusalVisibleReason()).toBe(AGENT_NET_REENROLLMENT_APPROVAL_REASON);
    expect(container.querySelector('[data-testid="agentNetRefusal.title"]')?.textContent)
      .toBe(i18n.t('relay.agentNet.bannerTitle'));
    expect(container.querySelector('[data-testid="agentNetRefusal.copy"]')?.textContent)
      .toBe(i18n.t('relay.agentNet.bannerNeedsApprovalHint'));

    const openBtn = container.querySelector<HTMLButtonElement>('[data-testid="agentNetRefusal.openSettings"]');
    expect(openBtn).not.toBeNull();
    act(() => openBtn!.click());
    expect(pushMock).toHaveBeenCalledExactlyOnceWith('/settings/connection');

    act(() => { recordMobileAgentNetRefusal('HTTP_403'); });
    expect(container.querySelector('[data-testid="agentNetRefusal.copy"]')?.textContent)
      .toBe(i18n.t('relay.agentNet.bannerHint'));

    act(() => root.render(createElement(AgentNetRefusalBanner, { suppressed: true })));
    expect(container.querySelector('[data-testid="agentNetRefusal.banner"]')).toBeNull();

    act(() => root.render(createElement(AgentNetRefusalBanner, { suppressed: false })));
    act(() => vi.advanceTimersByTime(3_000));
    expect(container.querySelector('[data-testid="agentNetRefusal.banner"]')).not.toBeNull();

    act(() => localNetworkStore.update({ type: 'NONE', isConnected: false }));
    expect(container.querySelector('[data-testid="agentNetRefusal.banner"]')).toBeNull();
    act(() => localNetworkStore.update({ type: 'WIFI', isConnected: true }));
    act(() => vi.advanceTimersByTime(3_000));
    expect(container.querySelector('[data-testid="agentNetRefusal.banner"]')).not.toBeNull();

    act(() => setActiveSelfHostedRelay({
      relayId: 'r1',
      name: 'Self',
      baseUrl: 'https://relay.example.test',
      credential: 'cred',
      signing: null,
    }));
    expect(container.querySelector('[data-testid="agentNetRefusal.banner"]')).toBeNull();
    act(() => setActiveSelfHostedRelay(null));
    expect(mobileAgentNetIdentityRefusalReason()).toBeNull();
    act(() => { recordMobileAgentNetRefusal('HTTP_403'); });
    act(() => vi.advanceTimersByTime(3_000));
    expect(container.querySelector('[data-testid="agentNetRefusal.banner"]')).not.toBeNull();

    act(() => {
      prefsState.value = { ...prefsState.value, enabled: false };
      for (const listener of prefsState.listeners) listener();
    });
    expect(container.querySelector('[data-testid="agentNetRefusal.banner"]')).toBeNull();
    act(() => {
      prefsState.value = { ...prefsState.value, enabled: true };
      for (const listener of prefsState.listeners) listener();
    });
    act(() => vi.advanceTimersByTime(3_000));
    expect(container.querySelector('[data-testid="agentNetRefusal.banner"]')).not.toBeNull();

    act(() => clearMobileAgentNetRefusal());
    expect(container.querySelector('[data-testid="agentNetRefusal.banner"]')).toBeNull();
  });

  it('shows removal instructions in AgentNetSettingsGroup when refused for re-enrollment approval and after rejoin requires approval', async () => {
    const rejoinHandler = vi.fn(async (): Promise<MobileDeviceRejoinResult> => ({ agentNet: 'requires-approval' }));
    const dispose = registerMobileDeviceRejoin(rejoinHandler);
    try {
      act(() => { recordMobileAgentNetRefusal(AGENT_NET_REENROLLMENT_APPROVAL_REASON); });
      act(() => root.render(createElement(AgentNetSettingsGroup, { deviceName: 'iPhone' })));

      expect(container.querySelector('[data-testid="settings.agentNet.refused"]')?.textContent)
        .toBe(i18n.t('relay.agentNet.refusedNeedsApproval'));

      const rejoinButton = container.querySelector<HTMLButtonElement>('[data-testid="settings.agentNet.rejoin"]');
      expect(rejoinButton).not.toBeNull();
      await act(async () => {
        rejoinButton!.click();
        await Promise.resolve();
      });

      expect(rejoinHandler).toHaveBeenCalledOnce();
      expect(container.querySelector('[data-testid="settings.agentNet.message"]')?.textContent)
        .toBe(i18n.t('relay.agentNet.refusedRejoinRequiresRemoval'));
    } finally {
      dispose();
    }
  });
});
