import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';
import { buildPage } from '../ui-page/build.mjs';
import { origin, pageResponse, writeBundle } from '../ui-page/run.mjs';
import definition from '../fixtures/companion-performance/suite.mjs';
import { armTerminalRowReceipt } from './terminal-row-receipt.mjs';

export const engines = ['claude-code', 'codex', 'pi'];
export const outcomes = ['success', 'failure', 'cancel'];
export function plan(reason) {
  return engines.flatMap(engine => outcomes.map(intended => ({
    engine, intended, preflight: reason, dispatch: 'not-started', terminal: null,
    receipt: null, cleanup: 'not-needed',
  })));
}

export function counts(rows) {
  const sent = rows.filter(r => r.dispatch === 'acknowledged');
  return { planned: rows.length, notStarted: rows.filter(r => r.dispatch === 'not-started').length,
    dispatchUnknown: rows.filter(r => r.dispatch === 'unknown').length, dispatched: sent.length,
    ...Object.fromEntries(outcomes.map(k => [k, sent.filter(r => r.terminal === k).length])),
    unknownTerminal: sent.filter(r => r.terminal === null).length,
    missingFinalDom: sent.filter(r => r.receipt?.finalSnapshotToExpectedRowMutationMs == null).length };
}

export async function runMatrix(rows, save) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'cindy-s2-isolated-'));
  let app;
  try {
    const file = fileURLToPath(new URL('../fixtures/companion-performance/suite.mjs', import.meta.url));
    const bundle = await buildPage({ ...definition, file, dir: path.dirname(file) });
    const dir = path.join(scratch,'bundle');
    await writeBundle(dir,bundle);
    await writeFile(path.join(dir,'case.html'), pageResponse(origin+'/',bundle,{
      page:definition.name,case:'default',theme:'light',locale:'en',platform:process.platform,
      viewport:definition.viewport,data:{},
    }).body,{flag:'wx'});
    const profile = path.join(scratch,'profile');
    await mkdir(profile);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|LANG|LC_ALL)$/i.test(key)));
    const host = fileURLToPath(new URL('../ui-page/electron.cjs', import.meta.url));
    app = await _electron.launch({executablePath:createRequire(import.meta.url)('electron'),
      args:[host,'--disable-background-networking'],env:{...env,CINDY_UI_PROFILE:profile,
        CINDY_UI_BUNDLE_DIR:dir,CINDY_UI_EVIDENCE_DIR:scratch,CINDY_UI_PREVIEW:'1'}});
    const page = await app.firstWindow();
    for (const [i,row] of rows.entries()) {
      let armed=false;
      try {
        await page.goto(origin+'/case.html');
        await page.waitForFunction(()=>window.__companionPerformance);
        await page.evaluate(()=>window.__companionPerformance.open('beta'));
        await page.locator('[data-message-client-id="fixture-beta-300"]').waitFor();
        const scope={attempt:i+1,engine:row.engine,sessionId:'fixture-session-beta',marker:randomBytes(16).toString('hex')};
        await page.evaluate(armTerminalRowReceipt,scope);
        row.preflight='owned-mock-page-ready';
        armed=true;
        row.dispatch='unknown';
        await page.evaluate(async ({scope,intended})=>{
          const emit=(type,data)=>window.__uiPage.emit('maker-event',{sessionId:scope.sessionId,
            persistId:'s2-'+scope.marker,event:{source:scope.engine,type,data}});
          if (intended==='success') {
            emit('text',{text:scope.marker,isFinal:false});
            const deadline=performance.now()+3000;
            while(![...document.querySelectorAll('[data-message-client-id="s2-'+scope.marker+'"] p')].some(p=>p.textContent.trim()===scope.marker)){
              if(performance.now()>deadline) throw Error('fixture-initial-row-missing');
              await new Promise(resolve=>requestAnimationFrame(resolve));
            }
            emit('text',{text:scope.marker+' complete',isFinal:true,isFullText:true});
          }
          if (intended==='failure') emit('error',{message:'synthetic failure',isTerminal:true});
          else emit('done',{cancelled:intended==='cancel'});
        },{scope,intended:row.intended});
        row.dispatch='acknowledged';
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      } finally {
        if (armed) {
          row.cleanup='observer-unconfirmed';
          row.receipt=await page.evaluate(()=>window.__terminalRowReceipt.finish());
          row.cleanup='observer-removed';
          const t=row.receipt.terminals;
          if (t.done+t.failed+t.cancelled===1) row.terminal=t.done?'success':t.failed?'failure':'cancel';
        }
        await save('attempt-'+(i+1),row);
      }
      if (row.terminal!==row.intended) throw Error('terminal-mismatch');
    }
    return bundle.sourceDigest;
  } finally {
    try { if(app) await app.close(); } finally { await rm(scratch,{recursive:true,maxRetries:3}); }
  }
}
