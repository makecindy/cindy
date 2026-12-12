import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('two Hosts, a delegated Desktop and an embedded Desktop respect their respective writer boundaries', async t => {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'qualification-owner-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hook = `import {registerHooks} from 'node:module';registerHooks({resolve(n,c,next){
    if(n==='original-fs')return next('node:fs',c);
    if(n==='electron')return {shortCircuit:true,url:'data:text/javascript,export const utilityProcess=new Proxy({}, {get(){throw Error("Electron forbidden")}})'};
    return next(n,c)}})`;
  const args = ['--import', 'tsx', '--import', './apps/host/src/loaders/register-raw.mjs', '--import',
    'data:text/javascript,' + encodeURIComponent(hook), fileURLToPath(new URL('./owner-contract.mts', import.meta.url)), 'host', root];
  if (process.env.CINDY_TEST_SLOW_FS === '1') args.unshift('--import', './apps/host/src/loaders/test-region.mjs', '--import', 'tsx', '--import', './apps/host/src/loaders/test-slow-fs.ts');
  const result = spawnSync(process.execPath, args, { env: { HOME: root, PATH: process.env.PATH, LANG: 'zh_CN.UTF-8',
    TSX_DISABLE_CACHE: '1', CINDY_TEST_SLOW_FS: process.env.CINDY_TEST_SLOW_FS, CINDY_TEST_SLOW_FS_SEED: process.env.CINDY_TEST_SLOW_FS_SEED },
    timeout: 120_000, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
