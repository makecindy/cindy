import { EventEmitter } from 'node:events';
import process from 'node:process';
import { setImmediate } from 'node:timers/promises';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { expect, it, vi } from 'vitest';
import { currentFileDocument } from '../cindy-files/localFileActionsCore.js';
import { createGitWatchHandlers } from '../git-context/watchIpc.js';
import { createM7MarketClipboard } from '../host-window-adapters/m7MarketClipboard.js';
import { createSshRootSelectionCore } from '../host-window-adapters/sshRootSelectionCore.js';
import { createLayoutPreviewLease } from '../input-devices/previewLease.js';
import { PluginLiveScreenViews } from '../remote-desktop-viewer/pluginViews.js';
import { onceWebContentsEvent } from '../webContentsEventHubCore.js';

function renderer(id: number) {
  const sender = Object.assign(new EventEmitter(), {
    id, isDestroyed: () => false, isFocused: () => true,
    mainFrame: { frameToken: 'frame', detached: false },
  });
  return { sender, contents: sender as unknown as WebContents };
}

it('shares native lifecycle listeners across concurrent window operations and keeps persistent observers after a crash', async () => {
  const { sender, contents } = renderer(1);
  const warnings: Error[] = [];
  const warning = (error: Error & { emitter?: unknown }) => {
    if (error.name === 'MaxListenersExceededWarning' && error.emitter === sender) warnings.push(error);
  };
  process.on('warning', warning);
  const controller = new AbortController();
  try {
    const document = currentFileDocument(contents);
    const gone = vi.fn();
    const preview = createLayoutPreviewLease(vi.fn(), gone);
    preview.setActive(true, sender);
    const views = new PluginLiveScreenViews({ available: () => true, identity: () => null });
    views.setHost(contents);
    const registration = {
      owner: { dataOwnerId: 'local', ownerGeneration: 1 },
      document: 'doc', connection: Symbol(), signal: controller.signal,
    };
    const unsubscribe = vi.fn();
    const ssh = createSshRootSelectionCore(sender, registration, 'host', {
      current: () => ({ window: sender, hostId: 'host', registration, owner: registration.owner }),
      onChange: () => unsubscribe, pick: async () => null,
    });
    const shares = Array.from({ length: 6 }, () => createM7MarketClipboard(sender, {
      document: 'doc', shareBase: 'https://market.invalid', signal: controller.signal,
      assertAuthorized: vi.fn(), clipboard: { writeText: vi.fn(), readText: () => '' },
    }));
    const unwatch = vi.fn();
    const git = createGitWatchHandlers({ watch: vi.fn(), unwatch } as unknown as Parameters<typeof createGitWatchHandlers>[0]);
    const event = { sender: contents } as IpcMainInvokeEvent;
    await git.watch(event, '.', 'first');
    await setImmediate();
    expect.soft(sender.listenerCount('render-process-gone')).toBe(1);
    expect.soft(warnings.map(error => error.message)).toEqual([]);
    for (const name of ['destroyed', 'did-start-navigation', 'did-navigate']) {
      expect.soft(sender.listenerCount(name)).toBe(1);
    }
    sender.emit('did-start-navigation', {}, '', true, true);
    expect(currentFileDocument(contents)).toBe(document);
    expect(ssh.signal.aborted).toBe(false);
    shares[0].retire();
    expect(shares.slice(1).every(share => !share.registration.signal.aborted)).toBe(true);
    sender.emit('render-process-gone');
    expect(shares.every(share => share.registration.signal.aborted)).toBe(true);
    expect(ssh.signal.aborted).toBe(true);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(gone).toHaveBeenCalledOnce();
    expect(unwatch).toHaveBeenCalledWith(expect.any(String), '1:first');
    const next = currentFileDocument(contents);
    expect(next).not.toBe(document);
    await git.watch(event, '.', 'second');
    sender.emit('render-process-gone');
    expect(currentFileDocument(contents)).not.toBe(next);
    expect(unwatch).toHaveBeenLastCalledWith(expect.any(String), '1:second');
    sender.emit('destroyed');
    expect(gone).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(unwatch).toHaveBeenCalledTimes(2);
    expect(sender.listenerCount('destroyed')).toBe(0);
  } finally {
    controller.abort();
    process.off('warning', warning);
  }
});

it('detaches a replaced relay host even when switching back during event delivery', () => {
  const a = renderer(1);
  const b = renderer(2);
  const views = new PluginLiveScreenViews({ available: () => true, identity: () => null });
  onceWebContentsEvent(a.sender, 'render-process-gone', () => {
    views.setHost(b.contents);
    views.setHost(a.contents);
  });
  views.setHost(a.contents);
  a.sender.emit('render-process-gone');
  expect(b.sender.eventNames()).toEqual([]);
  b.sender.emit('destroyed');
  for (const name of ['destroyed', 'render-process-gone', 'did-start-navigation']) {
    expect(a.sender.listenerCount(name)).toBe(1);
  }
  a.sender.emit('did-start-navigation', {}, '', false, true);
  expect(a.sender.eventNames()).toEqual([]);
});

it('rolls back a partially attached host and allows the same renderer to retry', () => {
  const { sender, contents } = renderer(1);
  const views = new PluginLiveScreenViews({ available: () => true, identity: () => null });
  const reject = (name: string) => {
    if (name === 'destroyed') throw new Error('registration failed');
  };
  sender.on('newListener', reject);
  expect(() => views.setHost(contents)).toThrow('registration failed');
  sender.off('newListener', reject);
  expect(sender.eventNames()).toEqual([]);
  views.setHost(contents);
  expect(sender.listenerCount('render-process-gone')).toBe(1);
  sender.emit('destroyed');
  expect(sender.eventNames()).toEqual([]);
});
