import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(path.join(repo, 'package.json'));
const { build } = require('esbuild');
const baseline = process.argv[2] ?? 'HEAD';
const sampleCount = 9;
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-read-paths-'));
const files = ['historyView', 'historyViewProjection', 'historyViewRender', 'historyViewHandoff', 'historyViewController', 'payloadSummary']
  .map(name => `packages/maker-shared/src/${name}.ts`);
files.push('apps/desktop/src/main/localDb/ipc/historyViewOutline.ts');
files.push('apps/desktop/src/main/localDb/ipc/historyViewReader.ts');

async function bundle(label) {
  const outfile = path.join(temporary, `${label}.cjs`);
  await build({
    stdin: { contents: files.map((file) => `export * from './${file}';`).join('\n')
      + "\nexport { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';", resolveDir: repo, loader: 'ts' },
    outfile, bundle: true, platform: 'node', target: 'node22', format: 'cjs', logLevel: 'silent',
    plugins: label === 'before' ? [{ name: 'baseline', setup(builder) {
      builder.onLoad({ filter: /(?:historyView(?:Projection|Render|Handoff|Outline|Controller|Reader)?|messageNormalize|payloadSummary)\.ts$/ }, ({ path: filename }) => ({
        contents: execFileSync('git', ['show', `${baseline}:${path.relative(repo, filename).split(path.sep).join('/')}`],
          { cwd: repo, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }),
        resolveDir: path.dirname(filename), loader: 'ts',
      }));
    } }] : [],
  });
  return require(outfile);
}

async function compare(name, before, after) {
  assert.deepEqual(await before(), await after(), `${name}: output differs`);
  const samples = { before: [], after: [] };
  for (let round = 0; round < sampleCount; round++) {
    for (const label of round % 2 ? ['after', 'before'] : ['before', 'after']) {
      const start = performance.now();
      await (label === 'before' ? before() : after());
      samples[label].push(performance.now() - start);
    }
  }
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  console.log(JSON.stringify({ name, beforeMs: median(samples.before), afterMs: median(samples.after), equal: true }));
}

async function compareOutlines(modules) {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE messages(role TEXT, content TEXT, agent_meta TEXT)');
    const insert = db.prepare("INSERT INTO messages(role, content) VALUES('tool_result', ?)");
    const read = m => {
      const dialect = new m.SQLiteSyncDialect();
      const body = dialect.sqlToQuery(m.historyOutlineContent());
      const stamp = dialect.sqlToQuery(m.historyOutlineContentStamp());
      const query = db.prepare(`SELECT ${body.sql} AS content, ${stamp.sql} AS stamp FROM messages`);
      return () => query.all(...body.params, ...stamp.params);
    };
    const before = read(modules.before), after = read(modules.after);
    for (const [label, output] of [
      ['plain', 'ordinary output '.repeat(1024)],
      ['unicode', '工具结果'.repeat(4096)],
      ['log', '17:32:00 INFO Processing tool on machine\n'.repeat(410)],
      ['file', 'Saved xdt-file:///tmp/a.pdf ' + 'a'.repeat(16000)],
      ['structured', JSON.stringify({ ok: false, reason: 'z'.repeat(16000) })],
    ]) {
      db.transaction(() => {
        db.exec('DELETE FROM messages');
        for (let i = 0; i < 240; i++) insert.run(JSON.stringify(output + ' '.repeat(i % 10)));
      })();
      await compare(`sqlite-outline-240-${label}`, before, after);
    }
  } finally {
    db.close();
  }
}

function refreshPage(m) {
  const items = Array.from({ length: 20 }, (_, index) => ({
    type: 'messages', key: String(index), messages: [{
      id: String(index), clientId: `c${index}`, role: 'assistant',
      createdAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
      content: 'ordinary output '.repeat(2560), agentMeta: { turnCompleted: true, citations: [{ index }] },
    }],
  }));
  const page = JSON.stringify({ version: 1, items, hasMore: false, nextCursor: null });
  const pages = Array.from({ length: sampleCount + 1 }, () => JSON.parse(page));
  const view = new m.HistoryViewController({
    page: async () => pages.shift(), expanded: async () => {}, details: async () => assert.fail('unexpected detail read'),
  });
  return async () => {
    await view.refresh();
    const snapshot = view.getSnapshot();
    assert.ifError(snapshot.error);
    return snapshot.items;
  };
}

