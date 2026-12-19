import { describe, it, expect, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, sql } from 'drizzle-orm';
import fs from 'node:fs';
import path from 'node:path';
import type { LedgerDb } from '../ledger';
import { captureUnhandledRejections, createAsyncProxyLedgerDb, drainAsyncTurn } from './asyncProxyDb';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/never-used-here' },
}));

const schema = await import('../../localDb/schema');
const ledger = await import('../ledger');
const sessionCleanup = await import('../sessionCleanup');

const MIGRATION_0000 = path.resolve(__dirname, '../../../../drizzle/0000_init.sql');
const MIGRATION_0070 = path.resolve(__dirname, '../../../../drizzle/0070_woozy_harpoon.sql');
const { default: migration0071 } = (await import('../../../../drizzle/scripts/0071_bright_ultron')) as {
  default: { run: (db: Database.Database) => void };
};

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function freshRawDb(): Database.Database {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  for (const migrationPath of [MIGRATION_0000, MIGRATION_0070]) {
    const sqlText = fs.readFileSync(migrationPath, 'utf8');
    for (const stmt of sqlText.split('--> statement-breakpoint')) {
      const trimmed = stmt.trim();
      if (trimmed) raw.exec(trimmed);
    }
  }
  migration0071.run(raw);
  return raw;
}

function freshDb(): LedgerDb {
  return drizzle(freshRawDb(), { schema }) as unknown as LedgerDb;
}

let db: LedgerDb;

beforeEach(() => {
  db = freshDb();
});

async function seedBlob(hash: string, isCache = false): Promise<void> {
  await ledger.recordBlob({ hash, ext: '.png', mimeType: 'image/png', bytes: 8, isCache }, db);
}

async function seedSession(id: string, status: 'active' | 'archived' | 'deleted'): Promise<void> {
  await db.run(sql`
    insert into sessions (id, status, created_at, updated_at)
    values (${id}, ${status}, 1, 1)
  `);
}

describe('recordBlob(幂等入账)', () => {
  it('首次入账写全量字段,重复入账不炸只刷 lastAccess', async () => {
    await seedBlob(HASH_A);
    await expect(seedBlob(HASH_A)).resolves.toBeUndefined();
    const rows = db.select().from(schema.mediaBlobs).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].hash).toBe(HASH_A);
    expect(rows[0].isCache).toBe(false);
  });
});

