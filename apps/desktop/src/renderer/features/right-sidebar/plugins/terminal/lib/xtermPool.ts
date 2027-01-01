import '@xterm/xterm/css/xterm.css';

import { Terminal, type ITerminalOptions } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { SerializeAddon } from '@xterm/addon-serialize';

import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import {
  DEFAULT_APPEARANCE_SETTINGS,
  DEFAULT_TERMINAL_FONT_FAMILY,
} from '@/../shared/appearanceSettings';

import type { TerminalCreateParams, TerminalCreateResult, TerminalExitInfo, TerminalDataEvent, TerminalExitEvent, TerminalReplayPage } from '@/../shared/terminal-bridge';
import { xtermEntries as pool, xtermSnapshots as snapshots, type XtermEntry } from './xtermEntries';
import { TERMINAL_CANVAS } from './terminalCanvasColors';

export type { XtermEntry } from './xtermEntries';

const log = createLogger('terminal');
const serializers = new WeakMap<Terminal, SerializeAddon>();
const writeBatchers = new WeakMap<Terminal, XtermWriteBatcher>();
const pendingSuspensions = new Map<string, { cancel(): void }>();
const detachedStreams = new Map<string, () => void>();
const nativeTransitions = new Map<string, Promise<TerminalCreateResult>>();
export const XTERM_WRITE_HIGH_WATERMARK_CHARS = 256 * 1024;
export const XTERM_WRITE_FALLBACK_DELAY_MS = 8;
export const XTERM_WRITE_RAF_FALLBACK_DELAY_MS = 50;

export interface XtermWriteBatcher {
  write(chunk: string): void;
  flush(): void;
  clear(): void;
  dispose(): void;
  readonly pendingChars: number;
}

export function createXtermWriteBatcher(
  target: Pick<Terminal, 'write'>,
  highWatermarkChars = XTERM_WRITE_HIGH_WATERMARK_CHARS,
): XtermWriteBatcher {
  let chunks: string[] = [];
  let bufferedChars = 0;
  let scheduled = false;
  let rafId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let flushToken = 0;
  let disposed = false;

  const cancelScheduled = (): void => {
    flushToken += 1;
    if (rafId !== null) {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(rafId);
      }
      rafId = null;
    }
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    scheduled = false;
  };

  const flush = (): void => {
    cancelScheduled();
    if (disposed || chunks.length === 0) return;
    const payload = chunks.length === 1 ? chunks[0]! : chunks.join('');
    chunks = [];
    bufferedChars = 0;
    target.write(payload);
  };

  const schedule = (): void => {
    if (scheduled) return;
    scheduled = true;
    const token = ++flushToken;
    if (typeof globalThis.requestAnimationFrame === 'function') {
      try {
        const id = globalThis.requestAnimationFrame(() => {
          if (flushToken !== token) return;
          rafId = null;
          flush();
        });
        if (flushToken !== token) return;
        rafId = id;
      } catch {
        if (flushToken !== token) return;
        rafId = null;
      }
    }
    const delayMs = rafId !== null ? XTERM_WRITE_RAF_FALLBACK_DELAY_MS : XTERM_WRITE_FALLBACK_DELAY_MS;
    const timerId = setTimeout(() => {
      if (flushToken !== token) return;
      timeoutId = null;
      flush();
    }, delayMs);
    if (flushToken !== token) {
      clearTimeout(timerId);
      return;
    }
    timeoutId = timerId;
  };

  return {
    get pendingChars(): number {
      return bufferedChars;
    },
    write(chunk: string): void {
      if (disposed || chunk.length === 0) return;
      chunks.push(chunk);
      bufferedChars += chunk.length;
      if (bufferedChars >= highWatermarkChars) {
        flush();
        return;
      }
      schedule();
    },
    flush,
    clear(): void {
      cancelScheduled();
      chunks = [];
      bufferedChars = 0;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      cancelScheduled();
      chunks = [];
      bufferedChars = 0;
    },
  };
}

