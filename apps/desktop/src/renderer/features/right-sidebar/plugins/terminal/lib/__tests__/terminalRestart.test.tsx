// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { TerminalBridge, TerminalDataEvent, TerminalExitEvent } from '@/../shared/terminal-bridge';
import { TerminalTabBody } from '../../TerminalTabBody';
import { __resetPoolForTesting, disposeXterm, getOrCreateXterm, getXtermExit, setXtermExit } from '../xtermPool';
import { markPtyDetached, xtermEntries, xtermSnapshots } from '../xtermEntries';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/spinner', () => ({ Spinner: () => null }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

afterEach(() => {
  cleanup();
  __resetPoolForTesting();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const shell = (generation: string) => ({
  shellId: 'zsh' as const, shellDisplayName: generation, pid: 42, generation,
});

type Page = Awaited<ReturnType<TerminalBridge['read']>>;
const page = (generation: string, data: string, exit: Page['exit'] = null): Page => ({
  generation, chunks: [{ sequence: 1, data }], cursor: 1, hasMore: false, resetRequired: false, exit,
});

it.each([
  { trigger: 'gap', generation: 'G1' },
  { trigger: 'reconnect', generation: 'G1' },
  { trigger: 'gap', generation: 'G2' },
  { trigger: 'reconnect', generation: 'G2' },
])('reconciles only replacement grids during $trigger recovery ($generation)', async ({ trigger, generation }) => {
  const tabId = 'backfill-grid';
  const entry = getOrCreateXterm(tabId);
  entry.ptyAttached = true;
  entry.output = { generation: 'G1', cursor: 1 };
  vi.spyOn(entry.terminal, 'open').mockImplementation(() => {});
  vi.spyOn(entry.fitAddon, 'fit').mockImplementation(() => {});
  const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const reading = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Page>();
  const read = vi.fn(() => { reading.resolve(); return reply.promise; });
  const resize = vi.fn(async () => {});
  const create = vi.fn();
  const dataListeners = new Set<(event: TerminalDataEvent) => void>();
  const recoverListeners = new Set<(event: { id: string }) => void>();
  vi.stubGlobal('electronAPI', { terminal: {
    create, read, resize, onExit: () => () => {},
    onData: (listener: (event: TerminalDataEvent) => void) => {
      dataListeners.add(listener);
      return () => { dataListeners.delete(listener); };
    },
    onRecover: (listener: (event: { id: string }) => void) => {
      recoverListeners.add(listener);
      return () => { recoverListeners.delete(listener); };
    },
  } });
  const ctx = {
    tabId, sessionId: 'session', workdir: '/workspace', remoteHostId: null, deviceLinkDeviceId: null,
    patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
  };
  render(<TerminalTabBody active ctx={ctx} state={{
    created: true, exited: null, title: '', shellId: 'zsh', shellDisplayName: 'G1',
  }} />);

  const replacement = generation !== 'G1';
  const sequence = replacement ? 1 : 2;
  await act(async () => {
    if (trigger === 'gap') {
      for (const listener of dataListeners) listener({ id: tabId, generation, sequence: sequence + 1, chunk: 'live' });
    } else {
      for (const listener of recoverListeners) listener({ id: tabId });
    }
    await reading.promise;
    expect(resize).not.toHaveBeenCalled();
    reply.resolve({
      ...page(generation, 'backfill'), chunks: [{ sequence, data: 'backfill' }],
      cursor: sequence, resetRequired: replacement, session: { ...shell(generation), cols: 100, rows: 40 },
    });
  });
  expect(read).toHaveBeenCalledExactlyOnceWith(tabId, 1, 'G1');
  expect(write.mock.calls.map(([chunk]) => chunk).join('')).toBe(trigger === 'gap' ? 'backfilllive' : 'backfill');
  expect(resize.mock.calls).toEqual(replacement ? [[tabId, entry.lastSize.cols, entry.lastSize.rows]] : []);
  expect(create).not.toHaveBeenCalled();
});

it.each(['retained', 'not-created'])('retries a lost initial CREATE without restarting a %s PTY', async outcome => {
  const tabId = 'lost-create';
  const entry = getOrCreateXterm(tabId);
  vi.spyOn(entry.terminal, 'open').mockImplementation(() => {});
  vi.spyOn(entry.fitAddon, 'fit').mockImplementation(() => {});
  const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const retryStarted = Promise.withResolvers<void>();
  const retryReply = Promise.withResolvers<ReturnType<typeof shell>>();
  const session = shell('G1');
  let retained = outcome === 'retained' ? session : undefined;
  const spawn = vi.fn(() => session);
  const create = vi.fn().mockRejectedValueOnce(new Error('connection lost')).mockImplementationOnce(async () => {
    retained ??= spawn();
    retryStarted.resolve();
    await retryReply.promise;
    return retained;
  });
  const restart = vi.fn();
  const read = vi.fn().mockResolvedValue(page('G1', 'ready'));
  vi.stubGlobal('electronAPI', { terminal: {
    create, restart, read, resize: async () => {}, onData: () => () => {}, onExit: () => () => {},
  } });
  const ctx = {
    tabId, sessionId: 'session', workdir: '/workspace', remoteHostId: null, deviceLinkDeviceId: null,
    patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
  };
  render(<TerminalTabBody active ctx={ctx} state={{
    created: false, exited: null, title: '', shellId: '', shellDisplayName: '',
  }} />);

  const retry = await screen.findByRole('button', { name: 'commonUi.retry' });
  await act(async () => { fireEvent.click(retry); await retryStarted.promise; });
  fireEvent.click(retry);
  expect(create.mock.calls).toEqual([[expect.objectContaining({ id: tabId })], [create.mock.calls[0][0]]]);
  expect(read).not.toHaveBeenCalled();
  await act(async () => retryReply.resolve(session));
  expect(spawn).toHaveBeenCalledTimes(outcome === 'retained' ? 0 : 1);
  expect(restart).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledExactlyOnceWith(tabId, 0, 'G1');
  expect(write.mock.calls).toEqual([['ready']]);
  expect(ctx.patchState).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ created: true, exited: null }));
  expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
});

