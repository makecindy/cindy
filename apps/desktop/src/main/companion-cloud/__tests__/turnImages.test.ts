import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../localDb/schema.js';
import { readTurnReplyArtifacts, readTurnImageUrls } from '../turnImages.js';

const HASH = (c: string) => `cindy-media://blobs/${c.repeat(64)}.png`;

describe('readTurnImageUrls', () => {
  let orm: ReturnType<typeof drizzle<typeof schema>>;
  let raw: Database.Database | null = null;
  afterEach(() => {
    raw?.close();
    raw = null;
  });

  function setup() {
    raw = new Database(':memory:');
    raw.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
      content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER);`);
    const db = raw;
    orm = drizzle(db, { schema });
    const insert = db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    return (id: string, role: string, content: string, at: number, meta: unknown = null) =>
      insert.run(id, `c-${id}`, 's1', role, content, meta ? JSON.stringify(meta) : null, at);
  }

  it('accepts only matching delivery results from this turn, including JSON-encoded strings', async () => {
    const add = setup();
    add('user', 'user', JSON.stringify({ text: 'files' }), 100);
    const url = (key: string) => 'xdt-file://local/?path=%2Fwork%2F' + key + '.pdf';
    for (const [index, key] of ['previous', 'plugin', 'private', 'sub', 'claude-sub-call', 'claude-sub-result', 'plain-parent', 'failed', 'orphan', 'ok', 'string'].entries()) {
      const at = 93 + index * 10;
      const name = key === 'plugin' ? 'mcp:other:deliver_files' : 'mcp:cindy:deliver_files';
      const meta = key === 'private' ? { botPrivateReply: true } : key === 'sub' ? { parentToolUseId: 'x' }
        : key === 'claude-sub-call' ? { parentUuid: 'toolu_parent' } : key === 'plain-parent' ? { parentUuid: '8f2d6c1e-0000-4000-8000-000000000000' } : null;
      if (key !== 'orphan') add('use-' + key, 'tool_use', JSON.stringify({ toolName: name }), at, meta);
      const result = JSON.stringify({ ok: key !== 'failed', xdt_delivered_files: [{ url: url(key) }] });
      add('result-' + key, 'tool_result', key === 'string' ? JSON.stringify(result) : result, at + 1,
        key === 'claude-sub-result' ? { parentUuid: 'toolu_parent' } : null);
      raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run(key, 'use-' + key, 'result-' + key);
    }
    const turn = await readTurnReplyArtifacts(orm, 's1', { id: 'final', createdAt: 260 });
    expect(turn.files).toEqual([url('plain-parent'), url('ok'), url('string')]);
  });

  it('keeps scanning past the first page of matching receipts', async () => {
    const add = setup();
    add('user', 'user', JSON.stringify({ text: 'files' }), 100);
    for (let i = 0; i < 120; i += 1) {
      const key = 'n' + i;
      add('use-' + key, 'tool_use', JSON.stringify({ toolName: i < 119 ? 'mcp:cindy:ghost_call' : 'mcp:cindy:deliver_files' }), 101 + i * 2);
      add('result-' + key, 'tool_result', JSON.stringify({ ok: true, note: 'xdt_delivered_files', ...(i === 119 ? { xdt_delivered_files: [{ url: 'xdt-file://local/?path=%2Fwork%2Flast.pdf' }] } : {}) }), 102 + i * 2);
      raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run(key, 'use-' + key, 'result-' + key);
    }
    const turn = await readTurnReplyArtifacts(orm, 's1', { id: 'final', createdAt: 500 });
    expect(turn.files).toEqual(['xdt-file://local/?path=%2Fwork%2Flast.pdf']);
  });

  it('still finds deliveries when the only earlier input is a direct-room row the mirror excludes', async () => {
    const add = setup();
    add('direct', 'user', JSON.stringify({ text: '发给我' }), 100);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:1', 'direct');
    const url = 'xdt-file://local/?path=%2Fwork%2Fdirect.pdf';
    add('use-direct', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 110);
    add('result-direct', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url }] }), 111);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('direct', 'use-direct', 'result-direct');
    add('note', 'assistant', JSON.stringify({ text: '处理中' }), 115, { assistantPhase: 'commentary' });
    add('sub', 'assistant', JSON.stringify({ text: '子任务' }), 116, { parentToolUseId: 'toolu_9' });
    add('final', 'assistant', JSON.stringify({ text: '好了' }), 120);
    const turn = await readTurnReplyArtifacts(orm, 's1', { id: 'final', createdAt: 120 });
    expect(turn.files).toEqual([url]);
  });

  it('starts the turn at the previous row the room also gets, not at a progress note or sub-agent row', async () => {
    const add = setup();
    add('u1', 'user', JSON.stringify({ text: '画一张图' }), 100);
    add('t1', 'tool_result', JSON.stringify({ xdt_image_url: HASH('a') }), 110);
    add('a1', 'assistant', JSON.stringify({ text: '正在处理' }), 120, { assistantPhase: 'commentary' });
    add('a2', 'assistant', JSON.stringify({ text: '子任务输出' }), 125, { parentToolUseId: 'toolu_1' });
    add('a3', 'assistant', JSON.stringify({ text: '画好了' }), 130);
    add('u0', 'user', JSON.stringify({ text: '更早' }), 10);
    add('t0', 'tool_result', JSON.stringify({ xdt_image_url: HASH('z') }), 20);
    expect(await readTurnImageUrls(orm, 's1', { id: 'a3', createdAt: 130 })).toEqual([HASH('a')]);
    add('a4', 'assistant', JSON.stringify({ text: '再来' }), 200);
    expect(await readTurnImageUrls(orm, 's1', { id: 'a4', createdAt: 200 })).toEqual([]);
  });
});
