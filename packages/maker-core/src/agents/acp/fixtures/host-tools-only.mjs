import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

const sessionId = 'restricted';
let server;
let storage;
let readCompleted = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (method === 'session/new') {
    const { hostToolsOnly, storageDirectory } = params._meta.cindy;
    storage = storageDirectory;
    [server] = params.mcpServers;
    writeFileSync(join(storage, 'session.json'), JSON.stringify({
      pid: process.pid, cwd: process.cwd(), home: process.env.HOME, servers: params.mcpServers.map(({ name, type, url }) => ({ name, type, url })),
    }));
    send({ id, result: { sessionId, _meta: { cindy: { hostToolsOnly } } } });
  } else if (method === 'session/prompt') {
    const update = (name, toolCallId, status) => send({
      method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, name, status } },
    });
    if (readCompleted) {
      update('mcp:cindy_exec_other:Read', 'other', 'in_progress');
      continue;
    }
    update('mcp:cindy_exec:Read', 'read', 'in_progress');
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'Read', arguments: { file_path: 'marker' } } }),
    });
    if (!response.ok) throw new Error('Test tool HTTP request failed');
    const { result } = await response.json();
    if (!result || result.isError) throw new Error('Test tool call failed');
    writeFileSync(join(storage, 'receipt'), result.content[0].text);
    send({ method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed',
    } } });
    readCompleted = true;
    send({ id, result: { stopReason: 'end_turn' } });
  }
}