const gridOutcomes = ['different', 'matching', 'exited', 'handed-off', 'closed'] as const;
it.each([
  ...gridOutcomes.map(outcome => ({ outcome, replacement: false })),
  ...gridOutcomes.map(outcome => ({ outcome, replacement: true })),
  { outcome: 'restore-retry' as const, replacement: false },
])(
  'synchronizes only the current running Host attachment grid ($outcome, replacement=$replacement)', async ({ outcome, replacement }) => {
    const tabId = 'retained-grid';
    const entry = getOrCreateXterm(tabId);
    vi.spyOn(entry.terminal, 'open').mockImplementation(() => {});
    vi.spyOn(entry.fitAddon, 'fit').mockImplementation(() => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const requested = { cols: entry.terminal.cols, rows: entry.terminal.rows };
    const reported = outcome === 'matching' ? requested : { cols: 100, rows: 40 };
    const session = { ...shell('G1'), ...reported };
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<typeof session>();
    const readingReplacement = Promise.withResolvers<void>();
    const replacementPage = Promise.withResolvers<Page>();
    const exit = outcome === 'exited' ? { code: 1, signal: null } : null;
    const create = vi.fn(() => { started.resolve(); return reply.promise; });
    const read = vi.fn().mockResolvedValue(page('G1', 'retained', exit));
    if (replacement) {
      read.mockImplementationOnce(() => {
        readingReplacement.resolve();
        return replacementPage.promise;
      });
      if (outcome === 'different') {
        read.mockResolvedValueOnce({
          ...page('G2', ''), chunks: [], session: { ...shell('G2'), ...reported },
        });
      }
    }
    const resize = vi.fn(async () => {});
    if (outcome === 'restore-retry') {
      entry.needsHostRestore = true;
      read.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce({ ...page('G1', 'retained'), session });
    }
    vi.stubGlobal('electronAPI', { terminal: { create, read, resize, onData: () => () => {}, onExit: () => () => {} } });
    const ctx = {
      tabId, sessionId: 'session', workdir: '/workspace', remoteHostId: null, deviceLinkDeviceId: null,
      patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
    };
    const view = render(<TerminalTabBody active ctx={ctx} state={{
      created: true, exited: null, title: '', shellId: 'zsh', shellDisplayName: 'G1',
    }} />);
    if (outcome === 'restore-retry') {
      const retry = await screen.findByRole('button', { name: 'commonUi.retry' });
      await act(async () => fireEvent.click(retry));
      expect(create).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledTimes(2);
    } else {
      await started.promise;
      expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(requested));
      if (replacement) {
        await act(async () => { reply.resolve({ ...session, ...requested }); await readingReplacement.promise; });
        expect(read).toHaveBeenCalledExactlyOnceWith(tabId, 0, 'G1');
      }
      expect(resize).not.toHaveBeenCalled();
      if (outcome === 'handed-off') markPtyDetached(tabId);
      if (outcome === 'closed') {
        view.unmount();
        disposeXterm(tabId);
      }
      await act(async () => {
        if (replacement) {
          replacementPage.resolve({
            ...page('G2', 'replacement', exit), resetRequired: true, hasMore: outcome === 'different',
            session: { ...shell('G2'), ...(outcome === 'different' ? requested : reported) },
          });
        } else reply.resolve(session);
      });
    }
    expect(resize.mock.calls).toEqual(outcome === 'different' || outcome === 'restore-retry'
      ? [[tabId, requested.cols, requested.rows]] : []);
  },
);

