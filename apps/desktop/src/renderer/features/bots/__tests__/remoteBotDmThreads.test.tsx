// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/lib/makerChatStore', () => {
  const snapshot = { messages: [] };
  return {
    mapServerMessages: (rows: unknown[]) => rows,
    makerChatStore: { getSnapshot: () => snapshot, subscribe: () => () => {}, subscribeAll: () => () => {}, getRunningSnapshot: () => new Map() },
  };
});
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: ({ sessionIdProp, readOnly, messageStreamHeader }: { sessionIdProp: string; readOnly?: boolean; messageStreamHeader?: ReactNode }) => (
    <section aria-label={`task ${sessionIdProp}`}>
      {messageStreamHeader}
      <textarea aria-label="composer" disabled={readOnly} />
    </section>
  ),
}));
vi.mock('../BotGroupTimelineItem', () => ({
  BotGroupTimelineItem: ({ message }: { message: { content: string } }) => <p>{message.content}</p>,
}));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { RemoteBotDmThreadHost } from '../RemoteBotDmThreadHost';
import { SESSION_READ_BATCH_LIMIT } from '../../../../shared/sessionRead';
import { useBotDmThreadForMessage, useBotDmThreads } from '../botDmThreadsContext';

interface Topic { id: string; root: string; client: string; status?: string; replies?: number; title?: string; late?: boolean; replaced?: boolean }
const remote = {
  supported: true as boolean | undefined,
  canonical: 'chat',
  topics: [] as Topic[],
  created: 0,
  failSessionRead: false,
  gate: null as Promise<void> | null, navigation: null as Promise<null> | null,
};
let device = '';
let serial = 0;
const calls: Array<{ device: string; channel: string; args: unknown[] }> = [];
const reopened = new Set<(event: { deviceId: string }) => void>();
const pushes = new Set<(push: { deviceId: string; channel: string; payload: unknown }, stamp: unknown) => void>();
const count = (channel: string) => calls.filter(call => call.channel === channel).length;
const session = (topic: Topic) => ({
  id: topic.id, title: topic.title ?? `Title ${topic.client}`, source: 'bot', status: topic.status ?? 'active', updatedAt: '2026-12-20T08:00:00.000Z',
});

async function invoke(target: string, channel: string, args: unknown[]) {
  calls.push({ device: target, channel, args });
  await remote.gate;
  if (channel === 'local-db:bots:get') return {
    id: 'writer', canonicalSessionId: remote.canonical, ...(remote.supported ? { dmThreadsSupported: true } : {}),
    sessions: [{ id: 'chat', role: 'canonical', status: 'active' }, ...remote.topics.filter(topic => !topic.late).map(topic => ({
      id: topic.id, role: 'thread', status: topic.status ?? 'active', threadRoot: { rootSessionId: topic.root, rootClientId: topic.client },
    }))],
  };
  if (channel === 'local-db:bots:dm-thread:list') return remote.topics
    .filter(topic => topic.root === 'chat' && (topic.status ?? 'active') === 'active' && !topic.replaced && topic.replies !== 0)
    .map(topic => ({ sessionId: topic.id, rootSessionId: topic.root, rootClientId: topic.client, replyCount: topic.replies ?? 2, lastReplyAt: 5, lastAssistantAt: 5, createdAt: 1 }));
  if (channel === 'local-db:bots:dm-thread:ensure') {
    const { rootSessionId, rootClientId } = args[0] as { rootSessionId: string; rootClientId: string };
    const id = `${device}-made-${++remote.created}`;
    remote.topics.push({ id, root: rootSessionId, client: rootClientId, replies: 0 });
    return { ok: true, sessionId: id, created: true };
  }
  if (channel === 'local-db:sessions:get') {
    if (remote.failSessionRead) throw new Error('[TIMEOUT] no reply');
    const topic = remote.topics.find(row => row.id === args[0]);
    return topic ? session(topic) : null;
  }
  if (channel === 'local-db:sessions:get-many') return remote.topics.filter(topic => (args[0] as string[]).includes(topic.id)).map(session);
  if (channel === 'local-db:messages:around-client-id') return [{ clientId: args[1], role: 'assistant', content: `Original ${args[1]}` }];
  throw new Error(`Unexpected ${channel}`);
}

