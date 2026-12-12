import { randomUUID } from 'node:crypto';

import { GHOST_ICON_PORTABLE_MAX_BYTES } from '../../shared/ghost.js';
import type {
  ForgeIconConversionRequest,
  ForgeIconConversionResponse,
} from './forgeIconConversionProtocol.js';

export const FORGE_ICON_CONVERT_TIMEOUT_MS = 5_000;
export const FORGE_ICON_CONVERT_TERMINATION_GRACE_MS = 1_000;
export const FORGE_ICON_CONVERT_TERMINATION_POLL_MS = 100;
export const FORGE_ICON_CONVERT_QUARANTINE_POLL_MS = 1_000;

export interface ForgeIconConversionChildLike {
  pid?: number;
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): void;
  on(event: 'exit', listener: (code: number) => void): void;
  on(event: 'error', listener: (type: string, location: string, report: string) => void): void;
  kill(): boolean;
}

interface ForgeIconConverterOptions {
  fork: () => ForgeIconConversionChildLike;
  timeoutMs?: number;
  maxOutputBytes?: number;
  terminationGraceMs?: number;
  isPidAlive?: (pid: number) => boolean;
}

interface ActiveForgeIconConversion {
  child: ForgeIconConversionChildLike;
  id: string;
  settled: boolean;
  lastKnownPid?: number;
  timer?: ReturnType<typeof setTimeout>;
  terminationTimer?: ReturnType<typeof setTimeout>;
  terminationStartedAt?: number;
  terminationEscalated?: boolean;
}

export function createForgeIconConverter(options: ForgeIconConverterOptions) {
  const timeoutMs = options.timeoutMs ?? FORGE_ICON_CONVERT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? GHOST_ICON_PORTABLE_MAX_BYTES;
  const terminationGraceMs = Math.max(
    1,
    options.terminationGraceMs ?? FORGE_ICON_CONVERT_TERMINATION_GRACE_MS,
  );
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const nativeTimeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  let active: ActiveForgeIconConversion | null = null;

  return async function convertForgeIconToPng(absPath: string): Promise<Buffer> {
    if (active) throw new Error('AI 图标转换繁忙，已使用默认图标');

    let child: ForgeIconConversionChildLike;
    try {
      child = options.fork();
    } catch (error) {
      throw new Error(`AI 图标转换进程启动失败:${errorMessage(error)}`);
    }

    const initialPid = child.pid;
    const state: ActiveForgeIconConversion = {
      child,
      id: randomUUID(),
      settled: false,
      lastKnownPid: isValidPid(initialPid) ? initialPid : undefined,
    };
    active = state;

    return new Promise<Buffer>((resolve, reject) => {
      const clearTimer = (): void => {
        if (state.timer !== undefined) {
          clearTimeout(state.timer);
          state.timer = undefined;
        }
      };
      const clearTerminationTimer = (): void => {
        if (state.terminationTimer !== undefined) {
          clearTimeout(state.terminationTimer);
          state.terminationTimer = undefined;
        }
      };
      const release = (): void => {
        clearTerminationTimer();
        if (active === state) active = null;
      };
      const rememberPid = (): number | undefined => {
        const currentPid = child.pid;
        if (isValidPid(currentPid)) state.lastKnownPid = currentPid;
        return state.lastKnownPid;
      };
      const childIsKnownDead = (): boolean => {
        const pid = rememberPid();
        if (pid === undefined) return false;
        try {
          return !isPidAlive(pid);
        } catch {
          return false;
        }
      };
      const scheduleTerminationPoll = (delayMs: number): void => {
        if (active !== state) return;
        clearTerminationTimer();
        state.terminationTimer = setTimeout(() => {
          state.terminationTimer = undefined;
          pollTermination();
        }, delayMs);
        state.terminationTimer.unref?.();
      };
      const pollTermination = (): void => {
        if (active !== state) return;
        if (childIsKnownDead()) {
          release();
          return;
        }

        const startedAt = state.terminationStartedAt ?? Date.now();
        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs < terminationGraceMs) {
          scheduleTerminationPoll(
            Math.min(FORGE_ICON_CONVERT_TERMINATION_POLL_MS, terminationGraceMs - elapsedMs),
          );
          return;
        }

        if (!state.terminationEscalated) {
          state.terminationEscalated = true;
          try {
            child.kill();
          } catch {
          }
        }
        scheduleTerminationPoll(FORGE_ICON_CONVERT_QUARANTINE_POLL_MS);
      };
      const requestTermination = (): void => {
        if (state.terminationStartedAt !== undefined) return;
        state.terminationStartedAt = Date.now();
        rememberPid();
        try {
          child.kill();
        } catch {
        }
        pollTermination();
      };
      const complete = (operation: () => void): void => {
        if (state.settled) return;
        state.settled = true;
        clearTimer();
        requestTermination();
        operation();
      };
      const failAndTerminate = (error: Error): void => {
        if (state.settled) return;
        state.settled = true;
        clearTimer();
        requestTermination();
        reject(error);
      };

      child.on('message', (message) => {
        const response = parseForgeIconConversionResponse(message, state.id);
        if (!response) return;
        if (!response.ok) {
          complete(() => reject(new Error(response.error)));
          return;
        }
        const png = Buffer.from(response.png);
        if (png.byteLength === 0 || png.byteLength > maxOutputBytes) {
          complete(() => reject(new Error(`AI 图标转换结果必须在 1–${maxOutputBytes} 字节之间`)));
          return;
        }
        complete(() => resolve(png));
      });
      child.on('error', (type, location) => {
        const error = new Error(`AI 图标转换进程异常:${type}${location ? `(${location})` : ''}`);
        if (!state.settled) failAndTerminate(error);
      });
      child.on('exit', (code) => {
        clearTimer();
        release();
        if (state.settled) return;
        state.settled = true;
        reject(new Error(`AI 图标转换进程已退出(${code})`));
      });

      state.timer = setTimeout(() => {
        failAndTerminate(new Error(`AI 图标转换超时(${timeoutMs}ms)`));
      }, timeoutMs);
      state.timer.unref?.();

      const request: ForgeIconConversionRequest = {
        kind: 'convert',
        id: state.id,
        absPath,
        timeoutSeconds: nativeTimeoutSeconds,
      };
      try {
        child.postMessage(request);
      } catch (error) {
        failAndTerminate(new Error(`AI 图标转换请求失败:${errorMessage(error)}`));
      }
    });
  };
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function isValidPid(pid: number | undefined): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0;
}

function parseForgeIconConversionResponse(
  value: unknown,
  expectedId: string,
): ForgeIconConversionResponse | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<ForgeIconConversionResponse>;
  if (candidate.kind !== 'result' || candidate.id !== expectedId) return null;
  if (candidate.ok === false) {
    return typeof candidate.error === 'string' && candidate.error.length > 0
      ? (candidate as Extract<ForgeIconConversionResponse, { ok: false }>)
      : null;
  }
  if (candidate.ok !== true || !(candidate.png instanceof Uint8Array)) return null;
  return candidate as Extract<ForgeIconConversionResponse, { ok: true }>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
