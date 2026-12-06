import { describe, expect, it, vi } from 'vitest';
import { runHostSkillhubUninstallRequest } from '../nativeTrash';

// A legacy cleanup retry that needs a fresh confirmation must report the fresh
// uninstall's real outcome. Failure it catches: a cancel, a restored trash failure
// or a new cleanup receipt shown as "cleanup complete" without a refresh.
describe('runHostSkillhubUninstallRequest', () => {
  it.each([
    ['a clean removal', { success: true }, true],
    ['a removal that left new cleanup', { success: true, cleanupToken: 'next-receipt' }, false],
    ['a cancelled confirmation', { success: false, errorCode: 'CANCELLED', message: '' }, false],
    ['a trash failure that restored the Skill', { success: false }, false],
  ])('reports %s and refreshes the renderer', async (_case, result, complete) => {
    const uninstall = vi.fn(async () => result);
    const notify = vi.fn();
    const invoke = vi.fn(async () => ({ complete: true, source: '/skills/example' }));
    await expect(runHostSkillhubUninstallRequest({ kind: 'retry', invoke }, uninstall, notify)).resolves.toEqual({ complete });
    expect(uninstall).toHaveBeenCalledWith({ absolutePath: '/skills/example' });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('refreshes the renderer when the fresh uninstall throws', async () => {
    const notify = vi.fn();
    const failure = new Error('[OWNER_CHANGED] Skill uninstall account changed');
    const invoke = async () => ({ complete: true, source: '/skills/example' });
    await expect(runHostSkillhubUninstallRequest({ kind: 'retry', invoke }, async () => { throw failure; }, notify)).rejects.toBe(failure);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('refreshes once after a direct uninstall rejects without replacing the error', async () => {
    const raw = { absolutePath: '/skills/example' };
    const failure = new Error('Host did not confirm settlement');
    const uninstall = vi.fn(async () => { throw failure; });
    const notify = vi.fn();
    await expect(runHostSkillhubUninstallRequest({ kind: 'uninstall', raw }, uninstall, notify)).rejects.toBe(failure);
    expect(uninstall).toHaveBeenCalledExactlyOnceWith(raw);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('refreshes once when Host rejects the cleanup retry without starting a native uninstall', async () => {
    const failure = new Error('Host did not confirm cleanup');
    const invoke = async () => { throw failure; };
    const uninstall = vi.fn();
    const notify = vi.fn();
    await expect(runHostSkillhubUninstallRequest({ kind: 'retry', invoke }, uninstall, notify)).rejects.toBe(failure);
    expect(uninstall).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
