import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  onceWebContentsEvent,
  onWebContentsEvent,
  subscribeWebContentsEvents,
} from '../webContentsEventHubCore.js';

describe('webContentsEventHubCore', () => {
  it('mounts at most one native listener per event for 15 subscribers without triggering MaxListenersExceededWarning', () => {
    const emitter = new EventEmitter();
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      warnings.push(warning);
    };
    process.on('warning', onWarning);
    try {
      const seen: number[] = [];
      const disposers = Array.from({ length: 15 }, (_, index) =>
        onWebContentsEvent(emitter, 'render-process-gone', () => {
          seen.push(index);
        }),
      );
      expect(emitter.listenerCount('render-process-gone')).toBe(1);
      emitter.emit('render-process-gone', {}, { reason: 'crashed' });
      expect(seen).toHaveLength(15);
      expect(warnings).toHaveLength(0);

      for (const dispose of disposers) dispose();
      expect(emitter.listenerCount('render-process-gone')).toBe(0);
    } finally {
      process.off('warning', onWarning);
    }
  });

  it('forwards all event arguments and isolates subscriber exceptions', () => {
    const emitter = new EventEmitter();
    const onError = vi.fn();
    const received: unknown[][] = [];

    const offBad = onWebContentsEvent(
      emitter,
      'did-start-navigation',
      () => {
        throw new Error('subscriber failure');
      },
      { onError },
    );
    const offGood = onWebContentsEvent(emitter, 'did-start-navigation', (...args: unknown[]) => {
      received.push(args);
    });

    emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }, 'https://example.com', false, true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(received).toEqual([
      [{ isMainFrame: true, isSameDocument: false }, 'https://example.com', false, true],
    ]);

    offBad();
    offGood();
    expect(emitter.listenerCount('did-start-navigation')).toBe(0);
  });

  it('supports onceWebContentsEvent and detaches after firing or explicit cancel', () => {
    const emitter = new EventEmitter();
    const fired = vi.fn();
    onceWebContentsEvent(emitter, 'destroyed', fired);
    expect(emitter.listenerCount('destroyed')).toBe(1);

    emitter.emit('destroyed');
    emitter.emit('destroyed');
    expect(fired).toHaveBeenCalledTimes(1);
    expect(emitter.listenerCount('destroyed')).toBe(0);

    const canceled = vi.fn();
    const dispose = onceWebContentsEvent(emitter, 'destroyed', canceled);
    dispose();
    dispose();
    emitter.emit('destroyed');
    expect(canceled).not.toHaveBeenCalled();
    expect(emitter.listenerCount('destroyed')).toBe(0);
  });

  it('re-attaches a shared native listener after removeAllListeners', () => {
    const emitter = new EventEmitter();
    const first = vi.fn();
    const second = vi.fn();
    onWebContentsEvent(emitter, 'did-navigate', first);
    emitter.removeAllListeners('did-navigate');
    expect(emitter.listenerCount('did-navigate')).toBe(0);

    const offSecond = onWebContentsEvent(emitter, 'did-navigate', second);
    expect(emitter.listenerCount('did-navigate')).toBe(1);
    emitter.emit('did-navigate');
    expect(second).toHaveBeenCalledTimes(1);
    offSecond();
    expect(emitter.listenerCount('did-navigate')).toBe(0);
  });

  it('tears down all non-destroyed channels and persistent destroyed listeners when destroyed fires', () => {
    const emitter = new EventEmitter();
    const onNav = vi.fn();
    const onGone = vi.fn();
    const onStop = vi.fn();
    const onDestroyed = vi.fn();
    const onceDestroyed = vi.fn();

    onWebContentsEvent(emitter, 'did-start-navigation', onNav);
    onWebContentsEvent(emitter, 'render-process-gone', onGone);
    onWebContentsEvent(emitter, 'did-stop-loading', onStop);
    onWebContentsEvent(emitter, 'destroyed', onDestroyed);
    onceWebContentsEvent(emitter, 'destroyed', onceDestroyed);

    expect(emitter.listenerCount('destroyed')).toBe(1);
    emitter.emit('destroyed');

    expect(onDestroyed).toHaveBeenCalledTimes(1);
    expect(onceDestroyed).toHaveBeenCalledTimes(1);
    expect(emitter.eventNames()).toEqual([]);

    emitter.emit('did-start-navigation');
    emitter.emit('render-process-gone');
    emitter.emit('did-stop-loading');
    emitter.emit('destroyed');

    expect(onNav).not.toHaveBeenCalled();
    expect(onGone).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();
    expect(onDestroyed).toHaveBeenCalledTimes(1);
    expect(onceDestroyed).toHaveBeenCalledTimes(1);
  });

  it('detaches the shared destroyed teardown hook once all non-destroyed subscriptions are disposed', () => {
    const emitter = new EventEmitter();
    const onNav = vi.fn();
    const onDestroyed = vi.fn();

    const offNav = onWebContentsEvent(emitter, 'did-start-navigation', onNav);
    expect(emitter.listenerCount('did-start-navigation')).toBe(1);
    expect(emitter.listenerCount('destroyed')).toBe(1);

    const offDestroyed = onceWebContentsEvent(emitter, 'destroyed', onDestroyed);
    expect(emitter.listenerCount('destroyed')).toBe(1);

    offDestroyed();
    expect(emitter.listenerCount('destroyed')).toBe(1);

    offNav();
    expect(emitter.eventNames()).toEqual([]);

    const onStillActive = vi.fn();
    onWebContentsEvent(emitter, 'did-navigate', onStillActive);
    emitter.emit('destroyed');
    expect(onDestroyed).not.toHaveBeenCalled();
    expect(emitter.eventNames()).toEqual([]);
    emitter.emit('did-navigate');
    expect(onStillActive).not.toHaveBeenCalled();
  });

  it('refuses to attach listeners to an already-destroyed WebContents source', () => {
    const emitter = Object.assign(new EventEmitter(), {
      isDestroyed: () => true,
    });
    const onSpy = vi.spyOn(emitter, 'on');
    const onceOnly = {
      isDestroyed: () => true,
      once: vi.fn(),
      removeListener: vi.fn(),
    };

    const offOn = onWebContentsEvent(emitter, 'render-process-gone', vi.fn());
    const offOnce = onceWebContentsEvent(emitter, 'destroyed', vi.fn());
    const offBatch = subscribeWebContentsEvents(
      emitter,
      ['did-start-navigation', vi.fn()],
      ['destroyed', vi.fn(), 'once'],
    );
    const offOnceOnly = onceWebContentsEvent(onceOnly, 'destroyed', vi.fn());

    expect(onSpy).not.toHaveBeenCalled();
    expect(emitter.eventNames()).toEqual([]);
    expect(onceOnly.once).not.toHaveBeenCalled();

    offOn();
    offOnce();
    offBatch();
    offOnceOnly();
  });

  it('still tears down every channel when a destroyed subscriber throws', () => {
    const emitter = new EventEmitter();
    const onError = vi.fn();
    const siblingDestroyed = vi.fn();
    const onNav = vi.fn();

    onWebContentsEvent(emitter, 'did-start-navigation', onNav);
    onWebContentsEvent(
      emitter,
      'destroyed',
      () => {
        throw new Error('destroyed boom');
      },
      { onError },
    );
    onWebContentsEvent(emitter, 'destroyed', siblingDestroyed);

    emitter.emit('destroyed');

    expect(onError).toHaveBeenCalledTimes(1);
    expect(siblingDestroyed).toHaveBeenCalledTimes(1);
    expect(emitter.eventNames()).toEqual([]);

    emitter.emit('did-start-navigation');
    expect(onNav).not.toHaveBeenCalled();
  });
});
