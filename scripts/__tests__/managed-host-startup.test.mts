import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPackage, extractFile, uncache } from '@electron/asar';
import { build as viteBuild } from 'vite';
import { desktopMain, managedHostBuild, stageManagedHost } from '../../apps/desktop/forge-managed-host.ts';
import {
  assertManagedHostBuildInfoConsistency,
  buildDesktopLaunchArgs,
  buildManagedHostEnv,
  buildStartupCommand,
  hasBundledManagedHost,
  hasStartupPersistenceCookie,
  readVerifiedHostEndpoint,
  requestControlledBundledHostStop,
  resolveBundledHostPaths,
  STARTUP_PERSISTENCE_COOKIE,
  verifyBundledManagedHostPackage,
  verifyHostHealth,
  writeDisabledHardwareAccelerationPolicy,
} from '../../apps/desktop/scripts/ci/managed-host-startup.mts';
import { readPersistedGpuRenderingPolicy } from '../../apps/desktop/src/main/gpuRenderingPolicy.js';
import {
  buildBuildInfo,
  packagedDesktopLayout,
  startupVerifiedBuildInfo,
} from '../../apps/desktop/scripts/ci/package-lib.mjs';
import { checksumPin } from '../../apps/desktop/src/main/releaseHandoverCore.ts';
import { writeChecksums } from '../../apps/host/scripts/host-package-release.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const desktopRoot = path.join(repoRoot, 'apps', 'desktop');
const commit = 'b'.repeat(40);
const version = '1.2.3';

function darwinObserverHeader(arch: 'arm64' | 'x64') {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
  header.writeUInt32LE(2, 12);
  return header;
}

async function compilePinnedEntry(pin: unknown) {
  const entry = path.join(desktopRoot, 'src', 'main', 'index.ts');
  const built = await viteBuild({
    configFile: false,
    envFile: false,
    logLevel: 'silent',
    define: { __CINDY_MANAGED_RELEASE__: JSON.stringify(pin) },
    build: {
      lib: { entry, fileName: () => '[name].js', formats: ['cjs'] },
      minify: true,
      write: false,
      copyPublicDir: false,
      rollupOptions: { external: (id, importer) => !!importer && !id.includes('releaseHandoverCore') },
    },
  });
  assert.ok(Array.isArray(built) && built.length === 1);
  const chunk = built[0].output[0];
  assert.ok(chunk.isEntry && chunk.fileName === 'index.js');
  return chunk.code;
}

async function createDarwinManagedBundleFixture(t: TestContext, arch: 'arm64' | 'x64' = 'arm64') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-managed-startup-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const payloadDir = path.join(dir, 'payload');
  const layout = packagedDesktopLayout('darwin', 'Cindy');
  const resources = path.join(payloadDir, ...layout.resources.split('/'));
  const executable = path.join(payloadDir, ...layout.executable.split('/'));
  const hostSource = path.join(dir, 'signed-host');
  const publicKey = path.join(dir, 'release.pub');
  const pair = generateKeyPairSync('ed25519');
  fs.writeFileSync(publicKey, pair.publicKey.export({ type: 'spki', format: 'pem' }));
  const target = { platform: 'darwin', arch, version, region: 'global' as const };
  const release = { ...target, commit, runId: '456', modules: process.versions.modules };

  for (const p of [resources, path.dirname(executable), path.join(hostSource, 'bin'), path.join(dir, 'app', '.vite', 'build')]) {
    fs.mkdirSync(p, { recursive: true });
  }
  fs.writeFileSync(executable, 'desktop binary fixture', { mode: 0o755 });
  fs.writeFileSync(path.join(resources, 'cindy-source.json'), JSON.stringify({ sourceCommit: commit }));
  fs.writeFileSync(path.join(hostSource, 'bin', 'node'), 'node fixture', { mode: 0o755 });
  fs.writeFileSync(path.join(hostSource, 'bin', 'host.mjs'), 'throw new Error("fixture must not run")');
  fs.writeFileSync(path.join(hostSource, 'release.json'), JSON.stringify(release));
  const observer = path.join(hostSource, 'resources', 'native', 'cindy-tree-observer');
  fs.mkdirSync(path.dirname(observer), { recursive: true });
  fs.writeFileSync(observer, darwinObserverHeader(arch), { mode: 0o755 });

  await writeChecksums(hostSource, true);
  const sha256 = checksumPin(fs, hostSource), message = Buffer.from('cindy-managed-host-v1\n' + sha256 + '\n');
  fs.writeFileSync(hostSource + '.sig', sign(null, message, pair.privateKey));
  const build = managedHostBuild(JSON.stringify({ root: hostSource, publicKey, commit, sha256 }))!;

  const archive = path.join(resources, 'app.asar');
  fs.writeFileSync(path.join(dir, 'app', 'package.json'), JSON.stringify({ main: '.vite/build/index.js' }));
  fs.writeFileSync(path.join(dir, 'app', '.vite', 'build', 'index.js'), await compilePinnedEntry(build.pin));
  uncache(archive);
  await finished(await createPackage(path.join(dir, 'app'), archive));

  await stageManagedHost(build, resources, target, () => desktopMain(resources, extractFile));
  return { dir, payloadDir, layout, resources, executable, target, build, hostInstalled: path.join(resources, 'cindy-host') };
}

