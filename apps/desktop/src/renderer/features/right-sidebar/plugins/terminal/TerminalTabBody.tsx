import { Button } from '@/components/ui/button';
/**
 * TerminalTabBody —— terminal tab 的 TabBody。
 *
 * 生命周期：
 *   1. 首次 mount：从 xtermPool 拿 Terminal 实例 → `terminal.open(slot)` → fit
 *      → state.created === false → IPC create PTY → patchState({ created: true })
 *      之后再次 mount(用户切回此 tab)只重挂 DOM + 重新 fit + focus，不重建 PTY
 *   2. 用户输入 → xterm onData → IPC.terminal.write(id, data)
 *   3. PTY 输出 → main 推 terminal:data event → 自己按 id filter → terminal.write(chunk)
 *   4. PTY 退出 → state.exited 填上 → 渲染 overlay (退出码 + Restart 按钮)
 *      点 Restart → IPC.terminal.restart(id) → 清 state.exited
 *   5. 隐藏 / unmount：运行中的 PTY 继续接收输出；已退出的 xterm 转为快照
 *   6. 真正销毁(关 tab 触发 plugin.onBeforeClose)：disposeXterm + IPC.terminal.dispose
 *
 * resize：ResizeObserver 监听 slot 尺寸 → fitAddon.fit() → 拿 cols/rows → IPC.terminal.resize
 *
 * 错误显示：create / restart 失败 → 在 overlay 上显示 i18n 错误文案;不阻断 UI(用户可重试)
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { RotateCw, AlertTriangle, ServerOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';
import { extractIpcError } from '@/utils/ipcError';
import type { TabKindHostContext } from '../../types';
import { getOrCreateXterm, detachXterm, getXtermExit, setXtermExit, onXtermExit, attachXterm, restartXterm, receiveXtermData, receiveXtermExit, recoverHostXterm, restoreHostXterm, type XtermEntry } from './lib/xtermPool';
import { TERMINAL_CANVAS } from './lib/terminalCanvasColors';
import { createTerminalFontController } from './lib/terminalFont';
import { useTerminalFontSettings } from './lib/useTerminalFontSettings';
import type {
  TerminalCreateResult,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalReplayPage,
} from '../../../../../shared/terminal-bridge';
import type { TerminalState } from './index';

interface Props {
  state: TerminalState;
  ctx: TabKindHostContext;
  active?: boolean;
  /** Keep the PTY at its last usable dimensions while the sidebar is collapsed. */
  shellVisible?: boolean;
}

interface RuntimeError {
  /** i18n key,渲染时 t() 一下。 */
  i18nKey: string;
  detail: string;
  retry?: 'attach' | 'replay';
}

export function TerminalTabBody({ state, ctx, active, shellVisible = true }: Props) {
  // The PTY IPC always executes on this Desktop instance. Remote workdirs must
  // fail closed, including while device-link ownership is still unresolved.
  const isLocalSession = ctx.remoteHostId === null && ctx.deviceLinkDeviceId === null;
  if (!isLocalSession) return <RemoteTerminalUnavailable />;

  return <LocalTerminalTabBody state={state} ctx={ctx} active={active} shellVisible={shellVisible} />;
}

function RemoteTerminalUnavailable() {
  const { t } = useTranslation();
  return (
    <div className="flex h-full min-w-0 select-none items-center justify-center gap-2.5 bg-[var(--panel-bg)] p-6 text-left text-[var(--text-tertiary)]">
      <ServerOff aria-hidden size={18} strokeWidth={1.6} />
      <div className="max-w-[300px]">
        <div className="text-13 font-medium leading-[1.384615] text-[var(--text-primary)]">
          {t('rightSidebar.terminal.remoteUnavailableTitle')}
        </div>
        <div className="mt-[3px] text-12 leading-[1.5] text-[var(--text-secondary)]">
          {t('rightSidebar.terminal.remoteUnavailableDescription')}
        </div>
      </div>
    </div>
  );
}