it.each(['restart reply', 'first replay'])('recovers a replacement shell after losing its %s', async failure => {
  const tabId = 'restart-replay-failure';
  const entry = getOrCreateXterm(tabId);
  vi.spyOn(entry.terminal, 'open').mockImplementation(() => {});
  const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  entry.ptyAttached = true;
  entry.output = { generation: 'G1', cursor: 3 };
  const pending = Promise.withResolvers<ReturnType<typeof shell>>();
  const exit = { code: 9, signal: null };
  const create = vi.fn();
  const restart = vi.fn(() => pending.promise);
  const read = vi.fn().mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce({ ...page('G2', 'latest', exit), resetRequired: failure === 'restart reply' });
  vi.stubGlobal('electronAPI', { terminal: {
    create, read, restart, resize: async () => {}, onData: () => () => {}, onExit: () => () => {},
  } });
  const ctx = {
    tabId, sessionId: 'session', workdir: '/workspace', remoteHostId: null, deviceLinkDeviceId: null,
    patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
  };
  render(<TerminalTabBody active ctx={ctx} state={{
    created: true, exited: { code: 1, signal: null }, title: '', shellId: 'zsh', shellDisplayName: 'G1',
  }} />);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.terminal.restart' })));
  expect(restart).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  await act(async () => {
    if (failure === 'restart reply') pending.reject(new Error('connection lost'));
    else pending.resolve(shell('G2'));
  });
  if (failure === 'first replay') {
    expect(ctx.patchState).toHaveBeenCalledWith(expect.objectContaining({ shellDisplayName: 'G2', exited: null }));
  }
  const retry = screen.getByRole('button', { name: 'commonUi.retry' });
  await act(async () => fireEvent.click(retry));
  expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
  expect(screen.getByRole('button', { name: 'rightSidebar.terminal.restart' })).toBeTruthy();
  expect(getXtermExit(tabId)).toEqual(exit);
  expect(ctx.patchState).toHaveBeenLastCalledWith({ exited: exit });
  expect(write.mock.calls).toEqual([['latest']]);
  const requested = failure === 'restart reply' ? [tabId, 3, 'G1'] : [tabId, 0, 'G2'];
  expect(read.mock.calls).toEqual([requested, requested]);
  expect(restart).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
});