function getWriteBatcher(terminal: Terminal): XtermWriteBatcher {
  let batcher = writeBatchers.get(terminal);
  if (!batcher) {
    batcher = createXtermWriteBatcher(terminal);
    writeBatchers.set(terminal, batcher);
  }
  return batcher;
}

function writeToXterm(entry: XtermEntry, data: string): void {
  getWriteBatcher(entry.terminal).write(data);
}

function flushXtermEntry(entry: XtermEntry): void {
  writeBatchers.get(entry.terminal)?.flush();
}

function disposeXtermEntryBatcher(entry: XtermEntry): void {
  writeBatchers.get(entry.terminal)?.dispose();
  writeBatchers.delete(entry.terminal);
}

export function flushXtermWrites(tabId: string): void {
  const entry = pool.get(tabId);
  if (entry) flushXtermEntry(entry);
}
type TransitionResult = TerminalCreateResult & { replayFailure?: { error: unknown } };
type ObserveReplay = (replay: Promise<TerminalReplayPage | undefined>) => void;
interface ReplayState {
  entry: XtermEntry;
  revision: XtermEntry['ptyAttachmentRevision'];
  generation: string | undefined;
  live: Array<{ generation: string; sequence: number; chunk: string }>;
  draining: boolean;
  recheck: boolean;
  reattach: boolean;
  liveExit?: TerminalExitEvent;
}
const replayInFlight = new Map<string, ReplayState & { done: Promise<TerminalReplayPage | undefined> }>();
const MAX_LIVE_REPLAY_CHUNKS = 256;
const exits = new Map<string, { generation: string | undefined; exit: TerminalExitInfo }>();
const exitListeners = new Map<string, Set<(exit: TerminalExitInfo | null) => void>>();

const DEFAULT_OPTIONS: ITerminalOptions = {
  fontFamily: DEFAULT_TERMINAL_FONT_FAMILY,
  fontSize: DEFAULT_APPEARANCE_SETTINGS.terminalSize,
  lineHeight: 1.2,
  cursorBlink: true,
  cursorStyle: 'block',
  scrollback: 5000,
  allowProposedApi: false,
  theme: { ...TERMINAL_CANVAS },
};

export function getOrCreateXterm(tabId: string): XtermEntry {
  detachedStreams.get(tabId)?.();
  pendingSuspensions.get(tabId)?.cancel();
  let entry = pool.get(tabId);
  if (entry) {
    if (entry.needsHostRestore) entry.ptyAttached = false;
    return entry;
  }
  const terminal = new Terminal(DEFAULT_OPTIONS);
  const fitAddon = new FitAddon();
  const webLinks = new WebLinksAddon(openTerminalExternalLink);
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(webLinks);
  const serializer = new SerializeAddon();
  terminal.loadAddon(serializer);
  serializers.set(terminal, serializer);
  attachSelectionCopyShortcut(terminal);
  entry = {
    terminal,
    fitAddon,
    lastSize: { cols: 80, rows: 24 },
    ptyAttached: false,
  };
  pool.set(tabId, entry);
  const snapshot = snapshots.get(tabId);
  if (snapshot) {
    snapshots.delete(tabId);
    entry.lastSize = snapshot.lastSize;
    entry.needsHostRestore = Boolean(snapshot.output?.generation && typeof window.electronAPI.terminal.read === 'function');
    entry.ptyAttached = !entry.needsHostRestore && snapshot.ptyAttached;
    entry.output = snapshot.output;
    terminal.resize(snapshot.lastSize.cols, snapshot.lastSize.rows);
    const restoredEntry = entry;
    entry.restored = new Promise(resolve => terminal.write(snapshot.data, () => {
      terminal.scrollToLine(snapshot.viewportY);
      restoredEntry.restored = undefined;
      resolve();
    }));
  }
  return entry;
}

function currentGeneration(tabId: string): string | undefined {
  return (pool.get(tabId)?.output ?? snapshots.get(tabId)?.output)?.generation || undefined;
}

export function getXtermExit(tabId: string): TerminalExitInfo | null {
  const record = exits.get(tabId);
  return record && record.generation === currentGeneration(tabId) ? record.exit : null;
}

