import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import type {
  DesktopIceServer,
  DesktopInput,
  RemoteDesktopIceCandidate,
  RemoteDesktopIceReply,
  RemoteDesktopVideoSettings,
} from '@cindy/device-link';
import { resolveBundledNativePath } from '../paths.js';

export type NativeVideoSource =
  | { kind: 'external' }
  | { kind: 'synthetic'; width?: number; height?: number; fps?: number }
  | { kind: 'h264-command'; executable: string; args?: string[] }
  | {
      kind: 'windows-display';
      x: number;
      y: number;
      width: number;
      height: number;
      scaleFactor: number;
      fps: number;
      maxEdge: number;
      cursorOverlay: boolean;
    };

export interface NativeMediaReadyInfo {
  version: string;
  codecs: string[];
  features: string[];
}

export interface NativeMediaCallbacks {
  onInput?: (lease: string, sequence: number, events: DesktopInput[]) => void;
  onChannelRequest?: (lease: string, id: string, request: unknown) => void;
  onViewHeartbeat?: (lease: string) => void;
  onKeyframeNeeded?: (lease: string) => void;
  onConnectionState?: (lease: string, state: string) => void;
  onStopped?: (lease: string, reason: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface NativeOfferParams {
  lease: string;
  attemptId?: string;
  sdp: string;
  iceServers?: DesktopIceServer[];
  settings?: RemoteDesktopVideoSettings;
  cursorOverlay?: boolean;
  background?: boolean;
  videoSource?: NativeVideoSource;
}

export interface NativeIceParams {
  lease: string;
  attemptId: string;
  candidates: RemoteDesktopIceCandidate[];
  after: number;
}

interface PendingReply {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_REPLY_TIMEOUT_MS = 18_000;
const READY_TIMEOUT_MS = 8_000;

export function resolveDefaultNativeMediaBinary(): string {
  const envPath = process.env.CINDY_REMOTE_MEDIA_BIN?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const here = path.dirname(fileURLToPath(import.meta.url));
  const exeName = process.platform === 'win32' ? 'cindy-remote-media.exe' : 'cindy-remote-media';
  const bundledPath = resolveBundledNativePath(exeName);
  if (bundledPath) return bundledPath;
  const candidates = [
    path.resolve(here, '../../dist/native', exeName),
    path.resolve(here, '../../native-media/target/release', exeName),
    path.resolve(here, '../../native-media/target/debug', exeName),
    path.resolve(here, '../native', exeName),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

export class NativeMediaClient {
  private readonly binaryPath: string;
  private readonly callbacks: NativeMediaCallbacks;
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private readyInfo: NativeMediaReadyInfo | null = null;
  private starting: Promise<NativeMediaReadyInfo> | null = null;
  private readonly pending = new Map<string, PendingReply>();
  private videoDrainPingId: string | null = null;
  private disposed = false;

  constructor(options: { binaryPath?: string; callbacks?: NativeMediaCallbacks } = {}) {
    this.binaryPath = options.binaryPath ?? resolveDefaultNativeMediaBinary();
    this.callbacks = options.callbacks ?? {};
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  async ensureStarted(): Promise<NativeMediaReadyInfo> {
    if (this.disposed) throw new Error('NATIVE_MEDIA_DISPOSED');
    if (this.readyInfo && this.isRunning) return this.readyInfo;
    if (this.starting) return this.starting;

    this.starting = new Promise<NativeMediaReadyInfo>((resolve, reject) => {
      if (!fs.existsSync(this.binaryPath)) {
        reject(new Error(`NATIVE_MEDIA_BINARY_MISSING: ${this.binaryPath}`));
        return;
      }

      const child = spawn(this.binaryPath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.child = child;
      child.stdin.on('error', () => {
        /* EPIPE is followed by child exit; prevent uncaught EventEmitter crash */
      });
      // Drain stderr so native libraries never block on a full pipe.
      child.stderr.resume();

      let settled = false;
      const readyTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.killChild();
          reject(new Error('NATIVE_MEDIA_READY_TIMEOUT'));
        }
      }, READY_TIMEOUT_MS);
      readyTimer.unref?.();

      const failStart = (err: Error) => {
        clearTimeout(readyTimer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl = rl;
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = msg.type;
        if (type === 'ready') {
          clearTimeout(readyTimer);
          const info: NativeMediaReadyInfo = {
            version: typeof msg.version === 'string' ? msg.version : 'unknown',
            codecs: Array.isArray(msg.codecs) ? (msg.codecs as string[]) : [],
            features: Array.isArray(msg.features) ? (msg.features as string[]) : [],
          };
          this.readyInfo = info;
          if (!settled) {
            settled = true;
            resolve(info);
          }
          return;
        }
        if (type === 'reply' && typeof msg.id === 'string') {
          if (msg.id === this.videoDrainPingId) {
            this.videoDrainPingId = null;
            return;
          }
          const waiter = this.pending.get(msg.id);
          if (!waiter) return;
          this.pending.delete(msg.id);
          clearTimeout(waiter.timer);
          if (msg.ok === true) {
            waiter.resolve(msg.value);
          } else {
            waiter.reject(
              new Error(typeof msg.error === 'string' ? msg.error : 'NATIVE_MEDIA_COMMAND_FAILED'),
            );
          }
          return;
        }
        if (type === 'input' && typeof msg.lease === 'string' && typeof msg.sequence === 'number') {
          this.callbacks.onInput?.(
            msg.lease,
            msg.sequence,
            Array.isArray(msg.events) ? (msg.events as DesktopInput[]) : [],
          );
          return;
        }
        if (type === 'channel-request' && typeof msg.lease === 'string' && typeof msg.id === 'string') {
          this.callbacks.onChannelRequest?.(msg.lease, msg.id, msg.request);
          return;
        }
        if (type === 'view-heartbeat' && typeof msg.lease === 'string') {
          this.callbacks.onViewHeartbeat?.(msg.lease);
          return;
        }
        if (type === 'keyframe-needed' && typeof msg.lease === 'string') {
          this.callbacks.onKeyframeNeeded?.(msg.lease);
          return;
        }
        if (type === 'connection-state' && typeof msg.lease === 'string' && typeof msg.state === 'string') {
          this.callbacks.onConnectionState?.(msg.lease, msg.state);
          return;
        }
        if (type === 'stopped' && typeof msg.lease === 'string') {
          this.callbacks.onStopped?.(
            msg.lease,
            typeof msg.reason === 'string' ? msg.reason : 'stopped',
          );
        }
      });

      child.on('error', (err) => {
        failStart(err);
        this.handleChildExit(null, null);
      });
      child.on('exit', (code, signal) => {
        failStart(new Error(`NATIVE_MEDIA_EXITED_EARLY: code=${code} signal=${signal}`));
        this.handleChildExit(code, signal);
      });
    }).finally(() => {
      this.starting = null;
    });

    return this.starting;
  }

  private handleChildExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.rl?.close();
    this.rl = null;
    this.child = null;
    this.readyInfo = null;
    this.videoDrainPingId = null;
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(new Error('NATIVE_MEDIA_STOPPED'));
    }
    this.callbacks.onExit?.(code, signal);
  }

  private sendLine(payload: Record<string, unknown>): void {
    if (!this.child || this.child.exitCode !== null || !this.child.stdin.writable) {
      throw new Error('NATIVE_MEDIA_NOT_RUNNING');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private async request<T>(
    payload: Record<string, unknown>,
    timeoutMs = DEFAULT_REPLY_TIMEOUT_MS,
    beforeSend?: () => void,
  ): Promise<T> {
    await this.ensureStarted();
    beforeSend?.();
    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('DESKTOP_VIDEO_TIMEOUT'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      try {
        this.sendLine({ ...payload, id });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async ping(): Promise<string> {
    return this.request<string>({ op: 'ping' }, 5_000);
  }

  async offer(params: NativeOfferParams, beforeSend?: () => void): Promise<string> {
    return this.request<string>(
      {
        op: 'offer',
        lease: params.lease,
        ...(params.attemptId ? { attemptId: params.attemptId } : {}),
        sdp: params.sdp,
        iceServers: params.iceServers ?? [],
        ...(params.settings ? { settings: params.settings } : {}),
        cursorOverlay: params.cursorOverlay === true,
        background: params.background === true,
        ...(params.videoSource ? { videoSource: params.videoSource } : {}),
      },
      DEFAULT_REPLY_TIMEOUT_MS,
      beforeSend,
    );
  }

  async ice(params: NativeIceParams): Promise<RemoteDesktopIceReply> {
    return this.request<RemoteDesktopIceReply>(
      {
        op: 'ice',
        lease: params.lease,
        attemptId: params.attemptId,
        candidates: params.candidates,
        after: params.after,
      },
      10_000,
    );
  }

  pushH264Frame(lease: string, data: Buffer | Uint8Array, durationMs = 33, cursor?: unknown): void {
    if (!this.isRunning) return;
    this.sendLine({
      op: 'frame-h264',
      lease,
      dataBase64: Buffer.from(data).toString('base64'),
      durationMs,
      ...(cursor !== undefined ? { cursor } : {}),
    });
  }

  pushJpegFrame(lease: string, jpegBase64: string, durationMs = 33, cursor?: unknown): boolean {
    return this.trySendVideoUpdate({
      op: 'frame-jpeg',
      lease,
      jpegBase64,
      durationMs,
      ...(cursor !== undefined ? { cursor } : {}),
    });
  }

  updateCursor(lease: string, cursor: unknown): boolean {
    return this.trySendVideoUpdate({ op: 'cursor', lease, cursor });
  }

  private trySendVideoUpdate(payload: Record<string, unknown>): boolean {
    if (this.disposed || !this.isRunning || !this.child?.stdin.writable || this.videoDrainPingId !== null) {
      return false;
    }
    this.sendLine(payload);
    this.videoDrainPingId = crypto.randomUUID();
    this.sendLine({ op: 'ping', id: this.videoDrainPingId });
    return true;
  }

  async setViewerHidden(lease: string, hidden: boolean): Promise<boolean> {
    if (!this.isRunning) return false;
    return this.request<boolean>({ op: 'viewer-hidden', lease, hidden }, 5_000);
  }

  async setBackgroundViewing(lease: string, background: boolean): Promise<boolean> {
    if (!this.isRunning) return false;
    return this.request<boolean>({ op: 'background-viewing', lease, background }, 5_000);
  }

  sendChannelReply(lease: string, reply: Record<string, unknown>): void {
    if (!this.isRunning) return;
    this.sendLine({ op: 'channel-reply', lease, reply });
  }

  async stop(lease?: string): Promise<void> {
    if (!this.isRunning) return;
    await this.request<boolean>({ op: 'stop', ...(lease ? { lease } : {}) }, 5_000).catch(() => {});
  }

  private killChild(): void {
    const child = this.child;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
  }

  dispose(): void {
    this.disposed = true;
    this.killChild();
    this.rl?.close();
    this.rl = null;
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(new Error('NATIVE_MEDIA_DISPOSED'));
    }
  }
}
