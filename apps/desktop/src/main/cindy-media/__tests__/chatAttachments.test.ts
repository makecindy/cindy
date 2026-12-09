import { useIsolatedOutboxRoot } from './isolatedOutboxRoot.js';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { LedgerDb } from '../ledger';

let tmpUserData = '';

vi.mock('electron', () => ({
  app: { getPath: () => tmpUserData },
}));

const schema = await import('../../localDb/schema');
const chatAttachments = await import('../chatAttachments');
const recycler = await import('../recycler');
const blobStore = await import('../blobStore.desktop');

const MIGRATION_0070 = path.resolve(__dirname, '../../../../drizzle/0070_woozy_harpoon.sql');
const { default: migration0071 } = (await import('../../../../drizzle/scripts/0071_bright_ultron')) as {
  default: { run: (db: Database.Database) => void };
};

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42]);
const PNG_HASH = createHash('sha256').update(PNG_BYTES).digest('hex');
const PNG_URL = `cindy-media://blobs/${PNG_HASH}.png`;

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

beforeAll(() => {
  tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-attachments-test-'));
});

afterAll(() => {
  fs.rmSync(tmpUserData, { recursive: true, force: true });
});

beforeEach(() => {
  useIsolatedOutboxRoot(tmpUserData);
  db = freshDb();
});

describe('ingestChatImageBuffer(粘贴草稿入仓)', () => {
  it('写 blob + 账本行,不挂任何引用(无引用 = 回收候选 = 草稿语义)', async () => {
    const result = await chatAttachments.ingestChatImageBuffer(
      { buffer: PNG_BYTES, mimeType: 'image/png' },
      db,
    );
    expect(result.url).toBe(PNG_URL);
    expect(result.filename).toBe(`${PNG_HASH}.png`);
    expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(1);
    expect(db.select().from(schema.mediaBlobs).all()[0].isCache).toBe(false);
    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
  });
});

describe('ingestChatImageFromPath(拖拽文件入仓)', () => {
  it('按原始文件名扩展名判 mime,读盘入仓', async () => {
    const src = path.join(tmpUserData, 'dragged.PNG');
    fs.writeFileSync(src, PNG_BYTES);
    const result = await chatAttachments.ingestChatImageFromPath(
      { sourcePath: src, originalName: 'dragged.PNG' },
      db,
    );
    expect(result.url).toBe(PNG_URL);
  });

  it('图片白名单外扩展名整体拒(非媒体不进字节仓,规则 25 边界)', async () => {
    const src = path.join(tmpUserData, 'doc.pdf');
    fs.writeFileSync(src, Buffer.from('%PDF-fake'));
    await expect(
      chatAttachments.ingestChatImageFromPath({ sourcePath: src, originalName: 'doc.pdf' }, db),
    ).rejects.toThrow(/unsupported image extension/);
    expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(0);
  });
});

describe('collectCindyMediaUrls(消息结构收集)', () => {
  it('穿透嵌套结构与二次 JSON 编码(persistedContent 场景),去重', () => {
    const msg = {
      type: 'user',
      content: [
        { type: 'text', text: `看图 ${PNG_URL}` },
        { type: 'image', path: PNG_URL, mimeType: 'image/png' },
      ],
      persistedContent: JSON.stringify({ images: [{ url: PNG_URL }] }),
    };
    expect(chatAttachments.collectCindyMediaUrls(msg)).toEqual([PNG_URL]);
  });

  it('无 blob 地址 / 不可序列化输入返回空数组', () => {
    expect(chatAttachments.collectCindyMediaUrls({ text: 'xdt-image://s/f.png' })).toEqual([]);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(chatAttachments.collectCindyMediaUrls(cyclic)).toEqual([]);
  });
});

