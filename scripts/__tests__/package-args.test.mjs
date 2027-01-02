import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  MANAGED_HOST_UNVERIFIED,
  PLATFORM_ARCHS,
  VERSIONLESS_VERSION,
  assertPageManualCommitted,
  assertPublishable,
  buildBuildInfo,
  readManagedHost,
  createWindowsHotfixZip,
  debianArch,
  extractWindowsHotfixZip,
  managedHostStartupSupported,
  pageManualBuildInfo,
  parsePackageArgs,
  packageNodeOptions,
  resolveWindowsSystemTar,
  shouldRunStartupInPackageDesktop,
  signedBuildInfo,
  startupHostSupport,
  startupPayload,
  startupSubject,
  startupVerifiedBuildInfo,
} from '../../apps/desktop/scripts/ci/package-lib.mjs';
import { linuxStartupCommand, startupEnv } from '../../apps/desktop/scripts/ci/startup-host.mjs';

test('package Node options add headroom and preserve explicit limits and unrelated options', () => {
  const clean = { NODE_OPTIONS: '--trace-warnings' };
  assert.equal(packageNodeOptions({}), '--max-old-space-size=8192');
  assert.equal(packageNodeOptions({ NODE_OPTIONS: '  ' }), '--max-old-space-size=8192');
  assert.equal(packageNodeOptions(clean), '--trace-warnings --max-old-space-size=8192');
  assert.equal(clean.NODE_OPTIONS, '--trace-warnings');
  for (const value of [
    '--max-old-space-size=4096',
    '--max_old_space_size=6144',
    '--max-old-space-size 12288',
    '"--max-old-space-size=4096"',
    '"--max-old-space-size" 4096',
    '--trace-warnings --max-old-space-size="4096"',
  ]) {
    assert.equal(packageNodeOptions({ NODE_OPTIONS: value }), value);
  }
  const preload = '--require "./preload --max-old-space-size=4096.cjs"';
  assert.equal(packageNodeOptions({ NODE_OPTIONS: preload }), preload + ' --max-old-space-size=8192');
});

test('Desktop package and build launch Node with the expected heap, arguments and exit status', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-forge-heap-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const desktop = path.join(temp, 'apps', 'desktop with spaces');
  fs.mkdirSync(path.join(temp, 'scripts/shared'), { recursive: true });
  fs.copyFileSync(new URL('../shared/local-work-budget.mjs', import.meta.url), path.join(temp, 'scripts/shared/local-work-budget.mjs'));
  for (const rel of ['scripts/forge-cli.mjs', 'scripts/ci/package-lib.mjs']) {
    const dest = path.join(desktop, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(new URL('../../apps/desktop/' + rel, import.meta.url), dest);
  }
  const fakeCli = path.join(desktop, 'node_modules', '@electron-forge', 'cli', 'dist', 'electron-forge.js');
  fs.mkdirSync(path.dirname(fakeCli), { recursive: true });
  fs.writeFileSync(fakeCli, [
    'console.log(JSON.stringify({',
    '  heap: require("node:v8").getHeapStatistics().heap_size_limit,',
    '  options: process.env.NODE_OPTIONS,',
    '  argv: process.argv.slice(2),',
    '  cwd: process.cwd(),',
    '  inherited: process.env.FORGE_HEAP_TEST_ENV,',
    '}));',
    'if (process.argv.includes("--fixture-fail")) process.exitCode = 7;',
  ].join('\n'));
  const desktopPackageJson = JSON.parse(fs.readFileSync(
    new URL('../../apps/desktop/package.json', import.meta.url),
    'utf8',
  ));
  const run = (script, nodeOptions, args = []) => {
    const [runtime, ...command] = desktopPackageJson.scripts[script].split(' ');
    assert.equal(runtime, 'node');
    return spawnSync(process.execPath, [...command, ...args], {
      cwd: desktop,
      env: { ...process.env, NODE_OPTIONS: nodeOptions, FORGE_HEAP_TEST_ENV: 'kept' },
      encoding: 'utf8',
    });
  };
  for (const [script, command] of [['package', 'package'], ['build', 'make']]) {
    for (const [options, limitMiB] of [['--trace-warnings', 8192], ['"--max-old-space-size=4096"', 4096]]) {
      const args = ['--arch', 'x64', '--out', 'path with spaces & symbols'];
      const result = run(script, options, args);
      assert.equal(result.status, 0, result.stderr);
      const child = JSON.parse(result.stdout);
      assert.ok(child.heap >= limitMiB * 1024 * 1024 && child.heap < (limitMiB + 1024) * 1024 * 1024);
      assert.equal(child.options, limitMiB === 8192 ? options + ' --max-old-space-size=8192' : options);
      assert.deepEqual(child.argv, [command, ...args]);
      assert.equal(fs.realpathSync(child.cwd), fs.realpathSync(desktop));
      assert.equal(child.inherited, 'kept');
    }
  }
  const failed = run('build', '', ['--fixture-fail']);
  assert.equal(failed.status, 7, failed.stderr);
});

