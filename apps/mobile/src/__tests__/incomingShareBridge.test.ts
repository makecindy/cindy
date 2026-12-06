// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IncomingShareBridge } from '@/session/IncomingShareBridge';

const mock = vi.hoisted(() => ({
  os: 'ios' as 'ios' | 'android' | 'web',
  linkReceived: undefined as ((event: { url: string }) => void) | undefined,
  foreground: undefined as ((state: string) => void) | undefined,
  cleanup: vi.fn(), hydrate: vi.fn(), receive: vi.fn(), stop: vi.fn(),
  resolveResumeSource: vi.fn(),
  ownerChanged: undefined as (() => void) | undefined,
  switching: false, appState: 'active', unsubscribe: vi.fn(),
  batch: null as { id: string; stageToken?: object; destination?: string } | null,
  segments: [] as string[], navigate: vi.fn(),
  auth: { initialized: true, isAuthenticated: true },
}));
vi.mock('react-native', () => ({
  Platform: { get OS() { return mock.os; } },
  AppState: {
    get currentState() { return mock.appState; },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mock.foreground = listener; return { remove: vi.fn() };
    },
  },
  Linking: { addEventListener: (_event: string, listener: (event: { url: string }) => void) => {
    mock.linkReceived = listener; return { remove: vi.fn() };
  } },
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ navigate: mock.navigate }), useSegments: () => mock.segments }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => mock.auth }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ switching: mock.switching }),
  subscribeMobileAuthOwner: (listener: () => void) => { mock.ownerChanged = listener; return mock.unsubscribe; },
}));
vi.mock('@/session/mobileSessionResume', () => ({
  resolveResumeSource: (...args: unknown[]) => mock.resolveResumeSource(...args),
}));
vi.mock('@/session/incomingShare', () => ({
  currentIncomingShareBatch: () => mock.batch,
  hydrateIncomingShareLedger: mock.hydrate,
  receiveIncomingShare: mock.receive,
  useIncomingShareBatch: () => mock.batch,
  watchIncomingShareAccount: () => mock.stop,
}));
vi.mock('@/session/incomingShareNative', () => ({}));
vi.mock('@/session/incomingShareCleanup', () => ({ cleanupExpiredIncomingShares: mock.cleanup }));

let root: Root;
let container: HTMLDivElement;
let mounted: boolean;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => {
  vi.clearAllMocks();
  mock.os = 'ios';
  mock.ownerChanged = undefined; mock.linkReceived = undefined; mock.foreground = undefined;
  mock.batch = null; mock.segments = [];
  mock.auth = { initialized: true, isAuthenticated: true };
  mock.switching = false; mock.appState = 'active';
  mock.cleanup.mockReset().mockResolvedValue(undefined);
  mock.hydrate.mockReset().mockResolvedValue(undefined);
  mock.receive.mockReset().mockResolvedValue(undefined);
  container = document.createElement('div'); document.body.append(container);
  root = createRoot(container); mounted = true;
});
afterEach(async () => {
  if (mounted) await act(() => root.unmount());
  container.remove();
});
async function render() {
  await act(async () => { root.render(createElement(IncomingShareBridge)); await vi.dynamicImportSettled(); });
}
async function flush() { await act(async () => { await vi.dynamicImportSettled(); }); }
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Bug: foreground and the delayed URL event reset the chosen share target.
// Exercise real React effects through the production bridge, at native/router boundaries.
it('does not reopen the chooser when the share URL arrives after selecting a target', async () => {
  mock.batch = { id: 'shared' };
  await render();
  expect(mock.navigate).toHaveBeenCalledExactlyOnceWith('/incoming-share');
  mock.segments = ['incoming-share']; await render();
  mock.batch = { id: 'shared', destination: 'companion' };
  mock.segments = ['sessions', '[sessionId]']; await render();
  mock.foreground!('active');
  mock.linkReceived!({ url: 'cindy://expo-sharing' });
  await flush(); await render();
  expect(mock.receive.mock.calls.length).toBeGreaterThan(1);
  expect(mock.navigate).toHaveBeenCalledTimes(1);
});

