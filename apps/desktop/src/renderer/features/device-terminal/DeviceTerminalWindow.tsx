import '@xterm/xterm/css/xterm.css';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Terminal as TerminalIcon, RotateCw, AlertTriangle } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';

import { DEFAULT_APPEARANCE_SETTINGS, DEFAULT_TERMINAL_FONT_FAMILY } from '@/../shared/appearanceSettings';
import type {
  DeviceTerminalExit,
  DeviceTerminalSnapshot,
  DeviceTerminalStartError,
} from '@/../shared/deviceTerminal';
import { DEVICE_TERMINAL_TMUX_MISSING_MARKER } from '@/../shared/deviceTerminal';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { TERMINAL_CANVAS } from '@/features/right-sidebar/plugins/terminal/lib/terminalCanvasColors';
import { createTerminalFontController } from '@/features/right-sidebar/plugins/terminal/lib/terminalFont';
import { useTerminalFontSettings } from '@/features/right-sidebar/plugins/terminal/lib/useTerminalFontSettings';
import { createXtermWriteBatcher, type XtermWriteBatcher } from '@/features/right-sidebar/plugins/terminal/lib/xtermPool';
import { useMacFullscreen } from '@/hooks/useMacFullscreen';
import i18n from '@/i18n';
import { extractIpcError } from '@/utils/ipcError';

type Phase =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'running' }
  | { kind: 'exited'; exit: DeviceTerminalExit }
  | { kind: 'failed'; reason: DeviceTerminalStartError };

const START_ERRORS: readonly DeviceTerminalStartError[] = ['SSH_NOT_READY', 'SSH_NOT_FOUND', 'SPAWN_FAILED'];
const TMUX_STORAGE_PREFIX = 'cindy.device-terminal.tmux.';

function tmuxStorageKey(deviceId: string, tmuxScope?: string): string {
  return tmuxScope ? TMUX_STORAGE_PREFIX + tmuxScope + '.' + deviceId : TMUX_STORAGE_PREFIX + deviceId;
}

function readTmuxRetain(deviceId: string, tmuxScope?: string): boolean {
  try {
    return window.localStorage.getItem(tmuxStorageKey(deviceId, tmuxScope)) === '1';
  } catch {
    return false;
  }
}

function writeTmuxRetain(deviceId: string, tmuxScope: string | undefined, enabled: boolean): void {
  try {
    if (enabled) window.localStorage.setItem(tmuxStorageKey(deviceId, tmuxScope), '1');
    else window.localStorage.removeItem(tmuxStorageKey(deviceId, tmuxScope));
  } catch {
  }
}

function consumeTmuxMarker(pending: string, chunk: string) {
  const combined = pending + chunk;
  let missing = false;
  let text = '';
  let index = 0;
  for (;;) {
    const found = combined.indexOf(DEVICE_TERMINAL_TMUX_MISSING_MARKER, index);
    if (found === -1) break;
    text += combined.slice(index, found);
    missing = true;
    index = found + DEVICE_TERMINAL_TMUX_MISSING_MARKER.length;
  }
  let rest = combined.slice(index);
  let held = '';
  for (let length = Math.min(rest.length, DEVICE_TERMINAL_TMUX_MISSING_MARKER.length - 1); length > 0; length -= 1) {
    if (DEVICE_TERMINAL_TMUX_MISSING_MARKER.startsWith(rest.slice(rest.length - length))) {
      held = rest.slice(rest.length - length);
      rest = rest.slice(0, rest.length - length);
      break;
    }
  }
  return { text: text + rest, pending: held, missing };
}

function startError(error: unknown): DeviceTerminalStartError | 'STALE' {
  const message = extractIpcError(error)?.message ?? (error instanceof Error ? error.message : String(error));
  if (message.includes('DEVICE_TERMINAL_STALE')) return 'STALE';
  return START_ERRORS.find((code) => message.includes(code)) ?? 'SPAWN_FAILED';
}

function openLink(_event: MouseEvent, uri: string): void {
  void window.electronAPI.openExternal(uri).catch(() => undefined);
}

