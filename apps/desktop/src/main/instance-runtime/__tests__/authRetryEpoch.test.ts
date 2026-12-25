import { expect, it } from 'vitest';
import { managedAuthRetryEpoch } from '../authRetryEpoch.js';

it('keeps the retry of a commit that failed after moving the auth state on', () => {
  expect(managedAuthRetryEpoch(4, null, 4)).toBe(4);
  expect(managedAuthRetryEpoch(4, 4, 4)).toBe(4);
  expect(managedAuthRetryEpoch(4, 4, 5)).toBe(5);
  expect(managedAuthRetryEpoch(4, 5, 6)).toBe(4);
  expect(managedAuthRetryEpoch(4, 4, 7)).toBe(4);
});
