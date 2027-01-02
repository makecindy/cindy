import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { REMOTE_DESKTOP_MAX_FRAME_BYTES } from '@cindy/device-link';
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
  onInput?: (lease: string, sequence: number, events: DesktopInput[], unordered: boolean) => void;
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
  relayOnly?: boolean;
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
const SIGKILL_ESCALATION_MS = 3_000;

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
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private starting: Promise<NativeMediaReadyInfo> | null = null;
  private readonly pending = new Map<string, PendingReply>();
  private readonly drainListeners = new Set<() => void>();
  private videoDrainPingId: string | null = null;
  private disposed = false;

  constructor(options: { binaryPath?: string; callbacks?: NativeMediaCallbacks } = {}) {
    this.binaryPath = options.binaryPath ?? resolveDefaultNativeMediaBinary();
    this.callbacks = options.callbacks ?? {};
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  canAcceptVideoUpdate(): boolean {
    return !this.disposed && this.isRunning && this.child?.stdin.writable === true && this.videoDrainPingId === null;
  }

  onVideoDrain(listener: () => void): () => void {
    this.drainListeners.add(listener);
    return () => {
      this.drainListeners.delete(listener);
    };
  }

  private notifyVideoDrain(): void {
    if (this.drainListeners.size === 0) return;
    for (const listener of [...this.drainListeners]) {
      try {
        listener();
      } catch {
      }
    }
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
      });
      child.stderr.resume();

      let settled = false;
      const readyTimer = setTimeout(() => {
        if (this.readyTimer === readyTimer) this.readyTimer = null;
        if (!settled) {
          settled = true;
          this.killChild(child);
          reject(new Error('NATIVE_MEDIA_READY_TIMEOUT'));
        }
      }, READY_TIMEOUT_MS);
      readyTimer.unref?.();
      this.readyTimer = readyTimer;

      const failStart = (err: Error) => {
        clearTimeout(readyTimer);
        if (this.readyTimer === readyTimer) this.readyTimer = null;
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl = rl;
      rl.on('line', (line) => {
        if (this.child !== child) return;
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
          if (this.readyTimer === readyTimer) this.readyTimer = null;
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
            this.notifyVideoDrain();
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
        if (
          (type === 'input' || type === 'pointer-move') &&
          typeof msg.lease === 'string' &&
          typeof msg.sequence === 'number'
        ) {
          this.callbacks.onInput?.(
            msg.lease,
            msg.sequence,
            Array.isArray(msg.events) ? (msg.events as DesktopInput[]) : [],
            type === 'pointer-move',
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
        this.handleChildExit(child, null, null);
      });
      child.on('exit', (code, signal) => {
        failStart(new Error(`NATIVE_MEDIA_EXITED_EARLY: code=${code} signal=${signal}`));
        this.handleChildExit(child, code, signal);
      });
    }).finally(() => {
      this.starting = null;
    });

    return this.starting;
  }

  private handleChildExit(
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.child !== child) return;
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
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

  async startupPreview(lease: string, attemptId: string): Promise<string | null> {
    const child = this.child;
    if (!child || !this.isRunning || !this.readyInfo?.features.includes('startupPreview')) return null;
    const jpeg = await this.request<unknown>({ op: 'startup-preview', lease, attemptId }, 250);
    return this.child === child && typeof jpeg === 'string' && jpeg.startsWith('/9j/') &&
      jpeg.length <= Math.ceil(REMOTE_DESKTOP_MAX_FRAME_BYTES / 3) * 4 ? jpeg : null;
  }

  async videoStats(lease: string) {
    const child = this.child;
    if (!child || !this.isRunning || !this.readyInfo) return null;
    const sample = await this.request<Record<string, unknown> | null>({ op: 'video-stats', lease }, 2_000);
    if (!sample || this.child !== child || !child.pid || sample.pid !== child.pid ||
        typeof sample.stream !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(sample.stream) ||
        typeof sample.hd60 !== 'boolean' || !Number.isSafeInteger(sample.directUhdFrames) ||
        !Number.isSafeInteger(sample.otherFrames) || Number(sample.directUhdFrames) < 0 ||
        Number(sample.otherFrames) < 0) return null;
    const { stream, pid, hd60, directUhdFrames, otherFrames } = sample;
    return { stream, pid, hd60, directUhdFrames, otherFrames };
  }

  async offer(params: NativeOfferParams, beforeSend?: () => void): Promise<string> {
    return this.request<string>(
      {
        op: 'offer',
        lease: params.lease,
        ...(params.attemptId ? { attemptId: params.attemptId } : {}),
        sdp: params.sdp,
        iceServers: params.iceServers ?? [],
        ...(params.relayOnly ? { relayOnly: true } : {}),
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
    const dataBase64 = Buffer.isBuffer(data)
      ? data.toString('base64')
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
    this.sendLine({
      op: 'frame-h264',
      lease,
      dataBase64,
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

  async retire(lease: string, beforeSend: () => void): Promise<void> {
    if (!this.isRunning || await this.request<boolean>({ op: 'stop', lease }, 5_000, beforeSend) !== true)
      throw new Error('DESKTOP_VIDEO_STOPPED');
  }

  async stop(lease?: string): Promise<void> {
    if (!this.isRunning) return;
    await this.request<boolean>({ op: 'stop', ...(lease ? { lease } : {}) }, 5_000).catch(() => {});
  }

  private killChild(target: ChildProcessWithoutNullStreams | null = this.child): void {
    if (!target) return;
    if (this.child === target) {
      this.rl?.close();
      this.rl = null;
      this.child = null;
      this.readyInfo = null;
      this.videoDrainPingId = null;
    }
    try {
      target.stdin.end();
    } catch {
    }
    if (target.exitCode === null && target.signalCode === null) {
      try {
        target.kill('SIGTERM');
      } catch {
      }
      const killTimer = setTimeout(() => {
        if (target.exitCode === null && target.signalCode === null) {
          try {
            target.kill('SIGKILL');
          } catch {
          }
        }
      }, SIGKILL_ESCALATION_MS);
      killTimer.unref?.();
      const clearKillTimer = () => {
        clearTimeout(killTimer);
        target.off('exit', clearKillTimer);
        target.off('error', clearKillTimer);
      };
      target.once('exit', clearKillTimer);
      target.once('error', clearKillTimer);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    this.drainListeners.clear();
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
