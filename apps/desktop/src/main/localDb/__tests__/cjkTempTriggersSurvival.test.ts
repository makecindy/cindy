import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  cjkFtsTempTriggersInstalled,
  createMessagesFtsPersistentTriggers,
  ensureCjkFtsTempTriggersInstalled,
  registerCjkSeg,
} from '../registerCjkSeg';

function setupRealMessageSchema(): { db: Database.Database; dbPath: string } {
  const dbPath = path.join(os.tmpdir(), `cjk-trig-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      created_at INTEGER NOT NULL,
      agent_meta TEXT,
      rewind_at INTEGER,
      agent_kind TEXT
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      message_id UNINDEXED, session_id UNINDEXED, role UNINDEXED, content,
      tokenize='porter unicode61'
    );
    CREATE TABLE messages_fts_rows (
      fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      message_id TEXT NOT NULL
    );
    CREATE UNIQUE INDEX messages_fts_rows_message_id_idx ON messages_fts_rows(message_id);
  `);
  return { db, dbPath };
}

function insertMessage(db: Database.Database, id: string, content: string): void {
  db.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 's', 'user', ?, 1788417088581)",
  ).run(id, `${id}-c`, content);
}

function ftsRow(db: Database.Database, id: string): { content: string } | undefined {
  return db.prepare('SELECT content FROM messages_fts WHERE message_id = ?').get(id) as
    | { content: string }
    | undefined;
}

const tempPaths: string[] = [];

afterEach(() => {
  for (const p of tempPaths.splice(0)) {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.unlinkSync(p + suffix);
      } catch {
      }
    }
  }
});

describe('cjk TEMP trigger survival (#3841)', () => {
  it.each(['FILE', 'MEMORY'])('正确顺序（temp_store = %s → registerCjkSeg）下 TEMP 触发器存活且拦截 INSERT', mode => {
    const { db, dbPath } = setupRealMessageSchema();
    tempPaths.push(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = NORMAL');
    db.pragma('temp_store = ' + mode);
    db.pragma('mmap_size = 268435456');
    db.pragma('cache_size = -65536');
    db.pragma('busy_timeout = 5000');
    registerCjkSeg(db);
    expect(cjkFtsTempTriggersInstalled(db)).toBe(true);

    insertMessage(db, 'm1', '登录报错了');
    expect(ftsRow(db, 'm1')?.content).toBe('登 录 报 错 了');
    expect(
      (db.prepare('SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH ?').get('"登 录"') as { n: number } | undefined)?.n,
    ).toBe(1);
    db.close();
  });

  it('错误顺序（registerCjkSeg 先行 → temp_store pragma）后 ensure 自愈重挂', () => {
    const { db, dbPath } = setupRealMessageSchema();
    tempPaths.push(dbPath);
    db.pragma('temp_store = FILE');
    registerCjkSeg(db);
    expect(cjkFtsTempTriggersInstalled(db)).toBe(true);
    db.pragma('temp_store = MEMORY');
    expect(cjkFtsTempTriggersInstalled(db)).toBe(false);

    ensureCjkFtsTempTriggersInstalled(db);
    expect(cjkFtsTempTriggersInstalled(db)).toBe(true);
    insertMessage(db, 'm2', 'foo登录bar');
    expect(ftsRow(db, 'm2')?.content).toBe('foo 登 录 bar');
    db.close();
  });

  it('TEMP 触发器缺失时 ensure 可重挂，连续调用幂等', () => {
    const { db, dbPath } = setupRealMessageSchema();
    tempPaths.push(dbPath);
    registerCjkSeg(db);
    db.exec('DROP TRIGGER IF EXISTS temp.messages_fts_insert_cjk');
    db.exec('DROP TRIGGER IF EXISTS temp.messages_fts_update_cjk');
    expect(cjkFtsTempTriggersInstalled(db)).toBe(false);
    expect(() => ensureCjkFtsTempTriggersInstalled(db)).not.toThrow();
    expect(cjkFtsTempTriggersInstalled(db)).toBe(true);
    expect(() => ensureCjkFtsTempTriggersInstalled(db)).not.toThrow();
    expect(cjkFtsTempTriggersInstalled(db)).toBe(true);
    db.close();
  });

  it('未注册 cjk_seg 的连接写入消息不报错（旧客户端回退兼容不变量）', () => {
    const { db, dbPath } = setupRealMessageSchema();
    tempPaths.push(dbPath);
    createMessagesFtsPersistentTriggers(db);
    expect(() => insertMessage(db, 'm3', '边界')).not.toThrow();
    expect((db.prepare("SELECT count(*) AS n FROM messages WHERE id='m3'").get() as { n: number } | undefined)?.n).toBe(1);
    expect(ftsRow(db, 'm3')?.content).toBe('边界');
    db.close();
  });
});
