import { promises as fs } from 'node:fs';
import timers from 'node:timers/promises';
import { createLogger } from '../logger.js';

const log = createLogger('pi-self-update');

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const PI_PUBLISH_RENAME_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 3000, 3000];

export function publishRenameRetryDelay(
  platform: string, attempt: number, error: unknown, delaysMs: readonly number[] = PI_PUBLISH_RENAME_RETRY_DELAYS_MS,
): number | null {
  const delays = platform === 'win32' ? delaysMs : [];
  const code = (error as NodeJS.ErrnoException)?.code;
  if (attempt >= delays.length || !code || !TRANSIENT_RENAME_CODES.has(code)) return null;
  log.warn('Pi publish rename hit transient error; retrying', { code, attempt: attempt + 1, delayMs: delays[attempt] });
  return delays[attempt]!;
}

export async function renameWithTransientRetry(
  from: string, to: string, options: { platform: string; signal: AbortSignal; delaysMs?: readonly number[] },
): Promise<void> {
  const delays = options.platform === 'win32' ? options.delaysMs ?? PI_PUBLISH_RENAME_RETRY_DELAYS_MS : [];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      if (attempt > 0) log.info('Pi publish rename succeeded after transient retry', { attempts: attempt + 1 });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= delays.length || !code || !TRANSIENT_RENAME_CODES.has(code)) throw error;
      log.warn('Pi publish rename hit transient error; retrying', { code, attempt: attempt + 1, delayMs: delays[attempt] });
      await timers.setTimeout(delays[attempt], undefined, { signal: options.signal });
    }
  }
}