test('Desktop 默认版本与 versionless 打包哨兵一致', () => {
  const desktopPackageJson = JSON.parse(fs.readFileSync(
    new URL('../../apps/desktop/package.json', import.meta.url),
    'utf8',
  ));
  assert.equal(desktopPackageJson.version, VERSIONLESS_VERSION);
});

test('PLATFORM_ARCHS: linux、win32 与 darwin 均支持 x64 与 arm64', () => {
  assert.deepEqual([...PLATFORM_ARCHS.linux].sort(), ['arm64', 'x64']);
  assert.deepEqual([...PLATFORM_ARCHS.win32].sort(), ['arm64', 'x64']);
  assert.deepEqual([...PLATFORM_ARCHS.darwin].sort(), ['arm64', 'x64']);
});

test('parsePackageArgs: 版本无关本地包默认 global', () => {
  const out = parsePackageArgs([], { platform: 'linux', arch: 'x64' });
  assert.equal(out.region, 'global');
  assert.equal(out.versionSpec, null);
});

test('parsePackageArgs: 版本化打包必须显式指定 region', () => {
  assert.throws(
    () => parsePackageArgs(['--version', '1.2.3'], {
      platform: 'linux',
      arch: 'x64',
    }),
    /必须显式传 --region/,
  );
  assert.equal(
    parsePackageArgs(['--version', '1.2.3', '--region', 'global'], {
      platform: 'linux',
      arch: 'x64',
    }).region,
    'global',
  );
  assert.equal(
    parsePackageArgs(['--version', '1.2.3', '--region', 'cn'], {
      platform: 'linux',
      arch: 'x64',
    }).region,
    'cn',
  );
});

test('有版本打包缺省用已评审的 pin,并写进 build-info', () => {
  const host = { platform: 'linux', arch: 'x64' };
  assert.equal(parsePackageArgs(['--version', '1.2.3', '--region', 'global'], host).vendors, 'pinned');
  assert.equal(parsePackageArgs([], host).vendors, null);
  assert.equal(parsePackageArgs(['--version', 'patch', '--region', 'cn', '--vendors', 'pinned'], host).vendors, 'pinned');
  assert.equal(parsePackageArgs(['--vendors', 'latest'], host).vendors, 'latest');
  assert.equal(
    parsePackageArgs(['--version', '1.2.3', '--region', 'global', '--vendors', 'out/build-info.json'], host).vendors,
    'out/build-info.json',
  );
  assert.throws(() => parsePackageArgs(['--vendors'], host), /--vendors 需要一个值/);

  const base = { version: '1.2.3', versionless: false, region: 'global', platform: 'linux', arch: 'x64', files: [], signing: {} };
  const vendors = { mode: 'latest', changes: [], gate: [], components: { claude: { version: '2.1.321' } } };
  assert.deepEqual(buildBuildInfo({ ...base, vendors }).vendors, vendors);
  assert.equal(buildBuildInfo(base).vendors, null);
  assert.equal(buildBuildInfo({ ...base, managedHost: true }).managedHostSwitch, 'off');
  assert.equal(buildBuildInfo({ ...base, managedHost: true, managedHostSwitch: 'stop' }).managedHostSwitch, 'stop');
  assert.equal(buildBuildInfo(base).managedHostSwitch, null);
});

