import { listenFetchLoopback } from '../../../../packages/maker-core/scripts/performance/fetch-loopback.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createResponsesHandler } from '../../../../packages/anthropic-responses-bridge/src/handler.ts';
import { beginLocalTrace } from '../../src/main/performance-trace/otel.ts';
import { observeResponsesBridgeRequest } from '../../src/main/performance-trace/upstream-request.ts';

const output = process.argv[2];
assert(output, 'Usage: node --import tsx responses-body-timing-fixture.mjs NEW_OUTPUT_DIR');
const provenance = {};
for (const [name, relative] of Object.entries({
  fixture: './responses-body-timing-fixture.mjs',
  handler: '../../../../packages/anthropic-responses-bridge/src/handler.ts',
  observer: '../../src/main/performance-trace/upstream-request.ts',
  recorder: '../../src/main/performance-trace/otel.ts',
})) {
  const bytes = await readFile(fileURLToPath(new URL(relative, import.meta.url)));
  provenance[name] = createHash('sha256').update(bytes).digest('hex');
}
await mkdir(output);
async function start(server) {
  const port = await listenFetchLoopback(server);
  return 'http://127.0.0.1:' + port;
}
async function stop(server) {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

const complete = [
  { type: 'response.created', response: { id: 'fixture', model: 'fixture' } },
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
  { type: 'response.output_text.delta', output_index: 0, delta: 'fixture' },
  { type: 'response.output_item.done', output_index: 0, item: { type: 'message' } },
  { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
async function record(scenario) {
  const error = scenario.startsWith('error');
  const responseBody = error ? (scenario === 'error-empty' ? '' : 'fixture failure') : complete;
  let received = 0;
  const upstream = createServer((req, res) => {
    if (req.url !== '/responses' || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    received++;
    req.resume();
    res.writeHead(error ? 400 : 200, { 'content-type': error ? 'text/plain' : 'text/event-stream' });
    res.flushHeaders();
    // Split the header and body paths without adding a benchmark sleep.
    setImmediate(() => res.end(responseBody));
  });
  let recording;
  let finished = false;
  let downstream;
  try {
    const upstreamBase = await start(upstream);
    const bridge = createResponsesHandler({
      providers: [{ prefix: 'fixture/', upstreamBase, buildHeaders: async () => ({}) }],
      observeRequest: observeResponsesBridgeRequest,
    });
    downstream = createServer((req, res) => {
      req.resume();
      void bridge.handle({
        parsedBody: { model: 'fixture/fixed', messages: [], stream: scenario !== 'buffered' },
        ctx: { method: 'POST', url: '/v1/messages', headers: {} }, res,
      }).catch(() => res.destroy());
    });
    const origin = await start(downstream);
    recording = beginLocalTrace('task-chain');
    const response = await fetch(origin + '/v1/messages', { method: 'POST', signal: AbortSignal.timeout(5000) });
    await response.arrayBuffer();
    assert.equal(response.status, error ? 400 : 200);
    assert.equal(received, 1);
    const trace = recording.finish();
    finished = true;
    assert.equal(trace.droppedSpans, 0);
    assert.equal(trace.incompleteSpans, 0);
    const spans = trace.resourceSpans.flatMap(r => r.scopeSpans.flatMap(s => s.spans));
    const requests = spans.filter(s => s.name === 'gen_ai.upstream.responses_request');
    assert.equal(requests.length, 1);
    const fields = Object.fromEntries(requests[0].attributes.map(a => [a.key, a.value.doubleValue]));
    assert.equal(fields['gen_ai.upstream.response_body_bytes'], Buffer.byteLength(responseBody));
    assert.equal(fields['gen_ai.upstream.http_status'], error ? 400 : 200);
    const first = fields['gen_ai.upstream.dispatch_to_first_body_chunk_ms'];
    if (responseBody.length) assert(Number.isFinite(first) && first >= 0);
    else assert.equal(first, undefined);
    await writeFile(join(output, scenario + '.json'), JSON.stringify({
      kind: 'cindy-responses-body-fixture', version: 1, scenario, platform: process.platform,
      arch: process.arch, runtimeVersion: process.version, provenance, requestsReceived: received, ...trace,
    }, null, 2) + '\n', { flag: 'wx' });
  } finally {
    if (downstream?.listening) await stop(downstream);
    if (upstream.listening) await stop(upstream);
    // finish() flushes once and releases the recording even on setup failure.
    if (!finished) recording?.finish();
  }
}
for (const scenario of ['stream', 'buffered', 'error-body', 'error-empty']) await record(scenario);
