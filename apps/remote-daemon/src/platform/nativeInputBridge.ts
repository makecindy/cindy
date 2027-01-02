import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DesktopInput } from '@cindy/device-link';
import { WindowsEditableClick as NativeEditableClick, type WindowsEditableFailure } from '../../../desktop/src/main/remote-desktop/windowsEditable.js';
import { resolveBundledNativePath } from '../paths.js';

const execFileAsync = promisify(execFile);

const MAX_INPUT_QUEUE_BYTES = 32_768;
const INPUT_START_TIMEOUT_MS = 8_000;
const INPUT_ACK_TIMEOUT_MS = 10_000;
const INPUT_HEARTBEAT_MS = 2_000;
const INPUT_RELEASE_TIMEOUT_MS = 1_500;
const INPUT_TERMINATION_GRACE_MS = 750;
const INPUT_KILL_CLOSE_TIMEOUT_MS = 750;

interface PendingPointerWrite {
  display: NativeInputDisplayBounds;
  events: DesktopInput[];
  line: string | null;
  bytes: number;
  done: Promise<boolean>;
}

function isPositionedScroll(events: DesktopInput[]): boolean {
  return events.length === 2 && events[0].kind === 'move' && events[1].kind === 'scroll';
}

function appendPointerInput(events: DesktopInput[], incoming: DesktopInput[]): boolean {
  const last = events.at(-1);
  let next = incoming[0];
  if (incoming.length === 2 && next.kind === 'move') {
    const action = incoming[1];
    if (last?.kind === 'move' && action.kind === 'button' && !action.down) {
      events[events.length - 1] = next;
      events.push(action);
      return true;
    }
    const target = events[0];
    if (last?.kind !== 'scroll' || action.kind !== 'scroll' || target.kind !== 'move' ||
        target.x !== next.x || target.y !== next.y) return false;
    next = action;
  } else if (incoming.length !== 1) return false;
  if (last?.kind === 'move') {
    if (next.kind === 'move') {
      events[events.length - 1] = next;
      return true;
    }
    if (next.kind === 'button' && !next.down) {
      events.push(next);
      return true;
    }
  }
  if (last?.kind !== 'scroll' || next.kind !== 'scroll') return false;
  const dx = last.dx + next.dx;
  const dy = last.dy + next.dy;
  if (Math.sign(last.dx) === Math.sign(next.dx) && Math.sign(last.dy) === Math.sign(next.dy) &&
      Number.isInteger(last.dx) && Number.isInteger(last.dy) && Number.isInteger(dx) && Number.isInteger(dy) &&
      Math.abs(dx) <= 2000 && Math.abs(dy) <= 2000) {
    events[events.length - 1] = { kind: 'scroll', dx, dy };
  } else {
    if (events.length >= 64) return false;
    events.push(next);
  }
  return true;
}

function helperErrorCode(line: string): string | undefined {
  const match = /^error ([a-z_]{1,32}) (\d{1,10})$/.exec(line.trim());
  return match ? `${match[1]}/${match[2]}` : undefined;
}

