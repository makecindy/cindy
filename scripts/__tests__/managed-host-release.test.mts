import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { test, type TestContext } from 'node:test';
import { createPackage, extractFile, uncache } from '@electron/asar';
import { desktopMain, desktopTargetVersion, managedHostBuild, stageManagedHost } from '../../apps/desktop/forge-managed-host.ts';
import { signPackagedWindowsBinaries } from '../../apps/desktop/forge-windows-signing.ts';
import { build as viteBuild } from 'vite';
import { signAndPackMacApp } from '../../apps/desktop/scripts/ci/lib.mjs';
import { packWithManagedHost } from '../../apps/desktop/scripts/ci/managed-host-digest.mjs';
import { buildBuildInfo, fillArtifactDir, parsePackageArgs } from '../../apps/desktop/scripts/ci/package-lib.mjs';
import { coldStartVerifier, checksumPin, treeObserverHeaderMatches, verifyHostRelease } from '../../apps/desktop/src/main/releaseHandoverCore.ts';
import { linuxCutoverPaths } from '../../apps/desktop/src/main/linuxCutoverBinding.ts';
import { enterManagedDesktop, managedRoute, pendingManagedRetirement, requestManagedRetirement } from '../../apps/desktop/src/main/profileHandoverLauncher.ts';
import { openToOtherUsers, writeChecksums } from '../../apps/host/scripts/host-package-release.ts';
import { stageHostTreeObserver } from '../../apps/host/scripts/host-package-tree-observer.ts';
import { inspectTreeObserverExecutable } from '../../apps/host/src/agent/wave4/maintenanceTreeObserverExecutableCore.ts';

const { join } = path;
const commit = 'a'.repeat(40);
const config = createRequire(import.meta.url)('../../apps/desktop/vite.main.config.ts').default;
function compiled(name: '__CINDY_MANAGED_RELEASE__' | '__CINDY_PACKAGED_HANDOVER__', selection?: string) {
  const prior = process.env.CINDY_FORGE_HANDOVER;
  try {
    if (selection) process.env.CINDY_FORGE_HANDOVER = selection;
    else delete process.env.CINDY_FORGE_HANDOVER;
    return JSON.parse(config({ mode: 'production' }).define[name]);
  } finally {
    if (prior === undefined) delete process.env.CINDY_FORGE_HANDOVER;
    else process.env.CINDY_FORGE_HANDOVER = prior;
  }
}

const compiledPin = (selection?: string) => compiled('__CINDY_MANAGED_RELEASE__', selection);

async function compileEntry(pin: unknown, minify: boolean) {
  const entry = fileURLToPath(new URL('../../apps/desktop/src/main/index.ts', import.meta.url));
  const built = await viteBuild({
    configFile: false, envFile: false, logLevel: 'silent',
    define: { __CINDY_MANAGED_RELEASE__: JSON.stringify(pin) },
    build: {
      lib: { entry, fileName: () => '[name].js', formats: ['cjs'] },
      minify, write: false, copyPublicDir: false,
      rollupOptions: { external: (id, importer) => !!importer && !id.includes('releaseHandoverCore') },
    },
  });
  assert.ok(Array.isArray(built) && built.length === 1);
  const chunk = built[0].output[0];
  assert.ok(chunk.isEntry && chunk.fileName === 'index.js');
  return chunk.code;
}

function observerHeader(platform: 'linux' | 'darwin', arch: string) {
  if (platform === 'darwin') {
    const header = Buffer.alloc(32);
    header.writeUInt32LE(0xfeedfacf, 0);
    header.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
    header.writeUInt32LE(2, 12);
    return header;
  }
  const header = Buffer.alloc(64);
  header.writeUInt32BE(0x7f454c46, 0);
  header.set([2, 1, 1], 4);
  header.writeUInt16LE(3, 16);
  header.writeUInt16LE(arch === 'arm64' ? 0xb7 : 0x3e, 18);
  return header;
}

