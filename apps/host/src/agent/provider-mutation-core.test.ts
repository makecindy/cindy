/*
 * 测试价值
 * - 生产入口：Host 加载共享桌面模块时用的同一条 Node 加载链（tsx + raw loader），外加
 *   scripts/check-e2e-imports.mjs 的 Electron 导入守卫；不另造加载方式。
 * - 依据／缺口：4G-3b-1 把自定义供应商增删改事务抽到 providerMutationCore.ts，供 3b-2 的 Host
 *   直接复用。providerHandlers.ts 不能在纯 Node 下加载（经密文存储走到 Electron，经
 *   shared/endpoints.ts 读构建期才注入的端点清单）；*Core.ts 守卫只查直接 import，查不到传递依赖。
 * - 最小失败输入：核心模块任一传递依赖引入 electron 或 shared/endpoints.ts。
 * - 反向对照：同一加载链加载 providerHandlers.ts 报出 Electron 导入链，加载 endpoints.ts 失败，
 *   证明这条检查确实能看见两类阻塞。
 * - tier：子进程加载检查；隔离 HOME 与临时目录，不联网、不读凭证、不启动 Electron。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const hostDir = fileURLToPath(new URL('../../', import.meta.url));

/** Load one module the way check-e2e-imports.mjs does for the acceptance scripts. */
function load(t: TestContext, specifier: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-core-load-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    ELECTRON_SKIP_BINARY_DOWNLOAD: '1' };
  delete env.XDT_OFFICIAL_SHARED_PROFILE;
  return spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    'scripts/check-e2e-imports.mjs', '--load', 'provider-mutation-core', specifier,
  ], { cwd: hostDir, env, encoding: 'utf8', timeout: 120_000 });
}

test('the provider mutation core loads in plain Node without Electron or the build-time endpoint manifest', { timeout: 240_000 }, t => {
  const core = load(t, '../../desktop/src/main/maker-ipc/providerMutationCore.ts');
  assert.equal(core.status, 0, core.stderr);

  const handlers = load(t, '../../desktop/src/main/maker-ipc/providerHandlers.ts');
  assert.equal(handlers.status, 1, handlers.stderr);
  assert.match(handlers.stderr, /^Error: ELECTRON_IMPORT: .*apps\/desktop\/src\/main\/.+ -> electron$/m);

  const endpoints = load(t, '../../desktop/src/shared/endpoints.ts');
  assert.notEqual(endpoints.status, 0);
  assert.match(endpoints.stderr, /VITE_ENDPOINT_MANIFEST_BASE_URL/);
});
