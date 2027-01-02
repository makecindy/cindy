import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto, { createHash, type KeyObject } from 'node:crypto';
import { appendFileSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { releaseIdentity, stageSqliteVec, writeChecksums } from '../../apps/host/scripts/host-package-release.ts';
import { inventory, verifyRelease, type Policy } from '../macos-qualification/verify-candidate.mts';
import { auditPackages, digest } from '../windows-qualification/package-checks.ts';
import { verifyOrigin, type Index } from '../windows-qualification/qualification-run.mts';
import { verified, type Release, type Runner } from './common.mts';
import { mac, macPolicy, macRelease } from './mac.mts';
import { signWindows, windowsIndex, windowsStop } from './windows.mts';

const base = { commit: 'c'.repeat(40), runId: '812', version: '1.2.3', region: 'cn', arch: 'x64' } as const;
const helper = 'resources/tools/windows-atomic-rename/cindy-windows-atomic-rename.exe';
const observer = 'resources/native/cindy-tree-observer';
const team = 'ABCDEFGHIJ';
const macho = Buffer.from('feedfacf', 'hex');
const cs = 'com.apple.security.cs.', appleEvents = 'com.apple.security.automation.apple-events', microphone = 'com.apple.security.device.audio-input';
const jit = [cs + 'allow-jit'], loadModules = cs + 'disable-library-validation', writableCode = cs + 'allow-unsigned-executable-memory';
const claude = 'resources/harnesses/claude-code-bin/darwin-x64/claude', codex = 'resources/harnesses/codex-package-bin/darwin-x64/bin/codex';
const pi = 'resources/harnesses/pi-bin/darwin-x64/pi', voice = 'resources/harnesses/codex-package-bin/darwin-x64/codex-resources/voice/bin/codex-voice-host';
const vendorSigned: Record<string, string[]> = {
  'bin/node': [...jit, writableCode, loadModules, cs + 'allow-dyld-environment-variables', cs + 'disable-executable-page-protection', 'com.apple.security.get-task-allow'],
  [claude]: [writableCode, appleEvents, ...jit, microphone, loadModules],
  [codex]: [...jit, writableCode], [codex + '-code-mode-host']: [...jit, writableCode], [codex + '-exec-server']: [], [voice]: [microphone], [pi]: [],
};
const pe = Buffer.alloc(128);
pe.write('MZ'); pe.writeUInt32LE(64, 60); pe.write('PE', 64); pe.writeUInt16LE(0x8664, 68);
async function put(root: string, name: string, data: Buffer | string) {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data);
  return file;
}
const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const pinned = async (file: string) => ({ file, sha256: await digest(file) });

async function build(t: TestContext, win: boolean) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'Host inputs ')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'unsigned'), out = path.join(dir, 'signed');
  const electron = win ? 'resources/credential-runtime/electron.exe' : 'resources/credential-runtime/E.app/Contents/MacOS/E';
  await put(root, electron, win ? pe : macho);
  await put(root, win ? 'bin/node.exe' : 'bin/node', win ? pe : macho);
  await put(root, win ? 'cindy-host.cmd' : 'cindy-host', 'launcher');
  await put(root, 'bin/host.mjs', 'entry');
  await put(root, win ? helper : 'resources/native/vec0.dylib', win ? pe : macho);
  if (!win) await put(root, observer, macho);
  if (!win) await put(root, 'resources/credential-runtime/E.app/Contents/Frameworks/F.framework/Versions/A/F', macho);
  if (win) {
    await put(root, 'resources/chromium/chrome.exe', pe);
    await put(root, 'resources/chromium/ffmpeg.dll', pe);
    await put(root, 'resources/test.node', pe);
  }
  await put(root, 'release.json', JSON.stringify({ ...base, platform: win ? 'win32' : 'darwin',
    electronBinary: win ? electron.replaceAll('/', '\\') : electron }));
  await writeChecksums(root);
  return { root, out, release: { ...base }, inventorySha256: await digest(path.join(root, 'SHA256SUMS.json')) };
}

test('GitLab 主仓提交和打包流水线须成对，GitHub 始终使用当前运行身份', () => {
  const env = { CINDY_HOST_VERSION: base.version, CINDY_HOST_COMMIT: base.commit, CINDY_HOST_RUN_ID: base.runId };
  assert.deepEqual(releaseIdentity({}, '0.0.0'), { version: '0.0.0' });
  assert.deepEqual(releaseIdentity(env, '0.0.0'), { version: base.version, commit: base.commit, runId: base.runId });
  assert.deepEqual(releaseIdentity({ ...env, GITHUB_ACTIONS: 'true', GITHUB_SHA: 'b'.repeat(40), GITHUB_RUN_ID: '3' }, '0.0.0'),
    { version: base.version, commit: 'b'.repeat(40), runId: '3' });
  for (const change of [{ CINDY_HOST_RUN_ID: undefined }, { CINDY_HOST_COMMIT: '' }, { CINDY_HOST_RUN_ID: '0' }])
    assert.throws(() => releaseIdentity({ ...env, ...change }, '0.0.0'));
});

async function bundleable(input: Awaited<ReturnType<typeof build>>) {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0); header.writeUInt32LE(0x01000007, 4); header.writeUInt32LE(2, 12);
  await put(input.root, observer, header);
  for (const name of ['bin/node', observer]) await chmod(path.join(input.root, name), 0o755);
  const release = await json(path.join(input.root, 'release.json'));
  await put(input.root, 'release.json', JSON.stringify({ ...release, modules: process.versions.modules }));
  await reseal(input);
}

