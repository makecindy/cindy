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
});
