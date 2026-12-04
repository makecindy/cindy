import { listenFetchLoopback } from '../../../../packages/maker-core/scripts/performance/fetch-loopback.mjs';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBound } from './b3-terminal-bound.mjs';
import { readB3ClaudeFailure } from './b3-claude-failure.mjs';
import {installB3ClickReceipt} from './b3-click-receipt.mjs';
import {readB3PersistedSnapshot, bindB3PersistedClick} from './b3-persisted-click-receipt.mjs';
import { makeFixtureHandler, heldPrimary } from './s2-local-fixture-http.mjs';
import { installS2Signals, stopAfterS2Text } from './s2-runtime-signals.mjs';
import { installForegroundTurnReply } from './foreground-turn-reply.mjs';
import { ownedIdle } from './s2-owned-idle.mjs';
import { bindIsolatedRecording, readTurn } from './turn-reply-receipts.mjs';
import { s2ProductTerminal } from './s2-turn-audit.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function reportDir(profile, id) {
  assert(/^GLOBAL-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(id));
  const dirs = [];
  for (const owner of await readdir(path.join(profile, 'owners'), { withFileTypes: true })) {
    if (!owner.isDirectory()) continue;
    const dir = path.join(profile, 'owners', owner.name, 'diagnostics', 'performance-traces', id);
    if ((await lstat(dir).catch(() => null))?.isDirectory()) dirs.push(dir);
  }
  assert.equal(dirs.length, 1, 'unique-owned-recording');
  return dirs[0];
}

