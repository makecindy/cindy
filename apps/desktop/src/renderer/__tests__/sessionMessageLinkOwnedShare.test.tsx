// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { sharedTaskGuestPeer, sharedTaskHostPeer, type SharedTaskOwnedItem } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ local: vi.fn(), remote: vi.fn(), account: vi.fn(), auth: { isAuthenticated: true, dataOwnerId: 'owner' } }));
vi.mock('@/lib/messageService', async (original) => ({ ...await original<object>(), aroundClientId: mocks.local }));
vi.mock('@/lib/sessionService', async (original) => ({ ...await original<object>(), get: async (id: string) => ({ id, source: 'desktop' }) }));
vi.mock('@/contexts/AuthContext', async (original) => ({ ...await original<object>(), useAuth: () => mocks.auth }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => null }));
vi.mock('react-router-dom', async (original) => ({ ...await original<object>(), useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { SessionLinkChip } from '../components/chat/SessionLinkChip';
import { serializeEditorContent } from '../components/new-chat/composerContentSerialization';
import { MentionChipNode } from '../components/new-chat/MentionChipNode';
import { segmentPastedContent } from '../components/new-chat/pastePipeline';
import {
  pastedSessionChipAttrs,
  resolveSerializedSessionMessageReferencesForSend,
  resolveSessionChipTitles,
  resolveSessionMessageReferencesForSend,
} from '../components/new-chat/sessionLinkPaste';
import { setDataOwnerGeneration, __testing as ownerTesting } from '../contexts/dataOwnerGeneration';
import { OwnedSharedTasksProvider } from '../features/device-link/OwnedSharedTasksProvider';
import { remoteProjectsStore } from '../features/device-link/remoteProjectsStore';
import { recordOwnedShareClosures } from '../features/device-link/sharedTaskVisibility';
import { __resetStickySessionOriginForTest } from '../features/device-link/stickySessionOrigin';
import { setCurrentAuthDeviceId } from '../lib/authDeviceIdStore';
import type { Session } from '../lib/ccAgent.types';
import { buildSessionMessageDeepLink } from '../lib/deepLink';

const SESSION = 'ee59672a-5591-48a7-a44d-aa97e3808c64';
const MESSAGE = 'client-message-12345678';
const PLACEHOLDER = 'chat.userMessage.messageLinkFallback';
const PEER = sharedTaskHostPeer('share-1', 'self');
const share: SharedTaskOwnedItem = {
  sharedTaskId: 'share-1', sessionId: SESSION, ownerAccountId: 'owner', hostDeviceId: 'self', title: 'Shared', revision: 1, local: true,
};
const link = (deviceId: string, sessionId = SESSION) => buildSessionMessageDeepLink(sessionId, MESSAGE, { deviceId });
const rows = (content: string) => [{ clientId: MESSAGE, role: 'assistant', content }];
const editors: Editor[] = [];
let generation = 0;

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
  for (let round = 0; round < 3; round++) await act(async () => { await vi.dynamicImportSettled(); });
}

const refreshShares = async (items: SharedTaskOwnedItem[]) => {
  mocks.account.mockResolvedValue(items);
  act(() => { window.dispatchEvent(new Event('cindy:shared-task-owned-changed')); });
  await settle();
};

const open = (href: string) => render(<OwnedSharedTasksProvider><SessionLinkChip href={href} /></OwnedSharedTasksProvider>);
const body = (reference: object | undefined) => (reference && 'text' in reference ? reference.text : undefined);

async function outcome(href: string) {
  const view = open(href);
  await settle();
  const pasted = paste(href);
  const [bare] = serializeEditorContent(pasted).agentReferences;
  resolveSessionChipTitles(pasted);
  await settle();
  const sending = paste(href);
  await resolveSessionMessageReferencesForSend(sending);
  const [snapshot] = await resolveSerializedSessionMessageReferencesForSend([bare!]);
  return {
    shown: view.container.textContent,
    pasted: body(serializeEditorContent(pasted).agentReferences[0]),
    sent: body(serializeEditorContent(sending).agentReferences[0]),
    snapshot: body(snapshot),
    text: serializeEditorContent(sending).text,
  };
}

const refused = (href: string) => ({ shown: PLACEHOLDER, pasted: undefined, sent: undefined, snapshot: undefined, text: href });

beforeEach(() => {
  mocks.auth = { isAuthenticated: true, dataOwnerId: 'owner' };
  setCurrentAuthDeviceId('self');
  setDataOwnerGeneration('owner', ++generation);
  mocks.local.mockReset().mockResolvedValue(rows('Local body'));
  mocks.remote.mockReset().mockResolvedValue(rows('Remote body'));
  mocks.account.mockReset().mockResolvedValue([share]);
  vi.stubGlobal('electronAPI', { sharedTask: { account: mocks.account }, deviceLink: { invoke: mocks.remote } });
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

it('shows, pastes and sends a guest copied link on the computer that hosts the share', async () => {
  const href = link(PEER);
  await expect(outcome(href)).resolves.toEqual({
    shown: 'Local body', pasted: 'Local body', sent: 'Local body', snapshot: 'Local body', text: href,
  });
  expect(mocks.remote).not.toHaveBeenCalled();
});

it.each<[string, string, SharedTaskOwnedItem[]]>([
  ['no share is owned', link(PEER), []],
  ['the share id is forged', link(sharedTaskHostPeer('share-2', 'self')), [share]],
  ['the link names another task', link(PEER, 'another-task'), [share]],
  ['the link names a guest', link(sharedTaskGuestPeer('share-1', 'member', 'self')), [share]],
  ['the link names another host', link(sharedTaskHostPeer('share-1', 'other')), [share]],
  ['another own computer hosts the share', link(sharedTaskHostPeer('share-1', 'other')), [{ ...share, hostDeviceId: 'other', local: false }]],
  ['the host is not confirmed as this computer', link(PEER), [{ ...share, local: false }]],
  ['the share was hosted under another device identity', link(sharedTaskHostPeer('share-1', 'old')), [{ ...share, hostDeviceId: 'old' }]],
  ['another account owns the share', link(PEER), [{ ...share, ownerAccountId: 'another-owner' }]],
])('reads nothing when %s', async (_name, href, items) => {
  mocks.account.mockResolvedValue(items);
  await expect(outcome(href)).resolves.toEqual(refused(href));
  expect(mocks.local).not.toHaveBeenCalled();
  expect(mocks.remote.mock.calls.filter(([, channel]) => channel !== 'local-db:sessions:get')).toEqual([]);
});

it('reads nothing while a remote computer owns the same task id', async () => {
  remoteProjectsStore.setDeviceSessions('other', 'other', [{ id: SESSION, title: 'Other' } as Session]);
  const href = link(PEER);
  await expect(outcome(href)).resolves.toEqual(refused(href));
  expect(mocks.local).not.toHaveBeenCalled();
});

it('reads a verified owned share through the registered remote host only', async () => {
  const href = link(sharedTaskHostPeer('share-1', 'other'));
  mocks.account.mockResolvedValue([{ ...share, hostDeviceId: 'other', local: false }]);
  remoteProjectsStore.setDeviceSessions('other', 'Host', [{ id: SESSION, title: 'Remote', source: 'desktop' } as Session]);
  await expect(outcome(href)).resolves.toEqual({
    shown: 'Remote body', pasted: 'Remote body', sent: 'Remote body', snapshot: 'Remote body', text: href,
  });
  await expect(outcome(link(sharedTaskHostPeer('share-2', 'other')))).resolves.toEqual(
    refused(link(sharedTaskHostPeer('share-2', 'other'))),
  );
  expect(mocks.local).not.toHaveBeenCalled();
});

it('still reads a joined share from its host', async () => {
  mocks.account.mockResolvedValue([]);
  const peer = sharedTaskHostPeer('share-1', 'other');
  remoteProjectsStore.setDeviceSessions(peer, 'Host', [{ id: SESSION, title: 'Joined' } as Session]);
  await expect(outcome(link(peer))).resolves.toMatchObject({ shown: 'Remote body', pasted: 'Remote body', sent: 'Remote body' });
  expect(mocks.local).not.toHaveBeenCalled();
});

it('fills in the link once the share is confirmed', async () => {
  mocks.account.mockResolvedValue([]);
  const view = open(link(PEER));
  await settle();
  expect(view.container.textContent).toBe(PLACEHOLDER);
  await refreshShares([share]);
  expect(view.container.textContent).toBe('Local body');
  expect(mocks.local).toHaveBeenCalledTimes(1);
});

it('sends the body for a link pasted before the share was confirmed', async () => {
  mocks.account.mockResolvedValue([]);
  open(link(PEER));
  await settle();
  const editor = paste(link(PEER));
  resolveSessionChipTitles(editor);
  await settle();
  expect(body(serializeEditorContent(editor).agentReferences[0])).toBeUndefined();
  await refreshShares([share]);
  await resolveSessionMessageReferencesForSend(editor);
  expect(body(serializeEditorContent(editor).agentReferences[0])).toBe('Local body');
});

const revocations: [string, () => void | Promise<void>][] = [
  ['the share is closed here', () => act(() => recordOwnedShareClosures([share]))],
  ['the share is gone from the account', () => refreshShares([])],
  ['the account changes', () => act(() => setDataOwnerGeneration('another-owner', ++generation))],
  ['the device identity changes', () => act(() => setCurrentAuthDeviceId('another-device'))],
  ['the main window is gone', () => cleanup()],
];

it.each(revocations)('drops late bodies and refuses new reads after %s', async (_name, revoke) => {
  let release!: (value: unknown) => void;
  mocks.local.mockReturnValue(new Promise((resolve) => { release = resolve; }));
  const view = open(link(PEER));
  await settle();
  const editor = paste(link(PEER));
  const sending = resolveSessionMessageReferencesForSend(editor);
  await settle();
  expect(mocks.local).toHaveBeenCalledTimes(2);
  await revoke();
  release(rows('Late body'));
  await sending;
  await settle();
  expect(view.container.textContent).not.toContain('Late body');
  expect(body(serializeEditorContent(editor).agentReferences[0])).toBeUndefined();
  await resolveSessionMessageReferencesForSend(editor);
  expect(body(serializeEditorContent(editor).agentReferences[0])).toBeUndefined();
  expect(mocks.local).toHaveBeenCalledTimes(2);
});
