import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

const windows = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('electron', () => ({
  app: { getPath: () => 'm7-provider-share-window-user-data' },
  BrowserWindow: { getAllWindows: () => windows.list as BrowserWindow[] },
}));

import { beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../appSessionState';
import { configureUserDataDir } from '../../userDataPath';
import { PROVIDER_SHARE_IPC } from '../../../shared/providerShare';
import { createM7ProviderShareWindow } from '../m7ProviderShareWindow';

function frame(state: { destroyed?: boolean; detached?: boolean } = {}) {
  const send = vi.fn();
  return {
    send,
    window: {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false, isCrashed: () => false, send: vi.fn(),
        mainFrame: { isDestroyed: () => state.destroyed === true, detached: state.detached === true, send },
      },
    },
  };
}

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'm7-provider-share-window-'));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'synthetic-a', true);
});

afterEach(() => {
  windows.list = [];
  commitVolatileAppSession('signed-out', null, true);
  rmSync(root, { recursive: true, force: true });
});

it('relays a Host note change only to live local frames of the same account and stamps each delivery', () => {
  const live = frame();
  const disposed = frame({ destroyed: true });
  const detached = frame({ detached: true });
  windows.list = [disposed.window, detached.window, live.window];
  const owner = getActiveDataOwnerPushStamp();
  expect(createM7ProviderShareWindow().receivedNotesChanged({ ...owner, extra: 'dropped' })).toBe(true);
  expect(live.send).toHaveBeenCalledExactlyOnceWith(PROVIDER_SHARE_IPC.NOTES_CHANGED,
    { dataOwnerId: 'synthetic-a', ownerGeneration: owner.ownerGeneration }, owner);
  expect(disposed.send).not.toHaveBeenCalled();
  expect(detached.send).not.toHaveBeenCalled();
});

it('drops the change after an account switch, a same-account generation bump or while the account boundary is pending', () => {
  const live = frame();
  windows.list = [live.window];
  const adapter = createM7ProviderShareWindow();
  const before = getActiveDataOwnerPushStamp();
  commitVolatileAppSession('cloud', 'synthetic-b', true);
  expect(adapter.receivedNotesChanged(before)).toBe(false);
  const switched = getActiveDataOwnerPushStamp();
  commitVolatileAppSession('cloud', 'synthetic-b', true);
  expect(adapter.receivedNotesChanged(switched)).toBe(false);
  const release = beginAppSessionBoundary();
  expect(adapter.receivedNotesChanged(getActiveDataOwnerPushStamp())).toBe(false);
  release();
  expect(live.send).not.toHaveBeenCalled();
  expect(adapter.receivedNotesChanged(getActiveDataOwnerPushStamp())).toBe(true);
  expect(live.send).toHaveBeenCalledOnce();
});

it('refuses malformed or owner-less stamps without broadcasting', () => {
  const broadcast = vi.fn();
  const adapter = createM7ProviderShareWindow({ broadcast, currentOwner: () => ({ dataOwnerId: null, ownerGeneration: 3 }) });
  for (const payload of [null, 'synthetic-a', { dataOwnerId: 'synthetic-a' }, { dataOwnerId: null, ownerGeneration: 3 },
    { dataOwnerId: 'synthetic-a', ownerGeneration: 1.5 }]) {
    expect(adapter.receivedNotesChanged(payload)).toBe(false);
  }
  expect(broadcast).not.toHaveBeenCalled();
});
