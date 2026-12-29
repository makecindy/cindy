import { DESKTOP_KEY_CODES } from '@cindy/device-link';
import type { Readable, Writable } from 'node:stream';
import type {
  RemoteViewerShortcutCaptureStatus,
  RemoteViewerSystemKeyEvent,
} from '../../shared/remoteDesktopViewer.js';

const VALID_KEY_CODES = new Set<string>(DESKTOP_KEY_CODES);
const MAX_LINE_BYTES = 1024;
const DEFAULT_PING_MS = 1000;

export type ViewerShortcutHelperMessage =
  | { kind: 'ready' }
  | { kind: 'permission' }
  | { kind: 'error' }
  | RemoteViewerSystemKeyEvent;

export function parseViewerShortcutLine(raw: string): ViewerShortcutHelperMessage | null {
  const line = raw.trim();
  if (!line || line.length > MAX_LINE_BYTES) return null;
  if (line === 'ready') return { kind: 'ready' };
  if (line === 'permission') return { kind: 'permission' };
  if (line === 'error') return { kind: 'error' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const v = parsed as Record<string, unknown>;
  if (v.type === 'escape') return { kind: 'escape' };
  if (
    v.type === 'key' &&
    typeof v.code === 'string' &&
    VALID_KEY_CODES.has(v.code) &&
    typeof v.down === 'boolean' &&
    typeof v.ctrl === 'boolean' &&
    typeof v.alt === 'boolean' &&
    typeof v.shift === 'boolean' &&
    typeof v.meta === 'boolean' &&
    (v.repeat === undefined || typeof v.repeat === 'boolean')
  ) {
    return {
      kind: 'key',
      code: v.code,
      down: v.down,
      ctrl: v.ctrl,
      alt: v.alt,
      shift: v.shift,
      meta: v.meta,
      ...(v.repeat === true ? { repeat: true } : {}),
    };
  }
  return null;
}

export function shouldCaptureViewerShortcuts(state: {
  platform: string;
  fullscreen: boolean;
  focused: boolean;
  inputCaptured: boolean;
  controlling: boolean;
  enabled: boolean;
  desktopTarget: boolean;
}): boolean {
  return (
    (state.platform === 'darwin' || state.platform === 'win32') &&
    state.fullscreen &&
    state.focused &&
    state.inputCaptured &&
    state.controlling &&
    state.enabled &&
    state.desktopTarget
  );
}

export function formatWindowsHandleArg(handle: Buffer | null | undefined): string | null {
  if (!handle || handle.length < 4) return null;
  const value = handle.length >= 8 ? handle.readBigInt64LE(0) : BigInt(handle.readInt32LE(0));
  return value === 0n ? null : value.toString();
}

export interface ShortcutHelperChild {
  stdin: Pick<Writable, 'write' | 'end'> & {
    destroyed?: boolean;
    writableEnded?: boolean;
    on?(event: 'error', listener: (...args: unknown[]) => void): unknown;
  };
  stdout: Pick<Readable, 'on'>;
  stderr?: Partial<Pick<Readable, 'on'>> | null;
  kill(): boolean | void;
  on(event: 'exit' | 'error', listener: (...args: unknown[]) => void): unknown;
}

export interface ViewerShortcutCaptureRuntime {
  platform: NodeJS.Platform;
  resolveBinary(): Promise<string>;
  spawn(binary: string, args: string[]): ShortcutHelperChild;
  getWindowHandle?(): Buffer | null;
  onEvent(event: RemoteViewerSystemKeyEvent): void;
  pingIntervalMs?: number;
}

export class ViewerShortcutCaptureController {
  private child: ShortcutHelperChild | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private generation = 0;
  private starting = false;
  private statusValue: RemoteViewerShortcutCaptureStatus = 'idle';
  private disposed = false;

  constructor(private readonly runtime: ViewerShortcutCaptureRuntime) {}

  get status(): RemoteViewerShortcutCaptureStatus {
    return this.statusValue;
  }

  private emitStatus(next: RemoteViewerShortcutCaptureStatus): void {
    if (this.statusValue === next) return;
    this.statusValue = next;
    if (!this.disposed) this.runtime.onEvent({ kind: 'status', status: next });
  }

  private stopChild(preserveStickyStatus: boolean): void {
    this.generation++;
    this.starting = false;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    const current = this.child;
    this.child = null;
    if (current) {
      try {
        if (!current.stdin.destroyed && !current.stdin.writableEnded) current.stdin.end();
      } catch {
      }
      try {
        current.kill();
      } catch {
      }
    }
    if (!preserveStickyStatus || this.statusValue === 'active') {
      this.emitStatus('idle');
    }
  }

  sync(shouldCapture: boolean): void {
    if (this.disposed) return;
    if (!shouldCapture) {
      this.stopChild(true);
      return;
    }
    if (this.child || this.starting) return;
    if (this.runtime.platform !== 'darwin' && this.runtime.platform !== 'win32') return;
    const generation = ++this.generation;
    this.starting = true;
    void this.start(generation);
  }

  private async start(generation: number): Promise<void> {
    let binary: string;
    try {
      binary = await this.runtime.resolveBinary();
    } catch {
      if (this.disposed || generation !== this.generation) return;
      this.starting = false;
      this.emitStatus('unavailable');
      return;
    }
    if (this.disposed || generation !== this.generation) return;
    let args: string[];
    if (this.runtime.platform === 'darwin') {
      args = ['--viewer-shortcuts'];
    } else {
      const hwnd = formatWindowsHandleArg(this.runtime.getWindowHandle?.());
      if (!hwnd) {
        this.starting = false;
        this.emitStatus('unavailable');
        return;
      }
      args = ['--viewer-shortcuts', hwnd];
    }
    let child: ShortcutHelperChild;
    try {
      child = this.runtime.spawn(binary, args);
    } catch {
      if (this.disposed || generation !== this.generation) return;
      this.starting = false;
      this.emitStatus('unavailable');
      return;
    }
    const onStop = () => {
      if (this.child !== child || generation !== this.generation) return;
      this.stopChild(true);
    };
    child.on('exit', onStop);
    child.on('error', onStop);
    child.stdin.on?.('error', onStop);
    child.stdout.on('error', onStop);
    child.stderr?.on?.('error', onStop);
    if (this.disposed || generation !== this.generation) {
      try {
        if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
        child.kill();
      } catch {
      }
      return;
    }
    this.child = child;
    this.starting = false;
    let buffer = '';
    const pingMs = this.runtime.pingIntervalMs ?? DEFAULT_PING_MS;
    const timer = setInterval(() => {
      if (this.child !== child || generation !== this.generation) return;
      try {
        if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write('ping\n');
      } catch {
        this.stopChild(true);
      }
    }, pingMs);
    timer.unref?.();
    this.pingTimer = timer;
    child.stdout.on('data', (chunk: Buffer | string) => {
      if (this.disposed || generation !== this.generation || this.child !== child) return;
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (buffer.length > MAX_LINE_BYTES * 8) {
        this.stopChild(false);
        this.emitStatus('unavailable');
        return;
      }
      while (buffer.includes('\n')) {
        const idx = buffer.indexOf('\n');
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        const message = parseViewerShortcutLine(line);
        if (!message) continue;
        if (message.kind === 'ready') {
          this.emitStatus('active');
        } else if (message.kind === 'permission') {
          this.stopChild(false);
          this.emitStatus('permission');
          return;
        } else if (message.kind === 'error') {
          this.stopChild(false);
          this.emitStatus('unavailable');
          return;
        } else if (message.kind === 'escape') {
          this.stopChild(false);
          if (!this.disposed) this.runtime.onEvent({ kind: 'escape' });
          return;
        } else if (message.kind === 'key') {
          if (!this.disposed) this.runtime.onEvent(message);
        }
      }
    });
  }

  resetStatus(): void {
    this.stopChild(false);
  }

  dispose(): void {
    this.disposed = true;
    this.stopChild(false);
  }
}
