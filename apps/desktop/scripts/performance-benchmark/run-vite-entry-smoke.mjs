import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseViteStage, startEntryBrowserTrace, startEntryRequests } from './vite-entry-stages.mjs';

const here = fileURLToPath(import.meta.url);
const repo = path.resolve(path.dirname(here),'../../../..');
const desktop = path.join(repo,'apps/desktop');
const renderer = path.join(desktop,'src/renderer');
const require = createRequire(import.meta.url);
const files = ['index.tsx','main-entry.tsx','App.tsx'];
const entries = ['dispatch','mainEntry','app'];
async function checkServer() {
  const {createServer} = await import('vite');
  const {default:react} = await import('@vitejs/plugin-react');
  const cacheDir = await mkdtemp(path.join(tmpdir(),'cindy-vite-'));
  let server;
  try {
    server = await createServer({root:renderer,configFile:false,envFile:false,cacheDir,plugins:[react()],
      resolve:{alias:{'@':renderer}},logLevel:'silent',optimizeDeps:{noDiscovery:true,include:[]},
      server:{middlewareMode:true,hmr:false,watch:null,preTransformRequests:false}});
    const results = [];
    for (const [index,file] of [...files,...files,'absent-fixture.tsx'].entries()) {
      process.stderr.write('CINDY_ENTRY_BEGIN ' + index + '\n');
      try {
        const response = await server.transformRequest('/' + file);
        results.push({ index,ok:typeof response?.code === 'string' });
      } catch { results.push({index,ok:false}); }
      process.stderr.write('CINDY_ENTRY_END ' + index + '\n');
    }
    process.stdout.write(JSON.stringify(results));
  } finally {
    try { if(server) await server.close(); } finally { await rm(cacheDir,{recursive:true,force:true,maxRetries:3}); }
  }
}
async function checkBrowser(executablePath) {
  const {chromium} = await import('playwright-core');
  const {createServer} = await import('vite');
  const scratch = await mkdtemp(path.join(tmpdir(),'cindy-a1-browser-'));
  let server,browser;
  try {
    const fixtureFiles = {
      'index.html':'<!doctype html><title>fixture</title>',
      'index.tsx':"await import('./main-entry.tsx')",
      'main-entry.tsx':"await import('./App.tsx')",
      'App.tsx':'globalThis.cindyFixtureExecuted = true',
    };
    for (const [name,body] of Object.entries(fixtureFiles)) await writeFile(path.join(scratch,name),body);
    server = await createServer({root:scratch,configFile:false,envFile:false,cacheDir:path.join(scratch,'cache'),
      logLevel:'silent',optimizeDeps:{noDiscovery:true,include:[]},
      server:{host:'127.0.0.1',port:0,hmr:false,watch:null,preTransformRequests:false}});
    await server.listen();
    const addr = server.httpServer.address();
    const origin = 'http://127.0.0.1:' + addr.port;
    browser = await chromium.launch({executablePath,headless:true});
    const page = await browser.newPage();
    let executed = false;
    await page.goto(origin);
    const cdp = await page.context().newCDPSession(page);
    const stopRequests = await startEntryRequests(cdp,origin);
    const stop = await startEntryBrowserTrace(cdp,origin);
    let trace,network;
    try {
      executed = await page.evaluate(async()=>{ await import('/index.tsx'); return globalThis.cindyFixtureExecuted === true; });
    } finally { trace = await stop(); network = await stopRequests(); await cdp.detach(); }
    return {version:browser.version(),executed,trace,network};
  } finally {
    try { if(browser) await browser.close(); } finally {
      try { if(server) await server.close(); } finally { await rm(scratch,{recursive:true,force:true,maxRetries:3}); }
    }
  }
}
async function run() {
  const [executablePath,output] = process.argv.slice(2);
  assert(executablePath && output);
  const report = {passed:false, viteVersion:require('vite/package.json').version, sourceSha256:{}};
  const viteDir = path.dirname(require.resolve('vite/package.json'));
  const core = path.join(viteDir,'dist/node/chunks/dep-Dm0c1Wj2.js');
  for (const [name,file] of Object.entries({ runner:here, collector:path.join(path.dirname(here),'vite-entry-stages.mjs'),
    viteCore:core, rendererConfig:path.join(desktop,'vite.renderer.config.ts'),
    ...Object.fromEntries(files.map((f,i)=>[entries[i],path.join(renderer,f)])) })) {
    report.sourceSha256[name] = createHash('sha256').update(await readFile(file)).digest('hex');
  }
  try {
    const child = spawnSync(process.execPath,[here,'--server'],{cwd:repo,encoding:'utf8',timeout:30000,
      env:{ ...process.env, DEBUG:'vite:load,vite:transform,vite:cache,vite:plugin-transform',VITE_DEBUG_FILTER:'',DEBUG_COLORS:'0',DEBUG_HIDE_DATE:'1'},
      maxBuffer:4*1024*1024,windowsHide:true});
    assert.equal(child.status,0,'Isolated Vite server failed');
    report.requests = JSON.parse(child.stdout).map(r=>({...r,entry:entries[r.index%3],condition:r.index<3?'first':'repeat',receipts:[]}));
    report.requests[6].entry = null; report.requests[6].condition='missing';
    let current = null;
    for (const line of child.stderr.split(/\r?\n/)) {
      const boundary = /^CINDY_ENTRY_(BEGIN|END) (\d+)$/.exec(line);
      if(boundary) { current = boundary[1] === 'BEGIN' ? Number(boundary[2]) : null; continue; }
      const receipt = parseViteStage(line);
      if(current !== null && receipt && receipt.entry === report.requests[current].entry) report.requests[current].receipts.push(receipt);
    }
    for (const r of report.requests) {
      const stageMs = stage => r.receipts.find(receipt=>receipt.stage === stage)?.ms ?? null;
      r.direct = {loadMs:stageMs('load'),transformMs:stageMs('transform'),viteCpuMs:null,dependencyGraphCriticalPathMs:null};
    }
    report.browser = await checkBrowser(executablePath);
    for (const r of report.requests.slice(0,3)) {
      assert(r.ok);
      assert(r.receipts.some(s=>s.stage==='transformHook'));
      for (const stage of ['load','transform']) assert.equal(r.receipts.filter(s=>s.stage===stage).length,1);
    }
    for (const r of report.requests.slice(3,6)) {
      assert(r.ok); assert.deepEqual(r.receipts.map(s=>s.stage),['memoryHit']);
    }
    assert(!report.requests[6].ok);
    assert(report.browser.executed && report.browser.trace.identityConfirmed);
    for (const e of entries) {
      assert(report.browser.trace.byEntry[e].compileMs?.length);
      assert.equal(report.browser.network.byEntry[e]?.[0]?.outcome,'completed');
    }
    report.passed=true;
  } finally { await writeFile(output,JSON.stringify(report,null,2),{flag:'wx'}); }
}
if (process.argv[2] === '--server') await checkServer();
else await run();