function Chat() {
  const threads = useBotDmThreads();
  const thread = useBotDmThreadForMessage('chat', 'm1');
  const location = useLocation();
  return <>
    <output data-testid="url">{location.search}</output>
    {threads?.toggleIndex && <button type="button" onClick={threads.toggleIndex}>topics</button>}
    {thread && <button type="button" onClick={thread.open}>{thread.thread ? `open ${thread.thread.replyCount}` : 'start'}</button>}
    <button type="button" onClick={() => threads?.openThread('m2')}>other topic</button>
    {thread?.unread && <span>unread</span>}
  </>;
}

const tree = (online: boolean, target: string) => (
  <RemoteBotDmThreadHost key={target} bot={{ id: 'writer', name: 'Writer', deviceId: target }} deviceId={target}
    deviceName="Office" rootSessionId="chat" online={online}><Chat /></RemoteBotDmThreadHost>
);
const claimChat = (target: string) => {
  remoteProjectsStore.markCompanionSessionOrigin(target, 'chat');
  remoteProjectsStore.mergeDeviceSessions(target, 'Office', [session({ id: 'chat', root: '', client: 'main' }) as Session]);
};
function mount(search = '') {
  claimChat(device);
  let show!: (props: { online: boolean; target: string }) => void;
  const Page = () => {
    const [props, setProps] = useState({ online: true, target: device });
    show = setProps;
    return tree(props.online, props.target);
  };
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <Page />,
    loader: () => remote.navigation }], { initialEntries: [`/chat${search}`] })} />);
  return {
    setOnline: (online: boolean) => act(() => show({ online, target: device })),
    switchTo: (target: string) => act(() => show({ online: true, target })),
  };
}
const composer = () => screen.getByLabelText<HTMLTextAreaElement>('composer');

