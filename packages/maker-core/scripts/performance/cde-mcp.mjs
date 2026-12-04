import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir,writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withImportedConnection, listImportedTools } from '../../../../apps/desktop/src/main/bot-import/connections.ts';
import { dispatch } from './cde-mcp-fixture.mjs';

const [out,kind] = process.argv.slice(2);
if (kind === 'stdio-diagnostic' || kind === 'stdio-formal') {
  const { runStdio } = await import('./cde-stdio.mjs');
  await runStdio(out, kind);
} else {
  await runTransportSmoke();
}

async function runTransportSmoke() {
assert(out && ['diagnostic','formal'].includes(kind),'NEW_DIR diagnostic|formal');
await mkdir(out);
const http = createServer(async (req,res)=>{
  if(req.method!=='POST') { res.writeHead(405).end(); return; }
  let raw='';
  for await(const chunk of req) raw+=chunk;
  const message=JSON.parse(raw);
  if(message.id===undefined) { res.writeHead(202).end(); return; }
  const stream=message.params?.arguments?.mode==='cancel';
  res.writeHead(200,{'content-type':stream?'text/event-stream':'application/json'});
  dispatch(message,value=>{
    if(stream) res.write('event: message\ndata: '+JSON.stringify(value)+'\n\n');
    else res.end(JSON.stringify(value));
  });
});
await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));
const targets = {
  http:{name:'fixture',url:'http://127.0.0.1:'+http.address().port},
  stdio:{name:'fixture',command:process.execPath,cwd:path.resolve(out),
    args:[fileURLToPath(new URL('./cde-mcp-fixture.mjs',import.meta.url)),'--stdio']}
};
const rows=[];
try {
  for(let run=0;run<=(kind==='formal'?3:1);run++){
    for(const transport of (run%2?['http','stdio']:['stdio','http'])){
      const started=performance.now();
      await withImportedConnection(targets[transport],{},()=>{},async client=>{
        const connected=performance.now();
        const tools=await listImportedTools(client);
        assert.equal(tools[0].name,'fixture');
        const listed=performance.now();
        const row={run,transport,connectMs:connected-started,listMs:listed-connected,calls:[]};
        rows.push(row);
        for(const mode of ['first','warm','error','cancel']){
          const controller=new AbortController();
          let progressAt;
          const start=performance.now();
          let outcome='ok';
          let result, error;
          try {
            result=await client.callTool({name:'fixture',arguments:{mode}},undefined,{
              timeout:3000,signal:controller.signal,
              onprogress:()=>{if(mode==='cancel'){progressAt=performance.now();controller.abort();}}
            });
          } catch(e){error=e;}
          const end=performance.now();
          if(mode==='error'){assert.equal(error?.code,-32602);outcome='rpc-error';}
          else if(mode==='cancel'){assert(controller.signal.aborted && error && progressAt!==undefined);outcome='cancelled';}
          else {assert.ifError(error);assert.equal(result.content[0].text,'ok');}
          row.calls.push({mode,outcome,elapsedMs:end-start,abortToRejectionMs:progressAt===undefined?null:end-progressAt});
          if(mode==='first') row.connectToFirstResultMs=end-started;
        }
      });
    }
  }
} finally {
  http.closeAllConnections(); await new Promise(resolve=>http.close(resolve));
  await writeFile(path.join(out,'report.json'),JSON.stringify({kind,node:process.version,rows},null,2));
}
}
