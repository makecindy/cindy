import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as ReactNative from 'react-native';

import { errorText } from '@/debug/fileDiagnostics';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import {
  isAndroidLargeHtmlDocumentUrl,
  isAndroidLargeHtmlOriginUrl,
} from '@/session/htmlNavigationPolicy';

export const ANDROID_LARGE_HTML_MIN_CHARS = 256 * 1024;

const MIN_DISK_HEADROOM_BYTES = 64 * 1024 * 1024;
const PREVIEW_DIR_NAME = 'android-large-html';
const ENTRY_DOCUMENT = 'index.html';
const ENTRY_DISK_NAME = '0';

export type AndroidLargeHtmlSource =
  | { html: string; baseUrl?: string }
  | { uri: string };

export interface AndroidLargeHtmlAdapter {
  isAvailable(): boolean;
  start(html: string, csp: string): Promise<{ url: string; close(): Promise<void> }>;
}

export interface AndroidLargeHtmlLoadErrorDetail {
  url?: string;
  code?: number;
  statusCode?: number;
  description?: string;
}

export interface AndroidLargeHtmlResult {
  source: AndroidLargeHtmlSource | undefined;
  bootstrapUrl: string | undefined;
  origin: string | undefined;
  pending: boolean;
  markLoaded: (loadedUrl?: string) => void;
  markLoadError: (detail?: AndroidLargeHtmlLoadErrorDetail) => boolean;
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

let testAdapterOverride: AndroidLargeHtmlAdapter | null = null;
let sweptInterruptedDirs = false;

export function setAndroidLargeHtmlTestAdapter(adapter: AndroidLargeHtmlAdapter | null): void {
  testAdapterOverride = adapter;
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

function createDefaultAdapter(): AndroidLargeHtmlAdapter {
  return {
    isAvailable() {
      const server = getPreviewModule();
      return typeof server?.start === 'function' && typeof server?.stop === 'function';
    },
    async start(html: string, csp: string) {
      const server = getPreviewModule();
      if (!server?.start || !server?.stop) throw new Error('HTML_PREVIEW_NATIVE_UNAVAILABLE');
      const { Directory, File, Paths } = require('expo-file-system') as typeof import('expo-file-system');
      const { getRandomBytes } = require('expo-crypto') as typeof import('expo-crypto');
      if (!sweptInterruptedDirs) {
        sweptInterruptedDirs = true;
        try {
          const parent = new Directory(Paths.cache, PREVIEW_DIR_NAME);
          if (parent.exists) {
            for (const child of parent.list()) {
              if (child instanceof Directory && /^[a-f0-9]{48}$/.test(child.name)) {
                try { child.delete(); } catch {}
              }
            }
          }
        } catch {}
      }
      const availableDisk = Paths.availableDiskSpace;
      if (
        typeof availableDisk === 'number'
        && Number.isFinite(availableDisk)
        && availableDisk < html.length * 4 + MIN_DISK_HEADROOM_BYTES
      ) {
        throw new Error('PREVIEW_DISK_FULL');
      }
      const token = Array.from(getRandomBytes(24), (byte) => byte.toString(16).padStart(2, '0')).join('');
      const dir = new Directory(Paths.cache, PREVIEW_DIR_NAME, token);
      dir.create({ intermediates: true });
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        try {
          await server.stop!(token);
        } catch {
        } finally {
          try { dir.delete(); } catch {}
        }
      };
      try {
        const destination = new File(dir, ENTRY_DISK_NAME);
        destination.create();
        destination.writeSync(html);
        const root = decodeURIComponent(dir.uri.replace(/^file:\/\//, ''));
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

const defaultAdapter = createDefaultAdapter();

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

interface ActiveHandle {
  key: number;
  url: string;
  close(): Promise<void>;
}

interface ResolvedEntry {
  key: number;
  status: 'ready' | 'fallback';
  url?: string;
  origin?: string;
}

export function useAndroidLargeHtmlSource(
  html: string,
  options: { csp: string; baseUrl?: string; reloadKey?: string | number },
): AndroidLargeHtmlResult {
  const { csp, baseUrl, reloadKey } = options;
  const adapter = testAdapterOverride ?? defaultAdapter;
  const inlineSource = useMemo<AndroidLargeHtmlSource>(
    () => (baseUrl !== undefined ? { baseUrl, html } : { html }),
    [baseUrl, html],
  );
  const shouldServe = readPlatformOs() === 'android'
    && html.length >= ANDROID_LARGE_HTML_MIN_CHARS
    && adapter.isAvailable();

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
  const loadedRef = useRef(false);

  const releaseActive = useCallback(() => {
    const active = activeRef.current;
    if (!active) return;
    activeRef.current = null;
    void active.close().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!shouldServe) {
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
      const isFallback = currentEntry?.status === 'fallback';
      if (nextState === 'active') {
        if (sawBackground && !loadedRef.current && !isFallback) {
          sawBackground = false;
          setResumeEpoch((epoch) => epoch + 1);
        } else {
          sawBackground = false;
        }
        return;
      }
      sawBackground = true;
      if (!loadedRef.current && !isFallback) {
        releaseActive();
        if (currentEntry) {
          updateResolved(null);
        }
      }
    });
    return () => {
      subscription.remove();
    };
  }, [currentKey, releaseActive, shouldServe, updateResolved]);

  useEffect(() => {
    if (!shouldServe) return;
    loadedRef.current = false;
    if (!isAppForeground()) return;
    let cancelled = false;
    void adapter
      .start(html, csp)
      .then((handle) => {
        if (cancelled || !isAppForeground()) {
          void handle.close().catch(() => undefined);
          return;
        }
        let origin: string;
        try {
          origin = new URL(handle.url).origin;
        } catch (error) {
          void handle.close().catch(() => undefined);
          throw error;
        }
        releaseActive();
        activeRef.current = { key: currentKey, url: handle.url, close: handle.close };
        updateResolved({ key: currentKey, status: 'ready', url: handle.url, origin });
      })
      .catch((error) => {
        if (cancelled) return;
        if (!isAppForeground()) return;
        mobileDebugLog('warn', 'files', 'android large html preview fallback', {
          chars: html.length,
          error: errorText(error),
        });
        loadedRef.current = true;
        updateResolved({ key: currentKey, status: 'fallback' });
      });
    return () => {
      cancelled = true;
      releaseActive();
    };
  }, [adapter, csp, currentKey, html, releaseActive, resumeEpoch, shouldServe, updateResolved]);

  const markLoaded = useCallback((loadedUrl?: string) => {
    const active = activeRef.current;
    if (!active || active.key !== currentKeyRef.current) return;
    if (loadedUrl && !isAndroidLargeHtmlDocumentUrl(loadedUrl, active.url)) return;
    loadedRef.current = true;
    releaseActive();
  }, [releaseActive]);

  const markLoadError = useCallback((detail?: AndroidLargeHtmlLoadErrorDetail): boolean => {
    const entry = resolvedRef.current;
    if (!entry || entry.key !== currentKeyRef.current || entry.status !== 'ready' || !entry.url) {
      return false;
    }
    if (detail?.url && !isAndroidLargeHtmlOriginUrl(detail.url, entry.url)) {
      return false;
    }
    releaseActive();
    if (!isAppForeground()) {
      loadedRef.current = false;
      updateResolved(null);
      return true;
    }
    mobileDebugLog('warn', 'files', 'android large html load fallback', {
      chars: htmlLengthRef.current,
      code: detail?.code,
      statusCode: detail?.statusCode,
      error: detail?.description ? errorText(detail.description) : undefined,
    });
    loadedRef.current = true;
    updateResolved({ key: currentKeyRef.current, status: 'fallback' });
    return true;
  }, [releaseActive, updateResolved]);

  const activeEntry = shouldServe && resolved?.key === currentKey ? resolved : null;
  const readyUrl = activeEntry?.status === 'ready' ? activeEntry.url : undefined;
  const readySource = useMemo<AndroidLargeHtmlSource | undefined>(
    () => (readyUrl ? { uri: readyUrl } : undefined),
    [readyUrl],
  );

  if (!shouldServe) {
    return {
      source: inlineSource,
      bootstrapUrl: undefined,
      origin: undefined,
      pending: false,
      markLoaded,
      markLoadError,
    };
  }
  if (!activeEntry) {
    return {
      source: undefined,
      bootstrapUrl: undefined,
      origin: undefined,
      pending: true,
      markLoaded,
      markLoadError,
    };
  }
  if (readySource && readyUrl) {
    return {
      source: readySource,
      bootstrapUrl: readyUrl,
      origin: activeEntry.origin,
      pending: false,
      markLoaded,
      markLoadError,
    };
  }
  return {
    source: inlineSource,
    bootstrapUrl: undefined,
    origin: undefined,
    pending: false,
    markLoaded,
    markLoadError,
  };
}
