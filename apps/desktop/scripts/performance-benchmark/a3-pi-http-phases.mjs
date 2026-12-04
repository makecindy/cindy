// Run with pnpm exec tsx. Only this fixture's VM client prototype is observed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect as connectTcp } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { CINDY_BRIDGE_EXTENSION_SOURCE as source } from '../../../../packages/maker-core/src/agents/pi/cindy-bridge-source.ts';

const [output] = process.argv.slice(2);
assert(output, 'expected new output file');
const allowed = ['initialize', 'notifications/initialized', 'tools/list'];
const serverEvents = [];
let rejectInit = false;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { method, id } = JSON.parse(body);
  assert(allowed.includes(method));
  const failing = rejectInit && method === 'initialize';
  serverEvents.push({ method, id: id ?? null, failing });
  if (method === 'notifications/initialized') { res.writeHead(202).end(); return; }
  const result = method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} },
    serverInfo: { name: 'fixture', version: '1' } } : { tools: [] };
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(failing ? { jsonrpc: '2.0', id, error: { code: -32603, message: 'fixture' } }
    : { jsonrpc: '2.0', id, result }));
});
const a = source.indexOf('const CINDY_MCP_LIST_TOOLS');
const b = source.indexOf('// Pi 内置 find 依赖 fd');
assert(a >= 0 && b > a);
const compiled = ts.transpileModule(source.slice(a, b) + '\nglobalThis.api = { connectServer, McpHttpClient };',
  { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } }).outputText;
const sandbox = { URL, Headers, Response, ReadableStream, AbortController, TextDecoder, Buffer,
  setTimeout, clearTimeout, createHash, connectTcp, once, process: { env: {} } };
runInNewContext(compiled, sandbox);
const calls = [];
const { connectServer, McpHttpClient } = sandbox.api;
for (const name of ['initialize', 'request', 'notify']) {
  const original = McpHttpClient.prototype[name];
  McpHttpClient.prototype[name] = async function (...args) {
    const stage = name === 'initialize' ? 'initialize_method' : args[0];
    assert(stage === 'initialize_method' || allowed.includes(stage));
    let ok = false;
    const start = performance.now();
    try {
      const result = await original.apply(this, args);
      ok = true;
      return result;
    } finally { calls.push({ stage, ok, ms: performance.now() - start }); }
  };
}
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const report = { passed: false, node: process.version, ts: ts.version,
  probeDigest: sha(await readFile(new URL(import.meta.url))), generatedSourceDigest: sha(source), serverEvents, calls };
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const ref = { name: 'fixture', url: 'http://127.0.0.1:' + server.address().port + '/mcp' };
  const { client, tools } = await connectServer(ref, 'fixture');
  assert.equal(tools.length, 0);
  await client.request('tools/list', {});
  rejectInit = true;
  await assert.rejects(connectServer(ref, 'fixture'));
  assert.deepEqual(serverEvents.map(e => e.method), [...allowed, 'tools/list', 'initialize']);
  assert.deepEqual(serverEvents.map(e => e.id), [1, null, 2, 3, 1]);
  assert.deepEqual(calls.map(c => [c.stage, c.ok]), [['initialize', true], ['notifications/initialized', true],
    ['initialize_method', true], ['tools/list', true], ['tools/list', true], ['initialize', false], ['initialize_method', false]]);
  report.passed = true;
} finally {
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await writeFile(output, JSON.stringify(report, null, 2), { flag: 'wx' });
}