export interface NativeInputDisplayBounds {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export function resolveNativeInputBinary(
  platform: NodeJS.Platform = process.platform,
): string | null {
  const envPath = process.env.CINDY_REMOTE_DAEMON_INPUT_BIN?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const fileName =
    platform === 'darwin'
      ? 'cindy-macos-desktop-input'
      : platform === 'win32'
        ? 'cindy-windows-desktop-input.exe'
        : platform === 'linux'
          ? 'cindy-linux-desktop-input'
          : null;
  if (!fileName) return null;

  const bundledPath = resolveBundledNativePath(fileName);
  if (bundledPath) return fs.existsSync(bundledPath) ? bundledPath : null;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../dist/native', fileName),
    path.resolve(here, '../native', fileName),
    path.resolve(here, '../tools/remote-desktop', fileName),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export interface NativeInputBridgeOptions {
  binaryPath?: string;
  reportEditableFailure?: WindowsEditableFailure;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  serveArgs?: string[];
  resolveServeArgs?: (display: NativeInputDisplayBounds) => string[] | null;
  resolveCheckArgs?: () => string[] | null;
  coordinateMode?: 'screen-points' | 'normalized';
  startTimeoutMs?: number;
  ackTimeoutMs?: number;
  mapNormalizedPoint?: (
    display: NativeInputDisplayBounds,
    x: number,
    y: number,
  ) => { x: number; y: number } | null;
  resolveDisplay: (displayId: string) => Promise<NativeInputDisplayBounds | null>;
}

export class NativeInputBridge {
  readonly editableClick: NativeEditableClick;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly explicitBinaryPath?: string;
  private readonly serveArgs: string[];
  private readonly resolveServeArgs?: NativeInputBridgeOptions['resolveServeArgs'];
  private readonly resolveCheckArgs?: NativeInputBridgeOptions['resolveCheckArgs'];
  private readonly coordinateMode: 'screen-points' | 'normalized';
  private readonly startTimeoutMs: number;
  private readonly ackTimeoutMs: number;
  private readonly mapNormalizedPoint?: NativeInputBridgeOptions['mapNormalizedPoint'];
  private readonly resolveDisplay: NativeInputBridgeOptions['resolveDisplay'];
  private child: ChildProcessWithoutNullStreams | null = null;
  private activeDisplay: NativeInputDisplayBounds | null = null;
  private readonly displays = new Map<string, NativeInputDisplayBounds>();
  private readonly leaseDisplays = new Map<string, string>();
  private readonly leaseFailureHandlers = new Map<string, () => void>();
  private readonly pendingStarts = new Set<{ lease?: string; cancelled: boolean }>();
  private readonly pendingSwitches = new Set<{ lease?: string; cancelled: boolean }>();
  private unkeyedFailureHandler: (() => void) | null = null;
  private starting: Promise<void> | null = null;
  private startingLease: string | undefined = undefined;
  private childReady: Promise<void> | null = null;
  private childStarted = false;
  private generation = 0;
  private queuedBytes = 0;
  private pendingPointer: PendingPointerWrite | null = null;
  private writing: Promise<void> = Promise.resolve();
  private stopping: Promise<void> = Promise.resolve();
  private acknowledge: ((err?: Error, clickEligible?: boolean) => void) | null = null;
  private cancelStart: ((err: Error) => void) | null = null;
  private failActive: (() => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: NativeInputBridgeOptions) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.explicitBinaryPath = options.binaryPath;
    this.editableClick = new NativeEditableClick(
      async () => this.getBinaryPath(),
      this.platform === 'darwin' ? async (bin, args) => {
        const { stdout } = await execFileAsync(bin, args, { env: this.env, timeout: 1200, maxBuffer: 128, windowsHide: true });
        return stdout.trim();
      } : undefined,
      undefined,
      options.reportEditableFailure,
    );
    this.serveArgs = options.serveArgs ? [...options.serveArgs] : [];
    this.resolveServeArgs = options.resolveServeArgs;
    this.resolveCheckArgs = options.resolveCheckArgs;
    this.coordinateMode =
      options.coordinateMode ?? (this.platform === 'linux' ? 'normalized' : 'screen-points');
    this.startTimeoutMs = options.startTimeoutMs ?? INPUT_START_TIMEOUT_MS;
    this.ackTimeoutMs = options.ackTimeoutMs ?? INPUT_ACK_TIMEOUT_MS;
    this.mapNormalizedPoint = options.mapNormalizedPoint;
    this.resolveDisplay = options.resolveDisplay;
  }

  getBinaryPath(): string | null {
    if (this.explicitBinaryPath) {
      return fs.existsSync(this.explicitBinaryPath) ? this.explicitBinaryPath : null;
    }
    return resolveNativeInputBinary(this.platform);
  }

  async canControl(): Promise<boolean> {
    const bin = this.getBinaryPath();
    if (!bin) return false;
    if (this.platform === 'win32') return true;
    const checkArgs = this.resolveCheckArgs
      ? this.resolveCheckArgs()
      : this.platform === 'darwin'
        ? ['--check', '--post-events']
        : null;
    if (!checkArgs) return false;
    try {
      const { stdout } = await execFileAsync(bin, checkArgs, {
        env: this.env,
        timeout: 5000,
        maxBuffer: 1024,
        windowsHide: true,
      });
      return stdout.trim() === 'ready';
    } catch {
      return false;
    }
  }

  async readLockState(timeoutMs = 5000): Promise<'locked' | 'unlocked' | 'unavailable'> {
    const bin = this.getBinaryPath();
    if (!bin) return 'unavailable';
    try {
      const { stdout } = await execFileAsync(bin, ['--lock-state'], {
        timeout: timeoutMs,
        maxBuffer: 1024,
        windowsHide: true,
      });
      const val = stdout.trim();
      return val === 'locked' || val === 'unlocked' ? val : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  async lockScreen(isCurrent: () => boolean, signal: AbortSignal): Promise<void> {
    const bin = this.getBinaryPath();
    if (!bin) throw new Error('DESKTOP_LOCK_UNAVAILABLE');
    if (signal.aborted || !isCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
    let stdout = '';
    try {
      ({ stdout } = await execFileAsync(bin, ['--lock-screen'], {
        timeout: 7000,
        maxBuffer: 1024,
        signal,
        windowsHide: true,
      }));
    } catch (err) {
      if (this.platform !== 'win32') stdout = String((err as { stdout?: unknown }).stdout ?? '');
    }
    if (this.platform === 'win32' && (signal.aborted || !isCurrent())) {
      throw new Error('DESKTOP_LEASE_EXPIRED');
    }
    if (stdout.trim() !== 'locked') {
      throw new Error('DESKTOP_LOCK_FAILED');
    }
  }

  async start(displayId: string, onFailure?: () => void, lease?: string): Promise<void> {
    const startToken = { lease, cancelled: false };
    this.pendingStarts.add(startToken);
    try {
      const waitForStarting = async (): Promise<void> => {
        while (!this.resolveServeArgs && this.starting) {
          const pendingStart = this.starting;
          try {
            await pendingStart;
          } catch {
          }
          if (startToken.cancelled) throw new Error('DESKTOP_LEASE_EXPIRED');
        }
      };
      const attachShared = (display: NativeInputDisplayBounds): boolean => {
        if (
          !this.child ||
          this.child.exitCode !== null ||
          this.child.signalCode !== null ||
          !this.childStarted
        ) {
          return false;
        }
        this.displays.set(displayId, display);
        this.activeDisplay = display;
        if (lease) {
          this.leaseDisplays.set(lease, displayId);
          if (onFailure) this.leaseFailureHandlers.set(lease, onFailure);
          else this.leaseFailureHandlers.delete(lease);
        } else if (onFailure) {
          this.unkeyedFailureHandler = onFailure;
        }
        return true;
      };
      await waitForStarting();
      if (!this.resolveServeArgs && this.child && this.child.exitCode === null && this.child.signalCode === null) {
        const display = await this.resolveDisplay(displayId);
        if (startToken.cancelled) throw new Error('DESKTOP_LEASE_EXPIRED');
        if (!display || display.id !== displayId || !Number.isFinite(display.x) || !Number.isFinite(display.y) ||
            !Number.isFinite(display.width) || display.width < 1 || !Number.isFinite(display.height) || display.height < 1) {
          throw new Error('DESKTOP_INPUT_UNAVAILABLE');
        }
        if (this.childReady) await this.childReady;
        if (startToken.cancelled) throw new Error('DESKTOP_LEASE_EXPIRED');
        if (attachShared(display)) return;
        await waitForStarting();
        if (attachShared(display)) return;
      }
      if (startToken.cancelled) throw new Error('DESKTOP_LEASE_EXPIRED');
      const runStart = async (): Promise<void> => {
        this.resetBridge(false);
        const generation = this.generation;
        await this.stopping;
        if (startToken.cancelled || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
        const bin = this.getBinaryPath();
        if (!bin) throw new Error('DESKTOP_INPUT_UNAVAILABLE');

        const display = await this.resolveDisplay(displayId);
        if (startToken.cancelled || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
        if (!display || display.id !== displayId || !Number.isFinite(display.x) || !Number.isFinite(display.y) ||
            !Number.isFinite(display.width) || display.width < 1 || !Number.isFinite(display.height) || display.height < 1) {
          throw new Error('DESKTOP_INPUT_UNAVAILABLE');
        }
        this.activeDisplay = display;
        this.displays.set(displayId, display);
        if (lease) {
          this.leaseDisplays.set(lease, displayId);
          if (onFailure) this.leaseFailureHandlers.set(lease, onFailure);
        } else if (onFailure) {
          this.unkeyedFailureHandler = onFailure;
        }
        const spawnArgs = this.resolveServeArgs ? this.resolveServeArgs(display) : this.serveArgs;
        if (!spawnArgs) {
          this.activeDisplay = null;
          this.displays.delete(displayId);
          if (lease) {
            this.leaseDisplays.delete(lease);
            this.leaseFailureHandlers.delete(lease);
          } else {
            this.unkeyedFailureHandler = null;
          }
          throw new Error('DESKTOP_INPUT_UNAVAILABLE');
        }
        const checkClicks = !spawnArgs.length && this.editableClick.supports(bin);
        const reportDesktop = this.platform === 'win32' && checkClicks;
        const child = spawn(bin, reportDesktop ? ['--editable-input'] : spawnArgs, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: this.env,
          windowsHide: true,
        });
        this.child = child;
        this.childStarted = false;
        let started = false;
        const fail = () => {
          if (this.generation !== generation || this.child !== child) return;
          const callbacks = [
            ...this.leaseFailureHandlers.values(),
            ...(this.unkeyedFailureHandler ? [this.unkeyedFailureHandler] : []),
          ];
          this.resetBridge(false);
          if (started) {
            for (const cb of callbacks) {
              try {
                cb();
              } catch {
              }
            }
          }
        };
        let buf = '';
        let seenReady = false;
        let startFirstLine: string | undefined;
        let settleStart: ((err?: Error) => void) | null = null;
        let rejectStartupRef: ((fallback: Error) => void) | null = null;
        let settlingStart = false;
        const ready = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => finish(new Error('DESKTOP_INPUT_UNAVAILABLE')),
            this.startTimeoutMs,
          );
          timer.unref?.();
          const finish = (err?: Error) => {
            if (!settleStart) return;
            settleStart = null;
            clearTimeout(timer);
            if (this.cancelStart === finish) this.cancelStart = null;
            if (err) reject(err);
            else resolve();
          };
          const rejectStartup = (fallback: Error) => {
            if (!settleStart || settlingStart) return;
            if (this.platform !== 'win32') {
              settleStart(fallback);
              return;
            }
            settlingStart = true;
            const settle = settleStart;
            void this.readLockState()
              .catch(() => 'unavailable' as const)
              .then((lockState) => {
                console.warn('[cindy-remote-daemon] Windows input helper failed to start', {
                  path: 'helper',
                  lockState,
                  code: startFirstLine === undefined ? undefined : helperErrorCode(startFirstLine),
                  exitCode: child.exitCode,
                });
                settle(
                  lockState === 'locked'
                    ? new Error('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED')
                    : fallback,
                );
              });
          };
          settleStart = finish;
          this.cancelStart = finish;
          rejectStartupRef = rejectStartup;
        });
        this.childReady = ready;
        const handleFailure = () => {
          if (settleStart) rejectStartupRef!(new Error('DESKTOP_INPUT_UNAVAILABLE'));
          else fail();
        };
        child.stdin.on('error', handleFailure);

        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          if (this.generation !== generation || this.child !== child) return;
          buf += chunk;
          let nl: number;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!seenReady) {
              seenReady = true;
              if (line === 'ready') {
                settleStart?.();
                continue;
              }
              startFirstLine = line;
              const permissionError = new Error(
                this.platform === 'win32'
                  ? 'DESKTOP_INPUT_UNAVAILABLE'
                  : 'DESKTOP_ACCESSIBILITY_REQUIRED',
              );
              if (settleStart) rejectStartupRef!(permissionError);
              else fail();
              return;
            }
            const ack = this.acknowledge;
            const normalDesktop = reportDesktop && line === 'ok normal-desktop';
            if (line === 'ok' || normalDesktop) {
              if (ack) {
                this.acknowledge = null;
                ack(undefined, normalDesktop || (this.platform === 'darwin' && checkClicks));
              }
              continue;
            }
            if (ack) {
              this.acknowledge = null;
              ack(new Error('DESKTOP_INPUT_UNAVAILABLE'));
            }
            fail();
            return;
          }
        });
        child.stderr.resume();
        child.on('error', handleFailure);
        child.on('exit', handleFailure);

        try {
          await ready;
          if (startToken.cancelled || this.generation !== generation || this.child !== child) {
            throw new Error('DESKTOP_LEASE_EXPIRED');
          }
        } catch (error) {
          if (this.generation !== generation) throw new Error('DESKTOP_LEASE_EXPIRED');
          this.resetBridge(false);
          throw error;
        } finally {
          if (this.childReady === ready) this.childReady = null;
        }

        started = true;
        this.childStarted = true;
        this.failActive = fail;
        this.heartbeatTimer = setInterval(() => {
          if (this.generation !== generation || this.child !== child) return;
          if (this.queuedBytes > 0) return;
          void this.inject([]);
        }, INPUT_HEARTBEAT_MS);
        this.heartbeatTimer.unref?.();
      };
      const startPromise = runStart();
      this.starting = startPromise;
      this.startingLease = lease;
      try {
        await startPromise;
      } finally {
        if (this.starting === startPromise) {
          this.starting = null;
          this.startingLease = undefined;
        }
      }
    } finally {
      this.pendingStarts.delete(startToken);
    }
  }

  async switchDisplay(displayId: string, lease?: string): Promise<boolean> {
    if (this.resolveServeArgs) return false;
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null || !this.childStarted) {
      return false;
    }
    if (lease !== undefined && !this.leaseDisplays.has(lease)) return false;
    const generation = this.generation;
    const switchToken = { lease, cancelled: false };
    this.pendingSwitches.add(switchToken);
    try {
      const display = await this.resolveDisplay(displayId);
      if (
        switchToken.cancelled ||
        generation !== this.generation ||
        child !== this.child ||
        !this.childStarted ||
        (lease !== undefined && !this.leaseDisplays.has(lease))
      ) {
        return false;
      }
      if (
        !display ||
        display.id !== displayId ||
        !Number.isFinite(display.x) ||
        !Number.isFinite(display.y) ||
        !Number.isFinite(display.width) ||
        display.width < 1 ||
        !Number.isFinite(display.height) ||
        display.height < 1
      ) {
        return false;
      }
      const released = await this.inject([{ kind: 'release' }]);
      if (
        !released ||
        switchToken.cancelled ||
        generation !== this.generation ||
        child !== this.child ||
        !this.childStarted ||
        (lease !== undefined && !this.leaseDisplays.has(lease))
      ) {
        return false;
      }
      this.displays.set(displayId, display);
      this.activeDisplay = display;
      if (lease) this.leaseDisplays.set(lease, displayId);
      return true;
    } finally {
      this.pendingSwitches.delete(switchToken);
    }
  }

  inject(events: DesktopInput[], displayId?: string): Promise<boolean> {
    const child = this.child;
    const display = displayId ? this.displays.get(displayId) : this.activeDisplay;
    if (!child || child.stdin.destroyed || !display) return Promise.resolve(false);

    const spanX = display.width - 1;
    const spanY = display.height - 1;
    const mapped: DesktopInput[] = [];
    for (const ev of events) {
      if (ev.kind === 'move' || ev.kind === 'button') {
        const clampedX = Math.max(0, Math.min(1, ev.x));
        const clampedY = Math.max(0, Math.min(1, ev.y));
        if (this.coordinateMode === 'normalized') {
          const pt = this.mapNormalizedPoint
            ? this.mapNormalizedPoint(display, clampedX, clampedY)
            : { x: clampedX, y: clampedY };
          if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
            return Promise.resolve(false);
          }
          mapped.push({
            ...ev,
            x: Math.max(0, Math.min(1, pt.x)),
            y: Math.max(0, Math.min(1, pt.y)),
          });
        } else {
          mapped.push({
            ...ev,
            x: Math.round(display.x + clampedX * spanX),
            y: Math.round(display.y + clampedY * spanY),
          });
        }
      } else if (ev.kind === 'text' && this.platform === 'win32') {
        mapped.push({ ...ev, text: ev.text.toWellFormed() });
      } else {
        mapped.push(ev);
      }
    }

    let eligible = false;
    if (this.platform === 'win32' || this.platform === 'darwin') {
      this.editableClick.record(display.id, events, mapped, () => eligible);
    }
    const line = `${JSON.stringify(mapped)}\n`;
    const bytes = Buffer.byteLength(line);
    if (this.queuedBytes + bytes > MAX_INPUT_QUEUE_BYTES) {
      this.failActive?.();
      return Promise.resolve(false);
    }
    const pending = this.pendingPointer;
    if (pending?.display === display && appendPointerInput(pending.events, mapped)) {
      pending.bytes += bytes;
      pending.line = null;
      this.queuedBytes += bytes;
      return pending.done;
    }
    const pointer = this.queuedBytes > 0 && (isPositionedScroll(mapped) ||
      (mapped.length === 1 && (mapped[0].kind === 'move' || mapped[0].kind === 'scroll')));
    this.queuedBytes += bytes;
    const generation = this.generation;
    const batch = { events: mapped, bytes, display, line };

    const run = async (): Promise<boolean> => {
      if (generation !== this.generation || this.child !== child) return false;
      const prev = this.writing;
      let releaseMutex!: () => void;
      this.writing = new Promise<void>((resolve) => {
        releaseMutex = resolve;
      });
      await prev;
      try {
        if (this.pendingPointer?.events === mapped) this.pendingPointer = null;
        if (generation !== this.generation || this.child !== child || child.stdin.destroyed) {
          return false;
        }
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => finish(new Error('DESKTOP_INPUT_TIMEOUT')),
            this.ackTimeoutMs,
          );
          timer.unref?.();
          const finish = (err?: Error, clickEligible = false) => {
            eligible = !err && clickEligible;
            clearTimeout(timer);
            if (this.acknowledge === finish) this.acknowledge = null;
            if (err) reject(err);
            else resolve();
          };
          this.acknowledge = finish;
          child.stdin.write(batch.line ?? `${JSON.stringify(mapped)}\n`, (err) => {
            if (err) finish(err);
          });
        });
        return generation === this.generation;
      } finally {
        releaseMutex();
      }
    };

    const done = run()
      .catch(() => {
        if (generation === this.generation && this.child === child) this.failActive?.();
        return false;
      })
      .finally(() => {
        if (generation === this.generation) {
          this.queuedBytes = Math.max(0, this.queuedBytes - batch.bytes);
        }
      });
    this.pendingPointer = pointer ? Object.assign(batch, { done }) : null;
    return done;
  }

  async release(): Promise<void> {
    this.stop();
    await this.stopping;
  }

  stop(lease?: string, displayId?: string): void {
    if (lease !== undefined) {
      for (const token of this.pendingSwitches) {
        if (token.lease === lease) token.cancelled = true;
      }
      let hadPendingStart = false;
      for (const token of this.pendingStarts) {
        if (token.lease === lease) {
          token.cancelled = true;
          hadPendingStart = true;
        }
      }
      const releasedDisplay = this.leaseDisplays.get(lease);
      const hadLease = this.leaseDisplays.delete(lease);
      this.leaseFailureHandlers.delete(lease);
      if (this.leaseDisplays.size > 0) {
        if (hadLease && this.childStarted && this.child && !this.child.stdin.destroyed) {
          const releaseTarget = releasedDisplay ?? displayId;
          void this.inject(
            [{ kind: 'release' }],
            releaseTarget && this.displays.has(releaseTarget) ? releaseTarget : undefined,
          );
        }
        const target = displayId ?? releasedDisplay;
        if (target && ![...this.leaseDisplays.values()].includes(target)) {
          this.displays.delete(target);
        }
        if (this.activeDisplay && !this.displays.has(this.activeDisplay.id)) {
          this.activeDisplay = this.displays.values().next().value ?? null;
        }
        return;
      }
      if (this.starting && this.startingLease !== lease) {
        return;
      }
      if (!hadLease && !hadPendingStart && (this.child || this.starting)) {
        return;
      }
      this.resetBridge(false);
      return;
    }
    this.resetBridge(true);
  }

  private resetBridge(cancelAllPending: boolean): void {
    for (const token of this.pendingSwitches) token.cancelled = true;
    if (cancelAllPending) {
      for (const token of this.pendingStarts) token.cancelled = true;
    }
    this.editableClick.reset();
    this.generation += 1;
    this.activeDisplay = null;
    this.displays.clear();
    this.leaseDisplays.clear();
    this.leaseFailureHandlers.clear();
    this.unkeyedFailureHandler = null;
    this.starting = null;
    this.startingLease = undefined;
    this.childReady = null;
    this.childStarted = false;
    this.queuedBytes = 0;
    this.pendingPointer = null;
    this.writing = Promise.resolve();
    this.failActive = null;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const cancelStart = this.cancelStart;
    this.cancelStart = null;
    cancelStart?.(new Error('DESKTOP_LEASE_EXPIRED'));
    const ack = this.acknowledge;
    this.acknowledge = null;
    ack?.(new Error('DESKTOP_LEASE_EXPIRED'));
    const child = this.child;
    this.child = null;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      this.stopping = new Promise<void>((resolve) => {
        let deadline: ReturnType<typeof setTimeout>;
        const finish = () => {
          clearTimeout(deadline);
          child.off('close', finish);
          resolve();
        };
        const arm = (action: () => void, delayMs: number) => {
          deadline = setTimeout(action, delayMs);
          deadline.unref();
        };
        const signal = (name: NodeJS.Signals) => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          try {
            child.kill(name);
          } catch {
          }
        };
        const finishWithoutClose = () => {
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          finish();
        };
        child.once('close', finish);
        arm(() => {
          arm(() => {
            arm(finishWithoutClose, INPUT_KILL_CLOSE_TIMEOUT_MS);
            signal('SIGKILL');
          }, INPUT_TERMINATION_GRACE_MS);
          signal('SIGTERM');
        }, INPUT_RELEASE_TIMEOUT_MS);
        if (!child.stdin.destroyed) child.stdin.end('[{"kind":"release"}]\n');
      });
    }
  }
}