function LocalTerminalTabBody({ state, ctx, active, shellVisible = true }: Props) {
  const { tabId, workdir, patchState } = ctx;
  const { t } = useTranslation();
  const { terminalFamily, terminalSize } = useTerminalFontSettings();

  const slotRef = useRef<HTMLDivElement>(null);
  const entryRef = useRef<XtermEntry | null>(null);
  const attachRequestRef = useRef<{
    entry: XtermEntry;
    revision: XtermEntry['ptyAttachmentRevision'];
  } | null>(null);
  const fontControllerRef = useRef<ReturnType<typeof createTerminalFontController> | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  /** xterm onData 的 disposer,unmount 时解订阅避免内存泄漏。 */
  const onDataDisposerRef = useRef<{ dispose(): void } | null>(null);
  /** 标记本组件实例是否还活着,异步 callback 里检查。 */
  const aliveRef = useRef(true);
  const shellVisibleRef = useRef(shellVisible);
  shellVisibleRef.current = shellVisible;
  const [exited, setRuntimeExit] = useState(() => getXtermExit(tabId) ?? state.exited);
  const [attachmentPending, setAttachmentPending] = useState(false);

  const [runtimeError, setRuntimeError] = useState<RuntimeError | null>(null);
  const [restarting, setRestarting] = useState(false);
  const visible = shellVisible && active !== false;
  const suspended = exited !== null && !restarting && !attachmentPending && !visible;

  const recoverOutput = useCallback(async (entry: XtermEntry, replay?: Promise<TerminalReplayPage | undefined>) => {
    const revision = entry.ptyAttachmentRevision;
    const generation = entry.output?.generation;
    const restoring = entry.needsHostRestore;
    const isCurrent = () => entryRef.current === entry && entry.ptyAttachmentRevision === revision;
    const previousExit = getXtermExit(tabId);
    try {
      const page = await (replay ?? recoverHostXterm(tabId, entry));
      if (!page || !isCurrent() || (entry.output && entry.output.generation !== page.generation)) return;
      const exit = getXtermExit(tabId);
      if (page.session && (restoring || generation !== page.generation)) reconcilePtySize(entry, tabId, page.session);
      setRuntimeExit(exit);
      if (exit !== previousExit) patchState({ exited: exit });
      setRuntimeError(error => error?.retry === 'replay' ? null : error);
    } catch (error) {
      if (isCurrent()) setRuntimeError(parseReplayError(error));
    }
  }, [tabId, patchState]);

  // The initiating view can unmount before restart fails. The pool's rollback
  // must reach whichever view now owns the tab, even if its DOM is suspended.
  useLayoutEffect(() => onXtermExit(tabId, setRuntimeExit), [tabId]);

  // ─── 1. xterm DOM 挂载 + IPC data/exit 订阅 ───
  // 用 useLayoutEffect 确保 paint 前 DOM 已经 attach,避免首帧空白
  useLayoutEffect(() => {
    aliveRef.current = true;
    const slot = slotRef.current;
    if (!slot || suspended) return;

    const entry = getOrCreateXterm(tabId);
    entryRef.current = entry;

    // 首次 open 把 xterm DOM 绑到 slot。之后 mount(同 tab 切走再切回)需要把
    // xterm 内部的 root element 重新 append 到当前 slot —— xterm 自己不维护
    // pool DOM,我们手动处理。
    const rootEl = (entry.terminal.element as HTMLElement | undefined);
    if (rootEl && rootEl.parentElement !== slot) {
      slot.appendChild(rootEl);
    } else if (!rootEl) {
      entry.terminal.open(slot);
    }

    // 订阅 xterm 用户输入 → 推给 main
    onDataDisposerRef.current = entry.terminal.onData((data: string) => {
      if (entry.needsHostRestore) return;
      void window.electronAPI.terminal.write(tabId, data).catch((err) => {
        console.warn('[terminal] write failed', err);
      });
    });

    // 订阅 main 推过来的 PTY 输出 / 退出,按 tabId filter
    const observeReplay = (replay: Promise<TerminalReplayPage | undefined>) => { void recoverOutput(entry, replay); };
    const offData = window.electronAPI.terminal.onData((evt: unknown) => {
      const data = evt as TerminalDataEvent;
      if (!aliveRef.current || data.id !== tabId) return;
      receiveXtermData(entry, data, observeReplay);
    });
    const offExit = window.electronAPI.terminal.onExit((evt: unknown) => {
      const ex = evt as TerminalExitEvent;
      if (!aliveRef.current || ex.id !== tabId || !receiveXtermExit(entry, ex, observeReplay)) return;
      setRuntimeExit(ex.exit);
      patchState({ exited: ex.exit });
    });
    const offRecover = window.electronAPI.terminal.onRecover?.(({ id }) => {
      if (!aliveRef.current || id !== tabId) return;
      void recoverOutput(entry);
    });

    fontControllerRef.current = createTerminalFontController(
      entry.terminal,
      () => activeRef.current !== false && shellVisibleRef.current && hasSize(slot),
      () => fitAndPushSize(entry, tabId, slot),
    );

    // 折叠侧栏或隐藏页签时保留最后可用尺寸，恢复可见后再测量。
    if (activeRef.current !== false && shellVisibleRef.current) fitNow(entry, slot);
    void entry.restored?.then(() => {
      if (aliveRef.current && entryRef.current === entry && activeRef.current !== false && shellVisibleRef.current) {
        fitAndPushSize(entry, tabId, slot);
      }
    });

    return () => {
      aliveRef.current = false;
      fontControllerRef.current?.dispose();
      fontControllerRef.current = null;
      onDataDisposerRef.current?.dispose();
      onDataDisposerRef.current = null;
      offData();
      offExit();
      offRecover?.();
      entryRef.current = null;
      detachXterm(tabId);
      // A running PTY retains its view; an exited one keeps a compact ANSI snapshot.
    };
  }, [tabId, patchState, recoverOutput, suspended]);

  // Font changes are independent from the DOM/PTY lifecycle and never focus the terminal.
  useEffect(() => {
    fontControllerRef.current?.update({ terminalFamily, terminalSize });
  }, [terminalFamily, terminalSize, tabId, patchState, suspended]);

  // ─── 2. PTY 创建 / 跨窗口 re-attach ───
  // 两种进入条件:
  //   a) state.created === false:首次创建 PTY
  //   b) state.created === true 但本 renderer 的 xterm entry 从未 attach 过
  //      (entry.ptyAttached === false):侧边栏宿主在"内嵌 ↔ 独立子窗口"间迁移,
  //      PTY 在 main 仍活着但输出 sink 绑在旧窗口的 webContents 上。
  //      ptyManager.create 是幂等 attach、可换 owner —— 再调一次把 sink 切到本窗口,
  //      输入输出即恢复(xterm scrollback 是 per-renderer 的,迁移后丢失可接受)。
  const attach = useCallback(() => {
    // Both embedded and detached sidebars retain their tab bodies when hidden.
    // Reacquire the PTY when the yielded terminal is shown again.
    if (!visible || restarting) return;
    const entry = entryRef.current;
    if (!entry) return;
    if (entry.ptyAttached) return;
    const restoring = entry.needsHostRestore;
    const revision = entry.ptyAttachmentRevision;
    const pending = attachRequestRef.current;
    if (pending?.entry === entry && pending.revision === revision) return;

    // Keep an ordinary collapse from interrupting a pending attach. A yield
    // changes the revision, so its late reply cannot update this view.
    const request = { entry, revision };
    attachRequestRef.current = request;
    setAttachmentPending(true);
    const isCurrent = () => attachRequestRef.current === request
      && entryRef.current === entry && entry.ptyAttachmentRevision === revision;
    const isReattach = state.created;
    const previousExit = getXtermExit(tabId);
    const { cols, rows } = entry.lastSize;
    const fallbackCwd = workdir || (typeof process !== 'undefined' && process.env?.HOME) || '/';
    const attachment = restoring
      ? restoreHostXterm(tabId, entry).then(page => page && {
        ...page.session, generation: page.generation, replayFailure: undefined,
      })
      : attachXterm({ id: tabId, cwd: fallbackCwd, cols, rows });
    void attachment
      .then((result) => {
        if (!result || !isCurrent() || (result.generation && entry.output?.generation !== result.generation)) return;
        entry.ptyAttached = true;
        let currentExit = getXtermExit(tabId);
        // Embedded create confirms a live PTY without an explicit generation.
        if (!result.generation && currentExit === previousExit) {
          setXtermExit(tabId, null);
          currentExit = null;
        }
        setRuntimeExit(currentExit);
        // A font can finish loading while create is in flight. Ensure the PTY
        // receives the final dimensions even if the earlier resize arrived too soon.
        reconcilePtySize(entry, tabId, result.generation ? result : { cols, rows });
        // re-attach 路径不重复 patchState —— 持久化字段没变,写一遍只是无谓 IPC。
        if (!isReattach || result.generation && (Boolean(currentExit) !== Boolean(state.exited)
          || currentExit?.code !== state.exited?.code || currentExit?.signal !== state.exited?.signal
          || result.shellDisplayName && result.shellDisplayName !== state.shellDisplayName)) {
          patchState({
            created: true,
            ...(result.shellId ? { shellId: result.shellId, shellDisplayName: result.shellDisplayName } : {}),
            exited: currentExit,
          });
        }
        setRuntimeError(result.replayFailure ? parseReplayError(result.replayFailure.error) : null);
      })
      .catch((err: unknown) => {
        if (!isCurrent()) return;
        // The existing create contract rejects an exited PTY. Its failure still
        // confirms that a remembered exit was not superseded by a live restart.
        if (previousExit && /terminal session already exists \(exited\)/.test(String(err))) {
          entry.ptyAttached = true;
          setRuntimeError(null);
        } else {
          setRuntimeError(restoring ? parseReplayError(err) : { ...parseError(err), retry: 'attach' });
        }
      })
      .finally(() => {
        if (attachRequestRef.current !== request) return;
        attachRequestRef.current = null;
        if (aliveRef.current) setAttachmentPending(false);
      });
  }, [visible, state.created, state.exited, state.shellDisplayName, restarting, tabId, workdir, patchState]);

  useEffect(() => { attach(); }, [attach, exited]);

  // ─── 3. ResizeObserver → fit → IPC resize ───
  useEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    const ro = new ResizeObserver(() => {
      const entry = entryRef.current;
      if (!entry || !aliveRef.current || !shellVisibleRef.current || activeRef.current === false || !hasSize(slot)) return;
      if (!fontControllerRef.current?.flush()) fitAndPushSize(entry, tabId, slot);
    });
    ro.observe(slot);
    return () => ro.disconnect();
  }, [tabId]);

  // ─── 4. active 切换时 fit + focus(避免后台 layout 抖动)───
  useEffect(() => {
    if (!active || !shellVisible) return;
    const entry = entryRef.current;
    if (!entry) return;
    // 切到本 tab 时 fit 一下,因为后台 tab 的 layout 可能没跟上侧栏宽度变化
    const frame = requestAnimationFrame(() => {
      const slot = slotRef.current;
      if (!aliveRef.current || entryRef.current !== entry || !shellVisibleRef.current || activeRef.current === false || !slot || !hasSize(slot)) return;
      if (!fontControllerRef.current?.flush()) fitAndPushSize(entry, tabId, slot);
      entry.terminal.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, shellVisible, tabId]);

  const awaitingExitConfirmation = attachmentPending
    && (entryRef.current?.needsHostRestore || !getXtermExit(tabId));

  // ─── 5. Restart 按钮 handler ───
  const onRestart = useCallback(async () => {
    if (restarting || awaitingExitConfirmation) return;
    const entry = entryRef.current;
    const revision = entry?.ptyAttachmentRevision;
    const isCurrent = () => aliveRef.current && entryRef.current === entry && entry?.ptyAttachmentRevision === revision;
    setRestarting(true);
    setRuntimeError(null);
    try {
      const result = await restartXterm({
        id: tabId,
        cwd: workdir || (typeof process !== 'undefined' && process.env?.HOME) || '/',
        ...entry?.lastSize,
      });
      if (!isCurrent() || (result.generation && entry?.output?.generation !== result.generation)) return;
      const currentExit = getXtermExit(tabId);
      setRuntimeExit(currentExit);
      // The exited PTY ignored font-driven resizes. Restart uses its old grid,
      // so resend the latest usable size even when the renderer has not changed.
      // Do not measure a hidden or collapsed panel just to synchronize restart.
      if (entry) reconcilePtySize(entry, tabId, result);
      patchState({
        created: true,
        shellId: result.shellId,
        shellDisplayName: result.shellDisplayName,
        exited: currentExit,
      });
      if (result.replayFailure) setRuntimeError(parseReplayError(result.replayFailure.error));
      // xterm 自身的 scrollback 保留;新 PTY 输出会继续 append
    } catch (err) {
      if (!isCurrent()) return;
      if (entry?.ptyAttached && entry.output?.generation && !extractIpcError(err)) {
        setRuntimeError(parseReplayError(err));
        await recoverOutput(entry);
      } else {
        setRuntimeError(parseError(err));
      }
    } finally {
      if (aliveRef.current) setRestarting(false);
    }
  }, [restarting, awaitingExitConfirmation, tabId, workdir, patchState, recoverOutput]);

  // 渲染:slot 撑满,exited / runtimeError 在上面叠一层 overlay。
  // 底色与 xterm 主题同源,固定深色、不跟随主题(exceptions/color.md「Terminal canvas」)。
  return (
    <div className="relative h-full w-full" style={{ backgroundColor: TERMINAL_CANVAS.background }}>
      <div ref={slotRef} className="absolute top-2 bottom-0 left-2 right-2" />
      {exited != null && !runtimeError && !awaitingExitConfirmation && (
        <ExitedOverlay
          exit={exited}
          restarting={restarting}
          onRestart={onRestart}
          t={t}
        />
      )}
      {runtimeError != null && (
        <ErrorOverlay
          message={t(runtimeError.i18nKey, { detail: runtimeError.detail })}
          restarting={restarting || attachmentPending}
          onRetry={runtimeError.retry === 'attach' ? attach : runtimeError.retry === 'replay' ? () => {
            const entry = entryRef.current;
            if (entry) void recoverOutput(entry);
          } : onRestart}
          retry={Boolean(runtimeError.retry)}
          t={t}
        />
      )}
    </div>
  );
}

// ───────── helpers ─────────

function hasSize(slot: HTMLElement): boolean {
  return slot.clientWidth > 0 && slot.clientHeight > 0;
}

function fitNow(entry: XtermEntry, slot: HTMLElement): void {
  if (entry.restored || !hasSize(slot)) return;
  try {
    entry.fitAddon.fit();
    entry.lastSize = { cols: entry.terminal.cols, rows: entry.terminal.rows };
  } catch {
    /* slot 可能还没尺寸,忽略 */
  }
}

function reconcilePtySize(
  entry: XtermEntry,
  tabId: string,
  actual: Pick<TerminalCreateResult, 'cols' | 'rows'> & { replayFailure?: unknown },
): void {
  const { cols, rows } = entry.lastSize;
  if (!entry.ptyAttached || getXtermExit(tabId)
    || (actual.replayFailure && (actual.cols === undefined || actual.rows === undefined))
    || !Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1
    || (cols === actual.cols && rows === actual.rows)) return;
  void window.electronAPI.terminal.resize(tabId, cols, rows).catch(() => undefined);
}

function fitAndPushSize(entry: XtermEntry, tabId: string, slot: HTMLElement): void {
  if (entry.restored || !hasSize(slot)) return;
  try {
    entry.fitAddon.fit();
  } catch {
    return;
  }
  const cols = entry.terminal.cols;
  const rows = entry.terminal.rows;
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) return;
  if (cols === entry.lastSize.cols && rows === entry.lastSize.rows) return;
  entry.lastSize = { cols, rows };
  // create/reattach will reconcile these dimensions once it has an owner.
  if (!entry.ptyAttached) return;
  void window.electronAPI.terminal.resize(tabId, cols, rows).catch(() => {
    /* 已 disposed 的 session 静默忽略 */
  });
}

