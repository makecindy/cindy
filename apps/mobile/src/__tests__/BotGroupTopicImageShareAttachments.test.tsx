// @vitest-environment jsdom
import { act, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotGroupAttachment, BotGroupMessageView } from '@cindy/maker-shared/botGroupChat';
import type { ChatServerMedia, ResolveChatServerMedia } from '@/chat/chatServerClient';
import type { ConversationShareMessage } from '@/session/conversationShareWebViewHtml';
import { BotGroupTopicImageShare } from '@/session/BotGroupTopicImageShare';
import { shareSelectionStore } from '@/session/shareSelectionStore';
import { withDownloadedRemoteMediaFile } from '@/session/remoteMediaDiskCacheExpo';

const h = vi.hoisted(() => ({
  prepare: vi.fn(), share: vi.fn(), cleanup: vi.fn(), writeTemp: vi.fn(), deleteTemp: vi.fn(), exportPng: vi.fn(), alert: vi.fn(),
  owner: { accountId: 'account', accountKey: 'account', generation: 1 },
}));
vi.mock('react-native', () => ({
  useWindowDimensions: () => ({ width: 1000, height: 2000, fontScale: 1 }),
  Image: { getSize: vi.fn() },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => h.owner,
  isMobileAuthOwnerCurrent: (owner: typeof h.owner) => owner === h.owner,
}));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {}, mode: 'light' }) }));
vi.mock('@/theme/userBubblePreference', () => ({ useUserBubbleAppearance: () => ({ colors: {} }) }));
vi.mock('@/session/nativeInformationalAlert', () => ({ presentNativeInformationalAlert: h.alert }));
vi.mock('@/session/conversationShareWebViewHtml', () => ({ buildConversationShareContentWidth: () => 390 }));
vi.mock('@/session/conversationShareImages', () => ({ prepareConversationShareImages: h.prepare }));
vi.mock('@/session/ConversationShareSvg', () => ({
  ConversationShareSvg: ({ ref }: any) => { useImperativeHandle(ref, () => ({ exportPng: h.exportPng })); return null; },
}));
vi.mock('@/session/ConversationShareWebView', () => ({
  cleanupConversationSharePngTemps: h.cleanup, writeConversationSharePngTemp: h.writeTemp, deleteConversationSharePngTemp: h.deleteTemp,
}));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ withDownloadedRemoteMediaFile: vi.fn() }));
vi.mock('@/session/ShareSelectionBar', () => ({
  ShareSelectionBar: ({ busy, count, onCancel, onShare }: any) => (
    <div>
      <button data-busy={busy ? 'true' : 'false'} data-count={count} data-act="share" onClick={onShare}>share</button>
      <button data-act="cancel" onClick={onCancel}>cancel</button>
    </div>
  ),
}));
vi.mock('expo-sharing', () => ({ shareAsync: h.share }));

const scope = 'bot-group:topic';
const CDN = 'https://cdn.example.invalid';
let root: Root;
let host: HTMLDivElement;