it.each([
  { oldPageBeforeReply: true, currentExitSource: null },
  { oldPageBeforeReply: true, currentExitSource: 'live' },
  { oldPageBeforeReply: true, currentExitSource: 'replay' },
  { oldPageBeforeReply: false, currentExitSource: null },
])('keeps the restarted PTY state ($oldPageBeforeReply, $currentExitSource)', async ({
  oldPageBeforeReply, currentExitSource,
}) => {
  const tabId = 'restart-exit';
  const entry = getOrCreateXterm(tabId);
  vi.spyOn(entry.terminal, 'open').mockImplementation(() => {});
  const write = vi.spyOn(entry.terminal, 'write').mockImplementation(() => {});
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const readingG1 = Promise.withResolvers<void>();
  const readingG2 = Promise.withResolvers<void>();
  const g1Page = Promise.withResolvers<Page>();
  const g2Page = Promise.withResolvers<Page>();
  const restartReply = Promise.withResolvers<ReturnType<typeof shell>>();
  const oldExit = { code: 7, signal: null };
  const currentExit = { code: 9, signal: null };
  let emitData: Parameters<TerminalBridge['onData']>[0] = () => {};
  let emitExit: (event: TerminalExitEvent) => void = () => {};
  const restart = vi.fn(() => restartReply.promise);
  const read = vi.fn((_id: string, _cursor?: number, generation?: string) => {
    if (generation === 'G1') {
      readingG1.resolve();
      return g1Page.promise;
    }
    readingG2.resolve();
    return g2Page.promise;
  });
  vi.stubGlobal('electronAPI', { terminal: {
    create: async () => shell('G1'), read, restart, resize: async () => {},
    onData: (listener: typeof emitData) => { emitData = listener; return () => {}; },
    onExit: (listener: typeof emitExit) => { emitExit = listener; return () => {}; },
  } });
  const ctx = {
    tabId, sessionId: 'session', workdir: '/workspace', remoteHostId: null, deviceLinkDeviceId: null,
    patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
  };
  render(<TerminalTabBody active ctx={ctx}
    state={{ created: false, exited: null, title: '', shellId: '', shellDisplayName: '' }} />);
  await readingG1.promise;
  await act(async () => emitExit({ id: tabId, generation: 'G1', exit: oldExit }));
  fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.terminal.restart' }));
  expect(restart).toHaveBeenCalledOnce();
  expect(getXtermExit(tabId)).toBeNull();

  const finishG1 = async () => { await act(async () => { g1Page.resolve(page('G1', 'A', oldExit)); }); };
  if (oldPageBeforeReply) await finishG1();
  await act(async () => { restartReply.resolve(shell('G2')); await readingG2.promise; });
  await act(async () => {
    emitData({ id: tabId, generation: 'G2', sequence: 2, chunk: 'C' });
    if (currentExitSource === 'live') emitExit({ id: tabId, generation: 'G2', exit: currentExit });
    g2Page.resolve(page('G2', 'B', currentExitSource === 'replay' ? currentExit : null));
  });
  if (!oldPageBeforeReply) await finishG1();

  expect(read.mock.calls).toEqual([[tabId, 0, 'G1'], [tabId, 0, 'G2']]);
  expect(write.mock.calls.map(([data]) => data).join('')).toBe(oldPageBeforeReply ? 'ABC' : 'BC');
  expect(entry.output).toEqual({ generation: 'G2', cursor: 2 });
  const expectedExit = currentExitSource ? currentExit : null;
  expect(getXtermExit(tabId)).toEqual(expectedExit);
  expect(Boolean(screen.queryByRole('button', { name: 'rightSidebar.terminal.restart' }))).toBe(Boolean(expectedExit));
  expect(ctx.patchState).toHaveBeenLastCalledWith(expect.objectContaining({ shellDisplayName: 'G2', exited: expectedExit }));
});