test('--stage build 只用于 macOS 有版本打包,签名机按 pending build-info 改写', () => {
  const mac = { platform: 'darwin', arch: 'arm64' };
  const versioned = ['--version', '1.2.3', '--region', 'global'];
  assert.equal(parsePackageArgs([...versioned, '--stage', 'build'], mac).stage, 'build');
  assert.equal(parsePackageArgs(versioned, mac).stage, null);
  assert.throws(() => parsePackageArgs([...versioned, '--stage', 'sign'], mac), /只支持 build/);
  assert.throws(() => parsePackageArgs(['--stage', 'build'], mac), /有版本打包/);
  assert.throws(() => parsePackageArgs([...versioned, '--stage', 'build', '--no-sign'], mac), /--no-sign/);
  assert.throws(() => parsePackageArgs([...versioned, '--stage', 'build'], { platform: 'win32', arch: 'x64' }), /CINDY_WIN_SIGN_CMD/);

  const unsigned = { role: 'unsigned-app', name: 'cindy-1.2.3-arm64-unsigned.zip', sha256: 'a'.repeat(64), size: 1 };
  const vendors = { mode: 'latest', components: { claude: { version: '2.1.321' } } };
  const pending = buildBuildInfo({ version: '1.2.3', versionless: false, region: 'global', platform: 'darwin', arch: 'arm64', files: [unsigned], signing: { mode: 'pending', webAuthnAppleTeamId: 'ABCDE12345' }, vendors });
  const files = [{ role: 'installer', name: 'cindy-1.2.3-arm64.dmg', sha256: 'b'.repeat(64), size: 2 }];
  const signed = signedBuildInfo(pending, { files, teamId: 'ABCDE12345' });
  assert.deepEqual(signed.files, []);
  assert.deepEqual(signed.unverifiedFiles, files);
  assert.deepEqual(signed.startup, { status: 'pending' });
  assert.equal(signed.signing.mode, 'developer-id+notarized');
  assert.deepEqual(signed.signing.signedFrom, unsigned);
  assert.deepEqual(signed.vendors, vendors);
  assert.equal(signed.version, '1.2.3');
  const injected = signedBuildInfo({ ...pending, scripts: { 'release:sign': 'id' } }, { files, teamId: 'ABCDE12345' });
  assert.equal('scripts' in injected, false);
  assert.deepEqual(Object.keys(injected).sort(), Object.keys(signed).sort());
  assert.throws(() => signedBuildInfo(pending, { files, teamId: 'ZZZZZ99999' }), /Team ID/);
  assert.throws(() => signedBuildInfo(signed, { files, teamId: 'ABCDE12345' }), /pending/);
  for (const bad of [
    { arch: 'arm64$(touch /tmp/pwned)' },
    { version: '1.2.3"; id; "' },
    { region: '../global' },
    { files: [{ ...unsigned, name: '../../cindy-1.2.3-arm64-unsigned.zip' }] },
    { signing: { mode: 'pending', webAuthnAppleTeamId: 'X$(id)' } },
  ]) {
    assert.throws(() => signedBuildInfo({ ...pending, ...bad }, { files, teamId: 'ABCDE12345' }), /非法|只记录一个未签名包/, JSON.stringify(bad));
  }
  const noTeam = { ...pending, signing: { mode: 'pending', webAuthnAppleTeamId: null } };
  assert.equal(signedBuildInfo(noTeam, { files, teamId: 'ZZZZZ99999' }).signing.mode, 'developer-id+notarized');
});

test('parsePackageArgs: linux 显式 --arch 指向宿主架构时放行', () => {
  for (const arch of ['x64', 'arm64']) {
    const out = parsePackageArgs(['--platform', 'linux', '--arch', arch], {
      platform: 'linux',
      arch,
    });
    assert.equal(out.platform, 'linux');
    assert.deepEqual(out.archs, [arch]);
  }
});

test('parsePackageArgs: linux 拒绝跨架构打包(两个方向)', () => {
  assert.throws(
    () => parsePackageArgs(['--platform', 'linux', '--arch', 'arm64'], {
      platform: 'linux',
      arch: 'x64',
    }),
    /linux 不支持交叉打包\(当前 x64,目标 arm64\)/,
  );
  assert.throws(
    () => parsePackageArgs(['--platform', 'linux', '--arch', 'x64'], {
      platform: 'linux',
      arch: 'arm64',
    }),
    /linux 不支持交叉打包\(当前 arm64,目标 x64\)/,
  );
});

test('parsePackageArgs: darwin 仍允许显式跨架构', () => {
  assert.deepEqual(
    parsePackageArgs(['--platform', 'darwin', '--arch', 'x64'], {
      platform: 'darwin',
      arch: 'arm64',
    }).archs,
    ['x64'],
  );
});

test('parsePackageArgs: linux 缺省取宿主 arch，不连打双架构', () => {
  assert.deepEqual(
    parsePackageArgs([], { platform: 'linux', arch: 'arm64' }).archs,
    ['arm64'],
  );
  assert.deepEqual(
    parsePackageArgs([], { platform: 'linux', arch: 'x64' }).archs,
    ['x64'],
  );
  assert.deepEqual(
    parsePackageArgs([], { platform: 'darwin', arch: 'arm64' }).archs.sort(),
    ['arm64', 'x64'],
  );
});

