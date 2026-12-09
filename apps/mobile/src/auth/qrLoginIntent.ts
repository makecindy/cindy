import { useSyncExternalStore } from 'react';
import {
  decodeQrLoginUrl,
  QR_LOGIN_QUERY_PARAM,
  type QrLoginPayload,
} from '@cindy/auth-client';

const QR_LOGIN_INTENT_TTL_MS = 2 * 60_000;
const SCHEME_PREFIX = /^([a-zA-Z][\w+.-]*):\/\//;
const ALLOWED_SCHEMES = new Set(['https', 'http', 'cindy', 'cindycn', 'cindydev']);

export interface QrLoginIntent {
  readonly id: number;
  readonly payload: QrLoginPayload | null;
}

let pending: QrLoginIntent | null = null;
let pendingConsentRequired = false;
let sequence = 0;
let expiry: ReturnType<typeof setTimeout> | undefined;
let qrAddAccountSessionId = 0;
let qrAddAccountSequence = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function release(): void {
  pending = null;
  pendingConsentRequired = false;
  clearTimeout(expiry);
  expiry = undefined;
}

function extractPathAndQuery(rawPath: string): { pathname: string; hasParam: boolean } | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const schemeMatch = SCHEME_PREFIX.exec(trimmed);
  if (schemeMatch && !ALLOWED_SCHEMES.has(schemeMatch[1].toLowerCase())) {
    return null;
  }
  let url: URL;
  try {
    if (schemeMatch) {
      url = new URL(trimmed);
    } else {
      const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
      url = new URL(`cindy://${normalized.replace(/^\/+/, '')}`);
    }
  } catch {
    return null;
  }
  const isCustomScheme = url.protocol !== 'https:' && url.protocol !== 'http:';
  const rawPathname = isCustomScheme
    ? (url.hostname ? `/${url.hostname}${url.pathname}` : url.pathname)
    : url.pathname;
  const pathname = rawPathname.replace(/^\/+/, '/').replace(/\/+$/, '') || '/';
  return {
    pathname: pathname.toLowerCase(),
    hasParam: url.searchParams.has(QR_LOGIN_QUERY_PARAM),
  };
}

export function isQrLoginLinkPath(path: string): boolean {
  const parsed = extractPathAndQuery(path);
  if (!parsed) return false;
  if (parsed.pathname === '/app/login' || parsed.pathname === '/qr-login') {
    return true;
  }
  return parsed.pathname === '/download' && parsed.hasParam;
}

export function parseQrLoginDeepLink(path: string): QrLoginPayload | null {
  const trimmed = path.trim();
  if (!trimmed) return null;
  const candidate = SCHEME_PREFIX.test(trimmed)
    ? trimmed
    : `cindy://${trimmed.replace(/^\/+/, '')}`;
  return decodeQrLoginUrl(candidate);
}

export function receiveQrLoginIntent(path: string): boolean {
  if (!isQrLoginLinkPath(path)) return false;
  release();
  const payload = parseQrLoginDeepLink(path);
  pending = { id: ++sequence, payload };
  expiry = setTimeout(clearQrLoginIntent, QR_LOGIN_INTENT_TTL_MS);
  notify();
  return true;
}

export function takePendingQrLoginIntent(expectedId?: number): QrLoginIntent | null {
  if (!pending || (expectedId !== undefined && pending.id !== expectedId)) return null;
  const next = pending;
  release();
  notify();
  return next;
}

export function takeQrLoginIntentForNavigation(expectedId: number, isAuthenticated: boolean): QrLoginIntent | null {
  if (pending?.id !== expectedId) return null;
  if (!isAuthenticated && pending.payload) {
    pendingConsentRequired = true;
    return null;
  }
  const consentWasRequired = pendingConsentRequired;
  const intent = takePendingQrLoginIntent(expectedId);
  return consentWasRequired ? null : intent;
}

export function clearQrLoginIntent(): void {
  if (!pending) return;
  release();
  notify();
}

export const getPendingQrLoginIntent = (): QrLoginIntent | null => pending;

export function subscribeQrLoginIntent(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const usePendingQrLoginIntent = (): QrLoginIntent | null =>
  useSyncExternalStore(
    subscribeQrLoginIntent,
    getPendingQrLoginIntent,
    getPendingQrLoginIntent,
  );

export function startQrAddAccountSession(): number {
  qrAddAccountSessionId = ++qrAddAccountSequence;
  notify();
  return qrAddAccountSessionId;
}

export function clearQrAddAccountSession(expectedId?: number): void {
  if (qrAddAccountSessionId === 0) return;
  if (expectedId !== undefined && qrAddAccountSessionId !== expectedId) return;
  qrAddAccountSessionId = 0;
  notify();
}

export const getQrAddAccountSessionId = (): number => qrAddAccountSessionId;

export function isQrAddAccountSession(): boolean {
  return qrAddAccountSessionId > 0;
}

export const useQrAddAccountSessionId = (): number =>
  useSyncExternalStore(
    subscribeQrLoginIntent,
    getQrAddAccountSessionId,
    getQrAddAccountSessionId,
  );
