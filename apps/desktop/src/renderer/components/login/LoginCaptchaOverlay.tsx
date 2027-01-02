import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { WebviewTag } from 'electron';

import { createLogger } from '@/lib/logger';
import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';

import {
  LOGIN_CAPTCHA_CANCEL_RESULT_CODE,
  LOGIN_CAPTCHA_PARTITION,
} from '../../../shared/webviewPartition';
import { LOGIN_COLORS } from './loginDesignTokens';

const log = createLogger('LoginCaptchaOverlay');

const CAPTCHA_RESULT_HASH_PREFIX = '#cindy-captcha=';
const MAX_CAPTCHA_TOKEN_LENGTH = 2048;
const CHALLENGE_TIMEOUT_MS = 120_000;

export function parseLoginCaptchaResult(
  rawUrl: string,
  challengeBaseUrl: string,
): { status: 'ok'; token: string } | { status: 'err'; code: string } | null {
  let parsed: URL;
  let expected: URL;
  try {
    parsed = new URL(rawUrl);
    expected = new URL(challengeBaseUrl);
  } catch {
    return null;
  }
  if (parsed.origin !== expected.origin || parsed.pathname !== expected.pathname) return null;
  const hash = parsed.hash;
  if (!hash.startsWith(CAPTCHA_RESULT_HASH_PREFIX)) return null;
  const payload = hash.slice(CAPTCHA_RESULT_HASH_PREFIX.length);
  if (payload.startsWith('ok.')) {
    let token: string;
    try {
      token = decodeURIComponent(payload.slice('ok.'.length));
    } catch {
      return null;
    }
    if (!token || token.length > MAX_CAPTCHA_TOKEN_LENGTH) return null;
    return { status: 'ok', token };
  }
  if (payload.startsWith('err.')) {
    const code = payload.slice('err.'.length);
    return { status: 'err', code: /^[a-z0-9_-]{1,64}$/i.test(code) ? code : 'unknown' };
  }
  return null;
}

