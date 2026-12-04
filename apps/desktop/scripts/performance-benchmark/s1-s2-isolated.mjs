import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { counts, plan, runMatrix } from './s2-isolated-matrix.mjs';

const [mode,name,browser,...extra]=process.argv.slice(2);
assert(['dry-run','smoke'].includes(mode) && /^s1-s2-[a-z0-9-]{1,64}$/.test(name) && !extra.length &&
  (mode==='dry-run' ? !browser : browser && path.isAbsolute(browser)), 'expected dry-run NAME or smoke NAME BROWSER');
const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.resolve(here,'../../../..');
const evidence=path.resolve(root,'../../outputs/cindy-performance-benchmark');
assert.equal(path.resolve(await realpath(evidence)).toLowerCase(),evidence.toLowerCase(),'redirected evidence root');
const out=path.join(evidence,name);
await mkdir(out); // Exclusive leaf, including concurrent runners and previous partials.
const save=(key,value)=>writeFile(path.join(out,key+'.json'),JSON.stringify(value,null,2)+'\n',{flag:'wx'});
const digest=async file=>createHash('sha256').update(await readFile(file)).digest('hex');
const require=createRequire(import.meta.url);
const fixture=plan(mode==='dry-run'?'dry-run':'fixture-not-ready');
const live=plan(mode==='dry-run'?'dry-run':'new-fixture-profile-no-live-login-or-route');
const stages=['A2','A3','A4'].map(metric=>({metric,scope:'isolated-component',status:'not-started',exit:null}));
const run={id:randomUUID(),mode,fixture,live,stages,authenticated:null,route:{pi:null,codex:null,'claude-code':null},
  productionLazyLoadReceipt:null,fixtureCleanup:'not-needed',artifacts:{},status:'planning'};
await save('plan',run);
try {
  run.sources={};
  for(const f of ['s1-s2-isolated.mjs','s2-isolated-matrix.mjs','terminal-row-receipt.mjs',
    'plugin-load.ts','a3-pi-http-phases.mjs','../ui-page/electron.cjs','../../src/main/maker-host/__tests__/a4ProviderReadiness.test.ts']){
    run.sources[f]=await digest(path.join(here,f));
  }
  if(mode==='smoke'){
    const tsx=require.resolve('tsx/cli');
    const vitest=path.join(path.dirname(require.resolve('vitest/package.json')),'vitest.mjs');
    const commands=[
      [tsx,path.join(here,'plugin-load.ts'),'smoke',browser,path.join(out,'a2')],
      [tsx,path.join(here,'a3-pi-http-phases.mjs'),path.join(out,'a3.json')],
      [vitest,'run','src/main/maker-host/__tests__/a4ProviderReadiness.test.ts'],
    ];
    // Never pass account/profile/endpoint configuration to component fixtures.
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
      /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|PATHEXT|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|LANG|LC_ALL)$/i.test(k)));
    for(const [i,s] of stages.entries()){
      const child=spawnSync(process.execPath,commands[i],{cwd:s.metric==='A4'?path.join(root,'apps/desktop'):root,env:{
        ...env,...(s.metric==='A4'?{CINDY_A4_JSON:path.join(out,'a4')}:{})},stdio:'inherit',windowsHide:true});
      s.exit=child.status;
      s.status=child.status===0?'passed':'failed';
      await save('stage-'+s.metric,s);
    }
    run.fixtureCleanup='unconfirmed';
    run.bundleDigest=await runMatrix(fixture,save);
    run.fixtureCleanup='window-closed-and-temporary-profile-removed';
  }
  run.status=stages.some(s=>s.status==='failed')?'partial':mode==='dry-run'?'dry-run':'fixture-complete';
} catch(error){
  run.status='partial';
  process.stderr.write('Isolated run failed: '+error.name+'\n');
} finally {
  run.fixtureCounts=counts(fixture);
  run.liveCounts=counts(live);
  for(const entry of await readdir(out,{recursive:true,withFileTypes:true})){
    if(!entry.isFile()) continue;
    const file=path.join(entry.parentPath,entry.name);
    run.artifacts[path.relative(out,file)]=await digest(file);
  }
  await save('report',run);
  console.log(run.status,path.join(out,'report.json'),await digest(path.join(out,'report.json')));
}
if(run.status==='partial') process.exitCode=1;