async function fixture(t: TestContext, platform: 'linux' | 'win32' | 'darwin' = 'linux', arch = 'x64') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'release fixture-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'signed Host');
  const resources = join(dir, 'install', platform === 'darwin' ? 'Cindy.app/Contents/Resources' : 'resources');
  const executable = join(path.dirname(resources), platform === 'darwin' ? 'MacOS/Cindy' : platform === 'win32' ? 'Cindy.exe' : 'Cindy');
  const publicKey = join(dir, 'release.pub');
  const pair = generateKeyPairSync('ed25519');
  fs.writeFileSync(publicKey, pair.publicKey.export({ type: 'spki', format: 'pem' }));
  const target = { region: platform === 'linux' ? 'cn' as const : 'global' as const, version: '1.2.3', platform, arch };
  const release = { ...target, commit, runId: '123', modules: process.versions.modules };
  const node = join('bin', platform === 'win32' ? 'node.exe' : 'node');
  for (const p of [resources, path.dirname(executable), join(root, 'bin'), join(dir, 'app', '.vite', 'build')])
    fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(executable, 'desktop fixture');
  fs.writeFileSync(join(resources, 'cindy-source.json'), JSON.stringify({ sourceCommit: commit }));
  fs.writeFileSync(join(root, node), 'node fixture', { mode: 0o755 });
  fs.writeFileSync(join(root, 'bin', 'host.mjs'), 'throw Error("fixture must not run")');
  fs.writeFileSync(join(root, 'release.json'), JSON.stringify(release));
  const observer = join(root, 'resources', 'native', 'cindy-tree-observer');
  if (platform !== 'linux') fs.writeFileSync(join(root, 'bin', 'electron-codec.cjs'), 'credential helper fixture');
  if (platform !== 'win32') {
    fs.mkdirSync(path.dirname(observer), { recursive: true });
    fs.writeFileSync(observer, observerHeader(platform, arch), { mode: 0o755 });
  }
  const selection = (sha256: string | undefined = checksumPin(fs, root)) => JSON.stringify({ root, publicKey, commit, sha256 });
  const select = () => managedHostBuild(selection())!;
  async function authorize() {
    await writeChecksums(root, platform === 'darwin');
    const message = Buffer.from('cindy-managed-host-v1\n' + checksumPin(fs, root) + '\n');
    fs.writeFileSync(root + '.sig', sign(null, message, pair.privateKey));
    return select();
  }
  const build = await authorize();
  const pin = compiledPin(selection());
  assert.deepEqual(pin, build.pin);
  const archive = join(resources, 'app.asar');
  async function pack(code: string, main = '.vite/build/index.js') {
    fs.writeFileSync(join(dir, 'app', 'package.json'), JSON.stringify({ main }));
    uncache(archive);
    fs.writeFileSync(join(dir, 'app', '.vite', 'build', 'index.js'), code);
    await finished(await createPackage(join(dir, 'app'), archive));
  }
  await pack(await compileEntry(pin, arch === 'x64'));
  const bundle = () => desktopMain(resources, extractFile);
  const launch = { ...target, resources, executable, packaged: true, custom: false, reset: false, api: false, unused: false };
  const stage = () => stageManagedHost(build, resources, target, bundle);
  const verify = () => coldStartVerifier(fs, build.pin, launch)!();
  return { pack, bundle, launch, root, node, observer, publicKey, selection, select, authorize, build, target, release, resources, stage, verify,
    installed: join(resources, 'cindy-host'), appData: join(dir, 'profiles') };
}

test('ordinary builds have no managed pin and release selection requires the Host, its key and its digest', async () => {
  const base = ['--version', '1.2.3', '--region', 'cn', '--arch', 'x64'];
  const args = (flags: string[]) => parsePackageArgs(flags, { platform: 'win32', arch: 'x64' });
  const sha256 = 'a'.repeat(64), pair = ['--managed-host', 'host', '--managed-host-key', 'key'], digest = ['--managed-host-sha256', sha256];
  const all = [...pair, ...digest];
  assert.ok(!('managedHost' in args(base)));
  assert.equal(managedHostBuild(undefined), undefined);
  assert.equal(compiledPin(), null);
  await stageManagedHost(undefined, 'unused', {} as never, () => assert.fail());
  const parsed = args([...base, ...all]);
  assert.ok('managedHost' in parsed && 'managedHostKey' in parsed && 'managedHostSha256' in parsed);
  assert.equal(parsed.managedHostSha256, sha256);
  assert.equal(parsed.managedHost, path.resolve('host'));
  assert.equal(parsed.managedHostKey, path.resolve('key'));
  for (const invalid of [[...pair.slice(0, 2), ...digest], [...pair.slice(2), ...digest], digest, [...all, '--no-sign'],
    [...all, '--allow-unsigned'], [...all, '--ci-artifact'], [...all, ...pair], [...all, ...digest]]) assert.throws(() => args([...base, ...invalid]));
  assert.throws(() => args(all));
  assert.throws(() => args([...base, ...pair]), /必须同时传 --managed-host-sha256/);
  for (const malformed of ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), sha256 + '\n'])
    assert.throws(() => args([...base, ...pair, '--managed-host-sha256', malformed]), /64 位小写十六进制/, malformed);
  assert.equal(compiled('__CINDY_PACKAGED_HANDOVER__'), null);
  assert.equal('managedHostSwitch' in parsed, false);
  for (const value of ['off', 'on', 'stop']) {
    const chosen = args([...base, ...all, '--managed-host-switch', value]);
    assert.equal('managedHostSwitch' in chosen && chosen.managedHostSwitch, value);
  }
  assert.throws(() => args([...base, ...all, '--managed-host-switch', 'yes']), /--managed-host-switch/);
  assert.throws(() => args([...base, ...all, '--managed-host-switch']));
  assert.throws(() => args([...base, ...all, '--managed-host-switch', 'on', '--managed-host-switch', 'on']), /只能传一次/);
  assert.throws(() => args([...base, '--managed-host-switch', 'on']), /--managed-host /);
});

