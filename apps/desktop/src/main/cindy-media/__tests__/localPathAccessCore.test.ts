import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { mediaBlobs, mediaRefs, messages, sessions } from '../../localDb/schema.js';
import { authorizeLocalMediaPath, verifyContainedRegularFile } from '../localPathAccessCore.js';

const tempDirs: string[] = [];

function createTestDb() {
  const sqlite = new Database(':memory:');
  for (const table of [sessions, messages, mediaBlobs, mediaRefs]) {
    sqlite.exec(
      `CREATE TABLE ${getTableName(table)} (${Object.values(getTableColumns(table))
        .map((c) => `${c.name} ${c.getSQLType()}`)
        .join(', ')})`,
    );
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) as never });
  return { sqlite, db };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('authorizeLocalMediaPath', () => {
  const hash = 'a'.repeat(64);
  const blobUrl = `cindy-media://blobs/${hash}.png`;

  it('authorizes current-account blobs and enforces sessionCanRead when restricted', async () => {
    const { sqlite, db } = createTestDb();
    try {
      expect(
        await authorizeLocalMediaPath(
          { kind: 'blob', url: blobUrl, hash, ext: '.png', mimeType: 'image/png' },
          db,
        ),
      ).toBe(false);

      sqlite
        .prepare(
          'INSERT INTO media_blobs (hash, ext, mime_type, bytes, is_cache, created_at, last_access_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(hash, '.png', 'image/png', 16, 0, 1, 1);

      expect(
        await authorizeLocalMediaPath(
          { kind: 'blob', url: blobUrl, hash, ext: '.png', mimeType: 'image/png' },
          db,
        ),
      ).toBe(true);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'blob', url: blobUrl, hash, ext: '.jpg', mimeType: 'image/png' },
          db,
        ),
      ).toBe(false);
      expect(
        await authorizeLocalMediaPath(
          {
            kind: 'blob',
            url: blobUrl,
            hash,
            ext: '.png',
            mimeType: 'image/png',
            restrictedToSessionId: 'sess-1',
          },
          db,
        ),
      ).toBe(false);

      sqlite
        .prepare(
          'INSERT INTO media_refs (id, hash, ref_kind, ref_id, origin_session_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run('ref-1', hash, 'session-attachment', 'sess-1', 'sess-1', 1);

      expect(
        await authorizeLocalMediaPath(
          {
            kind: 'blob',
            url: blobUrl,
            hash,
            ext: '.png',
            mimeType: 'image/png',
            restrictedToSessionId: 'sess-1',
          },
          db,
        ),
      ).toBe(true);
      expect(
        await authorizeLocalMediaPath(
          {
            kind: 'blob',
            url: blobUrl,
            hash,
            ext: '.png',
            mimeType: 'image/png',
            restrictedToSessionId: 'sess-2',
          },
          db,
        ),
      ).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it('authorizes active and archived session images while denying missing, deleted, or cross-session restricted lookups', async () => {
    const { sqlite, db } = createTestDb();
    try {
      sqlite
        .prepare('INSERT INTO sessions (id, status, source) VALUES (?, ?, ?)')
        .run('sess-active', 'active', 'desktop');
      sqlite
        .prepare('INSERT INTO sessions (id, status, source) VALUES (?, ?, ?)')
        .run('sess-archived', 'archived', 'desktop');
      sqlite
        .prepare('INSERT INTO sessions (id, status, source) VALUES (?, ?, ?)')
        .run('sess-deleted', 'deleted', 'desktop');

      expect(
        await authorizeLocalMediaPath(
          {
            kind: 'session-image',
            url: 'xdt-image://sess-active/logo.svg',
            urlSessionId: 'sess-active',
          },
          db,
        ),
      ).toBe(true);
      expect(
        await authorizeLocalMediaPath(
          {
            kind: 'session-image',
            url: 'xdt-image://sess-archived/logo.svg',
            urlSessionId: 'sess-archived',
          },
          db,
        ),
      ).toBe(true);
      expect(
        await authorizeLocalMediaPath(
          {
            kind: 'session-image',
            url: 'xdt-image://sess-deleted/logo.svg',
            urlSessionId: 'sess-deleted',
          },
          db,
        ),
      ).toBe(false);
      expect(
        await authorizeLocalMediaPath(
          {
            kind: 'session-image',
            url: 'xdt-image://other-account-session/logo.svg',
            urlSessionId: 'other-account-session',
          },
          db,
        ),
      ).toBe(false);
      expect(
        await authorizeLocalMediaPath(
          {
            kind: 'session-image',
            url: 'xdt-image://sess-active/logo.svg',
            urlSessionId: 'sess-active',
            restrictedToSessionId: 'sess-archived',
          },
          db,
        ),
      ).toBe(false);
      expect(
        await authorizeLocalMediaPath(
          {
            kind: 'session-image',
            url: 'xdt-image://sess-active/logo.svg',
            urlSessionId: 'sess-active',
            restrictedToSessionId: 'sess-active',
          },
          db,
        ),
      ).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it('authorizes reserved images and videos only from non-deleted assistant or successful tool_result messages', async () => {
    const { sqlite, db } = createTestDb();
    try {
      const reservedImage = 'xdt-image://feishu-media-images/pic.jpg';
      const forgedImage = 'xdt-image://feishu-media-images/forged.jpg';
      const lookupOnlyImage = 'xdt-image://feishu-media-images/probed.jpg';
      const failedResultImage = 'xdt-image://feishu-media-images/failed.jpg';
      const metaFailedPlainImage = 'xdt-image://feishu-media-images/meta-failed.jpg';
      const compactedImage = 'xdt-image://feishu-media-images/archived-ok.jpg';
      const compactedMetaFailedImage = 'xdt-image://feishu-media-images/archived-meta-failed.jpg';
      const prefixCollisionImage = 'xdt-image://feishu-media-images/prefix.jpg';
      const videoUrl = 'xdt-video://lizi-art-media-videos/clip.mp4';
      const deletedVideo = 'xdt-video://lizi-art-media-videos/deleted.mp4';

      sqlite
        .prepare('INSERT INTO sessions (id, status, source) VALUES (?, ?, ?)')
        .run('sess-1', 'active', 'desktop');
      sqlite
        .prepare('INSERT INTO sessions (id, status, source) VALUES (?, ?, ?)')
        .run('sess-2', 'active', 'desktop');
      sqlite
        .prepare('INSERT INTO sessions (id, status, source) VALUES (?, ?, ?)')
        .run('sess-archived', 'archived', 'desktop');
      sqlite
        .prepare('INSERT INTO sessions (id, status, source) VALUES (?, ?, ?)')
        .run('sess-del', 'deleted', 'desktop');
      sqlite
        .prepare('INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('m-tool', 'sess-1', 'tool_result', JSON.stringify({ xdt_image_urls: [reservedImage] }), 1);
      sqlite
        .prepare('INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('m-user-forge', 'sess-1', 'user', `please open ${forgedImage}`, 2);
      sqlite
        .prepare('INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(
          'm-tool-use-probe',
          'sess-1',
          'tool_use',
          JSON.stringify({ toolName: 'media', input: { action: 'resolve_local_path', url: lookupOnlyImage } }),
          3,
        );
      sqlite
        .prepare('INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(
          'm-tool-result-err',
          'sess-1',
          'tool_result',
          JSON.stringify({ ok: false, isError: true, url: failedResultImage }),
          4,
        );
      sqlite
        .prepare(
          'INSERT INTO messages (id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          'm-tool-result-meta-err',
          'sess-1',
          'tool_result',
          `failed to open ${metaFailedPlainImage}`,
          JSON.stringify({ toolResultIsError: true }),
          5,
        );
      sqlite
        .prepare('INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(
          'm-compacted-ok',
          'sess-archived',
          'tool_result',
          JSON.stringify({
            type: 'tool_result_compacted',
            version: 1,
            originalBytes: 512,
            compactedAt: 10,
            diagnostics: { ok: true, reservedMediaUrls: [compactedImage] },
          }),
          6,
        );
      sqlite
        .prepare(
          'INSERT INTO messages (id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          'm-compacted-meta-err',
          'sess-archived',
          'tool_result',
          JSON.stringify({
            type: 'tool_result_compacted',
            version: 1,
            originalBytes: 512,
            compactedAt: 10,
            diagnostics: { reservedMediaUrls: [compactedMetaFailedImage] },
          }),
          JSON.stringify({ toolResultIsError: true }),
          7,
        );
      sqlite
        .prepare('INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(
          'm-prefix-only',
          'sess-1',
          'assistant',
          `![other](${prefixCollisionImage}.bak)`,
          8,
        );
      sqlite
        .prepare('INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('m-asst', 'sess-1', 'assistant', `![clip](${videoUrl})`, 9);
      sqlite
        .prepare('INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('m-del', 'sess-del', 'assistant', `![clip](${deletedVideo})`, 10);

      expect(
        await authorizeLocalMediaPath(
          { kind: 'reserved-image', url: reservedImage, currentSessionId: 'sess-1' },
          db,
        ),
      ).toBe(true);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'reserved-image', url: reservedImage, currentSessionId: 'sess-2' },
          db,
        ),
      ).toBe(true);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'reserved-image', url: reservedImage, restrictedToSessionId: 'sess-2' },
          db,
        ),
      ).toBe(false);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'reserved-image', url: forgedImage, currentSessionId: 'sess-1' },
          db,
        ),
      ).toBe(false);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'reserved-image', url: lookupOnlyImage, currentSessionId: 'sess-1' },
          db,
        ),
      ).toBe(false);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'reserved-image', url: failedResultImage, currentSessionId: 'sess-1' },
          db,
        ),
      ).toBe(false);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'reserved-image', url: metaFailedPlainImage, currentSessionId: 'sess-1' },
          db,
        ),
      ).toBe(false);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'reserved-image', url: compactedImage, currentSessionId: 'sess-archived' },
          db,
        ),
      ).toBe(true);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'reserved-image', url: compactedImage, restrictedToSessionId: 'sess-archived' },
          db,
        ),
      ).toBe(true);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'reserved-image', url: compactedImage, restrictedToSessionId: 'sess-1' },
          db,
        ),
      ).toBe(false);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'reserved-image', url: compactedMetaFailedImage, currentSessionId: 'sess-archived' },
          db,
        ),
      ).toBe(false);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'reserved-image', url: prefixCollisionImage, currentSessionId: 'sess-1' },
          db,
        ),
      ).toBe(false);
      expect(
        await authorizeLocalMediaPath(
          { kind: 'video', url: videoUrl, currentSessionId: 'sess-1' },
          db,
        ),
      ).toBe(true);
      expect(await authorizeLocalMediaPath({ kind: 'video', url: deletedVideo }, db)).toBe(false);
    } finally {
      sqlite.close();
    }
  });
});

