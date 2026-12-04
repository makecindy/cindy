// Run with tsx. SDK path is explicit so a different installed Pi is never silently selected.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { estimatePiContext } from '../../src/agents/pi/context-estimate.ts';
import { capToolResultTextForPersist } from '../../../../apps/desktop/src/shared/toolResultPersistCap.ts';

const [pkg, out, kind] = process.argv.slice(2);
if (kind === 'curve-diagnostic' || kind === 'curve-formal') {
  const { runCurve } = await import('./cde-context-curve.mjs');
  await runCurve(pkg, out, kind);
} else {
  await runCombinedProbe();
}

async function runCombinedProbe() {
assert(pkg && out && ['diagnostic','formal'].includes(kind), 'SDK_ROOT NEW_DIR diagnostic|formal');
const load = name => import(pathToFileURL(path.resolve(pkg, 'dist/core', name)).href);
const { SessionManager } = await load('session-manager.js');
const { formatSkillsForPrompt } = await load('skills.js');
const { buildSystemPrompt } = await load('system-prompt.js');
const { convertToLlm } = await load('messages.js');
const { prepareCompaction, compact } = await load('compaction/compaction.js');
await mkdir(out);
const bytes = value => Buffer.byteLength(value);
const now = () => performance.now();
const timed = fn => { const start = now(); const value = fn(); return { value, ms: now() - start }; };
const report = { kind, node: process.version, platform: process.platform, arch: process.arch,
  piVersion: JSON.parse(await readFile(path.join(pkg,'package.json'),'utf8')).version,
  sha256: {}, samples: [] };
for (const name of ['session-manager','system-prompt','messages','compaction/compaction']) {
  report.sha256[name] = createHash('sha256').update(await readFile(path.join(pkg,'dist/core',name+'.js'))).digest('hex');
}
const fixedSummary = 'Fixed summary for the offline fixture.';
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: {input:0, output:0, cacheRead:0, cacheWrite:0, total:0} };
const model = { id:'fixture', provider:'fixture', api:'openai-completions', maxTokens:2048, reasoning:false };
const answer = { role:'assistant', content:[{type:'text',text:fixedSummary}], stopReason:'stop',
  ...model, model:model.id, usage, timestamp:1 };
