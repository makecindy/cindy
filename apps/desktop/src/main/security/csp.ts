import type { Session, OnHeadersReceivedListenerDetails } from 'electron';

import { createLogger } from '../logger.js';

const cspLog = createLogger('csp');

const CSP_HEADER = 'Content-Security-Policy';

const CUSTOM_IMG_SCHEMES = [
  'xdt-image:',
  'xdt-file:',
  'xdt-video:',
  'xdt-model:',
  'cindy-remote-media:',
  'cindy-media:',
];
const CUSTOM_MEDIA_SCHEMES = [
  'xdt-file:',
  'xdt-audio:',
  'xdt-video:',
  'xdt-image:',
  'cindy-remote-media:',
  'cindy-media:',
];

export interface CspContext {
  desktopCapture?: boolean;
  isDev: boolean;
  devServerOrigin: string | null;
}

export function parseOrigin(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function buildContentSecurityPolicy(ctx: CspContext): string {
  const { isDev, devServerOrigin } = ctx;
  if (ctx.desktopCapture) {
    return "default-src 'none'; script-src 'self'; connect-src 'none'; img-src blob: data:; media-src blob:; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  }

  const scriptSrc = isDev
    ? ["'self'", "'unsafe-inline'", "'unsafe-eval'", "'wasm-unsafe-eval'"]
    : ["'self'", "'unsafe-eval'", "'wasm-unsafe-eval'"];

  const connectSrc = ["'self'", 'blob:', 'xdt-model:', 'cindy-media:'];
  if (isDev) {
    if (devServerOrigin) connectSrc.push(devServerOrigin);
    connectSrc.push('ws:', 'wss:', 'http:', 'https:');
  } else {
    connectSrc.push('https:', 'wss:');
  }

  const directives: Record<string, string[]> = {
    'default-src': ["'self'"],
    'script-src': scriptSrc,
    'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    'img-src': ["'self'", 'data:', 'blob:', 'https:', 'http:', ...CUSTOM_IMG_SCHEMES],
    'media-src': ["'self'", 'data:', 'blob:', 'https:', 'http:', ...CUSTOM_MEDIA_SCHEMES],
    'font-src': ["'self'", 'data:', 'https:'],
    'connect-src': connectSrc,
    'worker-src': ["'self'", 'blob:'],
    'object-src': ["'none'"],
    'frame-src': ['cindy-mcp-app:'],
    'frame-ancestors': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'"],
  };

  return Object.entries(directives)
    .map(([name, sources]) => `${name} ${sources.join(' ')}`)
    .join('; ');
}

const cspInstalledSessions = new WeakSet<Session>();

export function installContentSecurityPolicy(session: Session, ctx: CspContext): void {
  if (cspInstalledSessions.has(session)) {
    cspLog.warn(
      'installContentSecurityPolicy called twice on the same session — ignoring the second call',
    );
    return;
  }
  cspInstalledSessions.add(session);
  const policy = buildContentSecurityPolicy(ctx);
  session.webRequest.onHeadersReceived((details: OnHeadersReceivedListenerDetails, callback) => {
    if (details.resourceType !== 'mainFrame') {
      callback({});
      return;
    }
    const url = details.url ?? '';
    const isAppDocument =
      (ctx.desktopCapture === true &&
        (url === 'cindy-desktop-capture://capture/index.html' ||
          url === 'cindy-desktop-capture://capture/index.html?mode=files' ||
          url === 'cindy-desktop-capture://capture/index.html?mode=recording')) ||
      url.startsWith('file://') ||
      (ctx.devServerOrigin !== null && parseOrigin(url) === ctx.devServerOrigin);
    if (!isAppDocument) {
      callback({});
      return;
    }
    const responseHeaders: Record<string, string | string[]> = {
      ...(details.responseHeaders ?? {}),
    };
    for (const key of Object.keys(responseHeaders)) {
      const lower = key.toLowerCase();
      if (lower === 'content-security-policy' || lower === 'content-security-policy-report-only') {
        delete responseHeaders[key];
      }
    }
    responseHeaders[CSP_HEADER] = [policy];
    callback({ responseHeaders });
  });
}
