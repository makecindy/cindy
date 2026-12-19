import { createHash, randomUUID } from 'node:crypto';
import { open, rename, statfs, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { request as requestHttp } from 'undici';
import { TELEGRAM_LOCAL_LIMIT, type TaskAttachment } from '@cindy/slack-hook-protocol';

export type TelegramDownload = (
  requestId: string, ref: NonNullable<TaskAttachment['telegramDownload']>, target: string,
  cancel?: AbortSignal, progress?: (text: string) => void,
) => Promise<void>;

export function createTelegramDownload(
  hookUrl: string, auth: () => Promise<string | null>, current: () => boolean, request?: typeof fetch,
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
    const bearer = await auth();
    check();
    if (!bearer) throw new Error('TELEGRAM_DOWNLOAD_EXPIRED');
    const temp = join(dirname(target), randomUUID() + '.part');
    const file = await open(temp, 'wx', 0o600);
    let idle: ReturnType<typeof setTimeout> | undefined;
    const watch = setInterval(() => {
      if (!current()) local.abort();
    }, 3000);
    watch.unref?.();
    try {
      check();
      const options = {
        method: 'POST' as const, signal,
        headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, id: ref.id }),
      };
      const response = request
        ? await request(endpoint, { ...options, redirect: 'error' })
        : await requestHttp(endpoint, { ...options, headersTimeout: 60 * 60_000, bodyTimeout: 120_000 });
      const header = (key: string) => 'statusCode' in response ? response.headers[key] : response.headers.get(key);
      const digest = header('x-cindy-sha256');
      if (('statusCode' in response ? response.statusCode : response.status) !== 200 ||
          !response.body || typeof digest !== 'string' || Number(header('content-length')) !== ref.size) {
        throw new Error('TELEGRAM_DOWNLOAD_REJECTED');
      }
      const hash = createHash('sha256');
      let received = 0;
      let reported = 0;
      idle = setTimeout(() => local.abort(), 120_000);
      for await (const chunk of response.body) {
        check();
        idle.refresh();
        if (received + chunk.byteLength > ref.size) throw new Error('TELEGRAM_DOWNLOAD_OVERFLOW');
        const { bytesWritten } = await file.write(chunk);
        if (bytesWritten !== chunk.byteLength) throw new Error('TELEGRAM_DOWNLOAD_INCOMPLETE');
        hash.update(chunk);
        received += bytesWritten;
        const percent = Math.floor(received * 100 / ref.size);
        if (percent >= reported + 10 && percent < 100) {
          progress?.('⬇️ ' + percent + '%');
          reported = percent;
        }
      }
      if (received !== ref.size || hash.digest('hex') !== digest) throw new Error('TELEGRAM_DOWNLOAD_INCOMPLETE');
      await file.close();
      check();
      await rename(temp, target);
    } finally {
      local.abort();
      clearInterval(watch);
      clearTimeout(idle);
      await file.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
    }
  };
}
