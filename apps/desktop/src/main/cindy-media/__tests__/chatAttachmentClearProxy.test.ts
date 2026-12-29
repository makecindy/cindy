import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { registerHostIpcProxies } from '../../host-ipc-proxy.js';
import { claimProxiedChannels } from '../../host-delegation.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../profile/profileRegistryModel.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { runHostChatAttachmentsClear } from '../chatAttachmentClearProxyCore.js';
import { clearPinnedOwnerChatAttachments } from '../fixedDirectoryClearCore.js';
import { chatAttachmentCacheRoot, chatAttachmentOwnerCacheRoot } from '../profileCachePaths.js';

describe('clearPinnedOwnerChatAttachments', () => {
  it('clears only the pinned owner cache tree, preserves siblings and treats missing target as a no-op', async () => {
    const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'clear-pinned-')));
    try {
      const ownerA = chatAttachmentOwnerCacheRoot(profile, 'owner-a');
      const ownerB = chatAttachmentOwnerCacheRoot(profile, 'owner-b');
      const localOwner = chatAttachmentOwnerCacheRoot(profile, LOCAL_PROFILE_DATA_OWNER_ID);
      await fs.mkdir(path.join(ownerA, 'nested'), { recursive: true });
      await fs.mkdir(ownerB, { recursive: true });
      await fs.mkdir(localOwner, { recursive: true });
      await fs.writeFile(path.join(ownerA, 'one.bin'), 'one');
      await fs.writeFile(path.join(ownerA, 'nested', 'two.bin'), 'two');
      await fs.writeFile(path.join(ownerB, 'keep.bin'), 'keep-b');
      await fs.writeFile(path.join(localOwner, 'keep-local.bin'), 'keep-local');

      const first = await clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {});
      expect(first).toEqual({ cleared: true, hadTarget: true, removedFiles: 2, removedDirs: 2 });
      await expect(fs.access(ownerA)).rejects.toThrow();
      expect(await fs.readFile(path.join(ownerB, 'keep.bin'), 'utf8')).toBe('keep-b');
      expect(await fs.readFile(path.join(localOwner, 'keep-local.bin'), 'utf8')).toBe('keep-local');

      const repeat = await clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {});
      expect(repeat).toEqual({ cleared: true, hadTarget: false, removedFiles: 0, removedDirs: 0 });
      await expect(fs.access(ownerA)).rejects.toThrow();

      const localClear = await clearPinnedOwnerChatAttachments(profile, LOCAL_PROFILE_DATA_OWNER_ID, () => {});
      expect(localClear).toEqual({ cleared: true, hadTarget: true, removedFiles: 1, removedDirs: 1 });
      await expect(fs.access(localOwner)).rejects.toThrow();
      expect(await fs.readFile(path.join(ownerB, 'keep.bin'), 'utf8')).toBe('keep-b');
    } finally {
      await fs.rm(profile, { recursive: true, force: true });
    }
  });

  it('rejects blank owners, symlinks, non-directory targets and mid-clear check failures', async () => {
    const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'clear-pinned-err-')));
    try {
      await expect(clearPinnedOwnerChatAttachments(profile, '', () => {})).rejects.toThrow(/PRECONDITION_FAILED/);

      const missingRootResult = await clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {});
      expect(missingRootResult).toEqual({ cleared: true, hadTarget: false, removedFiles: 0, removedDirs: 0 });
      await expect(fs.access(chatAttachmentCacheRoot(profile))).rejects.toThrow();

      const outside = path.join(profile, 'outside');
      await fs.mkdir(outside, { recursive: true });
      const outsideFile = path.join(outside, 'keep.txt');
      await fs.writeFile(outsideFile, 'safe');

      const ownerRoot = chatAttachmentOwnerCacheRoot(profile, 'owner-a');
      await fs.mkdir(ownerRoot, { recursive: true });
      await fs.symlink(outsideFile, path.join(ownerRoot, 'bad-link'));
      await expect(clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {})).rejects.toThrow(/PRECONDITION_FAILED/);
      expect(await fs.readFile(outsideFile, 'utf8')).toBe('safe');
      await fs.rm(ownerRoot, { recursive: true, force: true });

      await fs.mkdir(ownerRoot, { recursive: true });
      await fs.writeFile(path.join(ownerRoot, 'a.bin'), 'a');
      await fs.writeFile(path.join(ownerRoot, 'b.bin'), 'b');
      let ticks = 0;
      await expect(
        clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {
          ticks += 1;
          if (ticks === 4) throwIpcError('PRECONDITION_FAILED', 'owner changed');
        }),
      ).rejects.toThrow(/PRECONDITION_FAILED/);
      const left = await fs.readdir(ownerRoot);
      expect(left.length).toBeGreaterThanOrEqual(1);
    } finally {
      await fs.rm(profile, { recursive: true, force: true });
    }
  });
});