async function reseal(input: { root: string; inventorySha256: string }) {
  await writeChecksums(input.root);
  input.inventorySha256 = await digest(path.join(input.root, 'SHA256SUMS.json'));
}

const entitlementsXml = (entries: string) => '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' + entries + '</dict></plist>\n';
const granted = (keys: string[]) => entitlementsXml(keys.map(key => '<key>' + key + '</key><true/>').join(''));

async function apple(t: TestContext, fault = '') {
  const input = await build(t, false);
  const app = path.join(path.dirname(input.out), 'Desktop.app'), main = 'Contents/MacOS/Cindy';
  await put(app, main, macho);
  const desktop = { app, main, identifier: 'com.xd.cindycn', sha256: (await inventory(app)).digest };
  const config = { ...input, team, desktop };
  const signed: string[] = [], calls: string[] = [];
  const root = path.join(input.out, 'host');
  const entitlements = new Map(Object.entries(vendorSigned).map(([name, keys]) => [name, granted(keys)]));
  const run: Runner = (file, args) => {
    const name = args.at(-1)!;
    if (file.endsWith('/ditto')) writeFileSync(name, 'Host zip');
    else if (file.endsWith('/lipo')) return 'x86_64';
    else if (args.includes('--sign')) {
      assert.equal(file, '/usr/bin/codesign');
      assert(args.includes('--timestamp') && args[args.indexOf('--options') + 1] === 'runtime');
      if (!/\.(app|framework)$/.test(name)) appendFileSync(name, 'signed');
      const relative = path.relative(root, name).split(path.sep).join('/');
      signed.push(relative);
      const program = relative.endsWith('.app') ? relative + '/Contents/MacOS/' + path.basename(relative, '.app') : relative;
      if (args.includes('--entitlements')) entitlements.set(program, readFileSync(args[args.indexOf('--entitlements') + 1], 'utf8'));
      else if (!args.includes('--preserve-metadata=entitlements')) entitlements.delete(program);
    } else if (args.includes('--entitlements')) {
      assert.deepEqual(args.slice(0, -1), ['-d', '--entitlements', '-', '--xml']);
      return (entitlements.get(path.relative(root, name).split(path.sep).join('/')) ?? '') + 'Executable=' + name + '\n';
    } else if (args.includes('-d')) {
      const id = name.startsWith(app) ? desktop.identifier : path.basename(name) === 'node' ? 'com.xd.cindy.host.node' : 'org.test';
      return ['Identifier=' + id, 'TeamIdentifier=' + (fault === 'identity' ? 'WRONG' : team),
        'CodeDirectory v=20500 size=1 flags=0x10000(runtime)', 'Timestamp=2026-01-01', 'CDHash=' + 'd'.repeat(40),
        'Hash type=sha256 size=32'].join('\n');
    } else assert(args.includes('--verify') || args.includes('validate') || args.includes('--assess'));
    return '';
  };
  function spawn(file: string, args: string[]) {
    assert.equal(file, '/usr/bin/xcrun');
    assert.equal(args[0], 'notarytool');
    calls.push(args[1]);
    const response = args[1] === 'submit' ? { status: 'Accepted', id: 'apple-id' } : {
      status: 'Accepted', jobId: 'apple-id', sha256: createHash('sha256').update(readFileSync(path.join(input.out, 'host.zip'))).digest('hex'),
      ticketContents: fault === 'slice' ? [] : [{ arch: 'x86_64', digestAlgorithm: 'SHA-256', cdhash: 'd'.repeat(40) }],
    };
    return { status: 0, stdout: JSON.stringify(response), stderr: '' };
  }
  const deps = { run, identity: { teamId: team, applePassword: 'fixture', signIdentity: 'test', appleId: 'test' },
    notary: { spawnCommand: spawn as unknown as typeof import('node:child_process').spawnSync } };
  return { root, config, deps, signed, calls, entitlements };
}

async function engines(input: Awaited<ReturnType<typeof apple>>) {
  for (const name of Object.keys(vendorSigned)) await put(input.config.root, name, macho);
  await reseal(input.config);
  return input;
}

test('重签后各程序保留需要的系统权限，其他程序没有额外权限', async t => {
  const { root, config, deps, calls, entitlements } = await engines(await apple(t));
  await mac(config, deps);
  const electron = 'resources/credential-runtime/E.app/Contents/MacOS/E';
  const expected: Record<string, string[]> = { ...vendorSigned, 'bin/node': [...jit, loadModules], [pi]: jit, [electron]: jit };
  const { binaries } = await inventory(root);
  assert(Object.keys(expected).every(name => binaries.includes(name)) && binaries.length > Object.keys(expected).length);
  for (const name of binaries) {
    const keys = [...(entitlements.get(name) ?? '').matchAll(/<key>([^<]+)<\/key><true\/>/g)].map(match => match[1]);
    assert.deepEqual(keys.sort(), [...(expected[name] ?? [])].sort(), name);
  }
  assert.deepEqual(calls, ['submit', 'log']);
});