it.each(['running', 'exited', 'closed', 'unchanged', 'before-reply', 'live-exit', 'retained'] as const)(
  'reconciles a redisplayed terminal snapshot with the Host (%s)', async outcome => {
    const id = 'switch-task';
    const tab = getOrCreateXterm(id);
    vi.spyOn(Object.getPrototypeOf(tab.terminal), 'open').mockImplementation(() => {});
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const oldExit = { code: 7, signal: null };
    const newExit = outcome === 'exited' || outcome === 'live-exit' ? { code: 9, signal: null } : null;
    const oldPage = Promise.withResolvers<Page>();
    const readingOld = Promise.withResolvers<void>();
    const restartReply = Promise.withResolvers<ReturnType<typeof shell>>();
    const currentPage = Promise.withResolvers<Page>();
    const readingCurrent = Promise.withResolvers<void>();
    let emitExit: Parameters<TerminalBridge['onExit']>[0] = () => {};
    const create = vi.fn(async () => shell('G1'));
    const read = vi.fn((_id: string, _cursor?: number, _generation?: string, reattach?: boolean) => {
      if (reattach) {
        readingCurrent.resolve();
        return currentPage.promise;
      }
      readingOld.resolve();
      return oldPage.promise;
    });
    const restart = vi.fn(() => restartReply.promise);
    vi.stubGlobal('electronAPI', { terminal: {
      create, read, restart, resize: async () => {},
      onData: () => () => {},
      onExit: (listener: typeof emitExit) => { emitExit = listener; return () => {}; },
    } });
    const state = { created: true, exited: null as Page['exit'], title: 'custom', shellId: 'zsh', shellDisplayName: 'G1' };
    const ctx = {
      tabId: id, sessionId: 'session', workdir: '/workspace', remoteHostId: null, deviceLinkDeviceId: null,
      patchState: (patch: unknown) => Object.assign(state, patch),
      onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
    };
    const mount = () => render(<TerminalTabBody active ctx={ctx} state={{ ...state }} />);
    const first = mount();
    await readingOld.promise;
    await act(async () => emitExit({ id, generation: 'G1', exit: oldExit }));
    if (outcome !== 'unchanged') fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.terminal.restart' }));
    await act(async () => { oldPage.resolve(page('G1', 'A', oldExit)); });
    first.unmount();
    if (outcome !== 'retained') await waitFor(() => expect(xtermSnapshots.has(id)).toBe(true));
    if (outcome !== 'unchanged' && outcome !== 'before-reply' && outcome !== 'retained') {
      await act(async () => { restartReply.resolve(shell('G2')); });
    }
    const second = mount();
    if (outcome === 'before-reply' || outcome === 'retained') {
      await act(async () => {});
      expect(read).toHaveBeenCalledOnce();
      await act(async () => { restartReply.resolve(shell('G2')); });
    }
    const restored = xtermEntries.get(id);
    if (!restored) throw new Error('The mounted tab has no xterm');
    if (outcome === 'retained') expect(restored).toBe(tab);
    if (outcome === 'closed') {
      await readingCurrent.promise;
      disposeXterm(id);
      second.unmount();
    }
    const generation = outcome === 'unchanged' ? 'G1' : 'G2';
    const expectedExit = outcome === 'unchanged' ? oldExit : newExit;
    await act(async () => {
      if (outcome === 'live-exit' && newExit) emitExit({ id, generation: 'G2', exit: newExit });
      currentPage.resolve(outcome === 'unchanged'
        ? { ...page('G1', 'A', oldExit), chunks: [], session: { ...shell('G1'), cols: 80, rows: 24 } }
        : { ...page('G2', 'B', outcome === 'exited' ? newExit : null), resetRequired: true, session: { ...shell('G2'), cols: 80, rows: 24 } });
    });

    expect(read.mock.calls).toEqual([[id, 0, 'G1'], [id, 1, 'G1', true]]);
    expect(create).toHaveBeenCalledOnce();
    if (outcome === 'closed') {
      expect(xtermEntries.has(id)).toBe(false);
      expect(xtermSnapshots.has(id)).toBe(false);
      expect(getXtermExit(id)).toBeNull();
      return;
    }
    await new Promise<void>(done => restored.terminal.write('', done));
    expect(restored.terminal.buffer.active.getLine(0)?.translateToString(true)).toBe(outcome === 'unchanged' ? 'A' : 'AB');
    expect(restored.output).toEqual({ generation, cursor: 1 });
    expect(getXtermExit(id)).toEqual(expectedExit);
    expect(Boolean(screen.queryByRole('button', { name: 'rightSidebar.terminal.restart' }))).toBe(Boolean(expectedExit));
    expect(state).toMatchObject({ title: 'custom', shellDisplayName: generation, exited: expectedExit });
  },
);


