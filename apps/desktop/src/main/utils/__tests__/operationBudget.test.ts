import { describe, expect, it, vi } from 'vitest';
import { assertGitDirectoryReady, ensureGitDirectoryReady, quarantineGitDirectory } from '../operationBudget';

describe('Git directory quarantine', () => {
  it('blocks synchronous checkout callers before they acquire a lease when cleanup is unconfirmed', () => {
    const dir = '/unconfirmed-checkout';
    quarantineGitDirectory(dir);
    expect(() => assertGitDirectoryReady(dir)).toThrow('cleanup unconfirmed');
  });

  it('keeps a new quarantine when a concurrent check finishes against an older probe set', async () => {
    const dir = '/renewed-quarantine';
    let recovered = false;
    const cleanup = vi.fn<() => boolean | Promise<boolean>>()
      .mockReturnValueOnce(true)
      .mockImplementationOnce(async () => {
        await Promise.resolve();
        quarantineGitDirectory(dir, () => recovered);
        return true;
      });
    quarantineGitDirectory(dir, cleanup);
    const first = ensureGitDirectoryReady(dir);
    const second = ensureGitDirectoryReady(dir);
    try {
      await first;
      await expect(second).rejects.toThrow('cleanup unconfirmed');
      await expect(ensureGitDirectoryReady(dir)).rejects.toThrow('cleanup unconfirmed');
    } finally {
      recovered = true;
      await ensureGitDirectoryReady(dir);
    }
  });
});