test('the packaged switch default is compiled into the app and is off unless the build says otherwise', async t => {
  const f = await fixture(t);
  const selection = (handover?: unknown) => JSON.stringify({ ...JSON.parse(f.selection()), handover });
  assert.equal(compiled('__CINDY_PACKAGED_HANDOVER__', selection()), 'off');
  for (const value of ['off', 'on', 'stop']) assert.equal(compiled('__CINDY_PACKAGED_HANDOVER__', selection(value)), value);
  for (const value of ['yes', '', null, true]) assert.throws(() => managedHostBuild(selection(value)), /Unknown managed Host switch/);
  assert.deepEqual(compiledPin(selection('on')), compiledPin(selection()));
});

for (const platform of ['darwin', 'win32', 'linux'] as const) {
  for (const arch of ['arm64', 'x64']) test(platform + '-' + arch + ' verifies both independent cold starts', async t => {
    const f = await fixture(t, platform, arch);
    await f.stage();
    const paths = linuxCutoverPaths(f.appData, f.target.region);
    fs.mkdirSync(paths.source, { recursive: true });
    const input = { ...f.target, source: paths.source, appData: f.appData };
    const check = await f.verify();
    check();
    assert.equal(await managedRoute(input), 'retire');
    const receipt = platform === 'linux' ? paths.receipt : join(paths.source, 'handover-reboot.sqlite');
    fs.mkdirSync(path.dirname(receipt), { recursive: true });
    fs.writeFileSync(receipt, 'unverified receipt');
    (await f.verify())();
    assert.equal(await managedRoute(input), 'coordinate');
    await assert.rejects(managedRoute(input, 'CLIENT'));
    const file = join(f.installed, f.node);
    fs.writeFileSync(file, 'tampered');
    assert.throws(check);
    await assert.rejects(f.verify());
    await writeChecksums(f.installed);
    await assert.rejects(f.verify());
  });
}

test('the Mac app carries the Host without its credential helper while the release keeps it', async t => {
  const mac = await fixture(t, 'darwin', 'arm64');
  await mac.stage();
  const helper = join('bin', 'electron-codec.cjs');
  assert.ok(fs.existsSync(join(mac.root, helper)));
  assert.equal(fs.existsSync(join(mac.installed, helper)), false);
  assert.deepEqual(fs.readFileSync(join(mac.installed, 'SHA256SUMS.json')), fs.readFileSync(join(mac.root, 'SHA256SUMS.json')));
  (await mac.verify())();
  await verifyHostRelease(fs, mac.root, mac.target, mac.build.pin);
  await assert.rejects(verifyHostRelease(fs, mac.installed, mac.target, mac.build.pin));
  fs.copyFileSync(join(mac.root, helper), join(mac.installed, helper));
  await assert.rejects(mac.verify());

  const windows = await fixture(t, 'win32', 'x64');
  await windows.stage();
  assert.ok(fs.existsSync(join(windows.installed, helper)));
  fs.unlinkSync(join(windows.installed, helper));
  await assert.rejects(windows.verify());
});

test('unselected, new, remote, development, custom and reset launches cannot start retirement', async t => {
  const f = await fixture(t);
  await f.stage();
  assert.equal(coldStartVerifier(fs, null, f.launch), undefined);
  for (const flags of [{ packaged: false }, { unused: true }, { api: true }, { custom: true }, { reset: true }, { region: 'dev' }])
    assert.equal(coldStartVerifier(fs, f.build.pin, { ...f.launch, ...flags }), undefined);
  assert.ok(coldStartVerifier(fs, f.build.pin, { ...f.launch, unused: true, result: 'REBOOT' }));
  await assert.rejects(coldStartVerifier(fs, f.build.pin, { ...f.launch, executable: process.execPath })!());
});

test('even signed foreign release metadata is rejected before placing the Host', async t => {
  const f = await fixture(t);
  for (const invalid of [{ version: '1.2.4' }, { arch: 'arm64' }, { region: 'global' }, { platform: 'win32' },
    { environment: 'dev' }, { modules: '999' }, { commit: 'b'.repeat(40) }, { runId: '' }]) {
    fs.writeFileSync(join(f.root, 'release.json'), JSON.stringify({ ...f.release, ...invalid }));
    const build = await f.authorize();
    const code = Buffer.from(await compileEntry(build.pin, true));
    await assert.rejects(stageManagedHost(build, f.resources, f.target, () => code), /Invalid managed Host release/);
    assert.equal(fs.existsSync(f.installed), false);
  }
});

