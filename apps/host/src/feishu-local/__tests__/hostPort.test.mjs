import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.ts';
import { createFeishuLocalHostPort } from '../hostPort.ts';

function archive(text) {
  return JSON.stringify({ v: 1, files: [{ rel: 'auth.json', data: Buffer.from(text, 'utf8').toString('base64') }] });
}

function fakeSpawn() {
  return (_binary, argv, _options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    setImmediate(() => {
      const payload = argv.includes('--version')
        ? '1.0.57'
        : JSON.stringify({ identities: { user: {
          available: true,
          tokenStatus: 'valid',
          scope: 'sheets:spreadsheet drive:drive',
          userName: 'Recovered User',
        } } });
      child.stdout.emit('data', Buffer.from(payload));
      child.emit('close', 0);
    });
    return child;
  };
}

// 测试价值
// - 生产入口与可观察结果：createFeishuLocalHostPort 的 readAuth 在凭证库首次初始化失败后返回 SETUP_REQUIRED，OS 身份恢复后能读回账号且不重建已成功的凭证库。
// - Bug／规则依据：PR #11697 P2（Linux keyring 恢复后失败 Promise 仍被缓存）；docs/dev-rules/architecture-invariants.md §5、docs/dev-rules/credentials-and-local-storage.md §通用存储要求。
// - 现有覆盖缺口：setupAdapter 测试只覆盖 setup 卡，未覆盖 Host port 的凭证库生命周期；store 测试不覆盖缓存清理。
// - 最小失败输入：createStore 第一次 reject、第二次返回可读档案；修复前第二次仍复用失败 Promise。
// - tier：unit（注入凭证库和 CLI spawn，不接触真实 keyring、Electron 或用户目录）。
// - 实测耗时：2.11s（Host `node --test` 单独运行 `src/feishu-local/__tests__/hostPort.test.mjs`）。
// 测试价值
// - 生产入口与可观察结果：createFeishuLocalHostPort 的 runCli 解析 npm 生成式 .cmd 后，通过 Node Host 的 process.execPath 启动 JS 入口，保留 argv 且 shell:false。
// - Bug／规则依据：Windows npm shim 需要真正的 Node 运行时；architecture-invariants.md §5 要求两个启动器都接平台执行器端口。
// - 现有覆盖缺口：原 Host port 测试只覆盖凭证库恢复，未覆盖 .cmd shim 的 Node launcher 接线。
// - 最小失败输入：platform=win32 + "%dp0%\...\cli.js" shim + 注入 spawnFn；修复前 nodeLauncher 使用真实 process.execPath 绕过 fake 并执行 fixture 文本。
// - tier：unit（注入凭证库与 CLI spawn，不接触真实 Windows 或真实 CLI）。
// - 实测耗时：node --import ./src/loaders/test-region.mjs --import tsx --import ./src/loaders/register-raw.mjs --test src/feishu-local/__tests__/hostPort.test.mjs，1.05s。
test('launches resolved Windows shim entrypoints with the Node Host runtime', async (t) => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-local-host-shim-'));
  t.after(() => fs.rm(profileDir, { recursive: true, force: true }));
  const homeDir = path.join(profileDir, 'home');
  const npmDir = path.join(homeDir, 'AppData', 'Roaming', 'npm');
  const jsEntry = path.join(npmDir, 'node_modules', 'lark-cli', 'bin', 'lark-cli.js');
  await fs.mkdir(path.dirname(jsEntry), { recursive: true });
  await fs.writeFile(jsEntry, 'fixture');
  await fs.writeFile(path.join(npmDir, 'lark-cli.cmd'),
    '"%dp0%\\node_modules\\lark-cli\\bin\\lark-cli.js" %*\n', { mode: 0o755 });
  const previousHome = process.env.HOME;
  process.env.HOME = homeDir;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const calls = [];
  const spawnFn = (_binary, argv, options) => {
    calls.push({ binary: _binary, argv, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('1.0.57'));
      child.emit('close', 0);
    });
    return child;
  };
  const port = createFeishuLocalHostPort({
    profileDir,
    ownerId: 'owner-a',
    platform: 'win32',
    current: () => true,
    ownerScope: () => 'owner-a:1',
    t: key => key,
    spawnFn,
    createStore: () => Promise.resolve({ read: () => null, write: () => {}, remove: () => {} }),
  });
  const result = await port.runCli({ argv: ['--version'], withCredential: false });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].binary, process.execPath);
  assert.deepEqual(calls[0].argv, [jsEntry, '--version']);
  assert.equal(calls[0].options.shell, false);
});