test('parsePackageArgs: win32 显式 --arch 指向宿主架构时放行，跨架构被拒绝', () => {
  for (const arch of ['x64', 'arm64']) {
    const out = parsePackageArgs(['--platform', 'win32', '--arch', arch], {
      platform: 'win32',
      arch,
    });
    assert.equal(out.platform, 'win32');
    assert.deepEqual(out.archs, [arch]);
    assert.deepEqual(
      parsePackageArgs([], { platform: 'win32', arch }).archs,
      [arch],
    );
  }
  assert.throws(
    () => parsePackageArgs(['--platform', 'win32', '--arch', 'arm64'], {
      platform: 'win32',
      arch: 'x64',
    }),
    /win32 不支持交叉打包\(当前 x64,目标 arm64\)/,
  );
  assert.throws(
    () => parsePackageArgs(['--platform', 'win32', '--arch', 'x64'], {
      platform: 'win32',
      arch: 'arm64',
    }),
    /win32 不支持交叉打包\(当前 arm64,目标 x64\)/,
  );
});

test('parsePackageArgs: 拒绝 linux 与 win32 不支持的 arch', () => {
  assert.throws(
    () => parsePackageArgs(['--platform', 'linux', '--arch', 'ia32']),
    /不支持 arch: ia32/,
  );
  assert.throws(
    () => parsePackageArgs([], { platform: 'linux', arch: 'armv7l' }),
    /不支持 arch: armv7l/,
  );
  assert.throws(
    () => parsePackageArgs(['--platform', 'win32', '--arch', 'ia32'], { platform: 'win32', arch: 'ia32' }),
    /不支持 arch: ia32/,
  );
  assert.throws(
    () => parsePackageArgs([], { platform: 'win32', arch: 'ia32' }),
    /不支持 arch: ia32/,
  );
});

test('resolveWindowsSystemTar 优先解析 System32 tar.exe，缺失时返回 null', () => {
  assert.equal(
    resolveWindowsSystemTar({ SystemRoot: 'D:\\WINNT' }, (p) => p === 'D:\\WINNT\\System32\\tar.exe'),
    'D:\\WINNT\\System32\\tar.exe',
  );
  assert.equal(
    resolveWindowsSystemTar({ systemroot: 'E:\\Win' }, (p) => p === 'E:\\Win\\System32\\tar.exe'),
    'E:\\Win\\System32\\tar.exe',
  );
  assert.equal(
    resolveWindowsSystemTar({}, (p) => p === 'C:\\Windows\\System32\\tar.exe'),
    'C:\\Windows\\System32\\tar.exe',
  );
  assert.equal(
    resolveWindowsSystemTar({ SystemRoot: 'C:\\Windows' }, () => false),
    null,
  );
});

test('createWindowsHotfixZip 优先使用原生 System32 tar.exe，失败或缺失时清理并回退 PowerShell', () => {
  const calls = [];
  const removed = [];
  const warnings = [];

  const tarResult = createWindowsHotfixZip({
    packagedDir: "C:\\Cindy's Out\\Cindy-win32-arm64",
    hotfixZipPath: "C:\\Cindy's Out\\cindy-1.0.0-hotfix.zip",
    env: { SystemRoot: 'C:\\Windows' },
    existsSync: (p) => p === 'C:\\Windows\\System32\\tar.exe',
    readdirSync: () => ['resources', 'Cindy.exe', '-extra.txt'],
    rmSync: (p) => removed.push(p),
    execFileSyncImpl: (cmd, args, opts) => calls.push({ cmd, args, opts }),
    warn: (msg) => warnings.push(msg),
  });
  assert.deepEqual(tarResult, { method: 'tar', executable: 'C:\\Windows\\System32\\tar.exe' });
  assert.equal(warnings.length, 0);
  assert.deepEqual(removed, ["C:\\Cindy's Out\\cindy-1.0.0-hotfix.zip"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'C:\\Windows\\System32\\tar.exe');
  assert.deepEqual(calls[0].args, [
    '-a',
    '-cf',
    "C:\\Cindy's Out\\cindy-1.0.0-hotfix.zip",
    '-C',
    "C:\\Cindy's Out\\Cindy-win32-arm64",
    '--',
    '-extra.txt',
    'Cindy.exe',
    'resources',
  ]);

  calls.length = 0;
  removed.length = 0;
  warnings.length = 0;
  const fallbackOnError = createWindowsHotfixZip({
    packagedDir: "C:\\Cindy's Out\\Cindy-win32-arm64",
    hotfixZipPath: "C:\\Cindy's Out\\cindy-1.0.0-hotfix.zip",
    env: { SystemRoot: 'C:\\Windows' },
    existsSync: () => true,
    readdirSync: () => ['Cindy.exe'],
    rmSync: (p) => removed.push(p),
    execFileSyncImpl: (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd.endsWith('tar.exe')) throw new Error('tar exit 1');
    },
    warn: (msg) => warnings.push(msg),
  });
  assert.deepEqual(fallbackOnError, { method: 'powershell', executable: 'powershell' });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /falling back to PowerShell Compress-Archive/);
  assert.equal(removed.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].cmd, 'powershell');
  assert.match(calls[1].args[2], /C:\\Cindy''s Out\\Cindy-win32-arm64\\\*/);
  assert.match(calls[1].args[2], /C:\\Cindy''s Out\\cindy-1\.0\.0-hotfix\.zip/);

  calls.length = 0;
  const fallbackWhenAbsent = createWindowsHotfixZip({
    packagedDir: 'C:\\out\\Cindy-win32-arm64',
    hotfixZipPath: 'C:\\out\\hotfix.zip',
    env: { SystemRoot: 'C:\\Windows' },
    existsSync: () => false,
    readdirSync: () => ['Cindy.exe'],
    rmSync: () => {},
    execFileSyncImpl: (cmd, args) => calls.push({ cmd, args }),
    warn: () => {},
  });
  assert.deepEqual(fallbackWhenAbsent, { method: 'powershell', executable: 'powershell' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'powershell');

  assert.throws(
    () =>
      createWindowsHotfixZip({
        packagedDir: 'C:\\out\\empty',
        hotfixZipPath: 'C:\\out\\hotfix.zip',
        readdirSync: () => [],
      }),
    /packaged directory is empty/,
  );
});

