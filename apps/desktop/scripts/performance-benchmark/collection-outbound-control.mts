// Reuses group B controlled real outbound harness; CLI output replaces machine-specific paths.
import { deflateSync } from 'node:zlib';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const { configureEngineObservation, withEngineObservationContext } = require('../../../../packages/maker-core/src/observability.ts');
const { createOutboundTransport } = require('../../src/main/maker-host/outbound-fetch.ts');
import { validatePerformanceObservation } from '../../../../packages/maker-shared/src/performanceObservation.ts';

const output = process.argv[2];
if (!output) throw new Error('Expected unique output directory');
await mkdir(output, { recursive: true });
const records: any[] = [];
const received: any[] = [];
let active: { scenario: string; observed: boolean; abort?: AbortController };
const server = createServer((req, res) => {
  const hash = createHash('sha256'); let bytes = 0;
  req.on('data', chunk => { bytes += chunk.length; hash.update(chunk); });
  req.on('end', () => {
    const status = Number(new URL(req.url!, 'http://localhost').searchParams.get('status') ?? 200);
    received.push({ ...active, abort: undefined, bytes, sha256: hash.digest('hex'), status });
    if (active.abort) { active.abort.abort(); return; }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const port = (server.address() as any).port;
const sockets = new Set<any>();
const proxy = createServer((req, res) => {
  const url = new URL(req.url!);
  assert.equal(url.hostname, 'fixture.invalid');
  const upstream = httpRequest({ hostname: '127.0.0.1', port, path: url.pathname + url.search, method: req.method, headers: req.headers }, response => {
    res.writeHead(response.statusCode!, response.headers); response.pipe(res);
  });
  upstream.on('error', () => res.destroy()); req.pipe(upstream);
});
proxy.on('connect', (req, client, head) => {
  assert.equal(req.url, `fixture.invalid:${port}`);
  const upstream = connect(port, '127.0.0.1', () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    client.pipe(upstream); upstream.pipe(client);
  });
  sockets.add(client); sockets.add(upstream);
  client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy());
  client.on('close', () => { sockets.delete(client); upstream.destroy(); });
  upstream.on('close', () => sockets.delete(upstream));
});
proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
const proxyPort = (proxy.address() as any).port;
const log = { warn() {}, debug() {} };
const transport = createOutboundTransport(() => `http://127.0.0.1:${proxyPort}`, log);
const body = JSON.stringify({ model: 'fixture-model', messages: [{ role: 'system', content: 'private prompt never retained' },
  { role: 'user', content: 'Hello 中文' }], reasoning_effort: 'low' });
function pngFixture() {
  const width = 1024, height = 512;
  const raw = Buffer.alloc(height * (width * 3 + 1));
  let seed = 0x12345678;
  for (let y = 0; y < height; y++) for (let x = 1; x <= width * 3; x++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    raw[y * (width * 3 + 1) + x] = seed >>> 24;
  }
  const chunk = (name: string, data: Buffer) => {
    const type = Buffer.from(name); const input = Buffer.concat([type, data]);
    let crc = 0xffffffff;
    for (const byte of input) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
    const header = Buffer.alloc(4); header.writeUInt32BE(data.length);
    const tail = Buffer.alloc(4); tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([header, input, tail]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4); ihdr[8]=8; ihdr[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR',ihdr), chunk('IDAT',deflateSync(raw)), chunk('IEND',Buffer.alloc(0))]);
}
const png = pngFixture();
assert.ok(png.length >= 1024*1024 && png.length <= 4*1024*1024);
const timings: any[] = [];
async function send(route: 'direct' | 'proxy', name: string, data: string, status = 200, observed = true, cancel = false) {
  const abort = cancel ? new AbortController() : undefined;
  active = { scenario: `${route}.${name}`, observed, abort };
  const started = performance.now();
  const input = `http://${route === 'direct' ? '127.0.0.1' : 'fixture.invalid'}:${port}/v1/messages?status=${status}`;
  let outcome = 'completed';
  try {
    const response = await withEngineObservationContext({ operationId: active.scenario, attemptId: `${active.scenario}.${observed}` },
      () => transport.outboundFetch(input, { method: 'POST', body: data, signal: abort ? AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000), headers: { 'content-type': 'application/json' } }));
    assert.equal(response.status, status);
    await response.text();
  } catch (error: any) { assert.equal(cancel, true); assert.equal(error.name, 'AbortError'); outcome = 'cancelled'; }
  timings.push({ scenario: active.scenario, observed, elapsedMs: performance.now() - started, outcome });
}
try {
  // Same production serializer/transport, byte-identical baseline vs collection. No supplier request.
  for (const route of ['direct','proxy'] as const) {
    configureEngineObservation(undefined);
    await send(route, 'normal', body, 200, false);
    configureEngineObservation({ sink: event => records.push(event), processInstanceId: 'isolated-outbound-process',
      runId: (process.env.CINDY_PERFORMANCE_RUN_ID ?? 'outbound-control'), tier: 'real-path' });
    await send(route, 'normal', body);
    for (const status of [400,413,409,429,503]) await send(route, `status-${status}`, body, status);
    await send(route, 'recovery', body);
    await send(route, 'cancel', body, 200, true, true);
    await send(route, 'after-cancel', body);
    // A bounded 31 x 1 MiB image fixture exercises the actual serialized exit in both routes.
    const image = png.toString('base64');
    const large = JSON.stringify({ model: 'fixture-model', messages: [{ role: 'user', content: Array.from({length:31}, () =>
      ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } })) }] });
    await send(route, '31-images', large);
    const imageRecord = records.find(e => e.eventName === 'request.images' && e.operationId === `${route}.31-images`);
    assert.ok(imageRecord, 'actual serialized image summary');
    const values = Object.fromEntries(imageRecord.measurements.map((m: any) => [m.name, m.value]));
    assert.equal(values.embeddedImageCount, 31);
    assert.equal(values.imageDecodedBytes, 31 * png.length);
    const first = received.find(r => r.scenario === `${route}.normal` && !r.observed);
    const second = received.find(r => r.scenario === `${route}.normal` && r.observed);
    assert.equal(first.sha256, second.sha256); assert.equal(first.bytes, second.bytes);
  }
  assert.deepEqual(records.flatMap(validatePerformanceObservation), []);
  const physical = records.filter(e => e.eventName === 'http.physical.sent');
  assert.equal(physical.length, received.filter(r => r.observed).length, 'one native physical request per gateway receipt');
  for (const receipt of received.filter(r => r.observed)) {
    const payload = records.find(e => e.eventName === 'request.payload' && e.operationId === receipt.scenario);
    assert.equal(payload?.measurements[0].value, receipt.bytes);
  }
  assert.equal(JSON.stringify(records).includes('private prompt'), false);
  await writeFile(`${output}/B-outbound-real-path.jsonl`, records.map(e => JSON.stringify(e)).join('\n')+'\n');
  await writeFile(`${output}/B-gateway-receipts.json`, JSON.stringify({ tier: 'real-path', environment: 'Windows source production outbound entry + isolated loopback/CONNECT proxy; synthetic responses/images; no account/UI/package/provider',
    imageFixture: {format: 'PNG', width:1024, height:512, count:31, eachBytes:png.length}, received, timings, physicalRequests: physical.length, checks: ['wire-bytes-equivalent','exact-gateway-request-count','normal-failure-cancel-recovery','direct-and-proxy','31-valid-PNGs-1-to-4MiB-each','no-contents-retained'],
    limitations: ['Driver-triggered recovery is not production SDK retry policy validation','PNG generation is a fixture; attachment/downscale production path remains unverified','No Pi Bun native direct egress evidence','Timing samples are descriptive, not supplier latency'] }, null, 2));
  process.stdout.write(JSON.stringify({ received: received.length, physicalRequests: physical.length, observations: records.length, output })+'\n');
} finally {
  configureEngineObservation(undefined);
  transport.resetOutboundFetchStateForTest();
  for (const socket of sockets) socket.destroy();
  server.closeAllConnections(); proxy.closeAllConnections();
  await Promise.all([new Promise<void>(resolve => server.close(() => resolve())), new Promise<void>(resolve => proxy.close(() => resolve()))]);
}
