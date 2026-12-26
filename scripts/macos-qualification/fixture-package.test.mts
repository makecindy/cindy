import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { createRequire } from 'node:module';
import ts from 'typescript';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { inventory } from './verify-candidate.mts';
import { prepareCopy, instrumentHost } from './fixture-package.mts';

async function accountEntry() {
  const { build } = createRequire(new URL('../../apps/host/package.json', import.meta.url))('esbuild');
  const { outputFiles } = await build({ bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22', stdin: {
    resolveDir: path.join(import.meta.dirname, '../../apps/host/src'), loader: 'ts', contents: `
      import { resolveAccountUser } from './auth/resolve-account-user.ts';
      const hostAuthFetch = () => { throw new Error('Uninstrumented auth transport'); };
      let currentDeviceId, remoteIdentityReady;
      const result = await resolveAccountUser({
        realm: 'global', epoch: 0, baseUrl: 'https://qualification.invalid', expectedOwner: 'qualification-owner',
        profile: () => process.env.CINDY_HOST_DATA_DIR, packageRegion: () => 'global',
        stale: () => false, dispatchProfile: () => 1,
        clearAccount: () => { throw new Error('Unexpected region mismatch'); },
        mismatch: () => new Error('Unexpected owner'), setToken: () => {},
        setDevice(id, canRegister) { currentDeviceId = id; remoteIdentityReady = canRegister(); },
        fetch: hostAuthFetch,
      });
      console.log(JSON.stringify({ id: result.id, device: currentDeviceId, remoteIdentityReady }));
    `,
  } });
  return outputFiles[0].text;
}