describe('addRef / removeRefs(引用增删)', () => {
  it('moves only the old physical ghost media ownership and remains safe to replay', async () => {
    await seedBlob(HASH_A);
    await seedBlob(HASH_B);
    await ledger.addRef({ hash: HASH_A, refKind: 'ghost-gallery', refId: 'helper', originKind: 'ghost', originId: 'helper' }, db);
    await ledger.addRef({ hash: HASH_B, refKind: 'ghost-grant', refId: 'helper', originKind: 'user' }, db);
    await seedSession('session-1', 'active');
    await ledger.addRef({ hash: HASH_B, refKind: 'message', refId: 'helper', originSessionId: 'session-1', originKind: 'tool', originId: 'helper' }, db);
    await ledger.relocateGhostMediaRefs('helper', '_ns__acme__helper', db);
    await ledger.relocateGhostMediaRefs('helper', '_ns__acme__helper', db);
    expect(await ledger.ghostCanRead(HASH_A, 'helper', db)).toBe(false);
    expect(await ledger.ghostCanRead(HASH_A, '_ns__acme__helper', db)).toBe(true);
    expect(await ledger.ghostCanRead(HASH_B, 'helper', db)).toBe(false);
    expect(await ledger.ghostCanRead(HASH_B, '_ns__acme__helper', db)).toBe(true);
    expect(await ledger.listGhostGallery('helper', db)).toHaveLength(0);
    expect(await ledger.listGhostGallery('_ns__acme__helper', db)).toHaveLength(1);
    const messageRef = (await db.select().from(schema.mediaRefs).all()).find((row) => row.refKind === 'message');
    expect(messageRef?.refId).toBe('helper');
  });

  it('未入账的指纹加引用被 FK 拒绝(先记 blob 后记 ref 的顺序由类型层保证)', async () => {
    await expect(
      ledger.addRef(
        { hash: HASH_A, refKind: 'message', refId: 'msg-1', originSessionId: 'sess-1' },
        db,
      ),
    ).rejects.toThrow();
  });

  it('允许 staged writer 预留稳定 id 以便提交回执丢失后精确补偿', async () => {
    await seedBlob(HASH_A);
    await expect(
      ledger.addRef(
        {
          id: 'staged-ref-id',
          hash: HASH_A,
          refKind: 'session-attachment',
          refId: 'session-a',
        },
        db,
      ),
    ).resolves.toBe('staged-ref-id');
    expect(db.select().from(schema.mediaRefs).all()).toEqual([
      expect.objectContaining({ id: 'staged-ref-id', refId: 'session-a' }),
    ]);
  });

  it('removeRefs 只删指定引用方名下的行,返回删除数', async () => {
    await seedBlob(HASH_A);
    await ledger.addRef(
      { hash: HASH_A, refKind: 'message', refId: 'msg-1', originSessionId: 'sess-1' },
      db,
    );
    await ledger.addRef({ hash: HASH_A, refKind: 'ghost-gallery', refId: 'art' }, db);
    await expect(ledger.removeRefs({ refKind: 'message', refId: 'msg-1' }, db)).resolves.toBe(1);
    const left = db.select().from(schema.mediaRefs).all();
    expect(left).toHaveLength(1);
    expect(left[0].refKind).toBe('ghost-gallery');
  });

  it('message ref 漏传 originSessionId 被代码级断言拒绝(否则永远无人回收)', async () => {
    await seedBlob(HASH_A);
    await expect(
      ledger.addRef({ hash: HASH_A, refKind: 'message', refId: 'msg-1' }, db),
    ).rejects.toThrow(/originSessionId/);
  });

  it('删除 blob 行时引用级联清空(回收器删文件后账面自洽)', async () => {
    await seedBlob(HASH_A);
    await ledger.addRef(
      { hash: HASH_A, refKind: 'message', refId: 'msg-1', originSessionId: 'sess-1' },
      db,
    );
    db.delete(schema.mediaBlobs).run();
    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
  });

  it('hasRef 可按 originKind 区分人工授权与工具自动授权', async () => {
    await seedBlob(HASH_A);
    await ledger.addRef(
      { hash: HASH_A, refKind: 'ghost-grant', refId: 'art', originKind: 'tool' },
      db,
    );

    await expect(
      ledger.hasRef({ hash: HASH_A, refKind: 'ghost-grant', refId: 'art' }, db),
    ).resolves.toBe(true);
    await expect(
      ledger.hasRef(
        {
          hash: HASH_A,
          refKind: 'ghost-grant',
          refId: 'art',
          originKind: 'user',
        },
        db,
      ),
    ).resolves.toBe(false);
    await expect(
      ledger.hasRef(
        {
          hash: HASH_A,
          refKind: 'ghost-grant',
          refId: 'art',
          originKind: 'tool',
        },
        db,
      ),
    ).resolves.toBe(true);

    await ledger.addRef(
      { hash: HASH_A, refKind: 'ghost-grant', refId: 'art', originKind: 'user' },
      db,
    );
    await expect(
      ledger.hasRef(
        {
          hash: HASH_A,
          refKind: 'ghost-grant',
          refId: 'art',
          originKind: 'user',
        },
        db,
      ),
    ).resolves.toBe(true);
  });

  it('hasGhostToolGrant 兼容旧 ghost-grant/tool，但不把 user provenance 当工具交接', async () => {
    await seedBlob(HASH_A);
    await expect(ledger.hasGhostToolGrant({ hash: HASH_A, ghostId: 'art' }, db)).resolves.toBe(
      false,
    );

    await ledger.addRef(
      { hash: HASH_A, refKind: 'ghost-grant', refId: 'art', originKind: 'user' },
      db,
    );
    await expect(ledger.hasGhostToolGrant({ hash: HASH_A, ghostId: 'art' }, db)).resolves.toBe(
      false,
    );

    await ledger.addRef(
      { hash: HASH_A, refKind: 'ghost-grant', refId: 'art', originKind: 'tool' },
      db,
    );
    await expect(ledger.hasGhostToolGrant({ hash: HASH_A, ghostId: 'art' }, db)).resolves.toBe(
      true,
    );

    await seedBlob(HASH_B);
    await ledger.addRef(
      { hash: HASH_B, refKind: 'ghost-tool-grant', refId: 'art', originKind: 'tool' },
      db,
    );
    await expect(ledger.hasGhostToolGrant({ hash: HASH_B, ghostId: 'art' }, db)).resolves.toBe(
      true,
    );
  });

  it('新版工具交接可取件，但旧版 ghost-grant shortcut 看不到它(回退 fail closed)', async () => {
    await seedBlob(HASH_A);
    await ledger.addRef(
      { hash: HASH_A, refKind: 'ghost-tool-grant', refId: 'art', originKind: 'tool' },
      db,
    );

    await expect(ledger.ghostCanRead(HASH_A, 'art', db)).resolves.toBe(true);
    await expect(
      ledger.hasRef({ hash: HASH_A, refKind: 'ghost-grant', refId: 'art' }, db),
    ).resolves.toBe(false);
    await expect(
      ledger.hasRef({ hash: HASH_A, refKind: 'ghost-tool-grant', refId: 'art' }, db),
    ).resolves.toBe(true);
  });
});