test('a replaced Host with a valid signature and its own key stops before anything is bundled', async t => {
  const f = await fixture(t, 'darwin', 'arm64');
  const trusted = f.build.pin.sha256;
  fs.appendFileSync(join(f.root, 'bin', 'host.mjs'), '// replaced');
  const replaced = await f.authorize();
  assert.notEqual(replaced.pin.sha256, trusted);
  for (const sha256 of [trusted, trusted.toUpperCase(), '', null as never]) {
    assert.throws(() => managedHostBuild(f.selection(sha256)), /does not match the expected SHA-256/);
    assert.throws(() => compiledPin(f.selection(sha256)), /does not match the expected SHA-256/);
  }
  const args = ['--host', f.root, '--key', f.publicKey];
  assert.equal(offlineCheck(f, args).status, 0);
  assert.match(offlineCheck(f, args, trusted).stderr, /does not match the expected SHA-256/);
  assert.match(offlineCheck(f, args, null).stderr, /Required: --sha256/);
  assert.match(offlineCheck(f, []).stderr, /Required: --sha256/);
});

test('outer signing checks the embedded Host against the trusted digest on both sides and leaves no package behind', async t => {
  const f = await fixture(t, 'darwin', 'arm64');
  const app = path.dirname(path.dirname(f.resources)), artifacts = join(path.dirname(f.root), 'artifacts');
  const sha256: string | undefined = f.build.pin.sha256;
  let packed = 0;
  const run = (digest: string | undefined, during = () => {}) => fillArtifactDir(artifacts, async () =>
    packWithManagedHost({ appPath: app, arch: 'arm64', managedHost: { ...f.target, commit, sha256: digest } }, () => {
      packed++;
      during();
      fs.writeFileSync(join(artifacts, 'cindy.dmg'), 'package');
      return ['cindy.dmg'];
    }));
  async function refused(reason: RegExp, attempts: number, digest: string | undefined, during?: () => void) {
    packed = 0;
    await assert.rejects(run(digest, during), reason);
    assert.equal(packed, attempts);
    assert.equal(fs.existsSync(artifacts), false);
  }
  assert.deepEqual(await run(undefined), ['cindy.dmg']);
  await refused(/应用里没有 Host/, 0, sha256);
  await f.stage();
  assert.deepEqual(await run(sha256), ['cindy.dmg']);
  await refused(/必须传 --managed-host-sha256/, 0, undefined);
  const signing = { packagedDir: path.dirname(app), appName: 'Cindy', arch: 'arm64', artifactDir: artifacts, baseName: 'cindy' } as const;
  assert.throws(() => signAndPackMacApp({ ...signing, managedHost: { ...f.target, commit, sha256: undefined } } as never), /必须传 --managed-host-sha256/);
  await refused(/签名前核对应用里的 Host 没有通过/, 0, 'A'.repeat(64));
  const kept = app + '.kept';
  fs.cpSync(app, kept, { recursive: true });
  await refused(/签名后核对应用里的 Host 没有通过/, 1, sha256, () => fs.appendFileSync(join(f.installed, 'bin', 'host.mjs'), '// changed'));
  assert.equal(fs.existsSync(app), false);
  fs.renameSync(kept, app);
  fs.rmSync(f.installed, { recursive: true });
  fs.appendFileSync(join(f.root, 'bin', 'host.mjs'), '// replaced');
  const replaced = await f.authorize();
  await f.pack(await compileEntry(replaced.pin, true));
  await stageManagedHost(replaced, f.resources, f.target, f.bundle);
  await refused(/签名前核对应用里的 Host 没有通过/, 0, sha256);
  assert.deepEqual(await run(replaced.pin.sha256), ['cindy.dmg']);
});

test('the signing machine refuses a malformed digest, and one that disagrees with the build record, before reading the package', async t => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'signing input-')), file = join(dir, 'build-info.json');
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  fs.writeFileSync(file, 'untouched');
  const script = fileURLToPath(new URL('../../apps/desktop/scripts/sign-desktop.mjs', import.meta.url));
  for (const malformed of ['', 'a'.repeat(63), 'A'.repeat(64)]) {
    const result = spawnSync(process.execPath, [script, '--build-info', file, '--managed-host-sha256', malformed], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /64 位小写十六进制/);
  }
  assert.deepEqual([fs.readdirSync(dir), fs.readFileSync(file, 'utf8')], [['build-info.json'], 'untouched']);
  if (process.platform !== 'darwin') return;
  const files = [{ role: 'unsigned-app', name: 'cindy-1.2.3-arm64-unsigned.zip', sha256: 'a'.repeat(64), size: 1 }];
  for (const [managedHost, digest, reason] of [[true, [], /必须传 --managed-host-sha256/],
    [false, ['--managed-host-sha256', 'a'.repeat(64)], /build-info 说包里没有 Host/]] as const) {
    fs.writeFileSync(file, JSON.stringify(buildBuildInfo({ version: '1.2.3', versionless: false, region: 'global', platform: 'darwin', arch: 'arm64',
      files, signing: { mode: 'pending', webAuthnAppleTeamId: null }, managedHost } as never)));
    const result = spawnSync(process.execPath, [script, '--build-info', file, ...digest], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
  }
});