test('不带 Host 的包保持原有命令参数、报告格式与隔离启动参数不变', () => {
  const command = buildStartupCommand({
    nodeExecutable: '/usr/local/bin/node',
    desktopRoot: '/repo/apps/desktop',
    arch: 'arm64',
    appName: 'Cindy',
    payloadDir: '/tmp/payload',
    evidence: '/tmp/evidence',
    report: '/tmp/report.json',
    launchSeconds: 120,
    totalSeconds: 300,
    managedHost: false,
  });
  assert.deepEqual(command, [
    '/usr/local/bin/node',
    '--import',
    'tsx',
    path.join('/repo/apps/desktop', 'scripts', 'startup-packaged.mts'),
    '--arch=arm64',
    '--app-name=Cindy',
    '--out-dir=/tmp/payload',
    '--evidence=/tmp/evidence',
    '--report=/tmp/report.json',
    '--timeout-seconds=120',
    '--total-seconds=300',
  ]);
  assert.equal(command.includes('--managed-host'), false);

  const managedCommand = buildStartupCommand({
    nodeExecutable: '/usr/local/bin/node',
    desktopRoot: '/repo/apps/desktop',
    arch: 'arm64',
    appName: 'Cindy',
    payloadDir: '/tmp/payload',
    evidence: '/tmp/evidence',
    report: '/tmp/report.json',
    launchSeconds: 120,
    totalSeconds: 360,
    managedHost: true,
    region: 'global',
    version,
    commitSha: commit,
  });
  assert.deepEqual(managedCommand.slice(-4), [
    '--managed-host',
    '--region=global',
    `--expected-version=${version}`,
    `--expected-commit=${commit}`,
  ]);

  const darwinArgs = buildDesktopLaunchArgs({ platform: 'darwin', profile: '/tmp/profile', port: 41234 });
  assert.deepEqual(darwinArgs, [
    '--no-protocol-registration',
    '--use-mock-keychain',
    '--user-data-dir=/tmp/profile',
    '--remote-debugging-port=41234',
    '--remote-debugging-address=127.0.0.1',
    '--enable-logging=stderr',
    '--proxy-server=http://127.0.0.1:9',
    '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
  ]);
  assert.equal(buildDesktopLaunchArgs({ platform: 'linux', profile: '/tmp/profile', port: 41234 }).at(-1), '--password-store=basic');

  const files = [{ role: 'installer', name: 'cindy-1.2.3-arm64.dmg', sha256: 'a'.repeat(64), size: 10 }];
  const pending = buildBuildInfo({
    version, versionless: false, region: 'global', platform: 'darwin', arch: 'arm64',
    commitSha: commit, electronVersion: '39.0.0', schemaVersionMax: 1, migrationFiles: [],
    files, signing: { mode: 'developer-id+notarized' }, awaitingStartup: true,
  });
  const passed = startupVerifiedBuildInfo(pending, {
    checkedAt: '2026-12-31T00:00:00.000Z', host: 'darwin-arm64', seconds: 12, firstLaunchMs: 1000, relaunchMs: 800,
  });
  assert.deepEqual(Object.keys(passed.startup).sort(), ['checkedAt', 'files', 'firstLaunchMs', 'host', 'relaunchMs', 'seconds', 'status']);
});

