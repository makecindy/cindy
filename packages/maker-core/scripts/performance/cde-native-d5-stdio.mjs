// Synthetic immediate read-only tool result. No real resources, delay, or credentials.
import assert from 'node:assert/strict';
import {appendFileSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createInterface} from 'node:readline';
const [evidence,payload]=process.argv.slice(2);assert(evidence&&payload);
const text=readFileSync(payload,'utf8'),sha=v=>createHash('sha256').update(v).digest('hex');
const record=row=>appendFileSync(evidence,JSON.stringify({...row,pid:process.pid,childMs:performance.now()})+'\n');
const send=(id,result)=>{const raw=JSON.stringify({jsonrpc:'2.0',id,result})+'\n';process.stdout.write(raw);return raw;};
createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line);record({stage:'request-received',method,rpcId:id??null});if(id===undefined)return;
 if(method==='initialize')return send(id,{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'cde-d5',version:'1'}});
 if(method==='tools/list')return send(id,{tools:[{name:'fixture',description:'Synthetic read-only fixed result',annotations:{readOnlyHint:true},inputSchema:{type:'object',properties:{callId:{type:'string'},scenario:{type:'string',enum:['success']}},required:['callId','scenario']}}]});
 assert.equal(method,'tools/call');assert.equal(params.name,'fixture');assert.equal(params.arguments.scenario,'success');
 const result={content:[{type:'text',text}],isError:false},raw=JSON.stringify({jsonrpc:'2.0',id,result})+'\n';
 record({stage:'tool-result-write-called',rpcId:id,callId:params.arguments.callId,textBytes:Buffer.byteLength(text),textSha256:sha(text),responseBytes:Buffer.byteLength(raw),responseSha256:sha(raw)});
 process.stdout.write(raw);
});
