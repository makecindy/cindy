// Side-channel receipts around the existing fixed fixture; stdout stays JSONL MCP only.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [evidence] = process.argv.slice(2);
const methods = new Map();
const receipt = row => appendFileSync(evidence + ".lifecycle.jsonl", JSON.stringify({ ...row, pid:process.pid, childMs:performance.now() }) + "\n");
createInterface({input:process.stdin}).on("line", line => {
  const message=JSON.parse(line);if(message.id!==undefined)methods.set(message.id,message.method);
  receipt({stage:"received",method:message.method,rpcId:message.id ?? null,bytes:Buffer.byteLength(line+"\n")});
});
const write=process.stdout.write;
process.stdout.write=function(chunk,...args) {
  const text=Buffer.isBuffer(chunk)?chunk.toString():String(chunk);
  for(const line of text.trim().split("\n")) if(line) {
    const message=JSON.parse(line);
    receipt({stage:"write-called",method:methods.get(message.id) ?? null,rpcId:message.id ?? null,bytes:Buffer.byteLength(line+"\n")});
  }
  return Reflect.apply(write,this,[chunk,...args]);
};
await import("./cde-full-stdio.mjs");