describe('removeRefsExceptHash(替换型引用清理:个人头像换图)', () => {
  it('只删同引用方名下、指纹不等于 keepHash 的行;别的引用方不受牵连', async () => {
    await seedBlob(HASH_A);
    await seedBlob(HASH_B);
    await ledger.addRef(
      { hash: HASH_A, refKind: 'profile-avatar', refId: 'user-1', originKind: 'user' },
      db,
    );
    await ledger.addRef(
      { hash: HASH_B, refKind: 'profile-avatar', refId: 'user-1', originKind: 'user' },
      db,
    );
    await ledger.addRef({ hash: HASH_A, refKind: 'ghost-gallery', refId: 'art' }, db);
    await ledger.addRef(
      { hash: HASH_A, refKind: 'profile-avatar', refId: 'user-2', originKind: 'user' },
      db,
    );

    await expect(
      ledger.removeRefsExceptHash(
        { refKind: 'profile-avatar', refId: 'user-1', keepHash: HASH_B },
        db,
      ),
    ).resolves.toBe(1);

    const left = db.select().from(schema.mediaRefs).all();
    expect(left).toHaveLength(3);
    const mine = left.filter((r) => r.refKind === 'profile-avatar' && r.refId === 'user-1');
    expect(mine).toHaveLength(1);
    expect(mine[0].hash).toBe(HASH_B);
  });

  it('同指纹重复保存(去重命中)时不删 keepHash 的任何行', async () => {
    await seedBlob(HASH_A);
    await ledger.addRef(
      { hash: HASH_A, refKind: 'profile-avatar', refId: 'user-1', originKind: 'user' },
      db,
    );
    await ledger.addRef(
      { hash: HASH_A, refKind: 'profile-avatar', refId: 'user-1', originKind: 'user' },
      db,
    );
    await expect(
      ledger.removeRefsExceptHash(
        { refKind: 'profile-avatar', refId: 'user-1', keepHash: HASH_A },
        db,
      ),
    ).resolves.toBe(0);
    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(2);
  });
});

describe('removeSessionRefs(会话删除钩子)', () => {
  it('删附件/导入/本会话出生的消息引用;画廊与引渡引用不陪葬;别的会话不受牵连', async () => {
    await seedBlob(HASH_A);
    await seedBlob(HASH_B);
    await ledger.addRef({ hash: HASH_A, refKind: 'session-attachment', refId: 'sess-1' }, db);
    await ledger.addRef(
      {
        hash: HASH_A,
        refKind: 'session-attachment',
        refId: 'ios-simulator:legacy-capture',
        originSessionId: 'sess-1',
      },
      db,
    );
    await ledger.addRef({ hash: HASH_A, refKind: 'import', refId: 'sess-1' }, db);
    await ledger.addRef(
      {
        hash: HASH_A,
        refKind: 'message',
        refId: 'msg-1',
        originSessionId: 'sess-1',
        originKind: 'tool',
      },
      db,
    );
    await ledger.addRef(
      { hash: HASH_A, refKind: 'ghost-gallery', refId: 'art', originSessionId: 'sess-1' },
      db,
    );
    await ledger.addRef(
      {
        hash: HASH_A,
        refKind: 'ghost-grant',
        refId: 'art',
        originKind: 'user',
        originSessionId: 'sess-1',
      },
      db,
    );
    await ledger.addRef({ hash: HASH_B, refKind: 'session-attachment', refId: 'sess-2' }, db);
    await ledger.addRef(
      { hash: HASH_B, refKind: 'message', refId: 'msg-9', originSessionId: 'sess-2' },
      db,
    );

    await expect(ledger.removeSessionRefs('sess-1', db)).resolves.toBe(4);

    const left = db.select().from(schema.mediaRefs).all();
    expect(left.map((r) => r.refKind).sort()).toEqual([
      'ghost-gallery',
      'ghost-grant',
      'message',
      'session-attachment',
    ]);
    expect(
      left.filter((r) => r.refKind === 'session-attachment').every((r) => r.refId === 'sess-2'),
    ).toBe(true);
  });

  it('无引用可删时返回 0,不炸', async () => {
    await expect(ledger.removeSessionRefs('nobody', db)).resolves.toBe(0);
  });
});