it('leaves a retained batch alone and opens the chooser for a new share', async () => {
  mock.batch = { id: 'first' }; await render();
  mock.segments = ['incoming-share']; await render();
  mock.segments = []; await render();
  mock.linkReceived!({ url: 'cindy://expo-sharing' }); await flush(); await render();
  expect(mock.navigate).toHaveBeenCalledTimes(1);
  mock.batch = { id: 'second' }; await render();
  expect(mock.navigate).toHaveBeenCalledTimes(2);
});

it('does not mark a batch presented until authentication is ready', async () => {
  mock.batch = { id: 'pending-login' }; mock.auth.initialized = false;
  mock.segments = ['incoming-share']; await render();
  expect(mock.navigate).not.toHaveBeenCalled();
  mock.segments = []; mock.auth.initialized = true; await render();
  expect(mock.navigate).toHaveBeenCalledExactlyOnceWith('/incoming-share');
});

it('serializes overlapping foreground and URL reads after expiry cleanup', async () => {
  const cleanup = deferred(); const read = deferred();
  mock.cleanup.mockReturnValueOnce(cleanup.promise);
  mock.receive.mockReturnValueOnce(read.promise);
  await render();
  mock.foreground!('active'); mock.linkReceived!({ url: 'cindy://expo-sharing' });
  expect(mock.cleanup).toHaveBeenCalledOnce(); expect(mock.receive).not.toHaveBeenCalled();
  cleanup.resolve(); await flush();
  expect(mock.receive).toHaveBeenCalledOnce();
  mock.foreground!('active'); await flush();
  expect(mock.receive).toHaveBeenCalledOnce();
  read.resolve(); await flush();
  expect(mock.receive).toHaveBeenCalledTimes(2);
  expect(mock.cleanup).toHaveBeenCalledTimes(2);
});

it('does not stage after the bridge unmounts during cleanup', async () => {
  const cleanup = deferred(); mock.cleanup.mockReturnValueOnce(cleanup.promise);
  await render();
  await act(() => root.unmount()); mounted = false;
  cleanup.resolve(); await flush();
  expect(mock.receive).not.toHaveBeenCalled();
  expect(mock.stop).toHaveBeenCalledOnce();
  expect(mock.unsubscribe).toHaveBeenCalledOnce();
});

it('keeps receiving if cleanup is unavailable in an older binary', async () => {
  mock.cleanup.mockRejectedValue(new Error('unavailable'));
  await render();
  expect(mock.receive).toHaveBeenCalledOnce();
});

it('refreshes only when an account switch settles in foreground', async () => {
  await render();
  mock.switching = true; mock.ownerChanged!(); await flush();
  expect(mock.cleanup).toHaveBeenCalledOnce();
  mock.switching = false; mock.appState = 'background'; mock.ownerChanged!(); await flush();
  expect(mock.cleanup).toHaveBeenCalledOnce();
  mock.appState = 'active'; mock.ownerChanged!(); await flush();
  expect(mock.receive).toHaveBeenCalledTimes(2);
});

// Bug (App Store crash logs, 2026-11): iOS ends a background-launched app with 0xdead10cc when it
// is suspended while the native inbox read holds the App Group file lock. Minimal input: the
// bridge mounts while AppState is 'background'. The read must wait for the foreground event.
it('defers the first native read of a background launch until the app is foreground', async () => {
  mock.appState = 'background';
  await render();
  expect(mock.cleanup).not.toHaveBeenCalled();
  expect(mock.receive).not.toHaveBeenCalled();
  mock.appState = 'active'; mock.foreground!('active'); await flush();
  expect(mock.receive).toHaveBeenCalledOnce();
});

