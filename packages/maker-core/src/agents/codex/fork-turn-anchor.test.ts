import { describe, expect, it, vi } from 'vitest';
import { listCodexTerminalTurnIds, listCodexTerminalTurns, resolveForkTurnAnchor } from './fork-turn-anchor.js';

describe('resolveForkTurnAnchor', () => {
  it('rejects a missing event timestamp before querying native history', async () => {
    const request = vi.fn();
    await expect(resolveForkTurnAnchor(request, 'source')).rejects.toThrow('unambiguous native anchor');
    expect(request).not.toHaveBeenCalled();
  });

  it('uses event time when a hidden failed retry remains in native history', async () => {
    const request = vi.fn().mockResolvedValue({ data: [
      { id: 'visible-retry-2', status: 'failed', startedAt: 400 },
      { id: 'visible-retry-1', status: 'failed', startedAt: 300 },
      { id: 'hidden-retry', status: 'failed', startedAt: 200 },
      { id: 'requested-turn', status: 'interrupted', startedAt: 100 },
    ], nextCursor: null });
    await expect(resolveForkTurnAnchor(request, 'source', 110_123)).resolves.toBe('requested-turn');
  });

  it('does not include a hidden later retry even when the UI reports no tail turns', async () => {
    const request = vi.fn().mockResolvedValue({ data: [
      { id: 'hidden-retry', status: 'failed', startedAt: 200 },
      { id: 'requested-turn', status: 'interrupted', startedAt: 100 },
    ], nextCursor: null });
    await expect(resolveForkTurnAnchor(request, 'source', 110_123)).resolves.toBe('requested-turn');
  });

  it.each([undefined, null, 110])('refuses missing or same-second ambiguous native timestamps (%s)', async (startedAt) => {
    const request = vi.fn().mockResolvedValue({
      data: [{ id: 'uncertain', status: 'failed', startedAt }], nextCursor: null,
    });
    await expect(resolveForkTurnAnchor(request, 'source', 110_123)).rejects.toThrow();
  });

  it('finds a failed boundary across metadata pages without loading message bodies', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ data: [{ id: 'retry-2', status: 'failed', startedAt: 300 }], nextCursor: 'page-2' })
      .mockResolvedValueOnce({ data: [
        { id: 'retry-1', status: 'failed', startedAt: 200 }, { id: 'boundary', status: 'interrupted', startedAt: 100 },
      ], nextCursor: null });
    await expect(resolveForkTurnAnchor(request, 'source', 110_123)).resolves.toBe('boundary');
    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      { threadId: 'source', limit: 100, sortDirection: 'desc', itemsView: 'notLoaded' },
      { threadId: 'source', cursor: 'page-2', limit: 100, sortDirection: 'desc', itemsView: 'notLoaded' },
    ]);
  });

  it.each([
    { data: [], nextCursor: null },
    { data: [{ id: 'live', status: 'inProgress' }], nextCursor: null },
    { data: [{ id: 'only-turn', status: 'completed' }], nextCursor: null },
  ])('rejects a boundary it cannot establish: %j', async (page) => {
    await expect(resolveForkTurnAnchor(vi.fn().mockResolvedValue(page), 'source', 110_123)).rejects.toThrow();
  });

  it('rejects repeated pages instead of selecting a duplicate turn or looping', async () => {
    const request = vi.fn().mockResolvedValue({
      data: [{ id: 'repeated', status: 'completed', startedAt: 200 }], nextCursor: 'same',
    });
    await expect(resolveForkTurnAnchor(request, 'source', 110_123)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe('listCodexTerminalTurnIds', () => {
  it('lists terminal completed, failed, and interrupted turns oldest-first across pages', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({
        data: [
          { id: 'turn-3', status: 'completed', startedAt: 300 },
          { id: 'turn-2', status: 'interrupted', startedAt: 200 },
        ],
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({
        data: [{ id: 'turn-1', status: 'failed', startedAt: 100 }],
        nextCursor: null,
      });

    await expect(listCodexTerminalTurnIds(request, 'thread-1')).resolves.toEqual([
      'turn-1',
      'turn-2',
      'turn-3',
    ]);
    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      { threadId: 'thread-1', limit: 100, sortDirection: 'desc', itemsView: 'notLoaded' },
      { threadId: 'thread-1', cursor: 'page-2', limit: 100, sortDirection: 'desc', itemsView: 'notLoaded' },
    ]);
  });

  it('preserves startedAt timestamps oldest-first in listCodexTerminalTurns', async () => {
    const request = vi.fn().mockResolvedValue({
      data: [
        { id: 'turn-2', status: 'completed', startedAt: 200 },
        { id: 'turn-1', status: 'failed', startedAt: 100 },
      ],
      nextCursor: null,
    });
    await expect(listCodexTerminalTurns(request, 'thread-1')).resolves.toEqual([
      { id: 'turn-1', startedAt: 100 },
      { id: 'turn-2', startedAt: 200 },
    ]);
  });

  it('rejects in-progress turns, duplicate turns, or non-converging cursors', async () => {
    await expect(
      listCodexTerminalTurnIds(
        vi.fn().mockResolvedValue({ data: [{ id: 'live', status: 'inProgress' }], nextCursor: null }),
        'thread-1',
      ),
    ).rejects.toThrow('stable terminal turn history');

    await expect(
      listCodexTerminalTurnIds(
        vi.fn().mockResolvedValue({ data: [{ id: 'turn-1', status: 'failed' }], nextCursor: 'loop' }),
        'thread-1',
      ),
    ).rejects.toThrow();
  });
});
