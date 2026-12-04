import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export function historyDataset({seed,rows=80,sessions=2,rowsPerSession}) {
  assert(Number.isSafeInteger(seed),'Integer dataset seed required');
  assert(Number.isSafeInteger(rows)&&rows>=sessions&&Number.isSafeInteger(sessions)&&sessions>=1&&sessions<=1000&&rows<=140000,'History budget exceeded');
  rowsPerSession??=Array.from({length:sessions},(_,i)=>Math.floor(rows/sessions)+(i<rows%sessions?1:0));
  assert(rowsPerSession.length===sessions&&rowsPerSession.every(n=>Number.isSafeInteger(n)&&n>0)&&rowsPerSession.reduce((a,b)=>a+b,0)===rows,'Invalid session row distribution');
  const id=createHash('sha256').update(JSON.stringify({version:1,seed,rows,sessions,rowsPerSession})).digest('hex');
  return {id,seed,rows,sessions,rowsPerSession,kind:'synthetic-text-code-table',totalRows:rows};
}

/** Same no-auth, non-serving loopback route as packaged history. This admits
 * synthetic DB sessions through the real catalog; it never sends a model turn. */
export async function prepareHistoryRoute(page,ownerId,{ownedRoute,onCreated=async()=>{}}={}) {
  assert(/^[-a-zA-Z0-9_]{1,80}$/.test(ownerId));
  const key=createHash('sha256').update(ownerId).digest('hex').slice(0,24);
  const route={providerId:'local-history-'+key,model:'history-'+key,ownerId};
  const creation=await page.evaluate(async({route,ownedRoute})=>{
    const api=window.electronAPI.maker,url='http://127.0.0.1:9/codex/v1';
    const snapshot=await api.listProviders(),p=snapshot.providers.find(p=>p.id===route.providerId);
    const ownerScope={dataOwnerId:snapshot.dataOwnerId,ownerGeneration:snapshot.ownerGeneration};
    if(!Number.isSafeInteger(ownerScope.ownerGeneration)||!(ownerScope.dataOwnerId===null||typeof ownerScope.dataOwnerId==='string'))throw Error('history-provider-owner-unavailable');
    if(p){
      if(ownedRoute?.providerId!==route.providerId||ownedRoute?.ownerId!==route.ownerId||ownedRoute?.createdByDriver!==true||ownedRoute.ownerScope?.dataOwnerId!==ownerScope.dataOwnerId||ownedRoute.ownerScope?.ownerGeneration!==ownerScope.ownerGeneration)throw Error('history-provider-ownership-conflict');
      return {created:false,ownerScope};
    }else{
      const result=await api.createCustomProvider({id:route.providerId,name:'Owned history fixture',auth:{method:'none'},runtimes:{codex:{baseUrl:url,wireProtocol:'openai-chat',models:[{id:route.model,name:'History fixture'}]}}},{});
      if(!result.ok)throw Error('history-provider-create');
      return {created:true,ownerScope};
    }
  },{route,ownedRoute:ownedRoute?{...ownedRoute,ownerScope:ownedRoute.ownerScope}:null});
  const owned={...route,createdByDriver:true,modelDispatch:false,boundary:'catalog-admission-only-non-serving-loopback'};
  // Account identity is only needed for the owner-bound delete API, not evidence.
  Object.defineProperty(owned,'ownerScope',{value:creation.ownerScope});
  // Retain ownership before route readback or seed writes can fail.
  if(creation.created)await onCreated(owned);
  await page.evaluate(async route=>{
    const p=(await window.electronAPI.maker.listProviders()).providers.find(p=>p.id===route.providerId),url='http://127.0.0.1:9/codex/v1';
    const r=p?.routing?.codex;
    if(!p?.connected||p.suspended||!r||r.disabled||r.upstream!==url||r.authStrategy!=='none'||!p.models?.codex?.some(m=>m.id===route.model&&!m.disabled))throw Error('history-provider-route-proof');
  },route);
  return owned;
}

export async function releaseHistoryRoute(page,route) {
  assert(route?.createdByDriver===true&&route.ownerId,'history-provider-ownership-required');
  const expected='local-history-'+createHash('sha256').update(route.ownerId).digest('hex').slice(0,24);
  assert.equal(route.providerId,expected,'history-provider-owner-mismatch');
  return page.evaluate(async route=>{
    const api=window.electronAPI.maker,snapshot=await api.listProviders();
    if(snapshot.dataOwnerId!==route.ownerScope?.dataOwnerId||snapshot.ownerGeneration!==route.ownerScope?.ownerGeneration)throw Error('history-provider-ownership-conflict');
    const p=snapshot.providers.find(p=>p.id===route.providerId);
    if(!p)return {providerId:route.providerId,confirmed:true,alreadyAbsent:true};
    const r=p.routing?.codex;
    if(p.name!=='Owned history fixture'||r?.upstream!=='http://127.0.0.1:9/codex/v1'||r.authStrategy!=='none'||p.models?.codex?.length!==1||p.models.codex[0].id!==route.model)throw Error('history-provider-ownership-conflict');
    const result=await api.deleteCustomProvider(route.providerId,route.ownerScope);
    if(result?.ok!==true)throw Error('history-provider-delete-unconfirmed');
    const remaining=(await api.listProviders()).providers.some(p=>p.id===route.providerId);
    if(remaining)throw Error('history-provider-delete-unconfirmed');
    return {providerId:route.providerId,confirmed:true,alreadyAbsent:false};
  },{...route,ownerScope:route.ownerScope});
}