test('untrusted signature, stale Desktop bundle and source replacement fail closed', async t => {
  const f = await fixture(t);
  await assert.rejects(stageManagedHost(f.build, f.resources, f.target, () => Buffer.from('other')));
  fs.writeFileSync(f.publicKey, generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }));
  assert.throws(f.select);
  fs.unlinkSync(f.root + '.sig');
  assert.throws(f.select);
  fs.writeFileSync(join(f.root, 'extra'), 'extra');
  await assert.rejects(f.stage());
  fs.unlinkSync(join(f.root, 'extra'));
  fs.unlinkSync(join(f.root, 'bin', 'host.mjs'));
  await assert.rejects(f.stage());
  assert.ok(!fs.existsSync(f.installed));
});

test('a Host that other users cannot open is refused by path, and opening it keeps the checksum and signature', async t => {
  if (process.platform === 'win32') return t.skip('no POSIX permissions');
  const f = await fixture(t);
  for (const [name, mode, opened] of [['.', 0o700, 0o755], ['bin', 0o711, 0o755], [join('bin', 'host.mjs'), 0o600, 0o644], [join('bin', 'node'), 0o744, 0o755]] as const) {
    const file = join(f.root, name);
    fs.chmodSync(file, mode);
    await writeChecksums(f.root);
    assert.deepEqual(f.select().pin, f.build.pin);
    await assert.rejects(f.stage(), (error: Error) => error.message.endsWith(`: ${name} (${mode.toString(8)})`), name);
    fs.rmSync(f.installed, { recursive: true });
    openToOtherUsers(f.root);
    assert.equal(fs.statSync(file).mode & 0o777, opened, name);
  }
  await f.stage();
  (await f.verify())();
});

const observerPath = (root: string) => join(root, 'resources', 'native', 'cindy-tree-observer');

function offlineCheck(f: Awaited<ReturnType<typeof fixture>>, source = ['--host', f.root, '--key', f.publicKey, '--resources', f.resources],
  sha256: string | null = checksumPin(fs, f.root)) {
  const script = fileURLToPath(new URL('../../apps/desktop/scripts/check-managed-host.mts', import.meta.url));
  return spawnSync(process.execPath, ['--import', 'tsx', script, ...source, ...(sha256 === null ? [] : ['--sha256', sha256]),
    '--commit', commit, '--platform', f.target.platform, '--arch', f.target.arch, '--version', f.target.version,
    '--region', f.target.region], { encoding: 'utf8', windowsHide: true });
}

test('bundling refuses a signed Host whose tree observer the packaged runtime would refuse', async t => {
  for (const [platform, arch] of [['darwin', 'arm64'], ['linux', 'x64']] as const) {
    const f = await fixture(t, platform, arch);
    const other = arch === 'arm64' ? 'x64' : 'arm64';
    const linked = join(path.dirname(f.root), 'observer hard link');
    const cases: [string, () => void][] = [
      ['missing', () => fs.unlinkSync(f.observer)],
      ['not executable', () => fs.chmodSync(f.observer, 0o644)],
      ['group writable', () => fs.chmodSync(f.observer, 0o775)],
      ['other writable', () => fs.chmodSync(f.observer, 0o757)],
      ['hard linked', () => fs.linkSync(f.observer, linked)],
      ['wrong arch', () => fs.writeFileSync(f.observer, observerHeader(platform, other))],
      ['foreign format', () => fs.writeFileSync(f.observer, observerHeader(platform === 'darwin' ? 'linux' : 'darwin', arch))],
      ['directory', () => { fs.unlinkSync(f.observer); fs.mkdirSync(f.observer); fs.writeFileSync(join(f.observer, 'x'), 'x'); }],
    ];
    for (const [label, damage] of cases) {
      damage();
      const build = await f.authorize();
      const code = Buffer.from(await compileEntry(build.pin, true));
      await assert.rejects(stageManagedHost(build, f.resources, f.target, () => code), /Invalid managed Host release/,
        platform + ' ' + label);
      assert.equal(fs.existsSync(f.installed), false);
      fs.rmSync(linked, { force: true });
      fs.rmSync(f.observer, { recursive: true, force: true });
      fs.writeFileSync(f.observer, observerHeader(platform, arch));
      fs.chmodSync(f.observer, 0o755);
    }
    const build = await f.authorize();
    const code = Buffer.from(await compileEntry(build.pin, true));
    await stageManagedHost(build, f.resources, f.target, () => code);
    assert.equal(fs.statSync(observerPath(f.installed)).mode & 0o777, 0o755);
  }
  const win = await fixture(t, 'win32');
  await win.stage();
  assert.equal(fs.existsSync(observerPath(win.installed)), false);
});

