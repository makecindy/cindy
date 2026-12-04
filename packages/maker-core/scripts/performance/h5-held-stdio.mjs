// Diagnostic fixed tool: intentionally waits before sending the result. No user
// files/network/credentials. This workload is not comparable to immediate D5.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export const HOLD_MS = 2000;
export function createHeldProtocol(text, { record, send, now = () => performance.now(),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const bytes = Buffer.byteLength(text), sha = value => createHash('sha256').update(value).digest('hex');
  assert([4096, 65536].includes(bytes), 'fixed diagnostic fixture bytes only');
  return async request => {
    const { id, method, params } = request;
    record({ stage: 'request-received', method, rpcId: id ?? null });
    if (id === undefined) return;
    const reply = result => { const raw = JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'; send(raw); return raw; };
    if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'h5-held-diagnostic-only', version: '1' } });
    if (method === 'tools/list') return reply({ tools: [{ name: 'fixture', description: 'Synthetic read-only fixed result',
      annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { callId: { type: 'string' },
        scenario: { type: 'string', enum: ['success'] } }, required: ['callId', 'scenario'] } }] });
    assert.equal(method, 'tools/call'); assert.equal(params.name, 'fixture');
    assert.equal(params.arguments.scenario, 'success'); assert.equal(typeof params.arguments.callId, 'string');
    const callId = params.arguments.callId, start = now();
    record({ stage: 'diagnostic-hold-start', rpcId: id, callId, requestedHoldMs: HOLD_MS,
      textBytes: bytes, textSha256: sha(text), diagnosticOnly: true });
    await wait(HOLD_MS);
    const end = now();
    record({ stage: 'diagnostic-hold-end', rpcId: id, callId, requestedHoldMs: HOLD_MS,
      actualHoldMs: end - start, diagnosticOnly: true });
    const result = { content: [{ type: 'text', text }], isError: false };
    const raw = JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n';
    record({ stage: 'tool-result-write-called', rpcId: id, callId, textBytes: bytes, textSha256: sha(text),
      responseBytes: Buffer.byteLength(raw), responseSha256: sha(raw) });
    send(raw);
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [evidence, payload] = process.argv.slice(2); assert(evidence && payload);
  const record = row => {
    const childMs = performance.now();
    appendFileSync(evidence, JSON.stringify({ ...row, pid: process.pid, childMs,
      childEpochMs: performance.timeOrigin + childMs, epochAnchorIsOSBirthIdentity: false }) + '\n');
  };
  const onRequest = createHeldProtocol(readFileSync(payload, 'utf8'), { record, send: raw => process.stdout.write(raw) });
  createInterface({ input: process.stdin }).on('line', line => {
    Promise.resolve().then(() => onRequest(JSON.parse(line))).catch(() => {
      record({ stage: 'diagnostic-fixture-failed', reason: 'invalid-request-or-write-failed' });
      process.exitCode = 1;
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603,
        message: 'diagnostic fixture failed' } }) + '\n');
    });
  });
}
