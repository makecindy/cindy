// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { i18n } from '@/i18n';

const fake = vi.hoisted(() => ({
  auth: {
    deviceId: 'phone-1' as string | null,
    getAccessToken: async () => 'unit-test-not-a-real-token',
    apiFetch: vi.fn(async (): Promise<{ devices: { deviceId: string }[] }> => ({
      devices: [{ deviceId: 'phone-1' }, { deviceId: 'desktop-1' }],
    })),
  },
  preferences: { ready: true, enabled: false, onlyEncrypted: false, removed: false, undecided: false, generation: 1 },
  setPreferences: vi.fn(async () => undefined),
  identity: vi.fn(),
  readDirectory: vi.fn(async () => null),
  writeDirectory: vi.fn(async () => undefined),
  nativeAvailable: true,
}));

vi.mock('expo-router', () => ({ useFocusEffect: () => {} }));
vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => fake.auth }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  setMobileAuthOwner: vi.fn(),
  getMobileAuthOwner: () => ({ accountId: 'unit-account', accountKey: 'unit-account-key', generation: 1 }),
  isMobileAuthOwnerCurrent: () => true,
}));
vi.mock('@/config/env', () => ({
  MOBILE_VISUAL_MOCK_ENABLED: false,
  getOfficialAgentNetApiBaseUrl: () => 'https://agent-net.example.test',
  getOfficialDeviceLinkApiBaseUrl: () => 'https://device-link.example.test',
  setDeviceLinkApiBaseOverride: vi.fn(),
}));
vi.mock('@/debug/visualMock', () => ({
  getVisualMockAgentNetPreferences: () => ({ enabled: false, onlyEncrypted: false }),
  setVisualMockAgentNetPreferences: vi.fn(),
  subscribeVisualMockAgentNetPreferences: () => () => undefined,
}));
vi.mock('@/api/client', () => ({
  ApiError: class extends Error {
    constructor(readonly code: string, readonly status: number, message: string) { super(message); }
  },
}));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  getActiveSelfHostedRelay: () => null,
  getSelfHostedRelayRouteGeneration: () => 0,
  subscribeSelfHostedRelayRoute: () => () => undefined,
}));
vi.mock('@/device-link/agentNetNative', () => ({
  MobileAgentNetEngine: { available: () => fake.nativeAvailable },
}));
vi.mock('@/device-link/agentNetIdentity', () => ({
  ensureMobileAgentNetIdentity: fake.identity,
}));
vi.mock('@/device-link/agentNetDirectoryCache', () => ({
  readMobileAgentNetDirectory: fake.readDirectory,
  writeMobileAgentNetDirectory: fake.writeDirectory,
}));
vi.mock('@/device-link/agentNetPreferences', () => ({
  getMobileAgentNetPreferences: () => fake.preferences,
  setMobileAgentNetPreferences: fake.setPreferences,
  subscribeMobileAgentNetPreferences: () => () => undefined,
  useMobileAgentNetPreferences: () => fake.preferences,
  waitForMobileAgentNetPreferences: async () => fake.preferences,
}));
vi.mock('@/device-link/agentNetRefusal', () => ({
  isMobileAgentNetReenrollmentApprovalReason: (reason: string | null) => reason === 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL',
  useMobileAgentNetIdentityRefusalReason: () => null,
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
  SettingsSwitchRow: ({ label, onValueChange, disabled, testID }: {
    label: string; onValueChange?(value: boolean): void; disabled?: boolean; testID?: string;
  }) => createElement('button', { disabled, 'data-testid': testID, onClick: () => onValueChange?.(true) }, label),
  ActionInfoRow: () => null,
}));

import { AgentNetSettingsGroup } from '@/device-link/AgentNetSettingsGroup';
import { registerMobileDeviceRejoin, type MobileDeviceRejoinResult } from '@/device-link/deviceRejoin';

let container: HTMLDivElement;
let root: Root | null = null;
let logs: unknown[][];
let disposeRejoin: (() => void) | null = null;

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage('zh-CN');
  setMobileAuthOwner('unit-account');
  fake.auth.deviceId = 'phone-1';
  fake.auth.apiFetch.mockReset().mockResolvedValue({
    devices: [{ deviceId: 'phone-1' }, { deviceId: 'desktop-1' }],
  });
  fake.preferences = { ready: true, enabled: false, onlyEncrypted: false, removed: false, undecided: false, generation: 1 };
  fake.setPreferences.mockReset().mockResolvedValue(undefined);
  fake.identity.mockReset();
  fake.readDirectory.mockReset().mockResolvedValue(null);
  fake.writeDirectory.mockReset().mockResolvedValue(undefined);
  fake.nativeAvailable = true;
  logs = [];
  setMobileDebugSink((_level, _scope, args) => { logs.push(args); });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  const mounted = root;
  root = null;
  if (mounted) act(() => mounted.unmount());
  container?.remove();
  disposeRejoin?.();
  disposeRejoin = null;
  setMobileDebugSink(undefined);
  setMobileAuthOwner(null);
});