for (const [fault, name, original, reason] of [
  ['claude 新增没见过的权限', claude, granted([...vendorSigned[claude], cs + 'allow-dyld-environment-variables']), /Unexpected vendor entitlement: .*claude com\.apple\.security\.cs\.allow-dyld-environment-variables/],
  ['codex 附带程序新增没见过的权限', codex + '-exec-server', granted(['com.apple.security.device.camera']), /Unexpected vendor entitlement: .*codex-exec-server/],
  ['pi 开始自带别的权限', pi, granted([appleEvents]), /Unexpected vendor entitlement: .*pi com/],
  ['权限的值不是允许', codex, entitlementsXml('<key>' + jit[0] + '</key><true/><key>' + microphone + '</key><false/>'), /Unexpected entitlement value: .*codex/],
  ['权限内容读不懂', codex, '<plist version="1.0"><array/></plist>', /Unreadable entitlements: .*codex/],
  ['codex 代码模式没有即时编译', codex + '-code-mode-host', granted([writableCode]), /Missing vendor entitlement: .*codex-code-mode-host/],
  ['claude 读不到任何权限', claude, '', /Missing vendor entitlement: .*claude/],
] as const) {
  test('厂商程序的权限和预期不符时，签名前就停：' + fault, async t => {
    const { config, deps, signed, calls, entitlements } = await engines(await apple(t));
    entitlements.set(name, original);
    await assert.rejects(mac(config, deps), reason);
    assert.deepEqual([signed, calls], [[], []]);
  });
}

for (const [fault, name, keys] of [
  ['claude 少一项', claude, vendorSigned[claude].slice(1)], ['pi 少了即时编译', pi, []], ['Node 少了加载第三方模块', 'bin/node', jit],
  ['Node 多出调试权限', 'bin/node', [...jit, loadModules, 'com.apple.security.get-task-allow']], ['codex 多一项', codex, [...vendorSigned[codex], microphone]],
  ['没有权限的程序多一项', observer, jit],
] as const) {
  test('签后读回的权限不对就停，不提交公证：' + fault, async t => {
    const { root, config, deps, calls, entitlements } = await engines(await apple(t));
    const run: Runner = (file, args) => {
      const result = deps.run(file, args);
      if (args.includes('--sign') && args.at(-1) === path.join(root, name)) entitlements.set(name, granted([...keys]));
      return result;
    };
    await assert.rejects(mac(config, { ...deps, run }), new RegExp('Wrong entitlements after signing: ' + name));
    assert.deepEqual(calls, []);
  });
}

test('构建副本仅接受与 LFS 指针匹配的真实扩展且保持原指针', async t => {
  const { root } = await build(t, false);
  const binary = path.join(root, 'resources/native/vec0.dylib');
  const pointer = await put(root, 'pointer', 'version https://git-lfs.github.com/spec/v1\noid sha256:' + await digest(binary) + '\nsize 4\n');
  const original = await digest(pointer), dest = path.join(root, 'copy');
  await assert.rejects(stageSqliteVec(pointer, dest, path.join(root, 'bin/host.mjs')), /Unexpected sqlite-vec/);
  await stageSqliteVec(pointer, dest, binary);
  assert.equal(await digest(dest), await digest(binary));
  assert.equal(await digest(pointer), original);
});

test('未签原件包含 LFS 指针时在提交公证前拒绝', async t => {
  const { config, deps, calls } = await apple(t);
  await put(config.root, 'resources/native/vec0.dylib', 'version https://git-lfs.github.com/spec/v1');
  await writeChecksums(config.root);
  config.inventorySha256 = await digest(path.join(config.root, 'SHA256SUMS.json'));
  await assert.rejects(mac(config, deps), /Missing Mach-O/);
  assert.deepEqual(calls, []);
});

test('未签原件缺少进程树观测程序时在签名和公证前拒绝', async t => {
  const { config, deps, signed, calls } = await apple(t);
  await rm(path.join(config.root, observer));
  await writeChecksums(config.root);
  config.inventorySha256 = await digest(path.join(config.root, 'SHA256SUMS.json'));
  await assert.rejects(mac(config, deps), /Missing Mach-O: resources\/native\/cindy-tree-observer/);
  assert.deepEqual(signed, []);
  assert.deepEqual(calls, []);
});

test('Mac 嵌套签名、票据和签后摘要经 verifyRelease 往返，脚本也受保护', async t => {
  const { root, config, deps, signed, calls } = await apple(t);
  const hash = await mac(config, deps);
  const file = path.join(config.out, 'releasePolicy.json');
  assert.equal(hash, await digest(file));
  const policy: Policy = await json(file);
  assert.deepEqual(calls, ['submit', 'log']);
  assert.deepEqual((await readdir(config.out)).sort(), ['host', 'host.zip', 'host.zip.sha256', 'jit.plist', 'node.plist', 'notary-log.json',
    'notary-submission.json', 'notary-submission.json.sha256', 'releasePolicy.json', 'releasePolicy.json.sha256']);
  assert.deepEqual(Object.keys(policy), [...Object.keys(base), 'payloadSha256', 'signers', 'ticket', 'desktop']);
  assert.deepEqual(await json(path.join(config.out, 'notary-submission.json')), { id: 'apple-id', status: 'Accepted' });
  const bundle = 'resources/credential-runtime/E.app', framework = bundle + '/Contents/Frameworks/F.framework';
  assert.deepEqual(signed, ['bin/node', framework + '/Versions/A/F', bundle + '/Contents/MacOS/E',
    observer, 'resources/native/vec0.dylib', framework, bundle]);
  assert.equal(policy.payloadSha256, (await inventory(root)).digest);
  assert.notEqual(await digest(path.join(root, 'SHA256SUMS.json')), config.inventorySha256);
  const resealed = await json(path.join(root, 'SHA256SUMS.json'));
  assert.equal(resealed[observer], await digest(path.join(root, observer)));
  assert.notEqual(resealed[observer], (await json(path.join(config.root, 'SHA256SUMS.json')))[observer]);
  await verified(root, base, 'darwin');
  await verifyRelease(root, policy, deps.run);
  await writeFile(policy.ticket!.submission, 'wrong archive');
  await assert.rejects(verifyRelease(root, policy, deps.run));
  await put(root, 'cindy-host', 'changed');
  await assert.rejects(verifyRelease(root, policy, deps.run), /Wrong release payload/);
});

