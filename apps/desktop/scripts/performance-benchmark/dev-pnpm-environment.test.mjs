import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { devPnpmEnvironment } from './dev-pnpm-environment.mjs';

test('only a matching offline cache selects the child CLI and Corepack shim', async () => {
  const dir = await mkdtemp(path.join(tmpdir(),'cindy-pnpm-'));
  try {
    const version = '11.28.9', hash = 'sha512.' + 'af'.repeat(64);
    const home = path.join(dir,'cache'), install = path.join(home,'v1','pnpm',version);
    const shims = path.join(dir,'node_modules','corepack','shims');
    const env = {COREPACK_HOME:home,Path:'old-path',NPM_TOKEN:'private',npm_execpath:path.join(dir,'user-pnpm.cjs')};
    const options = {platform:'win32',execPath:path.join(dir,'node.exe')};
    const read = () => devPnpmEnvironment(dir,env,options);
    await mkdir(path.join(install,'bin'),{recursive:true});
    await mkdir(shims,{recursive:true});
    await writeFile(path.join(dir,'package.json'),JSON.stringify({packageManager:'pnpm@'+version+'+'+hash}));
    await writeFile(path.join(shims,'pnpm.cmd'),'');
    await writeFile(env.npm_execpath,'');
    await writeFile(path.join(install,'package.json'),JSON.stringify({name:'pnpm',version,bin:{pnpm:'bin/pnpm.mjs'}}));
    await writeFile(path.join(install,'bin','pnpm.mjs'),'');
    const record = value => writeFile(path.join(install,'.corepack'),JSON.stringify({locator:{name:'pnpm'},hash:value}));
    await record('another-hash');
    assert.deepEqual(read(),{npm_execpath:env.npm_execpath});
    await record(hash);
    assert.deepEqual(read(),{Path:[shims,dir,'old-path'].join(path.delimiter),npm_execpath:path.join(install,'bin','pnpm.mjs'),
      COREPACK_HOME:home,COREPACK_ENABLE_NETWORK:'0'});
    assert.equal(env.Path,'old-path');
    assert.deepEqual(devPnpmEnvironment(dir,env,{...options,platform:'linux'}),{});
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});
