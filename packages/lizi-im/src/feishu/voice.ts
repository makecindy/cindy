import type { Client } from '@larksuiteoapi/node-sdk';
import type { Readable } from 'node:stream';
import { streamToBuffer, VideoSizeLimitError } from './mediaStore.js';

export class FeishuVoiceError extends Error {
  constructor(readonly code:
    | 'invalid_metadata' | 'download_timeout' | 'download_failed' | 'size_limit'
    | 'invalid_audio' | 'python_unavailable' | 'model_unavailable'
    | 'recognition_timeout' | 'recognition_failed' | 'empty_transcript') {
    super(code);
  }
}

export async function downloadFeishuVoice(
  client: Client | null, messageId: string, content: string, cancellation?: AbortSignal,
) {
  cancellation?.throwIfAborted();
  let payload;
  try {
    payload = JSON.parse(content);
  } catch {
    throw new FeishuVoiceError('invalid_metadata');
  }
  const { file_key: key, duration } = payload ?? {};
  const ms = typeof duration === 'string' && /^\d{1,5}$/.test(duration) ? Number(duration) : duration;
  if (typeof key !== 'string' || !/^[\w-]{1,256}$/.test(key) ||
      !Number.isInteger(ms) || ms < 1 || ms > 60_000) throw new FeishuVoiceError('invalid_metadata');
  if (!client) throw new FeishuVoiceError('download_failed');

  let stream: Readable | undefined;
  const timeout = AbortSignal.timeout(15_000);
  const signal = cancellation ? AbortSignal.any([cancellation, timeout]) : timeout;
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
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => {
      stream?.destroy();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([download(), cancelled]);
  } catch (error) {
    cancellation?.throwIfAborted();
    if (timeout.aborted) throw new FeishuVoiceError('download_timeout');
    throw new FeishuVoiceError(error instanceof VideoSizeLimitError ? 'size_limit' : 'download_failed');
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
