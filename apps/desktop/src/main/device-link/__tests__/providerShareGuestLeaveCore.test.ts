import { expect, it, vi } from 'vitest';

import { ProviderShareGuestLeaves } from '../providerShareGuestLeaveCore.js';

it('blocks only new trust for the departing share and preferences file', async () => {
  const leaves = new ProviderShareGuestLeaves();
  const done = Promise.withResolvers<void>();
  const save = vi.fn(async () => {});
  const leaving = leaves.run('account-a', 'share-1', () => done.promise);

  await leaves.setConsent('account-a', 'share-1', true, save);
  expect(save).not.toHaveBeenCalled();
  await leaves.setConsent('account-a', 'share-1', false, save);
  await leaves.setConsent('account-a', 'share-2', true, save);
  await leaves.setConsent('account-b', 'share-1', true, save);
  expect(save).toHaveBeenCalledTimes(3);

  done.resolve();
  await leaving;
  await leaves.setConsent('account-a', 'share-1', true, save);
  expect(save).toHaveBeenCalledTimes(4);
});

it('keeps the other leave active after a failure and releases the final one on failure', async () => {
  const leaves = new ProviderShareGuestLeaves();
  const done = Promise.withResolvers<void>();
  const save = vi.fn(async () => {});
  const first = leaves.run(null, 'share-1', () => done.promise);
  const error = new Error('leave failed');
  await expect(leaves.run(null, 'share-1', () => { throw error; })).rejects.toBe(error);
  await leaves.setConsent(null, 'share-1', true, save);
  expect(save).not.toHaveBeenCalled();

  done.reject(error);
  await expect(first).rejects.toBe(error);
  await leaves.setConsent(null, 'share-1', true, save);
  expect(save).toHaveBeenCalledOnce();
});
