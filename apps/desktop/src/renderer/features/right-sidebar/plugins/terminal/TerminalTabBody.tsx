import { Button } from '@/components/ui/button';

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
  shellVisible?: boolean;
}

interface RuntimeError {
  i18nKey: string;
  detail: string;
  retry?: 'attach' | 'replay';
  startFailed?: boolean;
}

export function TerminalTabBody({ state, ctx, active, shellVisible = true }: Props) {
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
  const onDataDisposerRef = useRef<{ dispose(): void } | null>(null);
  const aliveRef = useRef(true);
  const shellVisibleRef = useRef(shellVisible);
  shellVisibleRef.current = shellVisible;
  const [exited, setRuntimeExit] = useState(() => getXtermExit(tabId) ?? state.exited);
  const [attachmentPending, setAttachmentPending] = useState(false);

  const startRef = useRef({ pending: false, rejected: false });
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
    const start = startRef.current;
    const overlapsStart = start.pending;
    try {
      const page = await (replay ?? recoverHostXterm(tabId, entry));
      if (!page || !isCurrent() || (entry.output && entry.output.generation !== page.generation)) return;
      const exit = getXtermExit(tabId);
      if (page.session && (restoring || generation !== page.generation)) reconcilePtySize(entry, tabId, page.session);
      setRuntimeExit(exit);
      if (exit !== previousExit) patchState({ exited: exit });
      setRuntimeError(error => error?.retry === 'replay' ? null : error);
    } catch (error) {
      if (!isCurrent() || startRef.current !== start || start.pending || (overlapsStart && start.rejected)) return;
      setRuntimeError(current => keepStartError(current, parseReplayError(error), entry));
    }
  }, [tabId, patchState]);

  useLayoutEffect(() => onXtermExit(tabId, (exit) => {
    if (exit) slotRef.current?.removeAttribute('data-terminal-shortcut');
    setRuntimeExit(exit);
  }), [tabId]);

  useLayoutEffect(() => {
    aliveRef.current = true;
    const slot = slotRef.current;
    if (!slot || suspended) return;

    const entry = getOrCreateXterm(tabId);
    entryRef.current = entry;

    const rootEl = (entry.terminal.element as HTMLElement | undefined);
    if (rootEl && rootEl.parentElement !== slot) {
      slot.appendChild(rootEl);
    } else if (!rootEl) {
      entry.terminal.open(slot);
    }

    onDataDisposerRef.current = entry.terminal.onData((data: string) => {
      if (entry.needsHostRestore) return;
      void window.electronAPI.terminal.write(tabId, data).catch((err) => {
        console.warn('[terminal] write failed', err);
      });
    });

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
    };
  }, [tabId, patchState, recoverOutput, suspended]);

  useEffect(() => {
    fontControllerRef.current?.update({ terminalFamily, terminalSize });
  }, [terminalFamily, terminalSize, tabId, patchState, suspended]);

  const attach = useCallback(() => {
    if (!visible || restarting) return;
    const entry = entryRef.current;
    if (!entry) return;
    if (entry.ptyAttached) return;
    const restoring = entry.needsHostRestore;
    const revision = entry.ptyAttachmentRevision;
    const pending = attachRequestRef.current;
    if (pending?.entry === entry && pending.revision === revision) return;

    const request = { entry, revision };
    attachRequestRef.current = request;
    const start = restoring ? startRef.current : { pending: true, rejected: false };
    startRef.current = start;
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
        if (!result.generation && currentExit === previousExit) {
          setXtermExit(tabId, null);
          currentExit = null;
        }
        setRuntimeExit(currentExit);
        reconcilePtySize(entry, tabId, result.generation ? result : { cols, rows });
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
        if (previousExit && /terminal session already exists \(exited\)/.test(String(err))) {
          entry.ptyAttached = true;
          setRuntimeError(null);
        } else if (restoring) {
          setRuntimeError(current => keepStartError(current, parseReplayError(err), entry));
        } else {
          setRuntimeError({ ...parseError(err), retry: 'attach', startFailed: true });
        }
      })
      .finally(() => {
        if (!restoring) start.pending = false;
        if (attachRequestRef.current !== request) return;
        attachRequestRef.current = null;
        if (aliveRef.current) setAttachmentPending(false);
      });
  }, [visible, state.created, state.exited, state.shellDisplayName, restarting, tabId, workdir, patchState]);

  useEffect(() => { attach(); }, [attach, exited]);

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

  useEffect(() => {
    if (!active || !shellVisible) return;
    const entry = entryRef.current;
    if (!entry) return;
    const frame = requestAnimationFrame(() => {
      const slot = slotRef.current;
      if (slot?.dataset.terminalShortcut !== tabId || getXtermExit(tabId)) return;
      if (!aliveRef.current || entryRef.current !== entry || !shellVisibleRef.current || activeRef.current === false || !slot || !hasSize(slot)) return;
      if (!fontControllerRef.current?.flush()) fitAndPushSize(entry, tabId, slot);
      entry.terminal.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, shellVisible, tabId]);

  const awaitingExitConfirmation = attachmentPending
    && (entryRef.current?.needsHostRestore || !getXtermExit(tabId));

  const onRestart = useCallback(async () => {
    if (restarting || awaitingExitConfirmation) return;
    const entry = entryRef.current;
    const revision = entry?.ptyAttachmentRevision;
    const isCurrent = () => aliveRef.current && entryRef.current === entry && entry?.ptyAttachmentRevision === revision;
    const start = { pending: true, rejected: false };
    startRef.current = start;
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
      if (entry) reconcilePtySize(entry, tabId, result);
      patchState({
        created: true,
        shellId: result.shellId,
        shellDisplayName: result.shellDisplayName,
        exited: currentExit,
      });
      if (result.replayFailure) setRuntimeError(parseReplayError(result.replayFailure.error));
    } catch (err) {
      if (!isCurrent()) return;
      if (entry?.ptyAttached && entry.output?.generation && !extractIpcError(err)) {
        start.pending = false;
        setRuntimeError(parseReplayError(err));
        await recoverOutput(entry);
      } else {
        start.rejected = Boolean(entry?.ptyAttached);
        setRuntimeError({ ...parseError(err), startFailed: !entry?.ptyAttached });
      }
    } finally {
      start.pending = false;
      if (aliveRef.current) setRestarting(false);
    }
  }, [restarting, awaitingExitConfirmation, tabId, workdir, patchState, recoverOutput]);

  return (
    <div className="relative h-full w-full" style={{ backgroundColor: TERMINAL_CANVAS.background }}>
      <div ref={slotRef} data-terminal-shortcut={visible && exited === null ? tabId : undefined} className="absolute top-2 bottom-0 left-2 right-2" />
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

function hasSize(slot: HTMLElement): boolean {
  return slot.clientWidth > 0 && slot.clientHeight > 0;
}

function fitAndSyncViewport(entry: XtermEntry): void {
  const { terminal, fitAddon } = entry;
  const { _core } = terminal as typeof terminal & {
    _core?: {
      viewport?: {
        _lastRecordedViewportHeight: number;
        _ignoreNextScrollEvent: boolean;
        syncScrollArea?(immediate: boolean): void;
      };
    };
  };
  const viewport = _core?.viewport;
  if (viewport?._lastRecordedViewportHeight === 0) viewport._ignoreNextScrollEvent = false;
  const { cols, rows } = terminal;
  fitAddon.fit();
  if (terminal.cols === cols && terminal.rows === rows) viewport?.syncScrollArea?.(true);
}

function fitNow(entry: XtermEntry, slot: HTMLElement): void {
  if (entry.restored || !hasSize(slot)) return;
  try {
    fitAndSyncViewport(entry);
    entry.lastSize = { cols: entry.terminal.cols, rows: entry.terminal.rows };
  } catch {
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
    fitAndSyncViewport(entry);
  } catch {
    return;
  }
  const cols = entry.terminal.cols;
  const rows = entry.terminal.rows;
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) return;
  if (cols === entry.lastSize.cols && rows === entry.lastSize.rows) return;
  entry.lastSize = { cols, rows };
  if (!entry.ptyAttached) return;
  void window.electronAPI.terminal.resize(tabId, cols, rows).catch(() => {
  });
}

function parseError(err: unknown): RuntimeError {
  if (extractIpcError(err)?.code === 'TERMINAL_JOB_LIMIT') {
    return { i18nKey: 'ipcError.TERMINAL_JOB_LIMIT', detail: '' };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/(?:^|: Error: )TERMINAL_JOB_LIMIT$/.test(message) || /"message"\s*:\s*"TERMINAL_JOB_LIMIT"/.test(message)) {
    return { i18nKey: 'rightSidebar.terminal.capacityReached', detail: '' };
  }
  if (/TERMINAL_SHELL_NOT_FOUND/.test(message)) {
    return { i18nKey: 'rightSidebar.terminal.shellNotFound', detail: message };
  }
  if (/TERMINAL_SPAWN_FAILED/.test(message)) {
    return { i18nKey: 'rightSidebar.terminal.spawnFailed', detail: message };
  }
  return { i18nKey: 'rightSidebar.terminal.spawnFailed', detail: message };
}

function parseReplayError(error: unknown): RuntimeError {
  const retry = extractIpcError(error)?.code === 'TERMINAL_NOT_FOUND' ? undefined : 'replay';
  return { i18nKey: 'rightSidebar.terminal.restoreFailed', detail: '', retry };
}

function keepStartError(current: RuntimeError | null, next: RuntimeError, entry: XtermEntry): RuntimeError {
  if (!current?.startFailed) return next;
  return entry.needsHostRestore ? { ...current, retry: next.retry } : current;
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
