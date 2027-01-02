import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { GhostMediaHandoverTargetTracker } from '../ghostMediaHandoverTargetTracker.js';
import { DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS, GhostPanelGuestRegistry } from '../ghostPanelSlotCore.js';
import { handoffDirectory } from '../handoffFolder.js';
import {
  createHostHandoffClient,
  createHostPanelSlotClient,
  invokeHostOpenRetirement,
  invokeHostResolvePanelMedia,
  type HostMainShellWindowLike,
} from '../hostPluginPanelsClientCore.js';

const ownerA: HostIpcOwnerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
const ownerB: HostIpcOwnerStamp = { dataOwnerId: 'owner-b', ownerGeneration: 2 };

afterEach(() => {
  vi.useRealTimers();
});

describe('invokeHostResolvePanelMedia', () => {
  const hash = 'a'.repeat(64);
  const uri = `cindy-ghost://helper/preview/${hash}.png`;

  it('resolves sourceToken locally, strips it on the Host wire, and re-verifies after Host resolves', async () => {
    const tracker = new GhostMediaHandoverTargetTracker();
    const token = tracker.register({
      ghostId: 'helper',
      instanceId: '_ns__acme__helper',
      isCurrent: () => true,
    });
    const invoke = vi.fn(async () => ({ url: 'cindy-media://blobs/a.png', kind: 'image' }));
    const controller = new AbortController();

    const result = await invokeHostResolvePanelMedia(
      { id: 'doc-1', signal: controller.signal },
      [uri, 'attach', undefined, token],
      {
        readOwner: () => ownerA,
        resolveHandoverTarget: (t, u) => tracker.resolve(t, u),
        invoke,
      },
    );

    expect(result).toEqual({ url: 'cindy-media://blobs/a.png', kind: 'image' });
    expect(invoke).toHaveBeenCalledExactlyOnceWith([uri, 'attach', '_ns__acme__helper']);
  });

  it('rejects unknown token, menu purpose with token, mismatched instanceId, or mid-flight revocation', async () => {
    const tracker = new GhostMediaHandoverTargetTracker();
    const token = tracker.register({
      ghostId: 'helper',
      instanceId: '_ns__acme__helper',
      isCurrent: () => true,
    });
    const invoke = vi.fn(async () => ({ url: 'cindy-media://blobs/a.png', kind: 'image' }));
    const doc = { id: 'doc-1', signal: new AbortController().signal };

    for (const args of [
      [uri, 'attach', undefined, 'bad-token'],
      [uri, 'menu', undefined, token],
      [uri, 'attach', 'helper', token],
    ]) {
      await expect(invokeHostResolvePanelMedia(doc, args, {
        readOwner: () => ownerA,
        resolveHandoverTarget: (t, u) => tracker.resolve(t, u),
        invoke,
      })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    expect(invoke).not.toHaveBeenCalled();

    const gate = Promise.withResolvers<unknown>();
    const pending = invokeHostResolvePanelMedia(doc, [uri, 'attach', undefined, token], {
      readOwner: () => ownerA,
      resolveHandoverTarget: (t, u) => tracker.resolve(t, u),
      invoke: () => gate.promise,
    });
    tracker.revoke(token);
    gate.resolve({ url: 'cindy-media://blobs/a.png', kind: 'image' });
    await expect(pending).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects when active account changes mid-flight', async () => {
    let active: HostIpcOwnerStamp | null = ownerA;
    const gate = Promise.withResolvers<unknown>();
    const pending = invokeHostResolvePanelMedia(
      { id: 'doc-1', signal: new AbortController().signal },
      [uri, 'menu', 'helper'],
      {
        readOwner: () => active,
        resolveHandoverTarget: () => null,
        invoke: () => gate.promise,
      },
    );
    active = ownerB;
    gate.resolve({ url: 'cindy-media://blobs/a.png', kind: 'image' });
    await expect(pending).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
  });
});

describe('createHostPanelSlotClient', () => {
  it('tracks Host-granted tokens so webview attachGuest binds and release waits for guest destruction', async () => {
    const registry = new GhostPanelGuestRegistry();
    const client = createHostPanelSlotClient({
      registry: () => registry,
      readOwner: () => ownerA,
    });
    const doc = { id: 'doc-1', signal: new AbortController().signal };
    const sender = { id: 42, isDestroyed: () => false };

    const acquired = await client.acquire(sender, doc, ['mivo-canvas', 'req-1', 'scope-a'], async () => ({
      acquired: true,
      token: 'gp-host-1',
    }));
    expect(acquired).toEqual({ acquired: true, token: 'gp-host-1' });
    expect(registry.activeToken('mivo-canvas', 'scope-a')).toBe('gp-host-1');

    let destroyed = false;
    const listeners = new Set<() => void>();
    const guest = {
      id: 99,
      isDestroyed: () => destroyed,
      once: (_event: 'destroyed', fn: () => void) => { listeners.add(fn); },
      removeListener: (_event: 'destroyed', fn: () => void) => { listeners.delete(fn); },
    };
    expect(registry.attachGuest('mivo-canvas', 42, guest, { token: 'gp-host-1', scope: 'scope-a' })).toBe(true);

    const hostRelease = vi.fn(async () => ({ released: true }));
    const releasing = client.release(sender, doc, ['mivo-canvas', 'gp-host-1', 'scope-a'], hostRelease);
    await Promise.resolve();
    expect(hostRelease).not.toHaveBeenCalled();

    destroyed = true;
    for (const fn of [...listeners]) fn();
    await expect(releasing).resolves.toEqual({ released: true });
    expect(hostRelease).toHaveBeenCalledExactlyOnceWith(['mivo-canvas', 'gp-host-1', 'scope-a']);
    registry.dispose();
  });

  it('drops the expired slot record without closing the wedged guest and cleans up the next holder on abort', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const registry = new GhostPanelGuestRegistry({ log: { warn } });
    const client = createHostPanelSlotClient({
      registry: () => registry,
      readOwner: () => ownerA,
    });
    const controller = new AbortController();
    const doc = { id: 'doc-2', signal: controller.signal };
    const sender = { id: 55, isDestroyed: () => false };

    await client.acquire(sender, doc, ['mivo-canvas', undefined, 'scope-x'], async () => ({
      acquired: true,
      token: 'gp-host-2',
    }));
    const guest = { id: 100, isDestroyed: () => false, once: () => {}, removeListener: () => {}, close: vi.fn() };
    expect(registry.attachGuest('mivo-canvas', 55, guest, { token: 'gp-host-2', scope: 'scope-x' })).toBe(true);

    const hostRelease = vi.fn(async () => ({ released: true }));
    const releasing = client.release(sender, doc, ['mivo-canvas', 'gp-host-2', 'scope-x'], hostRelease);
    expect(DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS).toBe(3_000);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(registry.activeToken('mivo-canvas', 'scope-x')).toBe('gp-host-2');
    expect(hostRelease).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(releasing).resolves.toEqual({ released: true });
    expect(warn).toHaveBeenCalledOnce();
    expect(registry.activeToken('mivo-canvas', 'scope-x')).toBeNull();
    expect(guest.close).not.toHaveBeenCalled();
    expect(guest.isDestroyed()).toBe(false);

    await client.acquire(sender, doc, ['mivo-canvas', 'req-3', 'scope-x'], async () => ({
      acquired: true,
      token: 'gp-host-3',
    }));
    expect(registry.activeToken('mivo-canvas', 'scope-x')).toBe('gp-host-3');
    controller.abort();
    expect(registry.activeToken('mivo-canvas', 'scope-x')).toBeNull();
    registry.dispose();
  });
});

describe('createHostHandoffClient', () => {
  it('keeps the latest folder available when an earlier refresh arrives late and is revoked', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'host-handoff-client-'));
    try {
      const root = path.join(tmp, 'owners', 'owner-a', 'ghost-handoff');
      const key = '_ns__acme__helper';
      const dir = path.join(root, key);
      await fs.mkdir(dir, { recursive: true });
      const { identity } = handoffDirectory(root, key)!;
      const openPath = vi.fn(async () => '');
      const client = createHostHandoffClient({
        readOwner: () => ownerA,
        store: () => ({ currentRoot: () => root, hold: () => () => {} }),
        openPath,
      });
      const doc = { id: 'doc-h', signal: new AbortController().signal };
      const oldSource = `old/${identity}`;
      const source = `new/${identity}`;
      const files = [{ ref: 'f1', name: 'a.txt', mimeType: 'text/plain', size: 1, sha256: 'a'.repeat(64), createdAt: 1, expiresAt: 2 }];
      let deliver!: () => void;
      const pending = client.list(doc, [key, true], () => new Promise(resolve => {
        deliver = () => resolve({ files, source: oldSource });
      }));
      await client.list(doc, [key, true], async () => ({ files, source }));
      const confirm = async () => dir;
      const fallback = async () => null;
      await expect(client.folder(doc, [key, source], confirm, fallback)).resolves.toBe(dir);
      deliver();
      const stale = await pending as { source: string | null };
      if (stale.source) await client.list(doc, [key, stale.source], async () => undefined);
      await expect(client.folder(doc, [key, source, true], confirm, fallback)).resolves.toBe(dir);
      expect(openPath).toHaveBeenCalledExactlyOnceWith(dir);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('coordinates Host handoff-list receipts with ghosts:handoff-folder and shell openPath', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'host-handoff-client-'));
    try {
      const root = path.join(tmp, 'owners', 'owner-a', 'ghost-handoff');
      const key = '_ns__acme__helper';
      const dir = path.join(root, key);
      await fs.mkdir(dir, { recursive: true });
      const physical = handoffDirectory(root, key)!;
      expect(physical).toBeTruthy();

      const opened: string[] = [];
      let activeOwner: HostIpcOwnerStamp | null = ownerA;
      const client = createHostHandoffClient({
        readOwner: () => activeOwner,
        store: () => ({ currentRoot: () => root, hold: () => () => {} }),
        openPath: async target => { opened.push(target); return ''; },
      });
      const controller = new AbortController();
      const doc = { id: 'doc-h', signal: controller.signal };
      const source = `receipt-1/${physical.identity}`;

      const listed = await client.list(doc, ['helper', true], async () => ({ files: [], source }));
      expect(listed).toEqual({ files: [], source });

      const confirmed = vi.fn(async () => physical.dir);
      const fallback = vi.fn(async () => null);
      await expect(client.folder(doc, ['helper', source, true], confirmed, fallback)).resolves.toBe(physical.dir);
      expect(confirmed).toHaveBeenCalledExactlyOnceWith('helper', key, physical.identity);
      expect(fallback).not.toHaveBeenCalled();
      expect(opened).toEqual([physical.dir]);

      await client.list(doc, ['helper', source], async () => undefined);
      await expect(client.folder(doc, ['helper', source, false], confirmed, fallback)).resolves.toBeNull();
      expect(fallback).toHaveBeenCalledOnce();

      const mismatched = await client.list(doc, ['helper', true], async () => ({
        files: [{ ref: 'f1', name: 'a.txt', mimeType: 'text/plain', size: 1, sha256: 'a'.repeat(64), createdAt: 1, expiresAt: 2 }],
        source: 'receipt-2/999:999',
      }));
      expect(mismatched).toMatchObject({ source: null });
      expect((mismatched as { files: unknown[] }).files).toHaveLength(1);

      activeOwner = ownerB;
      await expect(client.list(doc, ['helper', true], async () => {
        activeOwner = ownerA;
        return { files: [], source };
      })).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('invokeHostOpenRetirement', () => {
  function makeWindow(focused = true): HostMainShellWindowLike & { calls: string[]; sent: Array<[string, unknown[]]> } {
    const calls: string[] = [];
    const sent: Array<[string, unknown[]]> = [];
    return {
      calls,
      sent,
      isDestroyed: () => false,
      isFocused: () => focused,
      isMinimized: () => true,
      restore: () => { calls.push('restore'); },
      show: () => { calls.push('show'); },
      focus: () => { calls.push('focus'); },
      webContents: { send: (ch, ...args) => { sent.push([ch, args]); } },
    };
  }

  it('verifies main shell window before Host call and focuses/notifies only after Host confirms', async () => {
    const doc = { id: 'doc-r', signal: new AbortController().signal };
    const invoke = vi.fn(async () => ({ ok: true }));

    await expect(invokeHostOpenRetirement(doc, ['ios-simulator'], {
      readOwner: () => ownerA,
      selectMainWindow: () => null,
      invoke,
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(invoke).not.toHaveBeenCalled();

    const win = makeWindow(true);
    await expect(invokeHostOpenRetirement(doc, ['ios-simulator'], {
      readOwner: () => ownerA,
      selectMainWindow: () => win,
      invoke,
    })).resolves.toEqual({ ok: true });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('ios-simulator');
    expect(win.sent).toEqual([['ghosts:retirement-open', ['ios-simulator']]]);
    expect(win.calls).toEqual(['restore', 'show', 'focus']);
  });

  it('refuses to focus or send if active owner switches mid-flight', async () => {
    let active: HostIpcOwnerStamp | null = ownerA;
    const win = makeWindow(true);
    const gate = Promise.withResolvers<unknown>();
    const pending = invokeHostOpenRetirement(
      { id: 'doc-r', signal: new AbortController().signal },
      ['ios-simulator'],
      {
        readOwner: () => active,
        selectMainWindow: () => win,
        invoke: () => gate.promise,
      },
    );
    active = ownerB;
    gate.resolve({ ok: true });
    await expect(pending).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    expect(win.sent).toEqual([]);
    expect(win.calls).toEqual([]);
  });
});
