import type { HandlerDetails, WebContents } from 'electron';

import { RSB_NOOPENER_HINT_CHANNEL } from '../../shared/rsbNativePopup';

const POPUP_HINT_TTL_MS = 500;

function suppressesOpener(features: string): boolean {
  let noopener = false;
  let noreferrer = false;
  const tokens = features.toLowerCase().matchAll(/([^,=\s]+)(?:\s*=[=\s]*([^,=\s]*))?/g);
  for (const [, key, value] of tokens) {
    const enabled = !value || value === 'yes' || value === 'true' || Boolean(Number.parseInt(value, 10));
    if (key === 'noopener') noopener = enabled;
    if (key === 'noreferrer') noreferrer = enabled;
  }
  return noopener || noreferrer;
}

export function trackNoopenerPopups(guest: WebContents): (details: HandlerDetails) => boolean {
  if (guest.getType() !== 'webview') return () => false;

  let hint: { url: string; frameName: string; form: boolean } | undefined;
  let expiry: NodeJS.Timeout | undefined;
  const clear = () => {
    hint = undefined;
    clearTimeout(expiry);
  };
  guest.ipc.on(RSB_NOOPENER_HINT_CHANNEL, (event, url: unknown, frameName: unknown, form: unknown) => {
    if (event.sender !== guest || !event.senderFrame || event.senderFrame !== guest.mainFrame) return;
    if (typeof url !== 'string' || typeof frameName !== 'string' || typeof form !== 'boolean') return;
    clear();
    hint = { url, frameName, form };
    expiry = setTimeout(clear, POPUP_HINT_TTL_MS);
    expiry.unref();
  });
  guest.on('did-start-navigation', (_event, _url, inPage, mainFrame) => {
    if (mainFrame && !inPage) clear();
  });

  guest.once('destroyed', clear);
  return ({ url, features, frameName, postBody }) => {
    const current = hint;
    clear();
    if (postBody) return false;
    if (features) return suppressesOpener(features);
    if (!current || current.frameName !== frameName) return false;
    if (!current.form) return current.url === url;
    const action = new URL(url);
    action.search = '';
    return current.url === action.href;
  };
}
