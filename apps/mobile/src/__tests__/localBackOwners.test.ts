import { expect, it } from 'vitest';
import { acquireLocalBack, localBackOwned } from '@/session/localBackOwners';

it('reports ownership from acquire until the holder releases it', () => {
  expect(localBackOwned()).toBe(false);
  const release = acquireLocalBack();
  expect(localBackOwned()).toBe(true);
  release();
  expect(localBackOwned()).toBe(false);
});

it('keeps ownership until every holder released, and a repeated release does not unlock another holder', () => {
  const first = acquireLocalBack();
  const second = acquireLocalBack();
  first();
  first();
  expect(localBackOwned()).toBe(true);
  const third = acquireLocalBack();
  second();
  expect(localBackOwned()).toBe(true);
  third();
  third();
  third();
  expect(localBackOwned()).toBe(false);
  const fourth = acquireLocalBack();
  expect(localBackOwned()).toBe(true);
  fourth();
  expect(localBackOwned()).toBe(false);
});
