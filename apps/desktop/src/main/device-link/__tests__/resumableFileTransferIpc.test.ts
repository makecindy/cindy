/**
 * Production entry point: `registerResumableFileTransferIpc` in `resumableFileTransfer.desktop.ts`.
 * Protects:
 * - Rejecting untrusted renderer events and unauthorized/unbound windows (`PERMISSION_DENIED`);
 * - Binding remote desktop viewer windows strictly to their target `deviceId` across `list`,
 *   `pickAndSend`, `pause`, `resume`, `cancel`, `clearFinished`, and `CHANGED` broadcasts;
 * - Re-verifying viewer device scope after the async native file-picker dialog returns;
 * - Delivering broadcasts only to subscribed windows (unsubscribed windows receive none).
 * Tier: unit (real IPC registration wiring with stubbed Electron ipcMain/WebContents).
 */

import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RESUMABLE_FILE_TRANSFER_IPC } from '../../../shared/resumableFileTransfer.js';
import {
  createResumableFileTransferHost,
  createResumableFileTransferManager,
} from '../resumableFileTransferCore.js';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));

vi.mock('../index.js', () => ({
  getRemoteLinkCloseEpoch: () => 0,
  getSelfDeviceId: () => 'dev-self',
  remoteInvoke: vi.fn(async () => ({ ok: false, error: { code: 'OFFLINE', message: 'offline' } })),
}));

vi.mock('../broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerKey: 'cloud:test:1' }),
  isDataOwnerBroadcastScopeCurrent: () => true,
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'cloud:test:1',
  onAppSessionInvalidated: () => () => {},
  ownerScopedUserDataPath: (...parts: string[]) => path.join(os.tmpdir(), ...parts),
}));

vi.mock('../resumableFileTransferRoots.js', () => ({
  createLocalAuthorizedTransferWorkdirValidator: () =>
    vi.fn(async () => ({ ok: false, message: 'FILE_TRANSFER_DENIED' })),
  validateLocalAuthorizedTransferWorkdir: vi.fn(async () => ({ ok: false, message: 'FILE_TRANSFER_DENIED' })),
}));

import {
  registerResumableFileTransferIpc,
  type FileTransferIpcSenderScope,
} from '../resumableFileTransfer.desktop.js';

function createFakeWebContents() {
  const ee = new EventEmitter();
  let destroyed = false;
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const wc = {
    isDestroyed: () => destroyed,
    once: (event: string, listener: (...args: unknown[]) => void) => ee.once(event, listener),
    send: (channel: string, payload: unknown) => {
      sent.push({ channel, payload });
    },
    destroy: () => {
      destroyed = true;
      ee.emit('destroyed');
    },
  };
  return { wc: wc as unknown as WebContents, sent, destroy: wc.destroy };
}

