import { afterEach, expect, it, vi } from 'vitest';
import type { DesktopInput } from '@cindy/device-link';
import { NativeInputBridge } from '../platform/nativeInputBridge.js';

afterEach(() => { vi.useRealTimers(); });

function fixture(ackMs: number, platform: NodeJS.Platform = 'darwin') {
  vi.useFakeTimers({ now: 0 });
  const screen = { id: 'a', name: 'First', x: 0, y: 0, width: 1001, height: 1001 };
  const bridge = new NativeInputBridge({ platform, resolveDisplay: async () => screen });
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

it.each(['win32', 'darwin'] as const)('bounds positioned wheel lag on %s while preserving the target and reversal', async platform => {
  const { bridge, writes, state } = fixture(20, platform);
  const jobs = [bridge.inject([move(0.25), scroll(12)])];
  for (let i = 1; i <= 31; i++) {
    await vi.advanceTimersByTimeAsync(16);
    jobs.push(bridge.inject([move(0.25), scroll(i < 31 ? 12 : -6)]));
  }
  const reversedAt = Date.now();
  await vi.runAllTimersAsync();
  expect((await Promise.all(jobs)).every(Boolean)).toBe(true);
  expect(writes.at(-1)!.at - reversedAt).toBe(4);
  for (const { events } of writes) {
    expect(events[0]).toEqual({ kind: 'move', x: 250, y: 500 });
    expect(events.slice(1).every(e => e.kind === 'scroll')).toBe(true);
  }
  const deltas = writes.flatMap(({ events }) => events.flatMap(e => e.kind === 'scroll' ? [e.dy] : []));
  expect(deltas.pop()).toBe(-6);
  expect(deltas.every(dy => dy > 0)).toBe(true);
  expect(deltas.reduce((sum, dy) => sum + dy, 0)).toBe(372);
  expect(state.queuedBytes).toBe(0);
});

it('keeps a final move and button up together without waiting for an obsolete drag position', async () => {
  const { bridge, writes, state } = fixture(20);
  const jobs = [bridge.inject([{ kind: 'button', button: 0, down: true, x: 0, y: 0.5 }])];
  await vi.advanceTimersByTimeAsync(1);
  jobs.push(bridge.inject([move(0.2)]));
  const up: DesktopInput = { kind: 'button', button: 0, down: false, x: 1, y: 0.5 };
  jobs.push(bridge.inject([move(0.9), up]), bridge.inject([move(0.4)]));
  await vi.runAllTimersAsync();
  expect((await Promise.all(jobs)).every(Boolean)).toBe(true);
  expect(writes.slice(1)).toEqual([
    { at: 20, events: [{ kind: 'move', x: 900, y: 500 }, { ...up, x: 1000, y: 500 }] },
    { at: 40, events: [{ kind: 'move', x: 400, y: 500 }] },
  ]);
  expect(state.queuedBytes).toBe(0);
});

it('keeps positioned wheel changes on their original coordinates and side of a button press', async () => {
  const { bridge, writes } = fixture(20);
  const jobs = [bridge.inject([move(0)])];
  await vi.advanceTimersByTimeAsync(1);
  const down: DesktopInput = { kind: 'button', down: true, button: 0, x: 0.4, y: 0.5 };
  const horizontal: DesktopInput = { kind: 'scroll', dx: -8, dy: 0 };
  jobs.push(
    bridge.inject([move(0.1), scroll(4)]),
    bridge.inject([move(0.2), scroll(5)]),
    bridge.inject([{ kind: 'move', x: 0.2, y: 0.9 }, scroll(6)]),
    bridge.inject([move(0.4), down]),
    bridge.inject([move(0.4), scroll(1500)]),
    bridge.inject([move(0.4), scroll(800)]),
    bridge.inject([move(0.4), horizontal]),
    bridge.inject([move(0.4), scroll(-1)], 'b'),
  );
  await vi.runAllTimersAsync();
  expect((await Promise.all(jobs)).every(Boolean)).toBe(true);
  expect(writes.slice(1).map(write => write.events)).toEqual([
    [{ kind: 'move', x: 100, y: 500 }, scroll(4)],
    [{ kind: 'move', x: 200, y: 500 }, scroll(5)],
    [{ kind: 'move', x: 200, y: 900 }, scroll(6)],
    [{ kind: 'move', x: 400, y: 500 }, { ...down, x: 400, y: 500 }],
    [{ kind: 'move', x: 400, y: 500 }, scroll(1500), scroll(800), horizontal],
    [{ kind: 'move', x: 1401, y: 500 }, scroll(-1)],
  ]);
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
