// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useSyncExternalStore, type ReactNode } from 'react';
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
  status: new Set<(payload: { status: string; directDataDeviceIds?: string[]; dataPathChangedDeviceId?: string }) => void>(),
  presence: new Set<(payload: { deviceId: string; online: boolean }) => void>(),
  reopened: new Set<(payload: { deviceId: string }) => void>(),
  hidden: new Set<(hidden: boolean) => void>(),
  rootMessage: 'Original question',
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
  makerChatStore: { getSnapshot: () => ({ messages: [{ clientId: 'root-a', role: 'user', content: h.rootMessage }] }) },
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
import { _resetStore, ensureHydrated, getBucket, patchTabState, subscribe as subscribeTabs } from '@/features/right-sidebar/store';
import type { Session } from '@/lib/ccAgent.types';
import { BotDmThreadHost } from '../BotDmThreadHost';
import { useBotDmThreads } from '../botDmThreadsContext';
import { BotDmThreadIndexRows } from '../BotDmThreadIndexRows';
import { BotDmTopicRename } from '../BotDmTopicRename';
import type { DmThreadTabState } from '../botGroupSidebarSession';
import { getConfirmedDmTopicTitle, renameDmTopic } from '../dmTopicTitle';
import { SessionRenameDialog } from '../SessionRenameDialog';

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
function Rows({ names, deviceId }: { names: Record<string, string>; deviceId?: string }) {
  return <BotDmTopicRename deviceId={deviceId} topics={Object.entries(names).map(([sessionId, title]) => ({ sessionId, title, updatedAt: 1000 }))}>
    {(topics) => <BotDmThreadIndexRows topics={topics} onOpen={() => undefined} />}
  </BotDmTopicRename>;
}
function Row({ deviceId, title = 'Old name' }: { deviceId?: string; title?: string }) {
  return <Rows names={{ topic: title }} deviceId={deviceId} />;
}
function Pill({ state }: { state: DmThreadTabState }) {
  const Title = getTabKind('dm-thread')!.TabPillTitle;
  return <span data-testid="pill"><Title state={state} sessionId="chat" active={false} t={h.t as never} /></span>;
}
const pillTitle = () => screen.getByTestId('pill').textContent;
const localTab: DmThreadTabState = {
  botId: 'bot', rootSessionId: 'chat', rootClientId: 'root-a', threadSessionId: 'topic', title: 'Original question',
};

const LONG_NAME = '长'.repeat(20_000);
const tabCtx = (patchState: (patch: unknown) => void) => ({ sessionId: 'chat', tabId: 'tab', workdir: '', remoteHostId: null, patchState,
  onVisibilityChange: () => undefined, setCloseInterceptor: () => undefined }) as never;
const settle = () => act(async () => { for (let turn = 0; turn < 40; turn += 1) await Promise.resolve(); });
function reconnect() {
  act(() => h.status.forEach((listener) => listener({ status: 'connecting' })));
  act(() => h.status.forEach((listener) => listener({ status: 'online' })));
}
function setWindowHidden(hidden: boolean) {
  act(() => h.hidden.forEach((listener) => listener(hidden)));
}