test('retries a transient credential store failure and reuses a successful store', async (t) => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-local-host-port-'));
  t.after(() => fs.rm(profileDir, { recursive: true, force: true }));
  const binaryDir = path.join(profileDir, 'managed-tools', 'lark-cli', 'current');
  await fs.mkdir(binaryDir, { recursive: true });
  await fs.writeFile(path.join(binaryDir, process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'), '', { mode: 0o755 });

  const profile = archive('fixture-archive');
  const calls = [];
  const store = { read: () => profile, write: () => {}, remove: () => {} };
  const port = createFeishuLocalHostPort({
    profileDir,
    ownerId: 'owner-a',
    current: () => true,
    ownerScope: () => 'owner-a:1',
    t: key => key,
    spawnFn: fakeSpawn(),
    createStore: (options) => {
      calls.push(options);
      return calls.length === 1
        ? Promise.reject(new Error('keyring temporarily unavailable'))
        : Promise.resolve(store);
    },
  });

  const failed = await port.readAuth();
  assert.equal(failed.reason_code, 'SETUP_REQUIRED');
  const recovered = await port.readAuth();
  assert.equal(recovered.state, 'ready');
  assert.equal(recovered.identity_alias, 'Recovered User');
  assert.deepEqual(recovered.scopes, ['sheets:spreadsheet', 'drive:drive']);
  assert.equal((await port.readAuth()).state, 'ready');
  assert.equal(calls.length, 2);
  for (const options of calls) {
    assert.equal(options.userDataDir, ownerScopedPath(profileDir, 'owner-a', 'feishu-local-cli'));
    assert.equal(options.identityUserDir, profileDir);
  }
});

// 测试价值
// - 生产入口与可观察结果：createFeishuLocalHostPort 创建凭证库时把环境变量或显式配置的 CINDY keyring identity 去空白后透传给 createCredentialStore，与主 Host 凭证库使用同一 Linux Secret Service 身份；测试只依赖临时目录里的 managed CLI fixture。
// - Bug／规则依据：凭证按账号隔离且 Desktop/Host 共用密文；Linux keyring application 不同会解密失败并把共享记录覆写成 Desktop 无法解密的密文。Codex P2（PR #11697 discussion_r4812016970）。
// - 现有覆盖缺口：Host port 测试只覆盖凭证库失败恢复与 Windows shim，没有覆盖 Linux keyring identity 透传。
// - 最小失败输入：CINDY_HOST_KEYRING_APPLICATION=' CindyDev '；修复前 createStore 收到 undefined。
// - tier：unit（注入 createStore/spawn，不接触真实 Linux keyring）。
// - 实测耗时：node --import ./src/loaders/test-region.mjs --import tsx --import ./src/loaders/register-raw.mjs --test src/feishu-local/__tests__/hostPort.test.mjs，1.1s。
test('passes the configured Linux keyring identity to the Feishu store', async (t) => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-local-host-keyring-'));
  t.after(() => fs.rm(profileDir, { recursive: true, force: true }));
  const binaryDir = path.join(profileDir, 'managed-tools', 'lark-cli', 'current');
  await fs.mkdir(binaryDir, { recursive: true });
  await fs.writeFile(path.join(binaryDir, process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'), '', { mode: 0o755 });
  const previous = process.env.CINDY_HOST_KEYRING_APPLICATION;
  process.env.CINDY_HOST_KEYRING_APPLICATION = '  CindyDev  ';
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_KEYRING_APPLICATION;
    else process.env.CINDY_HOST_KEYRING_APPLICATION = previous;
  });
  const calls = [];
  const store = { read: () => null, write: () => {}, remove: () => {} };
  const port = createFeishuLocalHostPort({
    profileDir,
    ownerId: 'owner-a',
    platform: 'linux',
    current: () => true,
    ownerScope: () => 'owner-a:1',
    t: key => key,
    spawnFn: fakeSpawn(),
    createStore: (options) => {
      calls.push(options);
      return Promise.resolve(store);
    },
  });
  await port.readAuth();
  const explicitPort = createFeishuLocalHostPort({
    profileDir,
    ownerId: 'owner-a',
    platform: 'linux',
    keyringApplication: '  ExplicitHost  ',
    current: () => true,
    ownerScope: () => 'owner-a:1',
    t: key => key,
    spawnFn: fakeSpawn(),
    createStore: (options) => {
      calls.push(options);
      return Promise.resolve(store);
    },
  });
  await explicitPort.readAuth();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].keyringApplication, 'CindyDev');
  assert.equal(calls[1].keyringApplication, 'ExplicitHost');
});
