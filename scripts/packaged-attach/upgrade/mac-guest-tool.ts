import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export async function guestEffectTool(file: string, requestId: string, confirm: () => Promise<{kind:string; behavior:string}>) {
  const server = new McpServer({name:'upgrade-witness',version:'1'});
  const client = new Client({name:'synthetic-runtime',version:'1'});
  let invoked = false;
  server.registerTool('confirm_effect', {description:'Confirm one synthetic effect in the upgrade task.'}, async () => {
    assert.ok(!invoked);
    invoked = true;
    const decision = await confirm();
    assert.equal(decision.kind,'permission');
    if (decision.behavior === 'allow') await writeFile(file,requestId,{flag:'wx', mode:0o600});
    return {content:[{type:'text',text:JSON.stringify(decision)}]};
  });
  const [c,s] = InMemoryTransport.createLinkedPair();
  await server.connect(s); await client.connect(c);
  return {
    async invoke() {
      const reply = await client.callTool({name:'confirm_effect',arguments:{}});
      const items = reply.content as {type:string; text:string}[];
      assert.ok(!reply.isError && items.length === 1 && items[0].type === 'text');
      return JSON.parse(items[0].text);
    },
    async effects() {
      try { assert.equal(await readFile(file,'utf8'),requestId); return 1; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
    },
    async close() { await client.close(); await server.close(); },
  };
}