test('extractWindowsHotfixZip 与制作端一致：优先 System32 tar.exe，失败或缺失时回退 PowerShell', () => {
  const extract = (overrides) => {
    const calls = [];
    const warnings = [];
    const result = extractWindowsHotfixZip({
      zipPath: "C:\\Cindy's Out\\hotfix.zip",
      destination: "C:\\Temp\\it's here",
      env: { SystemRoot: 'C:\\Windows' },
      existsSync: () => true,
      execFileSyncImpl: (cmd, args) => {
        calls.push({ cmd, args });
        if (overrides.tarFails && cmd.endsWith('tar.exe')) throw new Error('tar exit 1');
      },
      warn: (message) => warnings.push(message),
      ...overrides,
    });
    return { result, calls, warnings };
  };

  const native = extract({});
  assert.deepEqual(native.result, { method: 'tar', executable: 'C:\\Windows\\System32\\tar.exe' });
  assert.deepEqual(native.calls.map((call) => call.args), [['-xf', "C:\\Cindy's Out\\hotfix.zip", '-C', "C:\\Temp\\it's here"]]);

  const failed = extract({ tarFails: true });
  assert.equal(failed.result.method, 'powershell');
  assert.match(failed.warnings[0], /falling back to PowerShell Expand-Archive/);

  const absent = extract({ existsSync: () => false });
  assert.deepEqual(absent.calls.map((call) => call.cmd), ['powershell']);
  assert.match(absent.calls[0].args[2], /-LiteralPath 'C:\\Cindy''s Out\\hotfix\.zip' -DestinationPath 'C:\\Temp\\it''s here' -Force/);
});

