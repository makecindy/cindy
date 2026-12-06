/**
 * 外部深链拉起的扫码登录（iOS Universal Links、Android App Links 与官网兜底的自定义 scheme）。
 *
 * 接受：
 * - `https://<host>/app/login?cindy_login=<payload>`（以及旧版桌面出的 `/download/?cindy_login=<payload>`）
 * - `cindy://qr-login?cindy_login=<payload>` / `cindycn://...` / `cindydev://...`
 * - Expo Router 剥离 scheme/host 后的相对路径 `/app/login?...`、`/qr-login?...`、`/download/?cindy_login=...`
 *
 * 一次性扫码凭据（`scanToken`）只留在内存，不进路由状态、日志或持久化存储；2 分钟（与服务端
 * handoff 有效期一致）后自动丢弃。残缺链接同样拦截，避免落到 404 或把原始参数写进路由。
 */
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
  /** 每收到一条链接加一，便于同页重复扫码时触发新认领。 */
  readonly id: number;
  /** null 表示命中了扫码登录路径，但参数缺失、篡改或格式非法。 */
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
  // 自定义 scheme（cindy://qr-login?...）里 qr-login 在 host 段；三斜杠形式（cindy:///qr-login?...）
  // 和 https 链接里在 pathname 段。统一归一化前导与末尾斜杠，防止漏拦把 cindy_login 透进路由。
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

/** 该路径是否属于外部拉起的扫码登录链接（含参数残缺的 `/app/login` 与 `/qr-login`）。 */
export function isQrLoginLinkPath(path: string): boolean {
  const parsed = extractPathAndQuery(path);
  if (!parsed) return false;
  if (parsed.pathname === '/app/login' || parsed.pathname === '/qr-login') {
    return true;
  }
  return parsed.pathname === '/download' && parsed.hasParam;
}

/** 从完整深链或 Router 剥离 scheme 后的相对路径中解码 `QrLoginPayload`。 */
export function parseQrLoginDeepLink(path: string): QrLoginPayload | null {
  const trimmed = path.trim();
  if (!trimmed) return null;
  const candidate = SCHEME_PREFIX.test(trimmed)
    ? trimmed
    : `cindy://${trimmed.replace(/^\/+/, '')}`;
  return decodeQrLoginUrl(candidate);
}

/**
 * 收下一条扫码登录链接。命中时返回 true，调用方不得再把原始 URL 交给路由。
 * 先替换掉上一条未消费的链接，再在内存保留本次解析结果。
 */
export function receiveQrLoginIntent(path: string): boolean {
  if (!isQrLoginLinkPath(path)) return false;
  release();
  const payload = parseQrLoginDeepLink(path);
  pending = { id: ++sequence, payload };
  expiry = setTimeout(clearQrLoginIntent, QR_LOGIN_INTENT_TTL_MS);
  notify();
  return true;
}

/** 取走并清空当前待处理的扫码登录链接（一次消费）。 */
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

/** 标记本次 `/add-account` 由外部扫码深链拉起；单调序号用于隔离取消在途时又扫新码的竞态。 */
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
