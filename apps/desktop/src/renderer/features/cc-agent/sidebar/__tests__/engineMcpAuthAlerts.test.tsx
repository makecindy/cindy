// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EngineMcpAuthNotice } from '@cindy/maker-shared/engine-mcp-auth';
import type { Session } from '@/lib/ccAgent.types';

const owner = vi.hoisted(() => ({ dataOwnerId: 'me', dataOwnerGeneration: 1 }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => owner }));
vi.mock('@/contexts/PrRefsContext', () => ({ useLocalPrAuthAlerts: () => ({}) }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }));
vi.mock('@/features/cc-agent/GithubAccountCard', () => ({ GithubAccountCard: () => null }));
vi.mock('@/contexts/dataOwnerGeneration', async original => ({ ...await original<object>(), isDataOwnerPushCurrent: () => true }));
vi.mock('@/lib/remoteDataOwnerPushFence', () => ({ isDeviceLinkRemotePushCurrent: () => true }));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('react-i18next', async original => ({
  ...await original<object>(),
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => `${key.split('.').slice(-1)[0]}${params?.service ? `:${params.service}` : ''}${params?.computer ? `@${params.computer}` : ''}`,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

import { EnvironmentHealthStrip } from '../EnvironmentHealthStrip';
import { useEnvironmentHealthAlerts } from '../useEnvironmentHealthAlerts';

const ID = '0123456789abcdef0123456789abcdef';
const base: EngineMcpAuthNotice = {
  id: ID, service: 'docs', engine: 'codex', reason: 'expired', state: 'needs-login', action: 'login',
  computer: null, overSsh: false, loginFailed: false, sessionIds: ['task'],
};
const remoteTask = { id: 'remote', status: 'active', deviceLinkDeviceId: 'studio', deviceLinkDeviceName: 'Studio' } as Session;
let local: EngineMcpAuthNotice[];
let remote: EngineMcpAuthNotice[];
let changed: () => void;
let pushed: (push: { deviceId: string; channel: string }) => void;
const login = vi.fn(async () => ({ status: 'opened' }));
const dismiss = vi.fn(async () => { local = []; return { dismissed: true }; });
const invoke = vi.fn(async (_device: string, channel: string): Promise<unknown> => {
  if (channel === 'engine-mcp-auth:dismiss') { remote = []; return { dismissed: true }; }
  return channel === 'engine-mcp-auth:list' ? { notices: remote } : { status: 'opened' };
});

function Harness({ sessions = [] }: { sessions?: Session[] }): ReactNode {
  const { alerts, onAction, onDismiss } = useEnvironmentHealthAlerts({ enabled: true, localSessions: sessions });
  return <EnvironmentHealthStrip alerts={alerts} onAction={onAction} onDismiss={onDismiss} />;
}

beforeEach(() => {
  local = [];
  remote = [];
  vi.clearAllMocks();
  vi.stubGlobal('electronAPI', {
    engineMcpAuth: {
      list: async () => ({ notices: local }), login, dismiss,
      onChanged: (listener: () => void) => { changed = listener; return () => {}; },
    },
    deviceLink: {
      invoke, onPresenceChanged: () => () => {},
      onRemotePush: (listener: typeof pushed) => { pushed = listener; return () => {}; },
    },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows the service, starts login, and leaves by itself on recovery', async () => {
  local = [base];
  render(<Harness />);
  expect(await screen.findByText('expiredTitle:docs')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'engineMcpLogin' }));
  await waitFor(() => expect(login).toHaveBeenCalledWith({ id: ID }));
  local = [{ ...base, state: 'waiting', action: 'none' }];
  await act(async () => changed());
  expect(screen.queryByRole('button', { name: 'engineMcpLogin' })).toBeNull();
  local = [];
  await act(async () => changed());
  expect(screen.queryByText('expiredTitle:docs')).toBeNull();
});

it('stays dismissed for the lapse and may remind again after a recovery', async () => {
  local = [base];
  render(<Harness />);
  await screen.findByText('expiredTitle:docs');
  fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
  await waitFor(() => expect(dismiss).toHaveBeenCalledWith({ id: ID }));
  await waitFor(() => expect(screen.queryByText('expiredTitle:docs')).toBeNull());
  await act(async () => changed());
  local = [base];
  await act(async () => changed());
  expect(screen.getByText('expiredTitle:docs')).toBeTruthy();
});

it('acts on the computer that runs the task and names it', async () => {
  remote = [base];
  render(<Harness sessions={[remoteTask]} />);
  expect(await screen.findByText('loginOn@Studio')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'engineMcpLogin' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('studio', 'engine-mcp-auth:login', [{ id: ID }]));
  expect(login).not.toHaveBeenCalled();
  remote = [];
  await act(async () => pushed({ deviceId: 'studio', channel: 'engine-mcp-auth:changed' }));
  expect(screen.queryByText('expiredTitle:docs')).toBeNull();
});

it('shows no button when login has to happen elsewhere, and nothing for an older computer', async () => {
  local = [{ ...base, action: 'other-computer', computer: 'Build box' }];
  invoke.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED]'));
  render(<Harness sessions={[remoteTask]} />);
  expect(await screen.findByText('otherComputerOn@Build box')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'engineMcpLogin' })).toBeNull();
  expect(screen.getAllByText('expiredTitle:docs')).toHaveLength(1);
});

it('does not name the connecting computer as the one that runs an SSH task', async () => {
  remote = [{ ...base, action: 'other-computer', overSsh: true }];
  render(<Harness sessions={[remoteTask]} />);
  expect(await screen.findByText('otherComputer')).toBeTruthy();
  expect(screen.queryByText(/Studio/)).toBeNull();
});
