import { listenFetchLoopback } from './fetch-loopback.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [sdk, output] = process.argv.slice(2);
assert(sdk && output, 'Usage: node summary-http-cycle.mjs SDK_ROOT NEW_OUTPUT_DIRECTORY');
const sdkModule = file => pathToFileURL(resolve(sdk, file));
const summaryModule = sdkModule('dist/core/compaction/compaction.js');
const transportModule = sdkModule('node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js');
const { generateSummaryWithUsage } = await import(summaryModule);
const { stream } = await import(transportModule);
const sdkVersion = JSON.parse(await readFile(resolve(sdk, 'package.json'), 'utf8')).version;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const operation = randomUUID();
const marker = 'fixture conversation ' + operation;
const receipts = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const input = JSON.parse(body);
  const valid = req.url === '/v1/chat/completions' && req.method === 'POST' &&
    req.headers['x-summary-fixture'] === operation && input.stream === true &&
    input.messages.some(message => JSON.stringify(message.content).includes(marker));
  receipts.push({ operation: req.headers['x-summary-fixture'], valid, requestBodySha256: hash(body) });
  if (!valid) return res.writeHead(400).end();
  const item = { id: operation, object: 'chat.completion.chunk', created: 1, model: 'fixture',
    choices: [{ index: 0, delta: { role: 'assistant', content: 'Fixed summary' }, finish_reason: 'stop' }] };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end('data: ' + JSON.stringify(item) + '\n\ndata: [DONE]\n\n');
});
await mkdir(output);
const port = await listenFetchLoopback(server);
const origin = 'http://127.0.0.1:' + port;
const starts = new Map();
const ends = [];
const startChannel = channel('undici:client:sendHeaders');
const endChannel = channel('undici:request:trailers');
const onStart = ({ request }) => {
  if (String(request.origin) === origin && request.path === '/v1/chat/completions')
    starts.set(request, performance.now());
};
const onEnd = ({ request }) => {
  if (starts.has(request)) ends.push({ startMs: starts.get(request), endMs: performance.now() });
};
startChannel.subscribe(onStart);
endChannel.subscribe(onEnd);
try {
  const model = { id: 'fixture', api: 'openai-completions', provider: 'fixture',
    reasoning: false, input: ['text'], contextWindow: 8192, maxTokens: 1024,
    baseUrl: origin + '/v1', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const result = await generateSummaryWithUsage(
    [{ role: 'user', content: marker, timestamp: 1 }], model, 512, 'fixture',
    { 'x-summary-fixture': operation }, AbortSignal.timeout(8000), undefined, undefined, undefined, stream,
  );
  assert.equal(result.text, 'Fixed summary');
  assert.equal(receipts.length, 1);
  assert(receipts[0].valid && receipts[0].operation === operation);
  assert.equal(starts.size, 1);
  assert.equal(ends.length, 1);
  assert(ends[0].endMs >= ends[0].startMs);
  await writeFile(join(output, 'report.json'), JSON.stringify({
    kind: 'pi-sdk-summary-http-cycle', version: 1, platform: process.platform, arch: process.arch,
    sdkVersion, operation, receipts, httpCycles: ends, source: 'undici-sendHeaders-to-trailers',
    terminal: 'fixed-summary-verified', realModelGenerationMs: null,
    provenance: { probe: hash(await readFile(new URL(import.meta.url))),
      summary: hash(await readFile(summaryModule)), transport: hash(await readFile(transportModule)) },
  }, null, 2) + '\n', { flag: 'wx' });
} finally {
  startChannel.unsubscribe(onStart);
  endChannel.unsubscribe(onEnd);
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}