test('hasBundledManagedHost 与 build-info managedHost 一致性校验按 fail-closed 工作', (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-detect-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const layout = packagedDesktopLayout('darwin', 'Cindy');
  const resources = path.join(dir, ...layout.resources.split('/'));
  fs.mkdirSync(resources, { recursive: true });

  assert.equal(hasBundledManagedHost(dir, layout), false);
  assertManagedHostBuildInfoConsistency({}, false);
  assertManagedHostBuildInfoConsistency({ managedHost: false }, false);
  assert.throws(() => assertManagedHostBuildInfoConsistency({ managedHost: true }, false), /缺少 resources\/cindy-host/);
  assert.throws(() => assertManagedHostBuildInfoConsistency({ managedHost: 'yes' }, false), /managedHost 字段非法/);

  const hostDir = path.join(resources, 'cindy-host');
  fs.mkdirSync(hostDir);
  assert.equal(hasBundledManagedHost(dir, layout), true);
  assertManagedHostBuildInfoConsistency({}, true);
  assertManagedHostBuildInfoConsistency({ managedHost: true }, true);
  assert.throws(() => assertManagedHostBuildInfoConsistency({ managedHost: false }, true), /包含 resources\/cindy-host/);

  fs.rmSync(hostDir, { recursive: true, force: true });
  const external = path.join(dir, 'external');
  fs.mkdirSync(external);
  fs.symlinkSync(external, hostDir);
  assert.throws(() => hasBundledManagedHost(dir, layout), /不是合法目录/);
});

test('macOS 带 Host 包冷启动完整性校验覆盖 arm64/x64 正常通过与篡改拒绝', async (t) => {
  for (const arch of ['arm64', 'x64'] as const) {
    const f = await createDarwinManagedBundleFixture(t, arch);
    const pin = await verifyBundledManagedHostPackage({
      payloadDir: f.payloadDir,
      layout: f.layout,
      platform: 'darwin',
      arch,
      region: 'global',
      version,
      commitSha: commit,
    });
    assert.deepEqual(pin, f.build.pin);

    const hostPaths = resolveBundledHostPaths(f.payloadDir, f.layout, 'darwin');
    assert.equal(hostPaths.hostRoot, f.hostInstalled);

    await assert.rejects(
      verifyBundledManagedHostPackage({
        payloadDir: f.payloadDir, layout: f.layout, platform: 'darwin', arch, region: 'global', version, commitSha: 'c'.repeat(40),
      }),
      /commit/,
    );
    await assert.rejects(
      verifyBundledManagedHostPackage({
        payloadDir: f.payloadDir, layout: f.layout, platform: 'darwin', arch, region: 'dev', version, commitSha: commit,
      }),
      /只支持 cn 或 global/,
    );

    const nodeFile = path.join(f.hostInstalled, 'bin', 'node');
    fs.writeFileSync(nodeFile, 'tampered node');
    await assert.rejects(
      verifyBundledManagedHostPackage({
        payloadDir: f.payloadDir, layout: f.layout, platform: 'darwin', arch, region: 'global', version, commitSha: commit,
      }),
      /Invalid managed Host release/,
    );

    await writeChecksums(f.hostInstalled, true);
    await assert.rejects(
      verifyBundledManagedHostPackage({
        payloadDir: f.payloadDir, layout: f.layout, platform: 'darwin', arch, region: 'global', version, commitSha: commit,
      }),
      /Invalid Desktop release pin/,
    );
  }
});

