// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubagentRun, SubagentRunsListResponse } from '@cindy/maker-shared/subagent-workspace';

import { useSubagentRunStatusIndex, useSubagentRunStatusSnapshot } from '../useSubagentRunStatusIndex';

type ChangeListener = (
  payload: { sessionId: string; runId: string | null },
  stamp?: unknown,
) => void;

function run(partial: Partial<SubagentRun> & Pick<SubagentRun, 'id' | 'status'>): SubagentRun {
  return {
    parentSessionId: 's1',
    provider: 'claude-code',
    logicalAgentId: partial.id,
    identityAliases: [],
    providerRunIds: [],
    capabilities: {} as SubagentRun['capabilities'],
    startedAt: 1,
    updatedAt: 1,
    ...partial,
  };
}

function installApi(pages: Record<string, SubagentRunsListResponse>) {
  const listeners = new Set<ChangeListener>();
  const list = vi.fn(
    async (input: { sessionId: string; cursor?: string }) =>
      pages[`${input.sessionId}:${input.cursor ?? ''}`] ?? { supported: true, runs: [] },
  );
  const api = {
    list,
    onChanged: vi.fn((listener: ChangeListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    localDb: { subagentRuns: api },
  };
  return { list, listeners };
}

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('useSubagentRunStatusIndex', () => {
  it('distinguishes verified empty results from loading, failed or unsupported reads across sessions', async () => {
    const { list, listeners } = installApi({ 's2:': { supported: false, runs: [] } });
    const { result, rerender } = renderHook(
      (sessionId: string) => useSubagentRunStatusSnapshot({ sessionId }),
      { initialProps: 's1' },
    );
    expect(result.current.complete).toBe(false);
    await waitFor(() => expect(result.current.complete).toBe(true));
    expect(result.current.index.size).toBe(0);
    list.mockRejectedValueOnce(new Error('db busy'));
    act(() => {
      for (const listener of listeners) listener({ sessionId: 's1', runId: null });
    });
    expect(result.current.complete).toBe(false);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(result.current.complete).toBe(false);
    rerender('s2');
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(result.current.complete).toBe(false);
    rerender('s1');
    expect(result.current.complete).toBe(false);
    await waitFor(() => expect(result.current.complete).toBe(true));
  });

  it('keeps known statuses but does not infer missing runs at the page limit', async () => {
    const page = { supported: true, runs: [run({ id: 'r1', status: 'running' })], nextCursor: 'more' };
    installApi({ 's1:': page, 's1:more': page });
    const { result } = renderHook(() => useSubagentRunStatusSnapshot({ sessionId: 's1' }));
    await waitFor(() => expect(result.current.index.get('r1')).toBe('running'));
    expect(result.current.complete).toBe(false);
  });

  it('reads every page and indexes runs by their parent tool-use id', async () => {
    installApi({
      's1:': {
        supported: true,
        runs: [run({ id: 'r1', parentToolUseId: 'toolu_1', status: 'running' })],
        nextCursor: 'c2',
      },
      's1:c2': {
        supported: true,
        runs: [run({ id: 'r2', parentToolUseId: 'toolu_2', status: 'failed' })],
      },
    });
    const { result } = renderHook(() => useSubagentRunStatusIndex({ sessionId: 's1' }));
    await waitFor(() => expect(result.current.get('toolu_2')).toBe('failed'));
    expect(result.current.get('toolu_1')).toBe('running');
  });

  it('re-reads on a change push for its own task only', async () => {
    const pages: Record<string, SubagentRunsListResponse> = {
      's1:': {
        supported: true,
        runs: [run({ id: 'r1', parentToolUseId: 'toolu_1', status: 'running' })],
      },
    };
    const { list, listeners } = installApi(pages);
    const { result } = renderHook(() => useSubagentRunStatusIndex({ sessionId: 's1' }));
    await waitFor(() => expect(result.current.get('toolu_1')).toBe('running'));

    pages['s1:'] = {
      supported: true,
      runs: [run({ id: 'r1', parentToolUseId: 'toolu_1', status: 'completed', updatedAt: 2 })],
    };
    const callsBefore = list.mock.calls.length;
    act(() => {
      for (const listener of listeners) listener({ sessionId: 'other', runId: null });
    });
    act(() => {
      for (const listener of listeners) listener({ sessionId: 's1', runId: 'r1' });
    });
    await waitFor(() => expect(result.current.get('toolu_1')).toBe('completed'));
    expect(list.mock.calls.length).toBe(callsBefore + 1);
  });

  it('falls back to the live status when a later refresh fails', async () => {
    const { list, listeners } = installApi({
      's1:': {
        supported: true,
        runs: [run({ id: 'r1', parentToolUseId: 'toolu_1', status: 'completed' })],
      },
    });
    const { result } = renderHook(() => useSubagentRunStatusIndex({ sessionId: 's1' }));
    await waitFor(() => expect(result.current.get('toolu_1')).toBe('completed'));

    list.mockRejectedValueOnce(new Error('db busy'));
    act(() => {
      for (const listener of listeners) listener({ sessionId: 's1', runId: 'r1' });
    });
    await waitFor(() => expect(result.current.size).toBe(0));
  });

  it('does not read this machine for a device-link task', () => {
    const { list } = installApi({});
    const { result } = renderHook(() =>
      useSubagentRunStatusIndex({ sessionId: 's1', deviceId: 'device-2' }),
    );
    expect(list).not.toHaveBeenCalled();
    expect(result.current.size).toBe(0);
  });

  it('never shows the previous task while the next task is still loading', async () => {
    installApi({
      's1:': {
        supported: true,
        runs: [run({ id: 'r1', parentToolUseId: 'toolu_1', status: 'running' })],
      },
    });
    const { result, rerender } = renderHook(
      ({ sessionId }) => useSubagentRunStatusIndex({ sessionId }),
      { initialProps: { sessionId: 's1' } },
    );
    await waitFor(() => expect(result.current.get('toolu_1')).toBe('running'));
    rerender({ sessionId: 's2' });
    expect(result.current.get('toolu_1')).toBeUndefined();
    await waitFor(() => expect(result.current.size).toBe(0));
  });
});