describe('removeSessionRefsIfDeleted(软删墓碑原子门禁)', () => {
  it('只在任务仍为 deleted 时删除会话引用并保留持久引用', async () => {
    await seedSession('sess-1', 'deleted');
    await seedBlob(HASH_A);
    await ledger.addRef({ hash: HASH_A, refKind: 'session-attachment', refId: 'sess-1' }, db);
    await ledger.addRef(
      {
        hash: HASH_A,
        refKind: 'session-attachment',
        refId: 'ios-simulator:legacy-recording',
        originSessionId: 'sess-1',
      },
      db,
    );
    await ledger.addRef({ hash: HASH_A, refKind: 'import', refId: 'sess-1' }, db);
    await ledger.addRef(
      {
        hash: HASH_A,
        refKind: 'message',
        refId: 'msg-1',
        originSessionId: 'sess-1',
      },
      db,
    );
    await ledger.addRef(
      {
        hash: HASH_A,
        refKind: 'ghost-gallery',
        refId: 'art-1',
        originSessionId: 'sess-1',
      },
      db,
    );

    await expect(ledger.removeSessionRefsIfDeleted('sess-1', db)).resolves.toBe(4);
    expect(db.select().from(schema.mediaRefs).all()).toMatchObject([
      { refKind: 'ghost-gallery', refId: 'art-1' },
    ]);
  });

  it.each(['active', 'archived', 'missing'] as const)(
    'does not delete refs when the final task state is %s',
    async (status) => {
      if (status !== 'missing') {
        await seedSession('sess-1', status);
      }
      await seedBlob(HASH_A);
      await ledger.addRef({ hash: HASH_A, refKind: 'session-attachment', refId: 'sess-1' }, db);

      await expect(ledger.removeSessionRefsIfDeleted('sess-1', db)).resolves.toBe(0);
      expect(db.select().from(schema.mediaRefs).all()).toHaveLength(1);
    },
  );
});

describe('reconcileSessionMediaRefsForDeletedSessions(持久重试)', () => {
  it('only retries deleted tasks and remains idempotent', async () => {
    await seedSession('deleted-1', 'deleted');
    await seedSession('archived-1', 'archived');
    await seedBlob(HASH_A);
    await ledger.addRef({ hash: HASH_A, refKind: 'session-attachment', refId: 'deleted-1' }, db);
    await ledger.addRef({ hash: HASH_A, refKind: 'session-attachment', refId: 'archived-1' }, db);

    await expect(
      sessionCleanup.reconcileSessionMediaRefsForDeletedSessions({
        db,
        isOwnerCurrent: () => true,
        withSessionLock: async (_sessionId, task) => task(),
      }),
    ).resolves.toMatchObject({ scanned: 1, removed: 1, failed: 0 });
    await expect(
      sessionCleanup.reconcileSessionMediaRefsForDeletedSessions({
        db,
        isOwnerCurrent: () => true,
        withSessionLock: async (_sessionId, task) => task(),
      }),
    ).resolves.toMatchObject({ scanned: 1, removed: 0, failed: 0 });
    expect(db.select().from(schema.mediaRefs).all()).toMatchObject([{ refId: 'archived-1' }]);
  });

  it('continues after one task fails and stops when the captured owner changes', async () => {
    await seedSession('deleted-a', 'deleted');
    await seedSession('deleted-b', 'deleted');
    const removeRefsIfDeleted = vi.fn(async (sessionId: string) => {
      if (sessionId === 'deleted-a') throw new Error('busy');
      return 2;
    });

    await expect(
      sessionCleanup.reconcileSessionMediaRefsForDeletedSessions({
        db,
        isOwnerCurrent: () => true,
        withSessionLock: async (_sessionId, task) => task(),
        removeRefsIfDeleted,
      }),
    ).resolves.toMatchObject({ scanned: 2, removed: 2, failed: 1, ownerChanged: false });

    let ownerChecks = 0;
    await expect(
      sessionCleanup.reconcileSessionMediaRefsForDeletedSessions({
        db,
        isOwnerCurrent: () => ++ownerChecks === 1,
        withSessionLock: async (_sessionId, task) => task(),
        removeRefsIfDeleted,
      }),
    ).resolves.toMatchObject({ scanned: 0, removed: 0, ownerChanged: true });
  });

  it('rechecks a deleted tombstone under the task lock before cancelling runtime', async () => {
    await seedSession('restored-before-lock', 'deleted');
    await seedBlob(HASH_A);
    await ledger.addRef(
      {
        hash: HASH_A,
        refKind: 'session-attachment',
        refId: 'restored-before-lock',
      },
      db,
    );

    await expect(
      sessionCleanup.reconcileSessionMediaRefsForDeletedSessions({
        db,
        isOwnerCurrent: () => true,
        withSessionLock: async (sessionId, task) => {
          await db
            .update(schema.sessions)
            .set({ status: 'active' })
            .where(eq(schema.sessions.id, sessionId))
            .run();
          return task();
        },
      }),
    ).resolves.toMatchObject({ scanned: 1, removed: 0, failed: 0 });

    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(1);
  });
});

