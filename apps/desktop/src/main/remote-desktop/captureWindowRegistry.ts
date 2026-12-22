import type { WebContents } from 'electron';

const captureContents = new WeakSet<WebContents>();

export function markCaptureWindowWebContents(contents: WebContents): void {
  captureContents.add(contents);
}

export function isCaptureWindowWebContents(contents: WebContents): boolean {
  return captureContents.has(contents);
}
