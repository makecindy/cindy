import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { prepareAttachedClientDataDir } from '../../apps/desktop/src/main/attachedClientDataCore.js';
import { GPU_RENDERING_POLICY_FILE } from '../../apps/desktop/src/main/gpuRenderingPolicy.js';
import { lifoCleanup } from '../../apps/host/src/test-support/cleanup.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const localRequire = createRequire(import.meta.url);

function resolveRealElectronBinary(): string | null {
  try {
    const candidate = localRequire('electron') as string;
    if (typeof candidate === 'string' && fs.existsSync(candidate)) return candidate;
  } catch {
  }
  return null;
}

const electronBinary = resolveRealElectronBinary();
const requireRealElectron = process.env.CINDY_REQUIRE_REAL_ELECTRON === '1';
const openWindowInTest = process.env.CINDY_ELECTRON_TEST_WINDOW === '1';

function snapshotDirectoryTree(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  if (!fs.existsSync(root)) return entries;
  function visit(dir: string) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, item.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (item.isDirectory()) {
        entries[`${rel}/`] = 'dir';
        visit(full);
      } else {
        const bytes = fs.readFileSync(full);
        const hash = createHash('sha256').update(bytes).digest('hex');
        entries[rel] = `${bytes.length}:${hash}`;
      }
    }
  }
  visit(root);
  return entries;
}

function buildElectronArgs(appDir: string): string[] {
  const args = [appDir, '--use-mock-keychain'];
  if (process.platform === 'linux' && process.env.CI === 'true') {
    args.push('--no-sandbox');
  }
  return args;
}

async function removeAfterElectronQuits(root: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt > 10 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
    // real-wait: a relaunched Electron is still writing to its folders while it quits
    await delay(attempt * 200);
  }
}