function listed(id: string, name: string): BotGroupAttachment {
  return { id, name, category: 'file', mimeType: '', size: 0, url: null, path: null };
}
function media(id: string, name: string, mimeType: string): ChatServerMedia {
  return { id, name, category: mimeType.startsWith('image/') ? 'image' : 'file', mimeType, size: 2048, url: `${CDN}/${id}`, path: null };
}
function message(id: string, attachments: BotGroupAttachment[]): BotGroupMessageView {
  return { id, sequence: 1, kind: 'message', authorKind: 'bot', authorBotId: 'bot', authorName: 'Bot', content: 'hello',
    mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments, createdAt: 1 };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function flush() { for (let hop = 0; hop < 40; hop += 1) await Promise.resolve(); }
function mediaGate() {
  const waits = new Map<string, ReturnType<typeof deferred<ChatServerMedia>>>();
  let inFlight = 0, peak = 0;
  const resolveMedia = vi.fn((id: string, _signal?: AbortSignal) => {
    const wait = waits.get(id) ?? deferred<ChatServerMedia>();
    waits.set(id, wait);
    inFlight += 1; peak = Math.max(peak, inFlight);
    return wait.promise.finally(() => { inFlight -= 1; });
  });
  const settle = async (id: string, value: ChatServerMedia) => {
    await act(async () => { waits.get(id)!.resolve(value); await flush(); });
  };
  const fail = async (id: string, reason: unknown) => {
    await act(async () => { waits.get(id)!.reject(reason); await flush(); });
  };
  return {
    resolveMedia, settle, fail,
    requested: () => resolveMedia.mock.calls.map(([id]) => id),
    signals: () => resolveMedia.mock.calls.map(([, signal]) => signal),
    peak: () => peak,
  };
}
async function render(messages: BotGroupMessageView[], resolveMedia: ResolveChatServerMedia | undefined, onBusyChange = vi.fn()) {
  await act(async () => root.render(
    <BotGroupTopicImageShare messages={messages} allIds={messages.map((item) => item.id)} selectionScope={scope}
      resolveMedia={resolveMedia} onBusyChange={onBusyChange} />,
  ));
  return onBusyChange;
}
async function press(action: 'share' | 'cancel') {
  await act(async () => { host.querySelector<HTMLButtonElement>(`button[data-act="${action}"]`)!.click(); await flush(); });
}
function shareButton() { return host.querySelector<HTMLButtonElement>('button[data-act="share"]')!; }
function projected(): ConversationShareMessage[] { return h.prepare.mock.calls[0]?.[0]; }
function load(): (url: string) => Promise<unknown> { return h.prepare.mock.calls[0]?.[1]; }

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div'); root = createRoot(host);
  h.prepare.mockReset().mockImplementation(() => new Promise(() => {}));
  h.share.mockReset().mockResolvedValue(undefined);
  h.cleanup.mockReset().mockResolvedValue(undefined);
  h.writeTemp.mockReset().mockResolvedValue('file:///share.png');
  h.deleteTemp.mockReset().mockResolvedValue(undefined);
  h.exportPng.mockReset().mockResolvedValue('aGVsbG8=');
  h.alert.mockReset();
  vi.mocked(withDownloadedRemoteMediaFile).mockReset();
  shareSelectionStore.enter(scope, 'm1');
});
afterEach(async () => { await act(() => root.unmount()); shareSelectionStore.exit(); });

it('requests every attachment of a message before the first one settles and keeps their order', async () => {
  const gate = mediaGate();
  const pdf = media('pdf', 'report.pdf', 'application/pdf');
  const a = media('a', 'a.jpg', 'image/jpeg');
  const b = media('b', 'b.png', 'image/png');
  await render([message('m1', [listed('pdf', 'report.pdf'), listed('a', 'a.jpg'), listed('b', 'b.png')])], gate.resolveMedia);
  await press('share');
  expect(gate.requested()).toEqual(['pdf', 'a', 'b']);
  expect(gate.peak()).toBe(3);
  expect(new Set(gate.signals()).size).toBe(1);
  expect(gate.signals()[0]).toBeInstanceOf(AbortSignal);
  await gate.settle('b', b);
  await gate.settle('a', a);
  expect(h.prepare).not.toHaveBeenCalled();
  await gate.settle('pdf', pdf);
  expect(h.prepare).toHaveBeenCalledTimes(1);
  expect(projected()).toEqual([expect.objectContaining({ clientId: 'm1', attachments: [
    { kind: 'file', name: 'report.pdf' },
    { kind: 'image', name: 'a.jpg', uri: `${CDN}/a` },
    { kind: 'image', name: 'b.png', uri: `${CDN}/b` },
  ] })]);
  expect(await load()(`${CDN}/a`)).toBeUndefined();
  expect(await load()(`${CDN}/pdf`)).toBeNull();
  expect(vi.mocked(withDownloadedRemoteMediaFile)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(withDownloadedRemoteMediaFile)).toHaveBeenCalledWith(`${CDN}/a`, 'image/jpeg', 8 * 1024 * 1024, expect.any(Function), gate.signals()[0]);
});