let received;
const gateway = createServer(async (req,res) => {
  let size = 0;
  for await (const chunk of req) size += chunk.length;
  received = { path:req.url, bytes:size, at:now() };
  res.end(req.url === '/summary' ? JSON.stringify(answer) : 'OK');
});
await new Promise(resolve => gateway.listen(0,'127.0.0.1',resolve));
const endpoint = 'http://127.0.0.1:' + gateway.address().port;
const profile = path.resolve(out);
const user = content => ({role:'user',content,timestamp:1});
const pattern = ' one two three four';
const corpus = n => pattern.repeat(Math.ceil(n/pattern.length)).slice(0,n);
async function sample(run) {
  const row = {run, lengths:[], results:[], compactions:[]};
  report.samples.push(row);
  const skills=[{name:'fixture',description:'Fixture skill',filePath:'/fixture/SKILL.md',baseDir:'/fixture',source:'fixture'}];
  const skillProjection=timed(()=>formatSkillsForPrompt(skills,'read'));
  row.standaloneSkillProjectionMs=skillProjection.ms;
  assert(skillProjection.value.includes('Fixture skill'));
  const prompt = timed(() => buildSystemPrompt({cwd:profile, contextFiles:[], selectedTools:['read'],
    skills}));
  row.systemWithSkillAndToolMs = prompt.ms;
  const sizes = [40000,400000,2000000];
  for (const n of sizes.slice(run%3).concat(sizes.slice(0,run%3))) {
    const session = SessionManager.inMemory(profile);
    for(let i=0;i<20;i++) session.appendMessage(user(corpus(n/20)));
    const start = now();
    const assembled = timed(() => session.buildSessionContext().messages);
    const projected = timed(() => convertToLlm(assembled.value));
    const encoded = timed(() => JSON.stringify({systemPrompt:prompt.value,messages:projected.value}));
    const response = await fetch(endpoint+'/turn',{method:'POST',body:encoded.value});
    assert.equal(await response.text(),'OK');
    assert.equal(received.bytes,bytes(encoded.value));
    const estimator = timed(() => estimatePiContext([{role:'system',content:prompt.value},...assembled.value],[]));
    const estimate = estimator.value.items.find(s=>s.source==='messages').tokens;
    assert.equal(estimate,n/4);
    row.lengths.push({inputBytes:n,messages:20,displayEstimate:estimate,providerTokens:null,
      contextMs:assembled.ms,projectMs:projected.ms,encodeMs:encoded.ms,requestBytes:received.bytes,
      prepareToBodyReceivedMs:received.at-start,displayEstimateMs:estimator.ms});
  }
  const db = new Database(path.join(out,'tool-'+run+'.sqlite'));
  try {
    db.pragma('journal_mode=WAL'); db.pragma('synchronous=NORMAL');
    db.exec('CREATE TABLE result (content TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO result VALUES (?)');
    const levels = [0,8192,1048576];
    for(const n of levels.slice(run%3).concat(levels.slice(0,run%3))) {
      const session = SessionManager.inMemory(profile);
      session.appendMessage(user('Read the fixture'));
      session.appendMessage({...answer,content:[{type:'toolCall',id:'t',name:'fixture',arguments:{}}],stopReason:'toolUse'});
      const text = corpus(n);
      session.appendMessage({role:'toolResult',toolCallId:'t',toolName:'fixture',content:[{type:'text',text}],isError:false,timestamp:2});
      session.appendMessage(user('Continue'));
      const rebuilt = timed(()=>session.buildSessionContext().messages);
      const projected = timed(()=>convertToLlm(rebuilt.value));
      assert.equal(projected.value.find(m=>m.role==='toolResult').content[0].text,text);
      const capped = timed(()=>capToolResultTextForPersist(text));
      const encoded = timed(()=>JSON.stringify(capped.value));
      const committed = timed(()=>insert.run(encoded.value));
      const saved=db.prepare('SELECT content FROM result WHERE rowid=?').pluck().get(committed.value.lastInsertRowid);
      assert.equal(JSON.parse(saved),capped.value);
      row.results.push({toolBytes:n,contextMs:rebuilt.ms,projectMs:projected.ms,capMs:capped.ms,
        encodeMs:encoded.ms,storedBytes:bytes(encoded.value),sqliteCommitMs:committed.ms});
    }
  } finally { db.close(); }
  const session = SessionManager.inMemory(profile);
  const settings = {enabled:true,keepRecentTokens:20,reserveTokens:512};
  for(let round=1;round<=3;round++) {
    for(let i=0;i<8;i++) session.appendMessage(user(corpus(256)));
    const calls=[];
    const start = now();
    const prep=prepareCompaction(session.getBranch(),settings);
    assert(prep && prep.messagesToSummarize.length>0);
    const result = await compact(prep,model,'fixture',undefined,undefined,undefined,undefined,
      (_model,context)=>({ result: async()=>{
        const body=JSON.stringify(context);
        const sent=now();
        const res=await fetch(endpoint+'/summary',{method:'POST',body});
        const reply=await res.json();
        assert.equal(received.path,'/summary');
        calls.push({requestBytes:received.bytes,elapsedMs:now()-sent});
        return reply;
      }}));
    const id=session.appendCompaction(result.summary,result.firstKeptEntryId,result.tokensBefore,result.details);
    const done=now();
    const rebuilt=timed(()=>session.buildSessionContext().messages);
    const rebuildDone=now();
    assert(rebuilt.value.some(m=>m.role==='compactionSummary' && m.summary===result.summary));
    assert.equal(session.getLeafId(),id);
    row.compactions.push({round,outcome:'success',addedUserMessages:8,addedBytes:2048,
      prepareToAppendMs:done-start,summaryFixtureCalls:calls,summaryBytes:bytes(result.summary),
      rebuildMs:rebuilt.ms,appendToRebuiltMs:rebuildDone-done,activeMessages:rebuilt.value.length});
  }
}
try {
  for(let run=0;run<=(kind==='formal'?3:1);run++) await sample(run);
} finally {
  gateway.closeAllConnections();
  await new Promise(resolve=>gateway.close(resolve));
  await writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2));
}
}