test('the installed observer is rechecked offline, at cold start and after verification', async t => {
  for (const [platform, arch] of [['darwin', 'arm64'], ['linux', 'x64']] as const) {
    const f = await fixture(t, platform, arch);
    await f.stage();
    const installed = observerPath(f.installed);
    assert.equal(offlineCheck(f).status, 0);
    const check = await f.verify();
    check();
    fs.chmodSync(installed, 0o775);
    assert.throws(check, /Invalid managed Host release/);
    for (const mode of [0o775, 0o757, 0o644]) {
      fs.chmodSync(installed, mode);
      assert.deepEqual(fs.readFileSync(installed), fs.readFileSync(f.observer));
      await assert.rejects(f.verify(), /tree observer/, platform + ' ' + mode.toString(8));
      const offline = offlineCheck(f);
      assert.equal(offline.status, 1, platform + ' ' + mode.toString(8));
      assert.match(offline.stderr, /tree observer/);
    }
    fs.chmodSync(installed, 0o755);
    (await f.verify())();
    assert.equal(offlineCheck(f).status, 0);
  }
});

test('the Desktop observer header rule agrees with the Host executable check', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    for (const arch of ['arm64', 'x64']) {
      for (const [bytesPlatform, bytesArch] of [['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'arm64'], ['linux', 'x64']] as const) {
        const header = observerHeader(bytesPlatform, bytesArch);
        for (const bytes of [header, header.subarray(0, 16), Buffer.concat([header.subarray(0, 12), Buffer.from([6, 0, 0, 0]), header.subarray(16)])]) {
          assert.equal(treeObserverHeaderMatches(bytes, platform, arch), inspectTreeObserverExecutable(bytes, { platform, arch }).ok,
            [platform, arch, bytesPlatform, bytesArch, bytes.length].join(' '));
        }
      }
    }
  }
});

test('a natively built and post-signed tree observer bundles into Desktop and survives the cold-start check', async t => {
  const platform = process.platform;
  if (platform !== 'darwin' && platform !== 'linux') return t.skip('no tree observer for ' + platform);
  const f = await fixture(t, platform, process.arch);
  fs.rmSync(f.observer);
  const staged = await stageHostTreeObserver({ destination: f.observer, platform, arch: process.arch });
  assert.ok(staged.staged);
  if (platform === 'darwin') {
    const sign = spawnSync('/usr/bin/codesign', ['--force', '--options', 'runtime', '--sign', '-', f.observer], { encoding: 'utf8' });
    assert.equal(sign.status, 0, sign.stderr);
  }
  const build = await f.authorize();
  await f.pack(await compileEntry(build.pin, true));
  await stageManagedHost(build, f.resources, f.target, f.bundle);
  const installed = observerPath(f.installed);
  assert.deepEqual(fs.readFileSync(installed), fs.readFileSync(f.observer));
  for (const mode of [0o755, 0o775, 0o644, 0o755]) {
    fs.chmodSync(installed, mode);
    const verify = coldStartVerifier(fs, build.pin, f.launch)!();
    if (mode === 0o755) (await verify)();
    else await assert.rejects(verify, /tree observer/, mode.toString(8));
  }
});

test('installed release rejects redirects and changed Desktop metadata', async t => {
  const f = await fixture(t);
  await f.stage();
  await assert.rejects(f.stage());
  const source = join(f.resources, 'cindy-source.json');
  fs.writeFileSync(source, JSON.stringify({ sourceCommit: 'b'.repeat(40) }));
  await assert.rejects(f.verify());
  fs.writeFileSync(source, JSON.stringify({ sourceCommit: commit }));
  const bin = join(f.installed, 'bin');
  const other = join(f.resources, 'foreign');
  fs.renameSync(bin, other);
  fs.symlinkSync(other, bin, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.verify());
});

