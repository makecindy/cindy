import { expect, it, vi } from 'vitest';
import { PluginSurfaceRegistry } from '../pluginSurfaceRegistry.desktop.js';

it('holds freeze and slot exclusion until a closing reservation is finished', async () => {
  vi.useFakeTimers();
  try {
    const registry = new PluginSurfaceRegistry();
    const creating = registry.reserve(vi.fn())!;
    expect(creating.state()).toBe('creating');
    expect(creating.reserveSlot('notes', 'task:one')).toBe(true);
    expect(registry.tryFreeze()).toBeNull();
    expect(creating.markReady()).toBe(true);
    expect(creating.state()).toBe('ready');
    expect(registry.tryFreeze()).toBeNull();
    expect(creating.beginClose()).toBe(true);
    expect(creating.beginClose()).toBe(false);
    expect(creating.markReady()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    const next = registry.reserve(vi.fn())!;
    expect(next.reserveSlot('notes', 'task:one')).toBe(false);
    expect(registry.tryFreeze()).toBeNull();
    creating.finish();
    expect(next.reserveSlot('notes', 'task:one')).toBe(true);
    creating.finish();
    const another = registry.reserve(vi.fn())!;
    expect(another.reserveSlot('notes', 'task:one')).toBe(false);
    next.finish();
    another.finish();

    const release = registry.tryFreeze()!;
    expect(registry.reserve(vi.fn())).toBeNull();
    release();
    const laterFreeze = registry.tryFreeze()!;
    release();
    expect(registry.reserve(vi.fn())).toBeNull();
    laterFreeze();
    expect(registry.reserve(vi.fn())).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('rechecks only live reservations even when one finishes during revalidation', () => {
  const registry = new PluginSurfaceRegistry();
  const first = vi.fn(() => reservation.finish());
  const second = vi.fn();
  const reservation = registry.reserve(first)!;
  registry.reserve(second);
  registry.revalidate();
  registry.revalidate();
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledTimes(2);
});
