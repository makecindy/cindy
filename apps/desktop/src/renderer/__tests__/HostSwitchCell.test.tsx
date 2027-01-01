// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { HostSwitchCell } from '@/components/settings/HostSwitchCell';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import zh from '@/i18n/locales/zh-CN/common.json';

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast }));

const i18n = createInstance();
const copy = zh.settings.hostSwitch;
const beta = zh.settings.betaChannel;
const original = Object.getOwnPropertyDescriptor(window, 'electronAPI');
const hostSwitch = { get: vi.fn(), set: vi.fn(), relaunch: vi.fn() };
const busy = vi.fn();
const control = () => screen.getByRole('switch');
const checked = () => control().getAttribute('aria-checked');

async function open(enabled: boolean, { failed = false, postponed = false, postponedReason }: {
  failed?: boolean;
  postponed?: boolean;
  postponedReason?: 'check' | 'busy' | 'unsent' | 'sharing' | 'self-hosted-relay' | 'not-in-applications';
} = {}) {
  hostSwitch.get.mockResolvedValue({ enabled, failed, postponed, ...(postponedReason ? { postponedReason } : {}) });
  render(<I18nextProvider i18n={i18n}><MemoryRouter><ConfirmDialogProvider><HostSwitchCell /></ConfirmDialogProvider></MemoryRouter></I18nextProvider>);
  await waitFor(() => expect(control().hasAttribute('disabled')).toBe(false));
}
async function click(name: string) {
  const button = await screen.findByRole('button', { name });
  await act(async () => { fireEvent.click(button); });
}

beforeAll(async () => {
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } }, interpolation: { escapeValue: false } });
});
beforeEach(() => {
  vi.resetAllMocks();
  hostSwitch.set.mockImplementation(async (enabled: boolean) => ({ enabled, failed: false, postponed: false }));
  busy.mockResolvedValue(false);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { hostSwitch, anyActivityBlockingRelaunch: busy } });
});
afterEach(() => {
  cleanup();
  if (original) Object.defineProperty(window, 'electronAPI', original);
  else Reflect.deleteProperty(window, 'electronAPI');
});

it('saves nothing until the user agrees that there is no way back', async () => {
  await open(false);
  fireEvent.click(control());
  expect(await screen.findByText(copy.confirmDescription)).toBeTruthy();
  await click(zh.commonUi.confirmDialog.cancel);
  expect(hostSwitch.set).not.toHaveBeenCalled();
  expect(hostSwitch.relaunch).not.toHaveBeenCalled();
  expect(checked()).toBe('false');
});

it('saves the choice and restarts once the user agrees', async () => {
  await open(false);
  fireEvent.click(control());
  await click(copy.confirmAction);
  await waitFor(() => expect(hostSwitch.relaunch).toHaveBeenCalledOnce());
  expect(hostSwitch.set).toHaveBeenCalledExactlyOnceWith(true);
  expect(checked()).toBe('true');
});

it.each([true, 'unknown'] as const)('asks before restarting over running work (%s) and keeps the choice for the next start', async state => {
  if (state === 'unknown') busy.mockRejectedValue(new Error('no answer'));
  else busy.mockResolvedValue(true);
  await open(false);
  fireEvent.click(control());
  await click(copy.confirmAction);
  await click(beta.restartLater);
  expect(hostSwitch.set).toHaveBeenCalledExactlyOnceWith(true);
  expect(hostSwitch.relaunch).not.toHaveBeenCalled();
  expect(checked()).toBe('true');
});

it('says why it turned itself off until the user tries again', async () => {
  await open(false, { failed: true });
  expect(screen.getByText(copy.notStarted)).toBeTruthy();
  expect(screen.queryByText(copy.description)).toBeNull();
  fireEvent.click(control());
  await click(copy.confirmAction);
  await screen.findByText(copy.description);
  expect(screen.queryByText(copy.notStarted)).toBeNull();
});

it('says that the switch waits for the next start, until the user turns it off', async () => {
  await open(true, { postponed: true });
  expect(screen.getByText(zh.profileHandover.SWITCH_POSTPONED)).toBeTruthy();
  expect(checked()).toBe('true');
  await act(async () => { fireEvent.click(control()); });
  await screen.findByText(copy.description);
  expect(screen.queryByText(zh.profileHandover.SWITCH_POSTPONED)).toBeNull();
});

it.each([
  ['unsent content', 'unsent', zh.profileHandover.SWITCH_POSTPONED_UNSENT],
  ['sharing models', 'sharing', zh.profileHandover.SWITCH_POSTPONED_SHARING],
  ['self-hosted relay', 'self-hosted-relay', zh.profileHandover.SWITCH_POSTPONED_SELF_HOSTED_RELAY],
  ['not in Applications folder', 'not-in-applications', zh.profileHandover.SWITCH_POSTPONED_NOT_IN_APPLICATIONS],
] as const)('says that %s postponed the switch, until the user turns it off', async (_, postponedReason, text) => {
  await open(true, { postponed: true, postponedReason });
  expect(screen.getByText(text)).toBeTruthy();
  expect(checked()).toBe('true');
  await act(async () => { fireEvent.click(control()); });
  await screen.findByText(copy.description);
  expect(screen.queryByText(text)).toBeNull();
});

it('says that running sessions postponed the switch, until the user turns it off', async () => {
  await open(true, { postponed: true, postponedReason: 'busy' });
  expect(screen.getByText(zh.profileHandover.SWITCH_POSTPONED_BUSY)).toBeTruthy();
  expect(checked()).toBe('true');
  await act(async () => { fireEvent.click(control()); });
  await screen.findByText(copy.description);
  expect(screen.queryByText(zh.profileHandover.SWITCH_POSTPONED_BUSY)).toBeNull();
});

it('turns off right away without a restart', async () => {
  await open(true);
  await act(async () => { fireEvent.click(control()); });
  expect(hostSwitch.set).toHaveBeenCalledExactlyOnceWith(false);
  expect(toast.success).toHaveBeenCalledExactlyOnceWith(copy.disabled);
  expect(checked()).toBe('false');
  expect(hostSwitch.relaunch).not.toHaveBeenCalled();
});

it('shows a failure, keeps the old state and does not restart', async () => {
  await open(false);
  hostSwitch.set.mockRejectedValue(new Error('disk details'));
  fireEvent.click(control());
  await click(copy.confirmAction);
  await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(copy.failed));
  expect(checked()).toBe('false');
  expect(hostSwitch.relaunch).not.toHaveBeenCalled();
});