export async function runB3PackageScene({ l, page, out, save, browser }) {
  assert.equal(l.b3Probe, true);
  assert.equal(l.sceneId, 'package-reply');
  const engine = process.env.CINDY_B3_ENGINE ?? 'codex';
  const intended = process.env.CINDY_B3_OUTCOME ?? 'success';
  assert(['codex', 'pi', 'claude-code'].includes(engine) && ['success', 'failure', 'cancel'].includes(intended));
  const attempt = randomUUID();
  const prompt = 'B3 probe ' + attempt;
  const model = 'b3-local-' + randomBytes(5).toString('hex');
  const providerId = 'b3-provider-' + randomBytes(5).toString('hex');
  const marker = randomBytes(16).toString('hex');
  const row = { engine, intended, attempt, promptSha256: sha(Buffer.from(prompt)), dispatch:'not-started', productTerminal:null, bound:null };
  const active = { row, attemptId:attempt, prompt, marker, receipts:[] };
  const requests = [];
  const server = createServer(makeFixtureHandler(model, () => active, requests));
  let sid, recording, armed = false;
  try {
    const port = await listenFetchLoopback(server);
    const base = 'http://127.0.0.1:' + port;
    const workspace = path.join(out, 'workspace');
    await mkdir(workspace);
    row.route = await page.evaluate(async ({base,engine,model,providerId,workspace}) => {
      const api = window.electronAPI, m = {id:model,name:'B3 fixed local model'};
      const runtimes = {[engine]:{baseUrl:base+'/'+engine+(engine==='claude-code'?'':'/v1'),
        wireProtocol:engine==='claude-code'?'anthropic-messages':'openai-chat',models:[m]}};
      const made = await api.maker.createCustomProvider({id:providerId,name:'B3 loopback',auth:{method:'none'},runtimes},{});
      if (!made.ok) throw Error('provider-create');
      const provider = (await api.maker.listProviders()).providers.find(p=>p.id===providerId);
      const route = provider?.routing?.[engine];
      const expected = base+'/'+engine+(engine==='claude-code'?'':'/v1');
      if (!provider?.connected || provider.suspended || !route || route.disabled || route.upstream!==expected ||
          route.authStrategy!=='none' || !provider.models?.[engine]?.some(x=>x.id===model&&!x.disabled)) throw Error('route-proof');
      const session = await api.localDb.sessions.create({title:'B3 isolated candidate',
        agentKind:engine==='claude-code'?'cc':engine,model,providerId,workingDir:workspace,permissionMode:'default'});
      if (!session?.id || session.model!==model || session.providerId!==providerId) throw Error('session-proof');
      location.hash='/cc-agent/'+session.id;
      return {sessionId:session.id, providerId, model, upstreamMatches:true};
    },{base,engine,model,providerId,workspace});
    sid = row.route.sessionId;
    await page.waitForFunction(id=>location.hash==='#/cc-agent/'+id && !!document.querySelector('[data-scroll-container]'),sid,{timeout:12000});
    const command = op => page.evaluate(op=>window.electronAPI.performanceTrace.command(op),op);
    await page.evaluate(id=>{
      const events=[];const listener=e=>{if(e.detail?.attempt===id)events.push({...e.detail})};
      window.addEventListener('cindy-b3-candidate',listener);
      window.__b3Receipts=()=>{window.removeEventListener('cindy-b3-candidate',listener);return events};
    },attempt);
    await page.evaluate(installForegroundTurnReply,{sessionId:sid,engine,marker,attempt:1});
    await page.evaluate(installS2Signals,{sid,engine});
    armed=true;
    const composer = page.locator('[data-plugin-ui-task="'+sid+'"] [data-chat-input-root]:visible');
    const editor = composer.locator('[contenteditable=true]:visible');
    await editor.first().waitFor({timeout:15000});
    assert.equal(await editor.count(),1,'unique-owned-editor');
    const welcome=page.getByRole('dialog').filter({has:page.getByRole('heading',{name:'欢迎使用 Cindy'})});
    if(await welcome.count()) {
      assert.equal(await welcome.count(),1,'unique-welcome');
      const buttons=welcome.locator('button');
      assert.equal(await buttons.count(),2,'welcome-controls');
      assert.equal((await buttons.last().innerText()).trim(),'开始','welcome-start-control');
      await buttons.first().click({timeout:5000});
      await welcome.waitFor({state:'hidden',timeout:5000});
      row.welcomeDismissed=true;
    }
    row.editorGate=await editor.evaluate(e=>({contentEditable:e.isContentEditable,
      blocked:!!e.closest('[inert],[aria-disabled=true]'),ariaHiddenAncestor:!!e.closest('[aria-hidden=true]')}));
    assert(row.editorGate.contentEditable&&!row.editorGate.blocked,'editor-not-interactive');
    await editor.fill(prompt);
    assert.equal(await editor.innerText(),prompt);
    const localeRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../src/renderer/i18n/locales');
    const names=[];
    for(const folder of await readdir(localeRoot,{withFileTypes:true})) {
      if(!folder.isDirectory())continue;
      const common=JSON.parse(await readFile(path.join(localeRoot,folder.name,'common.json')));
      const label=common.newChat?.sendButton?.send;
      if(typeof label==='string'&&label.length)names.push(label);
    }
    assert(names.length>0);
    const send = composer.locator([...new Set(names)].map(n=>'button[aria-label='+JSON.stringify(n)+']').join(','));
    await send.first().waitFor({state:'visible',timeout:6000});
    assert.equal(await send.count(),1,'unique-send-control');
    assert(await send.isEnabled());
    const persistedBefore = await page.evaluate(readB3PersistedSnapshot, {attempt,sessionId:sid,prompt,phase:'before'});
    await save('run1-persisted-before', persistedBefore);
    assert(persistedBefore.returned && persistedBefore.complete && persistedBefore.ownerMatches &&
      persistedBefore.routeBefore && persistedBefore.routeAfter && persistedBefore.rowCount===0, 'owned-session-not-empty-before-click');
    const started = await command('start-task-chain');
    assert.equal(started.phase,'recording');
    recording = started.reportId;
    row.reportId = recording;
    const owned = await reportDir(l.profileDir,recording);
    row.mainBefore = JSON.parse(await readFile(path.join(owned,'b3-before.json')));
    assert(row.mainBefore.pid===l.mainPid && row.mainBefore.reportId===recording && row.mainBefore.sameGeneration);
    const root = await browser.newBrowserCDPSession();
    try { assert((await root.send('SystemInfo.getProcessInfo')).processInfo.some(p=>p.type==='renderer'&&p.id===row.mainBefore.rendererPid)); }
    finally { await root.detach(); }
    row.dispatch='activation-issued';
    await send.evaluate(installB3ClickReceipt,{attempt,sessionId:sid,prompt});
    await send.click({timeout:6000});
    if (intended==='cancel') {
      await page.waitForFunction(()=>window.__s2Live?.firstTextAt!==null || window.__s2Live?.signals.length>0,null,{timeout:18000});
      const held = heldPrimary(active);
      if (held) {
        row.stop = await page.evaluate(stopAfterS2Text,sid);
        row.controlledStopRequestId = held.requestId;
      } else row.stop = {issued:false,reason:'no-unique-open-primary'};
    }
    await page.waitForFunction(()=>window.__s2Live?.signals.length>0,null,{timeout:25000});
    row.signals = await page.evaluate(()=>window.__s2Live.signals);
    row.endState = await ownedIdle(page,sid);
    if (!row.endState.settled) throw Error('owned-session-not-idle');
    const stopped = await command('stop');
    assert(stopped.reportId===recording && stopped.phase==='ready');
    const raw = await readFile(path.join(owned,'report.json'));
    const otel = await readFile(path.join(owned,'otel-traces.json'));
    const report = JSON.parse(raw);
    assert(report.reportId===recording);
    await save('run1-report',raw);
    await save('run1-otel',otel);
    row.mainAfter = JSON.parse(await readFile(path.join(owned,'b3-after.json')));
    const events = await page.evaluate(()=>window.__b3Receipts?.()??[]);
    const domActivation=await page.evaluate(()=>window.__b3ClickReceipt?.finish()??null);
    const persistedAfter = await page.evaluate(readB3PersistedSnapshot, {attempt,sessionId:sid,prompt,phase:'after'});
    await save('run1-persisted-after', persistedAfter);
    const activation=bindB3PersistedClick(domActivation,persistedBefore,persistedAfter);
    const key=activation?.candidateCount===1&&activation.clientIds?.length===1
      ?sha(Buffer.from(JSON.stringify([sid,activation.clientIds[0]]))):null;
    let anchor=null;
    if (key) {
      const base=path.join(path.dirname(owned),'task-lineage-v2',key);
      const [t,a] = await Promise.all([lstat(base+'.consumed').catch(()=>null),lstat(base+'.json').catch(()=>null)]);
      if(t?.isFile()&&t.size===0&&a?.isFile()&&a.size<512)anchor=JSON.parse(await readFile(base+'.json'));
    }
    const identity=bindIsolatedRecording({attempt:1,engine,stoppedReportId:recording},report,null);
    const turn=readTurn(identity,report);
    const spans=report.otel.resourceSpans.flatMap(r=>r.scopeSpans.flatMap(s=>s.spans));
    if (spans.filter(s=>s.name==='agent.sdk_turn.'+engine&&s.parentSpanId===identity.turnSpanId).length===1)
      row.productTerminal=s2ProductTerminal(turn,spans.find(s=>s.spanId===identity.turnSpanId),row.signals);
    const same=['pid','origin','rendererPid','webContentsId','windowId','reportId'].every(k=>row.mainBefore[k]===row.mainAfter[k]);
    row.bound=same&&row.mainAfter.sameGeneration ? resolveBound({report,reportId:recording,attempt,events,anchor,activation,sessionId:sid,
      mainBefore:row.mainBefore,mainAfter:row.mainAfter,mainPid:l.mainPid}) : {intervalMs:null,reason:'main-window-generation'};
    row.reportSha256=sha(raw);row.otelSha256=sha(otel);
    row.requests=requests.filter(x=>x.scope==='primary'&&x.attemptId===attempt).length;
    const primary = requests.filter(x=>x.scope==='primary' && x.attemptId===attempt);
    const claudeFailure = intended === 'failure' && engine === 'claude-code';
    if (claudeFailure && primary.length) {
      const sdkId = await page.evaluate(async id => {
        const session = await window.electronAPI.localDb.sessions.get(id);
        return session?.id === id && ['cc','claude-code'].includes(session.agentKind) ? session.sdkSessionId : null;
      }, sid);
      row.nativeFailure = await readB3ClaudeFailure(l.sdkIsolation?.CLAUDE_CONFIG_DIR, sdkId, prompt, primary, attempt);
    }
    const ownedOutcome = intended==='cancel'
      ? primary.length===1 && row.stop?.issued && row.stop?.sessionMatches &&
        primary[0].requestId===row.controlledStopRequestId && primary[0].status===200 && primary[0].closedBeforeFinish
      : intended==='failure' ? primary.length>0 && primary.every(x=>x.status===400) && (!claudeFailure || Boolean(row.nativeFailure))
      : primary.length===1 && primary[0].status===200 && !primary[0].closedBeforeFinish;
    await save('run1-b3-bound',{schema:'b3-package-product-terminal-v1',runId:l.runId,reportId:recording,
      attempt,events,anchor,activation,domActivation,sessionId:sid,mainBefore:row.mainBefore,mainAfter:row.mainAfter,mainPid:l.mainPid,
      reportSha256:row.reportSha256,otelSha256:row.otelSha256,result:row.bound});
    row.passed=row.productTerminal===(intended==='failure'?'failed':intended==='cancel'?'cancelled':'success') &&
      row.bound?.outcome===row.productTerminal && Array.isArray(row.bound.intervalMs) && ownedOutcome;
    await save('index',row);
    return row.passed;
  } catch(e) {
    row.reason=e.message;row.errorClass=e.name;
    await page.screenshot({path:path.join(out,'failure-screen.png')}).catch(()=>{});
    row.overlay=await page.evaluate(()=>({hash:location.hash,
      dialogs:[...document.querySelectorAll('[role="dialog"],[data-state="open"],[aria-modal="true"]')]
        .filter(el=>el.getClientRects().length).slice(0,12).map(el=>({role:el.getAttribute('role'),
          testId:el.getAttribute('data-testid'),label:el.getAttribute('aria-label'),state:el.getAttribute('data-state'),
          heading:el.querySelector('h1,h2,h3,[role="heading"]')?.textContent?.slice(0,100)??null,
          buttonLabels:[...el.querySelectorAll('button')].filter(b=>b.getClientRects().length)
            .map(b=>b.textContent?.trim().slice(0,80)).slice(0,12),
          buttons:[...el.querySelectorAll('button[data-testid]')].filter(b=>b.getClientRects().length)
            .map(b=>b.getAttribute('data-testid')).slice(0,15)}))})).catch(()=>null);
    await save('index',row);
    return false;
  } finally {
    await page.evaluate(()=>window.__b3ClickReceipt?.finish()).catch(()=>{});
    if (armed) await page.evaluate(()=>{window.__s2Live?.off();delete window.__s2Live;window.__foregroundTurnReply?.finish();}).catch(()=>{});
    if(sid && !row.endState?.settled) {
      row.cleanupStop=await page.evaluate(async id=>{const q=await window.electronAPI.maker.input.stop(id,{keepQueue:false});
        return {matches:q.sessionId===id,pending:q.pendingQueue.length,turn:q.turnInProgress??null};},sid).catch(()=>null);
    }
    await save('server-receipts',{attempt,engine,intended,requests});
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
}
