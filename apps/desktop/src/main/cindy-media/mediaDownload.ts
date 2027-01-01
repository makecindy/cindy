import { guardedOutboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { downloadMediaResultWith } from './mediaDownloadCore.js';

export { MediaDownloadError } from './mediaDownloadCore.js';
export type { MediaDownloadContext, MediaDownloadReason } from './mediaDownloadCore.js';

export function downloadMediaResult(input: Parameters<typeof downloadMediaResultWith>[1]): ReturnType<typeof downloadMediaResultWith> {
  return downloadMediaResultWith((...args) => guardedOutboundFetch(...args), input);
}