function readDevicePage(m) {
  const rows = Array.from({ length: 1000 }, (_, index) => ({
    id: String(index), clientId: `c${index}`, role: 'user', content: String(index) + 'x'.repeat(8000),
    createdAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
  }));
  const list = async (_session, { before, limit }) => {
    const end = before ? Number(before) : rows.length;
    return rows.slice(Math.max(0, end - limit), end).reverse();
  };
  const reader = m.createHistoryViewReader({
    list, outline: list, running: () => false, anchor: async (_session, id) => rows[Number(id)],
    hydrate: async (_session, ids) => ids.map(id => rows[Number(id)]),
  });
  return async () => {
    let shape;
    const page = await reader.page('history', undefined, true, { workLines: true, onShape: value => { shape = value; } });
    return { page, keys: shape.keys, fingerprints: shape.fingerprints, running: shape.running };
  };
}

async function compareOrderedMessages(modules, message) {
  const users = Array.from({ length: 8000 }, (_, i) => ({ ...message(i * 2 + 1), role: 'user' }));
  const replies = Array.from({ length: 4000 }, (_, i) => message(i * 2));
  const snapshot = { ready: true, details: new Map(), expanded: new Set(),
    items: users.map(row => ({ type: 'messages', key: row.id, messages: [row] })) };
  const base = { view: {}, snapshot, streaming: true, build: rows => rows, structure: { children: () => undefined } };
  const ids = new Set(replies.map(row => row.clientId));
  const anchors = new Map(replies.map((row, i) => [users[4000 + i].clientId, [row.clientId]]));
  const locals = replies.map(row => ({ ...row, role: 'user' }));
  const interleaved = replies.map((row, i) => ({ ...row, createdAt: message(8000 + i * 2).createdAt }));
  const pending = new Set(interleaved.filter((_, i) => i % 2 === 0).map(row => row.clientId));
  const stale = new Set(interleaved.filter((_, i) => i % 2 === 1).map(row => row.clientId));
  for (const [name, options] of [
    ['pending-replies', { ...base, liveMessages: [...replies, ...users],
      pendingHandoff: ids, precedingAssistantIds: row => anchors.get(row.clientId) }],
    ['local-tail', { ...base, liveMessages: [...users, ...locals], isLocalUser: row => ids.has(row.clientId) }],
    ['interleaved', { ...base, liveMessages: [...users, ...interleaved], pendingHandoff: pending, staleTail: stale,
      precedingAssistantIds: row => anchors.get(row.clientId)?.filter(id => pending.has(id)) }],
  ]) {
    await compare(`merge-8000-saved-4000-${name}`,
      () => modules.before.renderHistoryView(options), () => modules.after.renderHistoryView(options));
  }
}

