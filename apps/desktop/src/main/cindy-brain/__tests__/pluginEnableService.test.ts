import { PluginRetirement } from '../pluginRetirement.js';
import { describe, expect, it, vi } from 'vitest';
import { setPluginEnabled, type PluginEnableServicePorts } from '../pluginEnableService';
import type { InstalledGhost } from '../../../shared/ghost';

describe('plugin enable commit boundary', () => {
  it('queues re-enable behind disable cleanup and starts only after admission is released', async () => {
    const ghost = { manifest: { id: 'toggle' }, dir: '/plugins/toggle', enabled: true,
      approval: { state: 'approved', revision: 'r1' } } as InstalledGhost;
    let finish!: () => void, entered!: () => void;
    const cleanup = new Promise<void>(resolve => { finish = resolve; });
    const disabling = new Promise<void>(resolve => { entered = resolve; });
    const gate = new PluginRetirement({ identity: () => ({ owner: 'owner', revision: 'r1' }), invalidate() {}, revoke: async () => {} });
    gate.admit('toggle');
    let releaseAdmission: (() => void) | undefined;
    const ports: PluginEnableServicePorts = {
      find: () => ghost, requireAvailable() {}, notFound: message => { throw new Error(message); },
      acquire: () => () => releaseAdmission?.(),
      stop: async id => { releaseAdmission = gate.holdAdmission(id); await gate.retire(id); },
      persist: vi.fn(async (_id, enabled) => { ghost.enabled = enabled; }),
      start: vi.fn(id => { expect(gate.admit(id)).toBeNull(); }),
      didChange: async (_id, enabled) => { if (!enabled) { entered(); await cleanup; } },
    };
    const off = setPluginEnabled(ports, 'toggle', false);
    await disabling;
    const on = setPluginEnabled(ports, 'toggle', true);
    const result = Promise.allSettled([off, on]);
    await Promise.resolve(); await Promise.resolve();
    const startsBeforeCleanup = (ports.start as ReturnType<typeof vi.fn>).mock.calls.length;
    finish();
    expect(await result).toEqual([{ status: 'fulfilled', value: { ok: true } }, { status: 'fulfilled', value: { ok: true } }]);
    expect(startsBeforeCleanup).toBe(0);
    expect(ports.start).toHaveBeenCalledOnce();
    expect(ghost.enabled).toBe(true);
  });

  it.each([true, false])('finishes effects after persisting enabled=%s despite caller cancellation', async enabled => {
    let canceled = false;
    const release = vi.fn();
    const ports: PluginEnableServicePorts = {
      find: () => ({ manifest: { id: 'audit' }, dir: '/plugins/audit' }) as InstalledGhost,
      requireAvailable: vi.fn(), notFound: message => { throw new Error(message); },
      acquire: () => release, stop: vi.fn(async () => undefined),
      persist: vi.fn(async () => { canceled = true; }),
      start: vi.fn(), didChange: vi.fn(async () => undefined),
    };
    const assertCurrent = () => { if (canceled) throw new Error('caller canceled'); };
    await expect(setPluginEnabled(ports, 'audit', enabled, undefined, assertCurrent)).resolves.toEqual({ ok: true });
    expect(ports.start).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(ports.didChange).toHaveBeenCalledWith('audit', enabled);
    expect(release).toHaveBeenCalledOnce();
    await expect(setPluginEnabled(ports, 'audit', enabled, undefined, assertCurrent)).rejects.toThrow('caller canceled');
    expect(ports.persist).toHaveBeenCalledOnce();
  });
});
