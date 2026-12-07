/*
 * 测试价值
 * - 生产入口：Host 加载共享桌面模块时用的同一条 Node 加载链（tsx + raw loader），外加
 *   scripts/check-e2e-imports.mjs 的 Electron 导入守卫；不另造加载方式。
 * - 依据／缺口：4G-6a 把供应商组命令（ipcCore.ts）、组运行期（runtimeCore.ts）和组设置的本机
 *   投影（storeViewCore.ts）抽成零 Electron 核心，6b 再把任务归组（sessionGroupCore.ts）抽出，供 Host 绑定直接复用。桌面外壳 ipc.ts、
 *   runtime.ts、store.ts 经 ipcMain、app 或服务端客户端走到 Electron，不能在纯 Node 下加载；
 *   *Core.ts 守卫只查直接 import，查不到传递依赖。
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
const group = '../../desktop/src/main/provider-group';

/** Load modules the way check-e2e-imports.mjs does for the acceptance scripts. */
function load(t: TestContext, ...specifiers: string[]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-group-core-load-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    ELECTRON_SKIP_BINARY_DOWNLOAD: '1' };
  delete env.XDT_OFFICIAL_SHARED_PROFILE;
  return spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    'scripts/check-e2e-imports.mjs', '--load', 'provider-group-cores', ...specifiers,
  ], { cwd: hostDir, env, encoding: 'utf8', timeout: 120_000 });
}

test('the provider group command, runtime, store-view and session-group cores load in plain Node without Electron', { timeout: 480_000 }, t => {
  const cores = load(t, `${group}/ipcCore.ts`, `${group}/runtimeCore.ts`, `${group}/storeViewCore.ts`, `${group}/sessionGroupCore.ts`);
  assert.equal(cores.status, 0, cores.stderr);

  for (const [shell, chain] of [
    ['ipc.ts', /ELECTRON_IMPORT: .*provider-group\/ipc\.ts -> /],
    ['runtime.ts', /ELECTRON_IMPORT: .*provider-group\/runtime\.ts -> /],
    // store.ts 经服务端客户端间接引入 Electron，守卫报出的是最后一跳。
    ['store.ts', /ELECTRON_IMPORT: .*main\/clientEndpointsService\.ts -> electron/],
  ] as const) {
    const loaded = load(t, `${group}/${shell}`);
    assert.notEqual(loaded.status, 0, shell);
    assert.match(loaded.stderr, chain, shell);
  }
});
