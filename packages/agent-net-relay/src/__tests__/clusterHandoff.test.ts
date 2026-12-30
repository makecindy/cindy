import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { createClusterHandoff, withinDeadline } from '../clusterHandoff.js';

afterEach(() => { vi.useRealTimers(); });

function setup(count: number, acknowledge = true, depart?: Parameters<typeof createClusterHandoff>[2]) {
  vi.useFakeTimers();
  const owned = new Set<string>();
  const closes: Array<{ network: string; at: number; code: number; reason: string }> = [];
  const start = Date.now();
  function session(network: string) {
    const ws = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      close(code: number, reason: string) {
        closes.push({ network, at: Date.now() - start, code, reason });
        if (acknowledge) ws.emit('close');
      },
    });
    return { ws, principal: { networkId: network } };
  }
  const sessions = new Map<string, ReturnType<typeof session>>();
  for (let n = 0; n < count; n++) sessions.set(String(n), session(String(n)));
  for (let n = 1; n < 64; n++) sessions.set('peer-' + n, session('1'));
  return { sessions, closes, owned, handoff: createClusterHandoff(sessions, id => owned.has(id), depart) };
}

it('moves a thousand networks in bounded batches and all 64 peers in one turn', () => {
  const { sessions, closes, handoff } = setup(1_000);
  handoff.move();
  expect(closes.length).toBeGreaterThan(0);
  expect(closes.length).toBeLessThan(50);
  expect(vi.getTimerCount()).toBeLessThanOrEqual(20);
  vi.advanceTimersByTime(400);
  expect(sessions.size).toBe(0);
  expect(closes).toHaveLength(1_063);
  expect(new Set(closes.map(c => c.at)).size).toBe(21);
  expect(closes.every(c => c.code === 1012 && c.reason === 'network moved')).toBe(true);
  const group = closes.filter(c => c.network === '1');
  expect(group).toHaveLength(64);
  expect(new Set(group.map(c => c.at))).toEqual(new Set([20]));
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels returned networks without delaying other batches and rechecks ownership at dispatch', () => {
  const { sessions, closes, owned, handoff } = setup(4);
  handoff.move();
  vi.advanceTimersByTime(10);
  owned.add('1');
  handoff.move();
  expect(vi.getTimerCount()).toBe(2);
  owned.add('3');
  vi.advanceTimersByTime(50);
  expect(closes.map(c => [c.network, c.at])).toEqual([['0', 0], ['2', 40]]);
  expect(sessions.size).toBe(65);
  expect(vi.getTimerCount()).toBe(0);
});

it('replaces a pending move with a staggered drain and clears the deadline on acknowledgement', async () => {
  const { closes, handoff } = setup(5);
  handoff.move();
  const drained = handoff.drain(100);
  await vi.advanceTimersByTimeAsync(100);
  await drained;
  expect(closes.filter(c => c.reason === 'network moved')).toHaveLength(1);
  const leaving = closes.filter(c => c.code === 1012 && c.reason === 'replica leaving');
  expect(leaving).toHaveLength(67);
  expect(new Set(leaving.map(c => c.at))).toEqual(new Set([0, 20, 40]));
  expect(new Set(leaving.filter(c => c.network === '1').map(c => c.at))).toEqual(new Set([0]));
  expect(vi.getTimerCount()).toBe(0);
});

it.each([[0, 1_000], [100, 100]])('bounds unacknowledged shutdown with drainMs=%i and detaches close listeners', async (drainMs, bound) => {
  const { sessions, closes, handoff } = setup(100, false);
  const sockets = [...sessions.values()].map(s => s.ws);
  const drained = handoff.drain(drainMs);
  await vi.advanceTimersByTimeAsync(bound);
  await drained;
  expect(closes).toHaveLength(163);
  expect(sockets.every(ws => ws.listenerCount('close') === 0)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('gives delayed networks only the remaining drain budget and keeps their revocation window visible', async () => {
  const budgets = new Map<string, number>();
  const { handoff, closes } = setup(3, true, (session, remaining, close) => {
    budgets.set(session.principal.networkId, remaining!);
    setTimeout(close, remaining! - 50);
  });
  const drained = handoff.drain(200);
  expect(handoff.isPending('1')).toBe(true);
  await vi.advanceTimersByTimeAsync(40);
  expect(handoff.isPending('1')).toBe(false);
  expect([...budgets]).toEqual([['0', 200], ['1', 180], ['2', 160]]);
  await vi.advanceTimersByTimeAsync(160);
  await drained;
  expect(closes).toHaveLength(66);
  expect(closes.every(c => c.at === 150 && c.code === 1012 && c.reason === 'replica leaving')).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('never closes a replacement when a delayed network move finishes', () => {
  const { handoff, sessions, closes } = setup(2, true, (_session, remaining, close) => {
    expect(remaining).toBeUndefined();
    setTimeout(close, 100);
  });
  handoff.move();
  const replacement = { ...sessions.get('0')! };
  sessions.set('0', replacement);
  vi.advanceTimersByTime(120);
  expect(sessions.get('0')).toBe(replacement);
  expect(closes).toHaveLength(64);
  expect(closes.every(c => c.network === '1' && c.at === 120)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('clears the leave timeout on early completion and bounds a stalled backend', async () => {
  vi.useFakeTimers();
  await withinDeadline(Promise.resolve(), 5_000);
  expect(vi.getTimerCount()).toBe(0);
  const leave = withinDeadline(new Promise(() => {}), 5_000);
  await vi.advanceTimersByTimeAsync(5_000);
  await leave;
  expect(vi.getTimerCount()).toBe(0);
});