async function turnOn() {
  await act(async () => {
    root!.render(createElement(AgentNetSettingsGroup, { deviceName: 'Phone' }));
  });
  const button = container.querySelector<HTMLButtonElement>('[data-testid="settings.agentNet.enabled"]');
  expect(button).not.toBeNull();
  await act(async () => {
    button!.click();
    await new Promise<void>(resolve => { setImmediate(resolve); });
  });
}

it('logs the identity enrollment stage and fixed code when enabling is refused', async () => {
  fake.identity.mockRejectedValueOnce(Object.assign(
    new Error('secret raw body /Users/unit/private'),
    { status: 403, code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL' },
  ));
  await turnOn();
  expect(container.querySelector('[data-testid="settings.agentNet.message"]')?.textContent)
    .toBe(i18n.t('relay.agentNet.refusedRejoinRequiresRemoval'));
  expect(logs).toEqual([['agent-net enable failed', {
    stage: 'identity',
    code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL',
  }]]);
  expect(JSON.stringify(logs)).not.toContain('/Users/unit/private');
  expect(JSON.stringify(logs)).not.toContain('secret raw body');
});

it('logs the directory stage without copying the transport error text or account details', async () => {
  fake.identity.mockResolvedValueOnce({
    api: { directory: vi.fn(async () => { throw new Error('Network request failed for https://relay.invalid/private?account=unit-account'); }) },
  });
  await turnOn();
  expect(container.querySelector('[data-testid="settings.agentNet.message"]')?.textContent)
    .toBe(i18n.t('relay.agentNet.failed'));
  expect(logs).toEqual([['agent-net enable failed', { stage: 'directory', code: 'FAILED' }]]);
  expect(JSON.stringify(logs)).not.toContain('relay.invalid');
  expect(JSON.stringify(logs)).not.toContain('unit-account');
});

it('logs the rejoin stage and fixed refusal code when a removed phone cannot rejoin', async () => {
  fake.auth.apiFetch.mockResolvedValueOnce({ devices: [{ deviceId: 'desktop-1' }] });
  disposeRejoin = registerMobileDeviceRejoin(async (): Promise<MobileDeviceRejoinResult> => ({ agentNet: 'unavailable' }));
  await turnOn();
  expect(container.querySelector('[data-testid="settings.agentNet.message"]')?.textContent)
    .toBe(i18n.t('deviceLink.rejoin.agentNetUnavailable'));
  expect(logs).toEqual([['agent-net enable failed', {
    stage: 'rejoin',
    code: 'AGENT_NET_REJOIN_UNAVAILABLE',
  }]]);
});

it('logs the preferences stage without copying storage error text', async () => {
  fake.identity.mockResolvedValueOnce({ api: { directory: vi.fn(async () => []) } });
  fake.setPreferences.mockRejectedValueOnce(new Error('AsyncStorage failed at /var/mobile/unit/secret for phone-1'));
  await turnOn();
  expect(container.querySelector('[data-testid="settings.agentNet.message"]')?.textContent)
    .toBe(i18n.t('relay.agentNet.failed'));
  expect(logs).toEqual([['agent-net enable failed', { stage: 'preferences', code: 'FAILED' }]]);
  expect(JSON.stringify(logs)).not.toContain('/var/mobile/unit/secret');
  expect(JSON.stringify(logs)).not.toContain('phone-1');
});

it('logs FAILED without copying an unknown uppercase error message', async () => {
  fake.identity.mockRejectedValueOnce(new Error('PRIVATE_SAMPLE'));
  await turnOn();
  expect(container.querySelector('[data-testid="settings.agentNet.message"]')?.textContent)
    .toBe(i18n.t('relay.agentNet.failed'));
  expect(logs).toEqual([['agent-net enable failed', { stage: 'identity', code: 'FAILED' }]]);
  expect(JSON.stringify(logs)).not.toContain('PRIVATE_SAMPLE');
});

it('logs FAILED without copying an unknown uppercase error code', async () => {
  fake.identity.mockRejectedValueOnce(Object.assign(new Error('request failed'), { code: 'PRIVATE_SAMPLE' }));
  await turnOn();
  expect(container.querySelector('[data-testid="settings.agentNet.message"]')?.textContent)
    .toBe(i18n.t('relay.agentNet.failed'));
  expect(logs).toEqual([['agent-net enable failed', { stage: 'identity', code: 'FAILED' }]]);
  expect(JSON.stringify(logs)).not.toContain('PRIVATE_SAMPLE');
});

it('logs FAILED without an HTTP status derived reason code', async () => {
  fake.identity.mockRejectedValueOnce(Object.assign(new Error('request failed'), { status: 418 }));
  await turnOn();
  expect(container.querySelector('[data-testid="settings.agentNet.message"]')?.textContent)
    .toBe(i18n.t('relay.agentNet.failed'));
  expect(logs).toEqual([['agent-net enable failed', { stage: 'identity', code: 'FAILED' }]]);
  expect(JSON.stringify(logs)).not.toContain('HTTP_418');
});