test('createWindowsHotfixZip 在 Windows 上用系统 tar.exe 生成无 ./ 前缀的标准 ZIP', { skip: process.platform !== 'win32' }, (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-hotfix-zip-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const packagedDir = path.join(temp, 'Cindy-win32-arm64');
  const hotfixZipPath = path.join(temp, 'cindy-1.0.0-hotfix.zip');
  fs.mkdirSync(path.join(packagedDir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(packagedDir, 'Cindy.exe'), 'exe-bytes');
  fs.writeFileSync(path.join(packagedDir, '-dash.txt'), 'dash-bytes');
  fs.writeFileSync(path.join(packagedDir, 'resources', 'app.json'), '{"ok":true}');

  const result = createWindowsHotfixZip({ packagedDir, hotfixZipPath });
  assert.equal(result.method, 'tar');
  assert.ok(fs.existsSync(hotfixZipPath));

  const listed = spawnSync(result.executable, ['-tf', hotfixZipPath], { encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  const files = listed.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.replace(/\\/g, '/'))
    .filter((line) => line && !line.endsWith('/'))
    .sort();
  assert.deepEqual(files, ['-dash.txt', 'Cindy.exe', 'resources/app.json']);
});

test('debianArch: deb 架构名与 maker-deb 一致', () => {
  assert.equal(debianArch('x64'), 'amd64');
  assert.equal(debianArch('arm64'), 'arm64');
  assert.equal(debianArch('ia32'), 'i386');
  assert.equal(debianArch('armv7l'), 'armhf');
  assert.equal(debianArch('arm'), 'armel');
});

test('build-info 记录安装包内手册,打包拒绝未提交的手册', () => {
  const bytes = new TextEncoder().encode('# manual\n');
  const manual = pageManualBuildInfo(bytes);
  assert.deepEqual(manual, {
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
  });
  assert.equal(pageManualBuildInfo(null), null);
  const base = { version: '1.2.3', region: 'global', platform: 'darwin', arch: 'arm64', files: [], signing: {} };
  assert.deepEqual(buildBuildInfo({ ...base, versionless: false, mcpAppsManual: manual }).mcpAppsManual, manual);
  assert.equal(buildBuildInfo({ ...base, versionless: false, mcpAppsManual: null }).mcpAppsManual, null);
  assert.equal(buildBuildInfo({ ...base, versionless: true, mcpAppsManual: manual }).mcpAppsManual, null);

  const manualPath = 'apps/desktop/resources/system-skills/x/PAGE-GENERATION.md';
  assert.doesNotThrow(() => assertPageManualCommitted({ porcelain: '', versionless: false, manualPath }));
  assert.throws(() => assertPageManualCommitted({ porcelain: ' M x/PAGE-GENERATION.md\n', versionless: false, manualPath }), /未提交改动/);
  assert.doesNotThrow(() => assertPageManualCommitted({ porcelain: ' M x/PAGE-GENERATION.md\n', versionless: true, manualPath }));
});

test('正式版本不能跳过启动检查,报错写明怎么改;本地无版本包和 CI 功能包不受影响', () => {
  const host = { platform: 'darwin', arch: 'arm64' };
  for (const region of ['cn', 'global', 'dev']) {
    for (const extra of [[], ['--no-sign'], ['--allow-unsigned'], ['--stage', 'build']]) {
      assert.throws(
        () => parsePackageArgs(['--version', '1.2.3', '--region', region, '--skip-smoke', ...extra], host),
        (error) => /去掉 --skip-smoke/.test(error.message) && /install-rosetta/.test(error.message) && /apt-get install -y xvfb/.test(error.message),
      );
    }
  }
  assert.throws(() => parsePackageArgs(['--version', 'patch', '--region', 'cn', '--skip-smoke'], host), /去掉 --skip-smoke/);
  assert.equal(parsePackageArgs(['--skip-smoke'], host).skipSmoke, true);
  assert.equal(parsePackageArgs(['--version', '1.2.3', '--region', 'global'], host).skipSmoke, false);
  assert.equal(parsePackageArgs(['--version', '1.2.3', '--region', 'global', '--arch', 'arm64', '--skip-smoke', '--no-sign', '--ci-artifact'], host).ciArtifact, true);
});

test('只有真正能启动目标包的机器才算数,不能启动时说明换什么机器或装什么', () => {
  const host = (platform, arch, extra = {}) => ({ platform, arch, rosetta: false, missingTools: [], fixedAppData: false, ...extra });
  const support = (target, on) => startupHostSupport({ platform: target.split('-')[0], arch: target.split('-')[1] }, on);
  for (const key of ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64']) {
    assert.deepEqual(support(key, host(...key.split('-'))), { ok: true, translated: false }, key);
  }
  assert.deepEqual(support('darwin-x64', host('darwin', 'arm64', { rosetta: true })), { ok: true, translated: true });
  assert.match(support('win32-x64', host('win32', 'x64', { fixedAppData: true })).reason, /重定向.*真实的 Cindy 数据/);
  assert.match(support('darwin-x64', host('darwin', 'arm64')).reason, /install-rosetta.*Intel Mac/);
  assert.match(support('darwin-arm64', host('darwin', 'x64', { rosetta: true })).reason, /换到 arm64 机器/);
  assert.match(support('linux-x64', host('linux', 'x64', { missingTools: ['xvfb-run'] })).reason, /缺少 xvfb-run.*apt-get install -y xvfb/);
  assert.match(support('win32-x64', host('darwin', 'arm64')).reason, /换到 win32 机器/);
});

test('正式包启动通过前没有可发布文件,通过后文件被替换也不能发布', () => {
  const files = [
    { role: 'installer', name: 'cindy-1.2.3-Setup.exe', sha256: 'a'.repeat(64), size: 1 },
    { role: 'hotfix', name: 'cindy-1.2.3-hotfix.zip', sha256: 'b'.repeat(64), size: 2 },
  ];
  const context = { version: '1.2.3', versionless: false, region: 'cn', platform: 'win32', arch: 'x64', files, signing: { installerSigned: true } };
  const pending = buildBuildInfo({ ...context, awaitingStartup: true });
  const onDisk = (name) => files.find((file) => file.name === name);
  assert.deepEqual(pending.files, []);
  assert.deepEqual(pending.unverifiedFiles, files);
  assert.throws(() => assertPublishable(pending, onDisk), /还没通过启动检查/);
  assert.equal(startupPayload(startupSubject(pending)).name, 'cindy-1.2.3-hotfix.zip');

  const passed = startupVerifiedBuildInfo(pending, { checkedAt: 'now', host: 'win32-x64', firstLaunchMs: 1, relaunchMs: 2 });
  assert.deepEqual(passed.files, files);
  assert.deepEqual(passed.unverifiedFiles, []);
  assert.equal(passed.startup.status, 'passed');
  assertPublishable(passed, onDisk);
  assert.throws(() => assertPublishable(passed, (name) => ({ ...onDisk(name), sha256: 'c'.repeat(64) })), /不一致/);
  const swapped = files.map((file) => ({ ...file, sha256: 'c'.repeat(64) }));
  assert.throws(() => assertPublishable({ ...passed, files: swapped }, (name) => swapped.find((file) => file.name === name)), /不一致/);
  assert.throws(() => startupVerifiedBuildInfo(passed, {}), /已经通过/);

  for (const [bad, reason] of [
    [buildBuildInfo(context), /没有启动检查状态/],
    [{ ...pending, startup: { status: 'passed' } }, /不符/],
    [{ ...pending, files }, /不符/],
    [{ ...pending, region: '../cn' }, /region 非法/],
    [{ ...pending, arch: 'x64;id' }, /平台非法/],
    [{ ...pending, purpose: 'ci-functional' }, /只有正式版本/],
    [{ ...pending, signing: { mode: 'pending' } }, /先在签名机/],
    [{ ...pending, unverifiedFiles: [{ ...files[0], name: '../evil.exe' }] }, /文件记录非法/],
  ]) assert.throws(() => assertPublishable(bad, onDisk), reason);
});

test('分机签名后仍要在另一台机器启动,签名结果不能直接发布', () => {
  const unsigned = { role: 'unsigned-app', name: 'cindy-1.2.3-x64-unsigned.zip', sha256: 'a'.repeat(64), size: 1 };
  const files = [{ role: 'installer', name: 'cindy-1.2.3-x64.dmg', sha256: 'b'.repeat(64), size: 2 }];
  const built = buildBuildInfo({ version: '1.2.3', versionless: false, region: 'global', platform: 'darwin', arch: 'x64', files: [unsigned], signing: { mode: 'pending', webAuthnAppleTeamId: null } });
  const signed = signedBuildInfo({ ...built, startup: { status: 'passed' } }, { files, teamId: 'ABCDE12345' });
  assert.throws(() => assertPublishable(signed, () => files[0]), /还没通过启动检查/);
  assert.equal(startupPayload(startupSubject(signed)).name, 'cindy-1.2.3-x64.dmg');
  assertPublishable(startupVerifiedBuildInfo(signed, {}), () => files[0]);
});

test('Linux 用虚拟显示启动,并由 timeout 结束整组进程', () => {
  const command = linuxStartupCommand(['node', 'check'], 330, true);
  assert.deepEqual(command.slice(0, 3), ['timeout', '--signal=KILL', '330']);
  assert.ok(command.indexOf('dbus-run-session') < command.indexOf('xvfb-run') && command.indexOf('xvfb-run') < command.indexOf('node'));
  assert.equal(command.includes('--disable-sandbox'), false);
  assert.equal(linuxStartupCommand(['node', 'check'], 330, false).at(-1), '--disable-sandbox');
});

test('启动检查的环境不指向打包机真实的用户目录，也不带发布凭证', () => {
  const home = path.join(os.tmpdir(), 'isolated-home');
  const inherited = {
    PATH: '/bin', HOME: home, XDG_RUNTIME_DIR: '/run/user/1', XDG_CONFIG_HOME: '/real/.config', XDG_DATA_HOME: '/real/share',
    APPDATA: '/real/Roaming', LOCALAPPDATA: '/real/Local', APPLE_APP_PASSWORD: 'x', CINDY_WIN_SIGN_CMD: 'x', XDT_USER_DATA_DIR: '/real',
  };
  const kept = { PATH: '/bin', HOME: home, XDG_RUNTIME_DIR: '/run/user/1' };
  const { APPDATA, LOCALAPPDATA } = inherited;
  assert.deepEqual(startupEnv(inherited, { home, platform: 'darwin' }), { ...kept, APPDATA, LOCALAPPDATA, CFFIXED_USER_HOME: home });
  assert.deepEqual(startupEnv(inherited, { home, platform: 'linux', disableSandbox: true }), {
    ...kept, APPDATA, LOCALAPPDATA, ELECTRON_DISABLE_SANDBOX: '1',
  });
  assert.deepEqual(startupEnv(inherited, { home, platform: 'win32' }), {
    ...kept, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  });
});

test('带 Host 启动检查仅对 macOS 放行，普通包与 Windows/Linux 带 Host 判定不变', () => {
  assert.equal(managedHostStartupSupported('darwin'), true);
  assert.equal(managedHostStartupSupported('win32'), false);
  assert.equal(managedHostStartupSupported('linux'), false);
  assert.match(MANAGED_HOST_UNVERIFIED, /仅 macOS 支持/);

  for (const platform of ['darwin', 'win32', 'linux']) {
    assert.deepEqual(
      shouldRunStartupInPackageDesktop({ versionSpec: '1.2.3', ciArtifact: false, stage: null, managedHost: undefined, platform }),
      { mustStart: true, managedHostUnverified: false, startsHere: true },
      `ordinary ${platform}`,
    );
    assert.deepEqual(
      shouldRunStartupInPackageDesktop({ versionSpec: null, ciArtifact: false, stage: null, managedHost: undefined, platform }),
      { mustStart: false, managedHostUnverified: false, startsHere: false },
      `versionless ${platform}`,
    );
  }
  assert.deepEqual(
    shouldRunStartupInPackageDesktop({ versionSpec: '1.2.3', ciArtifact: false, stage: null, managedHost: '/tmp/host', platform: 'darwin' }),
    { mustStart: true, managedHostUnverified: false, startsHere: true },
  );
  assert.deepEqual(
    shouldRunStartupInPackageDesktop({ versionSpec: '1.2.3', ciArtifact: false, stage: 'build', managedHost: '/tmp/host', platform: 'darwin' }),
    { mustStart: false, managedHostUnverified: false, startsHere: false },
  );
  for (const platform of ['win32', 'linux']) {
    assert.deepEqual(
      shouldRunStartupInPackageDesktop({ versionSpec: '1.2.3', ciArtifact: false, stage: null, managedHost: '/tmp/host', platform }),
      { mustStart: true, managedHostUnverified: true, startsHere: false },
      `managedHost ${platform}`,
    );
  }
});

test('build-info 的 managedHost:按打包时是否传 --managed-host 写入,旧包按 false,非布尔报错', () => {
  const base = { version: '1.2.3', versionless: false, region: 'global', platform: 'darwin', arch: 'arm64', files: [], signing: { mode: 'pending', webAuthnAppleTeamId: null } };
  const withHost = parsePackageArgs(['--version', '1.2.3', '--arch', 'arm64', '--region', 'global', '--stage', 'build',
    '--managed-host', '/tmp/host', '--managed-host-key', '/tmp/key', '--managed-host-sha256', 'd'.repeat(64)], { platform: 'darwin', arch: 'arm64' });
  assert.equal(buildBuildInfo({ ...base, managedHost: Boolean(withHost.managedHost) }).managedHost, true);
  assert.equal(buildBuildInfo(base).managedHost, false);
  assert.equal(buildBuildInfo({ ...base, managedHost: 'true' }).managedHost, false);

  assert.equal(readManagedHost({ managedHost: true }), true);
  assert.equal(readManagedHost({ managedHost: false }), false);
  assert.equal(readManagedHost({}), false);
  for (const bad of ['true', 1, 0, null, undefined, {}, []]) {
    assert.throws(() => readManagedHost({ managedHost: bad }), /managedHost 不是布尔值/, JSON.stringify(bad));
  }

  const unsigned = { role: 'unsigned-app', name: 'cindy-1.2.3-arm64-unsigned.zip', sha256: 'a'.repeat(64), size: 1 };
  const files = [{ role: 'installer', name: 'cindy-1.2.3-arm64.dmg', sha256: 'b'.repeat(64), size: 2 }];
  const pending = buildBuildInfo({ ...base, files: [unsigned], managedHost: true });
  assert.equal(signedBuildInfo(pending, { files, teamId: 'ZZZZZ99999' }).managedHost, true);
  const old = { ...pending };
  delete old.managedHost;
  assert.equal(signedBuildInfo(old, { files, teamId: 'ZZZZZ99999' }).managedHost, false);
  assert.throws(() => signedBuildInfo({ ...pending, managedHost: 'yes' }, { files, teamId: 'ZZZZZ99999' }), /managedHost 不是布尔值/);

  const verified = {
    ...buildBuildInfo({ ...base, files, signing: { mode: 'developer-id+notarized' }, awaitingStartup: true, managedHost: true }),
    commitSha: 'c'.repeat(40),
  };
  assert.doesNotThrow(() => startupSubject(verified));
  assert.throws(() => startupSubject({ ...verified, managedHost: 'true' }), /managedHost 不是布尔值/);
});
