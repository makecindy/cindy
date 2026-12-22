import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

const require = createRequire(import.meta.url);
const preloadPath = fileURLToPath(new URL('./patch-electron-packager-unzip.cjs', import.meta.url));
const {
  extractElectronZipWithSystemTar,
  installElectronPackagerUnzipPatch,
  isElectronPackagerUnzipPath,
  resolveWindowsSystemTar,
  shouldPatchElectronPackagerUnzip,
} = require('./patch-electron-packager-unzip.cjs');

function createFakeChild({ code = 0, signal = null, stderr = '', stdout = '', spawnError = null }) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  queueMicrotask(() => {
    if (spawnError) {
      child.emit('error', spawnError);
      return;
    }
    if (stdout) child.stdout.emit('data', Buffer.from(stdout, 'utf8'));
    if (stderr) child.stderr.emit('data', Buffer.from(stderr, 'utf8'));
    child.emit('close', code, signal);
  });
  return child;
}

test('shouldPatchElectronPackagerUnzip enables only on win32 with Node 24 or newer', () => {
  assert.equal(shouldPatchElectronPackagerUnzip('win32', '24.0.0'), true);
  assert.equal(shouldPatchElectronPackagerUnzip('win32', 'v24.1.2'), true);
  assert.equal(shouldPatchElectronPackagerUnzip('win32', '26.15.0'), true);
  assert.equal(shouldPatchElectronPackagerUnzip('win32', '22.14.0'), false);
  assert.equal(shouldPatchElectronPackagerUnzip('win32', '23.11.0'), false);
  assert.equal(shouldPatchElectronPackagerUnzip('darwin', '26.15.0'), false);
  assert.equal(shouldPatchElectronPackagerUnzip('linux', '24.0.0'), false);
  assert.equal(shouldPatchElectronPackagerUnzip('win32', ''), false);
  assert.equal(shouldPatchElectronPackagerUnzip('win32', null), false);
  assert.equal(shouldPatchElectronPackagerUnzip('win32', 'invalid'), false);
});

test('resolveWindowsSystemTar respects SystemRoot, case variants, and existence checks', () => {
  assert.equal(
    resolveWindowsSystemTar({}, (candidate) => candidate === 'C:\\Windows\\System32\\tar.exe'),
    'C:\\Windows\\System32\\tar.exe',
  );
  assert.equal(
    resolveWindowsSystemTar(
      { SystemRoot: 'D:\\WINNT' },
      (candidate) => candidate === 'D:\\WINNT\\System32\\tar.exe',
    ),
    'D:\\WINNT\\System32\\tar.exe',
  );
  assert.equal(
    resolveWindowsSystemTar(
      { SYSTEMROOT: 'E:\\Windows' },
      (candidate) => candidate === 'E:\\Windows\\System32\\tar.exe',
    ),
    'E:\\Windows\\System32\\tar.exe',
  );
  assert.equal(
    resolveWindowsSystemTar(
      { windir: 'F:\\Windows' },
      (candidate) => candidate === 'F:\\Windows\\System32\\tar.exe',
    ),
    'F:\\Windows\\System32\\tar.exe',
  );
  assert.equal(resolveWindowsSystemTar({ SystemRoot: 'C:\\Windows' }, () => false), null);
});

test('isElectronPackagerUnzipPath matches direct and pnpm virtual store paths only', () => {
  assert.equal(
    isElectronPackagerUnzipPath('C:\\repo\\node_modules\\@electron\\packager\\dist\\unzip.js'),
    true,
  );
  assert.equal(
    isElectronPackagerUnzipPath(
      'C:\\repo\\node_modules\\.pnpm\\@electron+packager@18.4.0\\node_modules\\@electron\\packager\\dist\\unzip.js',
    ),
    true,
  );
  assert.equal(
    isElectronPackagerUnzipPath('/repo/node_modules/@electron/packager/dist/unzip'),
    true,
  );
  assert.equal(
    isElectronPackagerUnzipPath('C:\\repo\\node_modules\\other\\dist\\unzip.js'),
    false,
  );
  assert.equal(
    isElectronPackagerUnzipPath('C:\\repo\\node_modules\\@electron\\packager\\dist\\index.js'),
    false,
  );
});

