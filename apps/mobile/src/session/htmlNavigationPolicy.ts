import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes';

export function isAndroidLargeHtmlOriginUrl(url: string, bootstrapUrl: string): boolean {
  try {
    return new URL(url).origin === new URL(bootstrapUrl).origin;
  } catch {
    return false;
  }
}

export function isAndroidLargeHtmlDocumentUrl(url: string, bootstrapUrl: string): boolean {
  try {
    const target = new URL(url);
    const initial = new URL(bootstrapUrl);
    if (target.origin !== initial.origin || target.username || target.password) return false;
    return target.pathname === '/index.html' && target.search === '';
  } catch {
    return false;
  }
}

export function isAndroidLargeHtmlAllowedUrl(
  url: string,
  bootstrapUrl: string,
  documentSettled: boolean,
): boolean {
  try {
    const target = new URL(url);
    const initial = new URL(bootstrapUrl);
    const hashIndex = url.indexOf('#');
    const beforeHash = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
    if (
      target.origin !== initial.origin
      || target.username
      || target.password
      || target.search !== ''
      || beforeHash.includes('?')
    ) {
      return false;
    }
    if (documentSettled) {
      return target.pathname === '/index.html' && hashIndex >= 0;
    }
    return target.pathname === initial.pathname || target.pathname === '/index.html';
  } catch {
    return false;
  }
}

export function interceptHtmlNavigation(
  request: ShouldStartLoadRequest,
  documentSettled: boolean,
  bootstrapUrl?: string,
): boolean {
  const url = request.url ?? '';
  if (/^about:blank#/i.test(url)) return true;
  if (!documentSettled && (url === '' || url === 'about:blank')) return true;
  if (bootstrapUrl && isAndroidLargeHtmlAllowedUrl(url, bootstrapUrl, documentSettled)) return true;
  return false;
}

export function interceptSnapshotNavigation(url: string, bootstrap: string, documents: readonly string[], onDemand = false): boolean {
  try {
    const target = new URL(url);
    const initial = new URL(bootstrap);
    if (target.origin !== initial.origin || target.username || target.password) return false;
    if (onDemand) {
      const path = decodeURIComponent(target.pathname).slice(1);
      if (/[\\:\0\r\n]/.test(path) || path.replace(/\/$/, '').split('/').some((part) => part.startsWith('.'))) return false;
      return target.pathname === initial.pathname || target.pathname.endsWith('/') || /\.html?$/i.test(path);
    }
    return target.pathname === initial.pathname
      || documents.some((path) => decodeURIComponent(path) === decodeURIComponent(target.pathname));
  } catch { return false; }
}
