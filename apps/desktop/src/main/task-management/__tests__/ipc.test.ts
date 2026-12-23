import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTaskArchiveScheduler } from '../scheduler.js';
import { TASK_MANAGEMENT_CHANNEL } from '../../../shared/taskManagement.js';
import type { ArchiveProtection } from '../eligibility.js';
import { markResourceUsageWebContentsId } from '../../resource-usage-window/registry.js';
import { markRemoteDesktopViewer } from '../../remote-desktop-viewer/registry.js';
import { markRsbWindowWebContentsId } from '../../right-sidebar-window/registry.js';

const h = vi.hoisted(() => ({
  handle: vi.fn(),
  configure: vi.fn(),
  check: vi.fn(async () => {}),
  update: vi.fn(async () => ({})),
  invalidate: vi.fn(),
  onInvalidated: vi.fn(),
  refresh: vi.fn(),
  requestCheck: vi.fn(),
  powerOn: vi.fn(),
  owner: 'a',
  generation: 1,
  remoteProtection: { viewed: new Set<string>(), remoteUnknown: false },
  remoteProtectionError: null as Error | null,
  remoteRelaxedListeners: new Set<() => void>(),
  hostDrafts: [] as string[],
  hostDraftsError: null as Error | null,
  windows: [] as Array<{
    webContents: {
      id: number;
      once: ReturnType<typeof vi.fn>;
      on: ReturnType<typeof vi.fn>;
      send: ReturnType<typeof vi.fn>;
    };
  }>,
}));
vi.mock('electron', () => ({
  app: { isPackaged: true },
  ipcMain: { handle: h.handle },
  BrowserWindow: { getAllWindows: () => h.windows },
  powerMonitor: { on: h.powerOn },
}));
vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: () => h.owner,
  ownerGeneration: () => h.generation,
}));
vi.mock('../../appSessionState.js', () => ({ onAppSessionInvalidated: h.onInvalidated }));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
  isTrustedAppRendererWindow: () => true,
}));
vi.mock('../../device-link/subscriptions.js', () => ({
  getRemoteArchiveProtection: () => {
    if (h.remoteProtectionError) throw h.remoteProtectionError;
    return h.remoteProtection;
  },
  onRemoteArchiveProtectionRelaxed: (listener: () => void) => {
    h.remoteRelaxedListeners.add(listener);
    return () => {
      h.remoteRelaxedListeners.delete(listener);
    };
  },
}));
vi.mock('../../maker-ipc/composerDraftSync.js', () => ({
  getDesktopProtectedComposerDraftSessionKeysSync: () => {
    if (h.hostDraftsError) throw h.hostDraftsError;
    return h.hostDrafts;
  },
}));
vi.mock('../service.js', () => ({
  configureTaskArchivePlatform: h.configure,
  refreshTaskArchiveReadiness: h.refresh,
  requestTaskArchiveCheck: h.requestCheck,
  updateTaskArchiveSettings: h.update,
  taskArchiveEngine: { check: h.check, invalidate: h.invalidate, preview: vi.fn(), undo: vi.fn() },
}));
vi.mock('../store.js', () => ({
  taskManagementScope: () => `${h.owner}:${h.generation}`,
  taskManagementStore: { read: () => ({ enabled: false, days: 7 }) },
}));
import { registerTaskManagementIpc } from '../ipc.desktop.js';

let scheduler: ReturnType<typeof createTaskArchiveScheduler>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.owner = 'a';
  h.generation = 1;
  h.remoteProtection = { viewed: new Set<string>(), remoteUnknown: false };
  h.remoteProtectionError = null;
  h.remoteRelaxedListeners.clear();
  h.hostDrafts = [];
  h.hostDraftsError = null;
  h.windows = [1, 2].map((id) => ({
    webContents: { id, once: vi.fn(), on: vi.fn(), send: vi.fn() },
  }));
  scheduler = createTaskArchiveScheduler({
    check: h.check,
    settled: async () => {},
    invalidate: h.invalidate,
    warn: vi.fn(),
  });
  h.refresh.mockImplementation(() => scheduler.setReady(protection().ready));
  h.requestCheck.mockImplementation((force = true) => {
    h.refresh();
    scheduler.request(force);
  });
  registerTaskManagementIpc();
});
afterEach(() => {
  scheduler.setReady(false);
  vi.clearAllTimers();
  vi.useRealTimers();
});
function request(raw: unknown, window = 0) {
  const handler = h.handle.mock.calls.find(([channel]) => channel === TASK_MANAGEMENT_CHANNEL)![1];
  return handler({ sender: h.windows[window].webContents }, raw);
}
function report(viewed: string[], drafts: string[], window = 0) {
  return request(
    {
      operation: 'protect',
      value: { ownerId: h.owner, ownerGeneration: h.generation, viewed, drafts },
    },
    window,
  );
}
const protection = (): ArchiveProtection => h.configure.mock.calls[0][0].protection();