test('extractElectronZipWithSystemTar creates targetDir, runs tar.exe, and surfaces failures', async () => {
  const mkdirCalls = [];
  const spawnCalls = [];
  await extractElectronZipWithSystemTar('C:\\cache\\electron.zip', 'C:\\out\\app', {
    tarExecutable: 'C:\\Windows\\System32\\tar.exe',
    mkdirImpl: async (dir, opts) => {
      mkdirCalls.push([dir, opts]);
    },
    spawnImpl: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      return createFakeChild({ code: 0 });
    },
  });
  assert.deepEqual(mkdirCalls, [['C:\\out\\app', { recursive: true }]]);
  assert.deepEqual(spawnCalls, [
    {
      cmd: 'C:\\Windows\\System32\\tar.exe',
      args: ['-xf', 'C:\\cache\\electron.zip', '-C', 'C:\\out\\app'],
      opts: { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    },
  ]);

  await assert.rejects(
    extractElectronZipWithSystemTar('C:\\cache\\bad.zip', 'C:\\out\\app', {
      tarExecutable: 'C:\\Windows\\System32\\tar.exe',
      mkdirImpl: async () => {},
      spawnImpl: () => createFakeChild({ code: 1, stderr: 'tar: Damaged zip archive\n' }),
    }),
    /\(exit code 1\): tar: Damaged zip archive/,
  );

  await assert.rejects(
    extractElectronZipWithSystemTar('C:\\cache\\sig.zip', 'C:\\out\\app', {
      tarExecutable: 'C:\\Windows\\System32\\tar.exe',
      mkdirImpl: async () => {},
      spawnImpl: () => createFakeChild({ code: null, signal: 'SIGKILL' }),
    }),
    /signal SIGKILL/,
  );

  await assert.rejects(
    extractElectronZipWithSystemTar('C:\\cache\\err.zip', 'C:\\out\\app', {
      tarExecutable: 'C:\\Windows\\System32\\tar.exe',
      mkdirImpl: async () => {},
      spawnImpl: () => createFakeChild({ spawnError: new Error('spawn ENOENT') }),
    }),
    /Failed to spawn .*spawn ENOENT/,
  );

  await assert.rejects(
    extractElectronZipWithSystemTar('C:\\cache\\missing.zip', 'C:\\out\\app', {
      tarExecutable: null,
      mkdirImpl: async () => {},
    }),
    /tar\.exe was not found/,
  );
});

test('installElectronPackagerUnzipPatch skips unsupported runtimes and missing tar.exe', () => {
  const originalLoad = () => ({});
  const moduleApi = { _load: originalLoad, _resolveFilename: () => '', _cache: {} };

  const nonWin = installElectronPackagerUnzipPatch({
    platform: 'linux',
    nodeVersion: '26.15.0',
    moduleApi,
  });
  assert.equal(nonWin.installed, false);
  assert.equal(nonWin.reason, 'unsupported-runtime');
  assert.equal(moduleApi._load, originalLoad);

  const node22 = installElectronPackagerUnzipPatch({
    platform: 'win32',
    nodeVersion: '22.14.0',
    moduleApi,
  });
  assert.equal(node22.installed, false);
  assert.equal(node22.reason, 'unsupported-runtime');
  assert.equal(moduleApi._load, originalLoad);

  const noTar = installElectronPackagerUnzipPatch({
    platform: 'win32',
    nodeVersion: '26.15.0',
    existsSync: () => false,
    moduleApi,
  });
  assert.equal(noTar.installed, false);
  assert.equal(noTar.reason, 'tar-missing');
  assert.equal(moduleApi._load, originalLoad);
});