export function setXtermExit(tabId: string, exit: TerminalExitInfo | null, generation?: string): void {
  if (!exit) {
    exits.delete(tabId);
    return;
  }
  if (generation !== currentGeneration(tabId)) return;
  exits.set(tabId, { generation, exit });
  for (const listener of exitListeners.get(tabId) ?? []) listener(exit);
}

function setOutputGeneration(tabId: string, entry: XtermEntry, generation: string): NonNullable<XtermEntry['output']> {
  if (entry.output?.generation === generation) return entry.output;
  flushXtermEntry(entry);
  const output = { generation, cursor: 0 };
  entry.output = output;
  pendingSuspensions.get(tabId)?.cancel();
  if (exits.has(tabId) && !getXtermExit(tabId)) {
    exits.delete(tabId);
    for (const listener of exitListeners.get(tabId) ?? []) listener(null);
  }
  return output;
}

export function onXtermExit(tabId: string, listener: (exit: TerminalExitInfo | null) => void): () => void {
  let listeners = exitListeners.get(tabId);
  if (!listeners) exitListeners.set(tabId, listeners = new Set());
  listeners.add(listener);
  const current = getXtermExit(tabId);
  if (current) listener(current);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) exitListeners.delete(tabId);
  };
}

export function restartXterm(params: TerminalCreateParams): Promise<TransitionResult> {
  const entry = pool.get(params.id);
  return transitionXterm(params.id, async () => {
    try {
      return await window.electronAPI.terminal.restart(params.id);
    } catch (error) {
      if (!entry || pool.get(params.id) !== entry) throw error;
      const code = extractIpcError(error)?.code;
      if (code === 'TERMINAL_SPAWN_FAILED' || code === 'TERMINAL_SHELL_NOT_FOUND'
        || code === 'TERMINAL_NOT_FOUND' || code === 'TERMINAL_ALREADY_DISPOSED') {
        entry.ptyAttached = false;
      }
      if (code !== 'TERMINAL_NOT_FOUND' && code !== 'TERMINAL_ALREADY_DISPOSED') throw error;
      return window.electronAPI.terminal.create(params);
    }
  });
}

export function attachXterm(params: TerminalCreateParams): Promise<TransitionResult> {
  return transitionXterm(params.id, () => window.electronAPI.terminal.create(params));
}

async function transitionXterm(tabId: string, invoke: () => Promise<TerminalCreateResult>): Promise<TransitionResult> {
  const entry = pool.get(tabId);
  const attachmentRevision = entry?.ptyAttachmentRevision;
  const isCurrentAttachment = (candidate: XtermEntry | undefined): candidate is XtermEntry =>
    candidate !== undefined && pool.get(tabId) === candidate
    && candidate.ptyAttachmentRevision === attachmentRevision;
  const previousGeneration = currentGeneration(tabId);
  const previousExit = getXtermExit(tabId);
  pendingSuspensions.get(tabId)?.cancel();
  setXtermExit(tabId, null);
  let result;
  try {
    const native = invoke();
    nativeTransitions.set(tabId, native);
    try {
      result = await native;
    } finally {
      if (nativeTransitions.get(tabId) === native) nativeTransitions.delete(tabId);
    }
  } catch (error) {
    if (isCurrentAttachment(entry) && currentGeneration(tabId) === previousGeneration && !getXtermExit(tabId)) {
      setXtermExit(tabId, previousExit, previousGeneration);
      if (previousExit && /terminal session already exists \(exited\)/.test(String(error))) entry.ptyAttached = true;
      if (previousExit && detachedStreams.has(tabId)) detachXterm(tabId);
    }
    throw error;
  }
  if (isCurrentAttachment(entry)) {
    entry.needsHostRestore = false;
    entry.ptyAttached = true;
    const generation = result.generation;
    if (generation) {
      setOutputGeneration(tabId, entry, generation);
      try {
        const page = await startReplay(tabId, entry, generation).done;
        if (page && (page.session || page.generation !== generation)) {
          return { ...result, ...page.session, generation: page.generation, cols: page.session?.cols, rows: page.session?.rows };
        }
      } catch (error) {
        const current = entry.output?.generation;
        const grid = current === generation ? { cols: result.cols, rows: result.rows } : { cols: undefined, rows: undefined };
        return { ...result, ...grid, generation: current, replayFailure: { error } };
      }
    }
  }
  return result;
}