describe('ghostCanRead(供图归属校验)', () => {
  it('出生自本意识 → 放行', async () => {
    await seedBlob(HASH_A);
    await ledger.addRef(
      {
        hash: HASH_A,
        refKind: 'message',
        refId: 'msg-1',
        originSessionId: 'sess-1',
        originKind: 'ghost',
        originId: 'art',
      },
      db,
    );
    await expect(ledger.ghostCanRead(HASH_A, 'art', db)).resolves.toBe(true);
  });

  it('挂在本意识画廊 → 放行(即使出生自别处)', async () => {
    await seedBlob(HASH_A);
    await ledger.addRef({ hash: HASH_A, refKind: 'ghost-gallery', refId: 'art' }, db);
    await expect(ledger.ghostCanRead(HASH_A, 'art', db)).resolves.toBe(true);
  });

  it('用户显式引渡(ghost-grant)→ 放行本意识,别的意识仍拒', async () => {
    await seedBlob(HASH_A);
    await ledger.addRef(
      { hash: HASH_A, refKind: 'ghost-grant', refId: 'art', originKind: 'user' },
      db,
    );
    await expect(ledger.ghostCanRead(HASH_A, 'art', db)).resolves.toBe(true);
    await expect(ledger.ghostCanRead(HASH_A, 'other-ghost', db)).resolves.toBe(false);
  });

  it('Host 工具代办交接(ghost-tool-grant)→ 放行本意识,但不是人工授权', async () => {
    await seedBlob(HASH_A);
    await ledger.addRef(
      { hash: HASH_A, refKind: 'ghost-tool-grant', refId: 'art', originKind: 'tool' },
      db,
    );
    await expect(ledger.ghostCanRead(HASH_A, 'art', db)).resolves.toBe(true);
    await expect(ledger.ghostCanRead(HASH_A, 'other-ghost', db)).resolves.toBe(false);
    await expect(
      ledger.hasRef(
        {
          hash: HASH_A,
          refKind: 'ghost-grant',
          refId: 'art',
          originKind: 'user',
        },
        db,
      ),
    ).resolves.toBe(false);
  });

  it('本意识寄存(ghost-deposit)→ 放行本意识,别的意识仍拒(#784)', async () => {
    await seedBlob(HASH_A);
    await ledger.addRef(
      { hash: HASH_A, refKind: 'ghost-deposit', refId: 'art', originKind: 'user' },
      db,
    );
    await expect(ledger.ghostCanRead(HASH_A, 'art', db)).resolves.toBe(true);
    await expect(ledger.ghostCanRead(HASH_A, 'other-ghost', db)).resolves.toBe(false);
  });

  it('别的意识 / 未知指纹一律拒(不区分不存在与不属于你)', async () => {
    await seedBlob(HASH_A);
    await ledger.addRef(
      {
        hash: HASH_A,
        refKind: 'message',
        refId: 'msg-1',
        originSessionId: 'sess-1',
        originKind: 'ghost',
        originId: 'art',
      },
      db,
    );
    await expect(ledger.ghostCanRead(HASH_A, 'other-ghost', db)).resolves.toBe(false);
    await expect(ledger.ghostCanRead(HASH_B, 'art', db)).resolves.toBe(false);
  });

  it('用户/工具出生的媒体不因 originId 撞名意识 id 而放行', async () => {
    await seedBlob(HASH_A);
    await ledger.addRef(
      {
        hash: HASH_A,
        refKind: 'message',
        refId: 'msg-1',
        originSessionId: 'sess-1',
        originKind: 'tool',
        originId: 'art',
      },
      db,
    );
    await expect(ledger.ghostCanRead(HASH_A, 'art', db)).resolves.toBe(false);
  });
});

