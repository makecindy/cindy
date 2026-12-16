import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

const state = vi.hoisted(() => ({
  windows: [] as BrowserWindow[],
  ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 3 } as
    | { dataOwnerId: string | null; ownerGeneration: number }
    | undefined,
  logWarn: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => state.windows,
  },
}));

vi.mock('../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: () => state.ownerStamp,
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({
    warn: state.logWarn,
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  }),
}));

import { DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc';
import {
  markPrewarmedSecondaryWindow,
  unmarkPrewarmedSecondaryWindow,
} from '../../secondaryWindowRegistry.js';
import { broadcast } from '../windowBroadcast.js';

function createFakeWindow(opts?: {
  destroyed?: boolean;
  wcDestroyed?: boolean;
  detached?: boolean;
  throwOnSend?: boolean;
}) {
  const send = vi.fn(() => {
    if (opts?.throwOnSend) throw new Error('send failed');
  });
  const win = {
    isDestroyed: () => opts?.destroyed === true,
    webContents: {
      isDestroyed: () => opts?.wcDestroyed === true,
      isCrashed: () => false,
      mainFrame: {
        isDestroyed: () => false,
        detached: opts?.detached === true,
        send,
      },
    },
  } as unknown as BrowserWindow;
  return { win, send };
}

describe('device-link windowBroadcast (#18224)', () => {
  beforeEach(() => {
    state.windows = [];
    state.ownerStamp = { dataOwnerId: 'owner-1', ownerGeneration: 3 };
    state.logWarn.mockReset();
  });

  afterEach(() => {
    for (const win of state.windows) {
      unmarkPrewarmedSecondaryWindow(win);
    }
    state.windows = [];
  });

  it('skips unassigned prewarmed secondary windows for all DEVICE_LINK_PUSH broadcasts while delivering to main, assigned secondary, and sidebar windows', () => {
    const main = createFakeWindow();
    const spare = createFakeWindow();
    const assignedSecondary = createFakeWindow();
    const sidebar = createFakeWindow();
    markPrewarmedSecondaryWindow(spare.win);
    markPrewarmedSecondaryWindow(assignedSecondary.win);
    unmarkPrewarmedSecondaryWindow(assignedSecondary.win);

    state.windows = [main.win, spare.win, assignedSecondary.win, sidebar.win];

    const events: Array<[string, unknown]> = [
      [DEVICE_LINK_PUSH.STATUS_CHANGED, { status: 'offline', directDataDeviceIds: [] }],
      [DEVICE_LINK_PUSH.PRESENCE_CHANGED, { deviceId: 'dev-1', online: false }],
      [DEVICE_LINK_PUSH.PEER_LINK_CLOSED, { deviceId: 'dev-1', closeEpoch: 2 }],
      [DEVICE_LINK_PUSH.PEER_LINK_RESET, { deviceId: 'dev-1', offline: true }],
      [DEVICE_LINK_PUSH.REMOTE_PUSH, { deviceId: 'dev-1', channel: 'local-db:messages:created', payload: { sessionId: 's1' } }],
    ];

    for (const [channel, payload] of events) {
      broadcast(channel, payload);
    }

    expect(spare.send).not.toHaveBeenCalled();
    expect(main.send).toHaveBeenCalledTimes(events.length);
    expect(assignedSecondary.send).toHaveBeenCalledTimes(events.length);
    expect(sidebar.send).toHaveBeenCalledTimes(events.length);
    expect(main.send).toHaveBeenCalledWith(
      DEVICE_LINK_PUSH.REMOTE_PUSH,
      { deviceId: 'dev-1', channel: 'local-db:messages:created', payload: { sessionId: 's1' } },
      state.ownerStamp,
    );

    unmarkPrewarmedSecondaryWindow(spare.win);
    broadcast(DEVICE_LINK_PUSH.STATUS_CHANGED, { status: 'online', directDataDeviceIds: ['dev-1'] });
    expect(spare.send).toHaveBeenCalledExactlyOnceWith(
      DEVICE_LINK_PUSH.STATUS_CHANGED,
      { status: 'online', directDataDeviceIds: ['dev-1'] },
      state.ownerStamp,
    );
  });

  it('omits ownerStamp when unavailable and isolates send failures across live windows', () => {
    state.ownerStamp = undefined;
    const throwing = createFakeWindow({ throwOnSend: true });
    const healthy = createFakeWindow();
    const detached = createFakeWindow({ detached: true });
    state.windows = [throwing.win, healthy.win, detached.win];

    broadcast(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId: 'dev-2' });

    expect(state.logWarn).toHaveBeenCalledOnce();
    expect(detached.send).not.toHaveBeenCalled();
    expect(healthy.send).toHaveBeenCalledExactlyOnceWith(
      DEVICE_LINK_PUSH.PEER_LINK_REOPENED,
      { deviceId: 'dev-2' },
    );
  });
});