it('replays output in order after a live frame crosses an unmount during the first read', async () => {
  const id = 'running-same-generation';
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ring = [{ sequence: 1, data: 'A' }];
  const listeners = new Set<(event: TerminalDataEvent) => void>();
  const read = vi.fn(async (_id: string, cursor: number) => {
    const chunks = ring.filter(chunk => chunk.sequence > cursor);
    const result = {
      generation: 'G1', chunks, cursor: chunks.at(-1)?.sequence ?? cursor,
      hasMore: false, resetRequired: false, exit: null,
    };
    if (read.mock.calls.length === 1) {
      reading.resolve();
      await release.promise;
    }
    return result;
  });
  vi.stubGlobal('electronAPI', { terminal: {
    create: async () => shell('G1'), read, resize: async () => {},
    onData: (listener: (event: TerminalDataEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onExit: () => () => {},
  } });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const entry = getOrCreateXterm(id);
  vi.spyOn(entry.terminal, 'open').mockImplementation(() => {});
  const ctx = {
    tabId: id, sessionId: 'session', workdir: '/workspace', remoteHostId: null, deviceLinkDeviceId: null,
    patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
  };
  const mount = () => render(<TerminalTabBody active ctx={ctx}
    state={{ created: true, exited: null, title: '', shellId: 'zsh', shellDisplayName: 'G1' }} />);

  const first = mount();
  await reading.promise;
  first.unmount();
  ring.push({ sequence: 2, data: 'B' });
  await act(async () => {
    for (const listener of listeners) listener({ id, generation: 'G1', sequence: 2, chunk: 'B' });
    release.resolve();
  });

  mount();
  await act(async () => {});
  await new Promise<void>(done => entry.terminal.write('', done));
  expect(entry.terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('AB');
  expect(read.mock.calls.map(([, cursor]) => cursor)).toEqual([0, 0]);
  expect(entry.output?.cursor).toBe(2);
});

const hostError = (code: string) => new Error(`Error invoking remote method 'terminal:request': Error: [${code}] The Host request failed`);
const capacityText = 'ipcError.TERMINAL_JOB_LIMIT';
const missingText = 'rightSidebar.terminal.restoreFailed';

function mountLostTerminal(restored: boolean, exited = false) {
  const tabId = 'capacity';
  const entry = getOrCreateXterm(tabId);
  entry.output = { generation: 'G1', cursor: 1 };
  entry.ptyAttached = !restored;
  entry.needsHostRestore = restored;
  if (exited) setXtermExit(tabId, { code: 7, signal: null }, 'G1');
  vi.spyOn(Object.getPrototypeOf(entry.terminal), 'open').mockImplementation(() => {});
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const recoverListeners = new Set<(event: { id: string }) => void>();
  const read = vi.fn<TerminalBridge['read']>().mockRejectedValue(hostError('TERMINAL_NOT_FOUND'));
  const restart = vi.fn<TerminalBridge['restart']>().mockRejectedValue(hostError('TERMINAL_NOT_FOUND'));
  const create = vi.fn<TerminalBridge['create']>().mockRejectedValue(hostError('TERMINAL_JOB_LIMIT'));
  vi.stubGlobal('electronAPI', { terminal: {
    create, read, restart, resize: async () => {}, onData: () => () => {}, onExit: () => () => {},
    onRecover: (listener: (event: { id: string }) => void) => {
      recoverListeners.add(listener);
      return () => { recoverListeners.delete(listener); };
    },
  } });
  const ctx = {
    tabId, sessionId: 'session', workdir: '/workspace', remoteHostId: null, deviceLinkDeviceId: null,
    patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
  };
  const body = (active: boolean) => <TerminalTabBody active={active} ctx={ctx} state={{
    created: true, exited: null, title: '', shellId: 'zsh', shellDisplayName: 'G1',
  }} />;
  const view = render(body(true));
  return {
    create, read, restart, tabId,
    show: (active: boolean) => act(async () => view.rerender(body(active))),
    reconnect: () => act(async () => { for (const listener of recoverListeners) listener({ id: tabId }); }),
    press: () => act(async () => { fireEvent.click(screen.getByRole('button')); }),
    freeSlot: () => {
      create.mockResolvedValue(shell('G2'));
      read.mockResolvedValue(page('G2', 'ready'));
    },
  };
}

it.each([
  { reconnecting: false, failure: 'missing' },
  { reconnecting: true, failure: 'missing' },
  { reconnecting: false, failure: 'disconnected' },
])('keeps the capacity error after a restored tab rereads and recovers once a slot is free ($reconnecting, $failure)', async ({ reconnecting, failure }) => {
  const terminal = mountLostTerminal(true);
  await act(async () => {});
  expect(screen.getByText(missingText)).toBeTruthy();
  const creating = Promise.withResolvers<ReturnType<typeof shell>>();
  terminal.create.mockReturnValueOnce(creating.promise);
  await terminal.press();
  if (reconnecting) await terminal.reconnect();
  if (failure === 'disconnected') terminal.read.mockRejectedValueOnce(new Error('connection lost'));
  await act(async () => creating.reject(hostError('TERMINAL_JOB_LIMIT')));

  expect(screen.getByText(capacityText)).toBeTruthy();
  expect(terminal.create).toHaveBeenCalledOnce();
  expect(terminal.read).toHaveBeenCalledTimes(reconnecting ? 3 : 2);
  if (failure === 'disconnected') {
    await terminal.press();
    expect(terminal.read).toHaveBeenCalledTimes(3);
    expect(terminal.create).toHaveBeenCalledOnce();
    expect(screen.getByText(capacityText)).toBeTruthy();
  }
  terminal.freeSlot();
  await terminal.press();
  expect(terminal.create).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button')).toBeNull();

  terminal.read.mockRejectedValue(new Error('connection lost'));
  await terminal.reconnect();
  expect(screen.getByText('rightSidebar.terminal.restoreFailed')).toBeTruthy();
});

it.each([
  { settled: 'after', failure: 'missing' },
  { settled: 'after', failure: 'disconnected' },
  { settled: 'before', failure: 'missing' },
])('ignores a read failing $settled the start it overlapped ($failure)', async ({ settled, failure }) => {
  const terminal = mountLostTerminal(false);
  await terminal.reconnect();
  expect(screen.getByText(missingText)).toBeTruthy();
  const restarting = Promise.withResolvers<ReturnType<typeof shell>>();
  const reading = Promise.withResolvers<Page>();
  terminal.restart.mockReturnValueOnce(restarting.promise);
  terminal.read.mockReturnValueOnce(reading.promise);
  await terminal.press();
  await terminal.reconnect();
  expect(terminal.read).toHaveBeenCalledTimes(2);
  const failRead = () => act(async () => reading.reject(
    failure === 'missing' ? hostError('TERMINAL_NOT_FOUND') : new Error('connection lost'),
  ));

  if (settled === 'before') {
    await failRead();
    terminal.freeSlot();
    await act(async () => restarting.reject(hostError('TERMINAL_NOT_FOUND')));
    expect(terminal.create).toHaveBeenCalledOnce();
  } else {
    await act(async () => restarting.reject(hostError('TERMINAL_NOT_FOUND')));
    await failRead();
    expect(screen.getByText(capacityText)).toBeTruthy();
    expect(terminal.create).toHaveBeenCalledTimes(2);
    terminal.freeSlot();
    await terminal.press();
    expect(terminal.create).toHaveBeenCalledTimes(3);
  }
  expect(screen.queryByRole('button')).toBeNull();
});

it('keeps the capacity action usable after an exited tab is hidden and shown again', async () => {
  const terminal = mountLostTerminal(false, true);
  await act(async () => {});
  await terminal.press();
  expect(screen.getByText(capacityText)).toBeTruthy();
  expect(terminal.create).toHaveBeenCalledTimes(2);
  await terminal.show(false);
  await waitFor(() => expect(xtermSnapshots.has(terminal.tabId)).toBe(true));
  await terminal.show(true);
  expect(terminal.read).toHaveBeenCalledOnce();
  expect(screen.getByText(capacityText)).toBeTruthy();
  terminal.freeSlot();
  await terminal.press();
  expect(terminal.create).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('button')).toBeNull();
});

it.each(['missing', 'disconnected'])('keeps a direct restart rejection when an overlapping read fails later (%s)', async failure => {
  const terminal = mountLostTerminal(false, true);
  await act(async () => {});
  const restarting = Promise.withResolvers<ReturnType<typeof shell>>();
  const reading = Promise.withResolvers<Page>();
  const readError = failure === 'missing' ? hostError('TERMINAL_NOT_FOUND') : new Error('connection lost');
  terminal.restart.mockReturnValueOnce(restarting.promise);
  terminal.read.mockReturnValueOnce(reading.promise);
  await terminal.press();
  await terminal.reconnect();
  expect(terminal.read).toHaveBeenCalledOnce();
  await act(async () => restarting.reject(hostError('TERMINAL_JOB_LIMIT')));
  expect(screen.getByText(capacityText)).toBeTruthy();
  await act(async () => reading.reject(readError));
  expect(screen.getByText(capacityText)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'rightSidebar.terminal.restart' }).hasAttribute('disabled')).toBe(false);

  terminal.read.mockRejectedValueOnce(readError);
  await terminal.reconnect();
  expect(screen.getByText(missingText)).toBeTruthy();
  if (failure === 'disconnected') {
    terminal.read.mockResolvedValueOnce(page('G1', '', { code: 7, signal: null }));
    await terminal.press();
  }
  terminal.restart.mockResolvedValueOnce(shell('G2'));
  terminal.read.mockResolvedValueOnce(page('G2', 'ready'));
  await terminal.press();
  expect(screen.queryByRole('button')).toBeNull();
  expect(terminal.restart).toHaveBeenCalledTimes(2);
  expect(terminal.create).not.toHaveBeenCalled();
  expect(terminal.read).toHaveBeenCalledTimes(failure === 'disconnected' ? 4 : 3);
});
