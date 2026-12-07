/**
 * 美元兑人民币参考汇率的本机保存。
 *
 * 汇率随 Model Access 目录下发（见 shared/usdCnyRate.ts）。这里只负责两件事：
 * - 冷启动时读回上次保存的汇率，让目录返回前的展示也用最近的值，而不是兜底值；
 * - 目录带来新汇率时写进内存并落盘。
 *
 * 文件是与账号无关的参考数据，不含凭证；读不到或内容不对时保持兜底值，不影响任何功能。
 */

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

/** 读回上次保存的汇率；多次调用只读一次。 */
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

/**
 * 采用目录下发的汇率；有变化时落盘。目录没带汇率时什么都不做，继续用上次的值。
 * 内存立即生效；返回的 Promise 只表示落盘结束（失败只记 debug 日志），调用方不必等待。
 */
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
