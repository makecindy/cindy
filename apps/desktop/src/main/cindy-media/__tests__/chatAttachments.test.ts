import { useIsolatedOutboxRoot } from './isolatedOutboxRoot.js';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createChatAttachments } from '../chatAttachmentsCore';
import { createBlobStore } from '../blobStore';
import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle';
import type { LedgerDb } from '../ledger';
import { readOwnerCachedImage } from '../ownerCachedImage';
import { configureWindowsDirectoryPin } from '../../utils/pinnedDirectory.js';
import { captureUnhandledRejections, createAsyncProxyLedgerDb, drainAsyncTurn } from './asyncProxyDb';

let tmpUserData = '';
let pinStubDir = '';
const defaultPinBinary = path.resolve(__dirname, '../../../../resources/tools/windows-directory-pin/directory_pin.node');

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

function freshDb() {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  const sqlText = fs.readFileSync(MIGRATION_0070, 'utf8');
  for (const stmt of sqlText.split('--> statement-breakpoint')) {
    const trimmed = stmt.trim();
    if (trimmed) raw.exec(trimmed);
  }
  migration0071.run(raw);
  return drizzle(raw, { schema });
}

let db: LedgerDb;

beforeAll(() => {
  tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-attachments-test-'));
  if (process.platform === 'win32') {
    pinStubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-attachments-pin-'));
    const stubPath = path.join(pinStubDir, 'pin-stub.cjs');
    fs.writeFileSync(stubPath, `module.exports = {\n  open() { return {}; },\n  verify() {},\n  replaceSibling() {},\n  close() {},\n};\n`);
    configureWindowsDirectoryPin(stubPath);
  }
});