describe('verifyContainedRegularFile', () => {
  it('accepts regular files contained under profile and root, and rejects symlinks, directories, and escapes', async () => {
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-path-access-'));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-path-outside-'));
    tempDirs.push(profileDir, outsideDir);

    const imagesRoot = path.join(profileDir, 'cc-agent', 'images');
    const sessionDir = path.join(imagesRoot, 'sess-1');
    await fs.mkdir(sessionDir, { recursive: true });

    const validFile = path.join(sessionDir, 'logo.svg');
    await fs.writeFile(validFile, '<svg/>');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(outsideFile, 'secret');

    expect(await verifyContainedRegularFile(validFile, imagesRoot, profileDir)).toBe(true);
    expect(await verifyContainedRegularFile(validFile, imagesRoot)).toBe(true);
    expect(await verifyContainedRegularFile(sessionDir, imagesRoot, profileDir)).toBe(false);
    expect(await verifyContainedRegularFile(outsideFile, imagesRoot, profileDir)).toBe(false);
    expect(
      await verifyContainedRegularFile(path.join(sessionDir, 'missing.svg'), imagesRoot, profileDir),
    ).toBe(false);

    if (process.platform !== 'win32') {
      const symlinkFile = path.join(sessionDir, 'link.svg');
      await fs.symlink(outsideFile, symlinkFile);
      expect(await verifyContainedRegularFile(symlinkFile, imagesRoot, profileDir)).toBe(false);

      const symlinkSessionDir = path.join(imagesRoot, 'sess-link');
      await fs.symlink(outsideDir, symlinkSessionDir);
      expect(
        await verifyContainedRegularFile(
          path.join(symlinkSessionDir, 'secret.txt'),
          imagesRoot,
          profileDir,
        ),
      ).toBe(false);

      const linkedImagesRoot = path.join(profileDir, 'cc-agent', 'feishu-media', 'images');
      await fs.mkdir(path.dirname(linkedImagesRoot), { recursive: true });
      await fs.symlink(outsideDir, linkedImagesRoot);
      expect(
        await verifyContainedRegularFile(
          path.join(linkedImagesRoot, 'secret.txt'),
          linkedImagesRoot,
          profileDir,
        ),
      ).toBe(false);
      expect(
        await verifyContainedRegularFile(
          path.join(linkedImagesRoot, 'secret.txt'),
          linkedImagesRoot,
        ),
      ).toBe(false);
    }
  });
});
