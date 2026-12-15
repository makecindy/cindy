import { StringDecoder } from 'node:string_decoder';

import { net } from 'electron';

import {
  hasRenderableContent,
  type RawReleaseNotes,
} from '../shared/releaseNotesContent';

import { getBaseUrl, getPlatformKey } from './manifestService';

import { createLogger } from './logger';

const log = createLogger('releaseNotesService');

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 1_000;

const cache = new Map<string, RawReleaseNotes>();
const inFlight = new Map<string, Promise<RawReleaseNotes | null>>();

let indexCache: string[] | null = null;

type FetchAttempt<T> =
  | { ok: true; data: T }
  | { ok: false; retryable: boolean };

function fetchCdnJsonOnce<T>(url: string): Promise<FetchAttempt<T>> {
  return new Promise((resolve) => {
    try {
      const request = net.request(url);
      const decoder = new StringDecoder('utf8');
      let body = '';
      let bodyBytes = 0;
      let settled = false;
      let aborted = false;

      const finish = (value: FetchAttempt<T>, abortRequest = false): void => {
        if (!settled) {
          settled = true;
          if (timeout) clearTimeout(timeout);
          resolve(value);
        }
        if (abortRequest && !aborted) {
          aborted = true;
          request.abort();
        }
      };
      const timeout = setTimeout(() => {
        log.info('Timeout: %s', url);
        finish({ ok: false, retryable: true }, true);
      }, REQUEST_TIMEOUT_MS);

      request.on('response', (response) => {
        response.on('error', (err) => {
          log.error('Response error for %s:', url, err);
          finish({ ok: false, retryable: true }, true);
        });
        response.on('aborted', () => finish({ ok: false, retryable: true }, true));
        if (settled) {
          finish({ ok: false, retryable: true }, true);
          return;
        }
        if (response.statusCode !== 200) {
          log.info('HTTP %d for %s', response.statusCode, url);
          finish({ ok: false, retryable: false }, true);
          return;
        }

        response.on('data', (chunk) => {
          if (settled) return;
          bodyBytes += Buffer.byteLength(chunk);
          if (bodyBytes > MAX_RESPONSE_BYTES) {
            body = '';
            finish({ ok: false, retryable: false }, true);
            return;
          }
          body += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        response.on('end', () => {
          if (settled) return;
          try {
            body += decoder.end();
            finish({ ok: true, data: JSON.parse(body) as T });
          } catch (err) {
            log.error('JSON parse failed for %s:', url, err);
            finish({ ok: false, retryable: false });
          }
        });
      });

      request.on('error', (err) => {
        log.error('Request error for %s:', url, err);
        finish({ ok: false, retryable: true }, true);
      });

      try {
        request.end();
      } catch (err) {
        log.error('Request start failed for %s:', url, err);
        finish({ ok: false, retryable: true }, true);
      }
    } catch (err) {
      log.error('Unexpected error for %s:', url, err);
      resolve({ ok: false, retryable: true });
    }
  });
}

async function fetchCdnJson<T>(url: string): Promise<T | null> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      const delayMs = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
      log.info('Retry %d/%d for %s in %dms', attempt, MAX_RETRIES, url, delayMs);
      await new Promise((r) => setTimeout(r, delayMs));
    }

    const result = await fetchCdnJsonOnce<T>(url);
    if (result.ok) return result.data;
    if (!result.retryable) return null;
  }

  log.info('All retries exhausted for %s', url);
  return null;
}

export async function fetchReleaseNotes(version: string): Promise<RawReleaseNotes | null> {
  const hit = cache.get(version);
  if (hit) return hit;

  const pending = inFlight.get(version);
  if (pending) return pending;

  const request = (async () => {
    const platform = getPlatformKey();
    const url = `${getBaseUrl()}/notice/${platform}/${version}.json?t=${Date.now()}`;
    const json = await fetchCdnJson<RawReleaseNotes>(url);
    if (!json) return null;
    if (!hasRenderableContent(json)) {
      log.warn('Payload has no renderable content, treating as failure: version=%s', version);
      return null;
    }
    cache.set(version, json);
    log.info('Fetched OK: version=%s, sections=%d', json.version, json.sections?.length ?? 0);
    return json;
  })();
  inFlight.set(version, request);

  try {
    return await request;
  } finally {
    if (inFlight.get(version) === request) inFlight.delete(version);
  }
}

export async function fetchReleaseNotesIndex(): Promise<string[] | null> {
  if (indexCache) return indexCache;

  const platform = getPlatformKey();
  const url = `${getBaseUrl()}/notice/${platform}/index.json?t=${Date.now()}`;
  const json = await fetchCdnJson<unknown>(url);
  if (!Array.isArray(json)) {
    if (json !== null) log.warn('index.json is not an array; ignoring');
    return null;
  }
  const versions = json.filter((v): v is string => typeof v === 'string');
  indexCache = versions;
  log.info('Fetched index OK: %d versions', versions.length);
  return versions;
}
