/**
 * xtermPool —— per-tab xterm.js Terminal 实例池。
 *
 * 普通 tab 切换保留挂载并隐藏,任务切换等路径仍可能卸载 TabBody,
 * 但 PTY 在 main 进程仍然存活。如果每次重新挂载都重建 xterm Terminal,scrollback
 * (用户看过的输出历史)就丢了。pool 把 Terminal 实例跟 tabId 绑定,跨 mount/unmount
 * 复用。已退出且隐藏的实例转为紧凑快照；关闭 tab 时连快照一起释放。
 *
 * 跟 web-browser plugin 的 BrowserWebviewPool 同款思路,但简单很多——xterm
 * Terminal 只是个 JS 对象,没有像 webview 那样必须保活的 DOM,挂到哪个 div
 * 都能 open()。所以 pool 只存"实例本体 + addons + 上次 fit 的尺寸",不存 DOM。
 *
 * Terminal 实例首次创建时,主题色取 `TERMINAL_CANVAS`(./terminalCanvasColors):
 * 终端是固定深色画布,不跟随 Light / Dark,见 exceptions/color.md「Terminal canvas」。
 */

// xterm.js 自带的样式表 —— 必须 import,否则 xterm 内部用来接键盘/IME 输入的
// `.xterm-helper-textarea` 不会被隐藏,会以浏览器默认 textarea 样式(白底带边框)
// 浮在终端顶部,把粘贴/输入字符可见地"漏"出来。Vite 会把这条 CSS 自动注入到
// document.head,不需要额外配置。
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
const pendingSuspensions = new Map<string, { cancel(): void }>();
const detachedStreams = new Map<string, () => void>();
const nativeTransitions = new Map<string, Promise<TerminalCreateResult>>();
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
  // Codex 同款字号 / 字体;cursorBlink 跟 iTerm 默认行为对齐。
  fontFamily: DEFAULT_TERMINAL_FONT_FAMILY,
  fontSize: DEFAULT_APPEARANCE_SETTINGS.terminalSize,
  lineHeight: 1.2,
  cursorBlink: true,
  cursorStyle: 'block',
  // scrollback 默认 1000,放大到 5000 给 long-running 任务多一点回溯空间。
  scrollback: 5000,
  // 允许 OSC 8 超链接(WebLinksAddon 也会处理裸 URL)
  allowProposedApi: false,
  // 固定深色画布,不跟随主题;取值与面板底色同源(exceptions/color.md「Terminal canvas」)。
  theme: { ...TERMINAL_CANVAS },
};

/** 获取或创建某个 tabId 的 xterm 实例。重复调用同 id 返回同一个。 */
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
  // xterm's default link handler uses `window.open()`. In an Electron
  // renderer that creates a popup window, which is intentionally blocked by
  // the app's window policy and leaves terminal links inert. Route the click
  // through the existing main-process URL allowlist instead.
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
    // A retained grid and cursor restore scrollback. One Host read on redisplay
    // confirms the PTY and doubles as the first replay page and window reattach.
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

/** Exit state belongs to the current PTY within this renderer lifetime. */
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
  const output = { generation, cursor: 0 };
  entry.output = output;
  pendingSuspensions.get(tabId)?.cancel();
  // A page may report the previous shell's exit while Restart awaits its reply.
  if (exits.has(tabId) && !getXtermExit(tabId)) {
    exits.delete(tabId);
    for (const listener of exitListeners.get(tabId) ?? []) listener(null);
  }
  return output;
}

/** Observe native exits, generation changes and failed-transition rollback. */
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