for (const fault of ['identity', 'slice', 'unsigned digest', 'missing run']) {
  test('Mac 拒发合格证 ' + fault, async t => {
    const { config, deps, calls } = await apple(t, fault);
    if (fault === 'unsigned digest') await put(config.root, 'bin/node', 'tampered');
    if (fault === 'missing run') delete (config.release as Partial<Release>).runId;
    await assert.rejects(mac(config, deps), /Unexpected Apple identity|Missing Host ticket slice|Host inventory mismatch|assert/i);
    if (fault !== 'slice') assert.equal(calls.length, 0);
    await assert.rejects(readFile(path.join(config.out, 'releasePolicy.json')), { code: 'ENOENT' });
  });
}

async function hostOnly(t: TestContext, fault = '') {
  const signing = await apple(t, fault);
  await bundleable(signing.config);
  const { desktop, ...config } = signing.config;
  return { ...signing, config, desktop };
}

function watchKeys(t: TestContext) {
  const keys: KeyObject[] = [], output: string[] = [];
  const generate = crypto.generateKeyPairSync as (type: string) => { publicKey: KeyObject; privateKey: KeyObject };
  const mocked = t.mock.method(crypto, 'generateKeyPairSync', ((type: string) => {
    const pair = generate(type);
    keys.push(pair.privateKey);
    return pair;
  }) as unknown as typeof crypto.generateKeyPairSync);
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  for (const method of ['log', 'info', 'warn', 'error'] as const)
    t.mock.method(console, method, (...args: unknown[]) => { output.push(args.map(String).join(' ')); });
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
    t.mock.method(stream, 'write', ((...args: unknown[]) => { output.push(Buffer.from(args[0] as string).toString('latin1')); return write(...args); }) as typeof stream.write);
  }
  async function assertSecret(out: string, ...texts: string[]) {
    assert.equal(keys.length, 1);
    const der = keys[0].export({ type: 'pkcs8', format: 'der' }), seed = der.subarray(-32);
    const needles = ['PRIVATE KEY', ...[der, seed].flatMap(b => [b, ...(['hex', 'base64', 'base64url'] as const).map(e => b.toString(e))])];
    const kept: [string, Buffer][] = [['log', Buffer.from([...output, ...texts].join('\n'))]];
    for (const item of await readdir(out, { recursive: true, withFileTypes: true }))
      if (item.isFile()) kept.push([item.name, readFileSync(path.join(item.parentPath, item.name))]);
    for (const [name, bytes] of kept) for (const needle of needles) assert(!bytes.includes(needle), 'Private key kept in ' + name);
  }
  return { keys, assertSecret };
}

function preflight(out: string, sha256: string, commit = base.commit, key = 'acceptance-only.pem') {
  const script = fileURLToPath(new URL('../../apps/desktop/scripts/check-managed-host.mts', import.meta.url));
  return spawnSync(process.execPath, ['--import', 'tsx', script, '--host', path.join(out, 'host'), '--key', path.join(out, key), '--sha256', sha256,
    '--commit', commit, '--platform', 'darwin', '--arch', base.arch, '--version', base.version, '--region', base.region], { encoding: 'utf8' });
}

test('没有 Desktop 时先签好 Host，打包端的现有预检直接通过，一次性私钥不留下', async t => {
  const { config, deps, calls, root } = await hostOnly(t);
  const { assertSecret } = watchKeys(t);
  const hash = await mac(config, deps);
  assert.deepEqual(calls, ['submit', 'log']);
  const pinnedFiles = ['acceptance-only.json', 'acceptance-only.pem', 'host.sig', 'host.zip', 'notary-log.json', 'notary-submission.json'];
  assert.deepEqual((await readdir(config.out)).sort(), ['host', 'jit.plist', 'node.plist', ...pinnedFiles.flatMap(name => [name, name + '.sha256'])].sort());
  for (const name of pinnedFiles)
    assert.equal(await readFile(path.join(config.out, name + '.sha256'), 'utf8'), await digest(path.join(config.out, name)) + '  ' + name + '\n');
  const receipt = path.join(config.out, 'acceptance-only.json');
  assert.equal(hash, await digest(receipt));
  const inventorySha256 = await digest(path.join(root, 'SHA256SUMS.json'));
  assert.notEqual(inventorySha256, config.inventorySha256);
  assert.deepEqual(await json(receipt), {
    purpose: 'isolated-acceptance-only', notice: '只供隔离验收，不得用于正式发布', releaseAuthorized: false, ...base,
    platform: 'darwin', modules: process.versions.modules, inventorySha256, payloadSha256: (await inventory(root)).digest,
    signatureSha256: await digest(path.join(config.out, 'host.sig')), publicKeySha256: await digest(path.join(config.out, 'acceptance-only.pem')),
  });
  assert.equal((await stat(path.join(config.out, 'host.sig'))).size, 64);
  await verified(root, base, 'darwin');
  const checked = preflight(config.out, inventorySha256);
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout), { platform: 'darwin', arch: base.arch, version: base.version, region: base.region,
    sha256: inventorySha256, commit: base.commit, modules: process.versions.modules, packagedLayout: false, releaseAuthorized: false });
  assert.notEqual(preflight(config.out, inventorySha256, 'a'.repeat(40)).status, 0);
  assert.notEqual(preflight(config.out, config.inventorySha256).status, 0);
  await assertSecret(config.out, checked.stdout, checked.stderr);
});

