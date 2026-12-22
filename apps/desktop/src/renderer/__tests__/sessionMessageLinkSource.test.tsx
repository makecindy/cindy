// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration, __testing as ownerTesting } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import type { Session } from '@/lib/ccAgent.types';
import { buildSessionMessageDeepLink } from '@/lib/deepLink';
import { MentionChipNode } from '../components/new-chat/MentionChipNode';
import { serializeEditorContent } from '../components/new-chat/composerContentSerialization';
import { segmentPastedContent } from '../components/new-chat/pastePipeline';

const mocks = vi.hoisted(() => ({ local: vi.fn(), remote: vi.fn() }));
vi.mock('@/lib/messageService', async (original) => ({ ...await original<object>(), aroundClientId: mocks.local }));
vi.mock('react-router-dom', async (original) => ({ ...await original<object>(), useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { SessionLinkChip } from '../components/chat/SessionLinkChip';
import {
  pastedSessionChipAttrs,
  resolveSerializedSessionMessageReferencesForSend,
  resolveSessionMessageReferencesForSend,
} from '../components/new-chat/sessionLinkPaste';

const SESSION = 'ee59672a-5591-48a7-a44d-aa97e3808c64';
const MESSAGE = 'client-message-12345678';
const PLACEHOLDER = 'chat.userMessage.messageLinkFallback';
const link = (deviceId?: string) => buildSessionMessageDeepLink(SESSION, MESSAGE, { deviceId });
const rows = (content: string) => [{ clientId: MESSAGE, role: 'assistant', content }];
const editors: Editor[] = [];

function mirror(deviceId: string): void {
  remoteProjectsStore.setDeviceSessions(deviceId, deviceId, [{ id: SESSION, title: deviceId } as Session]);
}

function paste(href: string): Editor {
  const editor = new Editor({ extensions: [Document, Paragraph, Text, MentionChipNode] });
  editors.push(editor);
  for (const segment of segmentPastedContent(href) ?? []) {
    if (segment.kind === 'session') {
      editor.commands.insertContent({ type: 'mentionChip', attrs: pastedSessionChipAttrs(segment) });
    }
  }
  return editor;
}

async function settle(): Promise<void> {
  await act(async () => { await vi.dynamicImportSettled(); });
}

async function outcome(href: string) {
  const editor = paste(href);
  const [bare] = serializeEditorContent(editor).agentReferences;
  await resolveSessionMessageReferencesForSend(editor);
  const { text, agentReferences } = serializeEditorContent(editor);
  const [snapshot] = await resolveSerializedSessionMessageReferencesForSend([bare!]);
  const view = render(<SessionLinkChip href={href} />);
  await settle();
  const body = (reference: object | undefined) => (reference && 'text' in reference ? reference.text : undefined);
  return {
    text,
    label: editor.state.doc.firstChild!.firstChild!.attrs.label as string,
    live: body(agentReferences[0]),
    snapshot: body(snapshot),
    sent: view.container.textContent,
  };
}

const neutral = (href: string) => ({
  text: href, label: 'client-m…5678', live: undefined, snapshot: undefined, sent: PLACEHOLDER,
});
const resolved = (href: string, body: string) => ({ text: href, label: body, live: body, snapshot: body, sent: body });

function held() {
  let release!: (value: unknown) => void;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

beforeEach(() => {
  setCurrentAuthDeviceId('self');
  setDataOwnerGeneration('owner', 1);
  mocks.local.mockReset().mockResolvedValue(rows('Local body'));
  mocks.remote.mockReset().mockImplementation(async (deviceId: string) => rows(`${deviceId} body`));
  vi.stubGlobal('electronAPI', { deviceLink: { invoke: mocks.remote } });
});

afterEach(() => {
  cleanup();
  for (const editor of editors.splice(0)) editor.destroy();
  remoteProjectsStore.clear();
  __resetStickySessionOriginForTest();
  setCurrentAuthDeviceId(null);
  ownerTesting.reset();
  vi.unstubAllGlobals();
});

describe('message link source', () => {
  it.each([
    ['an unknown device', 'ghost', () => {}],
    ['a device that is not the known remote source', 'ghost', () => mirror('other')],
    ['this device while the task is routed to a remote', 'self', () => mirror('other')],
    ['this device before its identity is known', 'self', () => setCurrentAuthDeviceId(null)],
  ])('keeps the bare link and reads nothing for %s', async (_name, deviceId, setup) => {
    setup();
    const href = link(deviceId);
    await expect(outcome(href)).resolves.toEqual(neutral(href));
    expect(mocks.local).not.toHaveBeenCalled();
    expect(mocks.remote).not.toHaveBeenCalled();
  });

  it.each([
    ['this device', 'self', () => {}, 'Local body'],
    ['the local alias', 'local', () => {}, 'Local body'],
    ['a matching remote', 'target', () => mirror('target'), 'target body'],
    ['no device', undefined, () => {}, 'Local body'],
    ['no device with a known remote', undefined, () => mirror('other'), 'other body'],
  ])('still resolves the body for %s', async (_name, deviceId, setup, body) => {
    setup();
    const href = link(deviceId);
    await expect(outcome(href)).resolves.toEqual(resolved(href, body));
  });

  it.each([
    ['the account changes', 'self', () => setDataOwnerGeneration('another-owner', 2)],
    ['the device identity changes', 'self', () => setCurrentAuthDeviceId('another-device')],
    ['the task moves to another remote', 'target', () => { remoteProjectsStore.clear(); mirror('other'); }],
  ])('drops a late body when %s', async (_name, deviceId, change) => {
    if (deviceId === 'target') mirror('target');
    const pending = held();
    mocks.local.mockReturnValue(pending.promise);
    mocks.remote.mockReturnValue(pending.promise);
    const href = link(deviceId);
    const editor = paste(href);
    const [bare] = serializeEditorContent(editor).agentReferences;
    const live = resolveSessionMessageReferencesForSend(editor);
    const snapshot = resolveSerializedSessionMessageReferencesForSend([bare!]);
    const view = render(<SessionLinkChip href={href} />);
    await settle();
    expect(mocks.local.mock.calls.length + mocks.remote.mock.calls.length).toBe(3);
    act(change);
    pending.release(rows('Late body'));
    await live;
    await settle();
    expect(serializeEditorContent(editor)).toMatchObject({ text: href });
    expect(serializeEditorContent(editor).agentReferences[0]).not.toHaveProperty('text');
    expect((await snapshot)[0]).not.toHaveProperty('text');
    expect(view.container.textContent).toBe(PLACEHOLDER);
  });

  it('fills in a sent link once its own device becomes the known source and keeps it after disconnect', async () => {
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    expect(view.container.textContent).toBe(PLACEHOLDER);
    act(() => mirror('target'));
    await settle();
    expect(view.container.textContent).toBe('target body');
    act(() => remoteProjectsStore.clear());
    await settle();
    expect(view.container.textContent).toBe('target body');
    expect(mocks.remote).toHaveBeenCalledTimes(1);
    expect(mocks.local).not.toHaveBeenCalled();
  });

  it('fills in a sent link to this device once its identity is known', async () => {
    setCurrentAuthDeviceId(null);
    const view = render(<SessionLinkChip href={link('self')} />);
    await settle();
    expect(view.container.textContent).toBe(PLACEHOLDER);
    act(() => setCurrentAuthDeviceId('self'));
    await settle();
    expect(view.container.textContent).toBe('Local body');
  });

  function sequence(mock: typeof mocks.local) {
    const requests: { release: (value: unknown) => void; fail: (error: Error) => void }[] = [];
    mock.mockImplementation(() => new Promise((release, fail) => { requests.push({ release, fail }); }));
    return requests;
  }

  async function reply(send: () => void): Promise<void> {
    await act(async () => { send(); });
    await settle();
  }

  const offline = () => act(() => remoteProjectsStore.clear());
  const online = (deviceId: string) => act(() => mirror(deviceId));

  it('reads again when its device returns after a late first body was dropped', async () => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    offline();
    await reply(() => requests[0]!.release(rows('Dropped body')));
    expect(view.container.textContent).toBe(PLACEHOLDER);
    online('target');
    await settle();
    expect(requests).toHaveLength(2);
    await reply(() => requests[1]!.release(rows('Returned body')));
    expect(view.container.textContent).toBe('Returned body');
    offline();
    online('target');
    await settle();
    expect(view.container.textContent).toBe('Returned body');
    expect(requests).toHaveLength(2);
    expect(mocks.local).not.toHaveBeenCalled();
  });

  it('ignores a first body that arrives after the device returned', async () => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    offline();
    online('target');
    await settle();
    expect(requests).toHaveLength(2);
    await reply(() => requests[1]!.release(rows('Current body')));
    await reply(() => requests[0]!.release(rows('Earlier body')));
    expect(view.container.textContent).toBe('Current body');
    expect(requests).toHaveLength(2);
  });

  it('reads this device again once a remote with the same task id is gone', async () => {
    const requests = sequence(mocks.local);
    const view = render(<SessionLinkChip href={link('self')} />);
    await settle();
    online('other');
    await reply(() => requests[0]!.release(rows('Dropped body')));
    expect(view.container.textContent).toBe(PLACEHOLDER);
    offline();
    await settle();
    expect(requests).toHaveLength(2);
    await reply(() => requests[1]!.release(rows('Local body')));
    expect(view.container.textContent).toBe('Local body');
    expect(mocks.remote).not.toHaveBeenCalled();
  });

  it('waits while another remote owns the same task id and reads once ownership returns', async () => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    online('other');
    act(() => remoteProjectsStore.markDeviceDisconnected('target'));
    expect(remoteProjectsStore.getSessionDeviceId(SESSION)).toBe('other');
    await reply(() => requests[0]!.release(rows('Dropped body')));
    expect(view.container.textContent).toBe(PLACEHOLDER);
    expect(requests).toHaveLength(1);
    act(() => remoteProjectsStore.removeDevice('other'));
    online('target');
    await settle();
    expect(requests).toHaveLength(2);
    await reply(() => requests[1]!.release(rows('target body')));
    expect(view.container.textContent).toBe('target body');
    expect(mocks.remote.mock.calls.every(([deviceId]) => deviceId === 'target')).toBe(true);
  });

  it('reads again after a failed read when the listed device reconnects', async () => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    act(() => remoteProjectsStore.markDeviceDisconnected('target'));
    await reply(() => requests[0]!.fail(new Error('offline')));
    expect(requests).toHaveLength(1);
    online('target');
    await settle();
    expect(requests).toHaveLength(2);
    await reply(() => requests[1]!.release(rows('Reconnected body')));
    expect(view.container.textContent).toBe('Reconnected body');
  });

  it('keeps a body that arrives while its listed device is disconnected', async () => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    act(() => remoteProjectsStore.markDeviceDisconnected('target'));
    await reply(() => requests[0]!.release(rows('Delivered body')));
    expect(view.container.textContent).toBe('Delivered body');
    online('target');
    await settle();
    expect(requests).toHaveLength(1);
  });

  it('reads an unresolved message once per connection and never after unmount', async () => {
    mirror('target');
    mocks.remote.mockResolvedValue([]);
    const href = link('target');
    const view = render(<SessionLinkChip href={href} />);
    await settle();
    for (let update = 0; update < 3; update++) {
      act(() => remoteProjectsStore.setDeviceSessions('target', 'target', [{ id: SESSION, title: `Title ${update}` } as Session]));
      view.rerender(<SessionLinkChip href={href} />);
      await settle();
    }
    expect(mocks.remote).toHaveBeenCalledTimes(1);
    offline();
    online('target');
    await settle();
    expect(mocks.remote).toHaveBeenCalledTimes(2);
    expect(view.container.textContent).toBe(PLACEHOLDER);
    view.unmount();
    offline();
    online('target');
    await settle();
    expect(mocks.remote).toHaveBeenCalledTimes(2);
  });

  it('does not carry a body or a pending read over to another link', async () => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    view.rerender(<SessionLinkChip href={link('self')} />);
    await reply(() => requests[0]!.release(rows('target body')));
    expect(view.container.textContent).toBe(PLACEHOLDER);
    view.rerender(<SessionLinkChip href={link('target')} />);
    await settle();
    expect(requests).toHaveLength(2);
    await reply(() => requests[1]!.release(rows('target body')));
    expect(view.container.textContent).toBe('target body');
    view.rerender(<SessionLinkChip href={link('ghost')} />);
    await settle();
    expect(view.container.textContent).toBe(PLACEHOLDER);
    expect(requests).toHaveLength(2);
  });

  async function flap(deviceId: string, times: number): Promise<void> {
    for (let round = 0; round < times; round++) {
      act(() => remoteProjectsStore.markDeviceConnecting(deviceId));
      online(deviceId);
      await settle();
    }
  }

  it('bounds reads across repeated reconnects and keeps the first verified body', async () => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    await flap('target', 3);
    expect(requests).toHaveLength(2);
    await reply(() => requests[0]!.release(rows('First body')));
    expect(view.container.textContent).toBe('First body');
    await reply(() => requests[1]!.fail(new Error('timeout')));
    expect(view.container.textContent).toBe('First body');
    expect(requests).toHaveLength(2);
  });

  it('lets a newer body replace an earlier one but never the reverse', async () => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    await flap('target', 1);
    await reply(() => requests[0]!.release(rows('Earlier body')));
    expect(view.container.textContent).toBe('Earlier body');
    await reply(() => requests[1]!.release(rows('Newer body')));
    expect(view.container.textContent).toBe('Newer body');
    view.unmount();
    const next = render(<SessionLinkChip href={link('target')} />);
    await settle();
    await flap('target', 2);
    await reply(() => requests[3]!.release(rows('Newer body')));
    await reply(() => requests[2]!.release(rows('Earlier body')));
    expect(next.container.textContent).toBe('Newer body');
    expect(requests).toHaveLength(4);
  });

  it('runs one merged read after pending reads fail, only while the source is connected', async () => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    await flap('target', 4);
    expect(requests).toHaveLength(2);
    act(() => remoteProjectsStore.markDeviceDisconnected('target'));
    await reply(() => requests[0]!.fail(new Error('offline')));
    expect(requests).toHaveLength(2);
    online('target');
    await settle();
    expect(requests).toHaveLength(3);
    await flap('target', 2);
    expect(requests).toHaveLength(3);
    await reply(() => requests[1]!.fail(new Error('offline')));
    expect(requests).toHaveLength(4);
    await reply(() => requests[2]!.fail(new Error('offline')));
    await reply(() => requests[3]!.fail(new Error('offline')));
    expect(requests).toHaveLength(4);
    expect(view.container.textContent).toBe(PLACEHOLDER);
  });

  it.each([
    ['account', () => setDataOwnerGeneration('another-owner', 2)],
    ['device identity', () => setCurrentAuthDeviceId('another-device')],
  ])('rejects every pending body from before the %s changed and still reads for the new one', async (_name, change) => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    await flap('target', 3);
    const before = requests.length;
    act(change);
    await flap('target', 1);
    expect(requests.length).toBeGreaterThan(before);
    for (const request of requests.slice(0, before)) await reply(() => request.release(rows('Previous body')));
    expect(view.container.textContent).toBe(PLACEHOLDER);
    await reply(() => requests.at(-1)!.release(rows('Current body')));
    expect(view.container.textContent).toBe('Current body');
    expect(mocks.local).not.toHaveBeenCalled();
  });

  it('rejects every pending body while another remote owns the task', async () => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    await flap('target', 3);
    offline();
    online('other');
    await settle();
    for (const request of [...requests]) await reply(() => request.release(rows('Previous body')));
    expect(view.container.textContent).toBe(PLACEHOLDER);
    expect(mocks.remote.mock.calls.every(([deviceId]) => deviceId === 'target')).toBe(true);
  });

  it.each([
    ['this device', 'self', mocks.local],
    ['a matching remote', 'target', mocks.remote],
  ])('reads %s again when the same account advances while the first read is pending', async (_name, deviceId, mock) => {
    if (deviceId === 'target') mirror('target');
    const requests = sequence(mock);
    const view = render(<SessionLinkChip href={link(deviceId)} />);
    await settle();
    act(() => setDataOwnerGeneration('owner', 2));
    await settle();
    expect(requests).toHaveLength(2);
    await reply(() => requests[0]!.release(rows('Previous body')));
    expect(view.container.textContent).toBe(PLACEHOLDER);
    await reply(() => requests[1]!.release(rows('Current body')));
    expect(view.container.textContent).toBe('Current body');
    expect(requests).toHaveLength(2);
  });

  it('merges reads across repeated generations of the same account', async () => {
    const requests = sequence(mocks.local);
    const view = render(<SessionLinkChip href={link('self')} />);
    await settle();
    for (let generation = 2; generation < 7; generation++) {
      act(() => setDataOwnerGeneration('owner', generation));
      await settle();
    }
    expect(requests).toHaveLength(2);
    await reply(() => requests[0]!.release(rows('First body')));
    expect(requests).toHaveLength(3);
    await reply(() => requests[1]!.release(rows('Second body')));
    expect(requests).toHaveLength(3);
    expect(view.container.textContent).toBe(PLACEHOLDER);
    await reply(() => requests[2]!.release(rows('Current body')));
    expect(view.container.textContent).toBe('Current body');
    expect(requests).toHaveLength(3);
  });

  it('keeps a confirmed body without reading again when the same account advances', async () => {
    const view = render(<SessionLinkChip href={link('self')} />);
    await settle();
    expect(view.container.textContent).toBe('Local body');
    for (const [ownerId, generation] of [['owner', 2], [null, 3], ['owner', 4]] as const) {
      act(() => setDataOwnerGeneration(ownerId, generation));
      expect(view.container.textContent).toBe('Local body');
      await settle();
    }
    expect(view.container.textContent).toBe('Local body');
    expect(mocks.local).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no account', null],
    ['another account', 'another-owner'],
  ])('reads again once the account returns after %s was active', async (_name, between) => {
    const requests = sequence(mocks.local);
    const view = render(<SessionLinkChip href={link('self')} />);
    await settle();
    act(() => setDataOwnerGeneration(between, 2));
    await settle();
    expect(requests).toHaveLength(1);
    act(() => setDataOwnerGeneration('owner', 3));
    await settle();
    expect(requests).toHaveLength(2);
    await reply(() => requests[0]!.release(rows('Previous body')));
    expect(view.container.textContent).toBe(PLACEHOLDER);
    await reply(() => requests[1]!.release(rows('Current body')));
    expect(view.container.textContent).toBe('Current body');
  });

  it('does not carry a body confirmed for another account back to the first one', async () => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    act(() => setDataOwnerGeneration('another-owner', 2));
    await flap('target', 1);
    await reply(() => requests[1]!.release(rows('Another body')));
    expect(view.container.textContent).toBe('Another body');
    act(() => setDataOwnerGeneration('owner', 3));
    await settle();
    expect(view.container.textContent).toBe(PLACEHOLDER);
    await reply(() => requests[0]!.release(rows('Previous body')));
    expect(view.container.textContent).toBe(PLACEHOLDER);
    await reply(() => requests[2]!.release(rows('Owner body')));
    expect(view.container.textContent).toBe('Owner body');
  });

  it('does not run a merged read for an account that is no longer active', async () => {
    mirror('target');
    const requests = sequence(mocks.remote);
    const view = render(<SessionLinkChip href={link('target')} />);
    await settle();
    await flap('target', 3);
    act(() => setDataOwnerGeneration(null, 2));
    await reply(() => requests[0]!.release(rows('Previous body')));
    expect(requests).toHaveLength(2);
    act(() => setDataOwnerGeneration('owner', 3));
    await settle();
    expect(requests).toHaveLength(3);
    await reply(() => requests[2]!.release(rows('Current body')));
    await reply(() => requests[1]!.release(rows('Previous body')));
    expect(view.container.textContent).toBe('Current body');
  });

  it('leaves a link without a device alone when the same account advances', async () => {
    const requests = sequence(mocks.local);
    const view = render(<SessionLinkChip href={link()} />);
    await settle();
    act(() => setDataOwnerGeneration('owner', 2));
    await settle();
    expect(requests).toHaveLength(1);
    await reply(() => requests[0]!.release(rows('Local body')));
    expect(view.container.textContent).toBe('Local body');
  });

  it('stops following the account after unmount', async () => {
    const requests = sequence(mocks.local);
    const view = render(<SessionLinkChip href={link('self')} />);
    await settle();
    view.unmount();
    act(() => setDataOwnerGeneration('owner', 2));
    await settle();
    expect(requests).toHaveLength(1);
  });
});
