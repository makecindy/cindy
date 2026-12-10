import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { diagnostic } from './diagnostics.mts';
import { renderAgent } from './launchagent-plist.mts';
import { inventory, verifyHost, verifyRelease, type Policy } from './verify-candidate.mts';

function files(t: TestContext) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'Mac <test> & ')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'Host'), state = path.join(dir, 'State');
  for (const f of ['bin', 'resources']) mkdirSync(path.join(root, f), { recursive: true });
  mkdirSync(path.join(state, 'logs'), { recursive: true });
  const template = path.join(root, 'resources/app.cindy.host.plist');
  cpSync(new URL('../../apps/host/app.cindy.host.plist', import.meta.url), template);
  writeFileSync(path.join(root, 'release.json'), JSON.stringify({ platform: 'darwin', arch: 'arm64', region: 'cn', version: '1', commit: 'a'.repeat(40), runId: '100' }));
  writeFileSync(path.join(root, 'cindy-host'), 'fixture', { mode: 0o755 });
  writeFileSync(path.join(root, 'bin/node'), Buffer.from('feedfacf', 'hex'), { mode: 0o755 });
  writeFileSync(path.join(root, 'bin/host.mjs'), 'fixture');
  return { dir, root, state, template };
}

test('the installed launcher retains Aqua, exit policy and escaped physical paths', t => {
  const { root, state, template } = files(t);
  const xml = renderAgent(root, state);
  assert(xml.includes('&lt;test&gt; &amp;'));
  if (process.platform === 'darwin') execFileSync('/usr/bin/plutil', ['-lint', '-'], { input: xml });
  const valid = readFileSync(template, 'utf8');
  for (const invalid of [valid.replace('@ROOT@/cindy-host', '/usr/bin/node'), valid.replace('SuccessfulExit', 'Crashed')]) {
    writeFileSync(template, invalid);
    assert.throws(() => renderAgent(root, state));
  }
  writeFileSync(template, valid);
  rmSync(path.join(root, 'bin/node'));
  symlinkSync(process.execPath, path.join(root, 'bin/node'));
  assert.throws(() => renderAgent(root, state), /outside/);
});

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const sliceHash = (arch: string) => hash(arch).slice(0, 40);
const runner = (file: string, args: string[]) => {
  if (file.endsWith('/spctl') && args.includes('execute') && !args.at(-1)?.endsWith('.app')) {
    throw Object.assign(new Error('valid code is not an app'), { status: 5 });
  }
  if (file.endsWith('/lipo')) return 'arm64 x86_64';
  if (file.endsWith('/codesign') && args.includes('-d')) return 'Hash type=sha256 size=32\nCDHash=' + sliceHash(args[args.indexOf('--arch') + 1]);
  if (file.endsWith('/codesign') && !args.includes('--deep')) assert(args.some(arg => arg.includes('ABCDEFGHIJ') && arg.includes('org.nodejs.node')));
  return '';
};

async function policy(root: string): Promise<Policy> {
  return { runId: '100', commit: 'a'.repeat(40), version: '1', region: 'cn', arch: 'arm64', payloadSha256: (await inventory(root)).digest,
    signers: { 'bin/node': { team: 'ABCDEFGHIJ', identifier: 'org.nodejs.node' } } };
}

test('an Accepted submission must cover every actual Host architecture', async t => {
  const { root, dir } = files(t), spec = await policy(root);
  await assert.rejects(verifyHost(root, spec, runner), { blocked: true });
  const log = path.join(dir, 'notary.json'), submission = path.join(dir, 'submitted.zip');
  writeFileSync(submission, 'submitted');
  function bind(archs: string[], submissionDigest = hash('submitted'), digest = sliceHash) {
    const receipt = JSON.stringify({ status: 'Accepted', jobId: 'fixture-id', sha256: submissionDigest,
      ticketContents: archs.map(arch => ({ arch, digestAlgorithm: 'SHA-256', cdhash: digest(arch) })) });
    writeFileSync(log, receipt);
    spec.ticket = { sha256: hash(receipt), log, submission, submissionId: 'fixture-id' };
  }
  bind(['arm64', 'x86_64']);
  await verifyHost(root, spec, runner);
  for (const mismatch of [{ runId: '101' }, { commit: 'c'.repeat(40) }]) {
    await assert.rejects(verifyHost(root, { ...spec, ...mismatch }, runner), { code: 'ERR_ASSERTION' });
  }
  bind(['arm64']);
  await assert.rejects(verifyHost(root, spec, runner), /ticket slice/);
  bind(['arm64', 'x86_64'], hash('submitted'), arch => sliceHash(arch === 'arm64' ? 'x86_64' : 'arm64'));
  await assert.rejects(verifyHost(root, spec, runner), /ticket slice/);
  bind(['arm64', 'x86_64'], hash('another archive'));
  await assert.rejects(verifyHost(root, spec, runner));
});

test('the assessed carrier must physically contain the distributed payload', async t => {
  const { root, dir } = files(t), spec = await policy(root);
  const app = path.join(dir, 'Candidate.app'), payload = path.join(app, 'Contents/Resources/host');
  cpSync(root, payload, { recursive: true });
  spec.carrier = { path: app, payload: 'Contents/Resources/host', sha256: (await inventory(app)).digest };
  spec.desktop = { app, main: 'Contents/Resources/host/bin/node', sha256: spec.carrier.sha256,
    signers: { 'Contents/Resources/host/bin/node': spec.signers['bin/node'] } };
  await verifyRelease(root, spec, runner);
  await assert.rejects(verifyRelease(root, { ...spec, carrier: undefined }, runner), { blocked: true });
  const calls: string[] = [];
  await verifyHost(root, spec, (file, args) => { calls.push([file, ...args].join(' ')); return runner(file, args); });
  assert(calls.some(call => call.includes('stapler validate')));
  assert(calls.some(call => call.includes('spctl --assess --type execute')));
  writeFileSync(path.join(payload, 'bin/host.mjs'), 'Desktop-only ticket');
  spec.carrier.sha256 = (await inventory(app)).digest;
  await assert.rejects(verifyHost(root, spec, runner), /Notarized payload differs/);
  await assert.rejects(verifyHost(root, spec, file => { throw new Error('tool rejected ' + path.basename(file)); }), /tool rejected/);
});

test('failed run diagnostics keep only typed fields from the allowlist', t => {
  const canary = 'sensitive-fixture-value';
  const input = { status: 'failed', stage: 'credentials', reason: 'denied', region: canary,
    refreshError: canary, stderr: canary, loginUrl: canary, nested: { token: canary }, writers: 0 };
  const expected = { status: 'failed', stage: 'credentials', reason: 'denied', writers: 0 };
  assert.deepEqual(diagnostic(input), expected);
  const { dir } = files(t), raw = JSON.stringify(input);
  const names = ['candidate.json', 'status-before.json', 'status-after.json'];
  for (const name of names) writeFileSync(path.join(dir, name), raw);
  const result = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/macos-qualification/diagnostics.mts',
    'inspect', '--run-dir', dir], { encoding: 'utf8' });
  assert.deepEqual(result.trim().split('\n').map(line => JSON.parse(line)), names.map(file => ({ file, ...expected })));
  for (const name of names) assert.equal(readFileSync(path.join(dir, name), 'utf8'), raw);
});