test('内嵌打包完成后单独生成合格证，不重签 Host，内嵌了别的 Host 时拒绝', async t => {
  const { config, deps, desktop, root, signed, calls } = await hostOnly(t);
  await mac(config, deps);
  const before = (await inventory(root)).digest, signatures = signed.length;
  const embedded = path.join(desktop.app, 'Contents/Resources/cindy-host');
  cpSync(root, embedded, { recursive: true });
  await put(desktop.app, 'Contents/Resources/cindy-source.json', JSON.stringify({ sourceCommit: base.commit }));
  const linked = path.join(path.dirname(config.out), 'linked');
  await symlink(path.dirname(desktop.app), linked);
  const run: Runner = (file, given) => {
    const args = given.map(value => value.replace(linked, path.dirname(desktop.app))), name = args.at(-1)!;
    if (args.includes('-d') && name.startsWith(desktop.app) && !name.endsWith(desktop.main)) return deps.run(file, args).replace(desktop.identifier, 'org.test');
    return deps.run(file, args);
  };
  const dir = path.dirname(config.out), qa = { directory: '/qa/release', app: '/qa/Cindy.app' };
  const input = { release: { ...base }, team, signed: config.out, out: path.join(dir, 'policy'), qa,
    receiptSha256: await digest(path.join(config.out, 'acceptance-only.json')),
    desktop: { ...desktop, sha256: (await inventory(desktop.app)).digest } };
  const hash = await macPolicy(input, run);
  const file = path.join(input.out, 'releasePolicy.json');
  assert.equal(hash, await digest(file));
  assert.deepEqual((await readdir(input.out)).sort(), ['acceptance-only.json', 'releasePolicy.json', 'releasePolicy.json.sha256']);
  assert.equal(await digest(path.join(input.out, 'acceptance-only.json')), input.receiptSha256);
  assert.equal(signed.length, signatures);
  assert.deepEqual(calls, ['submit', 'log']);
  assert.equal((await inventory(root)).digest, before);
  const policy: Policy = await json(file);
  assert.equal(policy.payloadSha256, before);
  assert.deepEqual([policy.ticket!.log, policy.ticket!.submission, policy.desktop!.app],
    ['/qa/release/notary-log.json', '/qa/release/host.zip', '/qa/Cindy.app']);
  policy.ticket!.log = path.join(config.out, 'notary-log.json');
  policy.ticket!.submission = path.join(config.out, 'host.zip');
  policy.desktop!.app = desktop.app;
  await verifyRelease(root, policy, run);
  const retry = { ...input, out: path.join(dir, 'rejected') };
  await put(root, 'cindy-host', 'another build');
  await writeChecksums(root);
  await assert.rejects(macPolicy(retry, run), /Artifact SHA-256 mismatch/);
  await put(root, 'cindy-host', 'launcher');
  await writeChecksums(root);
  await chmod(path.join(root, 'bin/node'), 0o644);
  await assert.rejects(macPolicy(retry, run), /Host changed after signing/);
  await chmod(path.join(root, 'bin/node'), 0o755);
  await assert.rejects(macPolicy({ ...retry, receiptSha256: 'a'.repeat(64) }, run), /Artifact SHA-256 mismatch/);
  await macPolicy({ ...input, out: path.join(dir, 'restored'), desktop: { ...input.desktop, app: path.join(linked, path.basename(desktop.app)) } }, run);
  const damaged: [RegExp, () => Promise<unknown>][] = [
    [/Invalid managed Host release/, () => put(embedded, 'SHA256SUMS.json', '{}')],
    [/Invalid managed Host release/, () => put(embedded, 'bin/host.mjs', 'changed')],
    [/Invalid managed Host release/, () => put(embedded, 'bin/extra.mjs', 'extra')],
    [/Invalid managed Host release/, () => rm(path.join(embedded, 'bin/host.mjs'))],
    [/Embedded Host differs/, () => chmod(path.join(embedded, 'cindy-host'), 0o755)],
    [/Embedded Host differs/, () => chmod(path.join(embedded, 'bin'), 0o700)],
    [/Embedded Host differs/, () => mkdir(path.join(embedded, 'bin/empty'))],
    [/Invalid managed Host release/, () => put(desktop.app, 'Contents/Resources/cindy-source.json', JSON.stringify({ sourceCommit: 'a'.repeat(40) }))],
  ];
  for (const [reason, damage] of damaged) {
    await damage();
    retry.desktop = { ...desktop, sha256: (await inventory(desktop.app)).digest };
    await assert.rejects(macPolicy(retry, run), reason, String(damage));
    await rm(embedded, { recursive: true });
    cpSync(root, embedded, { recursive: true });
  }
  await assert.rejects(readdir(retry.out), { code: 'ENOENT' });
});

