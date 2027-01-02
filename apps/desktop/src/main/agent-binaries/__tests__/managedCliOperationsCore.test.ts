import { describe, expect, it, vi } from 'vitest';

import { createManagedCliOperations } from '../managedCliOperationsCore.js';

describe.each(['claude-code', 'codex'] as const)('managed CLI operations for %s', (kind) => {
  const other = kind === 'codex' ? 'claude-code' : 'codex';

  it('lets a later caller join the running install and share its success', async () => {
    const operations = createManagedCliOperations<string>();
    const completion = Promise.withResolvers<string>();
    const work = vi.fn(() => completion.promise);

    const started = operations.run(kind, 'install', work);
    const joined = operations.runningInstall(kind);
    expect(joined).toBeDefined();
    expect(operations.isBusy(kind)).toBe(true);
    expect(operations.runningInstall(other)).toBeUndefined();
    expect(operations.isBusy(other)).toBe(false);

    completion.resolve('installed');
    await expect(Promise.all([started, joined])).resolves.toEqual(['installed', 'installed']);
    expect(work).toHaveBeenCalledOnce();
    expect(operations.isBusy(kind)).toBe(false);
    expect(operations.runningInstall(kind)).toBeUndefined();
  });

  it('shares an install failure and allows a retry afterwards', async () => {
    const operations = createManagedCliOperations<string>();
    const completion = Promise.withResolvers<string>();
    const started = operations.run(kind, 'install', () => completion.promise);
    const joined = operations.runningInstall(kind);
    const outcomes = Promise.allSettled([started, joined]);

    completion.reject(new Error('download failed'));
    expect((await outcomes).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(operations.isBusy(kind)).toBe(false);
    await expect(operations.run(kind, 'install', async () => 'installed')).resolves.toBe('installed');
  });

  it('does not report a running uninstall as an install', async () => {
    const operations = createManagedCliOperations<string>();
    const completion = Promise.withResolvers<string>();
    const started = operations.run(kind, 'uninstall', () => completion.promise);

    expect(operations.isBusy(kind)).toBe(true);
    expect(operations.runningInstall(kind)).toBeUndefined();
    completion.resolve('removed');
    await started;
  });
});
