// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useMobileNavIndex } from '../session/useMobileNavIndex';

const log = vi.hoisted(() => vi.fn());
vi.mock('../debug/mobileDebugLog', () => ({ mobileDebugLog: log }));

type Input = Parameters<typeof useMobileNavIndex>[0];
const entry = (ms: number) => ({ id: String(ms), sender: { createdAt: new Date(ms).toISOString() }, isOwn: true, preview: String(ms) });
const page = (times: readonly number[], next: number | null, clearedAtMs: number | null = null) => ({
  entries: times.map(entry), hasMore: next !== null, nextCursor: next === null ? null : { createdAt: next, rowid: next }, clearedAtMs,
});

async function mount(readNavIndex: Input['readNavIndex'], overrides: Partial<Input> = {}) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  let value!: ReturnType<typeof useMobileNavIndex>;
  let props: Input = {
    accountGeneration: 51, deviceId: 'device', sessionId: 'session', settingsOpen: true, hasUnloadedHistory: true,
    isWorker: false, companionChat: false, isScheduleDetail: false, remoteHistoryAvailable: true,
    creationBlocksReads: false, clearedAtMs: null, readNavIndex, ...overrides,
  };
  function View() { value = useMobileNavIndex(props); return null; }
  const render = (patch: Partial<Input> = {}) => act(async () => {
    props = { ...props, ...patch };
    root.render(createElement(View));
  });
  await render();
  return { get value() { return value; }, render, unmount: () => act(async () => root.unmount()) };
}

it('does no work until the settings menu opens and aborts a stale result on close', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof page>>();
  const read = vi.fn<Input['readNavIndex']>().mockReturnValue(pending.promise);
  const hook = await mount(read, { settingsOpen: false });
  try {
    expect(read).not.toHaveBeenCalled();
    await hook.render({ settingsOpen: true });
    expect(read).toHaveBeenCalledExactlyOnceWith('session', undefined, expect.any(AbortSignal));
    await hook.render({ settingsOpen: false });
    expect(read.mock.calls[0][2]?.aborted).toBe(true);
    await act(async () => pending.resolve(page([12], 10)));
    expect(hook.value).toMatchObject({ active: false, indexedQuestions: null, hasMore: false });
  } finally { await hook.unmount(); }
});

it('caches unsupported for the target device until expiry or account change', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const read = vi.fn<Input['readNavIndex']>().mockRejectedValue({ code: 'CHANNEL_NOT_ALLOWED', message: 'private' });
  log.mockClear();
  const hook = await mount(read, { deviceId: 'old-device' });
  try {
    await hook.render({ sessionId: 'older-session' });
    expect(read).toHaveBeenCalledTimes(1);
    expect(hook.value.active).toBe(false);
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', '[nav-index]', { stage: 'first', code: 'NAV_INDEX_UNSUPPORTED' });
    vi.setSystemTime(Date.now() + 600_001);
    await hook.render({ sessionId: 'session' });
    expect(read).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    await hook.render({ accountGeneration: 52 });
    expect(read).toHaveBeenCalledTimes(3);
  } finally { await hook.unmount(); vi.useRealTimers(); }
});

it.each([
  { isWorker: true }, { companionChat: true }, { isScheduleDetail: true }, { hasUnloadedHistory: false },
  { creationBlocksReads: true }, { remoteHistoryAvailable: false },
])('does not request an index for %j', async overrides => {
  const read = vi.fn<Input['readNavIndex']>();
  const hook = await mount(read, overrides);
  try { expect(read).not.toHaveBeenCalled(); } finally { await hook.unmount(); }
});

it('coalesces simultaneous load-more presses and stops immediately at the side-chat boundary', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof page>>();
  const read = vi.fn<Input['readNavIndex']>().mockResolvedValueOnce(page([8, 9], 7)).mockReturnValueOnce(pending.promise);
  const hook = await mount(read, { sideChatBoundary: 6 });
  try {
    await act(async () => {
      void hook.value.loadOlder();
      void hook.value.loadOlder();
    });
    expect(hook.value.loadingOlder).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith('session', { before: { createdAt: 7, rowid: 7 }, clearedAtMs: null }, expect.any(AbortSignal));
    await act(async () => pending.resolve(page([5, 6, 7], 4)));
    expect(hook.value.indexedQuestions?.map(row => row.clientId)).toEqual(['6', '7', '8', '9']);
    expect(hook.value.hasMore).toBe(false);
    await act(async () => hook.value.loadOlder());
    expect(read).toHaveBeenCalledTimes(2);
  } finally { await hook.unmount(); }
});

it('stops pagination on the first page when that page already crossed the boundary', async () => {
  const read = vi.fn<Input['readNavIndex']>().mockResolvedValueOnce(page([5, 6, 7], 4));
  const hook = await mount(read, { sideChatBoundary: 6 });
  try {
    expect(hook.value.indexedQuestions?.map(row => row.clientId)).toEqual(['6', '7']);
    expect(hook.value.hasMore).toBe(false);
    await act(async () => hook.value.loadOlder());
    expect(read).toHaveBeenCalledTimes(1);
  } finally { await hook.unmount(); }
});