export function restoreHostXterm(tabId: string, entry: XtermEntry): Promise<TerminalReplayPage | undefined> {
  return startReplay(tabId, entry, undefined, true).done;
}

export async function recoverHostXterm(tabId: string, entry: XtermEntry): Promise<TerminalReplayPage | undefined> {
  const revision = entry.ptyAttachmentRevision;
  const replay = replayInFlight.get(tabId);
  if (replay?.entry === entry && replay.revision === revision) await replay.done.catch(() => undefined);
  if (pool.get(tabId) !== entry || entry.ptyAttachmentRevision !== revision) return;
  if (entry.needsHostRestore) return restoreHostXterm(tabId, entry);
  const generation = entry.output?.generation;
  if (!entry.ptyAttached || !generation) return;
  return startReplay(tabId, entry, generation).done;
}

function startReplay(tabId: string, entry: XtermEntry, generation?: string, reattach = false) {
  const revision = entry.ptyAttachmentRevision;
  const current = replayInFlight.get(tabId);
  if (current?.entry === entry && current.draining && current.revision === revision && current.reattach === reattach
    && (reattach || current.generation === generation)) return current;
  const state: ReplayState = { entry, revision, generation, live: [], draining: true, recheck: false, reattach };
  const native = reattach ? nativeTransitions.get(tabId) : undefined;
  const done = Promise.resolve(native).catch(() => undefined).then(() => replayTerminal(tabId, state)).finally(() => {
    if (replayInFlight.get(tabId) === state) replayInFlight.delete(tabId);
  });
  const replay = Object.assign(state, { done });
  replayInFlight.set(tabId, replay);
  return replay;
}

function writeOutput(entry: XtermEntry, data: string, generation: string, sequence: number): 'gap' | void {
  const output = entry.output;
  if (output?.generation !== generation || sequence <= output.cursor) return;
  if (sequence > output.cursor + 1) return 'gap';
  writeToXterm(entry, data);
  output.cursor = sequence;
}

function getCurrentReplay(tabId: string, entry: XtermEntry) {
  const replay = replayInFlight.get(tabId);
  if (replay?.entry === entry && replay.draining && replay.revision === entry.ptyAttachmentRevision) return replay;
}

function backfill(tabId: string, entry: XtermEntry, observe?: ObserveReplay) {
  if (pool.get(tabId) !== entry || !entry.ptyAttached || !entry.output?.generation
    || entry.needsHostRestore || typeof window.electronAPI.terminal.read !== 'function') return;
  const replay = startReplay(tabId, entry, entry.output.generation);
  if (observe) observe(replay.done);
  else void replay.done.catch(() => log.warn('terminal output backfill failed'));
  return replay;
}

export function receiveXtermData(entry: XtermEntry, event: TerminalDataEvent, observe?: ObserveReplay): void {
  const { generation, sequence } = event;
  if (!generation || sequence === undefined) {
    writeToXterm(entry, event.chunk);
    return;
  }
  let replay = getCurrentReplay(event.id, entry);
  if (!replay) {
    if (!entry.ptyAttached || (entry.output?.generation === generation
      && writeOutput(entry, event.chunk, generation, sequence) !== 'gap')) return;
    replay = backfill(event.id, entry, observe);
  } else if (replay.generation !== undefined && replay.generation !== generation) {
    replay.recheck = true;
  }
  if (!replay) return;
  replay.live.push({ generation, sequence, chunk: event.chunk });
  if (replay.live.length > MAX_LIVE_REPLAY_CHUNKS) replay.live.shift();
}

export function isCurrentXtermExit(entry: XtermEntry, event: TerminalExitEvent): boolean {
  return (event.generation || undefined) === (entry.output?.generation || undefined)
    && (!event.generation || entry.ptyAttached);
}

