// @vitest-environment jsdom
/** Real settings switch → production preparation → rendered SettingsGroup footer; native boundaries are in-memory.
 * #15704: a listed phone whose identity enrollment is refused must remain off and explain the refusal.
 * This isolates the client presentation; it does not reproduce the reporter's iPhone or mutate any membership. Tier: unit.
 */
import React, { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  identity: vi.fn(), directory: vi.fn(), local: vi.fn(), save: vi.fn(),
  apiFetch: vi.fn(), token: vi.fn(), refused: false,
  preferences: { ready: true, enabled: false, onlyEncrypted: false, removed: false },
}));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const View = ({ children, testID }: { children?: ReactNode; testID?: string }) => createElement('div', { 'data-testid': testID }, children);
  const Text = ({ children, testID }: { children?: ReactNode; testID?: string }) => createElement('span', { 'data-testid': testID }, children);
  return { View, Text, Pressable: ({ children, testID, onPress, disabled }: { children?: ReactNode; testID?: string; onPress(): void; disabled?: boolean }) =>
    createElement('button', { 'data-testid': testID, onClick: onPress, disabled }, children),
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 }, Alert: { alert: vi.fn() } };
});
vi.mock('@/platform/chrome', () => ({ NativeSwitch: ({ testID, value, disabled, onValueChange }: {
  testID?: string; value: boolean; disabled?: boolean; onValueChange(value: boolean): void;
}) => <button data-testid={testID} role="switch" aria-checked={value} disabled={disabled} onClick={() => onValueChange(!value)} /> }));
vi.mock('lucide-react-native', () => ({ ChevronDown: () => null, ChevronRight: () => null, ChevronUp: () => null }));
vi.mock('@/session/listDisclosureTransition', async () => ({ DisclosureItem: (await import('react-native')).View }));
vi.mock('@/theme', async () => {
  const { lightColors } = await import('@/theme/tokens');
  return { useTheme: () => ({ colors: lightColors }), useThemedStyles: (make: (colors: typeof lightColors) => unknown) => make(lightColors) };
});
vi.mock('@/theme/ThemeProvider', async () => {
  const { lightColors } = await import('@/theme/tokens');
  return { useTheme: () => ({ colors: lightColors }) };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ deviceId: 'fixture-phone', getAccessToken: h.token, apiFetch: h.apiFetch }) }));
