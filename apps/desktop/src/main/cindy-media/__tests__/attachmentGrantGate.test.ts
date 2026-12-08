import { describe, it, expect, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { LedgerDb } from '../ledger';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/never-used-here' },
}));

const schema = await import('../../localDb/schema');
const ledger = await import('../ledger');
const { chatAttachmentOrigin } = await import('../attachmentGrantGate');

const MIGRATION_0070 = path.resolve(__dirname, '../../../../drizzle/0070_woozy_harpoon.sql');
const { default: migration0071 } = (await import('../../../../drizzle/scripts/0071_bright_ultron')) as {
  default: { run: (db: Database.Database) => void };
};

const HASH = 'a'.repeat(64);

function freshDb(): LedgerDb {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  const sqlText = fs.readFileSync(MIGRATION_0070, 'utf8');
  for (const stmt of sqlText.split('--> statement-breakpoint')) {
    const trimmed = stmt.trim();
    if (trimmed) raw.exec(trimmed);
  }
  migration0071.run(raw);
  return drizzle(raw, { schema }) as unknown as LedgerDb;
}

let db: LedgerDb;

beforeEach(async () => {
  db = freshDb();
  await ledger.recordBlob({ hash: HASH, ext: '.jpg', mimeType: 'image/jpeg', bytes: 8 }, db);
});

describe('chatAttachmentOrigin', () => {
  it('无任何引用 → null(孤儿文件不可过户)', async () => {
    await expect(chatAttachmentOrigin(HASH, db)).resolves.toBeNull();
  });

  it('只有画廊引用(别的意识的产物,从未进过聊天)→ null = 拒', async () => {
    await ledger.addRef(
      { hash: HASH, refKind: 'ghost-gallery', refId: 'other-ghost', originKind: 'ghost' },
      db,
    );
    await expect(chatAttachmentOrigin(HASH, db)).resolves.toBeNull();
  });

  it('用户聊天附件 → user;会话内生成图 → tool', async () => {
    await ledger.addRef(
      { hash: HASH, refKind: 'session-attachment', refId: 's1', originSessionId: 's1', originKind: 'tool' },
      db,
    );
    await expect(chatAttachmentOrigin(HASH, db)).resolves.toBe('tool');
    await ledger.addRef(
      { hash: HASH, refKind: 'session-attachment', refId: 's2', originSessionId: 's2', originKind: 'user' },
      db,
    );
    await expect(chatAttachmentOrigin(HASH, db)).resolves.toBe('user');
  });

  it('历史行 originKind 为空按 user(与 commitChatImageUrls 缺省语义一致)', async () => {
    await ledger.addRef(
      { hash: HASH, refKind: 'session-attachment', refId: 's3', originSessionId: 's3' },
      db,
    );
    await expect(chatAttachmentOrigin(HASH, db)).resolves.toBe('user');
  });
});