function parseError(err: unknown): RuntimeError {
  const message = err instanceof Error ? err.message : String(err);
  if (/TERMINAL_SHELL_NOT_FOUND/.test(message)) {
    return { i18nKey: 'rightSidebar.terminal.shellNotFound', detail: message };
  }
  if (/TERMINAL_SPAWN_FAILED/.test(message)) {
    return { i18nKey: 'rightSidebar.terminal.spawnFailed', detail: message };
  }
  return { i18nKey: 'rightSidebar.terminal.spawnFailed', detail: message };
}

function parseReplayError(error: unknown): RuntimeError {
  if (extractIpcError(error)?.code === 'TERMINAL_NOT_FOUND') return parseError(error);
  return { i18nKey: 'rightSidebar.terminal.restoreFailed', detail: '', retry: 'replay' };
}

function ExitedOverlay({
  exit,
  restarting,
  onRestart,
  t,
}: {
  exit: { code: number | null; signal: string | null };
  restarting: boolean;
  onRestart: () => void;
  t: ReturnType<typeof useTranslation>['t'];
}) {
  // node-pty reports an ordinary Unix exit as signal "0". Treat it as
  // no signal so the actual exit code remains visible; only non-zero signals
  // represent termination by signal.
  const hasTerminationSignal = exit.signal !== null && exit.signal !== '0';
  const message = hasTerminationSignal
    ? t('rightSidebar.terminal.processKilled', { signal: exit.signal })
    : t('rightSidebar.terminal.processExited', { code: exit.code ?? 0 });
  return (
    <div className="pointer-events-none absolute inset-0 flex items-end justify-center pb-6">
      <div className="pointer-events-auto flex items-center gap-3 rounded-xl border border-white/15 bg-black/80 px-4 py-2 text-sm text-white shadow-[shadow:var(--shadow-menu)] backdrop-blur">
        <span>{message}</span>
        <Button
          variant="secondary"
          size="xs"
          compact
          loading={restarting}
          type="button"
          onClick={onRestart}
          disabled={restarting}
        >
          <Spinner icon={RotateCw} size={12} spinning={restarting} />
          {t('rightSidebar.terminal.restart')}
        </Button>
      </div>
    </div>
  );
}

function ErrorOverlay({
  message,
  restarting,
  onRetry,
  retry,
  t,
}: {
  message: string;
  restarting: boolean;
  onRetry: () => void;
  retry: boolean;
  t: ReturnType<typeof useTranslation>['t'];
}) {
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <div className="pointer-events-auto flex max-w-[90%] flex-col items-center gap-2 rounded-xl border border-white/15 bg-black/80 px-4 py-3 text-sm text-white shadow-[shadow:var(--shadow-menu)] backdrop-blur">
        <div className="flex items-center gap-2 text-[var(--error-flat)]">
          <AlertTriangle size={14} />
          <span>{message}</span>
        </div>
        <Button
          variant="secondary"
          size="xs"
          compact
          loading={restarting}
          type="button"
          onClick={onRetry}
          disabled={restarting}
        >
          <Spinner icon={RotateCw} size={12} spinning={restarting} />
          {t(retry ? 'commonUi.retry' : 'rightSidebar.terminal.restart')}
        </Button>
      </div>
    </div>
  );
}
