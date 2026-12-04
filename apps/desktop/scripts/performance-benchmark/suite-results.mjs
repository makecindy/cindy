import {experiencePage} from './real-usage/experience-page.mjs';
import {observationReport,observationHtml} from './real-usage/observation-fields.mjs';
import {accountExperience} from './real-usage/experience-report.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const json=async file=>JSON.parse(await readFile(file,'utf8'));
const escape=text=>String(text??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

async function readBatch(directory) {
  const root=await realpath(directory);
  const [run,inputs,ledger,check,planBytes,lockBytes]=await Promise.all([
    ...['run','inputs','fields','evidence-check'].map(name=>json(path.join(root,name+'.json'))),
    ...['preflight','run-lock'].map(name=>readFile(path.join(root,name+'.json'))),
  ]);
  const plan=JSON.parse(planBytes), lock=JSON.parse(lockBytes);
  assert(run.finishedUtc && run.runId===plan.runId && lock.runId===run.runId && ledger.runId===run.runId);
  assert.equal(hash(planBytes),lock.planSha256);
  assert.equal(hash(lockBytes),run.runLockSha256);
  assert.deepEqual(plan.scenes.map(s=>s.id),run.scenarios.map(s=>s.id));
  const artifacts=new Map();
  for(const source of inputs.sources) {
    assert.equal(source.runId,run.runId);
    const file=await realpath(path.resolve(root,source.file)), rel=path.relative(root,file);
    assert(rel && !path.isAbsolute(rel) && !rel.startsWith('..'));
    assert.equal(hash(await readFile(file)),source.sha256,'Changed evidence: '+source.file);
    artifacts.set(source.sceneId+'|'+source.sha256,source.file);
  }
  const scoped=await Promise.all(run.scenarios.map(async (slot,i)=>{
    const spec=plan.scenes[i], rows=[],conditions=[];
    for(const field of ledger.fields) {
      for(const item of field.rows.filter(r=>!['numeric','bounded'].includes(r.status))) {
        const source=artifacts.get(slot.id+'|'+item.evidence?.sha256);
        if(source)conditions.push({field:field.id,status:item.status,state:item.state,reason:item.reason,
          source,sha256:item.evidence.sha256,pointer:item.evidence.pointer});
      }
      for(const item of field.rows.filter(r=>['numeric','bounded'].includes(r.status))) {
        const source=artifacts.get(slot.id+'|'+item.evidence?.sha256);
        if(source)rows.push({field:field.id,status:item.status,unit:field.unit,data:item.data??item.intervalMs,
          source,pointer:item.evidence.pointer,sha256:item.evidence.sha256,
          conditions:item.conditions,comparisonEligible:item.eligible===true,declaredObservation:slot.observed?.includes(field.id)===true});
      }
    }
    const evidenceIssues=check.issues.filter(issue=>issue.scene===slot.id || issue.identity?.includes('"'+slot.id+'"'));
    const verdict=slot.status==='blocked'?'受阻':slot.status==='failed'?'执行失败':
      !(slot.driverUnchanged??run.driverUnchanged)?'驱动发生变化，待复测':
      check.differences.length || evidenceIssues.length?'证据核对未通过':
      slot.status==='validated-contract'?'功能核验完成':
      slot.verdict==='完成' && rows.length?'脚本完成且已取数':'未取得可验收读数';
    let reason=slot.reason??slot.verdictReason, outcome=null;
    if(slot.status==='no-observations') {
      const reasons=[];
      for (const a of slot.artifacts??[]) {
        const isReport=path.basename(a.file)==='report.json';
        if(!isReport)continue;
        const file=await realpath(path.resolve(root,a.file)), rel=path.relative(root,file);
        assert(rel.startsWith(slot.id+path.sep) && !path.isAbsolute(rel));
        const bytes=await readFile(file);
        assert.equal(hash(bytes),a.sha256);
        const report=JSON.parse(bytes);
        if(typeof report.reason==='string')reasons.push(report.reason);
      }
      if(reasons.length)reason=[...new Set(reasons)].join(' / ');
    }
    if(slot.status==='failed' && spec.accountRun) {
      const directory=path.join(root,slot.id);
      const receipt=await json(path.join(directory,'receipt.json')).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
      const ref=receipt?.sources?.find(f=>f.file==='outcome-mismatch.json');
      if(ref) {
        const bytes=await readFile(path.join(directory,ref.file));assert.equal(hash(bytes),ref.sha256);
        const raw=JSON.parse(bytes);assert.equal(raw.runId,run.runId);assert.equal(raw.sceneId,slot.id);
        assert.equal(raw.traceSha256,hash(await readFile(path.join(directory,'task-otel.json'))));
        assert.equal(path.basename(raw.ui),raw.ui);
        const ui=await json(path.join(directory,raw.ui));
        assert.deepEqual(raw.observed,ui.result.signals);assert.equal(raw.attemptId,ui.attemptId);
        outcome={expected:raw.expected,observed:raw.observed,stopIssued:raw.stopIssued,file:slot.id+'/'+ref.file,sha256:ref.sha256};
      }
    }
    return {id:slot.id,verdict,scope:slot.scope,originalScope:spec.designScope??slot.scope,
      environment:spec.accountRun?'实包账户模型':spec.controlledFault?'实包受控故障':
        spec.packaged || spec.candidateRun?'实包本地界面':spec.contractCheck?'功能契约':
        spec.sshRecovery?'SSH 测试主机受控断线':slot.id.startsWith('dev-')?'开发版与本地夹具':'组件或受控专项',
      runId:run.runId,driver:lock.driver.sha256,executed:slot.executed,reason,outcome,login:slot.login??null,
      accountEngine:spec.accountVariant && spec.accountRun ? spec.accountVariant.engine:null,
      report:path.join(root,'index.html'),rows,conditions,requestedGroups:slot.metrics,
      evidenceIssues};
  }));
  const experience=plan.scenes.some(s=>s.accountRun)?
    await accountExperience(root,run,plan,await json(path.join(root,'run-facts.json')),scoped,new Map(ledger.fields.map(f=>[f.id,f.unit]))):null;
  return {experience,runId:run.runId,startedUtc:run.startedUtc,root,driverUnchanged:run.driverUnchanged,
    status:run.status,candidate:run.candidateBuild?.asarSha256??null,check,scoped,
    catalog:ledger.fields.map(f=>f.id),fieldReasons:Object.fromEntries(ledger.fields.filter(f=>f.reason).map(f=>[f.id,f.reason]))};
}

// Each scene keeps its latest attempted result, even when a retry failed.
export async function observations(out,directories){
  assert(directories.length,'Expected completed suite runs');
  const all=[];
  for(const directory of directories)all.push(await readBatch(directory));
  all.sort((a,b)=>a.startedUtc.localeCompare(b.startedUtc));
  assert.equal(new Set(all.map(b=>b.runId)).size,all.length,'Repeated run');
  const experience=all.map(b=>b.experience).filter(Boolean);
  const report=observationReport(experience);
  await mkdir(out);
  const write=(name,value)=>writeFile(path.join(out,name),value,{flag:'wx'});
  await write('account-experience.json',JSON.stringify(experience,null,2));
  await write('account-fields.json',JSON.stringify(report,null,2));
  const html=observationHtml(report);
  await write('account-fields.html',html);
  await write('index.html',html);
  return {out,logicalRequirements:report.scenes.length,attempts:report.attempts,
    candidates:[...new Set(all.map(b=>b.candidate))]};
}

// All earlier attempts and their distinct scopes remain in the machine report.
export async function results(out,directories) {
  assert(directories.length,'Expected at least one completed suite run');
  const all=[];
  for(const directory of directories)all.push(await readBatch(directory));
  all.sort((a,b)=>a.startedUtc.localeCompare(b.startedUtc));
  const latest=new Map(),history=new Map(),catalog=all[0].catalog;
  assert.equal(new Set(all.map(b=>b.runId)).size,all.length,'Repeated run');
  for(const batch of all) {
    assert.deepEqual(batch.catalog,catalog);
    assert.equal(batch.candidate,all[0].candidate,'Cannot combine candidates');
    for(const scene of batch.scoped) {
      const previous=history.get(scene.id)??[];
      previous.push(scene); history.set(scene.id,previous); latest.set(scene.id,scene);
    }
  }
  const scenes=[...latest.values()], fields=catalog.map(id=>{
    const sources=scenes.filter(s=>s.verdict==='脚本完成且已取数' && s.rows.some(r=>r.field===id));
    const planned=scenes.filter(s=>s.requestedGroups.includes(id.split('.')[0]));
    const conditions=scenes.flatMap(s=>s.conditions.filter(c=>c.field===id).map(c=>({...c,scene:s.id})));
    const reason=sources.length?null:conditions.length?[...new Set(conditions.map(c=>c.reason||c.state||c.status))].join(' / '):
      all.map(b=>b.fieldReasons[id]).filter(Boolean).at(-1)??'无已验收的数值或区间';
    return {id,scenes:sources.map(s=>s.id),environments:[...new Set(sources.map(s=>s.environment))],reason,conditions,
      plannedScenes:planned.map(s=>s.id),comparisonEligible:sources.some(s=>s.rows.some(r=>r.field===id && r.comparisonEligible))};
  });
  const counts={};
  for(const scene of scenes) counts[scene.verdict]=(counts[scene.verdict]??0)+1;
  const batchInfo=all.map(({scoped,catalog,experience,...b})=>b);
  const write=(name,content)=>writeFile(path.join(out,name),content,{flag:'wx'});
  await mkdir(out);
  const experience=all.map(b=>b.experience).filter(Boolean);
  if(experience.length){
    const observed=observationReport(experience);
    await write('account-fields.json',JSON.stringify(observed,null,2));
    await write('account-fields.html',observationHtml(observed));
    await write('account-experience.json',JSON.stringify(experience,null,2));
    await write('account-experience.html',experiencePage(experience));
  }
  const experienceLink=experience.length?'<p><a href="account-fields.html">35 项字段取数、样本数、行为与原件</a> · <a href="account-experience.html">账户任务与唯一尝试</a></p>':'';
  await write('scene-results.json',JSON.stringify({batches:batchInfo,counts,scenes,fields,history:Object.fromEntries(history)},null,2));
  const links=all.map(b=>'<p><a href="'+escape(pathToFileURL(path.join(b.root,'index.html')).href)+'">'+escape(b.runId)+'</a> · '+escape(b.status)+
    ' · 证据差异 '+b.check.differences.length+'，核对问题 '+b.check.issues.length+'，未归属 '+b.check.unattributed+'</p>').join('');
  const rows=scenes.map(s=>'<tr><th>'+escape(s.id)+'</th><td>'+escape(s.verdict)+'</td><td>'+escape(s.environment)+'<br>'+escape(s.scope)+'</td><td>'+
    escape([...new Set(s.rows.map(r=>r.field))].join('、')||'—')+'</td><td>'+escape(s.reason??'')+'</td></tr>').join('');
  const byField=fields.map(f=>'<tr><th>'+escape(f.id)+'</th><td>'+escape(f.environments.join('、')||f.reason)+'</td><td>'+escape(f.scenes.join('、')||'—')+'</td></tr>').join('');
  await write('index.html','<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Cindy 场景复测</title><style>body{font:16px/1.55 system-ui;max-width:96em;margin:2em auto;padding:0 1em}table{border-collapse:collapse}td,th{border-bottom:1px solid #bbb;padding:.5em;text-align:left;vertical-align:top}a{color:#07558a}</style><h1>Cindy 场景复测</h1><p>'+
    Object.entries(counts).map(([k,v])=>escape(k)+' '+v).join(' · ')+'</p><p>取得数值或区间的字段 '+fields.filter(f=>f.scenes.length).length+' / '+fields.length+
    '。每条读数只描述对应场景的环境。重复采样和版本对照的资格见各批次原报告。</p><p><a href="scene-results.json">逐项读数、原件散列与复测历史</a></p>'+
    experienceLink+'<table><thead><tr><th>场景</th><th>结果</th><th>实测环境或计划条件</th><th>有原件的字段</th><th>原因</th></tr></thead><tbody>'+rows+'</tbody></table>'+
    '<h2>字段来源</h2><table><thead><tr><th>字段</th><th>本次取数环境</th><th>对应场景</th></tr></thead><tbody>'+byField+'</tbody></table><h2>原始批次与证据核对</h2>'+links+'</html>');
  return {out:path.resolve(out),counts,fieldCount:fields.filter(f=>f.scenes.length).length};
}
