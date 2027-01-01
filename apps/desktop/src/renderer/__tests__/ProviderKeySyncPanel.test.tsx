// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { ProviderKeyApprovalHost, ProviderKeySyncCell } from '@/components/settings/ProviderKeySyncPanel';
import { ProviderKeyEntryRow } from '@/components/settings/ProviderKeyEntryRow';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import zh from '@/i18n/locales/zh-CN/common.json';
import type { ProviderKeySyncView } from '../../shared/providerKeySyncView';
import type { ProviderUseView, ProviderUseViewEntry } from '../../shared/providerUseView';

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('@/hooks/useControllableDevices', () => ({ useControllableDevices: () => [] }));

const i18n = createInstance();
const copy = zh.settings.providers.use.keys;
const original = Object.getOwnPropertyDescriptor(window, 'electronAPI');
const actOnProviderKeySync = vi.fn();
let listener: (() => void) | undefined;
let current: ProviderUseView;

const view = (keys?: Partial<ProviderKeySyncView>): ProviderUseView => ({
  signedIn: true, enabled: true, known: true, forced: null, ready: true, selfDeviceId: 'laptop',
  devices: [
    { deviceId: 'laptop', name: '笔记本', platform: 'darwin', self: true, online: true },
    { deviceId: 'studio', name: '工作室', platform: 'darwin', self: false, online: true },
  ],
  entries: [],
  ...(keys ? { keys: { known: true, enabled: true, secure: true, approved: false, members: [], entries: {}, ...keys } } : {}),
}) as unknown as ProviderUseView;
const entry = { key: 'a1', kind: 'api', name: 'Acme', cells: {} } as unknown as ProviderUseViewEntry;

async function show(next: ProviderUseView) {
  current = next;
  await act(async () => { listener?.(); });
}
async function open(next: ProviderUseView, children = <><ProviderKeySyncCell /><ProviderKeyApprovalHost /></>) {
  current = next;
  render(<I18nextProvider i18n={i18n}><MemoryRouter><ConfirmDialogProvider>{children}</ConfirmDialogProvider></MemoryRouter></I18nextProvider>);
  await show(next);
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
  actOnProviderKeySync.mockImplementation(async () => current);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      maker: {
        getProviderUseView: async () => current,
        onProviderUseChanged: (next: () => void) => { listener = next; return () => { listener = undefined; }; },
        actOnProviderKeySync,
      },
    },
  });
});
afterEach(() => {
  cleanup();
  if (original) Object.defineProperty(window, 'electronAPI', original);
  else Reflect.deleteProperty(window, 'electronAPI');
});

it('shows nothing until this build and the table can sync keys', async () => {
  await open(view());
  expect(screen.queryByTestId('provider-key-sync-switch')).toBeNull();
  await show({ ...view({}), enabled: false });
  expect(screen.queryByTestId('provider-key-sync-switch')).toBeNull();
});

it('starts off, asks nothing more while off, and turns on from the switch', async () => {
  await open(view({ enabled: false }));
  const control = screen.getByTestId('provider-key-sync-switch');
  expect(control.getAttribute('aria-checked')).toBe('false');
  expect(screen.queryByTestId('provider-key-join')).toBeNull();
  await act(async () => { fireEvent.click(control); });
  expect(actOnProviderKeySync).toHaveBeenCalledWith({ type: 'set-enabled', enabled: true });
});

it('does not offer to turn on where keys cannot be stored safely', async () => {
  await open(view({ enabled: false, secure: false }));
  expect(screen.getByTestId('provider-key-sync-switch').hasAttribute('disabled')).toBe(true);
  expect(screen.getByText(copy.noSecureStorage)).toBeTruthy();
});

