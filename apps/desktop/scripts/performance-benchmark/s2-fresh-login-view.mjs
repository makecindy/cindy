import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {lstat,mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {collectDesktopWhoamiReport} from '../../../../scripts/desktop-whoami.mjs';
import {defaultIsolatedUserDataDir,isOfficialProductionUserDataDir} from '../../../../scripts/restart-desktop-remote.mjs';
import {readMainCreatedAt,verifyMainGeneration} from './s2-main-generation.mjs';
import {parseReadyVerdict} from './full-desktop-startup.mjs';

const root=fileURLToPath(new URL('../../../../',import.meta.url));
const [name,...rest]=process.argv.slice(2);
assert(!rest.length && /^s2-login-[a-z0-9-]{1,48}$/.test(name));
const evidence=path.resolve(root,'../../outputs/cindy-performance-benchmark');
assert.equal((await realpath(evidence)).toLowerCase(),evidence.toLowerCase());
const dir=path.join(evidence,name);
await mkdir(dir);
const save=(key,data)=>writeFile(path.join(dir,key+'.json'),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
const sandbox='s2login_'+randomBytes(7).toString('hex');
const region='cn';
const profile=defaultIsolatedUserDataDir(sandbox,region);
const revision=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
const result={sandbox,region,revision,profile,phase:'preflight',ready:false,authenticated:null,
  route:{'claude-code':null,codex:null,pi:null},dispatched:0,windowRetained:false};
await save('plan',result);
let browser;
try{
  assert(!isOfficialProductionUserDataDir(profile));
  try { await lstat(profile); throw Error('existing-profile'); } catch(e){if(e.code!=='ENOENT') throw e;}
  const before=collectDesktopWhoamiReport({rootDir:root,userDataDir:profile});
  assert(before.processScan.ok && !before.instances.length,'checkout-busy');
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|PATHEXT|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PNPM_HOME|USERNAME|USERDOMAIN|OS|PUBLIC)$/i.test(key)));
  result.phase='visible-launch';
  const launched=spawnSync(process.execPath,[path.join(root,'scripts/desktop-restart-runner.mjs'),
    '--wait-ready','--refuse-running','--region='+region,'--isolated='+sandbox,'--isolated-auth'],{
    cwd:root,env:{...env,XDT_CDP_PORT:'00'},windowsHide:true,encoding:'utf8',timeout:300000,maxBuffer:16*1024*1024,
  });
  result.launchExit=launched.status;
  const v=parseReadyVerdict(launched.stdout??'');
  assert(launched.status===0 && v?.mode==='isolated' && v.sandbox===sandbox && v.region===region &&
    v.commit===revision && path.resolve(v.root).toLowerCase()===path.resolve(root).toLowerCase(),'invalid-launch-verdict');
  result.pid=v.pid;
  result.created=readMainCreatedAt(v.pid);
  const who=collectDesktopWhoamiReport({rootDir:root,userDataDir:profile});
  assert(who.processScan.ok && who.instances.some(i=>i.pid===v.pid && i.commitVerified && i.commit===revision &&
    i.ready && i.isolated===true && i.profileKind==='isolated-sandbox' && path.resolve(i.userDataDir).toLowerCase()===profile.toLowerCase()));
  assert.equal((await realpath(profile)).toLowerCase(),profile.toLowerCase());
  result.windowRetained=true;
  result.phase='owned-cdp';
  const [port,ws]=(await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);
  assert(/^\d+$/.test(port) && +port>1023 && +port<65536 && /^\/devtools\/browser\/[a-f0-9-]+$/i.test(ws));
  browser=await chromium.connectOverCDP('ws://127.0.0.1:'+port+ws,{timeout:8000});
  const cdp=await browser.newBrowserCDPSession();
  assert.equal((await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(p=>p.type==='browser')?.id,v.pid);
  verifyMainGeneration(result);
  result.port=Number(port);
  result.ready=true;
  await cdp.detach();
  result.phase='inspect-visible-login-view';
  const deadline=Date.now()+50000;
  do{
    const matches=[];
    for(const page of browser.contexts().flatMap(c=>c.pages())){
      const url=new URL(page.url());
      if(url.protocol!=='http:' || !['127.0.0.1','localhost'].includes(url.hostname) || url.hash.split('?')[0]!=='#/login') continue;
      const state=await page.evaluate(()=>{
        const panels=Array.from(document.querySelectorAll('[data-testid^="login-panel"]'));
        return {panelVisible:panels.some(el=>el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})&&el.getBoundingClientRect().height>0),
          documentVisible:document.visibilityState==='visible',focused:document.hasFocus()};
      });
      if(state.panelVisible && state.documentVisible) matches.push(state);
    }
    if(matches.length===1){
      result.loginView=matches[0];result.authenticated=false;result.phase='login-required';break;
    }
    if(matches.length>1){result.phase='ambiguous-login-view';break;}
    await new Promise(resolve=>setTimeout(resolve,500));
  }while(Date.now()<deadline);
  if(result.phase==='inspect-visible-login-view') result.phase='no-visible-guest-login-receipt';
} catch(error){
  result.failure=error.code??error.name;
  process.exitCode=1;
} finally {
  if(browser) await browser.close();
  await save('report',result);
  console.log(JSON.stringify({sandbox,phase:result.phase,pid:result.pid,port:result.port,authenticated:result.authenticated}));
}
