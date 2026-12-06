/*
 * 测试价值
 * - 生产入口：Host 加载共享桌面模块时用的同一条 Node 加载链（tsx + raw loader），外加
 *   scripts/check-e2e-imports.mjs 的 Electron 导入守卫；不另造加载方式。
 * - 依据／缺口：4G-5c-1 把辅助模型设置（选项、补丁校验、连接测试、保存）、路由健康与链路健康
 *   抽成 *Core.ts，供 5c-2 的 Host 直接复用。桌面三个外壳经 ipcMain 或设置存储走到 Electron，
 *   不能在纯 Node 下加载；*Core.ts 守卫只查直接 import，查不到传递依赖。
 * - 最小失败输入：任一核心模块的传递依赖引入 electron。
 * - 反向对照：同一加载链加载三个桌面外壳都报出 Electron 导入链，证明这条检查确实看得见。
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
const main = '../../desktop/src/main';

/** Load modules the way check-e2e-imports.mjs does for the acceptance scripts. */
function load(t: TestContext, ...specifiers: string[]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-auxiliary-core-load-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    ELECTRON_SKIP_BINARY_DOWNLOAD: '1' };
  delete env.XDT_OFFICIAL_SHARED_PROFILE;
  return spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    'scripts/check-e2e-imports.mjs', '--load', 'auxiliary-model-cores', ...specifiers,
  ], { cwd: hostDir, env, encoding: 'utf8', timeout: 120_000 });
}

test('the auxiliary-model settings and health cores load in plain Node without Electron', { timeout: 480_000 }, t => {
  const cores = load(t,
    `${main}/maker-ipc/auxiliaryModelSettingsCore.ts`,
    `${main}/utility-model/auxiliaryModelRouteHealthCore.ts`,
    `${main}/utility-model/auxiliaryModelHealthServiceCore.ts`);
  assert.equal(cores.status, 0, cores.stderr);

  for (const [shell, chain] of [
    ['maker-ipc/auxiliary-model-settings.ts', /ELECTRON_IMPORT: .*auxiliary-model-settings\.ts -> /],
    ['utility-model/auxiliaryModelHealthService.ts', /ELECTRON_IMPORT: .*auxiliaryModelHealthService\.ts -> /],
    ['utility-model/auxiliary-model-health.ts', /ELECTRON_IMPORT: .*auxiliary-model-settings-store\.ts -> /],
  ] as const) {
    const loaded = load(t, `${main}/${shell}`);
    assert.notEqual(loaded.status, 0, shell);
    assert.match(loaded.stderr, chain, shell);
  }
});
