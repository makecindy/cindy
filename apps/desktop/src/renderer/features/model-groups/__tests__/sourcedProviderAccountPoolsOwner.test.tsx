// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const ownerState = vi.hoisted(() => ({ current: { id: 'a' } as object }));

vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@/hooks/useLiveQuotaForeground', () => ({ useLiveQuotaForeground: (live: boolean) => live }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ownerState.current,
  isDataOwnerGenerationCurrent: (owner: object) => owner === ownerState.current,
}));

import { resetSharedQuotaReadsForTest, useProviderAccountPools } from '../providerAccountPools';

const pool = (identity: string) => ({ providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [{ id: 'default', identity }] });

beforeEach(() => {
  ownerState.current = { id: 'a' };
  resetSharedQuotaReadsForTest();
});

it('does not backfill a previous owner’s pool from a reused source after the owner changes', async () => {
  const command = vi.fn(async () => pool('first@example.com') as unknown);
  const source = { api: { command, onChanged: () => () => {} } } as unknown as Parameters<typeof useProviderAccountPools>[3];

  const first = renderHook(() => useProviderAccountPools(['anthropic'], null, true, source));
  await act(async () => { await Promise.resolve(); });
  expect(first.result.current.get('anthropic')?.accounts[0]?.identity).toBe('first@example.com');
  first.unmount();

  ownerState.current = { id: 'b' };
  command.mockImplementation(() => new Promise(() => {}));
  const second = renderHook(() => useProviderAccountPools(['anthropic'], null, true, source));
  expect(second.result.current.size).toBe(0);
});

it('still reuses the cached pool for the same owner and source', async () => {
  const command = vi.fn(async () => pool('first@example.com') as unknown);
  const source = { api: { command, onChanged: () => () => {} } } as unknown as Parameters<typeof useProviderAccountPools>[3];
  const first = renderHook(() => useProviderAccountPools(['anthropic'], null, true, source));
  await act(async () => { await Promise.resolve(); });
  first.unmount();

  command.mockImplementation(() => new Promise(() => {}));
  const second = renderHook(() => useProviderAccountPools(['anthropic'], null, true, source));
  expect(second.result.current.get('anthropic')?.accounts[0]?.identity).toBe('first@example.com');
});
