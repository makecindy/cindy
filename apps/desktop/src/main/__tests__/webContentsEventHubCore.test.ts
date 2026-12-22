import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';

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
});