beforeEach(() => {
  owner += 1;
  h.rootMessage = 'Original question';
  setDataOwnerGeneration(`topic-owner-${owner}`);
  remoteProjectsStore.clear();
  for (const mock of [h.toastError, h.openTab, h.patchState]) mock.mockReset();
  h.update.mockReset().mockImplementation(async (id: string, patch: object) => ({ id, ...patch }));
  h.get.mockReset().mockImplementation(async (id: string) => ({ id, title: 'Old name' }));
  h.invoke.mockReset().mockImplementation(async (_device: string, _channel: string, [id]: [string]) => ({ id, title: 'Old name' }));
  h.local.clear();
  h.remote.clear();
  for (const set of [h.status, h.presence, h.reopened, h.hidden]) set.clear();
  const subscribe = <T,>(set: Set<T>) => (listener: T) => { set.add(listener); return () => set.delete(listener); };
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: {
      sessions: { get: h.get, update: h.update },
      sessionsPush: { onPatched: subscribe(h.local) },
      bots: { get: h.getProfile },
    },
    deviceLink: { invoke: h.invoke, onRemotePush: subscribe(h.remote), onStatusChanged: subscribe(h.status),
      onPresenceChanged: subscribe(h.presence), onPeerLinkReopened: subscribe(h.reopened) },
    onWindowHiddenChange: subscribe(h.hidden),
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
    render(<Rows names={{ topic: 'Old name', other: 'Budget' }} />);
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

describe('several renames in a row', () => {
  async function renameTwice() {
    const writes = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()];
    let sent = 0;
    h.invoke.mockImplementation(async (_device: string, channel: string, [id]: [string]) =>
      channel === 'local-db:sessions:patch-meta' ? writes[sent++]!.promise : { id, title: 'Old name' });
    connect('home');
    render(<Row deviceId="home" />);
    for (const [from, to] of [['Old name', 'First try'], ['First try', 'Second try']] as const) {
      fireEvent.change(await openRename(from), { target: { value: to } });
      fireEvent.click(screen.getByRole('button', { name: 'bots.save' }));
      await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    }
    return { writes, sent: () => sent };
  }

  it('sends them one at a time and falls back to the last saved name', async () => {
    const { writes, sent } = await renameTwice();
    expect(sent()).toBe(1);
    expect(screen.getByText('Second try')).toBeTruthy();
    await act(async () => writes[0]!.resolve({ id: 'topic', title: 'First try' }));
    await waitFor(() => expect(sent()).toBe(2));
    expect(screen.getByText('Second try')).toBeTruthy();
    await act(async () => writes[1]!.reject(new Error('offline')));
    expect(await screen.findByText('First try')).toBeTruthy();
  });

  it('never falls back to a name that was not saved', async () => {
    const { writes, sent } = await renameTwice();
    await act(async () => writes[0]!.reject(new Error('offline')));
    await waitFor(() => expect(sent()).toBe(2));
    await act(async () => writes[1]!.reject(new Error('offline')));
    expect(await screen.findByText('Old name')).toBeTruthy();
  });
});

describe('long names', () => {
  it('limits typing for a topic and leaves other tasks alone', async () => {
    render(<Row />);
    expect((await openRename('Old name')).maxLength).toBe(128);
    cleanup();
    render(<SessionRenameDialog open sessionId="task" title="Task" onClose={() => undefined} onRename={() => undefined} returnFocus={() => undefined} />);
    expect(screen.getByRole<HTMLInputElement>('textbox').maxLength).toBe(-1);
  });

  it('keeps a long existing name out of the saved tab', async () => {
    h.get.mockResolvedValue({ id: 'topic', title: LONG_NAME });
    render(<DmThreadTabBody state={localTab} ctx={tabCtx(h.patchState)} active={false} />);
    await waitFor(() => expect(h.patchState).toHaveBeenCalledWith({ title: '长'.repeat(128) }));
  });
});

describe('remembered names', () => {
  it('ignores ordinary tasks', () => {
    render(<Pill state={localTab} />);
    patched('ordinary-task', 'Some task');
    expect(getConfirmedDmTopicTitle('ordinary-task')).toBeUndefined();
  });

  it('forgets the oldest closed topics', async () => {
    h.get.mockImplementation(async (id: string) => ({ id, title: `Name ${id}` }));
    for (let index = 0; index < 40; index += 1) {
      const view = render(<Pill state={{ ...localTab, threadSessionId: `topic-${index}` }} />);
      await waitFor(() => expect(pillTitle()).toBe(`Name topic-${index}`));
      view.unmount();
    }
    expect(getConfirmedDmTopicTitle('topic-0')).toBeUndefined();
    expect(getConfirmedDmTopicTitle('topic-39')).toBe('Name topic-39');
  });

  it('leaves rows to the list refresh after reconnecting', async () => {
    connect('home');
    const view = render(<><Row deviceId="home" /><Pill state={{ ...localTab, threadSessionId: 'opened', deviceId: 'home' }} /></>);
    await waitFor(() => expect(pillTitle()).toBe('Old name'));
    h.invoke.mockClear();
    reconnect();
    await settle();
    expect(h.invoke.mock.calls.map(([, , args]) => args)).toEqual([['opened']]);
    view.rerender(<><Row deviceId="home" title="From the list" /><span /></>);
    expect(screen.getByText('From the list')).toBeTruthy();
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
    reconnect();
    await waitFor(() => expect(pillTitle()).toBe('Renamed while away'));
  });

  it.each([['no name', false], ['an earlier name', true]] as const)('reads again for a later reader when the first read failed with %s remembered', async (_label, remembered) => {
    const state = { ...localTab, deviceId: 'home' };
    if (remembered) {
      const earlier = render(<Pill state={state} />);
      await waitFor(() => expect(pillTitle()).toBe('Old name'));
      earlier.unmount();
    }
    h.invoke.mockReset().mockRejectedValueOnce(new Error('not connected')).mockResolvedValue({ id: 'topic', title: 'Current name' });
    const titleReads = () => h.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:get').length;
    const view = render(<><Pill state={state} /></>);
    await settle();
    expect([pillTitle(), titleReads()]).toEqual([remembered ? 'Old name' : 'Original question', 1]);
    view.rerender(<><Pill state={state} /><DmThreadTabBody state={state} ctx={tabCtx(h.patchState)} active={false} /></>);
    await settle();
    expect([pillTitle(), titleReads()]).toEqual(['Current name', 2]);
  });

  it('waits for a hidden window to be shown again and then reads once', async () => {
    render(<><Pill state={{ ...localTab, deviceId: 'home' }} />
      <DmThreadTabBody state={{ ...localTab, deviceId: 'home' }} ctx={tabCtx(h.patchState)} active={false} /></>);
    await waitFor(() => expect(pillTitle()).toBe('Old name'));
    h.invoke.mockClear();
    setWindowHidden(true);
    reconnect();
    await settle();
    expect(h.invoke).not.toHaveBeenCalled();
    remotePatched('home', 'topic', 'Renamed while hidden');
    expect(pillTitle()).toBe('Renamed while hidden');
    h.invoke.mockResolvedValue({ id: 'topic', title: 'Renamed while away' });
    setWindowHidden(false);
    await settle();
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith('home', 'local-db:sessions:get', ['topic']);
    expect(pillTitle()).toBe('Renamed while away');
  });

  it.each(['answers', 'fails'])('reads once more after a burst of recovery signals when the read under way %s', async (outcome) => {
    render(<Pill state={{ ...localTab, deviceId: 'home' }} />);
    await waitFor(() => expect(pillTitle()).toBe('Old name'));
    const reads = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()];
    let sent = 0;
    h.invoke.mockReset().mockImplementation(() => reads[sent++]!.promise);
    setWindowHidden(true);
    setWindowHidden(false);
    reconnect();
    act(() => h.presence.forEach((listener) => listener({ deviceId: 'home', online: true })));
    act(() => h.reopened.forEach((listener) => listener({ deviceId: 'home' })));
    expect(sent).toBe(1);
    await act(async () => {
      if (outcome === 'answers') reads[0]!.resolve({ id: 'topic', title: 'Read during the burst' });
      else reads[0]!.reject(new Error('not connected'));
    });
    expect(pillTitle()).toBe(outcome === 'answers' ? 'Read during the burst' : 'Old name');
    expect(sent).toBe(2);
    await act(async () => reads[1]!.resolve({ id: 'topic', title: 'Renamed while away' }));
    expect(pillTitle()).toBe('Renamed while away');
    await settle();
    expect(sent).toBe(2);
  });

  it('keeps a name read over the direct path while the relay is down and reads again when that path returns', async () => {
    const read = Promise.withResolvers<unknown>();
    h.invoke.mockReset().mockReturnValueOnce(read.promise).mockResolvedValue({ id: 'topic', title: 'Renamed again' });
    render(<Pill state={{ ...localTab, deviceId: 'home' }} />);
    const status = (payload: { status: string; directDataDeviceIds?: string[]; dataPathChangedDeviceId?: string }) =>
      act(() => h.status.forEach((listener) => listener(payload)));
    status({ status: 'connecting', directDataDeviceIds: ['home'] });
    await act(async () => read.resolve({ id: 'topic', title: 'Read directly' }));
    expect(pillTitle()).toBe('Read directly');
    status({ status: 'connecting', directDataDeviceIds: [], dataPathChangedDeviceId: 'home' });
    status({ status: 'connecting', directDataDeviceIds: ['office'], dataPathChangedDeviceId: 'office' });
    await settle();
    expect(h.invoke).toHaveBeenCalledTimes(1);
    status({ status: 'connecting', directDataDeviceIds: ['home'], dataPathChangedDeviceId: 'home' });
    await waitFor(() => expect(pillTitle()).toBe('Renamed again'));
    expect(h.invoke).toHaveBeenCalledTimes(2);
  });

  it('forgets names when the account changes', async () => {
    render(<Pill state={localTab} />);
    patched('topic', 'Private name');
    h.get.mockReturnValue(new Promise(() => undefined));
    act(() => setDataOwnerGeneration('another-account'));
    expect(pillTitle()).toBe('Original question');
  });

  it('saves the current name with the tab so a restart does not show the old one', async () => {
    render(<DmThreadTabBody state={localTab} ctx={tabCtx(h.patchState)} active={false} />);
    await waitFor(() => expect(h.patchState).toHaveBeenCalledWith({ title: 'Old name' }));
    patched('topic', 'Renamed');
    expect(h.patchState).toHaveBeenLastCalledWith({ title: 'Renamed' });
  });

  it('saves a name with the tab only once it is confirmed', async () => {
    const write = Promise.withResolvers<unknown>();
    h.update.mockReturnValue(write.promise);
    render(<><Pill state={localTab} /><DmThreadTabBody state={localTab} ctx={tabCtx(h.patchState)} active={false} /></>);
    await waitFor(() => expect(h.patchState).toHaveBeenCalledWith({ title: 'Old name' }));
    let renaming!: Promise<void>;
    act(() => { renaming = renameDmTopic({ sessionId: 'topic', title: 'Not saved yet' }); });
    expect(pillTitle()).toBe('Not saved yet');
    expect(h.patchState).not.toHaveBeenCalledWith({ title: 'Not saved yet' });
    await act(async () => { write.resolve({ id: 'topic', title: 'Not saved yet' }); await renaming; });
    expect(h.patchState).toHaveBeenLastCalledWith({ title: 'Not saved yet' });
  });

  it('does not keep saving when the tab cannot be stored', async () => {
    _resetStore();
    let attempts = 0;
    const upsert = vi.fn(async () => {
      attempts += 1;
      await (attempts > 5 ? new Promise(() => undefined) : Promise.resolve());
      throw new Error('disk full');
    });
    Object.assign(window.electronAPI.localDb, { rightSidebarTabs: { upsert,
      list: async () => ({ tabs: [{ id: 'tab', kind: 'dm-thread', state: localTab }], activeTabId: 'tab', persistable: true }) } });
    await ensureHydrated('chat');
    const ctx = tabCtx((patch) => {
      void patchTabState('chat', 'tab', (current) => ({ ...(current as object), ...(patch as object) })).catch(() => undefined);
    });
    function StoredTab() {
      const state = useSyncExternalStore(subscribeTabs, () => getBucket('chat').tabs[0]!.state) as DmThreadTabState;
      return <DmThreadTabBody state={state} ctx={ctx} active={false} />;
    }
    render(<StoredTab />);
    await waitFor(() => expect(upsert).toHaveBeenCalled());
    await settle();
    expect(upsert).toHaveBeenCalledTimes(1);
    patched('topic', 'Renamed');
    await settle();
    expect(upsert).toHaveBeenCalledTimes(2);
    _resetStore();
  });
});