export function DeviceTerminalWindow() {
  const { t } = useTranslation();
  const api = window.electronAPI.deviceTerminal;
  const { isMac, isFullscreen } = useMacFullscreen();
  const { terminalFamily, terminalSize } = useTerminalFontSettings();
  const slotRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<{ terminal: Terminal; fit: FitAddon; writeBatcher: XtermWriteBatcher } | null>(null);
  const fontRef = useRef<ReturnType<typeof createTerminalFontController> | null>(null);
  const generationRef = useRef(0);
  const boundRef = useRef(false);
  const tmuxRetainRef = useRef(false);
  const tmuxDeviceRef = useRef<string | null>(null);
  const markerPendingRef = useRef('');
  const [snapshot, setSnapshot] = useState<DeviceTerminalSnapshot | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [tmuxRetain, setTmuxRetain] = useState(false);
  const [tmuxMissing, setTmuxMissing] = useState(false);
  const [chromeRevision, setChromeRevision] = useState(0);

  const fit = useCallback(() => {
    const slot = slotRef.current;
    const entry = terminalRef.current;
    if (!slot || !entry || slot.clientWidth === 0 || slot.clientHeight === 0) return;
    try {
      entry.fit.fit();
    } catch {
    }
  }, []);

  const start = useCallback(
    (generation: number) => {
      const entry = terminalRef.current;
      if (!entry || generation !== generationRef.current) return;
      fit();
      setPhase({ kind: 'starting' });
      void api
        .start(generation, entry.terminal.cols, entry.terminal.rows, tmuxRetainRef.current)
        .then(() => {
          if (generation !== generationRef.current) return;
          setPhase({ kind: 'running' });
          entry.terminal.focus();
        })
        .catch((error: unknown) => {
          if (generation !== generationRef.current) return;
          const reason = startError(error);
          if (reason !== 'STALE') setPhase({ kind: 'failed', reason });
        });
    },
    [api, fit],
  );

  const apply = useCallback(
    (next: DeviceTerminalSnapshot) => {
      if (next.generation < generationRef.current) return;
      const deviceId = next.target?.deviceId ?? null;
      const tmuxKey = deviceId ? (next.tmuxScope ?? '') + '\u0000' + deviceId : null;
      if (tmuxKey !== tmuxDeviceRef.current) {
        tmuxDeviceRef.current = tmuxKey;
        const stored = deviceId ? readTmuxRetain(deviceId, next.tmuxScope) : false;
        tmuxRetainRef.current = stored;
        setTmuxRetain(stored);
      }
      if (next.generation === generationRef.current) {
        setSnapshot(next);
        return;
      }
      generationRef.current = next.generation;
      boundRef.current = next.target !== null;
      setSnapshot(next);
      markerPendingRef.current = '';
      setTmuxMissing(false);
      terminalRef.current?.writeBatcher.clear();
      terminalRef.current?.terminal.reset();
      if (next.target) {
        start(next.generation);
        return;
      }
      setPhase({ kind: 'idle' });
      (document.activeElement as HTMLElement | null)?.blur();
      setChromeRevision((revision) => revision + 1);
    },
    [start],
  );

  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    const terminal = new Terminal({
      fontFamily: DEFAULT_TERMINAL_FONT_FAMILY,
      fontSize: DEFAULT_APPEARANCE_SETTINGS.terminalSize,
      lineHeight: 1.2,
      cursorBlink: true,
      cursorStyle: 'block',
      scrollback: 5000,
      theme: { ...TERMINAL_CANVAS },
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(new WebLinksAddon(openLink));
    terminal.attachCustomKeyEventHandler((event) => {
      const copy =
        event.type === 'keydown' &&
        event.key.toLowerCase() === 'c' &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey;
      if (!copy || !terminal.hasSelection()) return true;
      event.preventDefault();
      void navigator.clipboard.writeText(terminal.getSelection());
      return false;
    });
    terminal.open(slot);
    const writeBatcher = createXtermWriteBatcher(terminal);
    terminalRef.current = { terminal, fit: fitAddon, writeBatcher };
    fontRef.current = createTerminalFontController(
      terminal,
      () => slot.clientWidth > 0 && slot.clientHeight > 0,
      () => fit(),
    );

    const input = terminal.onData((data) => {
      if (boundRef.current) api.write(generationRef.current, data);
    });
    const resize = terminal.onResize(({ cols, rows }) => {
      if (boundRef.current) api.resize(generationRef.current, cols, rows);
    });
    const offData = api.onData(({ generation, chunk }) => {
      if (generation !== generationRef.current) return;
      const consumed = consumeTmuxMarker(markerPendingRef.current, chunk);
      markerPendingRef.current = consumed.pending;
      if (consumed.missing) setTmuxMissing(true);
      if (consumed.text) writeBatcher.write(consumed.text);
    });
    const offExit = api.onExit(({ generation, exit }) => {
      if (generation === generationRef.current) {
        const pending = markerPendingRef.current;
        markerPendingRef.current = '';
        if (pending) writeBatcher.write(pending);
        writeBatcher.flush();
        setPhase({ kind: 'exited', exit });
      }
    });
    const observer = new ResizeObserver(() => {
      if (!fontRef.current?.flush()) fit();
    });
    observer.observe(slot);
    fit();
    return () => {
      observer.disconnect();
      input.dispose();
      resize.dispose();
      offData();
      offExit();
      writeBatcher.dispose();
      fontRef.current?.dispose();
      fontRef.current = null;
      terminalRef.current = null;
      terminal.dispose();
    };
  }, [api, fit]);

  useEffect(() => {
    fontRef.current?.update({ terminalFamily, terminalSize });
  }, [terminalFamily, terminalSize]);

  useEffect(() => {
    const offActive = api.onActive(apply);
    const offLocale = api.onLocale((value) => {
      void i18n.changeLanguage(value);
    });
    void api
      .state()
      .then(apply)
      .catch(() => undefined);
    void api
      .rendererReady()
      .then(() => api.presentationReady())
      .catch(() => undefined);
    return () => {
      offActive();
      offLocale();
    };
  }, [api, apply]);

  const name = snapshot?.target?.name ?? '';
  const toggleTmuxRetain = (enabled: boolean) => {
    if (phase.kind === 'starting') return;
    tmuxRetainRef.current = enabled;
    setTmuxRetain(enabled);
    if (snapshot?.target?.deviceId) writeTmuxRetain(snapshot.target.deviceId, snapshot.tmuxScope, enabled);
    if (phase.kind === 'running') start(generationRef.current);
  };
  const reconnect = () => {
    if (!boundRef.current) return;
    markerPendingRef.current = '';
    setTmuxMissing(false);
    terminalRef.current?.writeBatcher.flush();
    terminalRef.current?.terminal.write('\r\n');
    start(generationRef.current);
  };

  return (
    <div className="flex h-screen flex-col bg-content-area text-foreground">
      <div
        className="relative flex h-[46px] shrink-0 items-center border-b border-[var(--border-default)] bg-[var(--panel-bg)]"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <div className={isMac && !isFullscreen ? 'w-20 shrink-0' : 'w-3 shrink-0'} />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <TerminalIcon size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
          <span className="truncate text-13 text-[var(--text-secondary)]" title={name}>
            {name || t('deviceTerminal.title')}
          </span>
        </div>
        <div
          className="flex shrink-0 items-center gap-2 pr-2"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <span className="text-xs text-[var(--text-secondary)]" title={t('deviceTerminal.keepSessionHint')}>
            {t('deviceTerminal.keepSession')}
          </span>
          <Switch
            checked={tmuxRetain}
            disabled={!snapshot?.target || phase.kind === 'starting'}
            aria-label={t('deviceTerminal.keepSession')}
            onCheckedChange={toggleTmuxRetain}
          />
        </div>
        {!isMac && (
          <div
            className="flex h-full shrink-0 items-center"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            <WindowControls key={chromeRevision} onClose={() => window.electronAPI.windowClose()} />
          </div>
        )}
      </div>

      <div className="relative min-h-0 flex-1" style={{ backgroundColor: TERMINAL_CANVAS.background }}>
        <div ref={slotRef} className="absolute bottom-0 left-2 right-2 top-2" />
        {phase.kind !== 'failed' && (phase.kind === 'exited' || tmuxMissing) && (
          <SessionNotice
            warning={tmuxMissing}
            message={
              tmuxMissing
                ? t('deviceTerminal.tmuxMissing')
                : phase.kind === 'exited' && phase.exit.code === 0
                  ? t('deviceTerminal.ended')
                  : t('deviceTerminal.disconnected', { code: phase.kind === 'exited' ? phase.exit.code ?? '—' : '—' })
            }
            action={t('deviceTerminal.reconnect')}
            onAction={reconnect}
          />
        )}
        {phase.kind === 'failed' && (
          <SessionNotice
            warning
            message={t(`deviceTerminal.errors.${phase.reason}`)}
            action={t('deviceTerminal.retry')}
            onAction={reconnect}
          />
        )}
      </div>
    </div>
  );
}

function SessionNotice({
  message,
  action,
  onAction,
  warning = false,
}: {
  message: string;
  action: string;
  onAction: () => void;
  warning?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="pointer-events-none absolute inset-0 flex items-end justify-center pb-6">
      <div
        role="status"
        className="pointer-events-auto flex max-w-[90%] items-center gap-3 rounded-xl border border-white/15 bg-black/80 px-4 py-2 text-sm text-white shadow-[shadow:var(--shadow-menu)] backdrop-blur"
      >
        {warning && <AlertTriangle size={14} className="shrink-0 text-[var(--error-flat)]" aria-hidden />}
        <span>{message}</span>
        <Button
          variant="secondary"
          size="xs"
          compact
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            onAction();
          }}
        >
          <Spinner icon={RotateCw} size={12} spinning={busy} />
          {action}
        </Button>
      </div>
    </div>
  );
}
