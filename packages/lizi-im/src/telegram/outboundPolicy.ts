import { stripTelegramHtmlTags } from './markdown.js';

export interface TelegramErrorShape {
  errorCode?: number;
  message: string;
  retryAfterSec?: number;
}

function errorCodeOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const code = (err as { errorCode?: unknown }).errorCode;
  return typeof code === 'number' ? code : undefined;
}

function messageOf(err: unknown): string {
  if (typeof err !== 'object' || err === null) return '';
  const message = (err as { message?: unknown }).message;
  return typeof message === 'string' ? message : '';
}

export const TELEGRAM_RETRY_AFTER_FALLBACK_MS = 3_000;

export function telegramRetryAfterWaitMs(retryAfterSec: number | undefined): number {
  if (typeof retryAfterSec !== 'number') return TELEGRAM_RETRY_AFTER_FALLBACK_MS;
  if (!Number.isFinite(retryAfterSec) || retryAfterSec <= 0)
    return TELEGRAM_RETRY_AFTER_FALLBACK_MS;
  return retryAfterSec * 1000;
}

export function isTelegramRateLimited(err: unknown): boolean {
  return errorCodeOf(err) === 429;
}

export function telegramRateLimitWaitMs(err: unknown): number {
  const retryAfterSec = (err as { retryAfterSec?: unknown } | null)?.retryAfterSec;
  return telegramRetryAfterWaitMs(typeof retryAfterSec === 'number' ? retryAfterSec : undefined);
}

export function isTelegramBadRequest(err: unknown): boolean {
  return errorCodeOf(err) === 400;
}

export function isTelegramMessageNotModified(err: unknown): boolean {
  return errorCodeOf(err) !== undefined && /not modified/i.test(messageOf(err));
}

export async function callWithTelegramRateLimitRetry<T>(
  call: () => Promise<T>,
  opts: {
    sleep: (ms: number) => Promise<void>;
    isLive: () => boolean;
  },
): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (!isTelegramRateLimited(err)) throw err;
    await opts.sleep(telegramRateLimitWaitMs(err));
    if (!opts.isLive()) throw err;
    return call();
  }
}

export async function sendTelegramHtmlWithFallback<T>(
  html: string,
  plain: string,
  post: (text: string, parseHtml: boolean) => Promise<T>,
): Promise<T> {
  try {
    return await post(html || '…', true);
  } catch (err) {
    if (!isTelegramBadRequest(err)) throw err;
    return post(plain || '…', false);
  }
}

export async function editTelegramHtmlWithFallback(
  html: string,
  put: (text: string, parseHtml: boolean) => Promise<void>,
): Promise<void> {
  try {
    await put(html || '…', true);
  } catch (err) {
    if (isTelegramMessageNotModified(err)) return;
    if (!isTelegramBadRequest(err)) throw err;
    try {
      await put(stripTelegramHtmlTags(html) || '…', false);
    } catch (fallbackErr) {
      if (isTelegramMessageNotModified(fallbackErr)) return;
      throw fallbackErr;
    }
  }
}
