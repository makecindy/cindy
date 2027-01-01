import { afterEach, expect, it, vi } from 'vitest';
import type { DesktopInput } from '@cindy/device-link';
import { NativeInputBridge } from '../platform/nativeInputBridge.js';

afterEach(() => { vi.useRealTimers(); });

function fixture(ackMs: number) {
  vi.useFakeTimers({ now: 0 });
  const screen = { id: 'a', name: 'First', x: 0, y: 0, width: 1001, height: 1001 };
  const bridge = new NativeInputBridge({ platform: 'darwin', resolveDisplay: async () => screen });
  const writes: { at: number; events: DesktopInput[] }[] = [];
  const state = bridge as unknown as {
    activeDisplay: typeof screen;
    displays: Map<string, typeof screen>;
    child: unknown;
    acknowledge: (err?: Error) => void;
    queuedBytes: number;
  };
  state.activeDisplay = screen;
  state.displays.set('a', screen);
  state.displays.set('b', { ...screen, id: 'b', x: 1001 });
  state.child = {
    stdin: {
      destroyed: false,
      write(line: string, done: () => void) {
        writes.push({ at: Date.now(), events: JSON.parse(line) });
        done();
        setTimeout(state.acknowledge, ackMs);
      },
    },
  };
  return { bridge, writes, state };
}

const move = (x: number): DesktopInput => ({ kind: 'move', x, y: 0.5 });
const scroll = (dy: number): DesktopInput => ({ kind: 'scroll', dx: 0, dy });

it.each([2, 20])('bounds drag release lag with a %i ms input helper and keeps the endpoint', async (ackMs) => {
  const { bridge, writes, state } = fixture(ackMs);
  const jobs = [bridge.inject([{ kind: 'button', button: 0, down: true, x: 0, y: 0.5 }])];
  for (let i = 1; i <= 30; i++) {
    await vi.advanceTimersByTimeAsync(16);
    jobs.push(bridge.inject([move(i / 32)]));
  }
  await vi.advanceTimersByTimeAsync(16);
  const releasedAt = Date.now();
  jobs.push(bridge.inject([{ kind: 'button', button: 0, down: false, x: 1, y: 0.5 }]));
  await vi.runAllTimersAsync();
  expect((await Promise.all(jobs)).every(Boolean)).toBe(true);
  expect(writes.at(-1)!.at - releasedAt).toBe(ackMs === 2 ? 0 : 4);
  const events = writes.flatMap(write => write.events);
  expect(events.filter(event => event.kind === 'button').map(event => event.down)).toEqual([true, false]);
  expect(events.slice(-2)).toMatchObject([{ kind: 'move', x: 938 }, { kind: 'button', x: 1000 }]);
  expect(state.queuedBytes).toBe(0);
});

it('preserves distance, axis and reversal order without queuing the reversal behind stale ticks', async () => {
  const { bridge, writes } = fixture(20);
  const jobs = [bridge.inject([scroll(12)])];
  for (let i = 1; i <= 31; i++) {
    await vi.advanceTimersByTimeAsync(16);
    jobs.push(bridge.inject([scroll(i < 31 ? 12 : -6)]));
  }
  const reversedAt = Date.now();
  await vi.runAllTimersAsync();
  expect((await Promise.all(jobs)).every(Boolean)).toBe(true);
  expect(writes.at(-1)!.at - reversedAt).toBe(4);
  const events = writes.flatMap(write => write.events);
  expect(events.at(-1)).toEqual(scroll(-6));
  expect(events.slice(0, -1).reduce((sum, event) => sum + (event.kind === 'scroll' ? event.dy : 0), 0)).toBe(372);
});

it('respects display, button, key and release boundaries and never clips a combined scroll', async () => {
  const { bridge, writes } = fixture(20);
  const jobs = [bridge.inject([move(0)])];
  await vi.advanceTimersByTimeAsync(1);
  jobs.push(bridge.inject([move(0.1)], 'a'), bridge.inject([move(0.2)], 'b'));
  const boundaries: DesktopInput[] = [
    { kind: 'key', down: true, code: 'ShiftLeft' }, scroll(1500), scroll(800),
    { kind: 'scroll', dx: -8, dy: 0 }, scroll(-12), { kind: 'release' }, scroll(2),
  ];
  for (const event of boundaries) jobs.push(bridge.inject([event]));
  await vi.runAllTimersAsync();
  expect((await Promise.all(jobs)).every(Boolean)).toBe(true);
  expect(writes.flatMap(write => write.events)).toEqual([
    { kind: 'move', x: 0, y: 500 }, { kind: 'move', x: 100, y: 500 },
    { kind: 'move', x: 1201, y: 500 }, ...boundaries,
  ]);
});

it('cancels every pending waiter on shutdown without writing the queued positions', async () => {
  const { bridge, writes, state } = fixture(20);
  const jobs = [bridge.inject([move(0)])];
  await vi.advanceTimersByTimeAsync(1);
  jobs.push(bridge.inject([move(0.1)]), bridge.inject([move(0.2)]));
  bridge.stop();
  await vi.runAllTimersAsync();
  expect(await Promise.all(jobs)).toEqual([false, false, false]);
  expect(writes).toHaveLength(1);
  expect(state.queuedBytes).toBe(0);
});
