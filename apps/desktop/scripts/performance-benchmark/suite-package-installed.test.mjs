import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { installPinnedRuntime } from './suite-package.mjs';
import { verifyDirDistManifest, writeDirDistManifest } from '../../../../tools/shared/dir-dist-manifest.mjs';

test('install and reopen the exact distribution, accepting only the installer marker',async t=>{
  const base=await mkdtemp(path.join(tmpdir(),'cindy-runtime-pin-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const src=path.join(base,'resources/perf-pi'), profile=path.join(base,'profile');
  const installed=path.join(profile,'pi/1.2.3');
  await mkdir(path.join(src,'theme'),{recursive:true});
  await writeFile(path.join(src,'.version'),'1.2.3');
  await writeFile(path.join(src,'pi.exe'),'fixture binary');
  await writeFile(path.join(src,'theme/default'),'pinned');
  writeDirDistManifest(src);
  const digest=async name=>createHash('sha256').update(await readFile(path.join(src,name))).digest('hex');
  const build={packageDir:base,observedPi:{binarySha256:await digest('pi.exe'),manifestSha256:await digest('.manifest')}};
  const install=()=>installPinnedRuntime(profile,'pi',build);
  const first=await install(), retained=await install();
  assert.equal(first.exactDistribution,true);
  assert.equal(retained.exactDistribution,true);
  assert.equal(retained.verifiedFiles,5);
  assert.equal(retained.reused,true);
  assert.equal(verifyDirDistManifest(src),true);
  assert.equal(verifyDirDistManifest(installed),false,'Pristine and installed formats stay distinct');
  for (const name of ['extra','theme/extra','.verified','.version','pi.exe','theme/default','.manifest']) {
    const target=path.join(installed,name);
    const prior=await readFile(target).catch(e=>{if(e.code!=='ENOENT')throw e;});
    await writeFile(target,prior?.length ? Buffer.alloc(prior.length,117) : 'extra');
    await assert.rejects(install());
    if(prior)await writeFile(target,prior);else await rm(target);
  }
  await rm(path.join(installed,'theme/default'));
  await assert.rejects(install(),/missing pinned files/);
  await writeFile(path.join(installed,'theme/default'),'pinned');
  await mkdir(path.join(installed,'unexpected-empty'));
  await assert.rejects(install(),/Unexpected installed runtime directory/);
  await rm(path.join(installed,'unexpected-empty'),{recursive:true});
  await rename(path.join(installed,'.verified'),path.join(base,'saved-marker'));
  await assert.rejects(install());
  await rename(path.join(base,'saved-marker'),path.join(installed,'.verified'));
  assert((await install()).exactDistribution);
  await writeFile(path.join(src,'unmanifested'),'wrong');
  await assert.rejects(install(),/Pinned agent package manifest invalid/);
});
