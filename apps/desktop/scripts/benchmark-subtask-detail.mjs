import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { createHistoryViewReader } from '../src/main/localDb/ipc/historyViewReader.ts';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const readerPath = 'apps/desktop/src/main/localDb/ipc/historyViewReader.ts';
const baseline = process.argv[2];
assert.ok(baseline && /^[a-f0-9]{7,40}$/i.test(baseline), 'Pass a baseline commit SHA; run with node --import tsx');
const directory = await mkdtemp(join(tmpdir(), 'detail-benchmark-'));

function fixture(count) {
  const payload = 'x'.repeat(8192);
  const headers = Array.from({ length: count }, (_, index) => ({ id: String(index), clientId: String(index), rowid: index,
    createdAt: '2026-01-01T00:00:00.000Z', role: 'thinking', content: '', agentMeta: { parentUuid: ['a', 'b', 'c'][index % 3] } }));
  const bodies = headers.map(row => ({ ...row, content: payload }));
  const sizes = bodies.map(row => Buffer.byteLength(JSON.stringify(row)));
  return { headers: headers.map(row => ({ ...row, historyContentStamp: '8194:7878' })), bodies, sizes };
}

async function measure(factory, { headers, bodies, sizes }) {
  let outlines = 0;
  let outlineCalls = 0;
  let hydrateCalls = 0;
  let ids = [];
  const list = async (_session, { after, limit }) => {
    const start = Number(after) + 1;
    const batch = headers.slice(start, start + limit).reverse();
    outlines += batch.length;
    outlineCalls++;
    return batch;
  };
  const reader = factory({ list, outline: list, anchor: async (_session, id) => headers[Number(id)],
    revision: async () => 'stable', running: () => false, validate: async () => {},
    hydrate: async (_session, requested) => { hydrateCalls++; ids.push(...requested); return requested.map(id => bodies[Number(id)]); } });
  const parents = ['a', 'b', 'c'].map(parentToolUseId => ({ ref: { key: parentToolUseId, parentToolUseId,
    firstMessageId: '0', lastMessageId: headers.at(-1).id }, cursor: undefined, pages: [] }));
  let first, repeated;
  let initialIds;
  async function page(parent) {
    ids = []; outlines = 0; outlineCalls = 0; hydrateCalls = 0;
    const start = performance.now();
    const result = await reader.details('s', parent.ref, parent.cursor);
    const ms = performance.now() - start;
    if (parent === parents[0] && !first) {
      first = { outlines, outlineCalls, hydrated: ids.length, hydrateCalls, bytes: ids.reduce((sum, id) => sum + sizes[Number(id)], 0), ms: Number(ms.toFixed(3)) };
      initialIds = new Set(ids);
    } else if (parent === parents[0] && repeated === undefined) repeated = ids.filter(id => initialIds.has(id)).length;
    parent.pages.push([result.messages.map(row => row.id), result.hasMore, result.nextCursor]);
    assert.equal(result.hasMore, result.nextCursor !== null);
    assert.notEqual(result.nextCursor, parent.cursor);
    parent.cursor = result.nextCursor;
  }
  for (let round = 0; round < 2; round++) for (const parent of parents) await page(parent);
  for (const parent of parents) while (parent.cursor !== null) await page(parent);
  return { pages: parents.map(parent => parent.pages), metrics: { ...first, repeated } };
}

try {
  const source = execFileSync('git', ['show', baseline + ':' + readerPath], { cwd: repo, encoding: 'utf8' });
  const copy = join(directory, 'historyViewReader.cjs');
  await build({ stdin: { contents: source, loader: 'ts', resolveDir: dirname(join(repo, readerPath)) },
    bundle: true, platform: 'node', format: 'cjs', outfile: copy });
  const previous = createRequire(import.meta.url)(copy).createHistoryViewReader;
  for (const count of [1000, 10000, 50000]) {
    const data = fixture(count);
    const before = await measure(previous, data);
    const after = await measure(createHistoryViewReader, data);
    assert.deepEqual(after.pages, before.pages);
    assert.equal(after.pages.flat(1).reduce((sum, [ids]) => sum + ids.length, 0), count);
    console.log(JSON.stringify({ count, pages: after.pages.flat(1).length, before: before.metrics, after: after.metrics }));
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
