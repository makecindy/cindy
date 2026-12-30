import { shell, type WebContents } from 'electron';

import { createLogger } from '../logger.js';
import { isCurrentAppRendererUrl } from './trustedAppRenderer.js';

const log = createLogger('appWindowNavigation');
const EXTERNAL_LINK_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'mailto:']);

export function openExternalLink(rawUrl: string): void {
  let protocol: string;
  try {
    protocol = new URL(rawUrl).protocol;
  } catch {
    return;
  }
  if (!EXTERNAL_LINK_PROTOCOLS.has(protocol)) return;
  shell.openExternal(rawUrl).catch(() => {
    log.warn('system could not open external link', { protocol });
  });
}

export function guardAppWindowNavigation(contents: WebContents): void {
  contents.on('will-navigate', (event, url) => {
    if (isCurrentAppRendererUrl(url)) return;
    event.preventDefault();
    openExternalLink(url);
  });
}
