import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as ReactNative from 'react-native';

import { errorText } from '@/debug/fileDiagnostics';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import {
  isAndroidLargeHtmlAllowedUrl,
  isAndroidLargeHtmlDocumentUrl,
  isAndroidLargeHtmlOriginUrl,
} from '@/session/htmlNavigationPolicy';

export const ANDROID_LARGE_HTML_MIN_CHARS = 256 * 1024;
export const ANDROID_LARGE_HTML_WRITE_CHUNK_CHARS = 64 * 1024;
export const ANDROID_LARGE_HTML_MAX_LOOPBACK_SLOTS = 2;

const MIN_DISK_HEADROOM_BYTES = 64 * 1024 * 1024;
const PREVIEW_DIR_NAME = 'android-large-html';
const ENTRY_DOCUMENT = 'index.html';
const ENTRY_DISK_NAME = '0';
const MAX_PENDING_CLEANUPS = 16;
const RETRY_DELAYS_MS = [150, 350] as const;

function logCleanupFailure(
  stage: string,
  error: unknown,
  level: 'warn' | 'debug' = 'warn',
): void {
  mobileDebugLog(level, 'files', 'android large html cleanup failed', {
    stage,
    error: errorText(error),
  });
}

function closePreviewHandle(close: () => Promise<void>): void {
  void close().catch((error) => {
    logCleanupFailure('close', error);
  });
}

export type AndroidLargeHtmlSource =
  | { html: string; baseUrl?: string }
  | { uri: string };

export interface AndroidLargeHtmlAdapter {
  isAvailable(): boolean;
  start(
    html: string,
    csp: string,
    signal?: AbortSignal,
  ): Promise<{ url: string; close(): Promise<void> }>;
}

export interface AndroidLargeHtmlLoadErrorDetail {
  url?: string;
  code?: number;
  statusCode?: number;
  description?: string;
}

export interface AndroidLargeHtmlWebViewLoadEndEvent {
  nativeEvent?: {
    url?: string;
    code?: unknown;
  };
}

export interface AndroidLargeHtmlWebViewErrorEvent {
  nativeEvent?: {
    url?: string;
    code?: number;
    description?: string;
  };
}

export interface AndroidLargeHtmlWebViewHttpErrorEvent {
  nativeEvent?: {
    url?: string;
    statusCode?: number;
    description?: string;
  };
}

export interface AndroidLargeHtmlOptions {
  csp: string;
  baseUrl?: string;
  reloadKey?: string | number;
  isCurrent?: () => boolean;
  onFailure?: () => void;
}

export interface AndroidLargeHtmlResult {
  source: AndroidLargeHtmlSource | undefined;
  bootstrapUrl: string | undefined;
  origin: string | undefined;
  pending: boolean;
  failed: boolean;
  retry: () => void;
  markLoaded: (loadedUrl?: string) => void;
  markLoadError: (detail?: AndroidLargeHtmlLoadErrorDetail) => boolean;
  handleLoadEnd: (
    event?: AndroidLargeHtmlWebViewLoadEndEvent,
    onDocumentLoaded?: (loadedUrl?: string) => void,
  ) => boolean;
  handleError: (
    event?: AndroidLargeHtmlWebViewErrorEvent,
    onUnhandledError?: () => void,
  ) => void;
  handleHttpError: (
    event?: AndroidLargeHtmlWebViewHttpErrorEvent,
    onUnhandledError?: () => void,
  ) => void;
}

export interface ChunkWritableFileHandle {
  writeBytes(bytes: Uint8Array): Promise<void>;
  close(): void;
}

export interface ChunkWritableFile {
  open(mode?: unknown): ChunkWritableFileHandle;
}

export interface LoopbackTokenPool {
  acquire(signal?: AbortSignal): Promise<string>;
  release(token: string, retired?: boolean): void;
}

export function isAndroidLargeHtmlErrorEvent(
  event?: { nativeEvent?: object },
): boolean {
  const nativeEvent = event?.nativeEvent;
  return Boolean(
    nativeEvent
    && 'code' in nativeEvent
    && typeof (nativeEvent as { code?: unknown }).code === 'number',
  );
}

