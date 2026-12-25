// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

const mocks = vi.hoisted(() => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {},
  });
  return {
    list: vi.fn(),
  };
});

vi.mock('@/lib/sessionService', () => ({
  list: mocks.list,
  create: vi.fn(),
}));

import { useCCSessions } from '@/hooks/useCCSessions';
import { emitRefresh } from '@/lib/sessionsBus';
import { sessionsStore } from '@/lib/sessionsStore';

function session(id: string, partial: Partial<Session> = {}): Session {
  return {
    id,
    title: `title-${id}`,
    status: 'active',
    updatedAt: '2026-12-20T00:00:00.000Z',
    totalCostUsd: 0,
    _count: { messages: 1 },
    ...partial,
  } as Session;
}

describe('sessionsStore hook filter retention across reset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.list.mockReset();
    sessionsStore.reset();
    dataOwnerTesting.reset();
    setDataOwnerGeneration('owner-1', 1);
  });

  afterEach(() => {
    cleanup();
    sessionsStore.reset();
    dataOwnerTesting.reset();
  });

  it('keeps a filter retained after store reset while mounted hooks remain', async () => {
    mocks.list.mockResolvedValueOnce([session('a', { title: 'owner-a' })]);
    const main = renderHook(() => useCCSessions({ includeArchived: 'active' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(main.result.current.sessions.map((row) => row.title)).toEqual(['owner-a']);

    mocks.list.mockResolvedValueOnce([session('b', { title: 'owner-b' })]);
    act(() => {
      sessionsStore.reset();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(main.result.current.sessions.map((row) => row.title)).toEqual(['owner-b']);

    const transient = renderHook(() => useCCSessions({ includeArchived: 'active' }));
    transient.unmount();

    mocks.list.mockResolvedValueOnce([session('b', { title: 'owner-b-updated' })]);
    await act(async () => {
      emitRefresh();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(main.result.current.sessions.map((row) => row.title)).toEqual(['owner-b-updated']);
    });
  });
});