it('walks a new computer through the code and says why it failed', async () => {
  await open(view({}));
  await click(copy.join);
  expect(actOnProviderKeySync).toHaveBeenLastCalledWith({ type: 'join' });
  await show(view({ join: { phase: 'code', code: '123456', sourceDeviceId: 'studio', confirmed: false, allowed: false } }));
  expect(screen.getByTestId('provider-key-join').textContent).toContain('123 456');
  expect(screen.getByTestId('provider-key-join').textContent).toContain('工作室');
  await click(copy.same);
  expect(actOnProviderKeySync).toHaveBeenLastCalledWith({ type: 'join-answer', same: true });
  await show(view({ join: { phase: 'code', code: '123456', sourceDeviceId: 'studio', confirmed: true, allowed: false } }));
  expect(within(screen.getByTestId('provider-key-join')).queryByRole('button')).toBeNull();
  for (const reason of ['no-computer', 'declined', 'unavailable', 'remote-off', 'outdated', 'mismatch'] as const) {
    await show(view({ join: { phase: 'failed', reason } }));
    expect(screen.getByText(copy.failed[reason])).toBeTruthy();
  }
  expect(screen.getByRole('button', { name: copy.retry })).toBeTruthy();
});

it('offers to start over only when no approved computer can be reached, and asks first', async () => {
  await open(view({ join: { phase: 'failed', reason: 'declined' } }));
  expect(screen.queryByRole('button', { name: copy.startOver })).toBeNull();
  await show(view({ join: { phase: 'failed', reason: 'no-computer' } }));
  await click(copy.startOver);
  expect(actOnProviderKeySync).not.toHaveBeenCalled();
  const dialog = await screen.findByRole('alertdialog');
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: copy.startOver })); });
  expect(actOnProviderKeySync).toHaveBeenCalledWith({ type: 'start-over' });
});

it('asks on the computer that has the keys, answers once, and goes away when the request ends', async () => {
  const asking = { id: 'r1', deviceId: 'studio', code: '654321' };
  await open(view({ approved: true, members: ['laptop'], asking }));
  expect((await screen.findByRole('alertdialog')).textContent).toContain('654 321');
  await click(copy.deny);
  expect(actOnProviderKeySync.mock.calls).toEqual([[{ type: 'answer', id: 'r1', allow: false }]]);
  await show(view({ approved: true, members: ['laptop'], asking: { ...asking, id: 'r2' } }));
  await screen.findByRole('alertdialog');
  await show(view({ approved: true, members: ['laptop'] }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(actOnProviderKeySync).toHaveBeenCalledTimes(1);
});

it('lists approved computers and removes one only after confirming', async () => {
  await open(view({ approved: true, members: ['laptop', 'studio'] }));
  const studio = screen.getAllByTestId('provider-key-member')[1]!;
  expect(studio.textContent).toContain('工作室');
  await act(async () => { fireEvent.click(within(studio).getByRole('button', { name: copy.remove })); });
  expect(actOnProviderKeySync).not.toHaveBeenCalled();
  const dialog = await screen.findByRole('alertdialog');
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: copy.remove })); });
  expect(actOnProviderKeySync).toHaveBeenCalledWith({ type: 'remove-member', deviceId: 'studio' });
});

it('offers per provider what fits its state', async () => {
  const next = view({ approved: true, members: ['laptop', 'studio'], entries: { a1: 'own' } });
  await open(next, <ProviderKeyEntryRow entry={entry} view={next} />);
  await click(copy.useSynced);
  expect(actOnProviderKeySync).toHaveBeenLastCalledWith({ type: 'use-synced', entryKey: 'a1' });
  await click(copy.exclude);
  expect(actOnProviderKeySync).toHaveBeenLastCalledWith({ type: 'set-excluded', entryKey: 'a1', excluded: true });
  cleanup();
  const excluded = view({ approved: true, members: ['laptop', 'studio'], entries: { a1: 'excluded' } });
  await open(excluded, <ProviderKeyEntryRow entry={entry} view={excluded} />);
  expect(screen.queryByRole('button', { name: copy.useSynced })).toBeNull();
  await click(copy.include);
  expect(actOnProviderKeySync).toHaveBeenLastCalledWith({ type: 'set-excluded', entryKey: 'a1', excluded: false });
});
