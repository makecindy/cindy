// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TerminalBridge, TerminalReplayPage } from '@/../shared/terminal-bridge';

import { openTerminalExternalLink, getXtermExit, setXtermExit, onXtermExit, restartXterm, attachXterm, receiveXtermData, receiveXtermExit, isCurrentXtermExit, recoverHostXterm, restoreHostXterm, detachXterm, getOrCreateXterm, suspendExitedXterm, disposeXterm, flushXtermWrites, createXtermWriteBatcher, XTERM_WRITE_HIGH_WATERMARK_CHARS, XTERM_WRITE_FALLBACK_DELAY_MS, XTERM_WRITE_RAF_FALLBACK_DELAY_MS, __resetPoolForTesting } from '../xtermPool';

import { markPtyDetached } from '../xtermEntries';

const { warn } = vi.hoisted(() => ({
  warn: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn }),
}));

describe('openTerminalExternalLink', () => {
  afterEach(() => {
    __resetPoolForTesting();
    vi.clearAllMocks();
  });

  it('recreates a missing PTY on retry after destructive restart failure, retaining output', async () => {
    const params = { id: 'missing', cwd: '/workspace', cols: 100, rows: 30 };
    const result = { shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42 };
    const restart = vi.fn()
      .mockRejectedValueOnce(new Error('[TERMINAL_SPAWN_FAILED] restart failed: unavailable cwd'))
      .mockRejectedValueOnce(new Error('[TERMINAL_NOT_FOUND] pty session not found: missing'));
    const create = vi.fn().mockResolvedValue(result);
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { restart, create } } });
    const entry = getOrCreateXterm(params.id);
    entry.ptyAttached = true;
    entry.terminal.write('retained before failed restart 中文');
    setXtermExit(params.id, { code: 0, signal: null });
    await expect(restartXterm(params)).rejects.toThrow('TERMINAL_SPAWN_FAILED');
    expect(entry.ptyAttached).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(await restartXterm(params)).toEqual(result);
    expect(create).toHaveBeenCalledExactlyOnceWith(params);
    expect(entry.ptyAttached).toBe(true);
    expect(getXtermExit(params.id)).toBeNull();
    await new Promise<void>(done => entry.terminal.write('', done));
    expect(entry.terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('retained before failed restart 中文');
  });

  it('does not recreate a missing PTY after its tab was closed during restart', async () => {
    const params = { id: 'closed-restart', cwd: '/workspace' };
    let reject!: (error: Error) => void;
    const create = vi.fn();
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: {
      restart: () => new Promise((_yes, no) => { reject = no; }), create,
    } } });
    getOrCreateXterm(params.id);
    const pending = restartXterm(params);
    disposeXterm(params.id);
    reject(new Error('[TERMINAL_NOT_FOUND] pty session not found: closed-restart'));
    await expect(pending).rejects.toThrow('TERMINAL_NOT_FOUND');
    expect(create).not.toHaveBeenCalled();
    expect(getXtermExit(params.id)).toBeNull();
  });

  it('keeps the PTY detached when a pre-handoff attach completes late', async () => {
    const params = { id: 'yield-while-attaching', cwd: '/workspace' };
    const result = { shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42 };
    let resolveAttach!: (value: typeof result) => void;
    const create = vi.fn()
      .mockImplementationOnce(() => new Promise<typeof result>((resolve) => { resolveAttach = resolve; }))
      .mockResolvedValue(result);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { terminal: { create } },
    });
    const entry = getOrCreateXterm(params.id);
    const attaching = attachXterm(params);
    markPtyDetached(params.id);
    resolveAttach(result);
    await attaching;
    expect(entry.ptyAttached).toBe(false);

    await attachXterm(params);
    expect(entry.ptyAttached).toBe(true);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('reattaches with an older native client that has no terminal read API', async () => {
    const create = vi.fn().mockResolvedValue({ shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42 });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { create } } });
    const entry = getOrCreateXterm('legacy-read');
    await expect(attachXterm({ id: 'legacy-read', cwd: '/workspace' })).resolves.toEqual({ shellId: 'zsh', shellDisplayName: 'zsh', pid: 42 });
    expect(entry.ptyAttached).toBe(true);
    expect(create).toHaveBeenCalledOnce();
  });

  it('does not call replay or suppress untagged exits for embedded attach and restart', async () => {
    const id = 'embedded';
    const result = { shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42 };
    const read = vi.fn();
    const create = vi.fn().mockResolvedValue(result);
    const restart = vi.fn().mockResolvedValue(result);
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { create, restart, read } } });
    const entry = getOrCreateXterm(id);
    const exit = { code: 7, signal: null };
    await attachXterm({ id, cwd: '/workspace' });
    expect(receiveXtermExit(entry, { id, exit })).toBe(true);
    expect(getXtermExit(id)).toEqual(exit);
    await restartXterm({ id, cwd: '/workspace' });
    expect(getXtermExit(id)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(receiveXtermExit(entry, { id, exit })).toBe(true);
  });

  it('replays paginated output once when concurrent attaches share a tab', async () => {
    const result = { shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42, generation: 'g1' };
    const releases: Array<() => void> = [];
    const create = vi.fn(() => new Promise<typeof result>(resolve => { releases.push(() => resolve(result)); }));
    const read = vi.fn(async (_id: string, cursor: number) => cursor === 0
      ? { generation: 'g1', chunks: [{ sequence: 1, data: 'page-A\r\n' }], cursor: 1, hasMore: true, resetRequired: false, exit: null }
      : { generation: 'g1', chunks: [{ sequence: 2, data: 'page-B\r\n' }], cursor: 2, hasMore: false, resetRequired: false, exit: null });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { create, read } } });
    const entry = getOrCreateXterm('paged-replay');
    const first = attachXterm({ id: 'paged-replay', cwd: '/workspace' });
    const second = attachXterm({ id: 'paged-replay', cwd: '/workspace' });
    releases.forEach(release => release());
    await Promise.all([first, second]);
    expect(read).toHaveBeenCalledTimes(2);
    await new Promise<void>(done => entry.terminal.write('', done));
    const lines = [0, 1].map(index => entry.terminal.buffer.active.getLine(index)?.translateToString(true));
    expect(lines).toEqual(['page-A', 'page-B']);
  });

  it('reads beyond an in-flight attach page on recovery, even without any new events', async () => {
    const id = 'lost-history';
    const result = { shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42, generation: 'g1' };
    const firstRead = Promise.withResolvers<TerminalReplayPage>();
    const readStarted = Promise.withResolvers<void>();
    const exit = { code: 7, signal: null };
    const read = vi.fn()
      .mockImplementationOnce(() => { readStarted.resolve(); return firstRead.promise; })
      .mockResolvedValue({ generation: 'g1', chunks: [{ sequence: 2, data: 'last' }], cursor: 2, hasMore: false, resetRequired: false, exit });
    const create = vi.fn().mockResolvedValue(result);
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { create, read } } });
    const entry = getOrCreateXterm(id);
    const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});
    const attach = attachXterm({ id, cwd: '/workspace' });
    await readStarted.promise;
    const recovery = recoverHostXterm(id, entry);
    firstRead.resolve({ generation: 'g1', chunks: [{ sequence: 1, data: 'first' }], cursor: 1, hasMore: false, resetRequired: false, exit: null });
    await Promise.all([attach, recovery]);
    expect(read.mock.calls).toEqual([[id, 0, 'g1'], [id, 1, 'g1']]);
    expect(write.mock.calls).toEqual([['first'], ['last']]);
    expect(getXtermExit(id)).toEqual(exit);
    expect(create).toHaveBeenCalledOnce();
  });

  it('reconciles an in-flight snapshot restore that failed before a quiet terminal exited', async () => {
    const id = 'restore-on-reconnect';
    const entry = getOrCreateXterm(id);
    entry.needsHostRestore = true;
    entry.output = { generation: 'previous', cursor: 0 };
    const readStarted = Promise.withResolvers<void>();
    const pendingRead = Promise.withResolvers<TerminalReplayPage>();
    const exit = { code: 15, signal: null };
    const read = vi.fn().mockImplementationOnce(() => { readStarted.resolve(); return pendingRead.promise; })
      .mockResolvedValue({ generation: 'current', chunks: [{ sequence: 1, data: 'last' }], cursor: 1, hasMore: false, resetRequired: true, exit });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { read } } });
    const restoring = expect(restoreHostXterm(id, entry)).rejects.toThrow('connection interrupted');
    await readStarted.promise;
    const recovery = recoverHostXterm(id, entry);
    pendingRead.reject(new Error('connection interrupted'));
    await restoring;
    await expect(recovery).resolves.toMatchObject({ generation: 'current' });
    expect(read.mock.calls).toEqual([[id, 0, 'previous', true], [id, 0, 'previous', true]]);
    expect(entry.output).toEqual({ generation: 'current', cursor: 1 });
    expect(getXtermExit(id)).toEqual(exit);
  });

  it('continues from the oldest retained chunk when Host resets the replay cursor', async () => {
    const id = 'reset-replay';
    const create = async () => ({ shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42, generation: 'g1' });
    const read = vi.fn(async (_id: string, cursor: number) => cursor === 0
      ? { generation: 'g1', chunks: [{ sequence: 4, data: 'D' }], cursor: 4, hasMore: true, resetRequired: true, exit: null }
      : { generation: 'g1', chunks: [{ sequence: 5, data: 'E' }], cursor: 5, hasMore: false, resetRequired: false, exit: null });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { create, read } } });
    const entry = getOrCreateXterm(id);
    const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});

    await attachXterm({ id, cwd: '/workspace' });
    receiveXtermData(entry, { id, generation: 'g1', sequence: 5, chunk: 'E' });
    receiveXtermData(entry, { id, generation: 'g1', sequence: 6, chunk: 'F' });
    flushXtermWrites(id);

    expect(read.mock.calls.map(([, cursor]) => cursor)).toEqual([0, 4]);
    expect(write.mock.calls.map(([data]) => data).join('')).toBe('DEF');
    expect(entry.output?.cursor).toBe(6);
  });

  it.each(['reconnect', 'data', 'exit'] as const)('adopts a Host reset after %s without writing a foreign event', async trigger => {
    const id = 'replacement-generation';
    const entry = getOrCreateXterm(id);
    const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});
    entry.ptyAttached = true;
    entry.output = { generation: 'old', cursor: 7 };
    const retiredExit = { code: 2, signal: null };
    const exit = { code: 5, signal: null };
    setXtermExit(id, retiredExit, 'old');
    const reading = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<TerminalReplayPage>();
    const observed = Promise.withResolvers<Promise<TerminalReplayPage | undefined>>();
    const read = vi.fn().mockImplementationOnce(() => { reading.resolve(); return pending.promise; })
      .mockResolvedValue({ generation: 'new', chunks: [{ sequence: 2, data: 'tail' }], cursor: 2,
        resetRequired: false, hasMore: false, exit });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { read } } });
    if (trigger === 'reconnect') observed.resolve(recoverHostXterm(id, entry));
    if (trigger === 'data') receiveXtermData(entry, { id, generation: 'new', sequence: 2, chunk: 'tail' }, observed.resolve);
    if (trigger === 'exit') expect(receiveXtermExit(entry, { id, generation: 'new', exit }, observed.resolve)).toBe(false);
    expect(read).not.toHaveBeenCalled();
    await reading.promise;
    receiveXtermData(entry, { id, generation: 'old', sequence: 8, chunk: 'stale' });
    expect(write).not.toHaveBeenCalled();
    pending.resolve({ generation: 'new', chunks: [{ sequence: 1, data: 'head' }], cursor: 1,
      resetRequired: true, hasMore: true, exit: null });
    await expect(observed.promise).resolves.toMatchObject({ generation: 'new' });
    expect(read.mock.calls).toEqual([[id, 7, 'old'], [id, trigger === 'data' ? 2 : 1, 'new']]);
    expect(write.mock.calls.map(([data]) => data).join('')).toBe('headtail');
    expect(entry.output).toEqual({ generation: 'new', cursor: 2 });
    expect(getXtermExit(id)).toEqual(exit);
  });

  it('rechecks Host when a foreign exit arrives after an in-flight read captured the old generation', async () => {
    const id = 'replacement-after-read';
    const entry = getOrCreateXterm(id);
    entry.ptyAttached = true;
    entry.output = { generation: 'old', cursor: 4 };
    const reading = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<TerminalReplayPage>();
    const exit = { code: 6, signal: null };
    const read = vi.fn().mockImplementationOnce(() => { reading.resolve(); return pending.promise; })
      .mockResolvedValue({ generation: 'new', chunks: [], cursor: 0, resetRequired: true, hasMore: false, exit });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { read } } });
    const recovery = recoverHostXterm(id, entry);
    await reading.promise;
    expect(receiveXtermExit(entry, { id, generation: 'new', exit })).toBe(false);
    pending.resolve({ generation: 'old', chunks: [], cursor: 4, resetRequired: false, hasMore: false, exit: null });
    await expect(recovery).resolves.toMatchObject({ generation: 'new', exit });
    expect(read.mock.calls).toEqual([[id, 4, 'old'], [id, 4, 'old']]);
    expect(entry.output).toEqual({ generation: 'new', cursor: 0 });
    expect(getXtermExit(id)).toEqual(exit);
  });

  it('backfills a live output gap with one in-flight read and resumes realtime writes', async () => {
    const id = 'live-gap';
    const create = async () => ({ shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42, generation: 'g1' });
    const backfill = Promise.withResolvers<Awaited<ReturnType<TerminalBridge['read']>>>();
    const read = vi.fn()
      .mockResolvedValueOnce({ generation: 'g1', chunks: [{ sequence: 1, data: 'A' }, { sequence: 2, data: 'B' }],
        cursor: 2, hasMore: false, resetRequired: false, exit: null })
      .mockReturnValueOnce(backfill.promise);
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { create, read } } });
    const entry = getOrCreateXterm(id);
    const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});
    await attachXterm({ id, cwd: '/workspace' });

    receiveXtermData(entry, { id, generation: 'g1', sequence: 4, chunk: 'D' });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2), { timeout: 150 });
    receiveXtermData(entry, { id, generation: 'g1', sequence: 5, chunk: 'E' });
    receiveXtermData(entry, { id, generation: 'g1', sequence: 5, chunk: 'E' });
    expect(read.mock.calls).toEqual([[id, 0, 'g1'], [id, 2, 'g1']]);
    expect(entry.output?.cursor).toBe(2);

    backfill.resolve({ generation: 'g1', chunks: [{ sequence: 3, data: 'C' }, { sequence: 4, data: 'D' }],
      cursor: 4, hasMore: false, resetRequired: false, exit: null });
    await vi.waitFor(() => expect(entry.output?.cursor).toBe(5), { timeout: 150 });
    receiveXtermData(entry, { id, generation: 'g1', sequence: 6, chunk: 'F' });
    flushXtermWrites(id);
    expect(write.mock.calls.map(([data]) => data).join('')).toBe('ABCDEF');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('backfills an overflowed live replay queue from the retained Host ring', async () => {
    const id = 'overflow-replay';
    const create = async () => ({ shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42, generation: 'g1' });
    const first = Promise.withResolvers<Awaited<ReturnType<TerminalBridge['read']>>>();
    const started = Promise.withResolvers<void>();
    const burst = Array.from({ length: 257 }, (_, index) => ({ sequence: index + 2, data: String(index + 2) }));
    const retained = burst.slice(1);
    const read = vi.fn(async (_id: string, cursor: number) => {
      if (cursor === 0) {
        started.resolve();
        return first.promise;
      }
      return { generation: 'g1', chunks: retained, cursor: 258, hasMore: false, resetRequired: true, exit: null };
    });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { create, read } } });
    const entry = getOrCreateXterm(id);
    const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});
    const attach = attachXterm({ id, cwd: '/workspace' });
    await started.promise;
    for (const { sequence, data } of burst) receiveXtermData(entry, { id, generation: 'g1', sequence, chunk: data });
    first.resolve({ generation: 'g1', chunks: [{ sequence: 1, data: '1' }],
      cursor: 1, hasMore: false, resetRequired: false, exit: null });
    await attach;

    receiveXtermData(entry, { id, generation: 'g1', sequence: 259, chunk: '259' });
    flushXtermWrites(id);
    expect(read.mock.calls).toEqual([[id, 0, 'g1'], [id, 1, 'g1']]);
    expect(write.mock.calls.map(([data]) => data).join('')).toBe(['1', ...retained.map(chunk => chunk.data), '259'].join(''));
    expect(entry.output?.cursor).toBe(259);
  });

  it('retains output position across a handoff and orders live frames with paginated replay', async () => {
    const id = 'handed-back';
    const g1 = { shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42, generation: 'g1' };
    const g2 = { ...g1, pid: 43, generation: 'g2' };
    const create = vi.fn().mockResolvedValueOnce(g1).mockResolvedValueOnce(g1).mockResolvedValueOnce(g2);
    const entry = getOrCreateXterm(id);
    const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});
    const read = vi.fn(async (_id: string, cursor: number, generation?: string) => {
      const page = (sequence: number, data: string, hasMore = false) => ({
        generation, chunks: [{ sequence, data }], cursor: sequence, hasMore, resetRequired: false, exit: null,
      });
      if (generation === 'g2') return page(1, 'D');
      if (cursor === 0) return page(1, 'A', true);
      if (cursor === 1) {
        receiveXtermData(entry, { id, generation: 'g1', sequence: 2, chunk: 'B' });
        return page(2, 'B');
      }
      return page(3, 'C');
    });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { create, read } } });
    const params = { id, cwd: '/workspace' };
    await attachXterm(params);
    expect(write.mock.calls.map(call => call[0]).join('')).toBe('AB');
    markPtyDetached(id);
    await attachXterm(params);
    expect(read.mock.calls.map(([, cursor]) => cursor)).toEqual([0, 1, 2]);
    receiveXtermData(entry, { id, generation: 'g1', sequence: 3, chunk: 'C' });
    expect(write.mock.calls.map(call => call[0]).join('')).toBe('ABC');
    markPtyDetached(id);
    await attachXterm(params);
    receiveXtermData(entry, { id, generation: 'g1', sequence: 4, chunk: 'stale' });
    expect(write.mock.calls.map(call => call[0]).join('')).toBe('ABCD');
  });

  it('keeps the restarted PTY generation when the previous replay returns late', async () => {
    const id = 'restart-during-replay';
    const params = { id, cwd: '/workspace' };
    const g1 = { shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42, generation: 'g1' };
    const g2 = { ...g1, pid: 43, generation: 'g2' };
    const exit = { code: 0, signal: null };
    const readingOldPage = Promise.withResolvers<void>();
    const oldPage = Promise.withResolvers<Awaited<ReturnType<TerminalBridge['read']>>>();
    const read = vi.fn(async (_id: string, _cursor: number, generation?: string) => {
      if (generation === 'g1') {
        readingOldPage.resolve();
        return oldPage.promise;
      }
      return { generation: 'g2', chunks: [{ sequence: 1, data: 'B' }], cursor: 1,
        hasMore: false, resetRequired: false, exit: null };
    });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: {
      create: async () => g1, restart: async () => g2, read,
    } } });
    const entry = getOrCreateXterm(id);
    const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});
    const attaching = attachXterm(params);
    await readingOldPage.promise;
    receiveXtermData(entry, { id, generation: 'g1', sequence: 2, chunk: 'old live' });
    expect(isCurrentXtermExit(entry, { id, generation: 'g1', exit })).toBe(true);
    setXtermExit(id, exit, 'g1');

    const restarting = restartXterm(params);
    await new Promise<void>(queueMicrotask);
    oldPage.resolve({ generation: 'g1', chunks: [{ sequence: 1, data: 'A' }], cursor: 1,
      hasMore: false, resetRequired: false, exit });
    await Promise.all([attaching, restarting]);

    receiveXtermData(entry, { id, generation: 'g2', sequence: 2, chunk: 'C' });
    flushXtermWrites(id);
    expect(read.mock.calls).toEqual([[id, 0, 'g1'], [id, 0, 'g2']]);
    expect(write.mock.calls.map(([data]) => data).join('')).toBe('BC');
    expect(entry.output).toEqual({ generation: 'g2', cursor: 2 });
    expect(getXtermExit(id)).toBeNull();
  });

  it('reads an empty page at the current cursor after handing back the same PTY generation', async () => {
    const params = { id: 'same-generation-handoff', cwd: '/workspace' };
    const create = async () => ({ shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42, generation: 'g1' });
    const read = vi.fn(async (_id: string, cursor: number) => ({
      generation: 'g1', chunks: cursor < 2 ? [{ sequence: cursor + 1, data: cursor === 0 ? 'A' : 'B' }] : [],
      cursor: Math.min(cursor + 1, 2), hasMore: cursor === 0, resetRequired: false, exit: null,
    }));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: { create, read } } });
    const entry = getOrCreateXterm(params.id);
    const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});

    await attachXterm(params);
    markPtyDetached(params.id);
    await attachXterm(params);

    expect(read.mock.calls.map(([, cursor]) => cursor)).toEqual([0, 1, 2]);
    expect(write.mock.calls.map(([data]) => data).join('')).toBe('AB');
  });

  it.each([
    ['restart', 'success'], ['restart', 'failure'],
    ['attach', 'success'], ['attach', 'failure'],
  ] as const)('retains detached events while %s is pending (%s)', async (operation, outcome) => {
    let data!: (event: unknown) => void;
    let exit!: (event: unknown) => void;
    let resolve!: (value: { shellId: 'zsh'; shellDisplayName: string; pid: number }) => void;
    let reject!: (reason: Error) => void;
    const pending = new Promise<{ shellId: 'zsh'; shellDisplayName: string; pid: number }>((yes, no) => { resolve = yes; reject = no; });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: {
      restart: vi.fn(() => pending),
      create: vi.fn(() => pending),
      onData: (listener: typeof data) => { data = listener; return vi.fn(); },
      onExit: (listener: typeof exit) => { exit = listener; return vi.fn(); },
    } } });
    const entry = getOrCreateXterm('restarting');
    const disposed = vi.spyOn(entry.terminal, 'dispose');
    const oldExit = { code: 0, signal: null };
    setXtermExit('restarting', oldExit);
    const restarted = operation === 'restart' ? restartXterm({ id: 'restarting', cwd: '/workspace' }) : attachXterm({ id: 'restarting', cwd: '/workspace' });
    detachXterm('restarting');
    expect(disposed).not.toHaveBeenCalled();
    const notifyReplacement = vi.fn();
    const offReplacement = onXtermExit('restarting', notifyReplacement);
    if (outcome === 'success') {
      data({ id: 'restarting', chunk: 'output before restart reply 中文\r\n' });
      exit({ id: 'restarting', exit: { code: 7, signal: null } });
      resolve({ shellId: 'zsh', shellDisplayName: 'zsh', pid: 42 });
      await restarted;
      expect(getXtermExit('restarting')).toEqual({ code: 7, signal: null });
      expect(notifyReplacement).toHaveBeenCalledWith({ code: 7, signal: null });
    } else {
      reject(new Error('spawn failed'));
      await expect(restarted).rejects.toThrow('spawn failed');
      expect(getXtermExit('restarting')).toEqual(oldExit);
      expect(notifyReplacement).toHaveBeenCalledWith(oldExit);
    }
    offReplacement();
    await vi.waitFor(() => expect(disposed).toHaveBeenCalledOnce());
    const restored = getOrCreateXterm('restarting');
    await new Promise<void>(done => restored.terminal.write('', done));
    if (outcome === 'success') expect(restored.terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('output before restart reply 中文');
  });

  it('releases an exited view after draining output and restores its colored history', async () => {
    const before = getOrCreateXterm('history');
    before.terminal.resize(80, 24);
    before.ptyAttached = true;
    before.terminal.write('\u001b[32mRetained output 中文😀\u001b[0m\r\nlast line');
    expect(await suspendExitedXterm('history')).toBe(true);
    const restored = getOrCreateXterm('history');
    await new Promise<void>(resolve => restored.terminal.write('', resolve));
    expect(restored.terminal).not.toBe(before.terminal);
    expect(restored.ptyAttached).toBe(true);
    expect(restored.terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('Retained output 中文😀');
    expect(restored.terminal.buffer.active.getLine(0)?.getCell(0)?.getFgColor()).toBe(2);
    expect(restored.terminal.buffer.active.getLine(1)?.translateToString(true)).toBe('last line');
    await suspendExitedXterm('history');
    disposeXterm('history');
    const cleared = getOrCreateXterm('history');
    expect(cleared.terminal.buffer.active.getLine(0)?.translateToString(true)).not.toContain('Retained');
  });

  it('cancels pending suspension when the tab is opened again', async () => {
    const entry = getOrCreateXterm('race');
    const pending = suspendExitedXterm('race');
    expect(getOrCreateXterm('race')).toBe(entry);
    expect(await pending).toBe(false);
    expect(getOrCreateXterm('race')).toBe(entry);
  });

  it('captures output and exit while unmounted, releases the view, then restores history', async () => {
    let data!: (event: unknown) => void;
    let exit!: (event: unknown) => void;
    const offData = vi.fn();
    const offExit = vi.fn();
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { terminal: {
      onData: (listener: typeof data) => { data = listener; return offData; },
      onExit: (listener: typeof exit) => { exit = listener; return offExit; },
    } } });
    const entry = getOrCreateXterm('background');
    const disposed = vi.spyOn(entry.terminal, 'dispose');
    detachXterm('background');
    data({ id: 'background', chunk: 'last background output 中文\r\n' });
    exit({ id: 'background', exit: { code: 7, signal: null } });
    await vi.waitFor(() => expect(disposed).toHaveBeenCalledOnce());
    const restored = getOrCreateXterm('background');
    await new Promise<void>(resolve => restored.terminal.write('', resolve));
    expect(restored).not.toBe(entry);
    expect(restored.terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('last background output 中文');
    expect(getXtermExit('background')).toEqual({ code: 7, signal: null });
    expect(offData).toHaveBeenCalledOnce();
    expect(offExit).toHaveBeenCalledOnce();
    disposeXterm('background');
    expect(getXtermExit('background')).toBeNull();
  });

  it('settles a pending suspension when a tab is closed', async () => {
    getOrCreateXterm('closing');
    const pending = suspendExitedXterm('closing');
    disposeXterm('closing');
    expect(await pending).toBe(false);
    expect(getOrCreateXterm('closing').terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('');
  });

  it('routes detected URLs through the host external-link bridge', async () => {
    const openExternal = vi.fn().mockResolvedValue({ success: true });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { openExternal },
    });

    const event = new MouseEvent('click');
    const url = 'https://git.example.com/project/-/merge_requests/42';

    openTerminalExternalLink(event, url);

    expect(openExternal).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledWith(url);
    await vi.waitFor(() => expect(warn).not.toHaveBeenCalled());
  });

  it('logs when the host rejects or cannot open the URL', async () => {
    const openExternal = vi.fn().mockResolvedValue({ success: false });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { openExternal },
    });

    openTerminalExternalLink(new MouseEvent('click'), 'https://example.com/rejected');

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith('terminal link open rejected or failed');
    });
  });

  it('logs when the external-link IPC call fails', async () => {
    const openExternal = vi.fn().mockRejectedValue(new Error('IPC unavailable'));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { openExternal },
    });

    openTerminalExternalLink(new MouseEvent('click'), 'https://example.com/ipc-error');

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith('terminal link open IPC failed');
    });
  });

  it('batches 50x4KB single-frame fragments into one terminal.write with byte-exact payload and cancels fallback timer', () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    try {
      const entry = getOrCreateXterm('batch-50');
      const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});
      const expectedParts: string[] = [];
      for (let i = 0; i < 50; i += 1) {
        const prefix = `line-${String(i).padStart(2, '0')}:`;
        const chunk = prefix + 'x'.repeat(4096 - prefix.length);
        expectedParts.push(chunk);
        receiveXtermData(entry, { id: 'batch-50', chunk });
      }
      expect(write).not.toHaveBeenCalled();
      expect(frames).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);
      frames[0]!(16);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.mock.calls[0]?.[0]).toBe(expectedParts.join(''));
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(XTERM_WRITE_RAF_FALLBACK_DELAY_MS * 2);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('flushes via bounded timer fallback when requestAnimationFrame is paused and cancels pending animation frame', () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    const cancelRaf = vi.fn();
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    }));
    vi.stubGlobal('cancelAnimationFrame', cancelRaf);
    try {
      const write = vi.fn();
      const batcher = createXtermWriteBatcher({ write });
      batcher.write('\u001b[6n');
      expect(frames).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(XTERM_WRITE_RAF_FALLBACK_DELAY_MS - 1);
      expect(write).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith('\u001b[6n');
      expect(cancelRaf).toHaveBeenCalledWith(1);
      expect(batcher.pendingChars).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      frames[0]!(100);
      expect(write).toHaveBeenCalledTimes(1);

      batcher.write('next-frame');
      expect(frames).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(1);
      frames[1]!(116);
      expect(write).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenLastCalledWith('next-frame');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('flushes immediately upon reaching the high-watermark threshold and cancels scheduled frame and fallback timer', () => {
    vi.useFakeTimers();
    const cancelRaf = vi.fn();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    }));
    vi.stubGlobal('cancelAnimationFrame', cancelRaf);
    try {
      const write = vi.fn();
      const batcher = createXtermWriteBatcher({ write });
      const chunk = 'A'.repeat(4096);
      const count = Math.ceil(XTERM_WRITE_HIGH_WATERMARK_CHARS / chunk.length);
      for (let i = 0; i < count - 1; i += 1) batcher.write(chunk);
      expect(write).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      batcher.write(chunk);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.mock.calls[0]?.[0]).toHaveLength(count * chunk.length);
      expect(cancelRaf).toHaveBeenCalledWith(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(batcher.pendingChars).toBe(0);
      frames[0]?.(16);
      vi.advanceTimersByTime(XTERM_WRITE_RAF_FALLBACK_DELAY_MS * 2);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('falls back to 8ms setTimeout when requestAnimationFrame is unavailable and cleans up on clear/dispose', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', undefined);
    vi.stubGlobal('cancelAnimationFrame', undefined);
    try {
      const write = vi.fn();
      const batcher = createXtermWriteBatcher({ write });
      batcher.write('alpha-');
      batcher.write('beta');
      expect(write).not.toHaveBeenCalled();
      vi.advanceTimersByTime(XTERM_WRITE_FALLBACK_DELAY_MS - 1);
      expect(write).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith('alpha-beta');

      batcher.write('discard-me');
      batcher.clear();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(50);
      expect(write).toHaveBeenCalledTimes(1);

      batcher.write('never-after-dispose');
      batcher.dispose();
      expect(vi.getTimerCount()).toBe(0);
      batcher.write('late');
      batcher.flush();
      vi.advanceTimersByTime(50);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('cancels pending frame and fallback timer on disposeXterm and never writes to a disposed terminal', () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    const cancelRaf = vi.fn();
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    }));
    vi.stubGlobal('cancelAnimationFrame', cancelRaf);
    try {
      const entry = getOrCreateXterm('dispose-pending');
      const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});
      receiveXtermData(entry, { id: 'dispose-pending', chunk: 'pending-data' });
      expect(frames).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);
      disposeXterm('dispose-pending');
      expect(cancelRaf).toHaveBeenCalledWith(1);
      expect(vi.getTimerCount()).toBe(0);
      frames[0]!(16);
      vi.advanceTimersByTime(XTERM_WRITE_RAF_FALLBACK_DELAY_MS * 2);
      expect(write).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe('terminal selection copy shortcut', () => {
  const originalElectronAPI = Object.getOwnPropertyDescriptor(window, 'electronAPI');
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

  const mountTerminal = async (tabId: string, platform: 'darwin' | 'win32' | 'linux') => {
    const clipboardWriteText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWriteText },
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { platform },
    });
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const entry = getOrCreateXterm(tabId);
    const emitted: string[] = [];
    entry.terminal.onData((data) => emitted.push(data));
    entry.terminal.open(container);
    await new Promise<void>((resolve) => entry.terminal.write('running server on :3000\r\n', resolve));

    return {
      entry,
      emitted,
      clipboardWriteText,
      cleanup: () => {
        disposeXterm(tabId);
        container.remove();
      },
    };
  };

  const dispatchKeydown = (target: HTMLElement, init: KeyboardEventInit): KeyboardEvent => {
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      code: 'KeyC',
      keyCode: 67,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    target.dispatchEvent(event);
    return event;
  };

  afterEach(() => {
    __resetPoolForTesting();
    vi.unstubAllGlobals();
    if (originalElectronAPI) Object.defineProperty(window, 'electronAPI', originalElectronAPI);
    else delete (window as { electronAPI?: unknown }).electronAPI;
    if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
    else delete (navigator as { clipboard?: unknown }).clipboard;
    vi.clearAllMocks();
  });

  it('on macOS copies on Cmd+C and still sends Ctrl+C (SIGINT) while text is selected', async () => {
    const { entry, emitted, clipboardWriteText, cleanup } = await mountTerminal('mac-copy-sigint', 'darwin');
    try {
      entry.terminal.select(8, 0, 6);
      expect(entry.terminal.hasSelection()).toBe(true);
      const textarea = entry.terminal.textarea!;

      const cmdC = dispatchKeydown(textarea, { metaKey: true });
      expect(cmdC.defaultPrevented).toBe(true);
      expect(clipboardWriteText).toHaveBeenCalledTimes(1);
      expect(clipboardWriteText).toHaveBeenCalledWith('server');
      expect(emitted).toEqual([]);
      expect(entry.terminal.hasSelection()).toBe(true);

      const ctrlC = dispatchKeydown(textarea, { ctrlKey: true });
      expect(clipboardWriteText).toHaveBeenCalledTimes(1);
      expect(emitted).toEqual(['\x03']);
      expect(ctrlC.defaultPrevented).toBe(true);

      entry.terminal.select(8, 0, 6);
      const cmdCtrlC = dispatchKeydown(textarea, { metaKey: true, ctrlKey: true });
      expect(cmdCtrlC.defaultPrevented).toBe(true);
      expect(clipboardWriteText).toHaveBeenCalledTimes(2);
      expect(emitted).toEqual(['\x03']);
    } finally {
      cleanup();
    }
  });

  it.each(['win32', 'linux'] as const)(
    'on %s copies on Ctrl+C (and Meta+C) with selection and interrupts on Ctrl+C without selection',
    async (platform) => {
      const { entry, emitted, clipboardWriteText, cleanup } = await mountTerminal(`copy-${platform}`, platform);
      try {
        entry.terminal.select(8, 0, 6);
        const textarea = entry.terminal.textarea!;

        const ctrlCSelected = dispatchKeydown(textarea, { ctrlKey: true });
        expect(ctrlCSelected.defaultPrevented).toBe(true);
        expect(clipboardWriteText).toHaveBeenCalledTimes(1);
        expect(clipboardWriteText).toHaveBeenCalledWith('server');
        expect(emitted).toEqual([]);

        const metaCSelected = dispatchKeydown(textarea, { metaKey: true });
        expect(metaCSelected.defaultPrevented).toBe(true);
        expect(clipboardWriteText).toHaveBeenCalledTimes(2);
        expect(emitted).toEqual([]);

        entry.terminal.clearSelection();
        dispatchKeydown(textarea, { ctrlKey: true });
        expect(clipboardWriteText).toHaveBeenCalledTimes(2);
        expect(emitted).toEqual(['\x03']);
      } finally {
        cleanup();
      }
    },
  );
});
