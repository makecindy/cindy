import { chromium } from 'playwright-core';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';import os from 'node:os';import {fileURLToPath} from 'node:url';import {execFileSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {buildPage,root} from '../ui-page/build.mjs';import {pageResponse} from '../ui-page/run.mjs';
import definition from '../fixtures/performance-benchmark/ui-page.mjs';
import {parseArgs,findBrowser,measureScenario} from './runner-helpers.mjs';
import {summarizeHeadlessReport} from './metrics.mjs';
const options=parseArgs(process.argv.slice(2));const executablePath=findBrowser(options.browser,chromium.executablePath());
const out=options.out??await mkdtemp(path.join(os.tmpdir(),'cindy-performance-'));if(options.out)await mkdir(out,{recursive:false});
const fixtureFile=fileURLToPath(new URL('../fixtures/performance-benchmark/ui-page.mjs',import.meta.url));
let browser;const index={schemaVersion:1,mode:'headless-fixture',scope:'fixture-renderer',status:'running',samples:[],warmups:options.warmups,cleanup:{browserClosed:false},errors:[]};
const save=()=>writeFile(path.join(out,'index.json'),JSON.stringify(index,null,2));
const interrupt=()=>{index.interrupted=true;void browser?.close().catch(()=>{});};
process.on('SIGINT',interrupt);process.on('SIGTERM',interrupt);
try {
 const bundle=await buildPage({...definition,dir:path.dirname(fixtureFile),file:fixtureFile});
 const revision=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
 browser=await chromium.launch({executablePath,headless:true,timeout:30000,handleSIGINT:false,handleSIGTERM:false,handleSIGHUP:false});
 for(const scenario of options.scenarios){
  for(let run=-options.warmups;run<options.runs;run++){
   const context=await browser.newContext({viewport:definition.viewport,serviceWorkers:'block'});let blocked=0;const errors=[];
   try {
    const ctx={page:definition.name,case:scenario,theme:'light',locale:'en',platform:process.platform,viewport:definition.viewport,data:{}};
    await context.route('**/*',async route=>{const response=pageResponse(route.request().url(),bundle,ctx);if(response)await route.fulfill(response);else{blocked++;await route.abort('blockedbyclient');}});
    const page=await context.newPage();page.on('pageerror',e=>errors.push(e.name));await page.goto('http://cindy-ui.test/');
    await page.waitForFunction(()=>window.__uiPage?.ready&&window.__performanceFixture,{},{timeout:30000});
    await page.evaluate(()=>document.fonts.ready);
    const cdp=await context.newCDPSession(page);const heapBefore=await cdp.send('Runtime.getHeapUsage');const started=Date.now();
    const metrics=await page.evaluate(measureScenario,scenario);const heapAfter=await cdp.send('Runtime.getHeapUsage');
    const audit=await page.evaluate(()=>({missing:window.__uiPage.hostMissing,mutations:window.__uiPage.mutations}));
    if(audit.missing.length||audit.mutations.length)errors.push('fixture-host-contract');
    const report={kind:'cindy-headless-performance-report',version:1,mode:'headless-fixture',headless:true,...metrics,heapSamples:[{at:started,usedJSHeapSize:heapBefore.usedSize},{at:Date.now(),usedJSHeapSize:heapAfter.usedSize}],partial:false,networkBlockedRequests:blocked,errors:errors.length};
    if(blocked||errors.length||!metrics.documentVisible)throw Error(`Invalid fixture sample: blocked=${blocked}, errors=${errors.join(',')}, missing=${audit.missing.join(',')}`);
    if(run>=0){const sample=`${scenario}-${run+1}`;const dir=path.join(out,sample);await mkdir(dir);const body=JSON.stringify(report,null,2);const manifest={scenario,workloadId:'message-component-v1-'+createHash('sha256').update(JSON.stringify(metrics.workload)).digest('hex').slice(0,16),scope:'fixture-renderer',mode:'headless-fixture',cacheState:'fresh-context-after-discarded-warmup',platform:process.platform,arch:process.arch,runtimeVersion:browser.version(),hardwareId:options.hardwareId,viewport:definition.viewport,revision,dirtyFingerprint:bundle.sourceDigest};
     await writeFile(path.join(dir,'report.json'),body);await writeFile(path.join(dir,'manifest.json'),JSON.stringify(manifest,null,2));await writeFile(path.join(dir,'summary.json'),JSON.stringify(summarizeHeadlessReport(report,manifest,{sha256:createHash('sha256').update(body).digest('hex')}),null,2));index.samples.push({scenario,run:run+1,path:sample});await save();console.log(`PERFORMANCE_SAMPLE=${sample}`);
    }
   }catch(error){await writeFile(path.join(out,`${scenario}-${run<0?'warmup'+(-run):run+1}-failure.json`),JSON.stringify({scenario,run,headless:true,partial:true,blocked,errors,message:String(error.message)},null,2));throw error;}finally{await context.close();}
  }
 }
 index.status='passed';
}catch(error){index.status='failed';index.errors.push(String(error.message));process.exitCode=1;}
finally{if(browser)await browser.close();process.off('SIGINT',interrupt);process.off('SIGTERM',interrupt);index.cleanup.browserClosed=true;await save();console.log(`PERFORMANCE_REPORT=${path.join(out,'index.json')}`);}