it('waits for all windows, retains both kinds of protection and invalidates them on account changes', async () => {
  expect(protection().ready).toBe(false);
  await report(['open'], ['draft']);
  expect(protection().ready).toBe(false);
  await report(['other'], [], 1);
  expect(protection()).toMatchObject({
    ready: true,
    viewed: new Set(['open', 'other']),
    drafts: new Set(['draft']),
  });
  h.onInvalidated.mock.calls[0][0]();
  expect(protection().ready).toBe(false);
});

it('does not wait for the prewarmed utility renderers to report task protection', async () => {
  const utilityIds = [101, 102, 103];
  markResourceUsageWebContentsId(101);
  markRemoteDesktopViewer(102);
  markRsbWindowWebContentsId(103);
  h.windows.push(
    ...utilityIds.map((id) => ({
      webContents: { id, once: vi.fn(), on: vi.fn(), send: vi.fn() },
    })),
  );
  await report([], []);
  expect(protection().ready).toBe(false);
  await report([], [], 1);
  expect(protection().ready).toBe(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(h.check).toHaveBeenCalledOnce();
});

it('rejects old-login writes and reports, even when the account id is unchanged', async () => {
  const owner = { ownerId: 'a', ownerGeneration: 1 };
  h.generation = 2;
  await expect(request({ operation: 'update', owner, patch: { enabled: true } })).rejects.toThrow(
    'PRECONDITION_FAILED',
  );
  await expect(
    request({ operation: 'protect', value: { ...owner, viewed: [], drafts: [] } }),
  ).rejects.toThrow('PRECONDITION_FAILED');
  expect(h.update).not.toHaveBeenCalled();
  expect(protection().ready).toBe(false);
});

it('validates day limits before writing and shares the normal settings operation', async () => {
  const owner = { ownerId: 'a', ownerGeneration: 1 };
  await expect(request({ operation: 'update', owner, patch: { days: 366 } })).rejects.toThrow(
    'INVALID_PARAMS',
  );
  expect(h.update).not.toHaveBeenCalled();
  await request({ operation: 'update', owner, patch: { days: 14 } });
  expect(h.update).toHaveBeenCalledExactlyOnceWith({ days: 14 });
});

it('merges modern remote viewed sessions and host drafts, fails closed on legacy or unreadable protection, and requests non-forced rechecks on relaxation', async () => {
  await report(['local-open'], ['local-draft']);
  await report([], [], 1);

  h.remoteProtection = { viewed: new Set(['remote-open']), remoteUnknown: false };
  h.hostDrafts = ['synced-draft'];
  expect(protection()).toEqual({
    ready: true,
    viewed: new Set(['local-open', 'remote-open']),
    drafts: new Set(['local-draft', 'synced-draft']),
    remoteUnknown: false,
  });

  h.remoteProtection = { viewed: new Set(), remoteUnknown: true };
  expect(protection().remoteUnknown).toBe(true);

  h.remoteProtection = { viewed: new Set(), remoteUnknown: false };
  h.hostDraftsError = new Error('corrupt drafts');
  expect(protection().remoteUnknown).toBe(true);
  h.hostDraftsError = null;

  h.remoteProtectionError = new Error('subscription read failed');
  expect(protection().remoteUnknown).toBe(true);
  h.remoteProtectionError = null;

  h.requestCheck.mockClear();
  for (const listener of h.remoteRelaxedListeners) listener();
  expect(h.requestCheck).toHaveBeenCalledExactlyOnceWith(false);

  h.windows[0].webContents.on.mock.calls.find(([name]) => name === 'did-start-loading')![1]();
  expect(protection().ready).toBe(false);
});

it('starts the grace period only after all main views mount; reports and wake cannot bypass it', async () => {
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.check).not.toHaveBeenCalled();
  await report([], []);
  await vi.advanceTimersByTimeAsync(15_000);
  await report([], [], 1);
  await vi.advanceTimersByTimeAsync(29_999);
  await report(['new-view'], []);
  h.powerOn.mock.calls.find(([event]) => event === 'resume')![1]();
  expect(h.check).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.check).toHaveBeenCalledExactlyOnceWith(true);
});

it('cancels a startup check on reload and starts a fresh grace period after the view returns', async () => {
  await report([], []);
  await report([], [], 1);
  await vi.advanceTimersByTimeAsync(20_000);
  h.windows[0].webContents.on.mock.calls.find(([event]) => event === 'did-start-loading')![1]();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.check).not.toHaveBeenCalled();
  await report([], []);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(h.check).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.check).toHaveBeenCalledOnce();
});