test('installElectronPackagerUnzipPatch intercepts relative packager unzip loads and restores cleanly', async () => {
  const packagerUnzipPath =
    'C:\\repo\\node_modules\\.pnpm\\@electron+packager@18.4.0\\node_modules\\@electron\\packager\\dist\\unzip.js';
  const unrelatedUnzipPath = 'C:\\repo\\node_modules\\other\\dist\\unzip.js';

  const originalPackagerExtract = async () => 'original-packager';
  const originalUnrelatedExtract = async () => 'original-unrelated';
  const packagerExports = { extractElectronZip: originalPackagerExtract };
  const unrelatedExports = { extractElectronZip: originalUnrelatedExtract };

  const moduleApi = {
    _cache: {},
    _resolveFilename(request, parent) {
      if (request === './unzip' && parent?.filename?.includes('@electron\\packager')) {
        return packagerUnzipPath;
      }
      if (request === './unzip') return unrelatedUnzipPath;
      return request;
    },
    _load(request, parent) {
      if (request === './unzip' && parent?.filename?.includes('@electron\\packager')) {
        return packagerExports;
      }
      if (request === './unzip') return unrelatedExports;
      return {};
    },
  };

  const calls = [];
  const handle = installElectronPackagerUnzipPatch({
    platform: 'win32',
    nodeVersion: '26.15.0',
    env: { SystemRoot: 'C:\\Windows' },
    existsSync: (p) => p === 'C:\\Windows\\System32\\tar.exe',
    moduleApi,
    extractImpl: async (zipPath, targetDir, opts) => {
      calls.push({ zipPath, targetDir, tarExecutable: opts.tarExecutable });
    },
  });

  assert.equal(handle.installed, true);
  assert.equal(handle.reason, 'installed');

  const second = installElectronPackagerUnzipPatch({
    platform: 'win32',
    nodeVersion: '26.15.0',
    env: { SystemRoot: 'C:\\Windows' },
    existsSync: (p) => p === 'C:\\Windows\\System32\\tar.exe',
    moduleApi,
  });
  assert.equal(second.installed, true);
  assert.equal(second.reason, 'already-installed');

  const loadedUnrelated = moduleApi._load('./unzip', { filename: 'C:\\repo\\node_modules\\other\\dist\\index.js' }, false);
  assert.equal(loadedUnrelated.extractElectronZip, originalUnrelatedExtract);

  const loadedPackager = moduleApi._load(
    './unzip',
    { filename: 'C:\\repo\\node_modules\\.pnpm\\@electron+packager@18.4.0\\node_modules\\@electron\\packager\\dist\\packager.js' },
    false,
  );
  assert.notEqual(loadedPackager.extractElectronZip, originalPackagerExtract);

  await loadedPackager.extractElectronZip('C:\\a.zip', 'C:\\target');
  assert.deepEqual(calls, [
    {
      zipPath: 'C:\\a.zip',
      targetDir: 'C:\\target',
      tarExecutable: 'C:\\Windows\\System32\\tar.exe',
    },
  ]);

  handle.restore();
  assert.equal(packagerExports.extractElectronZip, originalPackagerExtract);
});

