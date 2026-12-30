import type { Client } from '@larksuiteoapi/node-sdk';
import type { Readable } from 'node:stream';
import { streamToBuffer } from './mediaStore.js';

export async function downloadFeishuVoice(client: Client | null, messageId: string, content: string) {
  const { file_key: key, duration } = JSON.parse(content);
  const ms = typeof duration === 'string' && /^\d{1,5}$/.test(duration) ? Number(duration) : duration;
  if (!client || typeof key !== 'string' || !/^[\w-]{1,256}$/.test(key) ||
      !Number.isInteger(ms) || ms < 1 || ms > 60_000) throw new Error('invalid voice');

  let stream: Readable | undefined;
  const signal = AbortSignal.timeout(15_000);
  const download = async () => {
    const response = await client.im.v1.messageResource.get({
      path: { message_id: messageId, file_key: key },
      params: { type: 'file' },
    });
    stream = response.getReadableStream();
    if (signal.aborted) {
      stream.destroy();
      throw signal.reason;
    }
    return streamToBuffer(stream, 2 * 1024 * 1024);
  };
  const timeout = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => {
      stream?.destroy();
      reject(signal.reason);
    }, { once: true });
  });
  return Promise.race([download(), timeout]);
}