beforeEach(() => {
  device = `office-${++serial}`;
  setDataOwnerGeneration(`owner-${serial}`);
  Object.assign(remote, { supported: true, canonical: 'chat', topics: [], created: 0, failSessionRead: false, gate: null, navigation: null });
  calls.length = 0;
  reopened.clear();
  pushes.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { deviceLink: {
    invoke,
    onRemotePush: (listener: Parameters<typeof pushes.add>[0]) => { pushes.add(listener); return () => pushes.delete(listener); },
    onPeerLinkReopened: (listener: Parameters<typeof reopened.add>[0]) => { reopened.add(listener); return () => reopened.delete(listener); },
  } } });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('companion topics on another computer', () => {
  it('creates a topic on the companion computer and continues it in the page', async () => {
    mount();
    fireEvent.click(await screen.findByText('start'));
    await screen.findByLabelText(`task ${device}-made-1`);

    expect(calls.find(call => call.channel === 'local-db:bots:dm-thread:ensure')).toEqual({
      device, channel: 'local-db:bots:dm-thread:ensure', args: [{ botId: 'writer', rootSessionId: 'chat', rootClientId: 'm1' }],
    });
    expect(calls.every(call => call.device === device)).toBe(true);
    expect(composer().disabled).toBe(false);
    expect(await screen.findByText('Original m1')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('url').textContent).toBe(`?thread=${device}-made-1`));
    expect(remoteProjectsStore.getSessionDeviceId(`${device}-made-1`)).toBe(device);
    remote.topics[0]!.replies = 2;
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText('open 2')).toBeTruthy();
  });

  it('opens a topic that has no replies yet instead of creating another one', async () => {
    const id = `${device}-quiet`;
    remote.topics = [{ id, root: 'chat', client: 'm1', replies: 0 }];
    mount();
    fireEvent.click(await screen.findByText('start'));
    await screen.findByLabelText(`task ${id}`);
    expect(count('local-db:bots:dm-thread:ensure')).toBe(0);
  });

  it('keeps reading the same topic when its original message is pressed after a failed open', async () => {
    mount();
    const start = await screen.findByText('start');
    remote.failSessionRead = true;
    fireEvent.click(start);
    await screen.findByText('bots.retry');
    remote.topics[0]!.status = 'archived';
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    fireEvent.click(screen.getByText('start'));
    await screen.findByText('bots.retry');
    expect(count('local-db:bots:dm-thread:ensure')).toBe(1);
  });

  it('follows topic titles while the list stays open', async () => {
    remote.topics = [{ id: `${device}-named`, root: 'chat', client: 'm1' }];
    mount();
    fireEvent.click(await screen.findByText('topics'));
    await screen.findByText('Title m1');
    remote.topics[0]!.title = 'Renamed';
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText('Renamed')).toBeTruthy();
  });

  it('leaves a topic unclaimed when the companion moved away before it was read', async () => {
    const id = `${device}-moved`;
    const next = `${device}-next`;
    remote.topics = [{ id, root: 'chat', client: 'm1' }];
    mount();
    const start = await screen.findByText('open 2');
    let release = () => {};
    remote.gate = new Promise<void>(resolve => { release = resolve; });
    fireEvent.click(start);
    claimChat(next);
    remoteProjectsStore.markCompanionSessionOrigin(next, id);
    remoteProjectsStore.mergeDeviceSessions(next, 'Next', [session(remote.topics[0]!) as Session]);
    await act(async () => { release(); });
    await screen.findByText('bots.retry');
    expect(remoteProjectsStore.getSessionDeviceId(id)).toBe(next);
  });

  it('claims nothing for a topic that was closed before it finished opening', async () => {
    const id = `${device}-closed`;
    remote.topics = [{ id, root: 'chat', client: 'm1' }];
    mount();
    const start = await screen.findByText('open 2');
    remote.failSessionRead = true;
    fireEvent.click(start);
    await screen.findByText('bots.retry');
    fireEvent.click(screen.getByLabelText('bots.close'));
    expect(remoteProjectsStore.canRebindCompanionSessionOrigin(id, `${device}-next`)).toBe(true);
  });

  it('lists the companion computer topics and opens one without creating it', async () => {
    const id = `${device}-listed`;
    remote.topics = [{ id, root: 'earlier-chat', client: 'old' }, { id: `${device}-gone`, root: 'chat', client: 'm2', status: 'archived' }];
    mount();
    fireEvent.click(await screen.findByText('topics'));
    expect(await screen.findByText('Title old')).toBeTruthy();
    expect(screen.queryByText('Title m2')).toBeNull();
    fireEvent.click(screen.getByText('Title old'));
    await screen.findByLabelText(`task ${id}`);
    expect(count('local-db:bots:dm-thread:ensure')).toBe(0);
  });

  it.each(['link', 'list'])('stays on a new topic created while another topic opened from the %s is showing', async (entry) => {
    const id = `${device}-first`;
    remote.topics = [{ id, root: 'chat', client: 'm2' }];
    mount(entry === 'link' ? `?thread=${id}` : '');
    if (entry === 'list') {
      fireEvent.click(await screen.findByText('topics'));
      fireEvent.click(await screen.findByText('Title m2'));
    }
    await screen.findByLabelText(`task ${id}`);
    let finishNavigation!: (value: null) => void;
    remote.navigation = new Promise(resolve => { finishNavigation = resolve; });
    fireEvent.click(screen.getByText('start'));
    await screen.findByLabelText(`task ${device}-made-1`);
    await act(async () => finishNavigation(null));
    await waitFor(() => expect(screen.getByTestId('url').textContent).toBe(`?thread=${device}-made-1`));
    expect(screen.queryByLabelText(`task ${id}`)).toBeNull();
  });

  it('keeps the unsent text while the computer is offline and restores editing after it returns', async () => {
    const id = `${device}-draft`;
    remote.topics = [{ id, root: 'chat', client: 'm1' }];
    const view = mount();
    fireEvent.click(await screen.findByText('open 2'));
    await screen.findByLabelText(`task ${id}`);
    fireEvent.change(composer(), { target: { value: 'not sent yet' } });

    view.setOnline(false);
    expect(composer().disabled).toBe(true);
    expect(composer().value).toBe('not sent yet');
    expect(screen.queryByText('topics')).toBeNull();
    expect(screen.queryByText('open 2')).toBeNull();

    remote.failSessionRead = true;
    const checks = count('local-db:sessions:get');
    view.setOnline(true);
    await waitFor(() => expect(count('local-db:sessions:get')).toBe(checks + 1));
    await act(async () => {});
    expect(composer().disabled).toBe(true);
    remote.failSessionRead = false;
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(composer().value).toBe('not sent yet');
  });

  it('collapses a topic that was still opening when the computer went offline', async () => {
    const view = mount();
    fireEvent.click(await screen.findByText('start').then((button) => {
      remote.gate = new Promise(() => {});
      return button;
    }));
    expect(screen.getByRole('complementary')).toBeTruthy();
    view.setOnline(false);
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('retries a created topic by reading it again instead of creating another one', async () => {
    mount();
    const start = await screen.findByText('start');
    remote.failSessionRead = true;
    fireEvent.click(start);
    const retry = await screen.findByText('bots.retry');
    remote.failSessionRead = false;
    fireEvent.click(retry);
    await screen.findByLabelText(`task ${device}-made-1`);
    expect(count('local-db:bots:dm-thread:ensure')).toBe(1);
  });

  it('turns an open topic read-only once it is archived on the companion computer', async () => {
    const id = `${device}-archive`;
    remote.topics = [{ id, root: 'chat', client: 'm1' }];
    mount();
    fireEvent.click(await screen.findByText('open 2'));
    await screen.findByLabelText(`task ${id}`);
    remote.topics[0]!.status = 'archived';
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(composer().disabled).toBe(true));
  });

  it('starts a new topic when the open one was archived and its original message is pressed', async () => {
    const id = `${device}-archive`;
    remote.topics = [{ id, root: 'chat', client: 'm1' }];
    mount();
    fireEvent.click(await screen.findByText('open 2'));
    await screen.findByLabelText(`task ${id}`);
    remote.topics[0]!.status = 'archived';
    act(() => { window.dispatchEvent(new Event('focus')); });
    fireEvent.click(await screen.findByText('start'));
    await screen.findByLabelText(`task ${device}-made-1`);
    expect(composer().disabled).toBe(false);
  });

  it('moves from an archived topic to the one that replaced it on the same message', async () => {
    const id = `${device}-archive`;
    remote.topics = [{ id, root: 'chat', client: 'm1' }];
    mount();
    fireEvent.click(await screen.findByText('open 2'));
    const old = await screen.findByLabelText(`task ${id}`);
    expect(old.textContent).toContain('bots.groupChat.server.replyCount');
    remote.topics[0]!.status = 'archived';
    remote.topics.push({ id: `${id}-2`, root: 'chat', client: 'm1', replies: 7 });
    act(() => { window.dispatchEvent(new Event('focus')); });
    const replaced = await screen.findByText('open 7');
    expect(old.textContent).not.toContain('bots.groupChat.server.replyCount');
    fireEvent.click(replaced);
    await screen.findByLabelText(`task ${id}-2`);
    expect(composer().disabled).toBe(false);
    expect(count('local-db:bots:dm-thread:ensure')).toBe(0);
  });

  it('reads a topic that appeared between the two list reads instead of creating another one', async () => {
    const id = `${device}-late`;
    remote.topics = [{ id, root: 'chat', client: 'm1', late: true }];
    mount();
    fireEvent.click(await screen.findByText('open 2'));
    const retry = await screen.findByText('bots.retry');
    remote.topics[0]!.late = false;
    fireEvent.click(retry);
    await screen.findByLabelText(`task ${id}`);
    expect(count('local-db:bots:dm-thread:ensure')).toBe(0);
  });

  it.each([true, false])('follows a topic replaced between the two list reads (old one open: %s)', async (opened) => {
    const id = `${device}-old`;
    remote.topics = [{ id, root: 'chat', client: 'm1' }];
    const replace = () => {
      remote.topics[0]!.replaced = true;
      remote.topics.push({ id: `${id}-2`, root: 'chat', client: 'm1', replies: 7, late: true });
    };
    if (!opened) replace();
    mount();
    if (opened) {
      fireEvent.click(await screen.findByText('open 2'));
      await screen.findByLabelText(`task ${id}`);
      expect(composer().disabled).toBe(false);
      replace();
      act(() => { window.dispatchEvent(new Event('focus')); });
    }
    const replacement = await screen.findByText('open 7');
    if (opened) expect(composer().disabled).toBe(true);
    remote.topics[0]!.status = 'archived';
    remote.topics[1]!.late = false;
    fireEvent.click(replacement);
    await screen.findByLabelText(`task ${id}-2`);
    expect(composer().disabled).toBe(false);
    expect(count('local-db:bots:dm-thread:ensure')).toBe(0);
  });

  it('stops reading for a topic once another one is pressed', async () => {
    remote.topics = ['m1', 'm2'].map(client => ({ id: `${device}-${client}`, root: 'chat', client }));
    mount();
    const first = await screen.findByText('open 2');
    const before = count('local-db:bots:dm-thread:list');
    let release!: () => void;
    remote.gate = new Promise(resolve => { release = resolve; });
    fireEvent.click(first);
    fireEvent.click(screen.getByText('other topic'));
    await act(async () => { release(); });
    await screen.findByLabelText(`task ${device}-m2`);
    expect(count('local-db:bots:dm-thread:list')).toBe(before + 1);
  });

  it('stops reading topic details in batches once the list is closed', async () => {
    remote.topics = Array.from({ length: SESSION_READ_BATCH_LIMIT + 1 }, (_, index) => ({ id: `${device}-${index}`, root: 'chat', client: `c${index}` }));
    mount();
    const list = await screen.findByText('topics');
    let release!: () => void;
    remote.gate = new Promise(resolve => { release = resolve; });
    fireEvent.click(list);
    expect(count('local-db:sessions:get-many')).toBe(1);
    fireEvent.click(list);
    await act(async () => { release(); });
    expect(count('local-db:sessions:get-many')).toBe(1);
  });

  it('sends nothing more to a computer the user has left', async () => {
    let release!: () => void;
    remote.gate = new Promise(resolve => { release = resolve; });
    const left = device;
    const view = mount();
    await waitFor(() => expect(count('local-db:bots:get')).toBe(1));
    view.switchTo(`${device}-other`);
    await act(async () => { release(); });
    await screen.findByText('start');
    expect(calls.filter(call => call.device === left).map(call => call.channel)).toEqual(['local-db:bots:get']);
  });

  it('offers nothing on an older computer and asks again only after it reconnects', async () => {
    remote.supported = undefined;
    mount();
    await waitFor(() => expect(count('local-db:bots:get')).toBe(1));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(count('local-db:bots:get')).toBe(1);
    expect(screen.queryByText('start')).toBeNull();
    expect(screen.queryByText('topics')).toBeNull();
    remote.supported = true;
    act(() => { for (const listener of reopened) listener({ deviceId: device }); });
    expect(await screen.findByText('start')).toBeTruthy();
  });

  it('refreshes every ten seconds only while a topic or the list is open and the computer is online', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const view = mount();
    const list = await screen.findByText('topics');
    const idle = count('local-db:bots:get');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(count('local-db:bots:get')).toBe(idle);
    fireEvent.click(list);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_500); });
    expect(count('local-db:bots:get')).toBe(idle + 2);
    view.setOnline(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(count('local-db:bots:get')).toBe(idle + 2);
  });

  it('restores the topic from the address and closes it when the computer changes', async () => {
    const id = `${device}-linked`;
    remote.topics = [{ id, root: 'chat', client: 'm1' }];
    const view = mount(`?thread=${id}`);
    await screen.findByLabelText(`task ${id}`);
    expect(count('local-db:bots:dm-thread:ensure')).toBe(0);
    remote.topics = [];
    claimChat(`${device}-other`);
    view.switchTo(`${device}-other`);
    await screen.findByText('start');
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('ignores a topic reply that arrives after the account changed', async () => {
    mount();
    const start = await screen.findByText('start');
    let release = () => {};
    remote.gate = new Promise<void>(resolve => { release = resolve; });
    fireEvent.click(start);
    setDataOwnerGeneration(`next-owner-${serial}`);
    await act(async () => { release(); });
    expect(count('local-db:sessions:get')).toBe(0);
    expect(remoteProjectsStore.getSessionDeviceId(`${device}-made-1`)).toBeUndefined();
  });
});
