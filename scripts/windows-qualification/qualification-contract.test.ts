import { CindyAuthClient } from '@cindy/auth-client';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { readdirSync, renameSync, writeFileSync } from 'node:fs';
import { auditPackages, digest, isInstalledSignTool, verifySignatures } from './package-checks.ts';
import { lockCases, pathRejection, verifyHelper, volume } from './ntfs-helper.ts';
import { checkCredentialCopy, codecReply } from './credential-fixture.ts';
import { startRefreshFixture } from './refresh-fixture.ts';

async function scratch(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'windows-checks-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const primary = { subject: 'fixture publisher', fingerprint: 'a'.repeat(64), selfIssued: false, index: 0, timestamp: '2026-01-01T00:00:00Z' };
const secondary = { ...primary, index: 1, fingerprint: 'b'.repeat(64) };
test('每个签名索引须独立匹配获准角色和时间戳', () => {
  const allowed = [primary, secondary];
  verifySignatures(allowed, allowed);
  for (const change of [{ index: 0 }, { selfIssued: true }, { timestamp: '' }, { subject: 'supplier' }, { fingerprint: 'f'.repeat(64) }])
    assert.throws(() => verifySignatures([primary, { ...secondary, ...change }], allowed));
  assert.throws(() => verifySignatures([], allowed));
});
test('按签后清单验四处实物，含无扩展名 PE、额外 PE 和缺件', async t => {
  const root = await scratch(t);
  const roots = { setup: path.join(root, 'setup.exe'), installed: path.join(root, 'installed'), update: path.join(root, 'update'), host: path.join(root, 'host') };
  const pe = Buffer.alloc(128); pe.write('MZ'); pe.writeUInt32LE(64, 60); pe.write('PE', 64); pe.writeUInt16LE(0x8664, 68);
  const entries: Parameters<typeof auditPackages>[1] = [];
  const policy: Record<string, typeof primary[]> = {};
  for (const area of ['setup', 'installed', 'update', 'host'] as const) {
    if (area !== 'setup') await mkdir(roots[area]);
    for (const role of ({ setup: ['setup'], installed: ['desktop', 'updater', 'helper', 'uninstaller'], update: ['desktop', 'helper'], host: ['node', 'credential-runtime', 'helper'] })[area]) {
      const file = area === 'setup' ? roots.setup : path.join(roots[area], role);
      await writeFile(file, pe); entries.push({ area, path: path.basename(file), role, sha256: await digest(file) }); policy[role] = [primary];
    }
  }
  const audit = () => auditPackages(roots, entries, policy, 'synthetic-sdk', f => path.basename(f) === 'ffmpeg.dll' ? [] : [primary]);
  assert.equal((await audit()).receipts?.length, entries.length);
  assert.equal((await auditPackages(null, entries, policy, null)).status, 'blocked');
  assert.equal((await auditPackages(roots, entries, null, 'sdk')).status, 'blocked');
  const upstream = path.join(roots.installed, 'ffmpeg.dll'); await writeFile(upstream, pe);
  await assert.rejects(audit, /unlisted/);
  const row = { area: 'installed' as const, path: 'ffmpeg.dll', role: 'inventory-only', sha256: await digest(upstream) };
  entries.push(row); assert.deepEqual((await audit()).receipts?.find(e => e.path === row.path), { ...row, signatures: [] });
  row.role = 'desktop'; await assert.rejects(audit, /unsigned/); row.role = 'inventory-only';
  row.sha256 = '0'.repeat(64); await assert.rejects(audit, /file-digest/);
  const junk = Buffer.from('not a PE'); await writeFile(upstream, junk); row.sha256 = await digest(upstream);
  await assert.rejects(audit, /invalid-pe/); await writeFile(upstream, pe); row.sha256 = await digest(upstream);
  for (const name of ['dxil.dll', 'd3dcompiler_47.dll', 'resources/cindy-updater-runtime/vcruntime140_1.dll']) {
    const file = path.join(roots.update, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, pe);
    entries.push({ ...row, area: 'update', path: name });
  }
  assert.equal((await audit()).receipts?.filter(e => e.role === 'inventory-only' && !e.signatures.length).length, 4);
  const fakeHelper = path.join(roots.host, 'helper.exe'); await writeFile(fakeHelper, pe);
  entries.push({ ...row, area: 'host', path: 'helper.exe' }); await assert.rejects(audit, /role-mismatch/);
  entries.pop(); await rm(fakeHelper);
  await writeFile(path.join(roots.host, 'another'), pe); await assert.rejects(audit, /unlisted/);
  await rm(path.join(roots.host, 'another')); await rm(path.join(roots.installed, 'uninstaller')); await assert.rejects(audit, /missing-pe/);
});
test('区分源争锁、放锁重试和目标获准替换', async t => {
  const dir = await scratch(t), source = path.join(dir, 'next'), target = path.join(dir, 'active');
  let locked = '', targetCode = 5, corruptTarget = false;
  const run = () => lockCases(source, target, (a, b) => {
    if (locked === target && corruptTarget) writeFileSync(targetCode ? b : a, 'X');
    if (locked === source || (locked === target && targetCode)) return { status: 1, stderr: '(os error ' + (locked === source ? 32 : targetCode) + ')' };
    renameSync(a, b); return { status: 0, stderr: '' };
  }, async (file, _byte, probe) => { locked = file; try { await probe(); } finally { locked = ''; } });
  for (const [code, targetOutcome] of [[5, 'denied'], [32, 'denied'], [87, 'failed'], [0, 'replaced']] as const) {
    targetCode = code;
    assert.deepEqual(await run(), { status: code === 87 ? 'failed' : 'passed', sourceErrorCode: 32,
      targetDenied: targetOutcome === 'denied', targetOutcome, targetErrorCode: code || null });
  }
  corruptTarget = true;
  for (const code of [0, 5, 32]) {
    targetCode = code;
    assert.equal((await run()).targetOutcome, 'failed');
  }
  await assert.rejects(lockCases(source, target, () => ({ status: 1, stderr: 'access denied' }), async (_f, _b, probe) => probe()), /sharing/);
});
test('包内 helper 须匹配候选架构及签后摘要', async t => {
  const entry = path.join(await scratch(t), 'helper.exe');
  const pe = Buffer.alloc(128);
  pe.write('MZ'); pe.writeUInt32LE(64, 60); pe.write('PE', 64);
  for (const [target, other, machine] of [['win32-arm64', 'win32-x64', 0xaa64], ['win32-x64', 'win32-arm64', 0x8664]] as const) {
    pe.writeUInt16LE(machine, 68); await writeFile(entry, pe);
    const hash = await digest(entry);
    await verifyHelper(entry, hash, target);
    await assert.rejects(verifyHelper(entry, hash, other), /wrong-helper/);
    await assert.rejects(verifyHelper(entry, '0'.repeat(64), target), /wrong-helper/);
  }
});
test('候选凭据与刷新待验时即使签名和锁探测通过仍退出 2，失败则退出 1', async () => {
  const { qualificationResult } = await import('./qualify-package.mts');
  const evidence = { status: 'passed', trust: { status: 'passed' }, locks: [{ status: 'passed' }, { status: 'passed' }] };
  const { receipt, exitCode } = qualificationResult(evidence);
  assert.equal(receipt.credentials.status, 'blocked');
  assert.equal(receipt.refresh.status, 'blocked');
  assert.equal(receipt.status, 'blocked');
  assert.equal(exitCode, 2);
  const failed = qualificationResult({ status: 'failed' });
  assert.equal(failed.receipt.status, 'failed'); assert.equal(failed.exitCode, 1);
});
test('不同父目录须因路径前置拒绝，错误码相同或字节有变均失败', async t => {
  const dir = await scratch(t), a = path.join(dir, 'a'), b = path.join(dir, 'sub', 'b');
  await mkdir(path.dirname(b)); await writeFile(a, 'a'); await writeFile(b, 'b');
  const ok = { status: 1, stderr: 'source and destination must be distinct siblings' };
  await pathRejection(a, b, () => ok);
  await assert.rejects(pathRejection(a, b, () => ({ ...ok, stderr: '(os error 32)' })), /wrong-path/);
  await assert.rejects(pathRejection(a, b, () => { writeFileSync(a, 'x'); return ok; }), /modified/);
});
test('包内 codec 未启动、超时和响应畸形均归为运行时故障，不泄露子进程输出', () => {
  const reply = { status: 1, signal: null, stdout: '{"error":"CREDENTIAL_STORE_UNAVAILABLE"}' };
  assert.equal(codecReply(reply).body.error, 'CREDENTIAL_STORE_UNAVAILABLE');
  for (const error of ['ENOENT', 'ETIMEDOUT']) assert.throws(() => codecReply({ ...reply, error: new Error(error) }), /^Error: codec-runtime-failure$/);
  assert.throws(() => codecReply({ ...reply, stdout: 'synthetic-sensitive-value' }), /^Error: codec-response-invalid$/);
});
test('隔离失败时零复制；冷读、备份、当次解密及恢复各自判定', async t => {
  const root = await scratch(t), a = path.join(root, 'A'), record = path.join(a, 'safe-storage/cindy_auth_session_v1.enc');
  await mkdir(path.dirname(record), { recursive: true });
  const good = Buffer.from('inert fixture bytes').toString('base64');
  await writeFile(record, good); await writeFile(path.join(a, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'synthetic' } }));
  let blocked = false, paired = true, fault = false, calls = 0, refresh = 0, contaminate = false;
  const target = { host: '127.0.0.1', port: 1 };
  let readers: Parameters<typeof checkCredentialCopy>[2]['candidateStore'];
  let external = '192.0.2.1';
  let offlineCalls = 0;
  const run = () => checkCredentialCopy(root, {
    offline: () => { offlineCalls++; assert.equal(readdirSync(root).some(n => n.startsWith('C-')), false, 'copy-before-isolation'); return blocked; }, paired: () => paired,
    read: (dir, value) => {
      calls++; if (contaminate) refresh++; assert.notEqual(dir, a);
      if (value === good) return { kind: 'decoded', identity: 'synthetic' };
      if (fault) throw new Error('codec-runtime-failure');
      return { kind: 'rejected' };
    },
  }, { originalRecordDigest: 'synthetic', candidateStore: readers, witnesses: { aRefresh: target, loopback: target, proxy: target, external: { ...target, host: external }, fallback: target },
    verifyOriginalSessionAfterColdStart: async () => true, refreshCountA: async () => refresh, assertOwnedStoppedAndEgressDenied: async () => {} });
  await t.test('隔离证据不全时返回 blocked', async () => {
    assert.equal((await run()).status, 'blocked'); assert.equal(calls, 0); assert.deepEqual(await readdir(root), ['A']);
  });
  blocked = true;
  await t.test('回环及未指定地址的等价写法均不得充当外部见证', async () => {
    const before = offlineCalls;
    for (external of ['127.9.8.7', '::1', '::0001', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1',
      '::ffff:7f00:1', '0.0.0.0', '::', '::ffff:0.0.0.0']) {
      assert.deepEqual(await run(), { status: 'blocked', reason: 'network-isolation-unproven' }, external);
    }
    assert.equal(offlineCalls, before); assert.equal(calls, 0);
  });
  external = '192.0.2.1';
  const noStores = await run();
  await t.test('候选读取入口缺失时两端的备份都待验', () => {
    assert.ok('backup' in noStores); assert.deepEqual(noStores.backup, { host: 'blocked', desktop: 'blocked' }); assert.equal(noStores.status, 'blocked');
  });
  readers = { host: async () => null, desktop: async dir => {
    const main = path.join(dir, 'safe-storage/cindy_auth_session_v1.enc'); renameSync(main + '.bak', main);
    return { kind: 'decoded', identity: 'synthetic' };
  } };
  const result = await run(); assert.ok('backup' in result); assert.deepEqual(result.backup, { host: 'primary-missing', desktop: 'restored' });
  assert.equal(result.damage, 'passed'); assert.equal(calls, 6);
  fault = true; await assert.rejects(run, /runtime-failure/);
  contaminate = true;
  await assert.rejects(run, (err: Error) => err instanceof AggregateError && err.cause === err.errors[0] &&
    err.errors[0].message === 'codec-runtime-failure' && err.errors[1].message === 'a-session-refreshed');
  contaminate = false; fault = false; paired = false; await assert.rejects(run, /not-attributable/);
  assert.equal(await readFile(record, 'utf8'), good); assert.deepEqual(await readdir(root), ['A']);
  paired = true; contaminate = true; await assert.rejects(run, /a-session-refreshed/); contaminate = false;
  if (process.platform !== 'win32') {
    renameSync(record, record + '.outside'); await symlink(record + '.outside', record);
    await assert.rejects(run, /physical-path/);
  }
});
test('独立会话过期后区分确定性拒绝、限流和暂不可用；复位签发新会话', async t => {
  let clock = 10;
  const server = await startRefreshFixture(100, () => clock); t.after(() => server.close());
  const read = (key: string) => fetch(server.url + '/sentinel', { headers: { authorization: 'Bearer ' + key } });
  const refresh = (key: string) => fetch(server.url + '/api/auth/refresh', { method: 'POST', body: JSON.stringify({ refreshToken: key }) });
  assert.equal((await read(server.initial.accessToken)).status, 200);
  clock += 101; assert.equal((await read(server.initial.accessToken)).status, 401);
  server.setMode('busy'); assert.equal((await refresh(server.initial.refreshToken)).status, 503);
  server.setMode('rate'); assert.equal((await refresh(server.initial.refreshToken)).status, 429);
  server.setMode('reject');
  assert.equal((await refresh('unrelated-session')).status, 403);
  const reject = await refresh(server.initial.refreshToken); assert.equal(reject.status, 401);
  assert.equal((await reject.json()).error.code, 'INVALID_REFRESH_TOKEN');
  const next = server.reset(); assert.equal((await read(next.accessToken)).status, 200);
  assert.equal((await refresh(server.initial.refreshToken)).status, 403);
  const client = new CindyAuthClient({ baseUrl: server.url, deviceId: 'fixture', region: 'cn', clientType: 'desktop', fetch });
  const rotated = await client.refresh(next.refreshToken); assert.equal((await read(rotated.accessToken)).status, 200);
  server.setMode('reject'); await assert.rejects(client.refresh(rotated.refreshToken), { code: 'INVALID_REFRESH_TOKEN' });
  assert.equal(server.refreshCount(), 5);
  assert.deepEqual(server.counts, { expiredReads: 1, transient: 2, rejected: 2, rotated: 1 });
});
test('非本地卷只阻塞相应观测', async t => {
  const dir = await scratch(t);
  assert.equal(await volume(dir, () => ({ status: 3, stdout: '' })), null);
});
test('两处 Windows 脚本以进程级执行策略启动，保留脚本参数边界', async () => {
  const { fileArgs } = await import('./package-checks.ts');
  for (const [caller, script] of [['package-checks.ts', 'authenticode.ps1'], ['ntfs-helper.ts', 'hold-file.ps1']]) {
    const source = await readFile(new URL(caller, import.meta.url), 'utf8');
    assert.ok(source.includes("fileArgs('" + script + "'"), caller);
    const argv = fileArgs(script, 'file with spaces');
    assert.deepEqual(argv.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']);
    assert.equal(path.basename(argv[5]), script); assert.equal(argv[6], 'file with spaces');
  }
});
test('PowerShell 5.1 三个探针在输出协议首行前设置无 BOM UTF-8', async t => {
  function checkOutput(source: string, writes: string[]) {
    const encoding = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)';
    const pipeline = '$OutputEncoding = [Console]::OutputEncoding';
    assert.ok(source.includes(encoding));
    assert.ok(source.indexOf(pipeline) > source.indexOf(encoding));
    for (const write of writes) assert.ok(source.indexOf('[Console]::Out.WriteLine(' + write) > source.indexOf(pipeline));
  }
  checkOutput(await readFile(new URL('authenticode.ps1', import.meta.url), 'utf8'), ['(ConvertTo-Json']);
  checkOutput(await readFile(new URL('hold-file.ps1', import.meta.url), 'utf8'), ['"held ', '"released ']);
  const result = await volume(await scratch(t), cmd => {
    checkOutput(cmd, ['(ConvertTo-Json']);
    return { status: 0, stdout: JSON.stringify(['卷', 'NTFS']) };
  });
  assert.equal(result?.type, 'NTFS');
});
test('WinTrust 检索吊销证据，离线与明确不受信分别回报', async () => {
  const native = await readFile(new URL('authenticode.ps1', import.meta.url), 'utf8');
  const flags = /revoke = 1, choice = 1, flags = (0x[0-9a-f]+)/i.exec(native);
  assert.equal(Number(flags?.[1]), 0x80);
  assert.deepEqual(native.match(/'trust-[\dA-F]+'/g), ["'trust-80092012'", "'trust-80092013'", "'trust-800B010E'"]);
  assert.match(native, /'trust-800B010E'\) \{ exit 3 \}/);
  const { decodeTrust } = await import('./package-checks.ts');
  assert.deepEqual(decodeTrust({ status: 0, stdout: JSON.stringify([primary]) }), [primary]);
  assert.throws(() => decodeTrust({ status: 3, stdout: '' }), e => e instanceof Error && e.constructor.name === 'TrustUnavailable');
  assert.throws(() => decodeTrust({ status: 1, stdout: '' }), /embedded-trust-failed/);
});
test('已安装 Windows SDK 校验同时接受 x64 与 arm64 signtool.exe 并拒绝其余路径', () => {
  const kits = 'C:\\Program Files (x86)';
  assert.equal(isInstalledSignTool('C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\arm64\\signtool.exe', kits), true);
  assert.equal(isInstalledSignTool('C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\x64\\signtool.exe', kits), true);
  assert.equal(isInstalledSignTool('C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\x86\\signtool.exe', kits), false);
  assert.equal(isInstalledSignTool('C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\..\\arm64\\signtool.exe', kits), false);
  assert.equal(isInstalledSignTool('C:\\Temp\\signtool.exe', kits), false);
  assert.equal(isInstalledSignTool('10.0.26100.0\\arm64\\signtool.exe', kits), false);
  assert.equal(isInstalledSignTool('C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\arm64\\signtool.exe', null), false);
  assert.equal(isInstalledSignTool('C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\arm64\\signtool.exe', ''), false);
});
