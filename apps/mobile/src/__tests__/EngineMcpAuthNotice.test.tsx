// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { EngineMcpAuthNotice } from '@/session/EngineMcpAuthNotice';

const invoke = vi.hoisted(() => vi.fn());
const listeners = vi.hoisted(() => new Set<(deviceId: string) => void>());
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => ({ invoke }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  subscribeRemoteEngineMcpAuthChanged: (listener: (deviceId: string) => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null } }));
vi.mock('@/components/ErrorNotice', () => ({
  ErrorNotice: ({ message, description, actions, onDismiss, dismissLabel, dismissDisabled }: {
    message: string; description?: string; actions?: ReactNode; onDismiss(): void; dismissLabel: string; dismissDisabled: boolean;
  }) => createElement('section', { role: 'alert' }, createElement('h1', null, message), createElement('p', null, description),
    actions, createElement('button', { 'aria-label': dismissLabel, onClick: onDismiss, disabled: dismissDisabled })),
  ErrorNoticeAction: ({ label, onPress, disabled }: { label: string; onPress(): void; disabled: boolean }) =>
    createElement('button', { 'aria-label': label, onClick: onPress, disabled }),
}));

const ID = '0123456789abcdef0123456789abcdef';
const notice = {
  id: ID, service: 'docs', engine: 'codex', reason: 'expired', state: 'needs-login', action: 'login',
  computer: null, overSsh: false, loginFailed: false, sessionIds: ['task'],
};
let notices: unknown[] = [];
const text = (key: string, params: Record<string, unknown> = {}) =>
  i18n.t(`session.engineMcpAuth.${key}`, { engine: 'Codex', computer: 'Studio', service: 'docs', ...params });
const show = (props: Partial<Parameters<typeof EngineMcpAuthNotice>[0]> = {}) =>
  render(<EngineMcpAuthNotice deviceId="mac" deviceName="Studio" sessionId="task" online {...props} />);
const push = (deviceId: string) => act(async () => { for (const listener of listeners) listener(deviceId); });

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  notices = [notice];
  invoke.mockReset();
  invoke.mockImplementation(async (_device: string, channel: string) => {
    if (channel === 'engine-mcp-auth:list') return { notices };
    if (channel === 'engine-mcp-auth:dismiss') { notices = []; return { dismissed: true }; }
    notices = [{ ...notice, state: 'waiting', action: 'none' }];
    return { status: 'opened' };
  });
});
afterEach(cleanup);

it('names the service and the computer, then opens login on that computer', async () => {
  show();
  expect(await screen.findByText('docs 需要重新登录')).toBeTruthy();
  expect(screen.getByText(text('loginOn')).textContent).toContain('Studio');
  fireEvent.click(screen.getByRole('button', { name: text('button') }));
  expect(await screen.findByText(text('waitingOn'))).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith('mac', 'engine-mcp-auth:login', [{ id: ID, sessionId: 'task' }]);
  expect(screen.queryByRole('button', { name: text('button') })).toBeNull();
});

it('dismisses on the computer so both screens agree', async () => {
  show();
  fireEvent.click(await screen.findByRole('button', { name: text('dismiss') }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(invoke).toHaveBeenCalledWith('mac', 'engine-mcp-auth:dismiss', [{ id: ID }]);
});

it('disappears when the computer reports recovery and ignores other computers', async () => {
  show();
  await screen.findByRole('alert');
  notices = [];
  await push('other');
  expect(screen.getByRole('alert')).toBeTruthy();
  await push('mac');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('shows only the services of the open task', async () => {
  notices = [{ ...notice, sessionIds: ['another'] }];
  show();
  await waitFor(() => expect(invoke).toHaveBeenCalled());
  await act(async () => {});
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([
  ['start-task', 'startTaskOn', 'Studio'],
  ['other-computer', 'otherComputerOn', 'Build box'],
])('explains where to go without a dead button for %s', async (action, key, computer) => {
  notices = [{ ...notice, action, computer: computer === 'Studio' ? null : computer }];
  show();
  expect(await screen.findByText(text(key, { computer }))).toBeTruthy();
  expect(screen.queryByRole('button', { name: text('button') })).toBeNull();
});

it('does not name the connecting computer as the one that runs an SSH task', async () => {
  notices = [{ ...notice, action: 'other-computer', overSsh: true }];
  show();
  expect((await screen.findByText(text('otherComputer'))).textContent).not.toContain('Studio');
});

it('tells the user to open a new task after login and counts further services', async () => {
  notices = [{ ...notice, id: `${ID}:reopen`, state: 'reopen-task', action: 'none' }, { ...notice, id: 'f'.repeat(32) }];
  show();
  expect(await screen.findByText('docs 已登录')).toBeTruthy();
  const description = screen.getByRole('alert').querySelector('p')!.textContent;
  expect(description).toBe(`${text('reopenOn')}\n${text('more', { count: 1 })}`);
});

it('shows nothing when the desktop is older, offline, or replies with something unknown', async () => {
  invoke.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] engine-mcp-auth:list'));
  show();
  await act(async () => {});
  expect(screen.queryByRole('alert')).toBeNull();
  cleanup();
  invoke.mockResolvedValueOnce({ notices: [{ id: ID }] });
  show();
  await act(async () => {});
  expect(screen.queryByRole('alert')).toBeNull();
  cleanup();
  invoke.mockClear();
  show({ online: false });
  expect(invoke).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('says so when the login page could not be opened', async () => {
  show();
  invoke.mockResolvedValueOnce({ status: 'open-failed' });
  fireEvent.click(await screen.findByRole('button', { name: text('button') }));
  expect(await screen.findByText(text('requestFailed'))).toBeTruthy();
});
