import { CAPTCHA_CHALLENGE_PAGE_PATH } from '@cindy/auth-client';

const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
const TURNSTILE_LOCAL_DOCUMENT_URLS = new Set(['about:blank', 'about:srcdoc']);

function isHttpsOrLoopbackHttp(url: URL): boolean {
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  return url.protocol === 'https:' || (url.protocol === 'http:' && loopback);
}

export function isAllowedLoginCaptchaPageUrl(rawUrl: string, expectedUrl: string): boolean {
  let target: URL;
  let expected: URL;
  try {
    target = new URL(rawUrl);
    expected = new URL(expectedUrl);
  } catch {
    return false;
  }
  if (!isHttpsOrLoopbackHttp(target) || !isHttpsOrLoopbackHttp(expected)) return false;
  return (
    target.protocol === expected.protocol &&
    target.origin === expected.origin &&
    target.pathname === CAPTCHA_CHALLENGE_PAGE_PATH &&
    expected.pathname === CAPTCHA_CHALLENGE_PAGE_PATH
  );
}

export function isAllowedLoginCaptchaNavigation(
  request: { url: string; isTopFrame: boolean },
  expectedUrl: string,
): boolean {
  if (request.isTopFrame) return isAllowedLoginCaptchaPageUrl(request.url, expectedUrl);
  if (TURNSTILE_LOCAL_DOCUMENT_URLS.has(request.url)) return true;
  try {
    const target = new URL(request.url);
    return target.protocol === 'https:' && target.origin === TURNSTILE_ORIGIN;
  } catch {
    return false;
  }
}

export function withLoginCaptchaTheme(url: string, theme: 'light' | 'dark'): string {
  try {
    const themedUrl = new URL(url);
    themedUrl.searchParams.set('theme', theme);
    return themedUrl.toString();
  } catch {
    return url;
  }
}
