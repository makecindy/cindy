// Private JSON-RPC fixture. Holds the cancel case until the client observes progress.
import { createInterface } from 'node:readline';
export function dispatch(message, send) {
  const { id, method, params } = message;
  if (id === undefined) return;
  const result = value => send({jsonrpc:'2.0',id,result:value});
  if (method==='initialize') return result({protocolVersion:params.protocolVersion,
    capabilities:{tools:{}},serverInfo:{name:'cde',version:'1'}});
  if (method==='tools/list') return result({tools:[{name:'fixture',inputSchema:{type:'object'}}]});
  if (method==='tools/call') {
    if (params.arguments.mode==='cancel') {
      send({jsonrpc:'2.0',method:'notifications/progress',params:{
        progressToken:params._meta.progressToken,progress:1,total:2}});
      return;
    }
    if (params.arguments.mode==='error') return send({jsonrpc:'2.0',id,error:{code:-32602,message:'fixture'}});
    return result({content:[{type:'text',text:'ok'}]});
  }
  send({jsonrpc:'2.0',id,error:{code:-32601,message:'unknown method'}});
}
if (process.argv[2]==='--stdio') {
  createInterface({input:process.stdin}).on('line',line=>dispatch(JSON.parse(line),
    value=>process.stdout.write(JSON.stringify(value)+'\n')));
}
