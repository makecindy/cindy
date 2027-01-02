import { describe, expect, it, vi } from 'vitest';
import { setPluginEnabled, type PluginEnableServicePorts } from '../pluginEnableService';
import type { InstalledGhost } from '../../../shared/ghost';

describe('plugin enable commit boundary', () => {
  it.each([true, false])('finishes effects after persisting enabled=%s despite caller cancellation', async enabled => {
    let canceled = false;
    const release = vi.fn();
    const ports: PluginEnableServicePorts = {
      find: () => ({ manifest: { id: 'audit' }, dir: '/plugins/audit' }) as InstalledGhost,
      requireAvailable: vi.fn(), notFound: message => { throw new Error(message); },
      acquire: () => release, stop: vi.fn(async () => undefined),
      persist: vi.fn(async () => { canceled = true; }),
      start: vi.fn(), didChange: vi.fn(async () => undefined), assertRestartNotRequired: vi.fn(),
    };
    const assertCurrent = () => { if (canceled) throw new Error('caller canceled'); };
    await expect(setPluginEnabled(ports, 'audit', enabled, undefined, assertCurrent)).resolves.toEqual({ ok: true });
    expect(ports.start).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(ports.didChange).toHaveBeenCalledWith('audit', enabled);
    expect(release).toHaveBeenCalledOnce();
    await expect(setPluginEnabled(ports, 'audit', enabled, undefined, assertCurrent)).rejects.toThrow('caller canceled');
    expect(ports.persist).toHaveBeenCalledOnce();
  });

  const restartPorts = (stopFailure?: Error) => {
    let failed = false;
    const ports: PluginEnableServicePorts = {
      find: () => ({ manifest: { id: 'audit' }, dir: '/plugins/audit', enabled: true }) as InstalledGhost,
      requireAvailable: vi.fn(), notFound: message => { throw new Error(message); },
      acquire: () => () => undefined,
      stop: vi.fn(async () => {
        if (!stopFailure) return;
        failed = true;
        throw stopFailure;
      }),
      persist: vi.fn(async () => undefined),
      start: vi.fn(), didChange: vi.fn(async () => undefined),
      assertRestartNotRequired: vi.fn((_id: string, cause?: unknown) => {
        if (failed) throw Object.assign(new Error('[GHOST_RESTART_REQUIRED] restart', { cause }), { code: 'GHOST_RESTART_REQUIRED' });
      }),
    };
    return ports;
  };

  it('reports a required restart instead of the shutdown error when disabling cannot stop the plugin', async () => {
    const stuck = new Error('worker did not exit');
    const ports = restartPorts(stuck);
    await expect(setPluginEnabled(ports, 'audit', false)).rejects.toMatchObject({ code: 'GHOST_RESTART_REQUIRED', cause: stuck });
    expect(ports.persist).not.toHaveBeenCalled();
    expect(ports.didChange).not.toHaveBeenCalled();
  });

  it.each([true, false])('refuses enabled=%s before touching a plugin that still needs a restart', async enabled => {
    const ports = restartPorts(new Error('worker did not exit'));
    await expect(setPluginEnabled(ports, 'audit', false)).rejects.toMatchObject({ code: 'GHOST_RESTART_REQUIRED' });
    vi.mocked(ports.stop).mockClear();
    await expect(setPluginEnabled(ports, 'audit', enabled)).rejects.toMatchObject({ code: 'GHOST_RESTART_REQUIRED' });
    expect(ports.stop).not.toHaveBeenCalled();
    expect(ports.persist).not.toHaveBeenCalled();
  });
});