export function createLoopbackTokenPool(
  maxSlots: number,
  createToken: () => string,
): LoopbackTokenPool {
  const pooledTokens: string[] = [];
  const leasedTokens = new Set<string>();
  const waiters: Array<{
    resolve: (token: string) => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  const allocateToken = (): string | null => {
    for (const token of pooledTokens) {
      if (!leasedTokens.has(token)) {
        leasedTokens.add(token);
        return token;
      }
    }
    if (pooledTokens.length < maxSlots) {
      const fresh = createToken();
      pooledTokens.push(fresh);
      leasedTokens.add(fresh);
      return fresh;
    }
    return null;
  };

  return {
    acquire(signal?: AbortSignal): Promise<string> {
      if (signal?.aborted) {
        return Promise.reject(new Error('PREVIEW_CANCELLED'));
      }
      const immediate = allocateToken();
      if (immediate) {
        return Promise.resolve(immediate);
      }
      return new Promise<string>((resolve, reject) => {
        const waiter: {
          resolve: (token: string) => void;
          reject: (error: Error) => void;
          signal?: AbortSignal;
          onAbort?: () => void;
        } = { resolve, reject, signal };
        if (signal) {
          const onAbort = () => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error('PREVIEW_CANCELLED'));
          };
          waiter.onAbort = onAbort;
          signal.addEventListener('abort', onAbort, { once: true });
        }
        waiters.push(waiter);
      });
    },
    release(token: string, retired = false): void {
      const wasLeased = leasedTokens.delete(token);
      if (retired) {
        const index = pooledTokens.indexOf(token);
        if (index >= 0) pooledTokens.splice(index, 1);
      }
      if (!wasLeased) return;
      while (waiters.length > 0) {
        const nextWaiter = waiters.shift()!;
        if (nextWaiter.signal && nextWaiter.onAbort) {
          nextWaiter.signal.removeEventListener('abort', nextWaiter.onAbort);
        }
        if (nextWaiter.signal?.aborted) {
          nextWaiter.reject(new Error('PREVIEW_CANCELLED'));
          continue;
        }
        const leased = allocateToken();
        if (leased) {
          nextWaiter.resolve(leased);
        }
        return;
      }
    },
  };
}

export async function writeHtmlInChunks(
  destination: ChunkWritableFile,
  html: string,
  options?: {
    mode?: unknown;
    signal?: AbortSignal;
    chunkChars?: number;
  },
): Promise<void> {
  const chunkChars = Math.max(1, options?.chunkChars ?? ANDROID_LARGE_HTML_WRITE_CHUNK_CHARS);
  const signal = options?.signal;
  const encoder = new TextEncoder();
  const handle = destination.open(options?.mode);
  try {
    let offset = 0;
    while (offset < html.length) {
      if (signal?.aborted) {
        throw new Error('PREVIEW_CANCELLED');
      }
      let end = Math.min(offset + chunkChars, html.length);
      if (end < html.length) {
        const lastCode = html.charCodeAt(end - 1);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
          end += 1;
        }
      }
      const chunk = html.slice(offset, end);
      await handle.writeBytes(encoder.encode(chunk));
      offset = end;
    }
    if (signal?.aborted) {
      throw new Error('PREVIEW_CANCELLED');
    }
  } finally {
    try {
      handle.close();
    } catch (error) {
      logCleanupFailure('close-file', error);
    }
  }
}

let testAdapterOverride: AndroidLargeHtmlAdapter | null = null;
let defaultTokenPool: LoopbackTokenPool | null = null;

export function setAndroidLargeHtmlTestAdapter(adapter: AndroidLargeHtmlAdapter | null): void {
  testAdapterOverride = adapter;
}

