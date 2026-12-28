import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

const nativeSetImmediate = globalThis.setImmediate;

describe('vitest event loop yield', () => {
  it.each([
    { clock: 'real', leaveFakeTimersOn: false },
    { clock: 'fake', leaveFakeTimersOn: true },
  ])('delivers waiting messages before a test finishes ($clock timers)', ({ leaveFakeTimersOn }) => {
    const channel = new MessageChannel();
    const received = vi.fn();
    channel.port1.on('message', received);
    onTestFinished(() => {
      vi.useRealTimers();
      channel.port1.close();
      expect(received).toHaveBeenCalledOnce();
    });

    if (leaveFakeTimersOn) vi.useFakeTimers();
    nativeSetImmediate(() => channel.port2.postMessage('waiting'));
  });
});
