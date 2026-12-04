// Actual native host/compiler/helper driver. Only runs on macOS, in its own userData.
import {app} from 'electron';import fs from 'node:fs';import path from 'node:path';
import {MacMenubarNativeHost} from '../../src/main/menubar/MacMenubarNativeHost';
import {emptyMenubarInputs} from '../../src/main/menubar/collect';
import {buildMenubarView} from '../../src/main/menubar/snapshot';
import {DEFAULT_MENUBAR_SETTINGS} from '../../src/shared/menubarQuota';
import {MENUBAR_HARNESS_LOGOS} from '../../src/main/menubar/logos';
import {buildMenubarUiStrings} from '../../src/main/menubar/strings';
import {setCollectionSink} from '../../src/main/performance-trace/collection-context';
const out=process.argv[2];const events:unknown[]=[],messages:unknown[]=[];const sleep=(n:number)=>new Promise(r=>setTimeout(r,n));
app.setPath('userData',path.join(out,'isolated-profile'));
app.whenReady().then(async()=>{
 if(process.platform!=='darwin')throw Error('native-menubar-requires-macOS');
 setCollectionSink(e=>events.push(e));
 const host=new MacMenubarNativeHost({onMessage:message=>messages.push(message)});
 try{
  const view=buildMenubarView({...emptyMenubarInputs(Date.now(),'Collection'),nowMs:Date.now(),locale:'en',moneySymbol:'$',settings:DEFAULT_MENUBAR_SETTINGS,
   harnessLogos:MENUBAR_HARNESS_LOGOS,uiStrings:buildMenubarUiStrings([],key=>key,'en'),t:key=>key});
  host.prepare();host.publish(view);const deadline=Date.now()+190000;
  while(!host.running&&!host.failed&&Date.now()<deadline)await sleep(100);
  if(!host.running)throw Error('native-helper-not-ready');
  for(let i=0;i<10;i++)host.publish(view);await sleep(250); // identical view while panel remains hidden
  host.open();await sleep(1000);for(let i=0;i<10;i++)host.publish(view);await sleep(250);
  host.suspend();await sleep(300); // actual native shutdown; never call this a panel-hide-only measurement
 }finally{host.stop();setCollectionSink(undefined);fs.mkdirSync(out,{recursive:true});
  fs.writeFileSync(path.join(out,'observations.jsonl'),events.map(e=>JSON.stringify(e)).join('\n')+'\n');
  fs.writeFileSync(path.join(out,'receipt.json'),JSON.stringify({messages,scope:'actual native helper hidden/open/unchanged publish/suspend; controlled view, no account'}));}
 app.quit();
}).catch(error=>{fs.mkdirSync(out,{recursive:true});fs.writeFileSync(path.join(out,'error.json'),JSON.stringify({error:String(error)}));app.exit(1);});
