import { app } from 'electron';
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';

import type { AsrEvent, AsrProvider, AudioTrace } from '@cindy/voice-input-core';
import { createLogger } from '../logger.js';

const log = createLogger('voice-input:macos-speech');

const MAC_SPEECH_HELPER_RESOURCE = path.join(
  'tools',
  'voice-input',
  'xdt-macos-speech-recognition-helper',
);
const MAC_SPEECH_HELPER_SOURCE_RELATIVE = path.join(
  'native',
  'voice-input',
  'macos-speech-recognition-helper.swift',
);
const HELPER_READY_TIMEOUT_MS = 2_000;
const HELPER_RPC_TIMEOUT_MS = 1_500;
const HELPER_PREPARE_TIMEOUT_MS = 60_000;
const HELPER_IDLE_SHUTDOWN_MS = 120_000;
const DEV_BUILD_TIMEOUT_MS = 30_000;
const DEFAULT_SAMPLE_RATE = 16_000;
const DEFAULT_FINISH_TIMEOUT_MS = 1_200;

export type MacOnDeviceSpeechAvailability = 'ready' | 'needsDownload' | 'unsupported';

export type MacSpeechTranscriptEvent = {
  sessionId: string;
  settled: string;
  pending: string;
  text: string;
  submissionText?: string;
  isFinal: boolean;
};

export type MacSpeechErrorEvent = {
  sessionId: string;
  reason: string;
};

export type MacSpeechSessionCallbacks = {
  onTranscript: (event: MacSpeechTranscriptEvent) => void;
  onError: (event: MacSpeechErrorEvent) => void;
};

export type MacSpeechHelperTransport = {
  checkAvailability(locale: string): Promise<MacOnDeviceSpeechAvailability | null>;
  prepareAssets(locale: string): Promise<boolean>;
  startSession(
    sessionId: string,
    locale: string,
    sampleRate: number,
    allowDownload: boolean,
    callbacks: MacSpeechSessionCallbacks,
  ): Promise<boolean>;
  appendPcm16(sessionId: string, base64Pcm16: string): void;
  finishSession(sessionId: string, timeoutMs: number): Promise<string>;
  cancelSession(sessionId: string): void;
  shutdown(): void;
};

type HelperProcess = ChildProcessByStdio<Writable, Readable, Readable>;

type HelperMessage = {
  type?: unknown;
  id?: unknown;
  sessionId?: unknown;
  status?: unknown;
  ok?: unknown;
  settled?: unknown;
  pending?: unknown;
  text?: unknown;
  submissionText?: unknown;
  isFinal?: unknown;
  reason?: unknown;
};

