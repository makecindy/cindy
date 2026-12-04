// @vitest-environment jsdom
// Unit: a shared URL used to disappear, and existing tasks had no receiving path.
// Exercise the real mailbox/hook: wrong destination, draft hydration, full tray,
// persistence failure and account changes must not consume or redirect content.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { useIncomingShareComposer } from '@/session/useIncomingShareComposer';
import { __resetIncomingShareForTest, discardIncomingShareBatch, receiveIncomingShare, stageIncomingShareBatch, selectIncomingShareDestination, incomingShareBatchId, incomingShareDestination } from '@/session/incomingShare';
import { setMobileAuthOwner, __testing as ownerTesting } from '@/auth/authOwnerGeneration';
import type { ResolvedSharePayload } from 'expo-sharing';
const h = vi.hoisted(() => ({ focused: true, auth: { isAuthenticated: true, user: { id: 'a' }, getAccessToken: async () => 'token' } }));
vi.mock('expo-router', () => ({ useIsFocused: () => h.focused }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('react-i18next', async importOriginal => ({ ...await importOriginal<typeof import('react-i18next')>(), useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/session/pastedImageAttachment', () => ({ resolvePastedImageAsset: vi.fn() }));
vi.mock('expo-file-system/legacy', () => ({ deleteAsync: vi.fn() }));
let root: Root;
const appendText = vi.fn(), enqueueUploads = vi.fn(), onError = vi.fn();
const link: ResolvedSharePayload = { value: 'https://example.com', shareType: 'url', contentUri: 'https://example.com', contentType: 'website', contentMimeType: 'text/uri-list', originalName: 'example.com', contentSize: null };
const file: ResolvedSharePayload = { value: 'file:///share/report.pdf', shareType: 'file', contentUri: 'file:///share/report.pdf', contentType: 'file', contentMimeType: 'application/pdf', originalName: 'report.pdf', contentSize: 20 };
function Composer({ destination = 'chosen', ready = true, count = 0 }: { destination?: string | readonly string[]; ready?: boolean; count?: number }) {
  useIncomingShareComposer({ destination, ready, attachmentCount: count, appendText, enqueueUploads, onError, getPendingUploadCount: () => 0 });
  return null;
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ownerTesting.reset(); setMobileAuthOwner('a'); __resetIncomingShareForTest();
  h.focused = true; vi.clearAllMocks(); root = createRoot(document.createElement('div'));
});
afterEach(() => { act(() => root.unmount()); __resetIncomingShareForTest(); });
function share(ack = vi.fn()) {
  const batch = stageIncomingShareBatch([link, file], ack)!;
  selectIncomingShareDestination(batch.id, 'chosen');
  return ack;
}
it('waits for the chosen focused composer to hydrate, then appends text and uploads once', () => {
  const ack = share();
  act(() => root.render(<Composer destination="other" />));
  act(() => root.render(<Composer ready={false} />));
  expect(ack).not.toHaveBeenCalled();
  act(() => root.render(<Composer />));
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(enqueueUploads).toHaveBeenCalledWith([expect.objectContaining({ name: 'report.pdf', uri: file.value, incomingShareOrder: { batchId: expect.any(String), index: 0 }, cleanupLocalUris: expect.any(Function) })], expect.anything());
  act(() => root.render(<Composer />));
  expect(ack).toHaveBeenCalledOnce();
});
it('keeps every file pending when the destination tray is full', () => {
  const ack = share();
  act(() => root.render(<Composer count={20} />));
  expect(ack).not.toHaveBeenCalled(); expect(appendText).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith('composer.upload.maxAttachments');
  act(() => root.render(<Composer count={19} />));
  expect(ack).toHaveBeenCalledOnce(); expect(enqueueUploads).toHaveBeenCalledOnce();
});
it('does not expose unacknowledged content, and retries when the composer refocuses', () => {
  const ack = share(vi.fn().mockImplementationOnce(() => { throw new Error('disk'); }));
  act(() => root.render(<Composer />));
  expect(appendText).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith('composer.upload.shareReceiveFailed');
  h.focused = false; act(() => root.render(<Composer />));
  h.focused = true; act(() => root.render(<Composer />));
  expect(appendText).toHaveBeenCalledOnce(); expect(ack).toHaveBeenCalledTimes(2);
});
it('never hands a previous account share to the current composer', () => {
  share(); setMobileAuthOwner('b');
  act(() => root.render(<Composer />));
  expect(appendText).not.toHaveBeenCalled(); expect(enqueueUploads).not.toHaveBeenCalled();
});
it('receives a native text-only share as text instead of a fictitious file', () => {
  const ack = vi.fn();
  receiveIncomingShare({ getSharedPayloads: () => [{ shareType: 'text', value: 'A passage' }], clearSharedPayloads: ack });
  const expected: ResolvedSharePayload = { value: 'A passage', shareType: 'text', contentUri: null, contentType: 'text', contentMimeType: null, originalName: 'A passage', contentSize: null };
  expect(selectIncomingShareDestination(incomingShareBatchId([expected]), 'chosen')).toBe(true);
  act(() => root.render(<Composer />));
  expect(appendText).toHaveBeenCalledExactlyOnceWith('A passage');
  expect(enqueueUploads).not.toHaveBeenCalled(); expect(ack).toHaveBeenCalledOnce();
});

it('cancels an unclaimed share so sharing the same text again can open a fresh chooser', () => {
  const ack = share();
  expect(discardIncomingShareBatch(incomingShareBatchId([link, file]))).toBe(true);
  act(() => root.render(<Composer />));
  expect(ack).toHaveBeenCalledOnce(); expect(appendText).not.toHaveBeenCalled();
  let nextAck!: ReturnType<typeof share>;
  act(() => { nextAck = share(); });
  act(() => root.render(<Composer />));
  expect(nextAck).toHaveBeenCalledOnce(); expect(appendText).toHaveBeenCalledOnce();
});

it('retains a companion share until the live canonical task is ready', () => {
  const resource = { collectionId: 'companions', kind: 'bot', id: 'alice' };
  const batch = stageIncomingShareBatch([link, file], vi.fn())!;
  selectIncomingShareDestination(batch.id, incomingShareDestination('host', 'old-task', resource));
  act(() => root.render(<Composer destination={incomingShareDestination('host', 'old-task', resource)} ready={false} />));
  expect(batch.acknowledge).not.toHaveBeenCalled();
  act(() => root.render(<Composer destination={incomingShareDestination('host', 'new-task', resource)} ready={false} />));
  expect(appendText).not.toHaveBeenCalled();
  act(() => root.render(<Composer destination={incomingShareDestination('host', 'new-task', resource)} />));
  expect(batch.acknowledge).toHaveBeenCalledOnce();
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(enqueueUploads).toHaveBeenCalledOnce();
});

it('also accepts a task-row selection when the mounted route retains companion identity', () => {
  const ack = share();
  act(() => root.render(<Composer destination={['chosen', 'resource-alias']} />));
  expect(ack).toHaveBeenCalledOnce();
  expect(appendText).toHaveBeenCalledOnce();
});

// 入口/结果：真实 useIncomingShareComposer 通过目标维度订阅；依据：头条目卡在另一目标时曾导致目标编辑器收不到后续分享；
// 缺口：原测试仅存在单一批次；最小反例：batch-1 选定 'other-task' 未消费，batch-2 选定 'chosen' 时当前编辑器须正常消费 batch-2。
it('consumes a batch assigned to this destination even when an earlier batch is stuck on another target', () => {
  const stuckAck = vi.fn();
  const stuck = stageIncomingShareBatch([link], stuckAck, 'stuck-other')!;
  selectIncomingShareDestination(stuck.id, 'other-task');
  const freshAck = vi.fn();
  const fresh = stageIncomingShareBatch([file], freshAck, 'fresh-chosen')!;
  selectIncomingShareDestination(fresh.id, 'chosen');
  act(() => root.render(<Composer destination={['chosen', 'alias']} />));
  expect(freshAck).toHaveBeenCalledOnce();
  expect(stuckAck).not.toHaveBeenCalled();
  expect(enqueueUploads).toHaveBeenCalledOnce();
});

// 入口/结果：真实 useIncomingShareComposer 稳定化数组 destination 依赖；依据：[sessionId].tsx 每次渲染新建数组会导致 effect 反复重跑；
// 缺口：原测试未对等价数组重复渲染做断言；最小反例：满槽报错后以相同元素的新数组重渲染不得再次触发 onError。
it('does not re-run the intake effect when re-rendered with an equivalent fresh destination array', () => {
  share();
  act(() => root.render(<Composer destination={['chosen', 'alias']} count={20} />));
  expect(onError).toHaveBeenCalledTimes(1);
  act(() => root.render(<Composer destination={['chosen', 'alias']} count={20} />));
  expect(onError).toHaveBeenCalledTimes(1);
});

// 入口/结果：真实 useIncomingShareComposer 在同步清槽遇到锁竞争时经 acknowledgeAsync 重试落地；
// 依据：非阻塞 clearSnapshot 偶发 EWOULDBLOCK 曾导致用户转发直接报失败；
// 缺口：原测试无 acknowledgeAsync 路径；最小反例：sync ack 抛错但 acknowledgeAsync 成功时须正常写入正文且不报错。
it('retries transient sync acknowledgement failure via acknowledgeAsync before reporting error', async () => {
  const syncAck = vi.fn(() => { throw new Error('INCOMING_SHARE_ACK_FAILED'); });
  const asyncAck = vi.fn(async () => undefined);
  const batch = stageIncomingShareBatch([link], syncAck, 'async-retry', { acknowledgeAsync: asyncAck })!;
  selectIncomingShareDestination(batch.id, 'chosen');
  await act(async () => { root.render(<Composer />); });
  expect(syncAck).toHaveBeenCalledOnce();
  expect(asyncAck).toHaveBeenCalledOnce();
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(onError).toHaveBeenCalledWith(null);
});

// 入口/结果：真实 useIncomingShareComposer 卸载未就绪目标页时丢弃已指派批次；
// 依据：用户退出未就绪/离线目标页后，若批次滞留原生槽位，下次冷启动会反复弹选择页；
// 缺口：原测试未断言卸载清理；最小反例：ready=false 卸载后须调用 discard 并清出信箱。
it('discards an unconsumed assigned batch when the destination screen unmounts', () => {
  const discard = vi.fn();
  const batch = stageIncomingShareBatch([link], vi.fn(), 'abandoned-1', { discard, hasNativeId: true })!;
  selectIncomingShareDestination(batch.id, 'chosen');
  act(() => root.render(<Composer ready={false} />));
  expect(discard).not.toHaveBeenCalled();
  act(() => root.unmount());
  root = createRoot(document.createElement('div'));
  expect(discard).toHaveBeenCalledOnce();
});
