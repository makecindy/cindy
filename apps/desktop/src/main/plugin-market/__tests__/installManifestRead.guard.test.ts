import fs from 'node:fs';

import { expect, it } from 'vitest';

it('结构守卫:安装入口和共享打包逻辑不允许出现按路径的 readFile', async () => {
  const [entrySource, packageSource] = await Promise.all([
    fs.promises.readFile(new URL('../install.ts', import.meta.url), 'utf8'),
    fs.promises.readFile(new URL('../customMarketPackageCore.ts', import.meta.url), 'utf8'),
  ]);
  expect(entrySource).not.toMatch(/readFile\(/);
  expect(entrySource).toMatch(/\breturn packReviewedMarketDirectory\(/);
  expect(packageSource).not.toMatch(/readFile\(/);
  expect(packageSource).toMatch(/\breadBoundedFileNoFollow\(/);
});
