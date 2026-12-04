// Offline production-recorder contract. Synthetic adversarial events, not native receipt measurements.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
const [output]=process.argv.slice(2);assert(output,"NEW_OUTPUT");
const root=process.cwd(),out=path.resolve(output);await mkdir(out);
const sourceFiles=[fileURLToPath(import.meta.url),"apps/desktop/src/main/performance-trace/task-chain.ts","apps/desktop/src/main/performance-trace/otel.ts",
  "apps/desktop/src/main/performance-trace/final-reply-layout.ts","apps/desktop/src/main/performance-trace/task-usage.ts"];
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
async function fingerprints(){const rows={};for(const f of sourceFiles)rows[path.relative(root,f)]=sha(await readFile(f));return rows;}
const report={purpose:"synthetic-adversarial-production-recorder-contract",actualAgentExecution:false,nativeReceipts:false,quantitativeSamples:0,
  hashBefore:await fingerprints(),cases:[],unknown:{lateNativeReceipt:null,fullDesktopTask:null,cpuMs:null}};
const vite=await createServer({root,configFile:false,cacheDir:path.join(out,"vite-cache"),optimizeDeps:{noDiscovery:true,include:[]},
  server:{middlewareMode:true,hmr:false,ws:false},appType:"custom",ssr:{noExternal:[/^@cindy\//]}});
try{
  const trace=await vite.ssrLoadModule("/apps/desktop/src/main/performance-trace/task-chain.ts");
  const {beginLocalTrace}=await vite.ssrLoadModule("/apps/desktop/src/main/performance-trace/otel.ts");
  const value=(span,key)=>{const v=span.attributes.find(a=>a.key===key)?.value;return v?.doubleValue??v?.intValue??v?.boolValue??v?.stringValue;};
  for(const engine of ["pi","codex","claude-code"])for(const mode of ["stale-only","valid-after-stale","replacement-instance"]){
    const recording=beginLocalTrace("task-chain"),A={id:"synthetic-business-A",instanceId:"synthetic-instance-A",agentKind:engine},
      B={id:"synthetic-business-B",instanceId:"synthetic-instance-B",agentKind:engine};
    const operations=[];
    const event=(owner,type,generation,extra={})=>({type,source:engine,sessionInstanceId:owner.instanceId,sessionTurnGeneration:generation,
      data:type==="tool_use"?{toolUseId:"same-tool-id",name:"fixture",input:{synthetic:true}}:type==="tool_result_full"?{toolUseId:"same-tool-id",fullText:"synthetic result",...(engine!=="claude-code"?{isError:false}:{})}:{},...extra});
    const publish=(identity,e,label)=>{operations.push({label,identity:{...identity},event:structuredClone(e)});trace.observeTaskTraceEvent(identity,e);};
    const begin=(identity,generation)=>{trace.prepareTaskTrace(identity,generation);trace.dispatchTaskTrace(identity);publish(identity,event(identity,"tool_use",generation),"tool-start");};
    const finish=(identity,generation,cancelled=false)=>{const e=event(identity,"done",generation,{data:{...(cancelled?{cancelled:true}:{})}});operations.push({label:"terminal",identity:{...identity},event:e});trace.finishTaskTrace(identity,generation,e);};
    begin(A,1);begin(B,1);finish(A,1,true);
    let current=A,currentGeneration=2;
    if(mode==="replacement-instance"){current={...A,instanceId:"synthetic-instance-A-replacement"};currentGeneration=1;}
    begin(current,currentGeneration);
    publish(A,event(A,"tool_result_full",1),"late-A1-own-closed-turn");
    finish(A,1,true);
    publish(current,event(A,"tool_result_full",1),"late-A1-through-current-identity");
    publish(current,event(B,"tool_result_full",1),"wrong-instance-through-current-identity");
    publish(current,event(current,"tool_result_full",undefined),"missing-generation");
    publish(current,event(current,"tool_result_full",currentGeneration,{turnScope:"background"}),"background");
    publish(current,event(current,"tool_result_full",99),"unknown-generation");
    if(mode==="valid-after-stale"){
      publish(current,event(current,"tool_result_full",currentGeneration),"own-current-result");finish(current,currentGeneration);
      publish(B,event(B,"tool_result_full",1),"own-B-result");finish(B,1);
    }
    const data=recording.finish(),rows=data.resourceSpans[0].scopeSpans[0].spans;
    const roots=rows.filter(s=>s.name==="task.turn");assert.equal(roots.length,3);
    const latest=roots.filter(r=>value(r,"task.session")===1).sort((a,b)=>value(b,"task.turn")-value(a,"task.turn"))[0];
    const currentRoot=mode==="replacement-instance"?roots.find(r=>value(r,"task.session")===3):latest;
    const bRoot=roots.find(r=>value(r,"task.session")===2);
    const toolFor=root=>{const sdk=rows.find(r=>r.parentSpanId===root.spanId&&r.name.startsWith("agent.sdk_turn."));assert(sdk);const tool=rows.filter(r=>r.parentSpanId===sdk.spanId&&r.name==="agent.tool.observed");assert.equal(tool.length,1);return tool[0];};
    for(const r of [currentRoot,bRoot]){
      assert(r);const tool=toolFor(r);
      if(mode==="valid-after-stale"){assert.notEqual(value(tool,"cindy.recording_truncated"),true);assert.notEqual(value(tool,"task.unfinished"),1);assert.equal(r.status.code,1);}
      else {assert.equal(value(tool,"cindy.recording_truncated"),true);assert.equal(value(r,"cindy.recording_truncated"),true);}
    }
    const name=engine+"-"+mode+".json";await writeFile(path.join(out,name),JSON.stringify({operations,trace:data},null,2),{flag:"wx"});
    report.cases.push({engine,mode,status:"passed",source:"synthetic events through production recorder exports",negativeReceipts:6,
      currentGeneration,currentInstance:current.instanceId,currentRootSpanId:currentRoot.spanId,bRootSpanId:bRoot.spanId,
      file:name,sha256:sha(await readFile(path.join(out,name))),expectedTruncation:mode!=="valid-after-stale"});
  }
  report.status="passed";
}catch(e){report.status="failed";report.error={name:e.name,message:e.message};process.exitCode=1;}
finally{await vite.close();report.hashAfter=await fingerprints();report.sourceUnchanged=JSON.stringify(report.hashBefore)===JSON.stringify(report.hashAfter);
  if(!report.sourceUnchanged)process.exitCode=1;
  await writeFile(path.join(out,"report.json"),JSON.stringify(report,null,2),{flag:"wx"});}
console.log(JSON.stringify({status:report.status,cases:report.cases.length,sourceUnchanged:report.sourceUnchanged,error:report.error}));