export function receiveXtermExit(entry: XtermEntry, event: TerminalExitEvent, observe?: ObserveReplay): boolean {
  if (event.generation) {
    const replay = getCurrentReplay(event.id, entry);
    if (replay?.reattach || !isCurrentXtermExit(entry, event)) {
      if (!replay) backfill(event.id, entry, observe);
      else if (replay.generation === undefined || replay.generation === event.generation) replay.liveExit = event;
      else replay.recheck = true;
      return false;
    }
  }
  if (!isCurrentXtermExit(entry, event)) return false;
  flushXtermEntry(entry);
  setXtermExit(event.id, event.exit, event.generation || undefined);
  return true;
}

async function replayTerminal(tabId: string, state: ReplayState): Promise<TerminalReplayPage | undefined> {
  const { entry, live } = state;
  if (typeof window.electronAPI.terminal.read !== 'function') return;
  const isCurrentReplay = () => replayInFlight.get(tabId) === state
    && pool.get(tabId) === entry && entry.ptyAttachmentRevision === state.revision;
  if (!isCurrentReplay()) return;
  let generation = state.generation;
  let sessionPage: TerminalReplayPage | undefined;
  let exit: TerminalExitInfo | null = null;
  let previousGapCursor: number | undefined;
  for (let page = 0; page < 64; page += 1) {
    state.recheck = false;
    const cursor = entry.output?.cursor ?? 0;
    const requestedGeneration = generation ?? entry.output?.generation;
    let result;
    try {
      result = state.reattach && page === 0
        ? await window.electronAPI.terminal.read(tabId, cursor, requestedGeneration, true)
        : await window.electronAPI.terminal.read(tabId, cursor, requestedGeneration);
    } catch (error) {
      if (isCurrentReplay()) throw error;
      return;
    }
    if (!isCurrentReplay() || !result.generation
      || (requestedGeneration !== undefined && requestedGeneration !== result.generation && !result.resetRequired)) return;
    if (result.session || sessionPage?.generation !== result.generation) sessionPage = result;
    const unknownGeneration = generation === undefined;
    generation = result.generation;
    state.generation = generation;
    const replacedGeneration = entry.output?.generation !== generation;
    const output = setOutputGeneration(tabId, entry, generation);
    const chunks = result.chunks ?? [];
    if (result.resetRequired) {
      const oldest = chunks[0]?.sequence;
      output.cursor = Math.max(output.cursor, oldest === undefined ? result.cursor : oldest - 1);
    }
    for (const chunk of chunks) {
      writeOutput(entry, chunk.data, generation, chunk.sequence);
    }
    exit = result.exit;
    if (unknownGeneration && live.some(event => event.generation !== generation)) state.recheck = true;
    if (state.liveExit && state.liveExit.generation !== generation) {
      state.liveExit = undefined;
      state.recheck = true;
    }
    live.sort((left, right) => left.sequence - right.sequence);
    let consumed = 0;
    for (const event of live) {
      if (writeOutput(entry, event.chunk, event.generation, event.sequence) === 'gap') break;
      consumed++;
    }
    live.splice(0, consumed);
    if (replacedGeneration) previousGapCursor = undefined;
    if (state.recheck || (result.hasMore && (replacedGeneration || output.cursor > cursor))) continue;
    if (live.length === 0 || previousGapCursor === output.cursor) break;
    previousGapCursor = output.cursor;
  }
  if (isCurrentReplay()) flushXtermEntry(entry);
  state.draining = false;
  if (state.reattach) {
    const liveExit = state.liveExit;
    setXtermExit(tabId, liveExit && liveExit.generation === generation ? liveExit.exit : exit, generation || undefined);
    entry.needsHostRestore = false;
    entry.ptyAttached = true;
  } else if (exit && !getXtermExit(tabId)) {
    setXtermExit(tabId, exit, generation || undefined);
  }
  return sessionPage;
}