describe('getBlobInfo(指纹 → 落盘元数据)', () => {
  it('已入账返回 ext/mime/bytes,未入账返回 null', async () => {
    await seedBlob(HASH_A);
    await expect(ledger.getBlobInfo(HASH_A, db)).resolves.toEqual({
      ext: '.png',
      mimeType: 'image/png',
      bytes: 8,
    });
    await expect(ledger.getBlobInfo(HASH_B, db)).resolves.toBeNull();
  });
});

describe('listGhostGallery(画廊清单:重启回放数据源)', () => {
  async function hangAt(hash: string, ghostId: string, at: number, label?: string): Promise<void> {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    try {
      await ledger.addRef(
        { hash, refKind: 'ghost-gallery', refId: ghostId, ...(label ? { label } : {}) },
        db,
      );
    } finally {
      vi.useRealTimers();
    }
  }

  it('新在前排序,label 透传,无 label 为 null', async () => {
    await seedBlob(HASH_A);
    await seedBlob(HASH_B);
    await hangAt(HASH_A, 'art', 1_000, '第一张');
    await hangAt(HASH_B, 'art', 2_000);
    const items = await ledger.listGhostGallery('art', db);
    expect(items.map((i) => i.hash)).toEqual([HASH_B, HASH_A]);
    expect(items[0].label).toBeNull();
    expect(items[1].label).toBe('第一张');
    expect(items[1].ext).toBe('.png');
  });

  it('只含本意识的 gallery 引用:别的意识画廊、非 gallery 引用都不进清单', async () => {
    await seedBlob(HASH_A);
    await seedBlob(HASH_B);
    await ledger.addRef({ hash: HASH_A, refKind: 'ghost-gallery', refId: 'other-ghost' }, db);
    await ledger.addRef(
      {
        hash: HASH_B,
        refKind: 'message',
        refId: 'msg-1',
        originSessionId: 'sess-1',
        originKind: 'ghost',
        originId: 'art',
      },
      db,
    );
    await expect(ledger.listGhostGallery('art', db)).resolves.toEqual([]);
  });

  it('limit 截断且保留最新的一批', async () => {
    await seedBlob(HASH_A);
    await hangAt(HASH_A, 'art', 1_000, '旧');
    await hangAt(HASH_A, 'art', 2_000, '新');
    const items = await ledger.listGhostGallery('art', db, 1);
    expect(items).toHaveLength(1);
    expect(items[0].label).toBe('新');
  });
});

