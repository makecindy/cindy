import { createHash, randomUUID } from 'node:crypto';
import { open, rename, statfs, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { request as requestHttp, type Dispatcher } from 'undici';
import { TELEGRAM_DOWNLOAD_CHUNK_BYTES, TELEGRAM_LOCAL_LIMIT, type TaskAttachment } from '@cindy/slack-hook-protocol';

export type TelegramDispatcherResolver = (url: string, options: { signal: AbortSignal }) => Promise<Dispatcher | undefined>;

export type TelegramDownload = (
  requestId: string, ref: NonNullable<TaskAttachment['telegramDownload']>, target: string,
  cancel?: AbortSignal, progress?: (text: string) => void,
) => Promise<void>;

const transient = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN', 'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
]);

class RetryChunk extends Error {}

export function createTelegramDownload(
  hookUrl: string, auth: () => Promise<string | null>, current: () => boolean, resolveDispatcher: TelegramDispatcherResolver,
  chunked = false,
): TelegramDownload {
  return async (requestId, ref, target, cancel, progress) => {
    const endpoint = new URL(hookUrl);
    if (endpoint.protocol === 'wss:') endpoint.protocol = 'https:';
    if (endpoint.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) endpoint.protocol = 'http:';
    if ((endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname))) ||
        endpoint.username || endpoint.password || !Number.isSafeInteger(ref.size) || ref.size <= 0 || ref.size > TELEGRAM_LOCAL_LIMIT) {
      throw new Error('TELEGRAM_INVALID_DOWNLOAD');
    }
    endpoint.pathname = endpoint.pathname.replace(/\/ws\/?$/, '').replace(/\/$/, '') + '/telegram/task-file';
    endpoint.search = '';
    endpoint.hash = '';
    const local = new AbortController();
    const signal = AbortSignal.any([local.signal, AbortSignal.timeout(65 * 60_000), ...(cancel ? [cancel] : [])]);
    const check = () => {
      signal.throwIfAborted();
      if (!current()) throw new Error('TELEGRAM_DOWNLOAD_EXPIRED');
    };
    check();
    const disk = await statfs(dirname(target));
    if (disk.bavail * disk.bsize < ref.size) throw new Error('TELEGRAM_DISK_FULL');
    const temp = join(dirname(target), randomUUID() + '.part');
    const file = await open(temp, 'wx', 0o600);
    const watch = setInterval(() => {
      if (!current()) local.abort();
    }, 3000);
    watch.unref?.();
    try {
      check();
      const dispatcher = await resolveDispatcher(endpoint.href, { signal });
      let digest: string | undefined;
      let hash = createHash('sha256');
      let offset = 0;
      let reported = 0;
      let retries = 0;
      while (offset < ref.size) {
        check();
        const bearer = await auth();
        check();
        if (!bearer) throw new Error('TELEGRAM_DOWNLOAD_EXPIRED');
        const attempt = chunked ? AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]) : signal;
        const length = chunked ? Math.min(TELEGRAM_DOWNLOAD_CHUNK_BYTES, ref.size - offset) : ref.size;
        try {
          const response = await requestHttp(endpoint, {
            method: 'POST', signal: attempt, dispatcher, headersTimeout: chunked ? 30_000 : 60 * 60_000, bodyTimeout: 120_000,
            headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId, id: ref.id, ...(chunked ? { offset } : {}) }),
          });
          const { statusCode, headers, body } = response;
          if (chunked && statusCode === 202 && headers['content-length'] === '0') {
            await body.dump();
            await delay(2000, undefined, { signal });
            continue;
          }
          if (chunked && [408, 429, 500, 502, 503, 504].includes(statusCode)) {
            body.destroy();
            throw new RetryChunk('TELEGRAM_DOWNLOAD_UNAVAILABLE');
          }
          const sha = headers['x-cindy-sha256'];
          if (statusCode !== 200 || typeof sha !== 'string' || Number(headers['content-length']) !== length ||
              (chunked && (headers['x-cindy-offset'] !== String(offset) || headers['x-cindy-size'] !== String(ref.size) ||
                !/^[a-f0-9]{64}$/.test(sha) || (digest !== undefined && digest !== sha)))) {
            body.destroy();
            throw new Error('TELEGRAM_DOWNLOAD_REJECTED');
          }
          digest = sha;
          const nextHash = chunked ? hash.copy() : hash;
          let received = 0;
          for await (const chunk of body) {
            check();
            attempt.throwIfAborted();
            if (received + chunk.byteLength > length) throw new Error('TELEGRAM_DOWNLOAD_OVERFLOW');
            const { bytesWritten } = await file.write(chunk, 0, chunk.byteLength, offset + received);
            if (bytesWritten !== chunk.byteLength) throw new Error('TELEGRAM_DOWNLOAD_INCOMPLETE');
            nextHash.update(chunk);
            received += bytesWritten;
            const percent = Math.floor((offset + received) * 100 / ref.size);
            if (percent >= reported + 10 && percent < 100) {
              progress?.('⬇️ ' + percent + '%');
              reported = percent;
            }
          }
          if (received !== length) throw new RetryChunk('TELEGRAM_DOWNLOAD_INCOMPLETE');
          offset += received;
          hash = nextHash;
          retries = 0;
        } catch (err) {
          check();
          if (!chunked || retries >= 3 || !(err instanceof RetryChunk || attempt.aborted ||
              transient.has((err as NodeJS.ErrnoException)?.code ?? ''))) throw err;
          await delay(500 * 2 ** retries++, undefined, { signal });
        }
      }
      if (hash.digest('hex') !== digest) throw new Error('TELEGRAM_DOWNLOAD_INCOMPLETE');
      await file.close();
      check();
      await rename(temp, target);
    } finally {
      local.abort();
      clearInterval(watch);
      await file.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
    }
  };
}