it('resolves three image attachments of one message in a single wave', async () => {
  const gate = mediaGate();
  const ids = ['i1', 'i2', 'i3'];
  await render([message('m1', ids.map((id) => listed(id, `${id}.jpg`)))], gate.resolveMedia);
  await press('share');
  expect(gate.requested()).toEqual(ids);
  expect(gate.peak()).toBe(3);
  for (const id of ['i3', 'i1', 'i2']) await gate.settle(id, media(id, `${id}.jpg`, 'image/jpeg'));
  expect(h.prepare).toHaveBeenCalledTimes(1);
  expect(projected()).toEqual([expect.objectContaining({ clientId: 'm1', attachments: ids.map((id) => ({ kind: 'image', name: `${id}.jpg`, uri: `${CDN}/${id}` })) })]);
});

it('resolves every occurrence of a repeated attachment', async () => {
  const gate = mediaGate();
  await render([message('m1', [listed('a', 'a.jpg'), listed('d', 'd.pdf'), listed('a', 'a.jpg')])], gate.resolveMedia);
  await press('share');
  expect(gate.requested()).toEqual(['a', 'd', 'a']);
  expect(gate.peak()).toBe(3);
  await gate.settle('d', media('d', 'd.pdf', 'application/pdf'));
  await gate.settle('a', media('a', 'a.jpg', 'image/jpeg'));
  expect(h.prepare).toHaveBeenCalledTimes(1);
  expect(projected()).toEqual([expect.objectContaining({ clientId: 'm1', attachments: [
    { kind: 'image', name: 'a.jpg', uri: `${CDN}/a` }, { kind: 'file', name: 'd.pdf' }, { kind: 'image', name: 'a.jpg', uri: `${CDN}/a` },
  ] })]);
});

it('resolves one selected message at a time', async () => {
  const gate = mediaGate();
  const first = ['a1', 'a2', 'a3'].map((id) => listed(id, `${id}.jpg`));
  const second = ['b1', 'b2'].map((id) => listed(id, `${id}.jpg`));
  await render([message('m1', first), message('m2', second)], gate.resolveMedia);
  await press('share');
  expect(gate.requested()).toEqual(['a1', 'a2', 'a3']);
  for (const id of ['a3', 'a1', 'a2']) await gate.settle(id, media(id, `${id}.jpg`, 'image/jpeg'));
  expect(gate.requested()).toEqual(['a1', 'a2', 'a3', 'b1', 'b2']);
  for (const id of ['b2', 'b1']) await gate.settle(id, media(id, `${id}.jpg`, 'image/jpeg'));
  expect(gate.peak()).toBe(3);
  expect(h.prepare).toHaveBeenCalledTimes(1);
  expect(projected().map((item) => [item.clientId, item.attachments?.map((attachment) => attachment.name)])).toEqual([
    ['m1', ['a1.jpg', 'a2.jpg', 'a3.jpg']], ['m2', ['b1.jpg', 'b2.jpg']],
  ]);
});

it('keeps at most three media requests of a message in flight', async () => {
  const gate = mediaGate();
  const ids = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'];
  await render([message('m1', ids.map((id) => listed(id, `${id}.jpg`)))], gate.resolveMedia);
  await press('share');
  expect(gate.requested()).toEqual(['a1', 'a2', 'a3']);
  expect(gate.peak()).toBe(3);
  await gate.settle('a2', media('a2', 'a2.jpg', 'image/jpeg'));
  expect(gate.requested()).toEqual(['a1', 'a2', 'a3', 'a4']);
  await gate.settle('a1', media('a1', 'a1.jpg', 'image/jpeg'));
  await gate.settle('a3', media('a3', 'a3.jpg', 'image/jpeg'));
  await gate.settle('a4', media('a4', 'a4.jpg', 'image/jpeg'));
  expect(gate.requested()).toEqual(ids);
  for (const id of ['a6', 'a5', 'a7']) await gate.settle(id, media(id, `${id}.jpg`, 'image/jpeg'));
  expect(gate.peak()).toBe(3);
  expect(h.prepare).toHaveBeenCalledTimes(1);
  expect(projected()).toEqual([expect.objectContaining({ clientId: 'm1', attachments: ids.map((id) => ({ kind: 'image', name: `${id}.jpg`, uri: `${CDN}/${id}` })) })]);
});