afterAll(() => {
  if (process.platform === 'win32') {
    configureWindowsDirectoryPin(defaultPinBinary);
    if (pinStubDir) fs.rmSync(pinStubDir, { recursive: true, force: true });
  }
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

it('does not record an in-flight image in the next owner ledger', async () => {
  const first = freshDb();
  const second = freshDb();
  const store = createBlobStore({ getUserDataDir: () => tmpUserData });
  const params = { buffer: PNG_BYTES, mimeType: 'image/png' };
  try {
    setCurrentDbClient(createDbClientForHandle({ db: first.$client, drizzle: first }), 'first');
    const { url } = await chatAttachments.ingestChatImageBuffer(params);
    const written = await store.writeBlob(params);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<typeof written>();
    const writer = createChatAttachments({
      blobStore: {
        ...store,
        writeBlob: () => {
          started.resolve();
          return finish.promise;
        },
      },
    });
    const pending = writer.ingestChatImageBuffer(params);
    await started.promise;
    setCurrentDbClient(createDbClientForHandle({ db: second.$client, drizzle: second }), 'second');
    const rejected = expect(pending).rejects.toThrow(/Media database changed/);
    finish.resolve(written);
    await rejected;
    expect(second.select().from(schema.mediaBlobs).all()).toHaveLength(0);
    expect(first.select().from(schema.mediaBlobs).all()).toHaveLength(1);
    expect((await store.readFile(url)).buffer).toEqual(PNG_BYTES);
  } finally {
    clearCurrentDbClient();
    first.$client.close();
    second.$client.close();
  }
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

describe('同一字节图片换扩展名再次入仓', () => {
  const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 7, 0xff, 0xd9]);
  const JPEG_HASH = createHash('sha256').update(JPEG_BYTES).digest('hex');
  const read = (url: string, ledgerDb = db) => readOwnerCachedImage(ledgerDb, tmpUserData, url, () => {});
  const add = (name: string, bytes = JPEG_BYTES) => {
    const sourcePath = path.join(tmpUserData, name);
    fs.writeFileSync(sourcePath, bytes);
    return chatAttachments.ingestChatImageFromPath({ sourcePath, originalName: name }, db);
  };

  it.each([
    ['photo.jpg', 'photo.png', '.jpg', 'image/jpeg'],
    ['photo.jpg', 'photo.jpeg', '.jpg', 'image/jpeg'],
    ['photo.jpeg', 'photo.webp', '.jpg', 'image/jpeg'],
    ['photo.png', 'photo.jpg', '.png', 'image/png'],
  ])('%s 之后添加 %s，两次地址一致且都能读取', async (firstName, secondName, ext, mimeType) => {
    const first = await add(firstName);
    const second = await add(secondName);

    expect(first).toEqual({ url: `cindy-media://blobs/${JPEG_HASH}${ext}`, filename: `${JPEG_HASH}${ext}` });
    expect(second).toEqual(first);
    await expect(read(second.url)).resolves.toEqual({ base64: JPEG_BYTES.toString('base64'), mimeType });
    expect(db.select().from(schema.mediaBlobs).all()).toEqual([
      expect.objectContaining({ hash: JPEG_HASH, ext, mimeType, bytes: JPEG_BYTES.length }),
    ]);
  });

  it('第二次以其他类型粘贴时沿用账本类型，并补回缺失的文件', async () => {
    const first = await add('photo.jpg');
    fs.rmSync(blobStore.resolveSafe(first.url).absPath);
    await expect(read(first.url)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const pasted = await chatAttachments.ingestChatImageBuffer({ buffer: JPEG_BYTES, mimeType: 'image/png' }, db);

    expect(pasted).toEqual(first);
    await expect(read(pasted.url)).resolves.toMatchObject({ base64: JPEG_BYTES.toString('base64') });
  });

  it('已入仓的字节仍拒绝非法扩展名与不支持的类型', async () => {
    await add('photo.jpg');
    await expect(add('photo.pdf')).rejects.toThrow(/unsupported image extension/);
    await expect(chatAttachments.ingestChatImageBuffer({ buffer: JPEG_BYTES, mimeType: 'application/pdf' }, db))
      .rejects.toThrow(/unsupported mime type/);
  });

  it('换扩展名后仍拒绝伪造扩展名、无账本归属和被篡改的文件', async () => {
    await add('photo.jpg');
    const { url } = await add('photo.png');
    await expect(read(url)).resolves.toMatchObject({ mimeType: 'image/jpeg' });

    await expect(read(`cindy-media://blobs/${JPEG_HASH}.png`)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(read(url, freshDb())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    fs.writeFileSync(blobStore.resolveSafe(url).absPath, Buffer.alloc(JPEG_BYTES.length));
    await expect(read(url)).rejects.toMatchObject({ code: 'NOT_FOUND' });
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
  const sent = await chatAttachments.ingestChatImageBuffer({ buffer: PNG_BYTES, mimeType: 'image/png' }, db);
  await chatAttachments.commitMessageMediaRefs({ sessionId: 'sent', role: 'user', content: sent.url }, db);
  const refs = db.select().from(schema.mediaRefs).all();
  expect(refs).toHaveLength(1);
  const draft = { buffer: PNG_BYTES, mimeType: 'image/png', sessionId: 'other', lifecycle: 'draft' } as const;
  expect(await chatAttachments.ingestChatImageBuffer(draft, db)).toEqual(sent);
  const orphan = await chatAttachments.ingestChatImageBuffer({ ...draft, buffer: Buffer.concat([PNG_BYTES, Buffer.of(9)]) }, db);
  const orphanHash = blobStore.parseBlobUrl(orphan.url)!.hash;
  const graceMs = 72 * 60 * 60 * 1000;
  expect((await recycler.scanZeroRef({ live: new Set(), bufferMs: graceMs }, db)).hashes).toEqual([]);
  expect((await recycler.deleteZeroRefBlobs(
    { hashes: [orphanHash], live: new Set(), bufferMs: graceMs }, db,
  )).deleted).toBe(0);
  expect((await recycler.scanZeroRef({ live: new Set([orphanHash]), bufferMs: 0 }, db)).hashes).toEqual([]);
  expect((await recycler.scanZeroRef({ live: new Set(), bufferMs: 0 }, db)).hashes).toEqual([orphanHash]);
  const cleaned = await recycler.deleteZeroRefBlobs(
    { hashes: [PNG_HASH, orphanHash], live: new Set(), bufferMs: 0 }, db,
  );
  expect(cleaned).toMatchObject({ deleted: 1, skipped: 1 });
  expect(db.select().from(schema.mediaRefs).all()).toEqual(refs);
  expect(fs.readFileSync(blobStore.resolveSafe(sent.url).absPath)).toEqual(PNG_BYTES);
  expect(fs.existsSync(blobStore.resolveSafe(orphan.url).absPath)).toBe(false);
});

it.each(['last access', 'creation'] as const)('rechecks %s time before deleting a scanned image', async timestamp => {
  const graceMs = 72 * 60 * 60 * 1000;
  const image = { buffer: PNG_BYTES, mimeType: 'image/png' };
  const { url } = await chatAttachments.ingestChatImageBuffer(image, db);
  const old = Date.now() - graceMs - 1;
  db.update(schema.mediaBlobs).set({ createdAt: old, lastAccessAt: old }).run();
  const { hashes } = await recycler.scanZeroRef({ live: new Set(), bufferMs: graceMs }, db);
  expect(hashes).toEqual([PNG_HASH]);
  const selection = { hashes, live: new Set<string>(), bufferMs: graceMs };
  if (timestamp === 'creation') {
    expect((await recycler.deleteZeroRefBlobs(selection, db)).deleted).toBe(1);
    await chatAttachments.ingestChatImageBuffer(image, db);
  }
  await chatAttachments.ingestChatImageBuffer(image, db);
  expect(await recycler.deleteZeroRefBlobs(selection, db)).toMatchObject({ deleted: 0, skipped: 1 });
  expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(1);
  expect(fs.readFileSync(blobStore.resolveSafe(url).absPath)).toEqual(PNG_BYTES);
});

it('commitMessageMediaRefsSync pins cache blobs, deduplicates refs and rolls back unknown ledger blobs', async () => {
  const localDb = freshDb();
  const store = createBlobStore({ getUserDataDir: () => tmpUserData });
  const core = createChatAttachments({ blobStore: store });
  try {
    const written = await store.writeBlob({ buffer: PNG_BYTES, mimeType: 'image/png' });
    expect(() =>
      localDb.$client.transaction(() => {
        core.commitMessageMediaRefsSync({ sessionId: 'sess-sync', role: 'assistant', content: written.url }, localDb.$client);
      })(),
    ).toThrow(/Unknown attachment/);
    expect(localDb.select().from(schema.mediaRefs).all()).toHaveLength(0);

    localDb.insert(schema.mediaBlobs).values({
      hash: written.hash,
      ext: written.ext,
      mimeType: written.mimeType,
      bytes: written.bytes,
      isCache: true,
      createdAt: 1,
      lastAccessAt: 1,
    }).run();
    localDb.$client.transaction(() => {
      core.commitMessageMediaRefsSync({ sessionId: 'sess-sync', role: 'assistant', content: written.url }, localDb.$client);
      core.commitMessageMediaRefsSync({ sessionId: 'sess-sync', role: 'assistant', content: written.url }, localDb.$client);
    })();
    expect(localDb.select().from(schema.mediaBlobs).all()[0].isCache).toBe(false);
    expect(localDb.select().from(schema.mediaRefs).all()).toEqual([
      expect.objectContaining({
        hash: written.hash,
        refKind: 'session-attachment',
        refId: 'sess-sync',
        originSessionId: 'sess-sync',
        originKind: 'tool',
      }),
    ]);
  } finally {
    localDb.$client.close();
  }
});

it('commitChatImageUrls awaits worker proxy ref inserts and isolates async FK failures', async () => {
  const localDb = freshDb();
  const insertStarted = Promise.withResolvers<void>();
  const releaseInsert = Promise.withResolvers<void>();
  const proxyDb = createAsyncProxyLedgerDb(localDb.$client, async (op, sqlText, params, execute) => {
    if (op === 'run' && sqlText.includes('insert into "media_refs"') && params.includes(PNG_HASH)) {
      insertStarted.resolve();
      await releaseInsert.promise;
    }
    return execute();
  });
  const foreignUrl = `cindy-media://blobs/${'f'.repeat(64)}.png`;
  try {
    const unhandled = await captureUnhandledRejections(async () => {
      await chatAttachments.ingestChatImageBuffer({ buffer: PNG_BYTES, mimeType: 'image/png' }, proxyDb);
      let settled = false;
      const pending = chatAttachments.commitChatImageUrls(
        { sessionId: 'sess-async-chat', urls: [foreignUrl, PNG_URL], originKind: 'user' },
        proxyDb,
      ).then((res) => {
        settled = true;
        return res;
      });
      await insertStarted.promise;
      await drainAsyncTurn();
      expect(settled).toBe(false);
      expect(localDb.select().from(schema.mediaRefs).all()).toHaveLength(0);

      releaseInsert.resolve();
      await expect(pending).resolves.toEqual({ committed: 1, skipped: 0, failed: 1 });
      expect(localDb.select().from(schema.mediaRefs).all()).toEqual([
        expect.objectContaining({ hash: PNG_HASH, refKind: 'session-attachment', refId: 'sess-async-chat' }),
      ]);
    });
    expect(unhandled).toEqual([]);
  } finally {
    releaseInsert.resolve();
    localDb.$client.close();
  }
});
