// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import { IncomingShareBridge } from '@/session/IncomingShareBridge';

const mock = vi.hoisted(() => ({
  os: 'ios' as 'ios' | 'android' | 'web',
  linkReceived: undefined as ((event: { url: string }) => void) | undefined,
  nativeUpdated: undefined as (() => void) | undefined,
  nativeUnsubscribe: vi.fn(),
  foreground: undefined as ((state: string) => void) | undefined,
  cleanup: vi.fn(), hydrate: vi.fn(), receive: vi.fn(), stop: vi.fn(),
  resolveResumeSource: vi.fn(),
  owner: null as { accountKey: string; generation: number } | null,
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
  getMobileAuthOwner: () => mock.owner ?? { switching: mock.switching },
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
vi.mock('@/session/incomingShareNative', () => ({
  subscribeIncomingShareUpdates: (listener: () => void) => {
    mock.nativeUpdated = listener;
    return mock.nativeUnsubscribe;
  },
}));
vi.mock('@/session/incomingShareCleanup', () => ({ cleanupExpiredIncomingShares: mock.cleanup }));

let root: Root;
let container: HTMLDivElement;
let mounted: boolean;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => {
  vi.clearAllMocks();
  mock.os = 'ios';
  mock.ownerChanged = undefined; mock.linkReceived = undefined; mock.nativeUpdated = undefined; mock.foreground = undefined;
  mock.batch = null; mock.segments = [];
  mock.auth = { initialized: true, isAuthenticated: true };
  mock.switching = false; mock.appState = 'active'; mock.owner = null;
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
function callOrder() {
  const entries: Array<[number, string]> = [];
  const record = (name: string, fn: Mock) => fn.mock.invocationCallOrder.forEach((at) => { entries.push([at, name]); });
  record('cleanup', mock.cleanup); record('hydrate', mock.hydrate);
  record('receive', mock.receive); record('resolve', mock.resolveResumeSource);
  return entries.sort((a, b) => a[0] - b[0]).map(([, name]) => name);
}
const signedIn = (accountKey: string) => { mock.owner = { accountKey, generation: 1 }; };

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

it('serializes overlapping foreground and URL reads and sweeps once after each read', async () => {
  const read = deferred();
  mock.receive.mockReturnValueOnce(read.promise);
  await render();
  mock.foreground!('active'); mock.linkReceived!({ url: 'cindy://expo-sharing' });
  expect(mock.receive).toHaveBeenCalledOnce(); expect(mock.cleanup).not.toHaveBeenCalled();
  read.resolve(); await flush();
  expect(mock.receive).toHaveBeenCalledTimes(2);
  expect(mock.cleanup).toHaveBeenCalledTimes(2);
  expect(callOrder()).toEqual(['hydrate', 'receive', 'cleanup', 'hydrate', 'receive', 'cleanup']);
});

it('does not stage after the bridge unmounts during ledger hydration', async () => {
  const hydrate = deferred(); mock.hydrate.mockReturnValueOnce(hydrate.promise);
  await render();
  await act(() => root.unmount()); mounted = false;
  hydrate.resolve(); await flush();
  expect(mock.receive).not.toHaveBeenCalled();
  expect(mock.cleanup).not.toHaveBeenCalled();
  expect(mock.stop).toHaveBeenCalledOnce();
  expect(mock.unsubscribe).toHaveBeenCalledOnce();
});

it('keeps receiving if cleanup is unavailable in an older binary', async () => {
  mock.cleanup.mockRejectedValue(new Error('unavailable'));
  await render();
  expect(mock.receive).toHaveBeenCalledOnce();
  mock.foreground!('active'); await flush();
  expect(mock.receive).toHaveBeenCalledTimes(2);
  expect(mock.cleanup).toHaveBeenCalledTimes(2);
});

it('resolves the share resume source before the expiry sweep finishes', async () => {
  signedIn('account');
  mock.cleanup.mockReturnValueOnce(new Promise<void>(() => {}));
  await render();
  expect(mock.resolveResumeSource).toHaveBeenCalledExactlyOnceWith('share', false);
  expect(mock.cleanup).toHaveBeenCalledOnce();
  expect(callOrder()).toEqual(['hydrate', 'receive', 'resolve', 'cleanup']);
});

it('cancels the cold-start restore for a persisted share before the expiry sweep finishes', async () => {
  signedIn('account');
  mock.cleanup.mockReturnValueOnce(new Promise<void>(() => {}));
  mock.receive.mockImplementationOnce(async () => { mock.batch = { id: 'persisted' }; });
  await render();
  expect(mock.resolveResumeSource).toHaveBeenCalledExactlyOnceWith('share', true);
  expect(callOrder()).toEqual(['hydrate', 'receive', 'resolve', 'cleanup']);
});

it('sweeps once per refresh after the resolve, including the foreground re-run', async () => {
  signedIn('account');
  await render();
  expect(callOrder()).toEqual(['hydrate', 'receive', 'resolve', 'cleanup']);
  mock.foreground!('active'); await flush();
  expect(callOrder()).toEqual([
    'hydrate', 'receive', 'resolve', 'cleanup', 'hydrate', 'receive', 'resolve', 'cleanup',
  ]);
});

it('does not resolve for a stale owner when the account changes during the read', async () => {
  const read = deferred();
  signedIn('account-a'); mock.receive.mockReturnValueOnce(read.promise);
  await render();
  expect(mock.resolveResumeSource).not.toHaveBeenCalled();
  signedIn('account-b'); mock.ownerChanged!();
  read.resolve(); await flush();
  expect(mock.resolveResumeSource).toHaveBeenCalledExactlyOnceWith('share', false);
  expect(callOrder()).toEqual(['hydrate', 'receive', 'cleanup', 'hydrate', 'receive', 'resolve', 'cleanup']);
});

it('stops at a sign-out during the read and resolves again once the next account is read', async () => {
  const read = deferred();
  signedIn('account-a'); mock.receive.mockReturnValueOnce(read.promise);
  await render();
  mock.owner = { accountKey: '', generation: 2 }; mock.ownerChanged!();
  read.resolve(); await flush();
  expect(mock.resolveResumeSource).not.toHaveBeenCalled();
  expect(mock.receive).toHaveBeenCalledTimes(2);
  expect(mock.cleanup).toHaveBeenCalledTimes(2);
  signedIn('account-b'); mock.ownerChanged!(); await flush();
  expect(mock.resolveResumeSource).toHaveBeenCalledExactlyOnceWith('share', false);
  expect(mock.receive).toHaveBeenCalledTimes(3);
  expect(mock.cleanup).toHaveBeenCalledTimes(3);
});

it('does not resolve or sweep after the bridge unmounts during the read', async () => {
  const read = deferred();
  signedIn('account'); mock.receive.mockReturnValueOnce(read.promise);
  await render();
  await act(() => root.unmount()); mounted = false;
  read.resolve(); await flush();
  expect(mock.resolveResumeSource).not.toHaveBeenCalled();
  expect(mock.cleanup).not.toHaveBeenCalled();
  expect(mock.stop).toHaveBeenCalledOnce();
  expect(mock.unsubscribe).toHaveBeenCalledOnce();
});

it('drops a queued refresh when the bridge unmounts during the sweep', async () => {
  const cleanup = deferred(); mock.cleanup.mockReturnValueOnce(cleanup.promise);
  await render();
  mock.foreground!('active');
  await act(() => root.unmount()); mounted = false;
  cleanup.resolve(); await flush();
  expect(mock.receive).toHaveBeenCalledOnce();
  expect(mock.cleanup).toHaveBeenCalledOnce();
});

it('refreshes only when an account switch settles in foreground', async () => {
  await render();
  mock.switching = true; mock.ownerChanged!(); await flush();
  expect(mock.cleanup).toHaveBeenCalledOnce();
  mock.switching = false; mock.appState = 'background'; mock.ownerChanged!(); await flush();
  expect(mock.cleanup).toHaveBeenCalledOnce();
  mock.appState = 'active'; mock.ownerChanged!(); await flush();
  expect(mock.receive).toHaveBeenCalledTimes(2);
  expect(mock.cleanup).toHaveBeenCalledTimes(2);
});

it('defers the first native read of a background launch until the app is foreground', async () => {
  mock.appState = 'background';
  await render();
  expect(mock.cleanup).not.toHaveBeenCalled();
  expect(mock.receive).not.toHaveBeenCalled();
  mock.appState = 'active'; mock.foreground!('active'); await flush();
  expect(mock.receive).toHaveBeenCalledOnce();
  expect(mock.cleanup).toHaveBeenCalledOnce();
});

it('ignores unrelated links and retries a native read on a later share notification', async () => {
  mock.receive.mockRejectedValueOnce(new Error('temporarily unavailable'));
  await render();
  mock.linkReceived!({ url: 'cindy://auth?code=example' }); await flush();
  expect(mock.receive).toHaveBeenCalledOnce();
  mock.linkReceived!({ url: 'cindy://expo-sharing' }); await flush();
  expect(mock.receive).toHaveBeenCalledTimes(2);
});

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

it('unblocks cold-start resume on share read failure and presents a fresh legacy share with identical id', async () => {
  mock.receive.mockRejectedValueOnce(new Error('native read error'));
  await render();
  expect(mock.hydrate).toHaveBeenCalledOnce();
  expect(mock.resolveResumeSource).toHaveBeenCalledWith('share', false);
  expect(mock.cleanup).toHaveBeenCalledOnce();

  const firstToken = {};
  mock.batch = { id: '["same legacy text"]', stageToken: firstToken };
  await render();
  expect(mock.navigate).toHaveBeenCalledTimes(1);
  mock.batch = { id: '["same legacy text"]', stageToken: firstToken };
  await render();
  expect(mock.navigate).toHaveBeenCalledTimes(1);
  mock.batch = { id: '["same legacy text"]', stageToken: {} };
  await render();
  expect(mock.navigate).toHaveBeenCalledTimes(2);
});

it('navigates to incoming-share once after cold-start unauthenticated login settles through switching (#14708)', async () => {
  const token = {};
  mock.auth = { initialized: true, isAuthenticated: false };
  mock.segments = ['(auth)', 'login'];
  mock.batch = { id: 'cold-start-share-1', stageToken: token };
  await render();
  expect(mock.navigate).not.toHaveBeenCalled();

  mock.switching = true;
  mock.ownerChanged!();
  await flush();
  await render();
  expect(mock.navigate).not.toHaveBeenCalled();
  expect(mock.receive).toHaveBeenCalledTimes(1);

  mock.switching = false;
  mock.auth = { initialized: true, isAuthenticated: true };
  mock.segments = [];
  mock.ownerChanged!();
  await flush();
  await render();
  expect(mock.receive).toHaveBeenCalledTimes(2);
  expect(mock.navigate).toHaveBeenCalledExactlyOnceWith('/incoming-share');
});

it('refreshes when native open-file intake emits an incoming share update while active', async () => {
  await render();
  expect(mock.receive).toHaveBeenCalledTimes(1);
  expect(typeof mock.nativeUpdated).toBe('function');
  mock.nativeUpdated!();
  await flush();
  expect(mock.receive).toHaveBeenCalledTimes(2);
  await act(() => root.unmount());
  mounted = false;
  expect(mock.nativeUnsubscribe).toHaveBeenCalledOnce();
});