try {
  const modules = { before: await bundle('before'), after: await bundle('after') };
  await compare('refresh-20-messages-800KiB', refreshPage(modules.before), refreshPage(modules.after));
  await compare('device-page-1000-rows', readDevicePage(modules.before), readDevicePage(modules.after));
  for (const [name, output] of [
    ['quoted-fields', '{ title: "hello", subtitle: "world" }\n'.repeat(2000) + 'Saved xdt-file:///tmp/demo.pdf'],
    ['unique-files', Array.from({ length: 2000 }, (_, i) => `xdt-file:///artifacts/${i}.png`).join('\n')],
  ]) {
    await compare(`tool-output-2000-${name}`,
      () => modules.before.extractPayloadToolResultFiles(output), () => modules.after.extractPayloadToolResultFiles(output));
    if (name === 'unique-files') {
      await compare('visible-first-of-2000-files',
        () => modules.before.hasVisibleHistoryResult(output), () => modules.after.hasVisibleHistoryResult(output));
    }
  }
  const rows = [{ id: 'user', clientId: 'user', role: 'user', content: 'Work', createdAt: '2026-01-01T00:00:00Z' }];
  for (let index = 0; index < 500; index++) {
    const id = `tool-${index}`;
    const common = { createdAt: '2026-01-01T00:00:01Z', historyContentStamp: `fixture-${index}` };
    rows.push({ ...common, id, clientId: id, role: 'tool_use',
      content: { toolName: 'mcp__cindy__ghost_call', toolUseId: id, input: { command: 'inspect' } } });
    rows.push({ ...common, id: `${id}-result`, clientId: `${id}-result`, role: 'tool_result',
      toolUseId: id, content: 'ordinary output '.repeat(1024) });
  }
  rows.push({ id: 'answer', clientId: 'answer', role: 'assistant', content: 'Done.',
    createdAt: '2026-01-01T00:00:02Z', agentMeta: { turnCompleted: true } });
  for (const lazy of [false, true]) {
    await compare(`history-1002-rows-lazy-${lazy}`,
      () => modules.before.projectHistoryView(rows, false, lazy),
      () => modules.after.projectHistoryView(rows, false, lazy));
  }
  const deliveries = rows.map((row, i) => row.role === 'tool_result'
    ? { ...row, content: i % 4 ? `Saved ${'x'.repeat(16384)} xdt-file:///work/${i}.pdf`
      : JSON.stringify({ ok: true, result: { xdt_card_id: String(i) }, note: 'z'.repeat(16384) }) }
    : row);
  await compare('history-500-files-and-cards',
    () => modules.before.projectHistoryView(deliveries, false, true),
    () => modules.after.projectHistoryView(deliveries, false, true));
  await compare('history-small-plain',
    () => modules.before.projectHistoryView([rows[0], rows.at(-1)], false, true),
    () => modules.after.projectHistoryView([rows[0], rows.at(-1)], false, true));

  const message = index => ({
    id: String(index), clientId: `c${index}`, role: 'assistant', content: 'done',
    createdAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
  });
  const saved = Array.from({ length: 2000 }, (_, i) => message(i * 2));
  await compareOrderedMessages(modules, message);
  const late = Array.from({ length: 1000 }, (_, i) => message(999 + i * 2));
  const snapshot = {
    ready: true, expanded: new Set(), details: new Map(),
    items: saved.map(row => ({ type: 'messages', key: row.id, messages: [row] })),
  };
  for (const [label, arrivals] of [
    ['1000-late', late],
    ['500-late-500-new', late.map((row, i) => i % 2 ? message(4000 + i) : row)],
  ]) {
    const options = {
      view: {}, snapshot, liveMessages: [...saved, ...arrivals], staleTail: new Set(arrivals.map(row => row.clientId)),
      streaming: true, isLocalUser: () => false, build: items => items, structure: { children: () => undefined },
    };
    await compare(`merge-2000-saved-${label}`,
      () => modules.before.renderHistoryView(options), () => modules.after.renderHistoryView(options));
  }
  const handoff = m => {
    const view = new m.HistoryViewHandoff(() => false);
    return () => view.reconcile(snapshot, saved);
  };
  await compare('handoff-2000-saved', handoff(modules.before), handoff(modules.after));
  const page = start => ({
    version: 1, hasMore: start > 0, nextCursor: start > 0 ? String(start - 19) : null,
    items: Array.from({ length: 20 }, (_, i) => {
      const row = message(start + i);
      return { type: 'messages', key: row.id, messages: [row] };
    }),
  });
  const previous = page(-20);
  for (const count of [4, 200]) {
    const pages = Array.from({ length: count + 1 }, (_, i) => page(i * 19));
    const fill = m => () => m.readContinuousHistoryPage(pages[count], previous,
      async cursor => pages[Number(cursor) / 19], () => true);
    await compare(`gap-${count}-overlapping-pages`, fill(modules.before), fill(modules.after));
  }
  await compareOutlines(modules);
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