describe('寄存计量与释放(ghostDepositUsageBytes / removeGhostDepositRef,#784)', () => {
  async function deposit(hash: string, ghostId: string, bytes: number): Promise<void> {
    await ledger.recordBlob({ hash, ext: '.png', mimeType: 'image/png', bytes }, db);
    await ledger.addRef({ hash, refKind: 'ghost-deposit', refId: ghostId, originKind: 'user' }, db);
  }

  it('按意识累加寄存字节,别的意识与别的 refKind 都不计入', async () => {
    await deposit(HASH_A, 'art', 100);
    await deposit(HASH_B, 'art', 250);
    const HASH_C = 'c'.repeat(64);
    await deposit(HASH_C, 'other-ghost', 999);
    const HASH_D = 'd'.repeat(64);
    await ledger.recordBlob({ hash: HASH_D, ext: '.png', mimeType: 'image/png', bytes: 500 }, db);
    await ledger.addRef({ hash: HASH_D, refKind: 'ghost-gallery', refId: 'art' }, db);

    await expect(ledger.ghostDepositUsageBytes('art', db)).resolves.toBe(350);
    await expect(ledger.ghostDepositUsageBytes('other-ghost', db)).resolves.toBe(999);
    await expect(ledger.ghostDepositUsageBytes('nobody', db)).resolves.toBe(0);
  });

  it('同指纹重复入账只算一份(内容寻址下磁盘也只占一份)', async () => {
    await deposit(HASH_A, 'art', 100);
    await ledger.addRef({ hash: HASH_A, refKind: 'ghost-deposit', refId: 'art' }, db);
    await expect(ledger.ghostDepositUsageBytes('art', db)).resolves.toBe(100);
  });

  it('撤回只删本意识的寄存引用:画廊/消息/别人的引用一概不动', async () => {
    await deposit(HASH_A, 'art', 100);
    await ledger.addRef({ hash: HASH_A, refKind: 'ghost-gallery', refId: 'art' }, db);
    await ledger.addRef({ hash: HASH_A, refKind: 'ghost-deposit', refId: 'other-ghost' }, db);
    await ledger.addRef(
      { hash: HASH_A, refKind: 'message', refId: 'msg-1', originSessionId: 'sess-1' },
      db,
    );

    await expect(ledger.removeGhostDepositRef({ hash: HASH_A, ghostId: 'art' }, db)).resolves.toBe(
      true,
    );
    await expect(ledger.ghostDepositUsageBytes('art', db)).resolves.toBe(0);
    await expect(ledger.ghostDepositUsageBytes('other-ghost', db)).resolves.toBe(100);
    const kinds = db
      .select()
      .from(schema.mediaRefs)
      .all()
      .map((r) => `${r.refKind}:${r.refId}`);
    expect(kinds.sort()).toEqual([
      'ghost-deposit:other-ghost',
      'ghost-gallery:art',
      'message:msg-1',
    ]);
    await expect(ledger.getBlobInfo(HASH_A, db)).resolves.toMatchObject({ bytes: 100 });
  });

  it('撤回不存在的寄存引用 → false(幂等,不报错)', async () => {
    await seedBlob(HASH_A);
    await expect(ledger.removeGhostDepositRef({ hash: HASH_A, ghostId: 'art' }, db)).resolves.toBe(
      false,
    );
  });

  it('卸载意识时按 refKind 清空自己的寄存物(removeRefs 口)', async () => {
    await deposit(HASH_A, 'art', 100);
    await deposit(HASH_B, 'art', 250);
    await ledger.addRef({ hash: HASH_A, refKind: 'ghost-gallery', refId: 'art' }, db);
    const removed = await ledger.removeRefs({ refKind: 'ghost-deposit', refId: 'art' }, db);
    expect(removed).toBe(2);
    await expect(ledger.ghostDepositUsageBytes('art', db)).resolves.toBe(0);
    await expect(ledger.listGhostGallery('art', db)).resolves.toHaveLength(1);
  });

  it('删会话不碰寄存物(画布上的图不因删会话变得不能改)', async () => {
    await deposit(HASH_A, 'art', 100);
    await ledger.addRef(
      { hash: HASH_A, refKind: 'message', refId: 'msg-1', originSessionId: 'sess-1' },
      db,
    );
    await ledger.removeSessionRefs('sess-1', db);
    await expect(ledger.ghostDepositUsageBytes('art', db)).resolves.toBe(100);
    await expect(ledger.ghostCanRead(HASH_A, 'art', db)).resolves.toBe(true);
  });
});

describe('touchBlob(惰性刷新,读路径永不被拖垮)', () => {
  it('正常刷新 lastAccessAt', async () => {
    await seedBlob(HASH_A);
    const before = db.select().from(schema.mediaBlobs).all()[0].lastAccessAt;
    vi.useFakeTimers();
    vi.setSystemTime(before + 60_000);
    await ledger.touchBlob(HASH_A, db);
    vi.useRealTimers();
    const after = db.select().from(schema.mediaBlobs).all()[0].lastAccessAt;
    expect(after).toBe(before + 60_000);
  });

  it('账本抛错时静默(不影响媒体读取)', async () => {
    const broken = {
      update: () => {
        throw new Error('db down');
      },
    } as unknown as LedgerDb;
    await expect(ledger.touchBlob(HASH_A, broken)).resolves.toBeUndefined();
  });
});