describe('commitChatImageUrls(发送时挂引用)', () => {
  it('挂 session-attachment 引用(含出生信息);重复提交幂等跳过', async () => {
    await chatAttachments.ingestChatImageBuffer({ buffer: PNG_BYTES, mimeType: 'image/png' }, db);
    const first = await chatAttachments.commitChatImageUrls(
      { sessionId: 'sess-1', urls: [PNG_URL] },
      db,
    );
    expect(first).toEqual({ committed: 1, skipped: 0, failed: 0 });
    const refs = db.select().from(schema.mediaRefs).all();
    expect(refs).toHaveLength(1);
    expect(refs[0].refKind).toBe('session-attachment');
    expect(refs[0].refId).toBe('sess-1');
    expect(refs[0].originSessionId).toBe('sess-1');

    const again = await chatAttachments.commitChatImageUrls(
      { sessionId: 'sess-1', urls: [PNG_URL] },
      db,
    );
    expect(again).toEqual({ committed: 0, skipped: 1, failed: 0 });
    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(1);

    const other = await chatAttachments.commitChatImageUrls(
      { sessionId: 'sess-2', urls: [PNG_URL] },
      db,
    );
    expect(other.committed).toBe(1);
    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(2);
  });

  it('形状不合法的 URL 跳过不炸', async () => {
    const result = await chatAttachments.commitChatImageUrls(
      { sessionId: 'sess-1', urls: ['cindy-media://blobs/not-a-hash.png', 'xdt-image://s/f.png'] },
      db,
    );
    expect(result).toEqual({ committed: 0, skipped: 2, failed: 0 });
  });

  it('commitMessageMediaRefs:role 映射 originKind(user→user,其余→tool);无 URL 零 DB 访问', async () => {
    await chatAttachments.ingestChatImageBuffer({ buffer: PNG_BYTES, mimeType: 'image/png' }, db);
    const toolResult = await chatAttachments.commitMessageMediaRefs(
      { sessionId: 'sess-1', role: 'assistant', content: `{"xdt_image_url":"${PNG_URL}"}` },
      db,
    );
    expect(toolResult).toEqual({ committed: 1, skipped: 0, failed: 0 });
    expect(db.select().from(schema.mediaRefs).all()[0].originKind).toBe('tool');
    const userResult = await chatAttachments.commitMessageMediaRefs(
      { sessionId: 'sess-1', role: 'user', content: `text ${PNG_URL}` },
      db,
    );
    expect(userResult).toEqual({ committed: 0, skipped: 1, failed: 0 });
    await chatAttachments.commitMessageMediaRefs(
      { sessionId: 'sess-2', role: 'user', content: `text ${PNG_URL}` },
      db,
    );
    const sess2 = db.select().from(schema.mediaRefs).all().filter((r) => r.refId === 'sess-2');
    expect(sess2[0].originKind).toBe('user');
    await expect(
      chatAttachments.commitMessageMediaRefs({ sessionId: 'sess-1', role: 'user', content: 'plain' }, db),
    ).resolves.toBeNull();
  });

  it('非 cache 粘性降级:cache 入仓的 blob 被消息引用后 isCache 归 false(review P1)', async () => {
    const { integrationCachePut } = await import('../integrationCache');
    await integrationCachePut(
      { cacheKey: 'jira:att-1', integration: 'jira', buffer: PNG_BYTES, mimeType: 'image/png' },
      db,
    );
    expect(db.select().from(schema.mediaBlobs).all()[0].isCache).toBe(true);

    const result = await chatAttachments.commitChatImageUrls(
      { sessionId: 'sess-1', urls: [PNG_URL], originKind: 'tool' },
      db,
    );
    expect(result.committed).toBe(1);
    expect(db.select().from(schema.mediaBlobs).all()[0].isCache).toBe(false);

    db.update(schema.mediaBlobs).set({ isCache: true }).run();
    const again = await chatAttachments.commitChatImageUrls(
      { sessionId: 'sess-1', urls: [PNG_URL], originKind: 'tool' },
      db,
    );
    expect(again).toEqual({ committed: 0, skipped: 1, failed: 0 });
    expect(db.select().from(schema.mediaBlobs).all()[0].isCache).toBe(false);
  });

  it('per-URL 故障隔离:本机无账的外来 blob 地址不连坐同消息真实附件(review P1)', async () => {
    await chatAttachments.ingestChatImageBuffer({ buffer: PNG_BYTES, mimeType: 'image/png' }, db);
    const foreignUrl = `cindy-media://blobs/${'f'.repeat(64)}.png`;
    const result = await chatAttachments.commitChatImageUrls(
      { sessionId: 'sess-1', urls: [foreignUrl, PNG_URL] },
      db,
    );
    expect(result).toEqual({ committed: 1, skipped: 0, failed: 1 });
    const refs = db.select().from(schema.mediaRefs).all();
    expect(refs).toHaveLength(1);
    expect(refs[0].hash).toBe(PNG_HASH);
  });
});

