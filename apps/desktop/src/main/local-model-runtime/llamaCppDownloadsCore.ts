import { validLlamaCppRepo } from '../../shared/llamaCpp.js';
import { parseHfRepository, type HfRepository } from './llamaCppAssetsCore.js';

export function downloadFailure(error: Error & { code: string; httpStatus?: number }): Error {
  const name =
    error.code === 'URL_POLICY'
      ? 'DOWNLOAD_BLOCKED'
      : error.code === 'CHECKSUM'
        ? 'DOWNLOAD_CHECKSUM'
        : error.code === 'SIZE'
          ? 'DOWNLOAD_SIZE'
          : error.code === 'TIMEOUT'
            ? 'DOWNLOAD_TIMEOUT'
            : error.code === 'NETWORK' && error.message === 'Download network request failed'
              ? 'DOWNLOAD_NETWORK'
              : error.code === 'HTTP_4XX' && (error.httpStatus === 401 || error.httpStatus === 403)
                ? 'DOWNLOAD_FORBIDDEN'
                : error.code === 'HTTP_4XX' && (error.httpStatus === 404 || error.httpStatus === 410)
                  ? 'DOWNLOAD_NOT_FOUND'
                  : 'DOWNLOAD_FAILED';
  return new Error(name, { cause: error });
}

export async function resolveHfRepositoryCore(
  repo: string,
  signal: AbortSignal,
  ports: { fetch: typeof fetch },
  onInvalidJson: () => void,
): Promise<HfRepository> {
  if (!validLlamaCppRepo(repo)) throw new Error('INVALID_MODEL');
  let url = `https://huggingface.co/api/models/${repo}?blobs=true`;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  for (let hop = 0; hop < 5; hop++) {
    const parsed = new URL(url);
    if (
      parsed.origin !== 'https://huggingface.co' ||
      parsed.username ||
      parsed.password ||
      !validLlamaCppRepo(parsed.pathname.replace(/^\/api\/models\//, '')) ||
      !parsed.pathname.startsWith('/api/models/')
    )
      throw new Error('DOWNLOAD_BLOCKED');
    let next: Response | undefined;
    try {
      next = await ports.fetch(url, { signal: timeout, redirect: 'manual' });
      if (next.ok) return parseHfRepository(await next.json());
    } catch (error) {
      if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw error;
      if (
        timeout.aborted ||
        (error instanceof Error && error.name === 'TimeoutError')
      )
        throw new Error('DOWNLOAD_TIMEOUT');
      if (next?.ok && error instanceof SyntaxError) {
        onInvalidJson();
        throw new Error('MODEL_NOT_FOUND');
      }
      if (error instanceof TypeError)
        throw new Error('DOWNLOAD_NETWORK');
      throw error;
    }
    if (next.status === 401 || next.status === 403) {
      await next.body?.cancel();
      throw new Error('DOWNLOAD_FORBIDDEN');
    }
    if (next.status >= 300 && next.status < 400) {
      const location = next.headers.get('location');
      await next.body?.cancel();
      if (!location) throw new Error('MODEL_NOT_FOUND');
      url = new URL(location, url).href;
    } else {
      break;
    }
  }
  throw new Error('MODEL_NOT_FOUND');
}