test('正式发布也用一次性密钥，标准输出留给清单摘要，合格证认同一份交付单', async t => {
  const { config, deps, desktop, root } = await hostOnly(t);
  await assert.rejects(macRelease({ ...config, desktop }, deps), /accepts no other fields/);
  const { assertSecret } = watchKeys(t);
  const inventorySha256 = await macRelease(config, deps);
  assert.equal((console.log as unknown as ReturnType<typeof t.mock.fn>).mock.callCount(), 0);
  assert.equal(inventorySha256, await digest(path.join(root, 'SHA256SUMS.json')));
  const receipt = path.join(config.out, 'release-signing.json'), { purpose, notice, ...issued } = await json(receipt);
  const receiptSha256 = await digest(receipt);
  assert.equal(purpose, 'release-signing');
  assert.match(notice, /签好不等于可以发布/);
  assert.deepEqual(issued, { releaseAuthorized: false, ...base, platform: 'darwin', modules: process.versions.modules, inventorySha256,
    payloadSha256: (await inventory(root)).digest, signatureSha256: await digest(path.join(config.out, 'host.sig')),
    publicKeySha256: await digest(path.join(config.out, 'release-signing.pem')) });
  assert((await readdir(config.out)).every(name => !name.startsWith('acceptance-only')));
  assert.equal(preflight(config.out, inventorySha256, base.commit, 'release-signing.pem').status, 0);
  await assertSecret(config.out);
  cpSync(root, path.join(desktop.app, 'Contents/Resources/cindy-host'), { recursive: true });
  await put(desktop.app, 'Contents/Resources/cindy-source.json', JSON.stringify({ sourceCommit: base.commit }));
  const run: Runner = (file, args) => {
    const name = args.at(-1)!, nested = args.includes('-d') && name.startsWith(desktop.app) && !name.endsWith(desktop.main);
    return nested ? deps.run(file, args).replace(desktop.identifier, 'org.test') : deps.run(file, args);
  };
  const out = path.join(path.dirname(config.out), 'policy');
  const input = { release: { ...base }, team, signed: config.out, out, receiptSha256,
    desktop: { ...desktop, sha256: (await inventory(desktop.app)).digest } };
  await macPolicy(input, run);
  assert.deepEqual((await readdir(out)).sort(), ['release-signing.json', 'releasePolicy.json', 'releasePolicy.json.sha256']);
  await rename(receipt, path.join(config.out, 'acceptance-only.json'));
  await assert.rejects(macPolicy({ ...input, out: out + ' renamed' }, run), /Receipt renamed/);
});

test('正式发布按区域取签名账号，和 Desktop 用同一份配置', { skip: process.platform !== 'darwin' && '只在 macOS 上签名' }, async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'host-account-')));
  t.after(() => rm(dir, { recursive: true }));
  const regions = await json(fileURLToPath(new URL('../../apps/desktop/scripts/release-regions.json.example', import.meta.url)));
  for (const [region, teamId] of [['cn', team], ['global', 'KLMNOPQRST']] as const)
    regions[region].macSigning = { appleId: 'fake@example.test', teamId, signIdentity: 'Fake ' + teamId, appPasswordEnv: 'FAKE_APPLE_PASSWORD' };
  const env = { ...process.env, FAKE_APPLE_PASSWORD: 'fake', CINDY_RELEASE_REGIONS_FILE: await put(dir, 'regions.json', JSON.stringify(regions)) };
  for (const key of ['APPLE_ID', 'APPLE_TEAM_ID', 'APPLE_SIGN_IDENTITY', 'APPLE_APP_PASSWORD']) delete (env as NodeJS.ProcessEnv)[key];
  const script = fileURLToPath(new URL('release.mts', import.meta.url));
  for (const [region, expected] of [['cn', /ENOENT.*missing-host/], ['global', /AssertionError/]] as const) {
    const config = { release: { ...base, region }, root: path.join(dir, 'missing-host'), inventorySha256: 'a'.repeat(64), out: path.join(dir, region), team };
    const signed = spawnSync(process.execPath, ['--import', 'tsx', script, 'mac-release', await put(dir, region + '.json', JSON.stringify(config))], { env, encoding: 'utf8' });
    assert.deepEqual([signed.status, signed.stdout], [1, '']);
    assert.match(signed.stderr, expected);
  }
});

test('打包端不会接受的 Host 在签名和公证前就拒绝', async t => {
  for (const [name, content] of [[observer, macho], ['release.json', { modules: '1' }]] as const) {
    const { config, deps, signed, calls } = await hostOnly(t);
    const file = path.join(config.root, name);
    await writeFile(file, Buffer.isBuffer(content) ? content : JSON.stringify({ ...await json(file), ...content }));
    await reseal(config);
    await assert.rejects(mac(config, deps), /Invalid managed Host release/);
    assert.deepEqual([signed, calls], [[], []]);
  }
  const { config, deps, signed } = await hostOnly(t);
  for (const extra of [{ qa: { directory: '/qa', app: '/qa/Cindy.app' } }, { desktop: undefined }, { dekstop: {} }])
    await assert.rejects(mac({ ...config, ...extra }, deps), /accepts no other fields/);
  assert.deepEqual(signed, []);
});