describe('addRef on worker-backed drizzle proxy', () => {
  it('waits for asynchronous insert completion before resolving', async () => {
    const raw = freshRawDb();
    const insertStarted = Promise.withResolvers<void>();
    const releaseInsert = Promise.withResolvers<void>();
    const proxyDb = createAsyncProxyLedgerDb(raw, async (op, sqlText, _params, execute) => {
      if (op === 'run' && sqlText.includes('insert into "media_refs"')) {
        insertStarted.resolve();
        await releaseInsert.promise;
      }
      return execute();
    });
    try {
      await ledger.recordBlob({ hash: HASH_A, ext: '.png', mimeType: 'image/png', bytes: 8 }, proxyDb);
      let settled = false;
      const pending = ledger.addRef(
        { id: 'async-ref-1', hash: HASH_A, refKind: 'session-attachment', refId: 'sess-async' },
        proxyDb,
      ).then((id) => {
        settled = true;
        return id;
      });
      await insertStarted.promise;
      await drainAsyncTurn();
      expect(settled).toBe(false);
      expect(raw.prepare('select id from media_refs').all()).toEqual([]);

      releaseInsert.resolve();
      await expect(pending).resolves.toBe('async-ref-1');
      expect(raw.prepare('select id, ref_id from media_refs').all()).toEqual([
        { id: 'async-ref-1', ref_id: 'sess-async' },
      ]);
    } finally {
      releaseInsert.resolve();
      raw.close();
    }
  });

  it('propagates asynchronous FK and transport rejections without unhandled rejections', async () => {
    const raw = freshRawDb();
    let failInsert = false;
    const proxyDb = createAsyncProxyLedgerDb(raw, async (op, sqlText, _params, execute) => {
      if (failInsert && op === 'run' && sqlText.includes('insert into "media_refs"')) {
        throw new Error('worker transport failed');
      }
      return execute();
    });
    try {
      const unhandled = await captureUnhandledRejections(async () => {
        await expect(
          ledger.addRef({ hash: HASH_A, refKind: 'session-attachment', refId: 'sess-fk' }, proxyDb),
        ).rejects.toThrow();

        await ledger.recordBlob({ hash: HASH_A, ext: '.png', mimeType: 'image/png', bytes: 8 }, proxyDb);
        failInsert = true;
        await expect(
          ledger.addRef({ hash: HASH_A, refKind: 'session-attachment', refId: 'sess-err' }, proxyDb),
        ).rejects.toThrow('worker transport failed');
      });
      expect(unhandled).toEqual([]);
      expect(raw.prepare('select id from media_refs').all()).toEqual([]);
    } finally {
      raw.close();
    }
  });
});

describe('commitSessionAttachmentBlobSync on synchronous database handle', () => {
  it('pins cache blobs, deduplicates refs, rejects missing/mismatched blobs, and rolls back atomically', () => {
    const raw = freshRawDb();
    try {
      expect(
        ledger.commitSessionAttachmentBlobSync(
          { hash: HASH_A, ext: '.png', sessionId: 'sess-sync', originKind: 'user' },
          raw,
        ),
      ).toBe(false);

      raw.prepare(
        'insert into media_blobs (hash, ext, mime_type, bytes, is_cache, created_at, last_access_at) values (?, ?, ?, ?, ?, ?, ?)',
      ).run(HASH_A, '.png', 'image/png', 8, 1, 1, 1);

      expect(
        ledger.commitSessionAttachmentBlobSync(
          { hash: HASH_A, ext: '.jpg', sessionId: 'sess-sync', originKind: 'user' },
          raw,
        ),
      ).toBe(false);

      expect(() =>
        raw.transaction(() => {
          expect(
            ledger.commitSessionAttachmentBlobSync(
              { hash: HASH_A, ext: '.png', sessionId: 'sess-sync', originKind: 'tool' },
              raw,
            ),
          ).toBe(true);
          throw new Error('abort transaction');
        })(),
      ).toThrow('abort transaction');
      expect(raw.prepare('select is_cache from media_blobs where hash = ?').get(HASH_A)).toEqual({ is_cache: 1 });
      expect(raw.prepare('select id from media_refs').all()).toEqual([]);

      raw.transaction(() => {
        expect(
          ledger.commitSessionAttachmentBlobSync(
            { hash: HASH_A, ext: '.png', sessionId: 'sess-sync', originKind: 'tool' },
            raw,
          ),
        ).toBe(true);
        expect(
          ledger.commitSessionAttachmentBlobSync(
            { hash: HASH_A, ext: '.png', sessionId: 'sess-sync', originKind: 'tool' },
            raw,
          ),
        ).toBe(true);
      })();
      expect(raw.prepare('select is_cache from media_blobs where hash = ?').get(HASH_A)).toEqual({ is_cache: 0 });
      expect(raw.prepare('select hash, ref_kind, ref_id, origin_session_id, origin_kind from media_refs').all()).toEqual([
        {
          hash: HASH_A,
          ref_kind: 'session-attachment',
          ref_id: 'sess-sync',
          origin_session_id: 'sess-sync',
          origin_kind: 'tool',
        },
      ]);
    } finally {
      raw.close();
    }
  });
});
