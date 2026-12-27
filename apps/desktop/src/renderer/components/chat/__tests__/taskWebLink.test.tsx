// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, values?: { device?: string }) => (values?.device ? `${key}:${values.device}` : key) }),
}));
vi.mock('@/contexts/PrRefsContext', () => ({ usePrRefsForSession: () => [], usePrActions: () => ({}) }));
vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({
  openUrlInSidebarBrowser: vi.fn(async () => undefined),
  pathToFileUrl: (path: string) => `file://${path}`,
}));
vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), loading: vi.fn(() => 'notice'), update: vi.fn(), dismiss: vi.fn() },
}));

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { openUrlInSidebarBrowser } from '@/features/right-sidebar/lib/openInSidebarBrowser';
import { _resetLinkOpenPreferenceForTests } from '@/hooks/useLinkOpenPreference';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { toast } from '@/lib/toast';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { UserMessageUrlLink } from '../UserMessageUrlLink';

const URL = 'http://localhost:5173/app';
const LOCAL_PAGE = 'http://cindy-0123456789abcdef.localhost:49152/__cindy/open/token';
const DEVICE: SessionFileOrigin = { kind: 'device', deviceId: 'device-1' };
const openWebPage = vi.fn();
const openExternal = vi.fn(async () => ({ success: true }));

const inTask = (origin: SessionFileOrigin, children: ReactNode) => render(
  <ChatSessionFileProvider value={{ sessionId: 'task-1', workingDir: '/work', origin }}>{children}</ChatSessionFileProvider>,
);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(remoteProjectsStore, 'getDeviceName').mockReturnValue('Studio');
  localStorage.clear();
  _resetLinkOpenPreferenceForTests();
  openWebPage.mockReset().mockResolvedValue({ url: LOCAL_PAGE });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { openExternal, deviceLink: { openWebPage }, localDb: { sessions: { get: vi.fn(async () => null) } } },
  });
});

describe('local web links of a task on another computer', () => {
  it.each<[string, ReactNode]>([
    ['the request', <UserMessageUrlLink key="user" url={URL} sessionId="task-1" />],
    ['the answer', <MarkdownRenderer key="answer" content={`[app](${URL})`} workingDir="/work" />],
  ])('opens a link in %s through that computer and names it', async (_name, link) => {
    inTask(DEVICE, link);
    fireEvent.click(screen.getByRole('link'));
    await waitFor(() => expect(openUrlInSidebarBrowser).toHaveBeenCalledWith('task-1', LOCAL_PAGE));
    expect(openWebPage).toHaveBeenCalledExactlyOnceWith({ deviceId: 'device-1', sessionId: 'task-1', url: URL });
    expect(toast.loading).toHaveBeenCalledWith('chat.remoteWebPage.opening:Studio');
    expect(toast.update).toHaveBeenCalledWith('notice', 'chat.remoteWebPage.opening:Studio', { variant: 'info', duration: 3_000 });
  });

  it('forwards nothing until a choice is made and opens the default browser on request', async () => {
    inTask(DEVICE, <UserMessageUrlLink url={URL} sessionId="task-1" />);
    fireEvent.contextMenu(screen.getByRole('link'));
    const item = await screen.findByText('chat.markdownRenderer.openInDefaultBrowser');
    expect(openWebPage).not.toHaveBeenCalled();
    fireEvent.click(item);
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith(LOCAL_PAGE));
    expect(openUrlInSidebarBrowser).not.toHaveBeenCalled();
  });

  it.each([
    ['WEB_TUNNEL_NOT_IN_TASK', 'notInTask'],
    ['WEB_TUNNEL_PORT_BLOCKED', 'portBlocked'],
    ['WEB_TUNNEL_UNREACHABLE', 'unreachable'],
    ['DEVICE_LINK_CHANNEL_NOT_ALLOWED', 'unsupported'],
    ['DEVICE_LINK_DEVICE_OFFLINE', 'disconnected'],
    ['INTERNAL', 'failed'],
  ])('explains %s and opens nothing', async (code, key) => {
    openWebPage.mockRejectedValueOnce(new Error(`[${code}] unavailable`));
    inTask(DEVICE, <UserMessageUrlLink url={URL} sessionId="task-1" />);
    fireEvent.click(screen.getByRole('link'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(`chat.remoteWebPage.${key}:Studio`));
    expect(toast.dismiss).toHaveBeenCalledWith('notice');
    expect(openUrlInSidebarBrowser).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('says a task on a host behind that computer is not supported yet', async () => {
    const origin: SessionFileOrigin = { kind: 'device', deviceId: 'device-1', ssh: { sessionId: 'task-1', remoteHostId: 'host-1' } };
    inTask(origin, <UserMessageUrlLink url={URL} sessionId="task-1" />);
    fireEvent.click(screen.getByRole('link'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('chat.remoteWebPage.runsElsewhere:Studio'));
    expect(openWebPage).not.toHaveBeenCalled();
  });

  it.each<[string, SessionFileOrigin, string]>([
    ['a page of a task on this computer', { kind: 'local' }, URL],
    ['a public site of a remote task', DEVICE, 'http://example.com/'],
  ])('opens %s directly', async (_name, origin, url) => {
    inTask(origin, <UserMessageUrlLink url={url} sessionId="task-1" />);
    fireEvent.click(screen.getByRole('link'));
    await waitFor(() => expect([...vi.mocked(openUrlInSidebarBrowser).mock.calls, ...openExternal.mock.calls].flat()).toContain(url));
    expect(openWebPage).not.toHaveBeenCalled();
  });
});