type PendingRpc = {
  resolve: (message: HelperMessage) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

let nextSessionSeq = 0;
let nextRpcSeq = 0;
let devBuildPromise: Promise<string | null> | null = null;
let sharedTransport: MacSpeechHelperTransport | null = null;
let transportOverride: MacSpeechHelperTransport | null | undefined;
const availabilityCache = new Map<string, MacOnDeviceSpeechAvailability>();
const assetWarmupRequested = new Set<string>();

function resolveDevSourcePath(): string | null {
  try {
    if (typeof app?.getAppPath === 'function') {
      const fromAppPath = path.join(app.getAppPath(), MAC_SPEECH_HELPER_SOURCE_RELATIVE);
      if (fs.existsSync(fromAppPath)) return fromAppPath;
    }
  } catch {
  }
  const fromModule = path.join(__dirname, '..', '..', MAC_SPEECH_HELPER_SOURCE_RELATIVE);
  return fs.existsSync(fromModule) ? fromModule : null;
}

function resolveDevBinaryPath(): string | null {
  try {
    if (typeof app?.getPath !== 'function') return null;
    const userData = app.getPath('userData');
    if (!userData) return null;
    return path.join(userData, 'voice-input', 'xdt-macos-speech-recognition-helper');
  } catch {
    return null;
  }
}

function resolvePackagedBinaryPath(): string | null {
  if (!process.resourcesPath) return null;
  const candidate = path.join(process.resourcesPath, MAC_SPEECH_HELPER_RESOURCE);
  return fs.existsSync(candidate) ? candidate : null;
}

function isDevBinaryUpToDate(sourcePath: string, binaryPath: string): boolean {
  try {
    if (!fs.existsSync(binaryPath)) return false;
    return fs.statSync(binaryPath).mtimeMs >= fs.statSync(sourcePath).mtimeMs;
  } catch {
    return false;
  }
}

function isSupportedMacOsVersion(): boolean {
  if (process.platform !== 'darwin') return false;
  const darwinMajor = Number.parseInt(os.release().split('.')[0] ?? '', 10);
  return Number.isFinite(darwinMajor) && darwinMajor >= 21;
}

export function resolveReadyMacSpeechHelperBinary(): string | null {
  if (!isSupportedMacOsVersion()) return null;
  if (app?.isPackaged) {
    return resolvePackagedBinaryPath();
  }
  const sourcePath = resolveDevSourcePath();
  const binaryPath = resolveDevBinaryPath();
  if (!sourcePath || !binaryPath) return null;
  return isDevBinaryUpToDate(sourcePath, binaryPath) ? binaryPath : null;
}

async function ensureMacSpeechHelperBinary(): Promise<string | null> {
  if (!isSupportedMacOsVersion()) return null;
  if (app?.isPackaged) {
    return resolvePackagedBinaryPath();
  }
  const ready = resolveReadyMacSpeechHelperBinary();
  if (ready) return ready;
  const sourcePath = resolveDevSourcePath();
  const binaryPath = resolveDevBinaryPath();
  if (!sourcePath || !binaryPath) return null;
  if (!devBuildPromise) {
    devBuildPromise = buildDevMacSpeechHelper(sourcePath, binaryPath).finally(() => {
      devBuildPromise = null;
    });
  }
  return devBuildPromise;
}

async function buildDevMacSpeechHelper(sourcePath: string, binaryPath: string): Promise<string | null> {
  try {
    fs.mkdirSync(path.dirname(binaryPath), { recursive: true });
    const tempPath = `${binaryPath}.${process.pid}.${Date.now()}.tmp`;
    await new Promise<void>((resolve, reject) => {
      execFile(
        'swiftc',
        [
          '-O',
          '-framework',
          'Foundation',
          '-framework',
          'Speech',
          '-framework',
          'AVFoundation',
          '-framework',
          'CoreMedia',
          sourcePath,
          '-o',
          tempPath,
        ],
        { timeout: DEV_BUILD_TIMEOUT_MS },
        (error, _stdout, stderr) => {
          if (error) {
            reject(new Error(stderr?.trim() || error.message));
            return;
          }
          resolve();
        },
      );
    });
    fs.chmodSync(tempPath, 0o755);
    fs.renameSync(tempPath, binaryPath);
    log.info('built dev macOS speech recognition helper', { path: binaryPath });
    return binaryPath;
  } catch (error) {
    log.debug('failed to build dev macOS speech recognition helper', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

class ChildProcessMacSpeechHelperClient implements MacSpeechHelperTransport {
  private child: HelperProcess | null = null;
  private readyPromise: Promise<HelperProcess> | null = null;
  private stdoutBuffer = '';
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly sessions = new Map<string, MacSpeechSessionCallbacks>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private shutdownCount = 0;

  constructor(private readonly binaryProvider: () => Promise<string | null>) {}

  async checkAvailability(locale: string): Promise<MacOnDeviceSpeechAvailability | null> {
    try {
      const response = await this.rpc(
        { cmd: 'availability', locale },
        HELPER_RPC_TIMEOUT_MS,
      );
      if (response.status === 'ready' || response.status === 'needsDownload' || response.status === 'unsupported') {
        return response.status;
      }
      return null;
    } catch {
      return null;
    }
  }

  async prepareAssets(locale: string): Promise<boolean> {
    try {
      const response = await this.rpc(
        { cmd: 'prepare', locale },
        HELPER_PREPARE_TIMEOUT_MS,
      );
      return response.ok === true;
    } catch {
      return false;
    }
  }

  async startSession(
    sessionId: string,
    locale: string,
    sampleRate: number,
    allowDownload: boolean,
    callbacks: MacSpeechSessionCallbacks,
  ): Promise<boolean> {
    this.sessions.set(sessionId, callbacks);
    this.clearIdleTimer();
    try {
      const response = await this.rpc(
        {
          cmd: 'start',
          sessionId,
          locale,
          sampleRate,
          allowDownload,
        },
        HELPER_RPC_TIMEOUT_MS,
      );
      const ok = response.ok === true;
      if (!ok) {
        this.sessions.delete(sessionId);
        this.scheduleIdleShutdown();
      }
      return ok;
    } catch {
      this.sessions.delete(sessionId);
      this.scheduleIdleShutdown();
      return false;
    }
  }

  appendPcm16(sessionId: string, base64Pcm16: string): void {
    if (!base64Pcm16 || !this.sessions.has(sessionId) || !this.child || this.child.killed) return;
    this.writeCommand(this.child, {
      cmd: 'audio',
      sessionId,
      pcm16: base64Pcm16,
    });
  }

  async finishSession(sessionId: string, timeoutMs: number): Promise<string> {
    if (!this.child || this.child.killed) {
      this.sessions.delete(sessionId);
      return '';
    }
    try {
      const response = await this.rpc(
        {
          cmd: 'finish',
          sessionId,
          timeoutMs,
        },
        Math.max(500, timeoutMs + 1_000),
      );
      return typeof response.text === 'string' ? response.text : '';
    } catch {
      return '';
    } finally {
      this.sessions.delete(sessionId);
      this.scheduleIdleShutdown();
    }
  }

  cancelSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    if (this.child && !this.child.killed) {
      this.writeCommand(this.child, { cmd: 'cancel', sessionId });
    }
    this.scheduleIdleShutdown();
  }

  shutdown(): void {
    this.shutdownCount += 1;
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    this.stdoutBuffer = '';
    this.failAllPending(new Error('macOS speech helper shut down'));
    this.sessions.clear();
    if (!child || child.killed) return;
    try {
      this.writeCommand(child, { cmd: 'shutdown' });
      child.stdin.end();
    } catch {
    }
    const killTimer = setTimeout(() => {
      if (!child.killed) {
        try {
          child.kill();
        } catch {
        }
      }
    }, 500);
    killTimer.unref?.();
  }

  private async ensureProcess(): Promise<HelperProcess> {
    this.clearIdleTimer();
    if (this.readyPromise && !this.child?.killed) {
      return this.readyPromise;
    }
    const shutdownCount = this.shutdownCount;
    const launch = (async (): Promise<HelperProcess> => {
      const binaryPath = await this.binaryProvider();
      if (!binaryPath) {
        throw new Error('macOS speech recognition helper binary is unavailable.');
      }
      if (shutdownCount !== this.shutdownCount) {
        throw new Error('macOS speech helper shut down');
      }
      return await new Promise<HelperProcess>((resolve, reject) => {
        let settled = false;
        const child = spawn(binaryPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
        this.child = child;
        this.stdoutBuffer = '';

        child.stdin.on('error', () => undefined);

        const readyTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          if (this.child === child) {
            this.child = null;
          }
          try {
            child.kill();
          } catch {
          }
          reject(new Error('macOS speech helper timed out before ready.'));
        }, HELPER_READY_TIMEOUT_MS);
        readyTimer.unref?.();

        const settleReady = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(readyTimer);
          resolve(child);
        };

        const settleError = (error: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(readyTimer);
          reject(error);
        };

        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          if (this.child !== child) return;
          this.stdoutBuffer += chunk;
          let newlineIndex = this.stdoutBuffer.indexOf('\n');
          while (newlineIndex >= 0) {
            const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
            this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
            if (line) {
              this.handleLine(line, settleReady);
            }
            newlineIndex = this.stdoutBuffer.indexOf('\n');
          }
        });

        child.stderr.setEncoding('utf8');
        child.stderr.on('data', () => undefined);

        child.on('error', (error: Error) => {
          settleError(error);
          if (this.child === child) {
            this.handleProcessExit(error);
          }
        });

        child.on('exit', (code, signal) => {
          const exitError = new Error(
            `macOS speech helper exited (${code ?? 'null'}${signal ? `/${signal}` : ''}).`,
          );
          settleError(exitError);
          if (this.child === child) {
            this.handleProcessExit(exitError);
          }
        });
      });
    })();

    this.readyPromise = launch;
    launch.catch(() => {
      if (this.readyPromise === launch) {
        this.readyPromise = null;
      }
    });
    return launch;
  }

  private handleLine(line: string, onReady: () => void): void {
    let payload: HelperMessage;
    try {
      payload = JSON.parse(line) as HelperMessage;
    } catch {
      return;
    }
    if (payload.type === 'ready') {
      onReady();
      return;
    }
    if (payload.type === 'transcript') {
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
      const callbacks = this.sessions.get(sessionId);
      if (!callbacks) return;
      callbacks.onTranscript({
        sessionId,
        settled: typeof payload.settled === 'string' ? payload.settled : '',
        pending: typeof payload.pending === 'string' ? payload.pending : '',
        text: typeof payload.text === 'string' ? payload.text : '',
        submissionText: typeof payload.submissionText === 'string' ? payload.submissionText : undefined,
        isFinal: payload.isFinal === true,
      });
      return;
    }
    if (payload.type === 'error') {
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
      const callbacks = this.sessions.get(sessionId);
      if (!callbacks) return;
      callbacks.onError({
        sessionId,
        reason: typeof payload.reason === 'string' ? payload.reason : 'recognition',
      });
      return;
    }
    if (typeof payload.id === 'string' && payload.id) {
      const pending = this.pendingRpcs.get(payload.id);
      if (!pending) return;
      this.pendingRpcs.delete(payload.id);
      clearTimeout(pending.timer);
      pending.resolve(payload);
      this.scheduleIdleShutdown();
    }
  }

  private handleProcessExit(error: Error): void {
    this.clearIdleTimer();
    this.child = null;
    this.readyPromise = null;
    this.stdoutBuffer = '';
    this.failAllPending(error);
    const activeSessions = [...this.sessions.entries()];
    this.sessions.clear();
    for (const [sessionId, callbacks] of activeSessions) {
      callbacks.onError({ sessionId, reason: 'helper_exited' });
    }
  }

  private failAllPending(error: Error): void {
    const entries = [...this.pendingRpcs.values()];
    this.pendingRpcs.clear();
    for (const pending of entries) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  private async rpc(
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<HelperMessage> {
    const child = await this.ensureProcess();
    const id = `rpc-${++nextRpcSeq}`;
    return await new Promise<HelperMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        this.scheduleIdleShutdown();
        reject(new Error(`macOS speech helper RPC timed out (${String(payload.cmd)}).`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpcs.set(id, { resolve, reject, timer });
      try {
        if (!this.writeCommand(child, { ...payload, id })) {
          this.pendingRpcs.delete(id);
          clearTimeout(timer);
          this.scheduleIdleShutdown();
          reject(new Error(`macOS speech helper stdin is not writable (${String(payload.cmd)}).`));
        }
      } catch (error) {
        this.pendingRpcs.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private writeCommand(child: HelperProcess, payload: Record<string, unknown>): boolean {
    if (!child.stdin.writable || child.stdin.destroyed) return false;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private scheduleIdleShutdown(): void {
    if (this.sessions.size > 0 || this.pendingRpcs.size > 0 || !this.child) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.sessions.size === 0 && this.pendingRpcs.size === 0) {
        this.shutdown();
      }
    }, HELPER_IDLE_SHUTDOWN_MS);
    this.idleTimer.unref?.();
  }
}

function getSharedTransport(): MacSpeechHelperTransport | null {
  if (transportOverride !== undefined) return transportOverride;
  if (!isSupportedMacOsVersion()) return null;
  if (!sharedTransport) {
    sharedTransport = new ChildProcessMacSpeechHelperClient(ensureMacSpeechHelperBinary);
  }
  return sharedTransport;
}

export function getCachedMacOnDeviceSpeechAvailability(
  locale: string,
): MacOnDeviceSpeechAvailability | null {
  const normalized = locale.trim() || 'en-US';
  return availabilityCache.get(normalized) ?? null;
}

export async function checkMacOnDeviceSpeechAvailability(
  locale: string,
): Promise<MacOnDeviceSpeechAvailability> {
  const normalized = locale.trim() || 'en-US';
  const cached = availabilityCache.get(normalized);
  if (cached === 'ready' || cached === 'unsupported') return cached;
  const transport = getSharedTransport();
  if (!transport) return 'unsupported';
  const status = await transport.checkAvailability(normalized);
  if (status === null) return 'unsupported';
  availabilityCache.set(normalized, status);
  return status;
}

export function warmMacOnDeviceSpeechAssets(locale: string): void {
  const normalized = locale.trim();
  if (!normalized || assetWarmupRequested.has(normalized)) return;
  const transport = getSharedTransport();
  if (!transport) return;
  assetWarmupRequested.add(normalized);
  void checkMacOnDeviceSpeechAvailability(normalized)
    .then((status) => {
      if (status !== 'needsDownload') {
        const cached = availabilityCache.get(normalized);
        if (cached !== 'ready' && cached !== 'unsupported') {
          assetWarmupRequested.delete(normalized);
        }
        return;
      }
      return transport.prepareAssets(normalized).then((installed) => {
        if (installed) {
          availabilityCache.set(normalized, 'ready');
        } else {
          assetWarmupRequested.delete(normalized);
        }
      });
    })
    .catch(() => {
      assetWarmupRequested.delete(normalized);
    });
}

export function warmMacOnDeviceSpeechHelper(locale?: string): void {
  if (transportOverride === undefined && !isSupportedMacOsVersion()) return;
  void (async () => {
    if (transportOverride === undefined) {
      const binary = await ensureMacSpeechHelperBinary();
      if (!binary) return;
    }
    if (locale?.trim()) {
      warmMacOnDeviceSpeechAssets(locale.trim());
    }
  })().catch(() => undefined);
}

export function shutdownMacOnDeviceSpeechHelper(): void {
  sharedTransport?.shutdown();
  sharedTransport = null;
}

export type MacOnDeviceAsrProviderOptions = {
  locale: string;
  sampleRate?: number;
  allowDownload?: boolean;
  finishTimeoutMs?: number;
  transport?: MacSpeechHelperTransport;
};

export function createMacOnDeviceAsrProvider(
  options: MacOnDeviceAsrProviderOptions,
): AsrProvider | null {
  if (options.transport) {
    return new MacOnDeviceAsrProvider(options.transport, options);
  }
  if (transportOverride !== undefined) {
    return transportOverride ? new MacOnDeviceAsrProvider(transportOverride, options) : null;
  }
  if (process.platform !== 'darwin') return null;
  if (!resolveReadyMacSpeechHelperBinary()) {
    warmMacOnDeviceSpeechHelper(options.locale);
    return null;
  }
  const transport = getSharedTransport();
  if (!transport) return null;
  return new MacOnDeviceAsrProvider(transport, options);
}

export class MacOnDeviceAsrProvider implements AsrProvider {
  private readonly locale: string;
  private readonly sampleRate: number;
  private readonly allowDownload: boolean;
  private readonly finishTimeoutMs: number;
  private readonly listeners: Array<(event: AsrEvent) => void> = [];
  private sessionId: string | null = null;
  private active = false;
  private stopped = false;

  constructor(
    private readonly transport: MacSpeechHelperTransport,
    options: MacOnDeviceAsrProviderOptions,
  ) {
    this.locale = options.locale.trim() || 'en-US';
    this.sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
    this.allowDownload = options.allowDownload ?? false;
    this.finishTimeoutMs = options.finishTimeoutMs ?? DEFAULT_FINISH_TIMEOUT_MS;
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.listeners.push(callback);
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.active = false;
    const id = `mac-pcm-${++nextSessionSeq}-${Date.now()}`;
    this.sessionId = id;

    const started = await this.transport.startSession(
      id,
      this.locale,
      this.sampleRate,
      this.allowDownload,
      {
        onTranscript: (event) => {
          if (!this.active || this.stopped || event.sessionId !== this.sessionId) return;
          const text = event.text ?? '';
          if (!text.trim() && !event.isFinal) return;
          this.emit({
            type: event.isFinal ? 'stable' : 'partial',
            text,
            ...(!event.isFinal && event.submissionText !== undefined ? { submissionText: event.submissionText } : {}),
            at: Date.now(),
          });
        },
        onError: (event) => {
          if (!this.active || this.stopped || event.sessionId !== this.sessionId) return;
          if (event.reason === 'unsupported') {
            availabilityCache.set(this.locale, 'unsupported');
          }
          this.emit({
            type: 'error',
            message: event.reason || 'recognition',
            at: Date.now(),
          });
        },
      },
    );

    if (this.stopped || this.sessionId !== id) {
      this.transport.cancelSession(id);
      return;
    }

    if (!started) {
      this.sessionId = null;
      warmMacOnDeviceSpeechAssets(this.locale);
      throw new Error('macOS on-device speech recognition is not ready for this locale.');
    }

    availabilityCache.set(this.locale, 'ready');
    this.active = true;
    this.emit({ type: 'connected', at: Date.now() });
  }

  appendAudio(chunk: ArrayBuffer, _trace?: AudioTrace): void {
    if (!this.active || this.stopped || !this.sessionId || chunk.byteLength === 0) return;
    const base64 = Buffer.from(chunk).toString('base64');
    this.transport.appendPcm16(this.sessionId, base64);
  }

  async flushAudio(): Promise<void> {
    if (!this.active || this.stopped || !this.sessionId) return;
    const id = this.sessionId;
    const finalText = await this.transport.finishSession(id, this.finishTimeoutMs);
    if (this.stopped || this.sessionId !== id) return;
    if (finalText.trim()) {
      this.emit({ type: 'stable', text: finalText, at: Date.now() });
    }
    this.active = false;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.active = false;
    const id = this.sessionId;
    this.sessionId = null;
    if (id) {
      this.transport.cancelSession(id);
    }
  }

  async dispose(): Promise<void> {
    await this.stop();
  }

  private emit(event: AsrEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

export const __macOnDeviceAsrTesting = {
  reset: (override?: MacSpeechHelperTransport | null): void => {
    sharedTransport?.shutdown();
    sharedTransport = null;
    transportOverride = override;
    availabilityCache.clear();
    assetWarmupRequested.clear();
    devBuildPromise = null;
  },
  setCachedAvailability: (locale: string, status: MacOnDeviceSpeechAvailability): void => {
    availabilityCache.set(locale.trim() || 'en-US', status);
  },
};
