import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  app: { getPath: () => mocks.userData },
}));

async function launch() {
  // reset-modules: 模拟应用重启，验证冷启动从磁盘读回汇率，内存状态必须回到初始值。
  vi.resetModules();
  const store = await import('../usdCnyRateStore');
  const rate = await import('../../../shared/usdCnyRate');
  return { ...store, ...rate };
}

describe('usd/cny rate store', () => {
  beforeEach(async () => {
    mocks.userData = await mkdtemp(path.join(os.tmpdir(), 'cindy-usd-cny-rate-'));
  });

  afterEach(async () => {
    await rm(mocks.userData, { recursive: true, force: true });
  });

  it('persists a catalog rate and restores it on the next launch', async () => {
    const first = await launch();
    const written = first.rememberUsdCnyRate({ rate: 7.25, publishedAt: '2026-12-05T00:00:00Z' });
    expect(first.usdToCnyRate()).toBe(7.25);
    await written;
    const file = path.join(mocks.userData, 'cache', 'usd-cny-rate.json');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      version: 1,
      rate: 7.25,
      publishedAt: '2026-12-05T00:00:00Z',
    });

    const second = await launch();
    expect(second.usdToCnyRate()).toBe(second.FALLBACK_USD_TO_CNY_RATE);
    await second.hydrateUsdCnyRate();
    expect(second.usdToCnyRate()).toBe(7.25);
  });

  it('keeps the fallback when nothing was saved and ignores a catalog without a rate', async () => {
    const app = await launch();
    await app.hydrateUsdCnyRate();
    await app.rememberUsdCnyRate(undefined);
    expect(app.usdToCnyRate()).toBe(app.FALLBACK_USD_TO_CNY_RATE);
  });
});
