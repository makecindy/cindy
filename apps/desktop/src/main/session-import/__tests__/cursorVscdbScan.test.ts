import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { installImportRuntime } from '../sessionImportOwnership.js';
import * as desktopRuntime from '../sessionImportRuntime.desktop.js';
import { editorGlobalStorageDirs } from '../sources/common.js';
import { CURSOR_COMPOSER_LIST_SQL, cursorAdapter } from '../sources/cursor.js';
import type { NormalizedMessage } from '../types.js';

installImportRuntime(desktopRuntime);

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function createCursorDbFixture(): Promise<{ homeDir: string; dbPath: string; workspaceDir: string }> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cindy-cursor-vscdb-'));
  tempDirs.push(homeDir);
  const workspaceDir = path.join(homeDir, 'workspace-app');
  await mkdir(workspaceDir, { recursive: true });
  const globalStorage = editorGlobalStorageDirs(homeDir, ['Cursor'])[0]!;
  await mkdir(globalStorage, { recursive: true });
  return { homeDir, dbPath: path.join(globalStorage, 'state.vscdb'), workspaceDir };
}

describe('cursor state.vscdb off-main-thread indexed scan', () => {
  it('uses the cursorDiskKV unique index instead of a full table scan', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
      const planRows = db.prepare(`EXPLAIN QUERY PLAN ${CURSOR_COMPOSER_LIST_SQL}`).all() as Array<{ detail?: string }>;
      const details = planRows.map((row) => String(row.detail ?? '')).join('\n');
      expect(details).toMatch(/SEARCH cursorDiskKV USING INDEX/i);
      expect(details).not.toMatch(/\bSCAN cursorDiskKV\b/i);
    } finally {
      db.close();
    }
  });

  it('lists and reads Cursor vscdb sessions off the main thread including BLOB, fallback titles, and malformed rows', async () => {
    const { homeDir, dbPath, workspaceDir } = await createCursorDbFixture();
    const db = new Database(dbPath);
    try {
      db.pragma('journal_mode = WAL');
      db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
      const insert = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)');

      insert.run('checkpointId:noise-1', JSON.stringify({ data: 'x'.repeat(2048) }));
      insert.run('composerData:empty-1', JSON.stringify({ name: 'Empty', fullConversationHeadersOnly: [], conversation: [] }));
      insert.run('composerData:corrupt-1', '{not valid json');
      insert.run('composerData:null-1', null);
      insert.run('composerData:array-1', JSON.stringify([1, 2, 3]));

      insert.run(
        'composerData:named-1',
        JSON.stringify({
          name: 'Fix startup freeze',
          workspaceUris: [pathToFileURL(workspaceDir).href],
          createdAt: 1_700_000_000_000,
          lastUpdatedAt: 1_700_000_005_000,
          isArchived: true,
          fullConversationHeadersOnly: [
            { type: 1, bubbleId: 'b1' },
            { type: 2, bubbleId: 'b2' },
          ],
        }),
      );
      insert.run(
        'bubbleId:named-1:b1',
        JSON.stringify({
          type: 1,
          createdAt: 1_700_000_001_000,
          text: '<timestamp>2026-12-22T07:00:00Z</timestamp>\n<user_query>\nProfile startup\n</user_query>',
        }),
      );
      insert.run(
        'bubbleId:named-1:b2',
        JSON.stringify({
          type: 2,
          createdAt: 1_700_000_002_000,
          thinking: { text: 'checking sqlite plan' },
          text: 'Found full table scan',
          toolFormerData: {
            id: 'tool-1',
            name: 'Read',
            params: '{"path":"cursor.ts"}',
            result: 'ok',
          },
        }),
      );

      insert.run(
        'composerData:blob-fallback',
        Buffer.from(
          JSON.stringify({
            name: '<system-reminder>injected</system-reminder>',
            createdAt: 1_700_000_010_000,
            fullConversationHeadersOnly: [
              { type: 2, bubbleId: 'a0' },
              { type: 1, bubbleId: 'u1' },
            ],
          }),
          'utf8',
        ),
      );
      insert.run(
        'bubbleId:blob-fallback:u1',
        Buffer.from(
          JSON.stringify({
            type: 1,
            rawText: '<user_query>Derive title from blob bubble</user_query>',
          }),
          'utf8',
        ),
      );

      insert.run(
        'composerData:inline-1',
        JSON.stringify({
          cwd: workspaceDir,
          createdAt: 1_700_000_020_000,
          conversation: [
            { type: 2, text: 'assistant preface' },
            { type: 1, text: 'Inline user prompt', createdAt: 1_700_000_021_000 },
            { type: 2, text: 'Inline reply', createdAt: 1_700_000_022_000 },
          ],
        }),
      );
    } finally {
      db.close();
    }

    const listed = await cursorAdapter.list({ homeDir, cindyUserDataDir: null });
    expect(listed.unreadableCount).toBe(0);
    const byId = new Map(listed.sessions.map((session) => [session.sourceSessionId, session]));
    expect([...byId.keys()].sort()).toEqual(['blob-fallback', 'inline-1', 'named-1']);

    const named = byId.get('named-1')!;
    expect(named.title).toBe('Fix startup freeze');
    expect(named.archived).toBe(true);
    expect(path.resolve(named.cwd!)).toBe(path.resolve(workspaceDir));
    expect(named.dialogue).toBe(false);
    expect(named.updatedAt).toBe(1_700_000_005_000);

    const blobFallback = byId.get('blob-fallback')!;
    expect(blobFallback.title).toBe('Derive title from blob bubble');
    expect(blobFallback.archived).toBe(false);
    expect(blobFallback.cwd).toBeNull();
    expect(blobFallback.dialogue).toBe(true);

    const inline = byId.get('inline-1')!;
    expect(inline.title).toBe('Inline user prompt');
    expect(path.resolve(inline.cwd!)).toBe(path.resolve(workspaceDir));

    const namedMessages: NormalizedMessage[] = [];
    for await (const msg of cursorAdapter.read(named, { cindySessionId: 's1' })) {
      namedMessages.push(msg);
    }
    expect(namedMessages.map((m) => m.role)).toEqual(['user', 'thinking', 'assistant', 'tool_use', 'tool_result']);
    expect(namedMessages[0]!.content).toBe('Profile startup');
    expect(namedMessages[2]!.content).toBe('Found full table scan');

    const inlineMessages: NormalizedMessage[] = [];
    for await (const msg of cursorAdapter.read(inline, { cindySessionId: 's2' })) {
      inlineMessages.push(msg);
    }
    expect(inlineMessages.map((m) => `${m.role}:${String(m.content)}`)).toEqual([
      'assistant:assistant preface',
      'user:Inline user prompt',
      'assistant:Inline reply',
    ]);

    const abortController = new AbortController();
    abortController.abort();
    const abortedMessages: NormalizedMessage[] = [];
    for await (const msg of cursorAdapter.read(named, { cindySessionId: 's3', signal: abortController.signal })) {
      abortedMessages.push(msg);
    }
    expect(abortedMessages).toEqual([]);
  });

  it('reports unreadableCount without throwing when state.vscdb is not a valid sqlite database', async () => {
    const { homeDir, dbPath } = await createCursorDbFixture();
    await writeFile(dbPath, 'not a sqlite file');
    const listed = await cursorAdapter.list({ homeDir, cindyUserDataDir: null });
    expect(listed.sessions).toEqual([]);
    expect(listed.unreadableCount).toBe(1);
  });
});