it('reimporting a sent image as a draft keeps the original session reference through cleanup', async () => {
  const systemNow = Date.now;
  const now = vi.spyOn(Date, 'now');
  const start = Date.now();
  try {
    now.mockReturnValue(start);
    const sent = await chatAttachments.ingestChatImageBuffer({ buffer: PNG_BYTES, mimeType: 'image/png' }, db);
    await chatAttachments.commitMessageMediaRefs({ sessionId: 'sent', role: 'user', content: sent.url }, db);
    const refs = db.select().from(schema.mediaRefs).all();
    expect(refs).toHaveLength(1);
    const draft = { buffer: PNG_BYTES, mimeType: 'image/png', sessionId: 'other', lifecycle: 'draft' } as const;
    expect(await chatAttachments.ingestChatImageBuffer(draft, db)).toEqual(sent);
    const orphan = await chatAttachments.ingestChatImageBuffer({ ...draft, buffer: Buffer.concat([PNG_BYTES, Buffer.of(9)]) }, db);
    const orphanHash = blobStore.parseBlobUrl(orphan.url)!.hash;
    expect((await recycler.scanZeroRef({ live: new Set() }, db)).hashes).toEqual([]);
    const graceMs = 72 * 60 * 60 * 1000;
    for (const age of [graceMs - 1, graceMs]) {
      now.mockReturnValue(start + age);
      expect((await recycler.scanZeroRef({ live: new Set() }, db)).hashes).toEqual([]);
      now.mockImplementation(systemNow).mockReturnValueOnce(start + age);
      expect((await recycler.deleteZeroRefBlobs({ hashes: [orphanHash], live: new Set() }, db)).deleted).toBe(0);
    }
    now.mockReturnValue(start + graceMs + 1);
    expect((await recycler.scanZeroRef({ live: new Set([orphanHash]) }, db)).hashes).toEqual([]);
    expect((await recycler.scanZeroRef({ live: new Set() }, db)).hashes).toEqual([orphanHash]);
    now.mockImplementation(systemNow).mockReturnValueOnce(start + graceMs + 1);
    const cleaned = await recycler.deleteZeroRefBlobs({ hashes: [PNG_HASH, orphanHash], live: new Set() }, db);
    expect(cleaned).toMatchObject({ deleted: 1, skipped: 1 });
    expect(db.select().from(schema.mediaRefs).all()).toEqual(refs);
    expect(fs.readFileSync(blobStore.resolveSafe(sent.url).absPath)).toEqual(PNG_BYTES);
    expect(fs.existsSync(blobStore.resolveSafe(orphan.url).absPath)).toBe(false);
  } finally {
    now.mockRestore();
  }
});

it.each(['last access', 'creation'] as const)('rechecks %s time before deleting a scanned image', async timestamp => {
  const systemNow = Date.now;
  const now = vi.spyOn(Date, 'now');
  const start = Date.now();
  const expired = start + 72 * 60 * 60 * 1000 + 1;
  const image = { buffer: PNG_BYTES, mimeType: 'image/png' };
  try {
    now.mockReturnValue(start);
    const { url } = await chatAttachments.ingestChatImageBuffer(image, db);
    now.mockReturnValue(expired);
    const { hashes } = await recycler.scanZeroRef({ live: new Set() }, db);
    expect(hashes).toEqual([PNG_HASH]);
    const selection = { hashes, live: new Set<string>() };
    if (timestamp === 'creation') {
      now.mockImplementation(systemNow).mockReturnValueOnce(expired);
      expect((await recycler.deleteZeroRefBlobs(selection, db)).deleted).toBe(1);
      now.mockReturnValue(expired);
      await chatAttachments.ingestChatImageBuffer(image, db);
      now.mockReturnValue(start);
    }
    await chatAttachments.ingestChatImageBuffer(image, db);
    now.mockImplementation(systemNow).mockReturnValueOnce(expired);
    expect(await recycler.deleteZeroRefBlobs(selection, db)).toMatchObject({ deleted: 0, skipped: 1 });
    expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(1);
    expect(fs.readFileSync(blobStore.resolveSafe(url).absPath)).toEqual(PNG_BYTES);
  } finally {
    now.mockRestore();
  }
});