async function runElectronAsync(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 45_000,
  onStdoutLine?: (line: string) => void,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (onStdoutLine) {
        lineBuf += chunk;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? '';
        for (const line of lines) onStdoutLine(line);
      }
    });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Electron process timed out after ${timeoutMs}ms\n${stderr}`));
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

interface ElectronProbeResult {
  initialIsReady: boolean;
  afterAwaitIsReady: boolean;
  gpuPolicy: {
    hardwareAccelerationDisabled: boolean;
    fallbackReason: string | null;
    skiaGraphiteDisabled: boolean;
  };
  gpuFeatureStatus: Record<string, string>;
  disableFeaturesSwitch: string;
  windowOpened: boolean;
}

async function runRealElectronPreReadyProbe(t: test.TestContext, setup: (appData: string, profileDir: string) => void): Promise<ElectronProbeResult> {
  assert.ok(electronBinary, 'Real Electron binary must be installed for pre-ready GPU verification');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-electron-gpu-')));
  t.after(() => removeAfterElectronQuits(root));

  const appDir = path.join(root, 'app');
  const appData = path.join(root, 'appData');
  const profileDir = path.join(appData, 'CindyGlobal');
  const resultFile = path.join(root, 'result.json');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });

  setup(appData, profileDir);

  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify({ name: 'cindy-pre-ready-gpu-test', version: '1.2.3', main: 'main.cjs' }),
  );
  const tsxCjs = localRequire.resolve('tsx/cjs');
  const gpuPolicyModule = path.join(repoRoot, 'apps/desktop/src/main/gpuRenderingPolicy.ts');
  const attachedCoreModule = path.join(repoRoot, 'apps/desktop/src/main/attachedClientDataCore.ts');
  fs.writeFileSync(
    path.join(appDir, 'main.cjs'),
    [
      "const fs = require('node:fs');",
      "const { app, BrowserWindow } = require('electron');",
      `require(${JSON.stringify(tsxCjs)});`,
      `const { collectPreReadyGpuPolicyDirs, configureGpuRenderingPolicy } = require(${JSON.stringify(gpuPolicyModule)});`,
      `const { peekAttachedClientDataRoot } = require(${JSON.stringify(attachedCoreModule)});`,
      'if (app.dock && typeof app.dock.hide === "function") app.dock.hide();',
      'app.on("window-all-closed", () => {});',
      'setTimeout(() => { process.stderr.write("ELECTRON_GPU_TEST_TIMEOUT\\n"); app.exit(124); }, 30000).unref();',
      'const appDataDir = process.env.CINDY_TEST_APP_DATA;',
      'const profileDir = process.env.CINDY_TEST_PROFILE_DIR;',
      'const resultFile = process.env.CINDY_TEST_RESULT_FILE;',
      'const openWindow = process.env.CINDY_TEST_OPEN_WINDOW === "1";',
      'app.setPath("userData", profileDir);',
      'async function start() {',
      '  const initialIsReady = app.isReady();',
      '  const dirs = collectPreReadyGpuPolicyDirs({',
      '    sourceDir: profileDir,',
      '    peekAttachedRoot: (dir, unattendedService) => peekAttachedClientDataRoot({',
      '      appDataDir,',
      '      profileDir: dir,',
      "      region: 'global',",
      '      platform: process.platform,',
      '      sameDirectoryCutover: !unattendedService,',
      '      ...(unattendedService ? { unattendedService: true } : {}),',
      '    }),',
      '  });',
      '  const gpuPolicy = configureGpuRenderingPolicy({',
      '    repairBackup: false,',
      '    platform: process.platform,',
      '    env: process.env,',
      '    commandLine: app.commandLine,',
      '    disableHardwareAcceleration: () => app.disableHardwareAcceleration(),',
      '    userDataDirs: dirs,',
      '    appVersion: app.getVersion(),',
      '  });',
      '  await Promise.all([new Promise((resolve) => setTimeout(resolve, 300)), app.whenReady()]);',
      '  const afterAwaitIsReady = app.isReady();',
      '  let windowOpened = false;',
      '  if (openWindow) {',
      '    const win = new BrowserWindow({ show: false, width: 320, height: 240, webPreferences: { contextIsolation: true } });',
      '    await win.loadURL("data:text/html,<html><body>ok</body></html>");',
      '    windowOpened = true;',
      '    win.destroy();',
      '  }',
      '  try { await app.getGPUInfo("complete"); } catch { try { await app.getGPUInfo("basic"); } catch {} }',
      '  await new Promise((resolve) => setTimeout(resolve, 250));',
      '  const gpuFeatureStatus = app.getGPUFeatureStatus();',
      '  fs.writeFileSync(resultFile, JSON.stringify({',
      '    initialIsReady,',
      '    afterAwaitIsReady,',
      '    gpuPolicy,',
      '    gpuFeatureStatus,',
      '    disableFeaturesSwitch: app.commandLine.getSwitchValue("disable-features"),',
      '    windowOpened,',
      '  }));',
      '  app.exit(0);',
      '}',
      'start().catch((err) => { process.stderr.write(String(err && err.stack || err) + "\\n"); app.exit(1); });',
    ].join('\n'),
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CINDY_TEST_APP_DATA: appData,
    CINDY_TEST_PROFILE_DIR: profileDir,
    CINDY_TEST_RESULT_FILE: resultFile,
    CINDY_TEST_OPEN_WINDOW: openWindowInTest ? '1' : '0',
    XDT_DISABLE_HARDWARE_ACCELERATION: '',
    XDT_ENABLE_SKIA_GRAPHITE: '',
  };
  delete env.ELECTRON_RUN_AS_NODE;

  const run = await runElectronAsync(electronBinary, buildElectronArgs(appDir), env, 45_000);
  assert.equal(run.status, 0, `Electron exited with ${run.status}: ${run.stderr}`);
  return JSON.parse(fs.readFileSync(resultFile, 'utf8')) as ElectronProbeResult;
}

test('真实 Electron 启动在首个 await 前应用硬件加速、SkiaGraphite 与窗口目录隔离策略', {
  skip: !electronBinary && !requireRealElectron ? 'Electron binary not installed' : false,
}, async (t) => {
  if (requireRealElectron) {
    assert.ok(electronBinary, 'CINDY_REQUIRE_REAL_ELECTRON=1 requires Electron binary');
  }

  await t.test('用户关过硬件加速（主目录）：await 后仍能正常启动并关闭硬件加速', async (st) => {
    const res = await runRealElectronPreReadyProbe(st, (appData, profileDir) => {
      if (process.platform !== 'linux') {
        prepareAttachedClientDataDir({
          appDataDir: appData,
          profileDir,
          region: 'global',
          platform: process.platform,
          sameDirectoryCutover: true,
        });
      }
      fs.writeFileSync(
        path.join(profileDir, GPU_RENDERING_POLICY_FILE),
        JSON.stringify({ version: 1, disableHardwareAcceleration: true, reason: 'user', updatedAt: '2026-12-31T00:00:00.000Z' }),
      );
    });
    assert.equal(res.initialIsReady, false);
    assert.equal(res.afterAwaitIsReady, true);
    assert.equal(res.gpuPolicy.hardwareAccelerationDisabled, true);
    assert.equal(res.gpuPolicy.fallbackReason, 'user');
    assert.match(res.gpuFeatureStatus.gpu_compositing ?? '', /^(disabled|unavailable)_/);
    assert.equal(res.windowOpened, openWindowInTest);
  });

  await t.test('显卡崩溃后自动关掉（gpu-crash-loop 同版本）：await 后正常关闭硬件加速', async (st) => {
    const res = await runRealElectronPreReadyProbe(st, (_appData, profileDir) => {
      fs.writeFileSync(
        path.join(profileDir, GPU_RENDERING_POLICY_FILE),
        JSON.stringify({
          version: 1,
          disableHardwareAcceleration: true,
          reason: 'gpu-crash-loop',
          appVersion: '1.2.3',
          crashCount: 3,
          updatedAt: '2026-12-31T00:00:00.000Z',
        }),
      );
    });
    assert.equal(res.initialIsReady, false);
    assert.equal(res.afterAwaitIsReady, true);
    assert.equal(res.gpuPolicy.hardwareAccelerationDisabled, true);
    assert.equal(res.gpuPolicy.fallbackReason, 'gpu-crash-loop');
    assert.match(res.gpuFeatureStatus.gpu_compositing ?? '', /^(disabled|unavailable)_/);
  });

  await t.test('仅窗口目录（attachedClientData.root）有策略：主目录无策略时仍提前关闭硬件加速', async (st) => {
    if (process.platform === 'linux') return;
    const res = await runRealElectronPreReadyProbe(st, (appData, profileDir) => {
      const layout = prepareAttachedClientDataDir({
        appDataDir: appData,
        profileDir,
        region: 'global',
        platform: process.platform,
        sameDirectoryCutover: true,
      });
      assert.ok(layout);
      fs.writeFileSync(
        path.join(layout.root, GPU_RENDERING_POLICY_FILE),
        JSON.stringify({ version: 1, disableHardwareAcceleration: true, reason: 'user', updatedAt: '2026-12-31T00:00:00.000Z' }),
      );
    });
    assert.equal(res.afterAwaitIsReady, true);
    assert.equal(res.gpuPolicy.hardwareAccelerationDisabled, true);
    assert.equal(res.gpuPolicy.fallbackReason, 'user');
    assert.match(res.gpuFeatureStatus.gpu_compositing ?? '', /^(disabled|unavailable)_/);
  });

  await t.test('两处目录都没有设置：macOS 上 SkiaGraphite 在 await 后仍保持 disabled_off', async (st) => {
    const res = await runRealElectronPreReadyProbe(st, () => {});
    assert.equal(res.afterAwaitIsReady, true);
    assert.equal(res.gpuPolicy.hardwareAccelerationDisabled, false);
    if (process.platform === 'darwin') {
      assert.equal(res.gpuPolicy.skiaGraphiteDisabled, true);
      assert.equal(res.disableFeaturesSwitch, 'SkiaGraphite');
      assert.equal(res.gpuFeatureStatus.skia_graphite, 'disabled_off');
    }
  });

  await t.test('策略文件损坏或不可读：按没有设置处理，不阻塞启动', async (st) => {
    const res = await runRealElectronPreReadyProbe(st, (_appData, profileDir) => {
      fs.writeFileSync(path.join(profileDir, GPU_RENDERING_POLICY_FILE), '{corrupt-json');
    });
    assert.equal(res.afterAwaitIsReady, true);
    assert.equal(res.gpuPolicy.hardwareAccelerationDisabled, false);
    if (process.platform === 'darwin') {
      assert.equal(res.gpuPolicy.skiaGraphiteDisabled, true);
      assert.equal(res.gpuFeatureStatus.skia_graphite, 'disabled_off');
    }
  });

  await t.test('首个 await 前绑定窗口目录：重启两次 Cookie 与本地存储均保留，原资料目录零改动', async (st) => {
    assert.ok(electronBinary);
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-electron-persist-')));
    const cleanup = lifoCleanup(st);
    cleanup.after(() => removeAfterElectronQuits(root));

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>cindy-pre-ready-test</body></html>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanup.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const appDir = path.join(root, 'app');
    const appData = path.join(root, 'appData');
    const profileDir = path.join(appData, 'CindyGlobal');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'settings.json'), '{"theme":"dark"}\n', 'utf8');
    const initialSnapshot = snapshotDirectoryTree(profileDir);

    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'cindy-pre-ready-persist-test', version: '1.2.3', main: 'main.cjs' }),
    );
    const tsxCjs = localRequire.resolve('tsx/cjs');
    const attachedCoreModule = path.join(repoRoot, 'apps/desktop/src/main/attachedClientDataCore.ts');
    const unattendedService = process.platform === 'linux';

    fs.writeFileSync(
      path.join(appDir, 'main.cjs'),
      [
        "const fs = require('node:fs');",
        "const { app, BrowserWindow, session } = require('electron');",
        `require(${JSON.stringify(tsxCjs)});`,
        `const { applyAttachedClientElectronPaths, prepareAttachedClientDataDir } = require(${JSON.stringify(attachedCoreModule)});`,
        'if (app.dock && typeof app.dock.hide === "function") app.dock.hide();',
        'app.on("window-all-closed", () => {});',
        'setTimeout(() => { process.stderr.write("ELECTRON_PERSIST_TIMEOUT\\n"); app.exit(124); }, 30000).unref();',
        'const appDataDir = process.env.CINDY_TEST_APP_DATA;',
        'const profileDir = process.env.CINDY_TEST_PROFILE_DIR;',
        'const resultFile = process.env.CINDY_TEST_RESULT_FILE;',
        'const origin = process.env.CINDY_TEST_ORIGIN;',
        'const runNum = Number(process.env.CINDY_TEST_RUN || "1");',
        'const openWindow = process.env.CINDY_TEST_OPEN_WINDOW === "1";',
        `const unattendedService = ${JSON.stringify(unattendedService)};`,
        'app.setPath("userData", profileDir);',
        'async function start() {',
        '  const initialIsReady = app.isReady();',
        '  const layout = prepareAttachedClientDataDir({',
        '    appDataDir,',
        '    profileDir,',
        "    region: 'global',",
        '    platform: process.platform,',
        '    sameDirectoryCutover: !unattendedService,',
        '    ...(unattendedService ? { unattendedService: true } : {}),',
        '  });',
        '  if (!layout) throw new Error("Expected attached client data layout");',
        '  applyAttachedClientElectronPaths(app, layout);',
        '  await new Promise((resolve) => setTimeout(resolve, 300));',
        '  await app.whenReady();',
        '  const ses = session.defaultSession;',
        '  let localStorageValue = null;',
        '  let cookieValues = [];',
        '  if (runNum === 1) {',
        '    await ses.cookies.set({',
        '      url: origin,',
        '      name: "cindy_auth_sid",',
        '      value: "persisted-cookie-42",',
        '      httpOnly: true,',
        '      expirationDate: Math.floor(Date.now() / 1000) + 86400,',
        '    });',
        '    if (openWindow) {',
        '      const win = new BrowserWindow({ show: false, width: 320, height: 240, webPreferences: { contextIsolation: true } });',
        '      await win.loadURL(origin);',
        '      localStorageValue = await win.webContents.executeJavaScript("localStorage.setItem(\\"cindy_ls_key\\", \\"persisted-ls-42\\"); localStorage.getItem(\\"cindy_ls_key\\");");',
        '      win.close();',
        '      await new Promise((resolve) => setTimeout(resolve, 150));',
        '    }',
        '    ses.flushStorageData();',
        '    await new Promise((resolve) => setTimeout(resolve, 300));',
        '    cookieValues = (await ses.cookies.get({ url: origin })).map((c) => `${c.name}=${c.value}`);',
        '  } else {',
        '    cookieValues = (await ses.cookies.get({ url: origin })).map((c) => `${c.name}=${c.value}`);',
        '    if (openWindow) {',
        '      const win = new BrowserWindow({ show: false, width: 320, height: 240, webPreferences: { contextIsolation: true } });',
        '      await win.loadURL(origin);',
        '      localStorageValue = await win.webContents.executeJavaScript("localStorage.getItem(\\"cindy_ls_key\\")");',
        '      win.close();',
        '      await new Promise((resolve) => setTimeout(resolve, 150));',
        '    }',
        '  }',
        '  fs.writeFileSync(resultFile, JSON.stringify({',
        '    initialIsReady,',
        '    storagePath: ses.getStoragePath(),',
        '    expectedSessionDir: layout.sessionDataDir,',
        '    cookieValues,',
        '    localStorageValue,',
        '  }));',
        '  app.quit();',
        '}',
        'start().catch((err) => { process.stderr.write(String(err && err.stack || err) + "\\n"); app.exit(1); });',
      ].join('\n'),
    );

    for (const runNum of [1, 2, 3]) {
      const resultFile = path.join(root, `persist-run-${runNum}.json`);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CINDY_TEST_APP_DATA: appData,
        CINDY_TEST_PROFILE_DIR: profileDir,
        CINDY_TEST_RESULT_FILE: resultFile,
        CINDY_TEST_ORIGIN: origin,
        CINDY_TEST_RUN: String(runNum),
        CINDY_TEST_OPEN_WINDOW: openWindowInTest ? '1' : '0',
      };
      delete env.ELECTRON_RUN_AS_NODE;

      const run = await runElectronAsync(electronBinary, buildElectronArgs(appDir), env, 45_000);
      assert.equal(run.status, 0, `Run ${runNum} failed (${run.status}): ${run.stderr}`);
      assert.doesNotMatch(run.stderr, /Simple Cache Backend: wrong file structure on disk/);
      const res = JSON.parse(fs.readFileSync(resultFile, 'utf8')) as {
        initialIsReady: boolean;
        storagePath: string;
        expectedSessionDir: string;
        cookieValues: string[];
        localStorageValue: string | null;
      };
      assert.equal(res.initialIsReady, false);
      assert.equal(res.storagePath, res.expectedSessionDir);
      assert.deepEqual(res.cookieValues, ['cindy_auth_sid=persisted-cookie-42']);
      if (openWindowInTest) {
        assert.equal(res.localStorageValue, 'persisted-ls-42');
      }
      assert.deepEqual(
        snapshotDirectoryTree(profileDir),
        initialSnapshot,
        `Original profile directory must stay untouched after run ${runNum}`,
      );
    }
  });

  await t.test('并发双实例实测：A 开着窗口期间 B 同目录启动就绪 10 秒后退出，A 续写并重启两次数据均保留', async (st) => {
    assert.ok(electronBinary);
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-electron-concurrent-')));
    const cleanup = lifoCleanup(st);
    cleanup.after(() => removeAfterElectronQuits(root));

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>cindy-concurrent-test</body></html>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanup.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const appDir = path.join(root, 'app');
    const appData = path.join(root, 'appData');
    const profileDir = path.join(appData, 'CindyGlobal');
    const aReadyFlag = path.join(root, 'a-ready.flag');
    const bDoneFlag = path.join(root, 'b-done.flag');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'settings.json'), '{"theme":"dark"}\n', 'utf8');
    const initialSnapshot = snapshotDirectoryTree(profileDir);

    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'cindy-pre-ready-concurrent-test', version: '1.2.3', main: 'main.cjs' }),
    );
    const tsxCjs = localRequire.resolve('tsx/cjs');
    const attachedCoreModule = path.join(repoRoot, 'apps/desktop/src/main/attachedClientDataCore.ts');
    const unattendedService = process.platform === 'linux';

    fs.writeFileSync(
      path.join(appDir, 'main.cjs'),
      [
        "const fs = require('node:fs');",
        "const { app, BrowserWindow, session } = require('electron');",
        `require(${JSON.stringify(tsxCjs)});`,
        `const { applyAttachedClientElectronPaths, prepareAttachedClientDataDir } = require(${JSON.stringify(attachedCoreModule)});`,
        'if (app.dock && typeof app.dock.hide === "function") app.dock.hide();',
        'app.on("window-all-closed", () => {});',
        'setTimeout(() => { process.stderr.write("ELECTRON_CONCURRENT_TIMEOUT\\n"); app.exit(124); }, 55000).unref();',
        'const appDataDir = process.env.CINDY_TEST_APP_DATA;',
        'const profileDir = process.env.CINDY_TEST_PROFILE_DIR;',
        'const resultFile = process.env.CINDY_TEST_RESULT_FILE;',
        'const origin = process.env.CINDY_TEST_ORIGIN;',
        'const role = process.env.CINDY_TEST_ROLE;',
        'const aReadyFlag = process.env.CINDY_TEST_A_READY_FLAG;',
        'const bDoneFlag = process.env.CINDY_TEST_B_DONE_FLAG;',
        'const openWindow = process.env.CINDY_TEST_OPEN_WINDOW === "1";',
        `const unattendedService = ${JSON.stringify(unattendedService)};`,
        'app.setPath("userData", profileDir);',
        'async function waitForFile(filePath, timeoutMs) {',
        '  const deadline = Date.now() + timeoutMs;',
        '  while (Date.now() < deadline) {',
        '    if (fs.existsSync(filePath)) return;',
        '    await new Promise((resolve) => setTimeout(resolve, 100));',
        '  }',
        '  throw new Error(`Timed out waiting for ${filePath}`);',
        '}',
        'async function start() {',
        '  const initialIsReady = app.isReady();',
        '  const layout = prepareAttachedClientDataDir({',
        '    appDataDir,',
        '    profileDir,',
        "    region: 'global',",
        '    platform: process.platform,',
        '    sameDirectoryCutover: !unattendedService,',
        '    ...(unattendedService ? { unattendedService: true } : {}),',
        '  });',
        '  if (!layout) throw new Error("Expected attached client data layout");',
        '  applyAttachedClientElectronPaths(app, layout);',
        '  await app.whenReady();',
        '  const ses = session.defaultSession;',
        '  if (role === "B") {',
        '    const startedAt = Date.now();',
        '    await new Promise((resolve) => setTimeout(resolve, 10000));',
        '    fs.writeFileSync(resultFile, JSON.stringify({',
        '      role,',
        '      initialIsReady,',
        '      storagePath: ses.getStoragePath(),',
        '      waitedMs: Date.now() - startedAt,',
        '    }));',
        '    app.quit();',
        '    return;',
        '  }',
        '  if (role === "A") {',
        '    await ses.cookies.set({',
        '      url: origin,',
        '      name: "cindy_conc_c1",',
        '      value: "from-a-before-b",',
        '      httpOnly: true,',
        '      expirationDate: Math.floor(Date.now() / 1000) + 86400,',
        '    });',
        '    let win = null;',
        '    if (openWindow) {',
        '      win = new BrowserWindow({ show: false, width: 320, height: 240, webPreferences: { contextIsolation: true } });',
        '      await win.loadURL(origin);',
        '      await win.webContents.executeJavaScript("localStorage.setItem(\\"cindy_conc_ls1\\", \\"ls-a-before-b\\");");',
        '    }',
        '    ses.flushStorageData();',
        '    fs.writeFileSync(aReadyFlag, "ready");',
        '    process.stdout.write("CINDY_CONCURRENT_A_READY\\n");',
        '    await waitForFile(bDoneFlag, 35000);',
        '    await ses.cookies.set({',
        '      url: origin,',
        '      name: "cindy_conc_c2",',
        '      value: "from-a-after-b",',
        '      httpOnly: true,',
        '      expirationDate: Math.floor(Date.now() / 1000) + 86400,',
        '    });',
        '    let lsValues = null;',
        '    if (win) {',
        '      lsValues = await win.webContents.executeJavaScript("localStorage.setItem(\\"cindy_conc_ls2\\", \\"ls-a-after-b\\"); [localStorage.getItem(\\"cindy_conc_ls1\\"), localStorage.getItem(\\"cindy_conc_ls2\\")];");',
        '      win.close();',
        '      await new Promise((resolve) => setTimeout(resolve, 150));',
        '    }',
        '    ses.flushStorageData();',
        '    await new Promise((resolve) => setTimeout(resolve, 300));',
        '    const cookieValues = (await ses.cookies.get({ url: origin })).map((c) => `${c.name}=${c.value}`).sort();',
        '    fs.writeFileSync(resultFile, JSON.stringify({',
        '      role,',
        '      initialIsReady,',
        '      storagePath: ses.getStoragePath(),',
        '      cookieValues,',
        '      lsValues,',
        '    }));',
        '    app.quit();',
        '    return;',
        '  }',
        '  const cookieValues = (await ses.cookies.get({ url: origin })).map((c) => `${c.name}=${c.value}`).sort();',
        '  let lsValues = null;',
        '  if (openWindow) {',
        '    const win = new BrowserWindow({ show: false, width: 320, height: 240, webPreferences: { contextIsolation: true } });',
        '    await win.loadURL(origin);',
        '    lsValues = await win.webContents.executeJavaScript("[localStorage.getItem(\\"cindy_conc_ls1\\"), localStorage.getItem(\\"cindy_conc_ls2\\")];");',
        '    win.close();',
        '    await new Promise((resolve) => setTimeout(resolve, 150));',
        '  }',
        '  fs.writeFileSync(resultFile, JSON.stringify({',
        '    role,',
        '    initialIsReady,',
        '    storagePath: ses.getStoragePath(),',
        '    expectedSessionDir: layout.sessionDataDir,',
        '    cookieValues,',
        '    lsValues,',
        '  }));',
        '  app.quit();',
        '}',
        'start().catch((err) => { process.stderr.write(String(err && err.stack || err) + "\\n"); app.exit(1); });',
      ].join('\n'),
    );

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CINDY_TEST_APP_DATA: appData,
      CINDY_TEST_PROFILE_DIR: profileDir,
      CINDY_TEST_ORIGIN: origin,
      CINDY_TEST_A_READY_FLAG: aReadyFlag,
      CINDY_TEST_B_DONE_FLAG: bDoneFlag,
      CINDY_TEST_OPEN_WINDOW: openWindowInTest ? '1' : '0',
    };
    delete baseEnv.ELECTRON_RUN_AS_NODE;

    const aResultFile = path.join(root, 'concurrent-a.json');
    const bResultFile = path.join(root, 'concurrent-b.json');
    let markAReady: () => void = () => {};
    let failAReady: (err: Error) => void = () => {};
    const aReadyPromise = new Promise<void>((resolve, reject) => {
      markAReady = resolve;
      failAReady = reject;
    });
    const runAPromise = runElectronAsync(
      electronBinary,
      buildElectronArgs(appDir),
      { ...baseEnv, CINDY_TEST_ROLE: 'A', CINDY_TEST_RESULT_FILE: aResultFile },
      60_000,
      (line) => {
        if (line.trim() === 'CINDY_CONCURRENT_A_READY') markAReady();
      },
    );
    void runAPromise.then(
      (res) => failAReady(new Error(`Instance A exited before ready (status=${res.status}): ${res.stderr}`)),
      (err) => failAReady(err instanceof Error ? err : new Error(String(err))),
    );
    await aReadyPromise;

    const runB = await runElectronAsync(
      electronBinary,
      buildElectronArgs(appDir),
      { ...baseEnv, CINDY_TEST_ROLE: 'B', CINDY_TEST_RESULT_FILE: bResultFile },
      35_000,
    );
    assert.equal(runB.status, 0, `Instance B exited with ${runB.status}: ${runB.stderr}`);
    const bRes = JSON.parse(fs.readFileSync(bResultFile, 'utf8')) as { waitedMs: number };
    assert.ok(bRes.waitedMs >= 9500, `Expected instance B to wait ~10s, got ${bRes.waitedMs}ms`);

    fs.writeFileSync(bDoneFlag, 'done');
    const runA = await runAPromise;
    assert.equal(runA.status, 0, `Instance A exited with ${runA.status}: ${runA.stderr}`);
    assert.doesNotMatch(runA.stderr, /Simple Cache Backend: wrong file structure on disk/);

    for (const verifyRun of [1, 2]) {
      const verifyFile = path.join(root, `concurrent-verify-${verifyRun}.json`);
      const run = await runElectronAsync(
        electronBinary,
        buildElectronArgs(appDir),
        { ...baseEnv, CINDY_TEST_ROLE: `VERIFY_${verifyRun}`, CINDY_TEST_RESULT_FILE: verifyFile },
        45_000,
      );
      assert.equal(run.status, 0, `Concurrent verify run ${verifyRun} failed (${run.status}): ${run.stderr}`);
      assert.doesNotMatch(run.stderr, /Simple Cache Backend: wrong file structure on disk/);
      const res = JSON.parse(fs.readFileSync(verifyFile, 'utf8')) as {
        initialIsReady: boolean;
        storagePath: string;
        expectedSessionDir: string;
        cookieValues: string[];
        lsValues: [string | null, string | null] | null;
      };
      assert.equal(res.initialIsReady, false);
      assert.equal(res.storagePath, res.expectedSessionDir);
      assert.deepEqual(res.cookieValues, [
        'cindy_conc_c1=from-a-before-b',
        'cindy_conc_c2=from-a-after-b',
      ]);
      if (openWindowInTest) {
        assert.deepEqual(res.lsValues, ['ls-a-before-b', 'ls-a-after-b']);
      }
      assert.deepEqual(
        snapshotDirectoryTree(profileDir),
        initialSnapshot,
        `Original profile directory must stay untouched after concurrent verify run ${verifyRun}`,
      );
    }
  });
});

test('真实 Electron：旧窗口还开着时不动窗口资料目录，关掉后改名并重开一次，资料还在', {
  skip: process.platform === 'win32' ? 'Windows 没有无人值守服务'
    : !requireRealElectron ? '只在 CI 上启动真实 Electron' : false,
}, async (t) => {
  assert.ok(electronBinary, 'Real Electron binary must be installed for the window data check');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-electron-rename-')));
  const cleanup = lifoCleanup(t);
  cleanup.after(() => removeAfterElectronQuits(root));
  const appDir = path.join(root, 'app');
  const appData = path.join(root, 'appData');
  const profileDir = path.join(root, 'service', 'profile');
  const resultFile = path.join(root, 'result.jsonl');
  const closeFile = path.join(root, 'close-old-window');
  for (const dir of [appDir, appData, profileDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const input = { appDataDir: appData, profileDir, region: 'global', platform: process.platform, sameDirectoryCutover: false, unattendedService: true } as const;
  const stable = prepareAttachedClientDataDir(input)!;
  const parent = path.dirname(stable.root);
  const previous = path.join(parent, `global-${stable.scope.slice(0, 16)}`);
  fs.writeFileSync(path.join(stable.root, 'window-state.json'), 'saved');
  fs.renameSync(stable.root, previous);

  const source = (name: string) => JSON.stringify(path.join(repoRoot, 'apps/desktop/src/main', name));
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'cindy-window-data-test', version: '1.2.3', main: 'main.cjs' }));
  fs.writeFileSync(path.join(appDir, 'main.cjs'), [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { app } = require('electron');",
    `require(${JSON.stringify(localRequire.resolve('tsx/cjs'))});`,
    `const client = require(${source('attachedClientDataCore.ts')});`,
    `const { runSingleInstanceStartupGate } = require(${source('singleInstanceStartupGate.ts')});`,
    'if (app.dock && typeof app.dock.hide === "function") app.dock.hide();',
    'setTimeout(() => app.exit(124), 30000).unref();',
    'const { input, resultFile, closeFile } = JSON.parse(process.env.CINDY_TEST_INPUT);',
    'const oldWindow = process.env.CINDY_TEST_ROLE === "old";',
    'const { relaunched } = client.takePreReadyRelaunchFlags(process.argv);',
    'const layout = client.prepareAttachedClientDataDir(input);',
    'client.applyAttachedClientElectronPaths(app, layout);',
    'const record = (outcome) => {',
    '  const saved = fs.readFileSync(path.join(layout.root, "window-state.json"), "utf8");',
    '  fs.appendFileSync(resultFile, JSON.stringify({ outcome, oldWindow, relaunched, root: layout.root, saved }) + "\\n");',
    '};',
    'const gate = runSingleInstanceStartupGate({',
    '  shouldRequestLock: true, isPackaged: true,',
    '  acquireLock: () => client.acquireScopedSingleInstanceLock({',
    '    appPaths: app, lockScopeDir: path.join(input.profileDir, "host-client-singleton"),',
    '    ensureDir: (dir) => fs.mkdirSync(dir, { recursive: true }), requestLock: () => app.requestSingleInstanceLock(),',
    '  }),',
    '  restartAfterLock: oldWindow ? undefined : () => {',
    '    if (!client.renameClientDataAfterLock(layout, true)) return false;',
    '    app.relaunch({ args: client.buildPreReadyRelaunchArgs(process.argv.slice(1)) });',
    '    app.exit(0);',
    '    return true;',
    '  },',
    '  onLockAcquired: () => {}, onLockRejected: () => { record("rejected"); app.quit(); },',
    '  initStartupDiagnostics: () => {}, shouldDeliverVersionOpenEvents: () => false, deliverVersionOpenEvents: () => {},',
    '  runColdStartLaunchAction: () => {}, registerPackagedOsIntegrations: () => {},',
    '});',
    'if (gate.canRunPrimaryLifecycle) void app.whenReady().then(() => {',
    '  record("window");',
    '  process.stdout.write("WINDOW\\n");',
    '  if (!oldWindow) return app.exit(0);',
    '  fs.watch(path.dirname(closeFile), () => { if (fs.existsSync(closeFile)) app.exit(0); });',
    '});',
  ].join('\n'));
  const env: NodeJS.ProcessEnv = { ...process.env, CINDY_TEST_INPUT: JSON.stringify({ input, resultFile, closeFile }) };
  delete env.ELECTRON_RUN_AS_NODE;
  const results = () => fs.readFileSync(resultFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const names = () => fs.readdirSync(parent);

  const opened = Promise.withResolvers<void>();
  const old = runElectronAsync(electronBinary, buildElectronArgs(appDir), { ...env, CINDY_TEST_ROLE: 'old' }, 45_000,
    line => { if (line === 'WINDOW') opened.resolve(); });
  old.then(run => opened.reject(new Error(`Old window exited with ${run.status}: ${run.stderr}`)), opened.reject);
  await opened.promise;
  const blocked = await runElectronAsync(electronBinary, buildElectronArgs(appDir), env);
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.deepEqual(results(), [
    { outcome: 'window', oldWindow: true, relaunched: false, root: previous, saved: 'saved' },
    { outcome: 'rejected', oldWindow: false, relaunched: false, root: previous, saved: 'saved' },
  ]);
  assert.deepEqual(names(), [path.basename(previous)]);
  fs.writeFileSync(closeFile, '');
  assert.equal((await old).status, 0);

  const watcher = fs.watch(root);
  cleanup.after(() => watcher.close());
  const renamed = await runElectronAsync(electronBinary, buildElectronArgs(appDir), env);
  assert.equal(renamed.status, 0, renamed.stderr);
  while (results().length < 3) await once(watcher, 'change', { signal: AbortSignal.timeout(20_000) });
  assert.deepEqual(results()[2], { outcome: 'window', oldWindow: false, relaunched: true, root: stable.root, saved: 'saved' });
  assert.deepEqual(names(), [path.basename(stable.root)]);
});