export function detachXterm(tabId: string): void {
  detachedStreams.get(tabId)?.();
  const detached = pool.get(tabId);
  if (!detached) return;
  flushXtermEntry(detached);
  if (detached.output?.generation && typeof window.electronAPI.terminal.read === 'function') {
    detached.needsHostRestore = true;
    detached.ptyAttachmentRevision = (detached.ptyAttachmentRevision ?? 0) + 1;
  }
  if (getXtermExit(tabId)) {
    void suspendExitedXterm(tabId);
    return;
  }
  const offData = window.electronAPI.terminal.onData((event: TerminalDataEvent) => {
    const entry = pool.get(tabId);
    if (entry && event.id === tabId) receiveXtermData(entry, event);
  });
  const offExit = window.electronAPI.terminal.onExit((event: TerminalExitEvent) => {
    const entry = pool.get(tabId);
    if (!entry || event.id !== tabId || !receiveXtermExit(entry, event)) return;
    stop();
    void suspendExitedXterm(tabId);
  });
  const stop = () => {
    offData();
    offExit();
    detachedStreams.delete(tabId);
  };
  detachedStreams.set(tabId, stop);
}

export function suspendExitedXterm(tabId: string): Promise<boolean> {
  const entry = pool.get(tabId);
  if (!entry) return Promise.resolve(false);
  pendingSuspensions.get(tabId)?.cancel();
  flushXtermEntry(entry);
  return new Promise((resolve) => {
    const request = { cancel() { pendingSuspensions.delete(tabId); resolve(false); } };
    pendingSuspensions.set(tabId, request);
    entry.terminal.write('', () => {
      if (pendingSuspensions.get(tabId) !== request || pool.get(tabId) !== entry) {
        resolve(false);
        return;
      }
      pendingSuspensions.delete(tabId);
      try {
        snapshots.set(tabId, {
          data: new TextEncoder().encode(serializers.get(entry.terminal)!.serialize()),
          lastSize: { cols: entry.terminal.cols, rows: entry.terminal.rows },
          ptyAttached: entry.ptyAttached,
          viewportY: entry.terminal.buffer.active.viewportY,
          output: entry.output,
        });
      } catch {
        snapshots.delete(tabId);
        resolve(false);
        return;
      }
      pool.delete(tabId);
      disposeXtermEntryBatcher(entry);
      try { entry.terminal.dispose(); } catch { }
      resolve(true);
    });
  });
}

export function openTerminalExternalLink(_event: MouseEvent, uri: string): void {
  void window.electronAPI
    .openExternal(uri)
    .then((result) => {
      if (!result.success) {
        log.warn('terminal link open rejected or failed');
      }
    })
    .catch(() => {
      log.warn('terminal link open IPC failed');
    });
}

export function disposeXterm(tabId: string): void {
  detachedStreams.get(tabId)?.();
  exits.delete(tabId);
  snapshots.delete(tabId);
  replayInFlight.delete(tabId);
  nativeTransitions.delete(tabId);
  pendingSuspensions.get(tabId)?.cancel();
  const entry = pool.get(tabId);
  if (!entry) return;
  pool.delete(tabId);
  disposeXtermEntryBatcher(entry);
  try {
    entry.terminal.dispose();
  } catch {
  }
}

export function __resetPoolForTesting(): void {
  for (const id of new Set([...pool.keys(), ...snapshots.keys(), ...exits.keys()])) disposeXterm(id);
  snapshots.clear();
  pendingSuspensions.clear();
  exitListeners.clear();
  replayInFlight.clear();
  nativeTransitions.clear();
}

export function attachSelectionCopyShortcut(terminal: Terminal): void {
  terminal.attachCustomKeyEventHandler((event: KeyboardEvent) => {
    if (!isCopyShortcut(event)) return true;
    if (!terminal.hasSelection()) return true;

    event.preventDefault();
    void navigator.clipboard.writeText(terminal.getSelection());
    return false;
  });
}

function isCopyShortcut(event: KeyboardEvent): boolean {
  if (event.type !== 'keydown') return false;
  if (event.key.toLowerCase() !== 'c') return false;
  if (event.altKey || event.shiftKey) return false;
  const isMac = typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';
  return isMac ? event.metaKey : event.ctrlKey || event.metaKey;
}
