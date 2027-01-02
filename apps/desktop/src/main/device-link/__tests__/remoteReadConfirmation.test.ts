import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  forwardRemoteReadReceipt,
  setRemoteCompletionConfirmedMarker,
  setRemoteCompletionDismisser,
  setRemoteConfirmedCompletionDismisser,
} from '../remoteReadConfirmation.js';
import type { DataOwnerBroadcastScope } from '../broadcast-tap.js';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const dismiss = vi.fn();
const markConfirmed = vi.fn();
const dismissConfirmed = vi.fn(() => true);
const request = ['s1', 'passive', 'batch-2', { reportCleared: true }];
const defaultOwner: DataOwnerBroadcastScope = { ownerScopeKey: 'owner-a:1' };

function run(options: {
  args?: unknown;
  reply?: () => Promise<unknown>;
  foreground?: () => boolean;
  assertTrusted?: () => void;
  captureOwner?: () => DataOwnerBroadcastScope;
  isOwnerCurrent?: (owner: DataOwnerBroadcastScope) => boolean;
} = {}) {
  const forward = vi.fn(options.reply ?? (async () => ({ cleared: true })));
  const done = forwardRemoteReadReceipt({
    deviceId: 'dev-a',
    args: options.args ?? request,
    assertTrusted: options.assertTrusted ?? (() => {}),
    isForeground: options.foreground ?? (() => true),
    forward,
    captureOwner: options.captureOwner ?? (() => defaultOwner),
    isOwnerCurrent: options.isOwnerCurrent ?? ((owner) => owner.ownerScopeKey === 'owner-a:1'),
  });
  return { done, forward };
}

describe('forwardRemoteReadReceipt', () => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    dismiss.mockClear();
    markConfirmed.mockClear();
    dismissConfirmed.mockReset().mockReturnValue(true);
    setRemoteCompletionDismisser(dismiss);
    setRemoteCompletionConfirmedMarker(markConfirmed);
    setRemoteConfirmedCompletionDismisser(dismissConfirmed);
  });
  afterEach(() => { Object.defineProperty(process, 'platform', platform); });

  it('withdraws the exact batch after a foreground read the executor confirmed', async () => {
    const { done, forward } = run();
    await done;
    expect(forward).toHaveBeenCalledExactlyOnceWith(request);
    expect(dismiss).toHaveBeenCalledExactlyOnceWith('s1', 'dev-a', 'batch-2', defaultOwner);
    expect(markConfirmed).not.toHaveBeenCalled();
  });

  it('defers a 4-arg foreground request when focus is lost before dispatch without consuming the token', async () => {
    const { done, forward } = run({ foreground: () => false });
    await expect(done).resolves.toEqual({ cleared: false, deferred: true });
    expect(forward).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
    expect(markConfirmed).not.toHaveBeenCalled();
  });

  it('marks the exact entry confirmed and returns pendingForegroundDismiss on mid-flight blur', async () => {
    const foreground = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const { done, forward } = run({ foreground });
    await expect(done).resolves.toEqual({ cleared: true, pendingForegroundDismiss: true });
    expect(forward).toHaveBeenCalledExactlyOnceWith(request);
    expect(dismiss).not.toHaveBeenCalled();
    expect(markConfirmed).toHaveBeenCalledExactlyOnceWith('s1', 'dev-a', 'batch-2', defaultOwner);
  });

  it('handles confirmDeferred strictly locally without forwarding across devices', async () => {
    const confirmArgs = ['s1', 'passive', 'batch-2', { confirmDeferred: true }];
    const { done, forward } = run({ args: confirmArgs });
    await expect(done).resolves.toEqual({ cleared: true });
    expect(forward).not.toHaveBeenCalled();
    expect(dismissConfirmed).toHaveBeenCalledExactlyOnceWith('s1', 'dev-a', 'batch-2', defaultOwner);

    dismissConfirmed.mockReturnValueOnce(false);
    const missing = run({ args: confirmArgs });
    await expect(missing.done).resolves.toEqual({ cleared: false });
    expect(missing.forward).not.toHaveBeenCalled();

    const blurred = run({ args: confirmArgs, foreground: () => false });
    await expect(blurred.done).resolves.toEqual({ cleared: false, deferred: true });
    expect(blurred.forward).not.toHaveBeenCalled();

    const wrongOwner = run({ args: confirmArgs, isOwnerCurrent: () => false });
    await expect(wrongOwner.done).resolves.toEqual({ cleared: false });
    expect(wrongOwner.forward).not.toHaveBeenCalled();
  });

  it('does not dismiss when the owner switches across accounts in flight', async () => {
    let current = 'owner-a:1';
    const { done } = run({
      captureOwner: () => ({ ownerScopeKey: current }),
      isOwnerCurrent: (owner) => owner.ownerScopeKey === current,
      reply: async () => {
        current = 'owner-b:2';
        return { cleared: true };
      },
    });
    await done;
    expect(dismiss).not.toHaveBeenCalled();
    expect(markConfirmed).not.toHaveBeenCalled();
  });

  it('does not dismiss when the same account advances generation in flight', async () => {
    let current = 'owner-a:1';
    const { done } = run({
      captureOwner: () => ({ ownerScopeKey: current }),
      isOwnerCurrent: (owner) => owner.ownerScopeKey === current,
      reply: async () => {
        current = 'owner-a:2';
        return { cleared: true };
      },
    });
    await done;
    expect(dismiss).not.toHaveBeenCalled();
    expect(markConfirmed).not.toHaveBeenCalled();
  });

  it('strips confirmation and retains the notification when owner scope is missing', async () => {
    const { done, forward } = run({
      captureOwner: () => ({}),
      isOwnerCurrent: () => true,
    });
    await done;
    expect(forward).toHaveBeenCalledExactlyOnceWith(['s1', 'passive', 'batch-2']);
    expect(dismiss).not.toHaveBeenCalled();
    expect(markConfirmed).not.toHaveBeenCalled();
  });

  it.each([
    ['rejected', { cleared: false }],
    ['legacy undefined', undefined],
    ['legacy null', null],
  ])('keeps the notification and does not defer for a %s reply', async (_label, reply) => {
    await expect(run({ reply: async () => reply }).done).resolves.toEqual(reply);
    expect(dismiss).not.toHaveBeenCalled();
    expect(markConfirmed).not.toHaveBeenCalled();
  });

  it('keeps the notification when the request fails', async () => {
    await expect(run({ reply: async () => { throw new Error('offline'); } }).done).rejects.toThrow('offline');
    expect(dismiss).not.toHaveBeenCalled();
    expect(markConfirmed).not.toHaveBeenCalled();
  });

  it('rejects an untrusted sender before forwarding', async () => {
    const { done, forward } = run({ assertTrusted: () => { throw new Error('untrusted'); } });
    await expect(done).rejects.toThrow('untrusted');
    expect(forward).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it.each([
    ['no request flag', ['s1', 'passive', 'batch-2']],
    ['explicit intent', ['s1', 'explicit', 'batch-2', { reportCleared: true }]],
    ['no batch', ['s1', 'passive', '', { reportCleared: true }]],
  ])('forwards unchanged with %s', async (_label, args) => {
    const { done, forward } = run({ args });
    await done;
    expect(forward).toHaveBeenCalledExactlyOnceWith(args);
    expect(dismiss).not.toHaveBeenCalled();
    expect(markConfirmed).not.toHaveBeenCalled();
  });

  it('leaves other platforms unchanged', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    await run().done;
    expect(dismiss).not.toHaveBeenCalled();
    expect(markConfirmed).not.toHaveBeenCalled();
  });
});