test('没有 Desktop 时签名身份、公证切片或最后复核不通过都不给出交付单', async t => {
  for (const [fault, reason] of [['identity', /Unexpected Apple identity/], ['slice', /Missing Host ticket slice/]] as const) {
    const { config, deps } = await hostOnly(t, fault);
    await assert.rejects(mac(config, deps), reason);
    const names = await readdir(config.out);
    assert(!names.includes('host.sig') && !names.includes('acceptance-only.json'), fault);
  }
  for (const [resealed, reason] of [[false, /Invalid managed Host release/], [true, /Host changed after verification/]] as const) {
    const { config, deps, root } = await hostOnly(t);
    const run: Runner = (file, args) => {
      if (file.endsWith('/lipo')) {
        const manifest = path.join(root, 'SHA256SUMS.json'), changed = 'changed after inventory';
        writeFileSync(path.join(root, 'cindy-host'), changed);
        const sums = { ...JSON.parse(readFileSync(manifest, 'utf8')), 'cindy-host': createHash('sha256').update(changed).digest('hex') };
        if (resealed) writeFileSync(manifest, JSON.stringify(sums, null, 2) + '\n');
      }
      return deps.run(file, args);
    };
    await assert.rejects(mac(config, { ...deps, run }), reason);
    const names = await readdir(config.out);
    assert(!names.includes('host.sig') && !names.includes('acceptance-only.pem') && !names.includes('acceptance-only.json'));
  }
  const { config, deps } = await hostOnly(t);
  const { assertSecret } = watchKeys(t);
  const run: Runner = (file, args) => {
    if (file.endsWith('/lipo')) writeFileSync(path.join(config.out, 'acceptance-only.pem'), 'occupied');
    return deps.run(file, args);
  };
  const failure = await mac(config, { ...deps, run }).then(() => assert.fail('replaced an existing key'), (error: Error) => error);
  assert.match(failure.message, /EEXIST/);
  await assert.rejects(readFile(path.join(config.out, 'acceptance-only.json')), { code: 'ENOENT' });
  await assertSecret(config.out, String(failure.stack), JSON.stringify(failure));
});

async function windows(t: TestContext) {
  const config = await build(t, true);
  const dir = path.dirname(config.out), installed = path.join(dir, 'installed'), patch = path.join(dir, 'patch');
  for (const root of [installed, patch]) {
    for (const name of ['Cindy.exe', helper, 'resources/cindy-updater.exe']) await put(root, name, pe);
  }
  await put(installed, 'Uninstall Cindy.exe', pe);
  await put(installed, 'resources/remote-daemon/release/native/cindy-remote-media.exe', pe);
  const setup = await pinned(await put(dir, 'Installer.exe', pe));
  const update = await pinned(await put(dir, 'win.zip', 'update'));
  const publisher = { subject: 'Test', fingerprint: 'f'.repeat(64) };
  const roles = ['setup', 'desktop', 'helper', 'node', 'credential-runtime', 'uninstaller', 'updater'];
  const policy = Object.fromEntries(roles.map(role => [role, [publisher]]));
  const env = { CI_JOB_ID: '123', CI_PIPELINE_ID: base.runId, CI_PROJECT_PATH: 'smash/cindy-build', GITLAB_CI: 'true',
    CINDY_HOST_COMMIT: base.commit, DESKTOP_REGION: base.region, CINDY_HOST_WINDOWS_SIGN_CMD: path.join(dir, 'Sign Tool.exe'),
    CINDY_QUALIFICATION_SIGNTOOL: path.join(dir, 'sdk.exe') };
  const files: string[] = [];
  const run: Runner = (command, args) => {
    if (command === env.CINDY_HOST_WINDOWS_SIGN_CMD) {
      assert.equal(args.length, 1);
      files.push(path.relative(path.join(config.out, 'host'), args[0]).split(path.sep).join('/'));
      appendFileSync(args[0], 'signed');
    } else {
      assert.equal(command, 'tar');
      if (args[0] === '-czf') writeFileSync(args[1], 'host archive');
      else cpSync(args[1].endsWith('.zip') ? patch : path.join(config.out, 'host'), args[3], { recursive: true });
    }
    return '';
  };
  const tools: Parameters<typeof windowsStop>[1] = {
    env, run, tar: 'tar',
    inspect: () => [{ ...publisher, index: 0, selfIssued: false, timestamp: '2026-01-01T12:00:00Z' }],
    async lifecycle(candidate, file) {
      assert.equal(readFileSync(path.join(candidate.root, 'bin/node.exe')).subarray(-6).toString(), 'signed');
      const timeline = ['sealed-h0', 'sealed-h1'].map(stage => ({
        stage, detail: { eof: true, lost: [0, 0, 0], members: ['1/1', '2/2', '3/3', '4/4'] },
      }));
      await writeFile(file, JSON.stringify({ ...candidate, status: 'passed', endpointsWithdrawn: 2,
        originalSessionRead: true, unrelatedSurvived: true, timeline }));
    },
  };
  async function produce() {
    const signing = { ...config, policy };
    const sha256 = await signWindows(signing, tools);
    const stop = { release: base, policy, host: { file: path.join(config.out, 'host.tar.gz'), sha256 },
      attempt: 1, out: path.join(dir, 'stop') };
    const hash = await windowsStop(stop, tools);
    const folder = path.join(stop.out, 'windows-managed-stop-cn');
    const receipt = await pinned(path.join(folder, 'windows-lifecycle.json'));
    const producer = { file: path.join(folder, 'producer.json'), sha256: hash };
    return { ...stop, source: { provider: 'gitlab' as const, producer }, out: path.join(dir, 'qa'), setup, update, installed, receipt };
  }
  return { files, tools, produce, config, policy };
}

