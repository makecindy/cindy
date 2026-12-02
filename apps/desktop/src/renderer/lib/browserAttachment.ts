import { BROWSER_ATTACHMENT_MAX_BYTES, BROWSER_ATTACHMENT_UPLOAD_PATH, isBrowserAttachmentRef } from '../../shared/browserAttachment';
import { useSyncExternalStore } from 'react';

export function isBrowserAttachmentClient(): boolean {
  return (window as Window & { __CINDY_HOST_WEB__?: boolean }).__CINDY_HOST_WEB__ === true;
}

const pending = new Map<string, number>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const inactive = () => () => {};

export function useBrowserUploadPending(key: string | null) {
  return useSyncExternalStore(key === null ? inactive : subscribe, () => key !== null && pending.has(key));
}

export async function trackBrowserUpload(key: string, add: () => Promise<void>) {
  pending.set(key, (pending.get(key) ?? 0) + 1);
  for (const listener of listeners) listener();
  try { await add(); }
  finally {
    const remaining = pending.get(key)! - 1;
    if (remaining) pending.set(key, remaining);
    else pending.delete(key);
    for (const listener of listeners) listener();
  }
}

export async function uploadBrowserAttachment(file: File, mimeType: string, sessionId?: string): Promise<string> {
  if (file.size > BROWSER_ATTACHMENT_MAX_BYTES) {
    throw new RangeError(`${(file.size / 1024 ** 2).toFixed(2)} MiB > ${BROWSER_ATTACHMENT_MAX_BYTES / 1024 ** 2} MiB`);
  }
  const response = await fetch(BROWSER_ATTACHMENT_UPLOAD_PATH, {
    method: 'POST', credentials: 'same-origin', redirect: 'error', body: file,
    headers: {
      'content-type': 'application/octet-stream',
      'x-cindy-attachment-name': encodeURIComponent(file.name),
      'x-cindy-attachment-type': mimeType,
      'x-cindy-attachment-size': String(file.size),
      ...(sessionId ? { 'x-cindy-attachment-session': encodeURIComponent(sessionId) } : {}),
    },
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const result: unknown = await response.json();
  if (!result || typeof result !== 'object' || !('ref' in result) || !isBrowserAttachmentRef(result.ref)) {
    throw new Error('Invalid attachment receipt');
  }
  return result.ref;
}