it('restarts a changed clear boundary at most once per open scope', async () => {
  const read = vi.fn<Input['readNavIndex']>()
    .mockResolvedValueOnce(page([10], 9))
    .mockResolvedValueOnce(page([], null, 2))
    .mockResolvedValueOnce(page([10], 9, 2))
    .mockResolvedValueOnce(page([], null, 3));
  const hook = await mount(read);
  try {
    await act(async () => hook.value.loadOlder());
    expect(read).toHaveBeenNthCalledWith(3, 'session', { clearedAtMs: 2 }, expect.any(AbortSignal));
    await act(async () => hook.value.loadOlder());
    expect(read).toHaveBeenCalledTimes(4);
    expect(hook.value).toMatchObject({ active: false, indexedQuestions: null, loadingOlder: false });
  } finally { await hook.unmount(); }
});

it('labels a malformed first page as a server payload error before falling back', async () => {
  log.mockClear();
  const read = vi.fn<Input['readNavIndex']>().mockResolvedValue({ ...page([9], 8), nextCursor: null });
  const hook = await mount(read);
  try {
    expect(hook.value).toMatchObject({ active: false, indexedQuestions: null });
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', '[nav-index]', {
      stage: 'first', code: 'NAV_INDEX_INVALID_PAYLOAD',
    });
  } finally { await hook.unmount(); }
});

it('keeps previous questions when the next page repeats the cursor', async () => {
  log.mockClear();
  const read = vi.fn<Input['readNavIndex']>()
    .mockResolvedValueOnce(page([9], 8))
    .mockResolvedValueOnce(page([7, 8], 8));
  const hook = await mount(read);
  try {
    await act(async () => hook.value.loadOlder());
    expect(hook.value).toMatchObject({ active: true, hasMore: true, loadingOlder: false });
    expect(hook.value.indexedQuestions?.map(question => question.clientId)).toEqual(['9']);
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', '[nav-index]', {
      stage: 'older', code: 'NAV_INDEX_INVALID_PAYLOAD',
    });
  } finally { await hook.unmount(); }
});

it('keeps the consistent page available for manual retry after a transient pagination failure', async () => {
  log.mockClear();
  const read = vi.fn<Input['readNavIndex']>()
    .mockResolvedValueOnce(page([9], 8))
    .mockRejectedValueOnce({ code: 'INVOKE_TIMEOUT', message: 'private' })
    .mockResolvedValueOnce(page([7, 8], null));
  const hook = await mount(read, { deviceId: 'retry-device' });
  try {
    await act(async () => hook.value.loadOlder());
    expect(hook.value).toMatchObject({ active: true, hasMore: true, loadingOlder: false });
    expect(hook.value.indexedQuestions?.map(row => row.clientId)).toEqual(['9']);
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', '[nav-index]', { stage: 'older', code: 'SYNC_INVOKE_TIMEOUT' });
    await act(async () => hook.value.loadOlder());
    expect(hook.value.indexedQuestions?.map(row => row.clientId)).toEqual(['7', '8', '9']);
  } finally { await hook.unmount(); }
});

it('reports a transient pagination failure as retryable and keeps the page', async () => {
  const read = vi.fn<Input['readNavIndex']>()
    .mockResolvedValueOnce(page([9], 8))
    .mockRejectedValueOnce({ message: 'SYNC_FAILED' });
  const hook = await mount(read);
  try {
    await act(async () => hook.value.loadOlder());
    expect(hook.value.error).toBe('retry');
    expect(hook.value).toMatchObject({ active: true, hasMore: true, loadingOlder: false });
    expect(hook.value.indexedQuestions?.map(row => row.clientId)).toEqual(['9']);
  } finally { await hook.unmount(); }
});

it('treats a request aborted by the other side as retryable too', async () => {
  const read = vi.fn<Input['readNavIndex']>()
    .mockResolvedValueOnce(page([9], 8))
    .mockRejectedValueOnce({ name: 'AbortError' });
  const hook = await mount(read, { deviceId: 'aborted-device' });
  try {
    await act(async () => hook.value.loadOlder());
    expect(hook.value.error).toBe('retry');
    expect(hook.value).toMatchObject({ active: true, hasMore: true, loadingOlder: false });
    expect(hook.value.indexedQuestions?.map(row => row.clientId)).toEqual(['9']);
  } finally { await hook.unmount(); }
});

it.each([
  [{ code: 'ACCESS_REVOKED' }, 'SYNC_ACCESS_REVOKED'],
  [{ code: 'PAYLOAD_TOO_LARGE' }, 'NAV_INDEX_OVERSIZED'],
])('reports the %j (%s) index as unavailable and drops the page', async (rejection, code) => {
  log.mockClear();
  const read = vi.fn<Input['readNavIndex']>()
    .mockResolvedValueOnce(page([9], 8))
    .mockRejectedValueOnce(rejection);
  const hook = await mount(read, { deviceId: 'dropped-device' });
  try {
    await act(async () => hook.value.loadOlder());
    expect(hook.value.error).toBe('unavailable');
    expect(hook.value).toMatchObject({ active: false, indexedQuestions: null, hasMore: false, loadingOlder: false });
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', '[nav-index]', { stage: 'older', code });
    await act(async () => hook.value.loadOlder());
    expect(read).toHaveBeenCalledTimes(2);
  } finally { await hook.unmount(); }
});