test('managed retirement cannot launch a replacement selected after login', async t => {
  const f = await fixture(t, 'linux', process.arch);
  await f.stage();
  const { source } = linuxCutoverPaths(f.appData, f.target.region);
  fs.mkdirSync(source, { recursive: true });
  const input = { ...f.target, source, appData: f.appData };
  const before = process.execPath;
  try {
    process.execPath = f.launch.executable;
    assert.equal(await enterManagedDesktop(input, f.resources, f.verify), 'retire');
  } finally { process.execPath = before; }
  const owner = { dataOwnerId: 'fixture', generation: 1 };
  assert.equal(requestManagedRetirement(owner), true);
  assert.equal(pendingManagedRetirement(source, { ...owner, generation: 2 }), undefined);
  const start = pendingManagedRetirement(source, owner)!;
  fs.writeFileSync(join(f.installed, 'bin', 'host.mjs'), 'changed');
  assert.throws(() => pendingManagedRetirement(source, owner));
  await assert.rejects(start(), /Invalid managed Host release/);
});

test('offline preflight reports layout only and rejects a changed installed candidate', async t => {
  const f = await fixture(t);
  await f.stage();
  const check = () => offlineCheck(f);
  const ok = check();
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { ...f.target, ...f.build.pin, packagedLayout: true, releaseAuthorized: false });
  const original = f.bundle().entry.toString();
  await f.pack(original.replace(commit, 'c'.repeat(40)) + '\n// ' + commit);
  const wrong = check();
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /Desktop release pin/);
  await f.pack(original, 'unverified.js');
  assert.equal(check().status, 1);
  await f.pack(original);
  fs.appendFileSync(join(f.installed, 'bin', 'host.mjs'), 'changed');
  assert.equal(check().status, 1);
});

test('Forge applies one version to Desktop and Host for the CLI, overrides and package fallback', async t => {
  const f = await fixture(t);
  const selected = desktopTargetVersion('0.0.0', f.target.version);
  assert.deepEqual(desktopTargetVersion(f.target.version, f.target.version), selected);
  assert.deepEqual(selected.packager, { appVersion: f.target.version });
  for (const absent of [undefined, '']) {
    assert.deepEqual(desktopTargetVersion(f.target.version, absent), { version: f.target.version, packager: {} });
  }
  const stage = (version: string) => stageManagedHost(f.build, f.resources, { ...f.target, version }, f.bundle);
  await assert.rejects(stage(desktopTargetVersion(f.target.version, '9.9.9').version), /Invalid managed Host release/);
  assert.equal(fs.existsSync(f.installed), false);
  await stage(selected.version);
  await f.verify();
});

test('late Windows signature sweep preserves only the top-level Host and the daemon Node exclusion', async t => {
  const f = await fixture(t, 'win32');
  await f.stage();
  const signed: string[] = [];
  const daemon = 'remote-daemon/release/native/';
  const others = ['nested/cindy-host/bin/node.exe', 'cindy-host-old/test.dll', 'cindy-host.node',
    daemon + 'tool.exe', daemon + 'addon.node', daemon + 'support.dll'];
  for (const name of [...others, daemon + 'node.exe']) {
    const file = join(f.resources, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture');
  }
  signPackagedWindowsBinaries(path.dirname(f.resources), {
    hostPlatform: 'win32', platform: 'win32', executableName: 'Cindy', signCmd: 'fixture',
    signFile(file) {
      signed.push(path.relative(f.resources, file).split(path.sep).join('/'));
      fs.appendFileSync(file, 'signed');
    },
  });
  assert.deepEqual(signed.sort(), ['../Cindy.exe', ...others].sort());
  await f.verify();
});

test('bundling rejects unrelated, split, overwritten and ambiguous Desktop release pins', async t => {
  const f = await fixture(t);
  const { sha256, modules } = f.build.pin;
  const code = f.bundle().entry.toString();
  await f.pack(code, 'other.js');
  await assert.rejects(f.stage(), /Desktop release pin/);
  assert.equal(fs.existsSync(f.installed), false);
  const decoy = 'const unrelated = ' + JSON.stringify(f.build.pin) + ';';
  const extraArg = code.replace(/(\.record)\)/, '$1,0)');
  const fewerParams = code.replace(/function ([\w$]+)\(([\w$]+,[\w$]+,[\w$]+),[\w$]+\)(?=\{[^{}]*\.packaged)/, 'function $1($2)');
  assert.notEqual(extraArg, code);
  assert.notEqual(fewerParams, code);
  for (const bad of [
    decoy, 'throw Error("never run"); //' + sha256,
    code.replace(sha256, '0'.repeat(64)) + decoy,
    code.replace(commit, 'b'.repeat(40)) + decoy,
    code.replace('modules:"' + modules + '"', 'modules:"0"') + decoy,
    code.replace('sha256:', 'commit:"other",sha256:'),
    code.replace('sha256:', '...{},sha256:'),
    code.replace('sha256:', 'other:0,sha256:'),
    code.replace('.sourceCommit===', '.unrelated==='),
    code.replace(/([\w$]+)=\{sha256:[^}]*}/, '$&;$1.commit="changed";'),
    extraArg,
    fewerParams,
    'const a="' + sha256 + '",b="' + commit + '",c="' + modules + '";',
  ]) {
    await assert.rejects(stageManagedHost(f.build, f.resources, f.target, () => Buffer.from(bad)), /Desktop release pin/);
    assert.equal(fs.existsSync(f.installed), false);
  }
});

