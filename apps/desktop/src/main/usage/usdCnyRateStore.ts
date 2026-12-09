import fs from 'node:fs/promises';
import path from 'node:path';

import { app } from 'electron';

import { createLogger } from '../logger';
import { applyUsdCnyRate, currentUsdCnyRate } from '../../shared/usdCnyRate.js';

const log = createLogger('usdCnyRate');

const FILE_VERSION = 1;
const FILE_NAME = 'usd-cny-rate.json';

interface UsdCnyRateFile {
  version: number;
  rate: number;
  publishedAt: string;
}

let hydrated: Promise<void> | null = null;
let writeChain: Promise<void> = Promise.resolve();

function filePath(): string {
  return path.join(app.getPath('userData'), 'cache', FILE_NAME);
}

export function hydrateUsdCnyRate(): Promise<void> {
  hydrated ??= (async () => {
    try {
      const raw = JSON.parse(await fs.readFile(filePath(), 'utf8')) as Partial<UsdCnyRateFile>;
      if (raw.version !== FILE_VERSION) return;
      applyUsdCnyRate({ rate: raw.rate, publishedAt: raw.publishedAt });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== 'ENOENT') {
        log.debug('read usd/cny rate failed:', error instanceof Error ? error.message : String(error));
      }
    }
  })();
  return hydrated;
}

export function rememberUsdCnyRate(next: { rate: number; publishedAt: string } | undefined): Promise<void> {
  if (!next || !applyUsdCnyRate(next)) return writeChain;
  const snapshot = currentUsdCnyRate();
  if (snapshot.publishedAt === null) return writeChain;
  const payload: UsdCnyRateFile = {
    version: FILE_VERSION,
    rate: snapshot.rate,
    publishedAt: snapshot.publishedAt,
  };
  writeChain = writeChain.then(async () => {
    try {
      const file = filePath();
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(payload), 'utf8');
      await fs.rename(tmp, file);
    } catch (error) {
      log.debug('write usd/cny rate failed:', error instanceof Error ? error.message : String(error));
    }
  });
  return writeChain;
}