describe('registerResumableFileTransferIpc production authorization boundaries', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rft-ipc-'));
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('enforces trusted renderer, viewer device binding, post-picker recheck, and scoped broadcasts', async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const fakeIpc = {
      handle: (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        handlers.set(channel, listener);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    };

    const stagingRoot = path.join(tmpRoot, 'staging');
    const receiveRoot = path.join(tmpRoot, 'receive');
    const scope = { ownerKey: 'cloud:acct-1:1', stagingRoot, receiveRoot, current: () => true };
    const hostA = createResumableFileTransferHost({
      captureOwner: () => scope,
      validateWorkdir: async () => ({ ok: false, message: 'denied' }),
      checkFreeSpace: async () => true,
    });
    const hostB = createResumableFileTransferHost({
      captureOwner: () => scope,
      validateWorkdir: async () => ({ ok: false, message: 'denied' }),
      checkFreeSpace: async () => true,
    });
    const manager = createResumableFileTransferManager({
      captureOwner: () => scope,
      invokePeer: (peer, req) => (peer === 'dev-a' ? hostA.handle('ctrl', req) : hostB.handle('ctrl', req)),
    });

    const viewerA = createFakeWebContents();
    const viewerUnbound = createFakeWebContents();
    const unrelatedWindow = createFakeWebContents();
    const mainWin = createFakeWebContents();

    const senderScopes = new Map<WebContents, FileTransferIpcSenderScope>([
      [viewerA.wc, { kind: 'viewer', deviceId: 'dev-a' }],
      [viewerUnbound.wc, { kind: 'denied' }],
      [unrelatedWindow.wc, { kind: 'main' }],
      [mainWin.wc, { kind: 'main' }],
    ]);

    const pickedFile = path.join(tmpRoot, 'hello.txt');
    await fs.writeFile(pickedFile, 'hello-world');

    let onOpenDialog: (() => void) | null = null;
    const dispose = registerResumableFileTransferIpc({
      ipc: fakeIpc as never,
      transferManager: manager,
      transferHost: hostA,
      isTrustedEvent: (event) => (event as unknown as { trusted?: boolean }).trusted === true,
      resolveSenderScope: (sender) => senderScopes.get(sender) ?? { kind: 'denied' },
      showOpenDialog: async () => {
        onOpenDialog?.();
        return { canceled: false, filePaths: [pickedFile] };
      },
      progressThrottleMs: 0,
    });

    const makeEvent = (wc: WebContents, trusted = true) =>
      ({ sender: wc, trusted }) as unknown as IpcMainInvokeEvent;

    const listHandler = handlers.get(RESUMABLE_FILE_TRANSFER_IPC.LIST)!;
    const pickAndSendHandler = handlers.get(RESUMABLE_FILE_TRANSFER_IPC.PICK_AND_SEND)!;
    const cancelHandler = handlers.get(RESUMABLE_FILE_TRANSFER_IPC.CANCEL)!;

    // 1) Untrusted renderer frame is rejected
    expect(() => listHandler(makeEvent(viewerA.wc, false), 'dev-a')).toThrow('PERMISSION_DENIED');

    // 2) Unbound/denied viewer window is rejected
    expect(() => listHandler(makeEvent(viewerUnbound.wc, true), 'dev-a')).toThrow('PERMISSION_DENIED');

    // 3) Viewer bound to dev-a cannot list or send to dev-b
    expect(() => listHandler(makeEvent(viewerA.wc, true), 'dev-b')).toThrow('PERMISSION_DENIED');
    await expect(
      pickAndSendHandler(makeEvent(viewerA.wc, true), { peerDeviceId: 'dev-b', target: { kind: 'inbox' } }),
    ).rejects.toThrow('PERMISSION_DENIED');

    // 4) Seed a transfer for dev-b via main manager and verify viewerA cannot see or cancel it
    const devBRecord = await manager.sendFile({
      peerDeviceId: 'dev-b',
      localFilePath: pickedFile,
      target: { kind: 'inbox' },
    });
    expect(listHandler(makeEvent(viewerA.wc, true), 'dev-a')).toEqual([]);
    expect(() => cancelHandler(makeEvent(viewerA.wc, true), devBRecord.id)).toThrow('PERMISSION_DENIED');

    // 5) Viewer bound to dev-a sends to dev-a via native picker; broadcasts stay scoped to viewerA only
    viewerA.sent.length = 0;
    await pickAndSendHandler(makeEvent(viewerA.wc, true), {
      peerDeviceId: 'dev-a',
      target: { kind: 'inbox' },
    });
    await vi.waitFor(() => {
      const last = viewerA.sent.at(-1)?.payload as Array<{ peerDeviceId: string; state: string }> | undefined;
      expect(last?.some((r) => r.peerDeviceId === 'dev-a' && r.state === 'completed')).toBe(true);
      expect(last?.every((r) => r.peerDeviceId === 'dev-a')).toBe(true);
    });
    const visibleToViewerA = listHandler(makeEvent(viewerA.wc, true), 'dev-a') as Array<{
      peerDeviceId: string;
    }>;
    expect(visibleToViewerA.length).toBeGreaterThanOrEqual(1);
    expect(visibleToViewerA.every((r) => r.peerDeviceId === 'dev-a')).toBe(true);
    // Unrelated window that never opened the panel received zero broadcasts
    expect(unrelatedWindow.sent).toHaveLength(0);

    // 6) If viewer switches device/closes while native file picker is open, post-picker check rejects
    onOpenDialog = () => {
      senderScopes.set(viewerA.wc, { kind: 'viewer', deviceId: 'dev-other' });
    };
    await expect(
      pickAndSendHandler(makeEvent(viewerA.wc, true), {
        peerDeviceId: 'dev-a',
        target: { kind: 'inbox' },
      }),
    ).rejects.toThrow('PERMISSION_DENIED');

    dispose();
    await hostA.dispose();
    await hostB.dispose();
  });
});
