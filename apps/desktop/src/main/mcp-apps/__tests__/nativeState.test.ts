import { expect, it, vi } from 'vitest';
import { NativePluginUiState } from '../nativeState.js';

function fixture(badge = false) {
  let owner = 'owner';
  let authority: object | undefined = {};
  const send = vi.fn();
  const demand = vi.fn();
  const state = new NativePluginUiState({ owner: () => owner, authority: () => authority, isSessionBadge: () => badge, send, demand });
  return { state, send, demand, revoke: () => { authority = undefined; }, changeOwner: () => { owner = 'next'; } };
}
const interest = { instanceId: 'plugin', id: 'progress', sessionId: 'task-a' };

it('scopes badge updates to one session and accepts only bounded native display state', () => {
  const { state } = fixture(true);
  const other = { ...interest, sessionId: 'task-b' };
  state.subscribe('window', 'one', [interest, other, { ...interest, sessionId: null }, { ...other, clientId: 'message' }]);
  expect(state.consumers('plugin')).toHaveLength(2);
  const valid = { title: 'Cache', tone: 'warning' as const, expiresAt: 1234 };
  expect(state.publish('plugin', 'progress', undefined, () => valid)).toBe(false);
  const target = { sessionId: interest.sessionId };
  expect(state.publish('plugin', 'progress', target, () => ({ ...valid, html: '<div>' }))).toBe(true);
  expect(state.snapshot('window', interest)).toEqual(valid);
  expect(state.snapshot('window', other)).toBeUndefined();
  for (const invalid of [{ value: '1234567890123' }, { value: 'a\nb' }, { expiresAt: NaN }, { tone: 'red' }, { items: [] }]) {
    expect(() => state.publish('plugin', 'progress', target, () => invalid as never)).toThrow('MCP_APP_INVALID_CONTROL_STATE');
  }
});

it('publishes actual item lists and exposes them only to the current subscribed caller', async () => {
  const f = fixture();
  f.state.subscribe('window-a', 'one', [interest]);
  const items = Array.from({ length: 12 }, (_, index) => ({ id: `item-${index}`, title: `Action ${index}`,
    ...(index === 0 ? { icon: 'sparkles', tool: 'forged', view: 'forged' } : {}) }));
  f.state.publish('plugin', 'progress', { sessionId: 'task-a' }, () => ({ visible: true, items }));
  await Promise.resolve();
  const snapshot = f.state.snapshot('window-a', interest)!;
  expect(snapshot.items).toHaveLength(12);
  expect(snapshot.items?.[0]).toEqual({ id: 'item-0', title: 'Action 0', icon: 'sparkles' });
  expect(f.state.snapshot('window-b', interest)).toBeUndefined();
  expect(f.state.snapshot('window-a', { ...interest, sessionId: 'task-b' })).toBeUndefined();
  expect(() => f.state.publish('plugin', 'progress', undefined, () => ({ items: [items[0], items[0]] })))
    .toThrow('MCP_APP_INVALID_CONTROL_STATE');
  f.revoke();
  expect(f.state.snapshot('window-a', interest)).toBeUndefined();
});

it('does no projection or delivery with no consumers, including after the last release', async () => {
  const f = fixture(), build = vi.fn(() => ({ title: 'Ready' }));
  for (let i = 0; i < 1000; i++) f.state.publish('plugin', 'progress', undefined, build);
  expect(build).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
  f.state.subscribe('window-a', 'one', [interest]);
  f.state.release('window-a');
  for (let i = 0; i < 1000; i++) f.state.publish('plugin', 'progress', undefined, build);
  await Promise.resolve();
  expect(build).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
  expect(f.state.consumers('plugin')).toBeUndefined();
});

it('shares source demand, sends one latest snapshot per window, and targets updates precisely', async () => {
  const f = fixture();
  f.state.subscribe('window-a', 'one', [interest]);
  f.state.subscribe('window-b', 'two', [interest]);
  expect(f.demand).toHaveBeenCalledTimes(1);
  f.state.subscribe('window-c', 'three', [{ ...interest, sessionId: 'task-b' }]);
  const build = vi.fn(() => ({ title: 'Working' }));
  for (let i = 0; i < 100; i++) f.state.publish('plugin', 'progress', { sessionId: 'task-a' }, build);
  await Promise.resolve();
  expect(build).toHaveBeenCalledTimes(100);
  expect(f.send.mock.calls.map(call => call[0])).toEqual(['window-a', 'window-b']);
  expect(f.send.mock.calls[0][2]).toHaveLength(1);
  const snapshot = f.state.subscribe('window-d', 'four', [interest]);
  expect(snapshot[0].state).toEqual({ title: 'Working' });
});

it('drops queued updates from revoked authority, replaced subscriptions, and old owners', async () => {
  for (const boundary of ['authority', 'subscription', 'owner'] as const) {
    const f = fixture(); f.state.subscribe('window-a', 'one', [interest]);
    f.state.publish('plugin', 'progress', undefined, () => ({ title: 'Old' }));
    if (boundary === 'authority') f.revoke();
    if (boundary === 'subscription') { f.state.release('window-a'); f.state.subscribe('window-a', 'two', [interest]); }
    if (boundary === 'owner') f.changeOwner();
    await Promise.resolve();
    expect(f.send).not.toHaveBeenCalled();
  }
});

it('keeps an unchanged consumer snapshot across atomic replacement and discards old-owner state', async () => {
  const f = fixture();
  f.state.subscribe('window-a', 'one', [interest]);
  f.state.publish('plugin', 'progress', undefined, () => ({ title: 'Current' }));
  await Promise.resolve();
  expect(f.state.subscribe('window-a', 'two', [interest])[0]?.state).toEqual({ title: 'Current' });
  expect(f.demand).toHaveBeenCalledTimes(1);
  f.changeOwner();
  expect(f.state.subscribe('window-b', 'three', [interest])).toEqual([]);
  f.revoke();
  expect(f.state.consumers('plugin')).toBeUndefined();
});
