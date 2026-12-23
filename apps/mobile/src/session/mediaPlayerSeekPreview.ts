import type { MobileMediaPlayerStatus } from './mediaPlayerWebViewHtml';

export const SEEK_PREVIEW_TIMEOUT_MS = 1500;

const SEEK_PREVIEW_TOLERANCE_SECONDS = 1;

export function settleSeekPreview(target: number, status: MobileMediaPlayerStatus, sentAt: number): boolean {
  if (status.state === 'error') return true;
  if (status.currentTime !== undefined && Math.abs(status.currentTime - target) < SEEK_PREVIEW_TOLERANCE_SECONDS) return true;
  return Date.now() - sentAt >= SEEK_PREVIEW_TIMEOUT_MS;
}
