import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [stdio, http, output] = process.argv.slice(2);
assert(stdio && http && output, 'usage: node a3-mcp-init-receipts.mjs stdioDir httpDir newOutput.json');
const hashes = {};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function load(root, file, label) {
  const bytes = await readFile(path.join(root, file));
  hashes[label + '/' + file] = sha(bytes);
  return JSON.parse(bytes.toString('utf8'));
}
const rows = [];
for (let i = 0; i < 4; i++) {
  const s = await load(stdio, 'run-' + i + '/sample.json', 'stdio');
  assert.equal(s.index, i);
  const events = s.server.events.filter(e => e.method === 'initialize');
  assert.deepEqual(events.map(e => e.stage), ['received', 'sent']);
  assert.equal(events[0].id, events[1].id);
  assert.equal(s.observedStdoutResponseIds.filter(id => id === events[0].id).length, 1);
  const handled = events[1].serverMs - events[0].serverMs;
  assert(handled >= 0 && Number.isFinite(handled));
  const h = await load(http, (i ? 'run-' + i : 'warmup') + '/report.json', 'http');
  for (const method of ['initialize', 'notifications/initialized', 'tools/list']) assert.equal(h.methodCounts[method], 1);
  assert.equal(h.methodCounts['tools/call'], 10);
  for (const duration of [s.startup.createToInitializeMs, s.startup.listMs, h.initializeAndListMs])
    assert(Number.isFinite(duration) && duration >= 0);
  rows.push({ index: i, role: i ? 'sample' : 'warmup',
    stdio: { initId: events[0].id, replyMatches: 1, createToInitializeMs: s.startup.createToInitializeMs,
      handlerBeforeWriteMs: handled, listMs: s.startup.listMs },
    http: { initializeAndListMs: h.initializeAndListMs, methodCounts: h.methodCounts,
      standaloneInitializeMs: null } });
}
await writeFile(output, JSON.stringify({ schemaVersion: 1, inputHashes: hashes,
  probeSha256: sha(await readFile(fileURLToPath(import.meta.url))), rows }, null, 2), { flag: 'wx' });