describe('runHostChatAttachmentsClear and proxy registration', () => {
  it('enforces two-phase confirm, rejects non-empty args, preserves typed errors, maps AbortError and hides raw error paths', async () => {
    const invoke = vi.fn().mockResolvedValue({ cleared: true });
    const confirm = vi.fn().mockResolvedValue(false);
    await expect(runHostChatAttachmentsClear([], { check() {}, confirm, invoke })).resolves.toEqual({ cleared: false });
    expect(invoke).not.toHaveBeenCalled();

    await expect(runHostChatAttachmentsClear(['unexpected'], {
      check() {},
      confirm: vi.fn().mockResolvedValue(true),
      invoke,
    })).rejects.toThrow(/INVALID_PARAMS/);

    const abort = new AbortController();
    await expect(runHostChatAttachmentsClear([], {
      check() { abort.signal.throwIfAborted(); },
      async confirm() { abort.abort(); return true; },
      invoke,
    })).rejects.toThrow(/CONNECTION_CANCELLED/);
    expect(invoke).not.toHaveBeenCalled();

    const onError = vi.fn();
    await expect(runHostChatAttachmentsClear([], {
      check() {},
      confirm: async () => true,
      invoke: async () => { throw new Error('EACCES: unlink /Users/secret/chat-attachment-cache'); },
      onError,
    })).rejects.toThrow(/\[INTERNAL\] fixed cache directory action failed/);
    expect(onError).toHaveBeenCalledTimes(1);

    await expect(runHostChatAttachmentsClear([], {
      check() {},
      confirm: async () => true,
      invoke: async () => { throwIpcError('RESULT_UNKNOWN', 'ambiguous write'); },
    })).rejects.toThrow(/RESULT_UNKNOWN/);
  });

  it('claims cindy-media:chat-attachments-clear in host client mode and prevents later embedded re-registration', async () => {
    const entry = findHostIpcEntry('cindy-media:chat-attachments-clear')!;
    expect(entry).toBeDefined();
    expect(entry.access).toBe('write');
    expect(entry.awaitsAcceptedWork).toBe('write');
    expect(entry.documentScope).toBe('connection');

    const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const ipcMain = {
      removeHandler(channel: string) { handlers.delete(channel); },
      handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) {
        handlers.set(channel, listener);
      },
    };
    const proxyInvoke = vi.fn().mockResolvedValue({ cleared: true });
    const routed = registerHostIpcProxies({
      ipcMain,
      entries: [entry],
      admit: {
        'trusted-app-renderer': () => {},
        'trusted-main-shell-renderer': () => {},
        'trusted-main-window-main-frame': () => {},
      },
      proxy: {
        invoke: proxyInvoke,
        captureEvent: () => async () => {},
        invalidate() {},
      },
      invoke: (_event, channelEntry, args, document) => runHostChatAttachmentsClear(args, {
        check() { document.signal.throwIfAborted(); },
        confirm: async () => true,
        invoke: () => proxyInvoke(channelEntry, [], document) as Promise<{ cleared: boolean }>,
      }),
    });
    expect(routed).toEqual(['cindy-media:chat-attachments-clear']);

    claimProxiedChannels(ipcMain as unknown as Parameters<typeof claimProxiedChannels>[0], () => {}, routed);
    const embeddedReplacement = vi.fn();
    ipcMain.handle('cindy-media:chat-attachments-clear', embeddedReplacement);

    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const sender = {
      once(name: string, fn: (...args: unknown[]) => void) {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
      },
      on(name: string, fn: (...args: unknown[]) => void) {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
      },
      removeListener() {},
      isDestroyed: () => false,
    };
    const handler = handlers.get('cindy-media:chat-attachments-clear')!;
    const result = await handler({ sender, senderFrame: {} } as unknown as IpcMainInvokeEvent);
    expect(result).toEqual({ cleared: true });
    expect(proxyInvoke).toHaveBeenCalledTimes(1);
    expect(embeddedReplacement).not.toHaveBeenCalled();
  });
});