it('fails the share the same way when one attachment rejects, without dropping the requests after it', async () => {
  const gate = mediaGate();
  const onBusyChange = await render([message('m1', ['a', 'bad', 'b', 'c'].map((id) => listed(id, `${id}.jpg`)))], gate.resolveMedia);
  await press('share');
  expect(onBusyChange).toHaveBeenLastCalledWith(true);
  await gate.settle('a', media('a', 'a.jpg', 'image/jpeg'));
  await gate.fail('bad', new Error('MEDIA_NOT_FOUND'));
  expect(h.alert).toHaveBeenCalledTimes(1);
  expect(h.alert).toHaveBeenCalledWith('session.screen.shareFailedTitle', 'session.screen.shareImageFailed');
  expect(h.prepare).not.toHaveBeenCalled();
  expect(onBusyChange).toHaveBeenLastCalledWith(false);
  expect(shareButton().dataset.busy).toBe('false');
  expect(gate.requested()).toEqual(['a', 'bad', 'b', 'c']);
  await gate.settle('b', media('b', 'b.jpg', 'image/jpeg'));
  await gate.fail('c', new Error('REQUEST_CANCELLED'));
  expect(h.alert).toHaveBeenCalledTimes(1);
  expect(h.prepare).not.toHaveBeenCalled();
  expect(gate.signals().every((signal) => signal?.aborted === true)).toBe(true);
});

it('still shares a photo as an image when the message list carries no media type for it', async () => {
  const gate = mediaGate();
  const photo = media('p', 'photo.jpg', 'image/jpeg');
  await render([message('m1', [listed('p', 'photo.jpg')])], gate.resolveMedia);
  await press('share');
  expect(gate.requested()).toEqual(['p']);
  await gate.settle('p', photo);
  expect(projected()).toEqual([expect.objectContaining({ clientId: 'm1', attachments: [{ kind: 'image', name: 'photo.jpg', uri: `${CDN}/p` }] })]);
  expect(await load()(`${CDN}/p`)).toBeUndefined();
  expect(vi.mocked(withDownloadedRemoteMediaFile)).toHaveBeenCalledWith(`${CDN}/p`, 'image/jpeg', 8 * 1024 * 1024, expect.any(Function), gate.signals()[0]);
});

it('projects attachments from their own fields when the group has no media resolver', async () => {
  const own: BotGroupAttachment[] = [
    { id: 'p', name: 'p.jpg', category: 'image', mimeType: 'image/jpeg', size: 2048, url: `${CDN}/p`, path: null },
    { id: 'd', name: 'd.pdf', category: 'file', mimeType: 'application/pdf', size: 2048, url: null, path: null },
  ];
  await render([message('m1', own)], undefined);
  await press('share');
  expect(h.prepare).toHaveBeenCalledTimes(1);
  expect(projected()).toEqual([expect.objectContaining({ clientId: 'm1', attachments: [{ kind: 'image', name: 'p.jpg' }, { kind: 'file', name: 'd.pdf' }] })]);
  expect(await load()(`${CDN}/p`)).toBeNull();
  expect(vi.mocked(withDownloadedRemoteMediaFile)).not.toHaveBeenCalled();
});

it('requests nothing more once the share is cancelled while attachments are still resolving', async () => {
  const gate = mediaGate();
  const ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
  await render([message('m1', ids.map((id) => listed(id, `${id}.jpg`)))], gate.resolveMedia);
  await press('share');
  const signals = gate.signals();
  const requested = gate.requested().length;
  await press('cancel');
  expect(host.querySelector('button[data-act="share"]')).toBeNull();
  expect(signals.every((signal) => signal?.aborted === true)).toBe(true);
  for (const id of gate.requested()) await gate.settle(id, media(id, `${id}.jpg`, 'image/jpeg'));
  expect(gate.requested()).toHaveLength(requested);
  expect(gate.peak()).toBeLessThanOrEqual(3);
  expect(h.prepare).not.toHaveBeenCalled();
  expect(h.alert).not.toHaveBeenCalled();
});