it('reports a failed first page as unavailable', async () => {
  const read = vi.fn<Input['readNavIndex']>().mockRejectedValue({ message: 'SYNC_FAILED' });
  const hook = await mount(read, { deviceId: 'first-page-device' });
  try {
    expect(hook.value.error).toBe('unavailable');
    expect(hook.value).toMatchObject({ active: false, indexedQuestions: null, hasMore: false, loadingOlder: false });
  } finally { await hook.unmount(); }
});

it('carries the attachment type of indexed attachment-only prompts', async () => {
  const read = vi.fn<Input['readNavIndex']>().mockResolvedValueOnce({
    entries: [{
      id: 'image', sender: { createdAt: new Date(13).toISOString() }, isOwn: true,
      preview: 'photo.png', attachmentKind: 'image',
    }],
    hasMore: false, nextCursor: null, clearedAtMs: null,
  });
  const hook = await mount(read, { deviceId: 'attachment-device' });
  try {
    expect(hook.value.indexedQuestions?.[0]).toMatchObject({ clientId: 'image', preview: 'photo.png', attachmentKind: 'image' });
  } finally { await hook.unmount(); }
});

it('leaves no error for a device that has no question index', async () => {
  const read = vi.fn<Input['readNavIndex']>().mockRejectedValue({ code: 'CHANNEL_NOT_ALLOWED', message: 'private' });
  const hook = await mount(read, { deviceId: 'legacy-device' });
  try {
    expect(hook.value.error).toBeNull();
    expect(hook.value).toMatchObject({ active: false, indexedQuestions: null, hasMore: false });
  } finally { await hook.unmount(); }
});

it('sets no error for a read cut off by closing the menu', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof page>>();
  const read = vi.fn<Input['readNavIndex']>()
    .mockResolvedValueOnce(page([9], 8))
    .mockReturnValueOnce(pending.promise);
  const hook = await mount(read);
  try {
    await act(async () => { void hook.value.loadOlder(); });
    expect(hook.value.loadingOlder).toBe(true);
    await hook.render({ settingsOpen: false });
    await act(async () => pending.reject({ name: 'AbortError' }));
    expect(hook.value.error).toBeNull();
    expect(hook.value).toMatchObject({ active: false, indexedQuestions: null, loadingOlder: false });
  } finally { await hook.unmount(); }
});

it('clears the error while a new attempt is in flight and keeps it clear when that attempt succeeds', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof page>>();
  const read = vi.fn<Input['readNavIndex']>()
    .mockResolvedValueOnce(page([9], 8))
    .mockRejectedValueOnce({ message: 'SYNC_FAILED' })
    .mockReturnValueOnce(pending.promise);
  const hook = await mount(read);
  try {
    await act(async () => hook.value.loadOlder());
    expect(hook.value.error).toBe('retry');
    await act(async () => { void hook.value.loadOlder(); });
    expect(hook.value).toMatchObject({ error: null, loadingOlder: true });
    await act(async () => pending.resolve(page([7, 8], null)));
    expect(hook.value.error).toBeNull();
    expect(hook.value.indexedQuestions?.map(row => row.clientId)).toEqual(['7', '8', '9']);
  } finally { await hook.unmount(); }
});

it('sets the error again when the new attempt fails as well', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof page>>();
  const read = vi.fn<Input['readNavIndex']>()
    .mockResolvedValueOnce(page([9], 8))
    .mockRejectedValueOnce({ code: 'INVOKE_TIMEOUT', message: 'private' })
    .mockReturnValueOnce(pending.promise);
  const hook = await mount(read);
  try {
    await act(async () => hook.value.loadOlder());
    expect(hook.value.error).toBe('retry');
    await act(async () => { void hook.value.loadOlder(); });
    expect(hook.value.error).toBeNull();
    await act(async () => pending.reject({ code: 'INVOKE_TIMEOUT', message: 'private' }));
    expect(hook.value.error).toBe('retry');
    expect(hook.value).toMatchObject({ active: true, hasMore: true, loadingOlder: false });
    expect(hook.value.indexedQuestions?.map(row => row.clientId)).toEqual(['9']);
  } finally { await hook.unmount(); }
});

it('clears the error when the menu closes and reopens', async () => {
  const read = vi.fn<Input['readNavIndex']>()
    .mockRejectedValueOnce({ code: 'PAYLOAD_TOO_LARGE' })
    .mockResolvedValueOnce(page([9], 8));
  const hook = await mount(read, { deviceId: 'reopen-device' });
  try {
    expect(hook.value.error).toBe('unavailable');
    await hook.render({ settingsOpen: false });
    expect(hook.value.error).toBeNull();
    await hook.render({ settingsOpen: true });
    expect(read).toHaveBeenCalledTimes(2);
    expect(hook.value).toMatchObject({ error: null, active: true, hasMore: true });
  } finally { await hook.unmount(); }
});