export function LoginCaptchaOverlay({
  challengeBaseUrl,
  onResult,
}: {
  challengeBaseUrl: string;
  onResult: (token: string | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const isDark = useIsDarkMode();
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [generation, setGeneration] = useState(0);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const retryRef = useRef<HTMLButtonElement | null>(null);
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;
  const settledRef = useRef(false);
  const settle = (token: string | null) => {
    if (settledRef.current) return;
    settledRef.current = true;
    onResultRef.current(token);
  };

  const challengeTarget = new URL(challengeBaseUrl);
  challengeTarget.searchParams.set('theme', isDark ? 'dark' : 'light');
  challengeTarget.searchParams.set('lang', i18n.language);
  const challengeUrl = challengeTarget.toString();

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const rootEl = containerRef.current;
    const inerted: HTMLElement[] = [];
    if (rootEl?.parentElement) {
      for (const child of Array.from(rootEl.parentElement.children)) {
        if (child !== rootEl && child instanceof HTMLElement && !child.inert) {
          child.inert = true;
          inerted.push(child);
        }
      }
    }
    return () => {
      for (const el of inerted) el.inert = false;
      opener?.focus();
    };
  }, []);

  useEffect(() => {
    if (failed) retryRef.current?.focus();
  }, [failed]);

  useEffect(() => {
    if (failed) return;
    const host = hostRef.current;
    if (!host) return;
    const webview = document.createElement('webview') as WebviewTag;
    webview.setAttribute('partition', LOGIN_CAPTCHA_PARTITION);
    webview.setAttribute('src', challengeUrl);
    webview.setAttribute('tabindex', '0');
    webview.setAttribute(
      'style',
      'display:flex;width:100%;height:100%;opacity:0;transition:opacity 0.12s ease;',
    );
    let disposed = false;
    const finishAttempt = () => {
      if (disposed || settledRef.current) return false;
      disposed = true;
      clearTimeout(timeoutTimer);
      return true;
    };
    const timeoutTimer = setTimeout(() => {
      if (!finishAttempt()) return;
      log.warn('captcha challenge failed', { reason: 'timeout' });
      setFailed(true);
    }, CHALLENGE_TIMEOUT_MS);
    const onDomReady = () => {
      if (disposed || settledRef.current) return;
      webview.style.opacity = '1';
      webview.focus();
      setReady(true);
    };
    const onInPageNavigate = (event: Electron.DidNavigateInPageEvent) => {
      if (disposed || settledRef.current) return;
      const result = parseLoginCaptchaResult(event.url, challengeBaseUrl);
      if (!result) return;
      if (!finishAttempt()) return;
      if (result.status === 'ok') {
        settle(result.token);
        return;
      }
      if (result.code === LOGIN_CAPTCHA_CANCEL_RESULT_CODE) {
        settle(null);
        return;
      }
      log.warn('captcha challenge reported failure', { code: result.code });
      setFailed(true);
    };
    const onGone = () => {
      if (!finishAttempt()) return;
      setFailed(true);
    };
    const onFailLoad = (event: Electron.DidFailLoadEvent) => {
      if (event.errorCode === -3 || !event.isMainFrame || !finishAttempt()) return;
      log.warn('captcha challenge failed', { reason: 'load-failed' });
      setFailed(true);
    };
    webview.addEventListener('dom-ready', onDomReady);
    webview.addEventListener('did-navigate-in-page', onInPageNavigate);
    webview.addEventListener('render-process-gone', onGone);
    webview.addEventListener('did-fail-load', onFailLoad);
    host.appendChild(webview);
    webview.focus();
    return () => {
      disposed = true;
      clearTimeout(timeoutTimer);
      webview.removeEventListener('dom-ready', onDomReady);
      webview.removeEventListener('did-navigate-in-page', onInPageNavigate);
      webview.removeEventListener('render-process-gone', onGone);
      webview.removeEventListener('did-fail-load', onFailLoad);
      webview.remove();
    };
  }, [failed, generation, challengeUrl]);

  const retry = () => {
    if (settledRef.current) return;
    setReady(false);
    setFailed(false);
    setGeneration((value) => value + 1);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') settle(null);
  };

  return (
    <div
      data-testid="login-captcha-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="login-captcha-title"
      ref={containerRef}
      tabIndex={-1}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.focus();
      }}
      onKeyDown={handleKeyDown}
      className="fixed inset-0 z-50 grid place-items-center outline-none"
      style={{ background: LOGIN_COLORS.consentOverlay }}
    >
      <div
        className="relative flex flex-col items-center"
        style={{
          width: 400,
          borderRadius: 18,
          background: LOGIN_COLORS.panelBg,
          boxShadow: `inset 0 0 0 1px ${LOGIN_COLORS.panelBorder}`,
          padding: 'var(--space-5) var(--space-6) var(--space-4)',
        }}
      >
        <p
          id="login-captcha-title"
          className="font-medium"
          style={{ fontSize: 16, lineHeight: '24px', color: LOGIN_COLORS.titleText }}
        >
          {t('login.captcha.title')}
        </p>
        {failed ? (
          <div
            className="flex flex-col items-center justify-center gap-3"
            style={{ width: 352, height: 240 }}
          >
            <p style={{ fontSize: 13, color: LOGIN_COLORS.errorFg }}>
              {t('login.captcha.failed')}
            </p>
            <button
              type="button"
              ref={retryRef}
              data-testid="login-captcha-retry"
              onClick={retry}
              className="font-medium transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
              style={{ fontSize: 13, color: LOGIN_COLORS.linkText }}
            >
              {t('login.captcha.retry')}
            </button>
          </div>
        ) : (
          <div className="relative" style={{ width: 352, height: 240, marginTop: 'var(--space-2)' }}>
            {!ready && (
              <p
                className="absolute inset-0 grid place-items-center"
                style={{ fontSize: 13, color: LOGIN_COLORS.secondaryText }}
              >
                {t('login.captcha.loading')}
              </p>
            )}
            <div ref={hostRef} className="absolute inset-0" />
          </div>
        )}
        <button
          type="button"
          data-testid="login-captcha-cancel"
          onClick={() => settle(null)}
          className="font-medium transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
          style={{ fontSize: 13, marginTop: 'var(--space-3)', color: LOGIN_COLORS.secondaryText }}
        >
          {t('login.captcha.cancel')}
        </button>
      </div>
    </div>
  );
}