test('qualification binds every packaged probe before admitting a Host', async t => {
  const names = ['agent/claude-auth.mjs','plugins/chromium-readiness.ts','credentials/snapshot-codec.ts','credentials/native-codec.mjs',
    'credentials/linux-keyring.mjs','browser-open.mjs','platform/power.mjs','chromium-proxy.ts','outbound-proxy.ts','credentials/store.mjs','auth-fetch.mjs'];
  const inputs = await Promise.all(names.map(async name => ts.transpile(await fs.readFile(new URL('../../apps/host/src/'+name,import.meta.url),'utf8'),
    {target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext})));
  const source = inputs.join('\n');
  const fixture = instrumentHost(source);
  assert.match(fixture,/options=\{\.\.\.options,codec:/);
  const rename = (name: string) => source.replace(/createCredentialStore\(options\b/, 'createCredentialStore(' + name);
  assert.match(instrumentHost(rename('options2')), /options2=\{\.\.\.options2,codec:/);
  assert.throws(() => instrumentHost(rename('other')), assert.AssertionError);
  assert.doesNotMatch(fixture,/await readClaudeCliLoginStatusBySpawn\(|await launch\(\{ executablePath/);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qualification-copy-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const original = path.join(root,'original'), copy = path.join(root,'copy'), state = path.join(root,'state');
  await fs.mkdir(path.join(original,'bin'),{recursive:true}); await fs.mkdir(state);
  const packageEntry = path.join('node_modules', 'node-machine-id', 'index.js');
  await fs.mkdir(path.dirname(path.join(original, packageEntry)), { recursive: true });
  await fs.writeFile(path.join(original, packageEntry), "exports.machineIdSync = () => require('node:child_process').execSync('exit 1');\n");
  const bundledPorts = inputs.filter((_, index) => !['credentials/native-codec.mjs','credentials/linux-keyring.mjs','credentials/snapshot-codec.ts',
    'credentials/store.mjs','auth-fetch.mjs'].includes(names[index]));
  const portSource = ts.createSourceFile('ports.mjs', bundledPorts.join('\n'), ts.ScriptTarget.Latest);
  const ports = portSource.statements.filter(ts.isFunctionDeclaration).map(statement => statement.getText(portSource));
  await fs.writeFile(path.join(original,'bin/host.mjs'), (await accountEntry()) + '\n' + ports.join('\n'));
  await fs.writeFile(path.join(original,'cindy-host'),'#!/bin/sh\nexec "$HOST_ROOT/bin/node" "$HOST_ROOT/bin/host.mjs" "$@"\n');
  await fs.writeFile(path.join(original,'release.json'),'{"region":"global"}');
  const framework = path.join('resources', 'credential-runtime', 'Example.framework');
  const link = path.join(framework, 'Current');
  await fs.mkdir(path.join(original, framework, 'A'), { recursive: true });
  await fs.symlink('A', path.join(original, link), 'dir');
  const before = (await inventory(original)).digest;
  assert.equal(await prepareCopy(original,copy,state,before), (await inventory(copy)).digest);
  assert.equal((await inventory(original)).digest,before);
  assert.equal(await fs.readlink(path.join(copy, link)), 'A');
  const launcher = await fs.readFile(path.join(copy,'cindy-host'),'utf8');
  assert(launcher.includes('/usr/bin/sandbox-exec') && launcher.includes('--permission'));
  const runtime = path.join(state,'runtime');
  assert(launcher.includes("'TMPDIR="+path.join(runtime,'tmp')+"'"));
  await fs.access(path.join(runtime,'tmp'), fs.constants.W_OK);
  const account = execFileSync(process.execPath, ['--no-warnings','--permission','--allow-fs-read='+copy,'--allow-fs-read='+runtime,
    '--allow-fs-write='+runtime,'--require',path.join(copy,'bin/qualification.cjs'),path.join(copy,'bin/host.mjs')],
    { env: { HOME: runtime, CINDY_HOST_DATA_DIR: path.join(runtime, 'profile'), XDT_DEVICE_ID_OVERRIDE: 'qualification' }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(account), { id: 'qualification-owner', device: 'qualification', remoteIdentityReady: true });
  await assert.rejects(fs.access(path.join(runtime,'denials')), { code: 'ENOENT' });
  execFileSync(process.execPath,['--permission','--allow-fs-read='+copy,'--allow-fs-write='+runtime,
    '--require',path.join(copy,'bin/qualification.cjs'),'-e',
    "for(const name of ['fork','exec','execFile','spawn','execSync','execFileSync','spawnSync'])require('node:assert/strict').throws(()=>require('node:child_process')[name](),/Process creation forbidden/)"],
    {env:{HOME:runtime}});
  assert.equal(await fs.readFile(path.join(runtime,'denials'),'utf8'),'xxxxxxx');
  for (const i of inputs.keys()) assert.throws(()=>instrumentHost(inputs.filter((_,j)=>j!==i).join('\n')),/Missing bundled port/);
  assert.throws(()=>instrumentHost(source+inputs[0]),/Ambiguous bundled port/);
});

test('pull requests fetch native SQLite extensions and run contracts when their inputs change', async () => {
  const { load } = createRequire(import.meta.url)('js-yaml');
  const workflow = load(await fs.readFile(new URL('../../.github/workflows/macos-qualification-contracts.yml',import.meta.url),'utf8'));
  const checkout = workflow.jobs.contracts.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with?.lfs, true);
  const dependencies = [
    ...['agent/profile-coexistence.ts','agent/profile-hold.ts','agent/input-queue.mjs','runtime-lock.ts','server.mjs',
      'control.mjs','auth-fetch.mjs','outbound-proxy.ts'].map(file => 'apps/host/src/'+file),
    ...['localDb/index.ts','host-delegation.ts','host-client-mode.ts','userDataPath.ts'].map(file => 'apps/desktop/src/main/'+file),
    'apps/desktop/native/sqlite-vec/linux-x64/vec0.so',
    'apps/desktop/src/main/deviceId.ts',
  ];
  for (const file of dependencies) assert(workflow.on.pull_request.paths.some((glob: string) => path.posix.matchesGlob(file,glob)),file);
});

test('the service workflow uploads its sanitized receipt when the controller exits unsuccessfully', async () => {
  const { load } = createRequire(import.meta.url)('js-yaml');
  const workflow = load(await fs.readFile(new URL('../../.github/workflows/macos-package-qualification.yml',import.meta.url),'utf8'));
  const steps = workflow.jobs.service.steps;
  const controller = steps.find((step: { run?: string }) => step.run?.includes('aqua-controller.mts'));
  const artifact = steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'));
  assert.match(controller.run, /aqua-controller\.mts > "\$RUNNER_TEMP\/service-receipt\.json"/);
  assert.equal(artifact.if, '${{ !cancelled() }}');
  assert.match(artifact.with.path, /\/service-receipt\.json$/);
});
