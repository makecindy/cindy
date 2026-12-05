import { describe, expect, it, vi } from 'vitest';
import { continueNativeSkillCleanupRetry } from '../nativeTrash';

// A legacy cleanup retry that needs a fresh confirmation must report the fresh
// uninstall's real outcome. Failure it catches: a cancel, a restored trash failure
// or a new cleanup receipt shown as "cleanup complete" without a refresh.
describe('continueNativeSkillCleanupRetry', () => {
  it.each([
    ['a clean removal', { success: true }, true],
    ['a removal that left new cleanup', { success: true, cleanupToken: 'next-receipt' }, false],
    ['a cancelled confirmation', { success: false, errorCode: 'CANCELLED', message: '' }, false],
    ['a trash failure that restored the Skill', { success: false }, false],
  ])('reports %s and refreshes the renderer', async (_case, result, complete) => {
    const uninstall = vi.fn(async () => result);
    const notify = vi.fn();
    await expect(continueNativeSkillCleanupRetry('/skills/example', uninstall, notify)).resolves.toEqual({ complete });
    expect(uninstall).toHaveBeenCalledWith({ absolutePath: '/skills/example' });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('refreshes the renderer when the fresh uninstall throws', async () => {
    const notify = vi.fn();
    const failure = new Error('[OWNER_CHANGED] Skill uninstall account changed');
    await expect(continueNativeSkillCleanupRetry('/skills/example', async () => { throw failure; }, notify)).rejects.toBe(failure);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
