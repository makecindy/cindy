// @vitest-environment jsdom
// Unit: a shared URL used to disappear, and existing tasks had no receiving path.
// Exercise the real mailbox/hook: wrong destination, draft hydration, full tray,
// persistence failure and account changes must not consume or redirect content.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { useIncomingShareComposer } from '@/session/useIncomingShareComposer';
import { __resetIncomingShareForTest, currentIncomingShareBatch, discardIncomingShareBatch, receiveIncomingShare, stageIncomingShareBatch, selectIncomingShareDestination, incomingShareBatchId, incomingShareDestination } from '@/session/incomingShare';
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
function Composer({ destination = 'chosen', ready = true, count = 0, attachmentsSupported, deviceSelection, canonicalRedirect }: {
  destination?: string | readonly string[]; ready?: boolean; count?: number; attachmentsSupported?: boolean;
  deviceSelection?: Parameters<typeof useIncomingShareComposer>[0]['deviceSelection'];
  canonicalRedirect?: { current: string | null };
}) {
  useIncomingShareComposer({ destination, ready, attachmentsSupported, deviceSelection, canonicalRedirect, attachmentCount: count, appendText, enqueueUploads, onError, getPendingUploadCount: () => 0 });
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
it('switches the reused new-task composer before consuming an explicitly targeted share', () => {
  const acknowledge = vi.fn();
  const batch = stageIncomingShareBatch([link, file], acknowledge)!;
  const destinationDevice = { deviceId: 'computer-b', name: 'Computer B' };
  selectIncomingShareDestination(batch.id, 'new', destinationDevice);
  const selectDevice = vi.fn();
  act(() => root.render(<Composer destination="new" ready={false} deviceSelection={{ selectedId: 'computer-a', select: selectDevice }} />));
  expect(selectDevice).not.toHaveBeenCalled();

  act(() => root.render(<Composer destination="new" deviceSelection={{ selectedId: 'computer-a', select: selectDevice }} />));
  expect(selectDevice).toHaveBeenCalledExactlyOnceWith(destinationDevice);
  expect(acknowledge).not.toHaveBeenCalled();
  expect(appendText).not.toHaveBeenCalled();
  expect(enqueueUploads).not.toHaveBeenCalled();

  act(() => root.render(<Composer destination="new" deviceSelection={{ selectedId: 'computer-b', select: selectDevice }} />));
  expect(selectDevice).toHaveBeenCalledOnce();
  expect(acknowledge).toHaveBeenCalledOnce();
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(enqueueUploads).toHaveBeenCalledOnce();
});

it('keeps every file pending when the destination tray is full', () => {
  const ack = share();
  act(() => root.render(<Composer count={20} />));
  expect(ack).not.toHaveBeenCalled(); expect(appendText).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith('composer.upload.maxAttachments');
  act(() => root.render(<Composer count={19} />));
  expect(ack).toHaveBeenCalledOnce(); expect(enqueueUploads).toHaveBeenCalledOnce();
});
it('retries a transient acknowledgement failure once automatically before reporting an error', () => {
  const ack = share(vi.fn().mockImplementationOnce(() => { throw new Error('EWOULDBLOCK'); }));
  act(() => root.render(<Composer />));
  expect(ack).toHaveBeenCalledTimes(2);
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(onError).toHaveBeenCalledWith(null);
});
it('does not expose unacknowledged content after repeated failure, and retries when the composer refocuses', () => {
  const ack = share(vi.fn()
    .mockImplementationOnce(() => { throw new Error('disk'); })
    .mockImplementationOnce(() => { throw new Error('disk'); }));
  act(() => root.render(<Composer />));
  expect(appendText).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith('composer.upload.shareReceiveFailed');
  h.focused = false; act(() => root.render(<Composer />));
  h.focused = true; act(() => root.render(<Composer />));
  expect(appendText).toHaveBeenCalledOnce(); expect(ack).toHaveBeenCalledTimes(3);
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
  const ack = vi.fn();
  stageIncomingShareBatch([link, file], ack);
  expect(discardIncomingShareBatch(incomingShareBatchId([link, file]))).toBe(true);
  act(() => root.render(<Composer />));
  expect(ack).toHaveBeenCalledOnce(); expect(appendText).not.toHaveBeenCalled();
  let nextAck!: ReturnType<typeof share>;
  act(() => { nextAck = share(); });
  act(() => root.render(<Composer />));
  expect(nextAck).toHaveBeenCalledOnce(); expect(appendText).toHaveBeenCalledOnce();
});

// 入口/结果：真实 composer + mailbox 在任务 key 换代时保留文字、文件直到新编辑器可用。
// #15369：原用例仅 rerender 同一组件。最小反例为旧任务未就绪，路由确认同一伙伴换代后重挂。tier: unit。
it('retains a companion share across a keyed remount until the replacement task is ready', () => {
  const resource = { collectionId: 'companions', kind: 'bot', id: 'alice' };
  const oldResourceDestination = incomingShareDestination('host', 'old-task', resource);
  const newResourceDestination = incomingShareDestination('host', 'new-task', resource);
  const previousRedirect = { current: null as string | null };
  const batch = stageIncomingShareBatch([link, file], vi.fn())!;
  selectIncomingShareDestination(batch.id, oldResourceDestination);
  act(() => root.render(<Composer key="old-task" destination={oldResourceDestination} ready={false} canonicalRedirect={previousRedirect} />));
  previousRedirect.current = newResourceDestination;
  act(() => root.render(<Composer key="new-task" destination={newResourceDestination} ready={false} />));
  expect(batch.acknowledge).not.toHaveBeenCalled();
  expect(appendText).not.toHaveBeenCalled();
  act(() => root.render(<Composer key="new-task" destination={newResourceDestination} />));
  expect(batch.acknowledge).toHaveBeenCalledOnce();
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(enqueueUploads).toHaveBeenCalledOnce();
});

// 入口/结果：真实 composer 卸载后 mailbox 按目标作废。#15369 负例：未确认换代或目标不同，
// 不能误保留旧任务。已有离开测试不含已收到另一目标换代信号的情况。tier: unit。
it.each([null, 'different-resource'])('still abandons an unclaimed share when the redirect is %s', (redirect) => {
  const destination = incomingShareDestination('host', 'old-task', { collectionId: 'teammates', kind: 'bot', id: 'alice' });
  const batch = stageIncomingShareBatch([link, file], vi.fn())!;
  selectIncomingShareDestination(batch.id, destination);
  act(() => root.render(<Composer destination={destination} ready={false} canonicalRedirect={{ current: redirect }} />));
  act(() => root.render(null));
  expect(currentIncomingShareBatch()).toBeNull();
  expect(batch.acknowledge).toHaveBeenCalledOnce();
  expect(enqueueUploads).not.toHaveBeenCalled();
});

// 入口/结果：真实 composer 和 mailbox，未聚焦的匹配页卸载不清掉目标分享。
// #15369：旧测试只覆盖目标编辑器卸载；最小反例是未聚焦的旁观页先卸载、目标随后就绪。tier: unit。
it('does not let an unfocused matching composer abandon a share for the destination', () => {
  const destination = incomingShareDestination('host', 'main', { collectionId: 'teammates', kind: 'bot', id: 'alice' });
  const batch = stageIncomingShareBatch([link, file], vi.fn())!;
  selectIncomingShareDestination(batch.id, destination);
  h.focused = false;
  act(() => root.render(<Composer key="background" destination={destination} />));
  act(() => root.render(null));
  expect(batch.acknowledge).not.toHaveBeenCalled();
  h.focused = true;
  act(() => root.render(<Composer key="target" destination={destination} />));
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

it('retains file batches when a target composer does not support attachments, while still delivering text-only shares', () => {
  const fileAck = share();
  act(() => root.render(<Composer destination="chosen" attachmentsSupported={false} />));
  expect(fileAck).not.toHaveBeenCalled();
  expect(enqueueUploads).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith('composer.upload.noFileRead');

  __resetIncomingShareForTest();
  vi.clearAllMocks();
  const textAck = vi.fn();
  const textBatch = stageIncomingShareBatch([link], textAck, 'text-only')!;
  selectIncomingShareDestination(textBatch.id, 'chosen');
  act(() => root.render(<Composer destination="chosen" attachmentsSupported={false} />));
  expect(textAck).toHaveBeenCalledOnce();
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
});

// 入口/结果：收件箱和真实 composer hook；依据 #15369 异步清槽可导致未交付分享冷启丢失。
// 缺口：旧测试停在进程内；最小反例：同步清槽失败后进入编辑态，后台回收进程，
// 冷启动仍应读到原分享。tier: unit。
it('keeps the native share recoverable when clearing fails and the composer becomes unready', async () => {
  const raw = [{ shareType: 'url' as const, value: link.value }];
  let slot = raw;
  let locked = true;
  const native = {
    getSharedPayloads: () => slot,
    clearSharedPayloads: () => {
      if (locked) throw new Error('EWOULDBLOCK');
      slot = [];
    },
    // Older code calls this while no composer can accept the share.
    clearSharedPayloadsAsync: async () => { await Promise.resolve(); slot = []; },
  };
  receiveIncomingShare(native);
  selectIncomingShareDestination(currentIncomingShareBatch()!.id, 'task-a');
  act(() => root.render(<Composer destination="task-a" />));
  act(() => root.render(<Composer destination="task-a" ready={false} />));
  await act(async () => { await Promise.resolve(); });
  expect(appendText).not.toHaveBeenCalled();

  act(() => {
    __resetIncomingShareForTest(); // OS reclaimed the process without React unmount cleanup.
    receiveIncomingShare(native);
  });
  expect(currentIncomingShareBatch()?.payloads[0]?.value).toBe(link.value);
  locked = false;
  act(() => selectIncomingShareDestination(currentIncomingShareBatch()!.id, 'task-a'));
  act(() => root.render(<Composer destination="task-a" />));
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(slot).toEqual([]);
});

it('abandons an unclaimed share when switching tasks in place or unmounting', () => {
  const discardSecond = vi.fn();
  const second = stageIncomingShareBatch([link], vi.fn(() => { throw new Error('EWOULDBLOCK'); }), 'locked-switch', {
    discard: discardSecond, hasNativeId: true,
  })!;
  selectIncomingShareDestination(second.id, 'task-a');
  act(() => root.render(<Composer destination="task-a" />));
  act(() => root.render(<Composer destination="task-b" />));
  expect(discardSecond).toHaveBeenCalledOnce();
  expect(appendText).not.toHaveBeenCalled();

  // Unmounting while unclaimed abandons the assigned batch so it never resurfaces on next cold start.
  const discardThird = vi.fn();
  act(() => {
    const third = stageIncomingShareBatch([link], vi.fn(), 'unmount-abandon', { discard: discardThird, hasNativeId: true })!;
    selectIncomingShareDestination(third.id, 'task-c');
  });
  act(() => root.render(<Composer destination="task-c" ready={false} />));
  act(() => root.unmount());
  expect(discardThird).toHaveBeenCalledOnce();
  root = createRoot(document.createElement('div'));
});