test('split main entry wrapper resolves local chunks for bundling and offline preflight and rejects unsafe wrappers', async t => {
  const f = await fixture(t);
  const archive = join(f.resources, 'app.asar');
  const appDir = join(path.dirname(f.resources), '..', 'split-app');
  const buildDir = join(appDir, '.vite', 'build');
  fs.mkdirSync(buildDir, { recursive: true });
  const mainChunk = await compileEntry(f.build.pin, true);
  async function packSplit(files: Record<string, string>) {
    fs.rmSync(buildDir, { recursive: true, force: true });
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(join(appDir, 'package.json'), JSON.stringify({ main: '.vite/build/index.js' }));
    for (const [name, content] of Object.entries(files)) {
      const dest = join(buildDir, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content);
    }
    uncache(archive);
    await finished(await createPackage(appDir, archive));
  }
  const wrapper = '"use strict";require("./windows-temp-startup-fixture.js");require("./index-fixture.js");require("electron");require("node:fs");require("original-fs");';
  await packSplit({
    'index.js': wrapper,
    'windows-temp-startup-fixture.js': 'exports.windowsTempStartup = null;',
    'index-fixture.js': mainChunk,
  });
  await f.stage();
  const ok = offlineCheck(f);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { ...f.target, ...f.build.pin, packagedLayout: true, releaseAuthorized: false });

  fs.rmSync(f.installed, { recursive: true, force: true });
  const badChunk = mainChunk.replace(commit, 'b'.repeat(40));
  const invalidCases: Record<string, Record<string, string>> = {
    'chained sibling alongside valid launch': {
      'index.js': wrapper,
      'windows-temp-startup-fixture.js': '"use strict";require("./nested.js");',
      'nested.js': badChunk,
      'index-fixture.js': mainChunk,
    },
    'wrong commit in split chunk': {
      'index.js': wrapper,
      'windows-temp-startup-fixture.js': 'exports.windowsTempStartup = null;',
      'index-fixture.js': badChunk,
    },
    'extra arg in split chunk': {
      'index.js': wrapper,
      'windows-temp-startup-fixture.js': 'exports.windowsTempStartup = null;',
      'index-fixture.js': mainChunk.replace(/(\.record)\)/, '$1,0)'),
    },
    'duplicate launch across required chunks': {
      'index.js': wrapper,
      'windows-temp-startup-fixture.js': mainChunk,
      'index-fixture.js': mainChunk,
    },
    'conditional require wrapper': {
      'index.js': '"use strict";if(false)require("./index-fixture.js");',
      'index-fixture.js': mainChunk,
    },
    'try-catch require wrapper': {
      'index.js': '"use strict";try{require("./index-fixture.js");}catch{}',
      'index-fixture.js': mainChunk,
    },
    'parent traversal require': {
      'index.js': '"use strict";require("../index-fixture.js");',
      'index-fixture.js': mainChunk,
    },
    'nested traversal require': {
      'index.js': '"use strict";require("./sub/../../index-fixture.js");',
      'index-fixture.js': mainChunk,
    },
    'bare specifier traversal alongside valid local chunk': {
      'index.js': 'require("phantom/../../.vite/build/uninspected.js");require("./index-fixture.js");',
      'uninspected.js': 'const = ;',
      'index-fixture.js': mainChunk,
    },
    'backslash traversal require': {
      'index.js': '"use strict";require("./sub\\\\index-fixture.js");',
      'index-fixture.js': mainChunk,
    },
    'absolute require': {
      'index.js': '"use strict";require("/index-fixture.js");',
      'index-fixture.js': mainChunk,
    },
    'no local chunks': {
      'index.js': '"use strict";require("electron");require("node:fs");',
      'index-fixture.js': mainChunk,
    },
    'syntax error in sibling chunk': {
      'index.js': wrapper,
      'windows-temp-startup-fixture.js': 'function broken(',
      'index-fixture.js': mainChunk,
    },
    'chained wrapper rejected': {
      'index.js': '"use strict";require("./hop.js");',
      'hop.js': '"use strict";require("./index-fixture.js");',
      'index-fixture.js': mainChunk,
    },
  };
  for (const [label, files] of Object.entries(invalidCases)) {
    await packSplit(files);
    await assert.rejects(f.stage(), /Desktop release pin/, label);
    assert.equal(fs.existsSync(f.installed), false, label);
    const offline = offlineCheck(f);
    assert.equal(offline.status, 1, label);
    assert.match(offline.stderr, /Desktop release pin/, label);
  }
});
