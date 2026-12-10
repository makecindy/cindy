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

test('qualification binds every packaged probe before admitting a Host', async t => {
  const names = ['agent/claude-auth.mjs','plugins/chromium-readiness.ts','credentials/snapshot-codec.ts','credentials/native-codec.mjs',
    'credentials/linux-keyring.mjs','browser-open.mjs','platform/power.mjs','chromium-proxy.ts','outbound-proxy.ts','credentials/store.mjs','auth-fetch.mjs'];
  const inputs = await Promise.all(names.map(async name => ts.transpile(await fs.readFile(new URL('../../apps/host/src/'+name,import.meta.url),'utf8'),
    {target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext})));
  const source = inputs.join('\n');
  const fixture = instrumentHost(source);
  assert.match(fixture,/options=\{\.\.\.options,codec:/);
  assert.doesNotMatch(fixture,/await readClaudeCliLoginStatusBySpawn\(|await launch\(\{ executablePath/);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qualification-copy-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const original = path.join(root,'original'), copy = path.join(root,'copy'), state = path.join(root,'state');
  await fs.mkdir(path.join(original,'bin'),{recursive:true}); await fs.mkdir(state);
  await fs.writeFile(path.join(original,'bin/host.mjs'),source);
  await fs.writeFile(path.join(original,'cindy-host'),'#!/bin/sh\nexec "$HOST_ROOT/bin/node" "$HOST_ROOT/bin/host.mjs" "$@"\n');
  await fs.writeFile(path.join(original,'release.json'),'{"region":"global"}');
  const before = (await inventory(original)).digest;
  assert.equal(await prepareCopy(original,copy,state,before), (await inventory(copy)).digest);
  assert.equal((await inventory(original)).digest,before);
  const launcher = await fs.readFile(path.join(copy,'cindy-host'),'utf8');
  assert(launcher.includes('/usr/bin/sandbox-exec') && launcher.includes('--permission'));
  const runtime = path.join(state,'runtime');
  assert(launcher.includes("'TMPDIR="+path.join(runtime,'tmp')+"'"));
  await fs.access(path.join(runtime,'tmp'), fs.constants.W_OK);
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
  ];
  for (const file of dependencies) assert(workflow.on.pull_request.paths.some((glob: string) => path.posix.matchesGlob(file,glob)),file);
});
