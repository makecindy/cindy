import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';

import { HybridWindowsHelperTransport } from '../windowsTextInsertion.js';

const spawn = vi.hoisted(() => vi.fn<() => unknown>(() => {
  throw new Error('Unexpected helper spawn');
}));

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn, debug: vi.fn() }) }));
vi.mock('node:child_process', () => ({ spawn }));

function queueHelper() {
  let finishWrite: ((error?: Error | null) => void) | undefined;
  const child = Object.assign(new EventEmitter(), {
    stdin: new Writable({
      write(_chunk, _encoding, callback) {
        finishWrite = callback;
      },
    }),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    killed: false,
    kill: vi.fn(),
  });
  spawn.mockImplementationOnce(() => child);
  return {
    child,
    ready: () => child.stdout.write('{"event":"ready"}\n'),
    complete(error?: Error) {
      if (!finishWrite) throw new Error('No helper write in progress');
      finishWrite(error);
    },
  };
}

it.each(['write error', 'timeout'] as const)(
  'clears pending requests on %s and isolates the next helper',
  async (failure) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const transport = new HybridWindowsHelperTransport({ nativeBackend: null });
    const send = (id: number) => transport.send({ id, command: 'capture-context' }, 1200);
    const first = queueHelper();
    const pending = Promise.allSettled([send(1), send(2)]);
    let response: Promise<unknown> | undefined;
    try {
      first.ready();
      await setImmediate();
      expect(vi.getTimerCount()).toBe(2);
      const writeError = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      if (failure === 'write error') {
        first.complete(writeError);
        await setImmediate();
      } else {
        vi.advanceTimersByTime(1200);
      }
      expect(vi.getTimerCount()).toBe(0);
      const reason = failure === 'write error' ? 'stdin failed' : 'timed out';
      for (const result of await pending) {
        expect(result).toMatchObject({
          status: 'rejected',
          reason: { message: expect.stringContaining(reason) },
        });
      }
      expect(first.child.kill).toHaveBeenCalledTimes(1);

      const next = queueHelper();
      response = send(3);
      next.ready();
      await setImmediate();
      warn.mockClear();
      if (failure === 'timeout') first.complete(Object.assign(new Error(), { code: 'ECONNRESET' }));
      first.child.emit('exit', 1, null);
      await setImmediate();
      expect(first.child.kill).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
      expect(next.child.kill).not.toHaveBeenCalled();
      next.complete();
      next.child.stdout.write('{"id":3,"ok":true}\n');
      await expect(response).resolves.toMatchObject({ id: 3, ok: true });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      transport.stop();
      await Promise.allSettled([pending, response]);
      vi.useRealTimers();
      spawn.mockReset();
    }
  },
);

it('logs only controlled stdin codes and throttles repeated failures across helper restarts', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 0 });
  warn.mockClear();
  const transport = new HybridWindowsHelperTransport({ nativeBackend: null });
  async function fail(code: string) {
    const helper = queueHelper();
    const response = transport.send({ id: 1, command: 'capture-context' }, 1200);
    helper.ready();
    await setImmediate();
    helper.complete(Object.assign(new Error('private context'), { code }));
    await expect(response).rejects.toMatchObject({
      message: 'Windows text insertion helper stdin failed.',
    });
  }
  try {
    await fail('EPIPE');
    await fail('EPIPE');
    await fail('private code');
    expect(warn.mock.calls).toEqual([
      ['windows text insertion helper stdin failed', { code: 'EPIPE' }],
      ['windows text insertion helper stdin failed', { code: 'UNKNOWN' }],
    ]);
    vi.setSystemTime(60_000);
    await fail('EPIPE');
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenLastCalledWith('windows text insertion helper stdin failed', { code: 'EPIPE' });
  } finally {
    transport.stop();
    vi.useRealTimers();
    spawn.mockReset();
  }
});
