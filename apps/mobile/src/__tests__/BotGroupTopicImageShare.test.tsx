// @vitest-environment jsdom
import { act, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotGroupMessageView } from '@cindy/maker-shared/botGroupChat';
import type { ConversationShareMessage } from '@/session/conversationShareWebViewHtml';
import { BotGroupTopicImageShare } from '@/session/BotGroupTopicImageShare';
import { shareSelectionStore } from '@/session/shareSelectionStore';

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
  ShareSelectionBar: ({ busy, count, onShare }: any) => (
    <button data-busy={busy ? 'true' : 'false'} data-count={count} onClick={onShare}>share</button>
  ),
}));
vi.mock('expo-sharing', () => ({ shareAsync: h.share }));

const scope = 'bot-group:topic';
const exported: ConversationShareMessage[] = [{ clientId: 'm1', kind: 'assistant', body: 'hello' }];
const volatileUpdates: Array<[string, Partial<BotGroupMessageView>]> = [
  ['a reaction', { reactions: [{ emoji: '👍', count: 1, me: false }] }],
  ['a read receipt', { readByOthers: true }],
  ['a thread counter', { replyCount: 2, threadUnread: { count: 1, mentioned: false } }],
  ['a streamed token', { content: 'hello world' }],
];
let root: Root;
let host: HTMLDivElement;
let pending: { promise: Promise<ConversationShareMessage[]>; resolve(value: ConversationShareMessage[]): void };
let gate: { promise: Promise<void>; resolve(): void };

function message(id: string, patch: Partial<BotGroupMessageView> = {}): BotGroupMessageView {
  return { id, sequence: 1, kind: 'message', authorKind: 'bot', authorBotId: 'bot', authorName: 'Bot', content: 'hello',
    mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [], createdAt: 1, ...patch };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function render(messages: BotGroupMessageView[]) {
  await act(async () => root.render(
    <BotGroupTopicImageShare messages={messages} allIds={messages.map((item) => item.id)} selectionScope={scope} onBusyChange={() => {}} />,
  ));
}
async function pressShare() { await act(async () => { host.querySelector('button')!.click(); }); }
async function startExport(...messages: BotGroupMessageView[]) {
  await render(messages);
  await pressShare();
  expect(h.prepare).toHaveBeenCalledTimes(1);
}
async function finishExport() {
  await act(async () => { pending.resolve(exported); await Promise.resolve(); });
  await act(async () => { gate.resolve(); for (let hop = 0; hop < 40; hop += 1) await Promise.resolve(); });
}
function shareButton() { return host.querySelector('button')!; }

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div'); root = createRoot(host);
  pending = deferred<ConversationShareMessage[]>();
  gate = deferred<void>();
  h.prepare.mockReset().mockImplementation(() => pending.promise);
  h.share.mockReset().mockResolvedValue(undefined);
  h.cleanup.mockReset().mockImplementation(() => gate.promise);
  h.writeTemp.mockReset().mockResolvedValue('file:///share.png');
  h.deleteTemp.mockReset().mockResolvedValue(undefined);
  h.exportPng.mockReset().mockResolvedValue('aGVsbG8=');
  h.alert.mockReset();
  shareSelectionStore.enter(scope, 'm1');
});
afterEach(async () => { await act(() => root.unmount()); shareSelectionStore.exit(); });

it.each(volatileUpdates)('still opens the share sheet when a selected message gains %s mid-export', async (_label, patch) => {
  const original = message('m1');
  await startExport(original);
  await render([{ ...original, ...patch }]);
  const busyAfterUpdate = shareButton().dataset.busy;
  await finishExport();
  expect(h.share).toHaveBeenCalledTimes(1);
  expect(h.share).toHaveBeenCalledWith('file:///share.png', { mimeType: 'image/png' });
  expect(busyAfterUpdate).toBe('true');
  expect(h.alert).not.toHaveBeenCalled();
  expect(h.prepare).toHaveBeenCalledWith(
    [expect.objectContaining({ clientId: 'm1', body: 'hello' })], expect.any(Function), { allShareableIds: ['m1'], contentWidth: 390 }, expect.any(Function),
  );
});

it('still aborts when a selected message is deleted mid-export', async () => {
  const kept = message('m2', { sequence: 2 });
  await startExport(message('m1'), kept);
  await render([kept]);
  await finishExport();
  expect(h.share).not.toHaveBeenCalled();
  expect(h.exportPng).not.toHaveBeenCalled();
  expect(shareButton().dataset.busy).toBe('false');
});

it('ignores a second share press while the first export is still running', async () => {
  await startExport(message('m1'));
  await pressShare();
  expect(h.prepare).toHaveBeenCalledTimes(1);
  await finishExport();
  expect(h.share).toHaveBeenCalledTimes(1);
  expect(h.writeTemp).toHaveBeenCalledTimes(1);
});
