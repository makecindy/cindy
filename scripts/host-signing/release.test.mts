import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { releaseIdentity, stageSqliteVec, writeChecksums } from '../../apps/host/scripts/host-package-release.ts';
import { inventory, verifyRelease, type Policy } from '../macos-qualification/verify-candidate.mts';
import { auditPackages, digest } from '../windows-qualification/package-checks.ts';
import { verifyOrigin, type Index } from '../windows-qualification/qualification-run.mts';
import { verified, type Release, type Runner } from './common.mts';
import { mac } from './mac.mts';
import { signWindows, windowsIndex, windowsStop } from './windows.mts';

const base = { commit: 'c'.repeat(40), runId: '812', version: '1.2.3', region: 'cn', arch: 'x64' } as const;
const helper = 'resources/tools/windows-atomic-rename/cindy-windows-atomic-rename.exe';
const observer = 'resources/native/cindy-tree-observer';
const team = 'ABCDEFGHIJ';
const macho = Buffer.from('feedfacf', 'hex');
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

async function apple(t: TestContext, fault = '') {
  const input = await build(t, false);
  const app = path.join(path.dirname(input.out), 'Desktop.app'), main = 'Contents/MacOS/Cindy';
  await put(app, main, macho);
  const desktop = { app, main, identifier: 'com.xd.cindycn', sha256: (await inventory(app)).digest };
  const config = { ...input, team, desktop };
  const signed: string[] = [], calls: string[] = [];
  const root = path.join(input.out, 'host');
  const run: Runner = (file, args) => {
    const name = args.at(-1)!;
    if (file.endsWith('/ditto')) writeFileSync(name, 'Host zip');
    else if (file.endsWith('/lipo')) return 'x86_64';
    else if (args.includes('--sign')) {
      assert.equal(file, '/usr/bin/codesign');
      assert(args.includes('--timestamp') && args[args.indexOf('--options') + 1] === 'runtime');
      if (!/\.(app|framework)$/.test(name)) appendFileSync(name, 'signed');
      signed.push(path.relative(root, name).split(path.sep).join('/'));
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
  return { root, config, deps, signed, calls };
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
