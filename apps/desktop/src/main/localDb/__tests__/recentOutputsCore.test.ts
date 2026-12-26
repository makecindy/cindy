import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { generatedFilePathKey } from '../../../shared/generatedFilePaths.js';
import type { DbClient } from '../client/DbClient.js';
import {
  parseRecentOutputsOptions,
  readRecentOutputs,
  type ReadRecentOutputsRuntime,
  type RecentOutputFileState,
} from '../recentOutputsCore.js';
import * as schema from '../schema.js';

const T0 = 1_760_000_000_000;
const ROOT = path.resolve('/workspace/garden-club');
const at = (name: string) => path.join(ROOT, name);

let raw: Database.Database;
let client: DbClient;
let sequence = 0;
let disk: Map<string, RecentOutputFileState>;

beforeEach(() => {
  raw = new Database(':memory:');
  for (const table of [schema.sessions, schema.messages, schema.botSessionLinks]) {
    raw.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
      .map((column) => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  client = { drizzle: drizzle(raw, { schema }) } as unknown as DbClient;
  sequence = 0;
  disk = new Map();
});

afterEach(() => {
  raw.close();
});

function addSession(id: string, fields: Partial<typeof schema.sessions.$inferInsert> = {}) {
  client.drizzle.insert(schema.sessions).values({
    id, title: `Task ${id}`, workingDir: ROOT, source: 'desktop', status: 'active',
    createdAt: T0, updatedAt: T0, ...fields,
  }).run();
}

function addMessage(
  sessionId: string,
  role: (typeof schema.messages.$inferInsert)['role'],
  content: unknown,
  createdAt: number,
  fields: Partial<typeof schema.messages.$inferInsert> = {},
) {
  sequence += 1;
  const id = fields.id ?? `m${String(sequence).padStart(5, '0')}`;
  client.drizzle.insert(schema.messages).values({
    id, clientId: `c-${id}`, sessionId, role, content: JSON.stringify(content), createdAt, ...fields,
  }).run();
  return id;
}

function addCall(
  sessionId: string,
  toolName: string,
  input: unknown,
  createdAt: number,
  result: unknown = 'done',
  options: { isError?: boolean; pending?: boolean; rewindAt?: number } = {},
) {
  sequence += 1;
  const toolUseId = `call-${sequence}`;
  addMessage(sessionId, 'tool_use', { toolName, toolUseId, input }, createdAt,
    { toolUseId, rewindAt: options.rewindAt });
  if (options.pending) return;
  addMessage(sessionId, 'tool_result', result, createdAt + 10, {
    toolUseId,
    rewindAt: options.rewindAt,
    ...(options.isError !== undefined
      ? { agentMeta: JSON.stringify({ toolResultIsError: options.isError }) } : {}),
  });
}

function put(filePath: string, state: Partial<RecentOutputFileState> = {}) {
  disk.set(filePath, { kind: 'file', mtimeMs: T0 + 10_000_000, ...state });
}

function read(options = {}, runtime: ReadRecentOutputsRuntime = {}) {
  return readRecentOutputs(client, options, {
    readFileState: async (filePath) => disk.get(filePath) ?? { kind: 'missing', mtimeMs: 0 },
    yieldBatch: async () => {},
    ...runtime,
  });
}

const names = (page: { items: { name: string }[] }) => page.items.map((item) => item.name);

describe('readRecentOutputs', () => {
  it('lists result files from every task newest first and points back to the request', async () => {
    addSession('spring');
    addSession('summer', { status: 'archived' });
    addMessage('spring', 'user', { text: 'Plan the seedlings' }, T0, { id: 'ask-1' });
    addCall('spring', 'Write', { file_path: at('seedlings.csv'), content: 'a' }, T0 + 1_000);
    addMessage('spring', 'user', { text: 'Thanks' }, T0 + 3_000, { id: 'ask-2' });
    addMessage('summer', 'user', { text: 'Make a poster' }, T0 + 4_000, { id: 'ask-3' });
    addCall('summer', 'Write', { file_path: 'poster.html', content: '<p>' }, T0 + 5_000);
    put(at('seedlings.csv'));
    put(at('poster.html'));

    const page = await read();

    expect(page.nextCursor).toBeNull();
    expect(page.items).toMatchObject([
      { name: 'poster.html', path: at('poster.html'), sessionId: 'summer', sessionTitle: 'Task summer',
        missing: false, anchor: { messageId: 'ask-3', messageClientId: 'c-ask-3' } },
      { name: 'seedlings.csv', path: at('seedlings.csv'), sessionId: 'spring', missing: false,
        anchor: { messageId: 'ask-1', messageClientId: 'c-ask-1' } },
    ]);
  });

  it('leaves out source files, scratch files and web assets that belong to a code base', async () => {
    addSession('code');
    const ignored = ['main.ts', 'notes.md', 'index.html', 'tmp/draft.pdf', '.cache/plot.png',
      'node_modules/pkg/logo.png', 'src/assets/icon.svg', 'public/hero.png', 'tests/fixtures/sample.pdf'];
    const kept = ['dist/report.pdf', 'charts/rain.png'];
    [...ignored, ...kept].forEach((name, index) => {
      put(at(name));
      addCall('code', 'Write', { file_path: at(name), content: '' }, T0 + index * 100);
    });

    expect(names(await read())).toEqual(['rain.png', 'report.pdf']);
  });

  it('uses delivery receipts, including files the ordinary filter would leave out', async () => {
    addSession('docs');
    addCall('docs', 'mcp__cindy__deliver_files', { files: [{ path: at('notes.md') }] }, T0 + 100, JSON.stringify({
      ok: true,
      xdt_delivered_files: [{ url: `xdt-file://open?path=${encodeURIComponent(at('notes.md'))}`, title: 'Notes' }],
    }));
    addCall('docs', 'mcp__cindy_docs__make_xlsx', { outPath: 'budget.xlsx', sheets: [] }, T0 + 200,
      JSON.stringify({ ok: true, path: at('budget.xlsx'), bytes: 12 }));
    put(at('notes.md'));
    put(at('budget.xlsx'));

    expect((await read()).items.map((item) => [item.name, item.delivered])).toEqual([
      ['budget.xlsx', false], ['notes.md', true],
    ]);
  });

  it('skips failed, unfinished and rewound calls', async () => {
    addSession('flaky');
    for (const name of ['failed.pdf', 'refused.pdf', 'running.pdf', 'rewound.pdf']) put(at(name));
    addCall('flaky', 'Write', { file_path: at('failed.pdf') }, T0 + 100, 'nope', { isError: true });
    addCall('flaky', 'mcp__cindy_docs__render_pdf', { outPath: at('refused.pdf') }, T0 + 200,
      JSON.stringify({ ok: false }));
    addCall('flaky', 'Write', { file_path: at('running.pdf') }, T0 + 300, '', { pending: true });
    addCall('flaky', 'Write', { file_path: at('rewound.pdf') }, T0 + 400, 'done', { rewindAt: T0 + 500 });

    expect((await read()).items).toEqual([]);
  });

  it('keeps a file that has gone as missing, but trusts a command only when the file proves it', async () => {
    addSession('files');
    addCall('files', 'Write', { file_path: at('moved.csv') }, T0 + 1_000_000);
    for (const [index, name] of ['fresh.png', 'stale.png', 'gone.png'].entries()) {
      addCall('files', 'Bash', { command: `convert in.svg -o ${at(name)}` }, T0 + 1_000_100 + index);
    }
    put(at('fresh.png'), { mtimeMs: T0 + 1_000_200 });
    put(at('stale.png'), { mtimeMs: T0 });

    expect((await read()).items.map((item) => [item.name, item.missing])).toEqual([
      ['fresh.png', false], ['moved.csv', true],
    ]);
  });

  it('shows a rewritten file once, at its latest task', async () => {
    addSession('first');
    addSession('second');
    addCall('first', 'Write', { file_path: at('plan.pdf') }, T0 + 100);
    addCall('second', 'Write', { file_path: at('plan.pdf') }, T0 + 200);
    put(at('plan.pdf'));

    expect((await read()).items.map((item) => item.sessionId)).toEqual(['second']);
  });

  it('hides files the task deleted and web pages it only used to render a document', async () => {
    addSession('render');
    addCall('render', 'Write', { file_path: at('layout.html') }, T0 + 100);
    addCall('render', 'mcp__cindy_docs__render_pdf',
      { htmlPath: at('layout.html'), outPath: at('flyer.pdf') }, T0 + 200,
      JSON.stringify({ ok: true, path: at('flyer.pdf') }));
    addCall('render', 'Write', { file_path: at('draft.csv') }, T0 + 300);
    addCall('render', 'file_change',
      { changes: [{ path: at('draft.csv'), kind: { type: 'delete' }, diff: '' }] }, T0 + 400);
    put(at('layout.html'));
    put(at('flyer.pdf'));

    const page = await read();
    expect(names(page)).toEqual(['flyer.pdf']);
    expect(page.supersededKeys).toEqual(expect.arrayContaining(
      [at('layout.html'), at('draft.csv')].map(generatedFilePathKey),
    ));
  });

  it('covers ordinary local tasks only', async () => {
    const hidden: Record<string, Partial<typeof schema.sessions.$inferInsert>> = {
      deleted: { status: 'deleted' },
      review: { source: 'review' },
      bot: { source: 'bot' },
      worker: { orcaRole: 'worker' },
      imported: { source: 'shared' },
      ssh: { remoteHostId: 'host-1' },
      device: { agentDeviceId: 'device-1' },
      concealed: { hiddenAt: T0 },
      cleared: { clearedAt: T0 + 50_000 },
      companion: {},
    };
    for (const [index, [id, fields]] of Object.entries(hidden).entries()) {
      addSession(id, fields);
      put(at(`${id}.pdf`));
      addCall(id, 'Write', { file_path: at(`${id}.pdf`) }, T0 + index);
    }
    client.drizzle.insert(schema.botSessionLinks).values({
      id: 'link', botId: 'bot-1', sessionId: 'companion', role: 'canonical', createdAt: T0,
    } as typeof schema.botSessionLinks.$inferInsert).run();
    addSession('scheduled', { source: 'scheduler' });
    put(at('scheduled.pdf'));
    addCall('scheduled', 'Write', { file_path: at('scheduled.pdf') }, T0 + 20);

    expect(names(await read())).toEqual(['scheduled.pdf']);
  });

  it('finds an old file by name through every page without repeating or losing any', async () => {
    addSession('long');
    for (let index = 0; index < 25; index += 1) {
      const name = `${index === 0 ? '年度 Harvest' : 'week'}-${index}.csv`;
      put(at(name));
      addCall('long', 'Write', { file_path: at(name) }, T0 + Math.floor(index / 5) * 1_000);
    }
    const all: string[] = [];
    let before = null;
    let pages = 0;
    do {
      const page = await read({ limit: 4, before }, { windowRows: 7 });
      all.push(...names(page));
      before = page.nextCursor;
      pages += 1;
    } while (before && pages < 60);
    expect(all).toHaveLength(25);
    expect(new Set(all).size).toBe(25);

    expect(names(await read({ query: 'harvest 年度' }))).toEqual(['年度 Harvest-0.csv']);
    expect((await read({ query: 'nothing here' })).items).toEqual([]);
  });

  it('hands back a cursor when its time is up and nothing when the account changed', async () => {
    addSession('busy');
    for (let index = 0; index < 10; index += 1) addMessage('busy', 'assistant', { text: 'ok' }, T0 + index);
    addCall('busy', 'Write', { file_path: at('early.pdf') }, T0 - 1_000);
    put(at('early.pdf'));

    const first = await read({}, { windowRows: 3, budgetMs: 0 });
    expect(first.items).toEqual([]);
    expect(first.nextCursor).not.toBeNull();
    expect(names(await read({ before: first.nextCursor }))).toEqual(['early.pdf']);
    expect(await read({}, { isCurrent: () => false })).toEqual({
      items: [], supersededKeys: [], nextCursor: null,
    });
  });

  it('checks the real disk', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'recent-outputs-')));
    try {
      await fs.writeFile(path.join(dir, 'here.csv'), 'a');
      await fs.mkdir(path.join(dir, 'folder.pdf'));
      addSession('disk', { workingDir: dir });
      for (const [index, name] of ['here.csv', 'folder.pdf', 'gone.csv'].entries()) {
        addCall('disk', 'Write', { file_path: name }, T0 + index);
      }
      const page = await readRecentOutputs(client);
      expect(page.items.map((item) => [item.name, item.missing])).toEqual([
        ['gone.csv', true], ['here.csv', false],
      ]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('parseRecentOutputsOptions', () => {
  it('accepts a page request and rejects malformed ones', () => {
    expect(parseRecentOutputsOptions(undefined)).toEqual({});
    expect(parseRecentOutputsOptions({ limit: 5, before: { createdAt: 1, id: 'm' }, query: ' ' }))
      .toEqual({ limit: 5, before: { createdAt: 1, id: 'm' } });
    for (const bad of [[], { limit: 0 }, { limit: 101 }, { before: { createdAt: 'x', id: 'm' } },
      { before: { createdAt: 1, id: '' } }, { query: 7 }, { query: 'x'.repeat(201) }]) {
      expect(() => parseRecentOutputsOptions(bad)).toThrow();
    }
  });
});