/** Clear the old exit before IPC so an unmount keeps receiving the new shell's events. */
export function restartXterm(params: TerminalCreateParams): Promise<TransitionResult> {
  const entry = pool.get(params.id);
  return transitionXterm(params.id, async () => {
    try {
      return await window.electronAPI.terminal.restart(params.id);
    } catch (error) {
      // A failed native restart can already have disposed the old PTY. Do not
      // reuse its attachment marker or recreate a tab closed while IPC waited.
      if (!entry || pool.get(params.id) !== entry) throw error;
      const code = extractIpcError(error)?.code;
      if (code === 'TERMINAL_SPAWN_FAILED' || code === 'TERMINAL_SHELL_NOT_FOUND'
        || code === 'TERMINAL_NOT_FOUND' || code === 'TERMINAL_ALREADY_DISPOSED') {
        entry.ptyAttached = false;
      }
      if (code !== 'TERMINAL_NOT_FOUND' && code !== 'TERMINAL_ALREADY_DISPOSED') throw error;
      // Retry is an explicit user action. Only a confirmed missing session
      // falls back to create; a still-running PTY is never restarted implicitly.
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
    // Closing the tab or a newer native exit must win over this stale request.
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
  // Wait only for the native command. The earlier view's replay may still
  // be pending or discarded, and does not establish the Host state.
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
  // Only advance across contiguous output so replay can recover missing chunks.
  if (sequence > output.cursor + 1) return 'gap';
  entry.terminal.write(data);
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
    entry.terminal.write(event.chunk);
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
  // Live frames may arrive before the earlier pages. Bound this queue like the Host ring.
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
  setXtermExit(event.id, event.exit, event.generation || undefined);
  return true;
}

async function replayTerminal(tabId: string, state: ReplayState): Promise<TerminalReplayPage | undefined> {
  const { entry, live } = state;
  if (typeof window.electronAPI.terminal.read !== 'function') return;
  // The state object uniquely identifies this read flight, including when the
  // same tab and xterm are attached again before an older response returns.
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
    // Only Host's explicit ring reset can skip a prefix it no longer retains.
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
    // A burst may have evicted the prefix of the live queue. Read again from
    // the gap within this flight, stopping if the Host cannot move the cursor.
    if (live.length === 0 || previousGapCursor === output.cursor) break;
    previousGapCursor = output.cursor;
  }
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

/** Keep receiving output while a running tab's body is unmounted. */
export function detachXterm(tabId: string): void {
  detachedStreams.get(tabId)?.();
  const detached = pool.get(tabId);
  if (!detached) return;
  if (detached.output?.generation && typeof window.electronAPI.terminal.read === 'function') {
    // The view can return before serialization finishes. Reconcile that
    // retained entry too, and invalidate replies addressed to the old view.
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

/** Only call for an exited, hidden terminal. Keep ANSI history, release its renderer. */
export function suspendExitedXterm(tabId: string): Promise<boolean> {
  const entry = pool.get(tabId);
  if (!entry) return Promise.resolve(false);
  pendingSuspensions.get(tabId)?.cancel();
  return new Promise((resolve) => {
    const request = { cancel() { pendingSuspensions.delete(tabId); resolve(false); } };
    pendingSuspensions.set(tabId, request);
    // PTY exit can arrive before xterm finishes parsing its last output batch.
    entry.terminal.write('', () => {
      if (pendingSuspensions.get(tabId) !== request || pool.get(tabId) !== entry) {
        resolve(false);
        return;
      }
      pendingSuspensions.delete(tabId);
      try {
        snapshots.set(tabId, {
          // Store compact UTF-8 bytes, not the serializer's per-cell string ropes.
          data: new TextEncoder().encode(serializers.get(entry.terminal)!.serialize()),
          lastSize: { cols: entry.terminal.cols, rows: entry.terminal.rows },
          ptyAttached: entry.ptyAttached,
          viewportY: entry.terminal.buffer.active.viewportY,
          output: entry.output,
        });
      } catch {
        // Retain the live view if serialization fails; never discard history.
        snapshots.delete(tabId);
        resolve(false);
        return;
      }
      pool.delete(tabId);
      try { entry.terminal.dispose(); } catch { /* Snapshot remains recoverable. */ }
      resolve(true);
    });
  });
}

/**
 * Open a link detected in the terminal through the privileged host bridge.
 *
 * The main-process `shell:open-external` handler validates the URL protocol
 * before delegating to the operating system, so the renderer never opens
 * arbitrary terminal output directly.
 */
export function openTerminalExternalLink(_event: MouseEvent, uri: string): void {
  void window.electronAPI
    .openExternal(uri)
    .then((result) => {
      if (!result.success) {
        // Do not log the URL: terminal output may contain sensitive query parameters.
        log.warn('terminal link open rejected or failed');
      }
    })
    .catch(() => {
      log.warn('terminal link open IPC failed');
    });
}

/** 仅供 plugin.onBeforeClose 调用：真正销毁实例 + 释放 GPU/DOM 资源。 */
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
  try {
    entry.terminal.dispose();
  } catch {
    /* swallow */
  }
}

/** 测试用 */
export function __resetPoolForTesting(): void {
  for (const id of new Set([...pool.keys(), ...snapshots.keys(), ...exits.keys()])) disposeXterm(id);
  snapshots.clear();
  pendingSuspensions.clear();
  exitListeners.clear();
  replayInFlight.clear();
  nativeTransitions.clear();
}

function attachSelectionCopyShortcut(terminal: Terminal): void {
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
  return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
}