vi.mock('@/config/env', () => ({ MOBILE_VISUAL_MOCK_ENABLED: false, getOfficialAgentNetApiBaseUrl: () => 'https://agent.example.invalid',
  getOfficialDeviceLinkApiBaseUrl: () => 'https://link.example.invalid' }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({ getActiveSelfHostedRelay: () => null }));
vi.mock('@/device-link/agentNetNative', () => ({ MobileAgentNetEngine: { available: () => true } }));
vi.mock('@/device-link/agentNetIdentity', () => ({ ensureMobileAgentNetIdentity: h.identity }));
vi.mock('@/device-link/agentNetDirectoryCache', () => ({ readMobileAgentNetDirectory: h.local, writeMobileAgentNetDirectory: vi.fn() }));
vi.mock('@/device-link/agentNetPreferences', () => ({ useMobileAgentNetPreferences: () => h.preferences,
  setMobileAgentNetPreferences: h.save, waitForMobileAgentNetPreferences: () => Promise.resolve() }));
vi.mock('@/device-link/agentNetRefusal', () => ({ useMobileAgentNetIdentityRefused: () => h.refused }));
vi.mock('@/api/client', () => ({ ApiError: class extends Error {} }));

import { AgentNetSettingsGroup } from '@/device-link/AgentNetSettingsGroup';
import { i18n } from '@/i18n';
import { I18nextProvider } from 'react-i18next';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { registerMobileDeviceRejoin } from '@/device-link/deviceRejoin';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root, container: HTMLDivElement;
const logs: unknown[] = [];
beforeEach(async () => {
  vi.clearAllMocks(); logs.length = 0;
  h.preferences = { ready: true, enabled: false, onlyEncrypted: false, removed: false }; h.refused = false;
  h.apiFetch.mockResolvedValue({ devices: [{ deviceId: 'fixture-phone' }] });
  h.identity.mockResolvedValue({ api: { directory: h.directory } }); h.directory.mockResolvedValue({}); h.local.mockResolvedValue(null);
  h.save.mockResolvedValue(undefined);
  setMobileDebugSink((level, scope, args) => logs.push({ level, scope, args }));
  await i18n.changeLanguage('en');
  container = document.createElement('div'); root = createRoot(container);
  await act(async () => root.render(<I18nextProvider i18n={i18n}><AgentNetSettingsGroup deviceName="Fixture phone" /></I18nextProvider>));
});
afterEach(() => { act(() => root.unmount()); setMobileDebugSink(undefined); });
async function enable() { await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="settings.agentNet.enabled.switch"]')!.click()); }

it('explains a known enrollment refusal in the real settings footer without enabling or retrying', async () => {
  h.identity.mockRejectedValue(Object.assign(new Error('private certificate and request body'), { status: 403, code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL' }));
  await enable();
  expect(container.querySelector('[data-testid="settings.agentNet.message"]')?.textContent).toContain('DEVICE_REENROLLMENT_REQUIRES_APPROVAL');
  expect(container.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false');
  expect(h.save).not.toHaveBeenCalled(); expect(h.identity).toHaveBeenCalledOnce(); expect(h.directory).not.toHaveBeenCalled();
  expect(container.textContent).toContain(i18n.t('relay.agentNet.steps.identity'));
  expect(logs).toEqual([{ level: 'warn', scope: 'device-link', args: ['agent-net settings change failed',
    { step: 'identity', code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', status: 403 }] }]);
  expect(container.textContent).not.toContain('private certificate');
});

it.each([
  { phase: 'directory', cacheFails: false, label: 'relay.agentNet.steps.directory' },
  { phase: 'directoryCache', cacheFails: true, label: 'relay.agentNet.steps.directoryCache' },
])('reports the actual $phase failure without exposing unknown exception fields', async ({ phase, cacheFails, label }) => {
  h.directory.mockRejectedValue(Object.assign(new Error('private request'), { status: 503, code: 'PRIVATE_DEVICE_ID' }));
  if (cacheFails) h.local.mockRejectedValue(new Error('private local path'));
  await enable();
  expect(container.querySelector('[data-testid="settings.agentNet.message"]')?.textContent)
    .toBe(i18n.t('relay.agentNet.failedAt', { step: i18n.t(label) }));
  expect(h.save).not.toHaveBeenCalled();
  expect(logs).toEqual([{ level: 'warn', scope: 'device-link', args: ['agent-net settings change failed',
    { step: phase, code: 'FAILED', ...(cacheFails ? {} : { status: 503 }) }] }]);
});

it('preserves offline directory fallback and the requested preference patch', async () => {
  h.directory.mockRejectedValue(new Error('offline')); h.local.mockResolvedValue({});
  await enable();
  expect(h.save).toHaveBeenCalledExactlyOnceWith({ enabled: true });
  expect(container.querySelector('[data-testid="settings.agentNet.message"]')).toBeNull(); expect(logs).toEqual([]);
});

it('distinguishes a preference write failure from a relay or identity failure', async () => {
  h.save.mockRejectedValue(new Error('private storage error'));
  await enable();
  expect(container.querySelector('[data-testid="settings.agentNet.message"]')?.textContent)
    .toBe(i18n.t('relay.agentNet.failedAt', { step: i18n.t('relay.agentNet.steps.preferences') }));
  expect(h.save).toHaveBeenCalledExactlyOnceWith({ enabled: true });
  expect(logs).toEqual([{ level: 'warn', scope: 'device-link', args: ['agent-net settings change failed', { step: 'preferences', code: 'FAILED' }] }]);
});

it('keeps a failed official rejoin to one attempt and shows the existing fallback outcome', async () => {
  h.apiFetch.mockResolvedValue({ devices: [] });
  const rejoin = vi.fn(async () => ({ agentNet: 'unavailable' as const }));
  const dispose = registerMobileDeviceRejoin(rejoin);
  try {
    await enable();
    expect(rejoin).toHaveBeenCalledExactlyOnceWith({ agentNet: true, reconnect: false });
    expect(h.identity).not.toHaveBeenCalled(); expect(h.save).not.toHaveBeenCalled();
    expect(container.textContent).toContain(i18n.t('deviceLink.rejoin.agentNetUnavailable'));
    expect(container.textContent).toContain(i18n.t('relay.agentNet.steps.rejoin'));
  } finally { dispose(); }
});

it('does not publish an old account’s failure after the account changes', async () => {
  let reject!: (error: Error) => void;
  h.identity.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
  await enable();
  setMobileAuthOwner('other-fixture-account');
  await act(async () => reject(new Error('private old account error')));
  expect(h.save).not.toHaveBeenCalled(); expect(logs).toEqual([]);
  expect(container.querySelector('[data-testid="settings.agentNet.message"]')).toBeNull();
});

it('shows the specific refusal for the existing rejoin action without changing encryption', async () => {
  h.preferences = { ready: true, enabled: true, onlyEncrypted: true, removed: false }; h.refused = true;
  await act(async () => root.render(<I18nextProvider i18n={i18n}><AgentNetSettingsGroup deviceName="Fixture phone" /></I18nextProvider>));
  const rejoin = vi.fn(async () => { throw Object.assign(new Error('private certificate'), { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', status: 403 }); });
  const dispose = registerMobileDeviceRejoin(rejoin);
  try {
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="settings.agentNet.rejoin"]')!.click());
    expect(container.querySelector('[data-testid="settings.agentNet.message"]')?.textContent).toBe(i18n.t('relay.agentNet.approvalRequired'));
    expect(h.save).not.toHaveBeenCalled(); expect(rejoin).toHaveBeenCalledExactlyOnceWith({ agentNet: true, reconnect: true });
    expect(container.querySelector('[data-testid="settings.agentNet.onlyEncrypted.switch"]')?.getAttribute('aria-checked')).toBe('true');
    expect(logs).toEqual([{ level: 'warn', scope: 'device-link', args: ['agent-net rejoin after refusal failed',
      { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', status: 403 }] }]);
  } finally { dispose(); }
});
