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
import { parsePackageArgs } from '../../apps/desktop/scripts/ci/package-lib.mjs';
import { coldStartVerifier, checksumPin } from '../../apps/desktop/src/main/releaseHandoverCore.ts';
import { linuxCutoverPaths } from '../../apps/desktop/src/main/linuxCutoverBinding.ts';
import { enterManagedDesktop, managedRoute, pendingManagedRetirement, requestManagedRetirement } from '../../apps/desktop/src/main/profileHandoverLauncher.ts';
import { writeChecksums } from '../../apps/host/scripts/host-package-release.ts';

const { join } = path;
const commit = 'a'.repeat(40);
const config = createRequire(import.meta.url)('../../apps/desktop/vite.main.config.ts').default;
function compiledPin(selection?: string) {
  const prior = process.env.CINDY_FORGE_HANDOVER;
  try {
    if (selection) process.env.CINDY_FORGE_HANDOVER = selection;
    else delete process.env.CINDY_FORGE_HANDOVER;
    return JSON.parse(config({ mode: 'production' }).define.__CINDY_MANAGED_RELEASE__);
  } finally {
    if (prior === undefined) delete process.env.CINDY_FORGE_HANDOVER;
    else process.env.CINDY_FORGE_HANDOVER = prior;
  }
}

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

async function fixture(t: TestContext, platform: 'linux' | 'win32' | 'darwin' = 'linux', arch = 'x64') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'release fixture-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'signed Host');
  const resources = join(dir, 'install', platform === 'darwin' ? 'Resources' : 'resources');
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
  const select = () => managedHostBuild(JSON.stringify({ root, publicKey, commit }))!;
  async function authorize() {
    await writeChecksums(root, platform === 'darwin');
    const message = Buffer.from('cindy-managed-host-v1\n' + checksumPin(fs, root) + '\n');
    fs.writeFileSync(root + '.sig', sign(null, message, pair.privateKey));
    return select();
  }
  const build = await authorize();
  const pin = compiledPin(JSON.stringify({ root, publicKey, commit }));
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
  return { pack, bundle, launch, root, node, publicKey, select, authorize, build, target, release, resources, stage, verify,
    installed: join(resources, 'cindy-host'), appData: join(dir, 'profiles') };
}

test('ordinary builds have no managed pin and release selection requires a complete pair', async () => {
  const base = ['--version', '1.2.3', '--region', 'cn', '--arch', 'x64'];
  const args = (flags: string[]) => parsePackageArgs(flags, { platform: 'win32', arch: 'x64' });
  const pair = ['--managed-host', 'host', '--managed-host-key', 'key'];
  assert.ok(!('managedHost' in args(base)));
  assert.equal(managedHostBuild(undefined), undefined);
  assert.equal(compiledPin(), null);
  await stageManagedHost(undefined, 'unused', {} as never, () => assert.fail());
  const parsed = args([...base, ...pair]);
  assert.ok('managedHost' in parsed && 'managedHostKey' in parsed);
  assert.equal(parsed.managedHost, path.resolve('host'));
  assert.equal(parsed.managedHostKey, path.resolve('key'));
  for (const invalid of [pair.slice(0, 2), pair.slice(2), [...pair, '--no-sign'], [...pair, '--allow-unsigned'],
    [...pair, '--ci-artifact'], [...pair, ...pair]]) assert.throws(() => args([...base, ...invalid]));
  assert.throws(() => args(pair));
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
  const script = fileURLToPath(new URL('../../apps/desktop/scripts/check-managed-host.mts', import.meta.url));
  const check = () => spawnSync(process.execPath, ['--import', 'tsx', script, '--host', f.root, '--key', f.publicKey,
    '--commit', commit, '--platform', f.target.platform, '--arch', f.target.arch, '--version', f.target.version,
    '--region', f.target.region, '--resources', f.resources], { encoding: 'utf8', windowsHide: true });
  const ok = check();
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { ...f.target, ...f.build.pin, packagedLayout: true, releaseAuthorized: false });
  const original = f.bundle().toString();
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
  const code = f.bundle().toString();
  await f.pack(code, 'other.js');
  await assert.rejects(f.stage(), /Desktop release pin/);
  assert.equal(fs.existsSync(f.installed), false);
  const decoy = 'const unrelated = ' + JSON.stringify(f.build.pin) + ';';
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
    'const a="' + sha256 + '",b="' + commit + '",c="' + modules + '";',
  ]) {
    await assert.rejects(stageManagedHost(f.build, f.resources, f.target, () => Buffer.from(bad)), /Desktop release pin/);
    assert.equal(fs.existsSync(f.installed), false);
  }
});
