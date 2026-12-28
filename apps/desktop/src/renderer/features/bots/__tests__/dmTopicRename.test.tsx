// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  update: vi.fn(),
  get: vi.fn(),
  getProfile: vi.fn(),
  invoke: vi.fn(),
  toastError: vi.fn(),
  openTab: vi.fn(),
  patchState: vi.fn(),
  profiles: [] as unknown[],
  local: new Set<(payload: unknown, stamp?: unknown) => void>(),
  remote: new Set<(payload: unknown, stamp?: unknown) => void>(),
  status: new Set<(payload: { status: string }) => void>(),
  t: (key: string) => key,
  threadList: { threads: new Map(), unavailable: false, reload: () => undefined, readVersion: 0 },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: h.t, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('react-router-dom', () => ({
  useLocation: () => ({ key: 'default', state: null }),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));
vi.mock('@/lib/toast', () => ({ toast: { error: h.toastError, warning: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/makerTransport', () => ({ regenerateSessionTitleFor: vi.fn() }));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getSnapshot: () => ({ messages: [{ clientId: 'root-a', role: 'user', content: 'Original question' }] }) },
}));
vi.mock('@/features/right-sidebar/lib/openTopicTab', () => ({ openDmThreadTab: h.openTab }));
vi.mock('../botStore', () => ({ useBotProfiles: () => h.profiles, hasLoadedBotProfiles: () => true }));
vi.mock('../botDmThreads', () => ({
  isBotDmThreadUnread: () => false,
  isDmThreadUnavailable: () => false,
  useBotDmThreadList: () => h.threadList,
}));
vi.mock('../BotDmThreadViews', () => ({ BotDmThreadPanel: () => null }));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { RightSidebarHostProvider } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { getTabKind } from '@/features/right-sidebar/registry';
import '@/features/right-sidebar/plugins/dm-thread';
import { DmThreadTabBody } from '@/features/right-sidebar/plugins/dm-thread/DmThreadTabBody';
import type { Session } from '@/lib/ccAgent.types';
import { BotDmThreadHost } from '../BotDmThreadHost';
import { useBotDmThreads } from '../botDmThreadsContext';
import { BotDmTopicRow } from '../BotDmTopicRow';
import type { DmThreadTabState } from '../botGroupSidebarSession';

const RENAME = 'ccAgent.sidebar.sessionMenu.rename';
let owner = 0;

function patched(sessionId: string, title: string) {
  act(() => h.local.forEach((listener) => listener({ sessionId, patch: { title } })));
}
function remotePatched(deviceId: string, sessionId: string, title: string) {
  act(() => h.remote.forEach((listener) => listener({
    deviceId, channel: 'local-db:sessions:patched', payload: { sessionId, patch: { title } },
  })));
}
function connect(deviceId: string) {
  remoteProjectsStore.addSessionDetail(deviceId, { id: `task-on-${deviceId}`, status: 'active', title: 'Task' } as Session);
}
async function openRename(rowTitle: string) {
  fireEvent.contextMenu(screen.getByText(rowTitle), { clientX: 20, clientY: 20 });
  fireEvent.click(await screen.findByRole('menuitem', { name: RENAME }));
  return await screen.findByRole<HTMLInputElement>('textbox');
}
function Row(props: { deviceId?: string; title?: string }) {
  return <BotDmTopicRow sessionId="topic" title={props.title ?? 'Old name'} updatedAt={1000}
    deviceId={props.deviceId} onOpen={() => undefined} />;
}
function Pill({ state }: { state: DmThreadTabState }) {
  const Title = getTabKind('dm-thread')!.TabPillTitle;
  return <span data-testid="pill"><Title state={state} sessionId="chat" active={false} t={h.t as never} /></span>;
}
const pillTitle = () => screen.getByTestId('pill').textContent;
const localTab: DmThreadTabState = {
  botId: 'bot', rootSessionId: 'chat', rootClientId: 'root-a', threadSessionId: 'topic', title: 'Original question',
};

beforeEach(() => {
  owner += 1;
  setDataOwnerGeneration(`topic-owner-${owner}`);
  remoteProjectsStore.clear();
  for (const mock of [h.toastError, h.openTab, h.patchState]) mock.mockReset();
  h.update.mockReset().mockImplementation(async (id: string, patch: object) => ({ id, ...patch }));
  h.get.mockReset().mockImplementation(async (id: string) => ({ id, title: 'Old name' }));
  h.invoke.mockReset().mockImplementation(async (_device: string, _channel: string, [id]: [string]) => ({ id, title: 'Old name' }));
  h.local.clear();
  h.remote.clear();
  h.status.clear();
  const subscribe = <T,>(set: Set<T>) => (listener: T) => { set.add(listener); return () => set.delete(listener); };
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: {
      sessions: { get: h.get, update: h.update },
      sessionsPush: { onPatched: subscribe(h.local) },
      bots: { get: h.getProfile },
    },
    deviceLink: { invoke: h.invoke, onRemotePush: subscribe(h.remote), onStatusChanged: subscribe(h.status) },
  } });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('renaming a companion topic from its row', () => {
  it('writes the trimmed name, shows it before the write returns, and offers no generated name', async () => {
    const write = Promise.withResolvers<unknown>();
    h.update.mockReturnValue(write.promise);
    render(<Row />);
    const input = await openRename('Old name');
    expect(input.value).toBe('Old name');
    expect(screen.queryByRole('button', { name: 'ccAgent.rename.aiRename' })).toBeNull();
    fireEvent.change(input, { target: { value: '  旅行预算  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(h.update).toHaveBeenCalledExactlyOnceWith('topic', { title: '旅行预算' });
    expect(screen.getByText('旅行预算')).toBeTruthy();
    await act(async () => write.resolve({ id: 'topic', title: '旅行预算' }));
    expect(screen.getByText('旅行预算')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  });

  it('does not submit while an input method is composing', async () => {
    render(<Row />);
    const input = await openRename('Old name');
    fireEvent.change(input, { target: { value: 'lvxing' } });
    const composing = createEvent.keyDown(input, { key: 'Enter' });
    Object.defineProperty(composing, 'isComposing', { value: true });
    fireEvent(input, composing);
    expect(h.update).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).toBe(input);
  });

  it.each([
    ['blank', '   ', 'bots.save'],
    ['unchanged', ' Old name ', 'bots.save'],
    ['cancelled', 'Another name', 'bots.cancel'],
  ])('leaves the topic alone when the edit is %s', async (_kind, value, button) => {
    render(<Row />);
    const input = await openRename('Old name');
    fireEvent.change(input, { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: button }));
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(h.update).not.toHaveBeenCalled();
    expect(screen.getByText('Old name')).toBeTruthy();
  });

  it('allows a name another topic already uses', async () => {
    render(<><Row /><BotDmTopicRow sessionId="other" title="Budget" updatedAt={1} onOpen={() => undefined} /></>);
    fireEvent.change(await openRename('Old name'), { target: { value: 'Budget' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.save' }));
    expect(h.update).toHaveBeenCalledWith('topic', { title: 'Budget' });
    expect(await screen.findAllByText('Budget')).toHaveLength(2);
  });

  it('restores the previous name and reports a failed write', async () => {
    h.update.mockRejectedValue(new Error('disk full'));
    render(<Row />);
    fireEvent.change(await openRename('Old name'), { target: { value: 'New name' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.save' }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('ccAgent.sidebar.renameFailed'));
    expect(screen.getByText('Old name')).toBeTruthy();
    expect(screen.queryByText('New name')).toBeNull();
  });

  it('writes a remote topic on the computer that owns it', async () => {
    connect('home');
    render(<Row deviceId="home" />);
    fireEvent.change(await openRename('Old name'), { target: { value: 'New name' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.save' }));
    expect(h.invoke).toHaveBeenCalledWith('home', 'local-db:sessions:patch-meta',
      ['topic', { title: 'New name' }, { titleRepeatsInput: false }]);
    expect(h.update).not.toHaveBeenCalled();
    expect(await screen.findByText('New name')).toBeTruthy();
  });

  it.each([
    ['an offline computer', 'home', () => { connect('home'); remoteProjectsStore.markDeviceDisconnected('home'); }],
    ['a shared task', sharedTaskHostPeer('shared-task-1', 'home'), () => undefined],
  ])('disables renaming for %s', async (_kind, deviceId, prepare) => {
    prepare();
    render(<Row deviceId={deviceId} />);
    fireEvent.contextMenu(screen.getByText('Old name'));
    const item = await screen.findByRole('menuitem', { name: RENAME });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(item);
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('an opened topic title', () => {
  it('uses the topic name over the original message and follows later renames', async () => {
    render(<Pill state={localTab} />);
    expect(pillTitle()).toBe('Original question');
    await waitFor(() => expect(pillTitle()).toBe('Old name'));
    patched('another-topic', 'Unrelated');
    expect(pillTitle()).toBe('Old name');
    patched('topic', 'Renamed on phone');
    expect(pillTitle()).toBe('Renamed on phone');
  });

  it('does not let a slow earlier read replace a newer name', async () => {
    const read = Promise.withResolvers<unknown>();
    h.get.mockReturnValue(read.promise);
    render(<Pill state={localTab} />);
    patched('topic', 'Newer name');
    await act(async () => read.resolve({ id: 'topic', title: 'Old name' }));
    expect(pillTitle()).toBe('Newer name');
  });

  it('reopens with the current name straight away', async () => {
    const view = render(<Pill state={localTab} />);
    await waitFor(() => expect(pillTitle()).toBe('Old name'));
    patched('topic', 'Final name');
    view.unmount();
    h.get.mockReturnValue(new Promise(() => undefined));
    render(<Pill state={localTab} />);
    expect(pillTitle()).toBe('Final name');
  });

  it('follows only the owning computer and reads again after the connection returns', async () => {
    render(<Pill state={{ ...localTab, deviceId: 'home' }} />);
    await waitFor(() => expect(pillTitle()).toBe('Old name'));
    remotePatched('office', 'topic', 'Wrong computer');
    expect(pillTitle()).toBe('Old name');
    remotePatched('home', 'topic', 'Renamed at home');
    expect(pillTitle()).toBe('Renamed at home');
    h.invoke.mockResolvedValue({ id: 'topic', title: 'Renamed while away' });
    act(() => h.status.forEach((listener) => listener({ status: 'connecting' })));
    act(() => h.status.forEach((listener) => listener({ status: 'online' })));
    await waitFor(() => expect(pillTitle()).toBe('Renamed while away'));
  });

  it('forgets names when the account changes', async () => {
    render(<Pill state={localTab} />);
    patched('topic', 'Private name');
    h.get.mockReturnValue(new Promise(() => undefined));
    act(() => setDataOwnerGeneration('another-account'));
    expect(pillTitle()).toBe('Original question');
  });

  it('saves the current name with the tab so a restart does not show the old one', async () => {
    const ctx = { sessionId: 'chat', tabId: 'tab', workdir: '', remoteHostId: null, patchState: h.patchState,
      onVisibilityChange: () => undefined, setCloseInterceptor: () => undefined };
    render(<DmThreadTabBody state={localTab} ctx={ctx as never} active={false} />);
    await waitFor(() => expect(h.patchState).toHaveBeenCalledWith({ title: 'Old name' }));
    patched('topic', 'Renamed');
    expect(h.patchState).toHaveBeenLastCalledWith({ title: 'Renamed' });
  });
});

describe('the topic list', () => {
  const topic = (id: string, title: string, updatedAt: number) => ({ id, title, role: 'thread', status: 'active', updatedAt,
    threadRoot: { rootSessionId: 'chat', rootClientId: `root-${id}` } });
  function Toggle({ children }: { children?: ReactNode }) {
    return <button onClick={useBotDmThreads()?.toggleIndex}>Topics{children}</button>;
  }
  function list() {
    return <RightSidebarHostProvider value={{ isCollapsed: () => true, setAvailable: vi.fn(), setSessionId: vi.fn(), setWorkdir: vi.fn() }}>
      <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" mentions={[]}><Toggle /></BotDmThreadHost>
    </RightSidebarHostProvider>;
  }
  const rowTitles = () => [...document.querySelectorAll('aside button > span:first-child')].map((node) => node.textContent);

  beforeEach(() => {
    const sessions = [topic('b', 'Second', 2000), topic('a', 'First', 1000), topic('c', 'Third', 3000)];
    h.profiles = [{ id: 'bot', sessions }];
    h.getProfile.mockReset().mockResolvedValue({ id: 'bot', sessions });
  });

  it('keeps its order after a rename and opens the topic under the new name', async () => {
    render(list());
    fireEvent.click(screen.getByText('Topics'));
    await screen.findByText('First');
    expect(rowTitles()).toEqual(['Third', 'Second', 'First']);
    fireEvent.change(await openRename('First'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.save' }));
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(rowTitles()).toEqual(['Third', 'Second', 'Renamed']);
    fireEvent.click(screen.getByText('Renamed'));
    expect(h.openTab).toHaveBeenCalledWith(expect.objectContaining({ threadSessionId: 'a', title: 'Renamed' }));
  });

  it('shows a name changed elsewhere and keeps an open editor through a background refresh', async () => {
    const view = render(list());
    fireEvent.click(screen.getByText('Topics'));
    await screen.findByText('First');
    patched('b', 'Changed on phone');
    expect(rowTitles()).toEqual(['Third', 'Changed on phone', 'First']);
    const input = await openRename('First');
    fireEvent.change(input, { target: { value: 'Half typed' } });
    h.getProfile.mockReturnValue(new Promise(() => undefined));
    h.profiles = [{ id: 'bot', sessions: [topic('a', 'First', 1000)] }];
    view.rerender(list());
    expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('Half typed');
    expect(rowTitles()).toEqual(['Third', 'Changed on phone', 'First']);
  });
});