test('Host 端点、健康检查与受控停止校验能准确拦截身份不符并干净退出子进程', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-health-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const profile = path.join(dir, 'profile');
  const home = path.join(dir, 'home');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const baseEnv = { PATH: '/usr/bin', HOME: home, CFFIXED_USER_HOME: home };
  const hostEnv = buildManagedHostEnv(baseEnv, { profile, home, region: 'global', platform: 'darwin' });
  assert.equal(hostEnv.CINDY_HOST_DATA_DIR, profile);
  assert.equal(hostEnv.CINDY_HOST_APP_DATA_DIR, path.join(home, 'Library', 'Application Support'));
  assert.equal(hostEnv.CINDY_HOST_REGION, 'global');
  assert.equal(hostEnv.CINDY_HOST_PORT, '0');
  assert.equal('CINDY_HOST_DATA_DIR' in baseEnv, false);

  const instanceId = randomUUID();
  const token = 'secret-test-token';
  let healthPayload: Record<string, unknown> = {
    status: 'ok',
    service: 'cindy-host',
    instanceId,
    pid: process.pid,
    region: 'global',
    version,
    commit,
    runtime: { state: 'uninitialized', owner: null, storage: 'unopened' },
  };
  let stopRequested = false;
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(healthPayload));
      return;
    }
    if (req.method === 'POST' && req.url === '/control/stop') {
      stopRequested = true;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ stopping: true }));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const expected = { pid: process.pid, region: 'global', version, commit };

  assert.equal(readVerifiedHostEndpoint(profile, expected), undefined);
  fs.writeFileSync(path.join(profile, 'host-api-token'), `${token}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(profile, 'host-endpoint.json'), JSON.stringify({
    pid: process.pid, baseUrl, instanceId, version, commit, region: 'global',
  }));

  const verified = readVerifiedHostEndpoint(profile, expected);
  assert.ok(verified);
  assert.equal(verified.endpoint.baseUrl, baseUrl);
  assert.equal(verified.endpoint.instanceId, instanceId);
  await verifyHostHealth(verified.endpoint, verified.token, expected);

  assert.throws(() => readVerifiedHostEndpoint(profile, { ...expected, pid: process.pid + 1 }), /pid/);
  assert.throws(() => readVerifiedHostEndpoint(profile, { ...expected, commit: 'c'.repeat(40) }), /commit/);
  assert.throws(() => readVerifiedHostEndpoint(profile, { ...expected, version: '9.9.9' }), /version/);
  assert.throws(() => readVerifiedHostEndpoint(profile, { ...expected, region: 'cn' }), /region/);

  healthPayload = { ...healthPayload, runtime: { state: 'error', detail: 'boom' } };
  await assert.rejects(verifyHostHealth(verified.endpoint, verified.token, expected), /runtime 状态异常/);
  healthPayload = { ...healthPayload, runtime: { state: 'blocked', detail: 'desktop-running' } };
  await assert.rejects(verifyHostHealth(verified.endpoint, verified.token, expected), /runtime 状态异常/);
  healthPayload = { ...healthPayload, runtime: { state: 'ready' }, commit: 'd'.repeat(40) };
  await assert.rejects(verifyHostHealth(verified.endpoint, verified.token, expected), /commit/);

  assert.equal(await requestControlledBundledHostStop(verified.endpoint, verified.token), true);
  assert.equal(stopRequested, true);

  const mockHostScript = path.join(dir, 'mock-host.mjs');
  fs.writeFileSync(mockHostScript, [
    "import fs from 'node:fs';",
    "import http from 'node:http';",
    "import path from 'node:path';",
    'const profileDir = process.env.CINDY_HOST_DATA_DIR;',
    `const instanceId = ${JSON.stringify(instanceId)};`,
    `const token = ${JSON.stringify(token)};`,
    "fs.writeFileSync(path.join(profileDir, 'host-api-token'), token, { mode: 0o600 });",
    'const server = http.createServer((req, res) => {',
    '  if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }',
    "  if (req.method === 'POST' && req.url === '/control/stop') {",
    "    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ stopping: true }));",
    '    server.close(() => process.exit(0));',
    '    return;',
    '  }',
    "  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({",
    "    status: 'ok', service: 'cindy-host', instanceId, pid: process.pid, region: 'global',",
    `    version: ${JSON.stringify(version)}, commit: ${JSON.stringify(commit)}, runtime: { state: 'uninitialized' },`,
    '  }));',
    '});',
    "server.listen(0, '127.0.0.1', () => {",
    '  const baseUrl = `http://127.0.0.1:${server.address().port}`;',
    "  fs.writeFileSync(path.join(profileDir, 'host-endpoint.json'), JSON.stringify({",
    `    pid: process.pid, baseUrl, instanceId, version: ${JSON.stringify(version)}, commit: ${JSON.stringify(commit)}, region: 'global',`,
    '  }));',
    "  process.stdout.write('READY\\n');",
    '});',
  ].join('\n'));
  const childProfile = path.join(dir, 'child-profile');
  fs.mkdirSync(childProfile, { recursive: true });
  const child = spawn(process.execPath, [mockHostScript], {
    env: buildManagedHostEnv(baseEnv, { profile: childProfile, home, region: 'global', platform: 'darwin' }),
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  await once(child.stdout, 'data');
  const childExpected = { pid: child.pid!, region: 'global', version, commit };
  const discovered = readVerifiedHostEndpoint(childProfile, childExpected);
  assert.ok(discovered);
  await verifyHostHealth(discovered.endpoint, discovered.token, childExpected);
  const exited = once(child, 'exit');
  assert.equal(await requestControlledBundledHostStop(discovered.endpoint, discovered.token), true);
  const [code] = await exited;
  assert.equal(code, 0);
});

