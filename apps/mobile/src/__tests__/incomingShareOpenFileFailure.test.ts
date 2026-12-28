// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IncomingShareBridge } from '@/session/IncomingShareBridge';

const native = vi.hoisted(() => {
  const state = {
    failurePending: false,
    updatePending: false,
    listener: undefined as (() => void) | undefined,
    supportsFailureNotice: true,
  };
  const notifyUpdated = () => {
    if (state.listener) state.listener();
    else state.updatePending = true;
  };
  const module = {
    readSnapshot: vi.fn(() => null),
    readSnapshotAsync: vi.fn(async () => null),
    clearSnapshot: vi.fn(() => true),
    get consumeOpenFileFailure() {
      if (!state.supportsFailureNotice) return undefined;
      return () => {
        const pending = state.failurePending;
        state.failurePending = false;
        return pending;
      };
    },
    addListener: vi.fn((_event: string, listener: () => void) => {
      state.listener = listener;
      if (state.updatePending) {
        state.updatePending = false;
        queueMicrotask(listener);
      }
      return { remove: () => { if (state.listener === listener) state.listener = undefined; } };
    }),
  };
  return {
    state,
    module,
    reportOpenFileFailure() {
      state.failurePending = true;
      notifyUpdated();
    },
    notifyUpdated,
  };
});
const alert = vi.hoisted(() => vi.fn());
const appState = vi.hoisted(() => ({ current: 'active', listener: undefined as ((state: string) => void) | undefined }));

vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => native.module }));
vi.mock('expo-file-system', () => ({ Directory: class {} }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Alert: { alert },
  AppState: {
    get currentState() { return appState.current; },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appState.listener = listener;
      return { remove: vi.fn() };
    },
  },
  Linking: { addEventListener: () => ({ remove: vi.fn() }) },
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('expo-router', () => ({ useRouter: () => ({ navigate: vi.fn() }), useSegments: () => [] }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ initialized: true, isAuthenticated: true }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ switching: false }),
  isMobileAuthOwnerCurrent: () => true,
  subscribeMobileAuthOwner: () => () => undefined,
}));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: vi.fn() }));
vi.mock('@/session/mobileSessionResume', () => ({ resolveResumeSource: vi.fn() }));
vi.mock('@/session/incomingShare', () => ({
  currentIncomingShareBatch: () => null,
  hydrateIncomingShareLedger: vi.fn(async () => undefined),
  receiveIncomingShare: vi.fn(async () => undefined),
  useIncomingShareBatch: () => null,
  watchIncomingShareAccount: () => () => undefined,
}));
vi.mock('@/session/incomingShareCleanup', () => ({ cleanupExpiredIncomingShares: vi.fn(async () => undefined) }));

const FAILURE_TITLE = 'composer.incomingShare.openFailedTitle';
const FAILURE_MESSAGE = 'composer.incomingShare.openFailedMessage';

let root: Root;
let container: HTMLDivElement;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  alert.mockReset();
  native.state.failurePending = false;
  native.state.updatePending = false;
  native.state.listener = undefined;
  native.state.supportsFailureNotice = true;
  appState.current = 'active';
  appState.listener = undefined;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
});

async function settle() {
  await act(async () => {
    for (let turn = 0; turn < 3; turn += 1) {
      await vi.dynamicImportSettled();
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    }
  });
}

async function mountBridge() {
  await act(async () => { root.render(createElement(IncomingShareBridge)); });
  await settle();
}

it('tells the user once when opening a file fails while Cindy is running', async () => {
  await mountBridge();
  expect(alert).not.toHaveBeenCalled();

  native.reportOpenFileFailure();
  await settle();
  expect(alert).toHaveBeenCalledExactlyOnceWith(FAILURE_TITLE, FAILURE_MESSAGE);

  native.notifyUpdated();
  appState.listener!('active');
  await settle();
  expect(alert).toHaveBeenCalledOnce();
});

it('shows a failure that happened before the app started listening, exactly once', async () => {
  native.reportOpenFileFailure();
  expect(native.state.updatePending).toBe(true);

  await mountBridge();
  expect(alert).toHaveBeenCalledExactlyOnceWith(FAILURE_TITLE, FAILURE_MESSAGE);
  expect(native.state.updatePending).toBe(false);
});

it('does not repeat the notice when the native side emits several updates for one failure', async () => {
  await mountBridge();
  native.state.failurePending = true;
  native.notifyUpdated();
  native.notifyUpdated();
  native.notifyUpdated();
  await settle();
  expect(alert).toHaveBeenCalledOnce();

  native.reportOpenFileFailure();
  await settle();
  expect(alert).toHaveBeenCalledTimes(2);
});

it('keeps a failure that happens in the background until the user returns to Cindy', async () => {
  await mountBridge();
  appState.current = 'background';
  native.reportOpenFileFailure();
  await settle();
  expect(alert).not.toHaveBeenCalled();
  expect(native.state.failurePending).toBe(true);

  appState.current = 'active';
  appState.listener!('active');
  await settle();
  expect(alert).toHaveBeenCalledExactlyOnceWith(FAILURE_TITLE, FAILURE_MESSAGE);

  appState.listener!('active');
  await settle();
  expect(alert).toHaveBeenCalledOnce();
});

it('stays quiet on binaries whose native module cannot report open-file failures', async () => {
  native.state.supportsFailureNotice = false;
  native.state.failurePending = true;
  await mountBridge();
  native.notifyUpdated();
  await settle();
  expect(alert).not.toHaveBeenCalled();
});