test('Windows 签名钩子逐项调用，GitLab 回执与签名索引由现有验收端完整复核', async t => {
  const { files, produce, tools } = await windows(t);
  const input = await produce();
  assert.deepEqual(files, ['bin/node.exe', 'resources/chromium/chrome.exe', 'resources/credential-runtime/electron.exe',
    'resources/test.node', helper]);
  const { out, installed, source } = input;
  const hash = await windowsIndex(input, tools);
  assert.equal(hash, await digest(path.join(out, 'index.json')));
  const index: Index = await json(path.join(out, 'index.json'));
  const host = path.join(out, 'host');
  assert.equal(index.hostFiles['bin/node.exe'], await digest(path.join(host, 'bin/node.exe')));
  assert.equal(index.candidate.host, await digest(path.join(out, 'host.tar.gz')));
  assert(index.entries.filter(e => /\.exe$/i.test(e.path)).every(e => e.role !== 'inventory-only' && index.policy[e.role].length > 0));
  const receipt = await json(input.receipt.file);
  const noNetwork = async () => assert.fail('unexpected metadata request');
  const pin = source.producer.sha256;
  await verifyOrigin(index, receipt, noNetwork, pin);
  await assert.rejects(verifyOrigin(index, receipt, noNetwork), /Missing independent/);
  await assert.rejects(verifyOrigin(index, receipt, noNetwork, '0'.repeat(64)), /Wrong GitLab/);
  await assert.rejects(verifyOrigin(index, { ...receipt, sha256: '0'.repeat(64) }, noNetwork, pin));
  await assert.rejects(verifyOrigin({ ...index, artifactId: '1' }, receipt, noNetwork, pin), /wrong-gitlab-job/);
  const roots = { host, setup: path.join(out, 'Setup.exe'), installed, update: path.join(out, 'update') };
  const audit = () => auditPackages(roots, index.entries, index.policy, 'fixture', tools.inspect);
  assert.equal((await audit()).status, 'passed');
  await put(host, 'bin/node.exe', pe);
  await assert.rejects(audit(), /file-digest/);
});

test('GitHub 仍要求 workflow_run、提交、区域和对应 Windows 作业时段', async t => {
  const { produce, tools } = await windows(t);
  const input = await produce();
  await windowsIndex({ ...input, source: { provider: 'github', artifactId: '666' } }, tools);
  const index = await json(path.join(input.out, 'index.json'));
  const receipt = await json(input.receipt.file);
  const routes: string[] = [];
  const meta = { name: 'windows-managed-stop-cn', created_at: '2026-01-01T00:30Z', workflow_run: { id: 812, head_sha: base.commit },
    jobs: [{ run_attempt: 1, labels: ['windows-2025'], started_at: '2026-01-01T00:00Z', completed_at: '2026-01-01T01:00Z' }] };
  await verifyOrigin(index, receipt, async route => { routes.push(route); return meta; });
  assert.deepEqual(routes, ['artifacts/666', 'runs/812/attempts/1/jobs?per_page=100']);
  for (const change of [{ name: 'windows-managed-stop-global' }, { workflow_run: { id: 813, head_sha: base.commit } },
    { workflow_run: { id: 812, head_sha: 'a'.repeat(40) } }, { jobs: [] }])
    await assert.rejects(verifyOrigin(index, receipt, async () => ({ ...meta, ...change })));
  await assert.rejects(verifyOrigin(index, receipt, async () => meta, '0'.repeat(64)));
});

test('Windows 签名身份错误时不发布归档', async t => {
  const { tools, config, policy } = await windows(t);
  await assert.rejects(signWindows({ ...config, policy: { ...policy, node: [{ subject: 'Other', fingerprint: 'a'.repeat(64) }] } },
    tools), /unapproved-publisher/);
  await assert.rejects(readFile(path.join(config.out, 'host.tar.gz')), { code: 'ENOENT' });
});

test('Windows 拒绝错误归档摘要、异区回执、伪造作业、缺失发布者规则', async t => {
  const { tools, produce } = await windows(t);
  const input = await produce();
  const producer = input.source.producer;
  const wrong = await pinned(await put(path.dirname(input.out), 'wrong.json', JSON.stringify({ ...await json(producer.file),
    artifactName: 'windows-managed-stop-global' }, null, 2) + '\n'));
  for (const [i, change] of [
    { setup: { ...input.setup, sha256: 'f'.repeat(64) } }, { host: { ...input.host, sha256: 'e'.repeat(64) } },
    { attempt: 2 }, { source: { ...input.source, producer: wrong } }, { policy: { node: input.policy.node } },
  ].entries()) {
    const out = input.out + i;
    await assert.rejects(windowsIndex({ ...input, ...change, out }, tools));
    await assert.rejects(readFile(path.join(out, 'index.json')), { code: 'ENOENT' });
  }
});