/** Setup only: real application IPC writes, only driver-owned synthetic rows. */
export async function prepareHistory({page,dataset,ownerId,signal,onSession=async()=>{},onStage=()=>{},ownedRoute,onProvider=async()=>{}}) {
  assert(/^[-a-zA-Z0-9_]{1,80}$/.test(ownerId));
  signal?.throwIfAborted();onStage('history-provider');
  const route=await prepareHistoryRoute(page,ownerId,{ownedRoute,onCreated:onProvider});
  const result={...dataset,ownerId,route,entries:[]};
  for(let index=0;index<dataset.sessions;index++) {
    signal?.throwIfAborted();
    const tag=`workload-${ownerId}-${index}`,title=`Cindy workload ${ownerId} ${index}`;
    onStage('history-session-create');
    const session=await page.evaluate(async({title,route})=>window.electronAPI.localDb.sessions.create({title,agentKind:'codex',model:route.model,providerId:route.providerId,workspaceKind:'dialogue'}),{title,route});
    assert(typeof session?.id==='string','Missing application session identity');
    assert(session.model===route.model&&session.providerId===route.providerId,'history-session-route');
    const entry={id:session.id,title,tag,rows:dataset.rowsPerSession[index]};result.entries.push(entry);await onSession(entry);
    // Batches only bound transport work; every row uses the existing production create API.
    onStage('history-row-write');
    for(let start=0;start<entry.rows;start+=32){signal?.throwIfAborted();
      const count=await page.evaluate(async({entry,start,end,seed})=>{
        let written=0;for(let i=start;i<end;i++){
          const marker=`${entry.tag}-${i+1}`;
          const content=i%2===0?`Synthetic history ${seed}:${i+1}`:`## ${marker}\n\nSynthetic paragraph ${seed}:${i+1}.\n\n\`\`\`js\nconst value = ${i};\n\`\`\`\n\n|Row|Value|\n|---|---|\n|${i}|${seed}|`;
          const row=await window.electronAPI.localDb.messages.create(entry.id,{clientId:marker,role:i%2?'assistant':'user',content});
          if(row?.clientId!==marker)throw Error('History write not confirmed');written++;
        }return written;
      },{entry,start,end:Math.min(start+32,entry.rows),seed:dataset.seed});
      assert.equal(count,Math.min(32,entry.rows-start));
    }
  }
  return result;
}

/** Only geometry and synthetic row IDs are retained, never user message text. */
export async function historyViewport(page,entry) {
  return page.evaluate(({id,tag})=>{
    const rows=[...document.querySelectorAll('[data-message-client-id]')].filter(e=>e.dataset.messageClientId.startsWith(tag+'-'));
    const visible=rows.filter(e=>{const r=e.getBoundingClientRect(),s=e.closest('[data-scroll-container]')?.getBoundingClientRect();return r.width>0&&r.height>0&&r.bottom>Math.max(0,s?.top??0)&&r.top<Math.min(innerHeight,s?.bottom??innerHeight);});
    return {sessionId:id,routeMatches:(()=>{try{return decodeURIComponent(location.hash.slice(1).split(/[?#]/)[0]).replace(/\/$/,'')==='/cc-agent/'+id;}catch{return false;}})(),at:performance.now(),clock:'renderer-performance',timeOrigin:performance.timeOrigin,visibility:document.visibilityState,visibleIds:visible.map(e=>e.dataset.messageClientId),mountedCount:rows.length};
  },entry);
}

export async function exerciseHistory({page,dataset,cycles=2,pages=1,signal,record=async()=>{}}) {
  assert(Number.isSafeInteger(cycles)&&cycles>0&&cycles<=30000&&Number.isSafeInteger(pages)&&pages>=0&&pages<=100);
  const receipts=[];
  for(let cycle=0;cycle<cycles;cycle++)for(const entry of dataset.entries){
    signal?.throwIfAborted();const started=performance.now();
    await page.getByText(entry.title,{exact:true}).filter({visible:true}).first().click({timeout:10000});
    await page.waitForFunction(({id,tag})=>location.hash.includes(id)&&[...document.querySelectorAll('[data-message-client-id]')].some(e=>e.dataset.messageClientId.startsWith(tag+'-')&&e.getBoundingClientRect().height>0),entry,{timeout:15000});
    const first=await historyViewport(page,entry);assert(first.routeMatches&&first.visibleIds.length>0,'No real history rows presented');
    const receipt={kind:'history-open',cycle,entry,elapsedDriverMs:performance.now()-started,first,activityCount:1};receipts.push(receipt);await record(receipt);
    const list=page.locator('[data-scroll-container]').filter({has:page.locator(`[data-message-client-id^="${entry.tag}-"]`)}).first();
    for(let n=0;n<pages;n++){
      signal?.throwIfAborted();const before=await historyViewport(page,entry);await list.hover();await page.mouse.wheel(0,-1200);
      // A real browser frame, not a fabricated trace or an arbitrary fixed sleep.
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      const after=await historyViewport(page,entry),changed=JSON.stringify(before.visibleIds)!==JSON.stringify(after.visibleIds);
      const item={kind:'history-scroll',cycle,page:n,entry,before,after,changed,activityCount:changed?1:0};receipts.push(item);await record(item);
    }
  }
  return receipts;
}