test.runIf(shouldPatchElectronPackagerUnzip(process.platform, process.versions.node))(
  'preloading via node -r patches real @electron/packager/dist/unzip and extracts multi-file zip',
  () => {
    const tarExe = resolveWindowsSystemTar();
    assert.ok(tarExe, 'Expected System32 tar.exe on Windows');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-packager-unzip-'));
    try {
      const srcDir = path.join(root, 'src');
      const outDir = path.join(root, 'out');
      const zipPath = path.join(root, 'fixture.zip');
      fs.mkdirSync(path.join(srcDir, 'locales'), { recursive: true });
      fs.mkdirSync(path.join(srcDir, 'resources', 'nested'), { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'electron.exe'), 'fake-electron-binary');
      fs.writeFileSync(path.join(srcDir, 'locales', 'en-US.pak'), 'en-us-pak');
      fs.writeFileSync(path.join(srcDir, 'locales', 'zh-CN.pak'), 'zh-cn-pak');
      fs.writeFileSync(path.join(srcDir, 'resources', 'nested', 'meta.json'), '{"ok":true}\n');

      const packed = spawnSync(
        tarExe,
        ['-a', '-cf', zipPath, '-C', srcDir, 'electron.exe', 'locales', 'resources'],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(packed.status, 0, packed.stderr || packed.error?.message);

      const probeScript = path.join(root, 'probe.cjs');
      const desktopPkgPath = fileURLToPath(new URL('../../package.json', import.meta.url));
      fs.writeFileSync(
        probeScript,
        [
          'const path = require("node:path");',
          'const { createRequire } = require("node:module");',
          `const r1 = createRequire(${JSON.stringify(desktopPkgPath)});`,
          'const forgeCli = r1.resolve("@electron-forge/cli/dist/electron-forge.js");',
          'const r2 = createRequire(forgeCli);',
          'const forgeCore = r2.resolve("@electron-forge/core");',
          'const r3 = createRequire(forgeCore);',
          'const packagerEntry = r3.resolve("@electron/packager");',
          'const r4 = createRequire(packagerEntry);',
          'const { extractElectronZip } = r4("./unzip");',
          `extractElectronZip(${JSON.stringify(zipPath)}, ${JSON.stringify(outDir)}).then(() => {`,
          '  console.log("RESOLVED_OK");',
          '}).catch((err) => {',
          '  console.error(err);',
          '  process.exit(1);',
          '});',
        ].join('\n'),
      );

      const run = spawnSync(process.execPath, ['-r', preloadPath, probeScript], {
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(run.status, 0, run.stderr || run.stdout);
      assert.match(run.stdout, /RESOLVED_OK/);
      assert.equal(fs.readFileSync(path.join(outDir, 'electron.exe'), 'utf8'), 'fake-electron-binary');
      assert.equal(fs.readFileSync(path.join(outDir, 'locales', 'en-US.pak'), 'utf8'), 'en-us-pak');
      assert.equal(fs.readFileSync(path.join(outDir, 'locales', 'zh-CN.pak'), 'utf8'), 'zh-cn-pak');
      assert.equal(
        fs.readFileSync(path.join(outDir, 'resources', 'nested', 'meta.json'), 'utf8'),
        '{"ok":true}\n',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test.runIf(shouldPatchElectronPackagerUnzip(process.platform, process.versions.node))(
  'forge-cli.mjs passes -r preload on Windows Node >= 24 when preload script is present',
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-forge-cli-preload-'));
    try {
      const repoDir = path.join(root, 'repo with spaces');
      const desktopDir = path.join(repoDir, 'apps', 'desktop');
      const budgetDest = path.join(repoDir, 'scripts', 'shared', 'local-work-budget.mjs');
      fs.mkdirSync(path.dirname(budgetDest), { recursive: true });
      fs.copyFileSync(new URL('../../../../scripts/shared/local-work-budget.mjs', import.meta.url), budgetDest);
      for (const rel of [
        'scripts/forge-cli.mjs',
        'scripts/ci/package-lib.mjs',
        'scripts/ci/patch-electron-packager-unzip.cjs',
      ]) {
        const dest = path.join(desktopDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(new URL(`../../${rel}`, import.meta.url), dest);
      }

      const fakeUnzip = path.join(
        desktopDir,
        'node_modules',
        '@electron',
        'packager',
        'dist',
        'unzip.js',
      );
      fs.mkdirSync(path.dirname(fakeUnzip), { recursive: true });
      fs.writeFileSync(
        fakeUnzip,
        'exports.extractElectronZip = async function originalFake() { throw new Error("UNPATCHED"); };\n',
      );

      const fakeCli = path.join(
        desktopDir,
        'node_modules',
        '@electron-forge',
        'cli',
        'dist',
        'electron-forge.js',
      );
      fs.mkdirSync(path.dirname(fakeCli), { recursive: true });
      fs.writeFileSync(
        fakeCli,
        [
          'const { extractElectronZip } = require("@electron/packager/dist/unzip");',
          'console.log(JSON.stringify({',
          '  execArgv: process.execArgv,',
          '  argv: process.argv.slice(2),',
          '  fnName: extractElectronZip.name,',
          '}));',
        ].join('\n'),
      );

      const run = spawnSync(process.execPath, ['scripts/forge-cli.mjs', 'make', '--arch', 'arm64'], {
        cwd: desktopDir,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(run.status, 0, run.stderr || run.stdout);
      const info = JSON.parse(run.stdout);
      assert.deepEqual(info.argv, ['make', '--arch', 'arm64']);
      assert.ok(info.execArgv.includes('-r'), `Expected -r in execArgv: ${JSON.stringify(info.execArgv)}`);
      assert.ok(
        info.execArgv.some((arg) => arg.endsWith('patch-electron-packager-unzip.cjs')),
        `Expected preload path in execArgv: ${JSON.stringify(info.execArgv)}`,
      );
      assert.equal(info.fnName, 'extractElectronZip');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