function generateRandomHexToken(): string {
  const { getRandomBytes } = require('expo-crypto') as typeof import('expo-crypto');
  return Array.from(getRandomBytes(24), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function getDefaultTokenPool(): LoopbackTokenPool {
  if (!defaultTokenPool) {
    defaultTokenPool = createLoopbackTokenPool(
      ANDROID_LARGE_HTML_MAX_LOOPBACK_SLOTS,
      generateRandomHexToken,
    );
  }
  return defaultTokenPool;
}

function getPreviewModule(): {
  start?: (root: string, entry: string, token: string, csp: string, files: string[][]) => Promise<string>;
  stop?: (token: string) => Promise<void>;
} | null {
  try {
    const mod = require('../../modules/cindy-html-preview/src/CindyHtmlPreviewModule') as {
      default?: {
        start?: (root: string, entry: string, token: string, csp: string, files: string[][]) => Promise<string>;
        stop?: (token: string) => Promise<void>;
      } | null;
    };
    return mod?.default ?? null;
  } catch {
    return null;
  }
}

export interface AndroidLargeHtmlDefaultAdapterDeps {
  getPreviewModule?: typeof getPreviewModule;
  loadFileSystem?: () => typeof import('expo-file-system');
  createToken?: () => string;
  tokenPool?: LoopbackTokenPool;
}

export function createAndroidLargeHtmlDefaultAdapter(
  deps?: AndroidLargeHtmlDefaultAdapterDeps,
): AndroidLargeHtmlAdapter {
  let sweptInterruptedDirs = false;
  let isolatedPool: LoopbackTokenPool | null = null;
  const pendingStopTokens = new Set<string>();
  const pendingDeleteDirs = new Set<{ exists?: boolean; delete(): void }>();
  const loadPreviewModule = deps?.getPreviewModule ?? getPreviewModule;
  const loadFileSystem = deps?.loadFileSystem
    ?? (() => require('expo-file-system') as typeof import('expo-file-system'));
  const createToken = deps?.createToken ?? generateRandomHexToken;
  const getPool = () => {
    if (deps?.tokenPool) return deps.tokenPool;
    if (deps?.createToken) {
      if (!isolatedPool) {
        isolatedPool = createLoopbackTokenPool(
          ANDROID_LARGE_HTML_MAX_LOOPBACK_SLOTS,
          createToken,
        );
      }
      return isolatedPool;
    }
    return getDefaultTokenPool();
  };

  return {
    isAvailable() {
      const server = loadPreviewModule();
      return typeof server?.start === 'function' && typeof server?.stop === 'function';
    },
    async start(html: string, csp: string, signal?: AbortSignal) {
      const server = loadPreviewModule();
      if (!server?.start || !server?.stop) throw new Error('HTML_PREVIEW_NATIVE_UNAVAILABLE');
      if (signal?.aborted) {
        throw new Error('PREVIEW_CANCELLED');
      }
      const { Directory, File, FileMode, Paths } = loadFileSystem();
      if (pendingStopTokens.size > 0) {
        for (const staleToken of Array.from(pendingStopTokens)) {
          try {
            await server.stop(staleToken);
            pendingStopTokens.delete(staleToken);
          } catch (error) {
            logCleanupFailure('retry-stop', error, 'debug');
          }
        }
      }
      if (pendingDeleteDirs.size > 0) {
        for (const staleDir of Array.from(pendingDeleteDirs)) {
          try {
            if (staleDir.exists !== false) {
              staleDir.delete();
            }
            pendingDeleteDirs.delete(staleDir);
          } catch (error) {
            logCleanupFailure('retry-delete', error, 'debug');
          }
        }
      }
      if (!sweptInterruptedDirs) {
        sweptInterruptedDirs = true;
        try {
          const parent = new Directory(Paths.cache, PREVIEW_DIR_NAME);
          if (parent.exists) {
            for (const child of parent.list()) {
              if (child instanceof Directory && /^[a-f0-9]{48}$/.test(child.name)) {
                try {
                  child.delete();
                } catch (error) {
                  if (pendingDeleteDirs.size < MAX_PENDING_CLEANUPS) {
                    pendingDeleteDirs.add(child);
                  }
                  logCleanupFailure('sweep-delete', error);
                }
              }
            }
          }
        } catch (error) {
          logCleanupFailure('sweep', error);
        }
      }
      if (signal?.aborted) {
        throw new Error('PREVIEW_CANCELLED');
      }
      const availableDisk = Paths.availableDiskSpace;
      if (
        typeof availableDisk === 'number'
        && Number.isFinite(availableDisk)
        && availableDisk < html.length * 4 + MIN_DISK_HEADROOM_BYTES
      ) {
        throw new Error('PREVIEW_DISK_FULL');
      }
      const pool = getPool();
      const token = await pool.acquire(signal);
      let dir: InstanceType<typeof Directory> | null = null;
      let closed = false;
      let started = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        let stopFailed = false;
        try {
          if (started) {
            await server.stop!(token);
          }
        } catch (error) {
          stopFailed = true;
          if (pendingStopTokens.size < MAX_PENDING_CLEANUPS) {
            pendingStopTokens.add(token);
          }
          logCleanupFailure('stop', error);
        } finally {
          if (dir) {
            try {
              dir.delete();
            } catch (error) {
              if (pendingDeleteDirs.size < MAX_PENDING_CLEANUPS) {
                pendingDeleteDirs.add(dir);
              }
              logCleanupFailure('delete', error);
            }
          }
          pool.release(token, stopFailed);
        }
      };
      try {
        if (signal?.aborted) {
          throw new Error('PREVIEW_CANCELLED');
        }
        const dirId = createToken();
        dir = new Directory(Paths.cache, PREVIEW_DIR_NAME, dirId);
        dir.create({ intermediates: true });
        const destination = new File(dir, ENTRY_DISK_NAME);
        destination.create();
        await writeHtmlInChunks(destination, html, {
          mode: FileMode.WriteOnly,
          signal,
        });
        if (signal?.aborted) {
          throw new Error('PREVIEW_CANCELLED');
        }
        const root = decodeURIComponent(dir.uri.replace(/^file:\/\//, ''));
        started = true;
        const url = await server.start(root, ENTRY_DOCUMENT, token, csp, [
          [ENTRY_DOCUMENT, ENTRY_DISK_NAME, 'text/html'],
        ]);
        return { url, close };
      } catch (error) {
        await close();
        throw error;
      }
    },
  };
}

const defaultAdapter = createAndroidLargeHtmlDefaultAdapter();

function readPlatformOs(): string | undefined {
  try {
    return ReactNative.Platform?.OS;
  } catch {
    return undefined;
  }
}

function readAppState(): typeof ReactNative.AppState | undefined {
  try {
    return ReactNative.AppState;
  } catch {
    return undefined;
  }
}

function isAppForeground(): boolean {
  const state = readAppState()?.currentState;
  return !state || state === 'active';
}

function isOriginInSet(url: string, origins: ReadonlySet<string>): boolean {
  try {
    return origins.has(new URL(url).origin);
  } catch {
    return false;
  }
}

function isAndroidLargeHtmlLoadCompletedUrl(url: string, bootstrapUrl: string): boolean {
  if (isAndroidLargeHtmlDocumentUrl(url, bootstrapUrl)) return true;
  try {
    const target = new URL(url);
    const initial = new URL(bootstrapUrl);
    if (target.origin !== initial.origin || target.username || target.password) return false;
    return target.pathname !== initial.pathname;
  } catch {
    return false;
  }
}

function isCancelledError(error: unknown): boolean {
  return error instanceof Error && error.message === 'PREVIEW_CANCELLED';
}

function isNonRetryableStartupError(error: unknown): boolean {
  return error instanceof Error && error.message === 'PREVIEW_DISK_FULL';
}

interface ActiveHandle {
  key: number;
  url: string;
  close(): Promise<void>;
}

interface ResolvedEntry {
  key: number;
  status: 'ready' | 'failed';
  attemptId?: number;
  url?: string;
  origin?: string;
}

export function useAndroidLargeHtmlSource(
  html: string,
  options: AndroidLargeHtmlOptions,
): AndroidLargeHtmlResult {
  const { csp, baseUrl, reloadKey, isCurrent, onFailure } = options;
  const adapter = testAdapterOverride ?? defaultAdapter;
  const inlineSource = useMemo<AndroidLargeHtmlSource>(
    () => (baseUrl !== undefined ? { baseUrl, html } : { html }),
    [baseUrl, html],
  );
  const shouldServe = readPlatformOs() === 'android'
    && html.length >= ANDROID_LARGE_HTML_MIN_CHARS
    && adapter.isAvailable();
  const shouldServeRef = useRef(shouldServe);
  shouldServeRef.current = shouldServe;

  const isCurrentRef = useRef(isCurrent);
  isCurrentRef.current = isCurrent;
  const onFailureRef = useRef(onFailure);
  onFailureRef.current = onFailure;

  const inputRef = useRef<{
    id: number;
    html: string;
    csp: string;
    reloadKey: string | number | undefined;
  }>({ id: 0, html, csp, reloadKey });
  if (
    inputRef.current.html !== html
    || inputRef.current.csp !== csp
    || inputRef.current.reloadKey !== reloadKey
  ) {
    inputRef.current = { id: inputRef.current.id + 1, html, csp, reloadKey };
  }
  const currentKey = inputRef.current.id;
  const currentKeyRef = useRef(currentKey);
  currentKeyRef.current = currentKey;
  const htmlLengthRef = useRef(html.length);
  htmlLengthRef.current = html.length;

  const issuedOriginsRef = useRef<{ key: number; origins: Set<string> }>({
    key: currentKey,
    origins: new Set(),
  });
  if (issuedOriginsRef.current.key !== currentKey) {
    issuedOriginsRef.current = { key: currentKey, origins: new Set() };
  }

  const retryStateRef = useRef<{ key: number; count: number }>({
    key: currentKey,
    count: 0,
  });
  if (retryStateRef.current.key !== currentKey) {
    retryStateRef.current = { key: currentKey, count: 0 };
  }

  const [resolved, setResolved] = useState<ResolvedEntry | null>(null);
  const resolvedRef = useRef<ResolvedEntry | null>(null);
  if (resolvedRef.current && resolvedRef.current.key !== currentKey) {
    resolvedRef.current = null;
  }
  const updateResolved = useCallback((next: ResolvedEntry | null) => {
    resolvedRef.current = next;
    setResolved(next);
  }, []);

  const [resumeEpoch, setResumeEpoch] = useState(0);
  const activeRef = useRef<ActiveHandle | null>(null);
  const attemptIdRef = useRef(0);
  const startAbortRef = useRef<AbortController | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadedRef = useRef(false);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const abortStartup = useCallback(() => {
    const controller = startAbortRef.current;
    if (!controller) return;
    startAbortRef.current = null;
    controller.abort();
  }, []);

  const releaseActive = useCallback(() => {
    const active = activeRef.current;
    if (!active) return;
    activeRef.current = null;
    closePreviewHandle(active.close);
  }, []);

  const markFailed = useCallback((event: string, detail: Record<string, unknown>) => {
    clearRetryTimer();
    abortStartup();
    releaseActive();
    const key = currentKeyRef.current;
    const alreadyFailed = resolvedRef.current?.key === key && resolvedRef.current.status === 'failed';
    loadedRef.current = false;
    updateResolved({ key, status: 'failed' });
    if (!alreadyFailed) {
      mobileDebugLog('warn', 'files', event, detail);
      if (isCurrentRef.current?.() !== false) {
        onFailureRef.current?.();
      }
    }
  }, [abortStartup, clearRetryTimer, releaseActive, updateResolved]);

  const scheduleBoundedRetry = useCallback((): boolean => {
    const key = currentKeyRef.current;
    if (retryStateRef.current.key !== key) {
      retryStateRef.current = { key, count: 0 };
    }
    const attemptIndex = retryStateRef.current.count;
    if (attemptIndex >= RETRY_DELAYS_MS.length) {
      return false;
    }
    const delayMs = RETRY_DELAYS_MS[attemptIndex]!;
    retryStateRef.current.count = attemptIndex + 1;
    clearRetryTimer();
    loadedRef.current = false;
    updateResolved(null);
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      if (currentKeyRef.current !== key || !shouldServeRef.current || !isAppForeground()) {
        return;
      }
      setResumeEpoch((epoch) => epoch + 1);
    }, delayMs);
    return true;
  }, [clearRetryTimer, updateResolved]);

  const retry = useCallback(() => {
    if (!shouldServeRef.current) return;
    clearRetryTimer();
    abortStartup();
    releaseActive();
    retryStateRef.current = { key: currentKeyRef.current, count: 0 };
    loadedRef.current = false;
    updateResolved(null);
    if (isAppForeground()) {
      setResumeEpoch((epoch) => epoch + 1);
    }
  }, [abortStartup, clearRetryTimer, releaseActive, updateResolved]);

  useEffect(() => {
    if (!shouldServe) {
      clearRetryTimer();
      abortStartup();
      loadedRef.current = false;
      resolvedRef.current = null;
      releaseActive();
      return;
    }
    const appState = readAppState();
    if (typeof appState?.addEventListener !== 'function') return;
    let sawBackground = !isAppForeground();
    const subscription = appState.addEventListener('change', (nextState) => {
      const currentEntry = resolvedRef.current?.key === currentKey ? resolvedRef.current : null;
      const isFailed = currentEntry?.status === 'failed';
      if (nextState === 'active') {
        if (sawBackground && !loadedRef.current && !isFailed) {
          sawBackground = false;
          setResumeEpoch((epoch) => epoch + 1);
        } else {
          sawBackground = false;
        }
        return;
      }
      sawBackground = true;
      if (!loadedRef.current && !isFailed) {
        clearRetryTimer();
        abortStartup();
        releaseActive();
        if (currentEntry) {
          updateResolved(null);
        }
      }
    });
    return () => {
      subscription.remove();
    };
  }, [abortStartup, clearRetryTimer, currentKey, releaseActive, shouldServe, updateResolved]);

  useEffect(() => {
    if (!shouldServe) return;
    loadedRef.current = false;
    if (!isAppForeground()) return;
    let cancelled = false;
    const controller = new AbortController();
    startAbortRef.current = controller;
    void adapter
      .start(html, csp, controller.signal)
      .then((handle) => {
        if (startAbortRef.current === controller) {
          startAbortRef.current = null;
        }
        if (cancelled || controller.signal.aborted || !isAppForeground()) {
          closePreviewHandle(handle.close);
          return;
        }
        let origin: string;
        try {
          origin = new URL(handle.url).origin;
        } catch (error) {
          closePreviewHandle(handle.close);
          throw error;
        }
        if (issuedOriginsRef.current.key === currentKey) {
          issuedOriginsRef.current.origins.add(origin);
        }
        const attemptId = attemptIdRef.current + 1;
        attemptIdRef.current = attemptId;
        releaseActive();
        activeRef.current = { key: currentKey, url: handle.url, close: handle.close };
        updateResolved({ key: currentKey, status: 'ready', attemptId, url: handle.url, origin });
      })
      .catch((error) => {
        if (startAbortRef.current === controller) {
          startAbortRef.current = null;
        }
        if (cancelled || controller.signal.aborted || isCancelledError(error) || !isAppForeground()) {
          return;
        }
        if (!isNonRetryableStartupError(error) && scheduleBoundedRetry()) {
          return;
        }
        markFailed('android large html preview failed', {
          chars: html.length,
          attempts: retryStateRef.current.count + 1,
          error: errorText(error),
        });
      });
    return () => {
      cancelled = true;
      clearRetryTimer();
      if (startAbortRef.current === controller) {
        startAbortRef.current = null;
      }
      controller.abort();
      releaseActive();
    };
  }, [
    adapter,
    clearRetryTimer,
    csp,
    currentKey,
    html,
    markFailed,
    releaseActive,
    resumeEpoch,
    scheduleBoundedRetry,
    shouldServe,
    updateResolved,
  ]);

  const markLoaded = useCallback((loadedUrl?: string) => {
    const active = activeRef.current;
    if (!active || active.key !== currentKeyRef.current) return;
    if (!loadedUrl || !isAndroidLargeHtmlLoadCompletedUrl(loadedUrl, active.url)) return;
    clearRetryTimer();
    loadedRef.current = true;
    releaseActive();
  }, [clearRetryTimer, releaseActive]);

  const markLoadError = useCallback((detail?: AndroidLargeHtmlLoadErrorDetail): boolean => {
    if (!shouldServeRef.current) {
      return false;
    }
    const key = currentKeyRef.current;
    const entry = resolvedRef.current?.key === key ? resolvedRef.current : null;
    const activeUrl = entry?.status === 'ready' ? entry.url : undefined;
    const detailUrl = detail?.url;
    const matchesActiveOrigin = Boolean(
      detailUrl && activeUrl && isAndroidLargeHtmlOriginUrl(detailUrl, activeUrl),
    );
    const matchesIssuedOrigin = Boolean(
      detailUrl
      && issuedOriginsRef.current.key === key
      && isOriginInSet(detailUrl, issuedOriginsRef.current.origins),
    );
    if (detailUrl && !matchesActiveOrigin && !matchesIssuedOrigin) {
      return false;
    }
    if (!activeUrl) {
      if (matchesIssuedOrigin || !detailUrl) return true;
      return entry?.status === 'failed';
    }
    if (detailUrl && !matchesActiveOrigin) {
      return true;
    }
    if (detailUrl && !isAndroidLargeHtmlAllowedUrl(detailUrl, activeUrl, false)) {
      return true;
    }
    if (!isAppForeground()) {
      releaseActive();
      clearRetryTimer();
      loadedRef.current = false;
      updateResolved(null);
      return true;
    }
    if (loadedRef.current) {
      return true;
    }
    releaseActive();
    if (scheduleBoundedRetry()) {
      return true;
    }
    markFailed('android large html load failed', {
      chars: htmlLengthRef.current,
      attempts: retryStateRef.current.count + 1,
      code: detail?.code,
      statusCode: detail?.statusCode,
      error: detail?.description ? errorText(detail.description) : undefined,
    });
    return true;
  }, [clearRetryTimer, markFailed, releaseActive, scheduleBoundedRetry, updateResolved]);

  const activeEntry = shouldServe && resolved?.key === currentKey ? resolved : null;
  const readyAttemptId = activeEntry?.status === 'ready' ? activeEntry.attemptId : undefined;
  const readyUrl = activeEntry?.status === 'ready' ? activeEntry.url : undefined;
  const readySource = useMemo<AndroidLargeHtmlSource | undefined>(
    () => (readyUrl ? { uri: readyUrl } : undefined),
    [readyUrl],
  );

  const handleLoadEnd = useCallback((
    event?: AndroidLargeHtmlWebViewLoadEndEvent,
    onDocumentLoaded?: (loadedUrl?: string) => void,
  ): boolean => {
    if (isCurrent && !isCurrent()) return false;
    if (isAndroidLargeHtmlErrorEvent(event)) return false;
    const entry = resolvedRef.current?.key === currentKeyRef.current ? resolvedRef.current : null;
    if (
      readyAttemptId !== undefined
      && (!shouldServeRef.current || entry?.status !== 'ready' || entry.attemptId !== readyAttemptId)
    ) {
      return false;
    }
    const bootstrapUrl = entry?.status === 'ready' ? entry.url : undefined;
    if (shouldServeRef.current && !bootstrapUrl) return false;
    const loadedUrl = event?.nativeEvent?.url;
    if (bootstrapUrl && (!loadedUrl || !isAndroidLargeHtmlLoadCompletedUrl(loadedUrl, bootstrapUrl))) {
      return false;
    }
    markLoaded(loadedUrl);
    onDocumentLoaded?.(loadedUrl);
    return true;
  }, [isCurrent, markLoaded, readyAttemptId]);

  const handleError = useCallback((
    event?: AndroidLargeHtmlWebViewErrorEvent,
    onUnhandledError?: () => void,
  ): void => {
    if (isCurrent && !isCurrent()) return;
    if (readyAttemptId !== undefined) {
      const entry = resolvedRef.current?.key === currentKeyRef.current ? resolvedRef.current : null;
      if (!shouldServeRef.current || entry?.status !== 'ready' || entry.attemptId !== readyAttemptId) {
        return;
      }
    }
    const handled = markLoadError({
      url: event?.nativeEvent?.url,
      code: event?.nativeEvent?.code,
      description: event?.nativeEvent?.description,
    });
    if (!handled) onUnhandledError?.();
  }, [isCurrent, markLoadError, readyAttemptId]);

  const handleHttpError = useCallback((
    event?: AndroidLargeHtmlWebViewHttpErrorEvent,
    onUnhandledError?: () => void,
  ): void => {
    if (isCurrent && !isCurrent()) return;
    if (readyAttemptId !== undefined) {
      const entry = resolvedRef.current?.key === currentKeyRef.current ? resolvedRef.current : null;
      if (!shouldServeRef.current || entry?.status !== 'ready' || entry.attemptId !== readyAttemptId) {
        return;
      }
    }
    const handled = markLoadError({
      url: event?.nativeEvent?.url,
      statusCode: event?.nativeEvent?.statusCode,
      description: event?.nativeEvent?.description,
    });
    if (!handled) onUnhandledError?.();
  }, [isCurrent, markLoadError, readyAttemptId]);

  if (!shouldServe) {
    return {
      source: inlineSource,
      bootstrapUrl: undefined,
      origin: undefined,
      pending: false,
      failed: false,
      retry,
      markLoaded,
      markLoadError,
      handleLoadEnd,
      handleError,
      handleHttpError,
    };
  }
  if (!activeEntry) {
    return {
      source: undefined,
      bootstrapUrl: undefined,
      origin: undefined,
      pending: true,
      failed: false,
      retry,
      markLoaded,
      markLoadError,
      handleLoadEnd,
      handleError,
      handleHttpError,
    };
  }
  if (readySource && readyUrl) {
    return {
      source: readySource,
      bootstrapUrl: readyUrl,
      origin: activeEntry.origin,
      pending: false,
      failed: false,
      retry,
      markLoaded,
      markLoadError,
      handleLoadEnd,
      handleError,
      handleHttpError,
    };
  }
  return {
    source: undefined,
    bootstrapUrl: undefined,
    origin: undefined,
    pending: false,
    failed: true,
    retry,
    markLoaded,
    markLoadError,
    handleLoadEnd,
    handleError,
    handleHttpError,
  };
}
