import { parentPort } from 'node:worker_threads';
import { renderChatThumbnailSharp } from '../device-link/chatThumbnail';
import type { PreviewTask } from './composerPreviewClient';

const port = parentPort;
if (!port) throw new Error('Missing preview worker port');

port.on('message', async ({ id, bytes, options }: PreviewTask) => {
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const preview = await renderChatThumbnailSharp(input, options).catch(() => null);
  port.postMessage({ id, preview });
});