describe('the topic list', () => {
  const topic = (id: string, title: string, updatedAt: number) => ({ id, title, role: 'thread', status: 'active', updatedAt,
    threadRoot: { rootSessionId: 'chat', rootClientId: `root-${id}` } });
  function Toggle({ children }: { children?: ReactNode }) {
    const threads = useBotDmThreads();
    return <><button onClick={threads?.toggleIndex}>Topics{children}</button>
      <button onClick={() => threads?.openThread('root-a')}>Open from message</button></>;
  }
  function list() {
    return <RightSidebarHostProvider value={{ isCollapsed: () => true, setAvailable: vi.fn(), setSessionId: vi.fn(), setWorkdir: vi.fn() }}>
      <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" mentions={[]}><Toggle /></BotDmThreadHost>
    </RightSidebarHostProvider>;
  }
  const rowTitles = () => [...document.querySelectorAll('[data-topic-session] > span:first-child > span:first-child')].map((node) => node.textContent);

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

  it('keeps unread first, its count and the last message after a rename, without opening the topic', async () => {
    const sessions = [topic('b', 'Second', 2000), { ...topic('a', 'First', 1000), unreadCount: 3, lastMessagePreview: 'Latest reply', lastMessageAt: 1000 }];
    h.profiles = [{ id: 'bot', sessions }];
    h.getProfile.mockResolvedValue({ id: 'bot', sessions });
    render(list());
    fireEvent.click(screen.getByText('Topics'));
    await screen.findByText('First');
    fireEvent.change(await openRename('First'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.save' }));
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(rowTitles()).toEqual(['Renamed', 'Second']);
    const row = document.querySelector('[data-topic-session="a"]')!;
    expect(row.querySelector('[data-topic-unread]')!.textContent).toBe('3');
    expect(row.textContent).toContain('Latest reply');
    expect(h.openTab).not.toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledExactlyOnceWith('a', { title: 'Renamed' });
  });

  it('does not reopen the editor when a removed topic comes back', async () => {
    const view = render(<Rows names={{ topic: 'Old name', other: 'Budget' }} />);
    await openRename('Old name');
    view.rerender(<Rows names={{ other: 'Budget' }} />);
    expect(screen.queryByRole('textbox')).toBeNull();
    view.rerender(<Rows names={{ topic: 'Old name', other: 'Budget' }} />);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('keeps a rename that arrives while the list is still loading', async () => {
    const read = Promise.withResolvers<unknown>();
    const titleRead = Promise.withResolvers<unknown>();
    h.profiles = [{ id: 'bot', sessions: [topic('b', 'Second', 2000), topic('a', 'First', 1000)] }];
    h.getProfile.mockReturnValue(read.promise);
    h.get.mockImplementation((id: string) => (id === 'd' ? titleRead.promise : Promise.resolve({ id, title: 'Old name' })));
    render(list());
    fireEvent.click(screen.getByText('Topics'));
    patched('b', 'Changed on phone');
    await act(async () => read.resolve({
      id: 'bot',
      sessions: [topic('b', 'Second', 2000), topic('a', 'First', 1000), topic('d', 'New Maker', 500)],
    }));
    patched('a', 'Changed during title read');
    await act(async () => titleRead.resolve({ id: 'd', title: 'New Maker', titleSource: 'default' }));
    expect(rowTitles()).toEqual(['Changed on phone', 'Changed during title read', 'bots.groupChat.server.topic']);
  });

  it('drops topics that ended elsewhere, clears the list when reading fails, and reads again on retry', async () => {
    const view = render(list());
    fireEvent.click(screen.getByText('Topics'));
    const input = await screen.findByText('First').then(() => openRename('First'));
    fireEvent.change(input, { target: { value: 'Half typed' } });
    const read = Promise.withResolvers<unknown>();
    h.getProfile.mockReturnValue(read.promise);
    h.profiles = [{ id: 'bot', sessions: [topic('a', 'First', 1000), { ...topic('b', 'Second', 2000), status: 'archived' }] }];
    view.rerender(list());
    expect(rowTitles()).toEqual(['Third', 'First']);
    expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('Half typed');
    await act(async () => read.reject(new Error('read failed')));
    expect(rowTitles()).toEqual([]);
    expect(screen.queryByRole('textbox')).toBeNull();
    h.getProfile.mockResolvedValue({ id: 'bot', sessions: [topic('a', 'First', 1000)] });
    fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
    await waitFor(() => expect(rowTitles()).toEqual(['First']));
  });

  it('opens a topic with a very long name', async () => {
    h.getProfile.mockResolvedValue({ id: 'bot', sessions: [topic('a', LONG_NAME, 1000)] });
    render(list());
    fireEvent.click(screen.getByText('Topics'));
    fireEvent.click(await screen.findByText(LONG_NAME));
    expect(h.openTab).toHaveBeenCalledWith(expect.objectContaining({ threadSessionId: 'a', title: '长'.repeat(128) }));
  });

  it('opens a new topic under the name it will be given', () => {
    h.rootMessage = '**Compare**  the three hotels near the station and tell me which one to book';
    h.profiles = [{ id: 'bot', sessions: [] }];
    render(list());
    fireEvent.click(screen.getByText('Open from message'));
    expect(h.openTab).toHaveBeenCalledWith(expect.objectContaining({ title: '**Compare** the three hotels near the st' }));
  });

  it('keeps New Maker on the list and reopened tab after a manual rename while still treating an unrenamed default draft as unnamed', async () => {
    h.rootMessage = '请帮我整理周末计划';
    const renamedRow = { ...topic('a', '请帮我整理周末计划', 1000) };
    const unnamedDraft = { ...topic('d', 'New Maker', 500) };
    h.profiles = [{ id: 'bot', sessions: [renamedRow, unnamedDraft] }];
    h.getProfile.mockResolvedValue({ id: 'bot', sessions: [renamedRow, unnamedDraft] });
    h.get.mockImplementation(async (id: string) => (
      id === 'a'
        ? { id, title: '请帮我整理周末计划', titleSource: 'auto' }
        : { id, title: 'New Maker', titleSource: 'default' }
    ));
    h.update.mockImplementation(async (id: string, patch: object) => ({ id, titleSource: 'user', ...patch }));
    const view = render(list());
    fireEvent.click(screen.getByText('Topics'));
    await screen.findByText('请帮我整理周末计划');
    expect(rowTitles()).toEqual(['请帮我整理周末计划', 'bots.groupChat.server.topic']);

    fireEvent.change(await openRename('请帮我整理周末计划'), { target: { value: 'New Maker' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.save' }));
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(rowTitles()).toEqual(['New Maker', 'bots.groupChat.server.topic']);

    fireEvent.click(screen.getByText('New Maker'));
    expect(h.openTab).toHaveBeenLastCalledWith(expect.objectContaining({ threadSessionId: 'a', title: 'New Maker' }));
    view.unmount();

    setDataOwnerGeneration(`cold-${++owner}`);
    const persistedRenamed = { ...renamedRow, title: 'New Maker' };
    h.profiles = [{ id: 'bot', sessions: [persistedRenamed] }];
    h.getProfile.mockResolvedValue({ id: 'bot', sessions: [persistedRenamed] });
    h.get.mockImplementation(async (id: string) => (
      id === 'a'
        ? { id, title: 'New Maker', titleSource: 'user' }
        : { id, title: 'New Maker', titleSource: 'default' }
    ));

    const reopenedFromMessage = render(list());
    await settle();
    fireEvent.click(screen.getByText('Open from message'));
    expect(h.openTab).toHaveBeenLastCalledWith(expect.objectContaining({ threadSessionId: 'a', title: 'New Maker' }));
    reopenedFromMessage.unmount();

    setDataOwnerGeneration(`cold-${++owner}`);
    const reopenedList = render(list());
    fireEvent.click(screen.getByText('Topics'));
    fireEvent.click(await screen.findByText('New Maker'));
    expect(h.openTab).toHaveBeenLastCalledWith(expect.objectContaining({ threadSessionId: 'a', title: 'New Maker' }));
    reopenedList.unmount();

    const reopenedTabState: DmThreadTabState = { ...localTab, threadSessionId: 'a', title: 'New Maker' };
    const pill = render(<><Pill state={reopenedTabState} /><DmThreadTabBody state={{ ...reopenedTabState, title: '请帮我整理周末计划' }} ctx={tabCtx(h.patchState)} active={false} /></>);
    await waitFor(() => expect(h.patchState).toHaveBeenCalledWith({ title: 'New Maker' }));
    expect(pillTitle()).toBe('New Maker');
    pill.unmount();

    const unnamedPill = render(<Pill state={{ ...localTab, threadSessionId: 'd', title: undefined }} />);
    await settle();
    expect(pillTitle()).toBe('bots.groupChat.server.topic');
    unnamedPill.unmount();
  });
});