it('ignores unrelated links and retries a native read on a later share notification', async () => {
  mock.receive.mockRejectedValueOnce(new Error('temporarily unavailable'));
  await render();
  mock.linkReceived!({ url: 'cindy://auth?code=example' }); await flush();
  expect(mock.receive).toHaveBeenCalledOnce();
  mock.linkReceived!({ url: 'cindy://expo-sharing' }); await flush();
  expect(mock.receive).toHaveBeenCalledTimes(2);
});

// 入口/结果：真实 IncomingShareBridge 在 Android 挂载并接收原生分享链接；依据：此前硬编码仅 ios 生效导致 Android 分享链路静默跳过；
// 缺口：原测试固定 Platform.OS='ios'；最小反例：Platform.OS='android' 时收到 cindycn://expo-sharing 必须触发清理、读取与跳转。
it('receives native shares and opens the chooser on Android as well as iOS', async () => {
  mock.os = 'android';
  mock.batch = { id: 'android-share-1' };
  await render();
  expect(mock.cleanup).toHaveBeenCalledOnce();
  expect(mock.receive).toHaveBeenCalledOnce();
  expect(mock.navigate).toHaveBeenCalledExactlyOnceWith('/incoming-share');
  mock.linkReceived!({ url: 'cindycn://expo-sharing' }); await flush();
  expect(mock.receive).toHaveBeenCalledTimes(2);
});

// 入口/结果：真实 IncomingShareBridge 的 presentedBatchIds 集合去重；依据：单字符串记录会在展示第二批后遗忘第一批，退回第一批时重复劫持导航；
// 缺口：原测试未覆盖「保留旧批 → 展示新批 → 回到旧批」；最小反例：batch 从 first → second → first 时 navigate 只触发两次。
it('does not re-hijack navigation for an already presented retained batch after handling a newer share', async () => {
  mock.batch = { id: 'first' }; await render();
  expect(mock.navigate).toHaveBeenCalledTimes(1);
  mock.batch = { id: 'second' }; await render();
  expect(mock.navigate).toHaveBeenCalledTimes(2);
  mock.batch = { id: 'first' }; await render();
  expect(mock.navigate).toHaveBeenCalledTimes(2);
});

it('waits while add-account is active and opens the chooser once the user leaves it', async () => {
  mock.batch = { id: 'while-adding' };
  mock.segments = ['add-account'];
  await render();
  expect(mock.navigate).not.toHaveBeenCalled();
  mock.segments = [];
  await render();
  expect(mock.navigate).toHaveBeenCalledExactlyOnceWith('/incoming-share');
});

// 入口/结果：IncomingShareBridge 读取异常与 stageToken 展示去重；依据：#15369 坏读阻断冷启会话恢复，以及旧原生包重复分享同文本时仅按字符串 ID 拦截；
// 缺口：原测试未覆盖读取抛错后的 resolveResumeSource('share', false) 与同 ID 新 stageToken 再次展示；
// 最小反例：receive 抛错应传 false 放行恢复；同一 legacy id 换新 stageToken 时应再次打开 /incoming-share；tier: unit。
it('unblocks cold-start resume on share read failure and presents a fresh legacy share with identical id', async () => {
  mock.receive.mockRejectedValueOnce(new Error('native read error'));
  await render();
  expect(mock.hydrate).toHaveBeenCalledOnce();
  expect(mock.resolveResumeSource).toHaveBeenCalledWith('share', false);

  const firstToken = {};
  mock.batch = { id: '["same legacy text"]', stageToken: firstToken };
  await render();
  expect(mock.navigate).toHaveBeenCalledTimes(1);
  // Same staged batch keeps its token across payload edits / re-renders and never re-opens.
  mock.batch = { id: '["same legacy text"]', stageToken: firstToken };
  await render();
  expect(mock.navigate).toHaveBeenCalledTimes(1);
  // A fresh share of the same legacy text gets a new stageToken and opens the chooser again.
  mock.batch = { id: '["same legacy text"]', stageToken: {} };
  await render();
  expect(mock.navigate).toHaveBeenCalledTimes(2);
});