test('verify-startup.mts 对篡改的 macOS 带 Host 包与不一致 build-info 在启动前即拒并保持 pending', async (t) => {
  if (process.platform !== 'darwin') return;
  const f = await createDarwinManagedBundleFixture(t, process.arch === 'arm64' ? 'arm64' : 'x64');
  fs.writeFileSync(path.join(f.hostInstalled, 'bin', 'node'), 'corrupted');

  const artifactDir = path.join(f.dir, 'artifacts');
  fs.mkdirSync(artifactDir, { recursive: true });
  const zipName = `cindy-${version}-${f.target.arch}.zip`;
  const zipPath = path.join(artifactDir, zipName);
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', path.join(f.payloadDir, 'Cindy.app'), zipPath]);
  const bytes = fs.readFileSync(zipPath);
  const files = [{
    role: 'installer',
    name: zipName,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
  }];
  const buildInfoPath = path.join(artifactDir, 'build-info.json');
  const pending = buildBuildInfo({
    version,
    versionless: false,
    region: 'global',
    platform: 'darwin',
    arch: f.target.arch,
    commitSha: commit,
    electronVersion: '39.0.0',
    schemaVersionMax: 1,
    migrationFiles: [],
    files,
    signing: { mode: 'developer-id+notarized' },
    managedHost: true,
    awaitingStartup: true,
    managedHost: true,
  });
  fs.writeFileSync(buildInfoPath, JSON.stringify(pending, null, 2) + '\n');

  const run = spawnSync(
    process.execPath,
    ['--import', 'tsx', path.join(desktopRoot, 'scripts', 'verify-startup.mts'), '--build-info', buildInfoPath],
    { cwd: desktopRoot, encoding: 'utf8' },
  );
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Invalid managed Host release/);
  const after = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
  assert.deepEqual(after.files, []);
  assert.equal(after.startup.status, 'pending');

  fs.writeFileSync(buildInfoPath, JSON.stringify({ ...pending, managedHost: false }, null, 2) + '\n');
  const mismatch = spawnSync(
    process.execPath,
    ['--import', 'tsx', path.join(desktopRoot, 'scripts', 'verify-startup.mts'), '--build-info', buildInfoPath],
    { cwd: desktopRoot, encoding: 'utf8' },
  );
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /managedHost=false/);
});

test('startup-packaged.mts 在 --managed-host 缺少必需身份参数时直接失败', (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-args-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', path.join(desktopRoot, 'scripts', 'startup-packaged.mts'), '--managed-host', `--out-dir=${dir}`],
    { cwd: desktopRoot, encoding: 'utf8' },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--managed-host requires --region=cn\|global/);
});

test('启动检查写入的禁用硬件加速策略可被 Desktop GPU 策略解析为 user 关闭', (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-gpu-policy-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const policyFile = writeDisabledHardwareAccelerationPolicy(dir, new Date('2026-12-31T00:00:00.000Z'));
  assert.equal(path.basename(policyFile), 'gpu-rendering-policy.json');
  assert.deepEqual(readPersistedGpuRenderingPolicy(dir, false), {
    version: 1,
    disableHardwareAcceleration: true,
    reason: 'user',
    updatedAt: '2026-12-31T00:00:00.000Z',
  });
});

test('启动检查重启两次 Cookie 校验辅助函数只认可名称与值完全匹配的持久化 Cookie', () => {
  assert.equal(hasStartupPersistenceCookie([]), false);
  assert.equal(hasStartupPersistenceCookie([{ name: STARTUP_PERSISTENCE_COOKIE.name, value: 'wrong' }]), false);
  assert.equal(
    hasStartupPersistenceCookie([{ name: STARTUP_PERSISTENCE_COOKIE.name, value: STARTUP_PERSISTENCE_COOKIE.value }]),
    true,
  );
});
