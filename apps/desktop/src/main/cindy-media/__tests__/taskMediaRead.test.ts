import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LedgerDb } from '../ledger';

vi.mock('electron', () => ({
  app: { getPath: () => path.join(os.tmpdir(), 'cindy-task-media-never-used') },
}));

const schema = await import('../../localDb/schema');
const ledger = await import('../ledger');
const { createTaskMediaReader, sessionHoldsTaskMedia } = await import('../taskMediaReadCore');
type TaskMediaReadPorts = import('../taskMediaReadCore').TaskMediaReadPorts;

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('generated pixels')]);
const HASH = createHash('sha256').update(PNG).digest('hex');
const URL_OF_PNG = `cindy-media://blobs/${HASH}.png`;
const SESSION = 'session-1';

let dir: string;
let opened: Array<{ closed: boolean }>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-task-media-'));
  opened = [];
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function blobFile(bytes: Buffer): TaskMediaReadPorts['openBlobFile'] {
  const file = path.join(dir, 'blob');
  fs.writeFileSync(file, bytes);
  return async () => {
    const handle = await fsp.open(file, 'r');
    const record = { closed: false };
    opened.push(record);
    const close = handle.close.bind(handle);
    handle.close = async () => {
      record.closed = true;
      await close();
    };
    return { file: handle, totalSize: bytes.byteLength, mimeType: 'image/png' };
  };
}

function parseBlobUrl(url: string): { hash: string; ext: string } | null {
  const match = /^cindy-media:\/\/blobs\/([0-9a-f]{64})(\.png)$/.exec(url);
  return match ? { hash: match[1], ext: match[2] } : null;
}

function clock() {
  let now = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => now,
    delay: async (ms: number, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      waits.push(ms);
      now += ms;
    },
  };
}

describe('reading media of a task to write it into the project', () => {
  it('returns the bytes of media the task holds', async () => {
    const asked: Array<[string, string, string]> = [];
    const read = createTaskMediaReader({
      parseBlobUrl,
      openBlobFile: blobFile(PNG),
      sessionHasMedia: async (sessionId, url, hash) => {
        asked.push([sessionId, url, hash]);
        return true;
      },
    });
    const media = await read(SESSION, URL_OF_PNG);
    expect(media.bytes.equals(PNG)).toBe(true);
    expect(media.mimeType).toBe('image/png');
    expect(asked).toEqual([[SESSION, URL_OF_PNG, HASH]]);
    expect(opened).toEqual([{ closed: true }]);
  });

  it('waits for media the task is still storing, and refuses media it never gets', async () => {
    const time = clock();
    let checks = 0;
    const arriving = createTaskMediaReader({
      parseBlobUrl,
      openBlobFile: blobFile(PNG),
      sessionHasMedia: async () => ++checks >= 3,
      ...time,
    }, { waitMs: 1_000, pollMs: 100 });
    expect((await arriving(SESSION, URL_OF_PNG)).bytes.equals(PNG)).toBe(true);
    expect(time.waits).toEqual([100, 100]);

    const never = createTaskMediaReader({
      parseBlobUrl,
      openBlobFile: blobFile(PNG),
      sessionHasMedia: async () => false,
      ...clock(),
    }, { waitMs: 1_000, pollMs: 100 });
    await expect(never(SESSION, URL_OF_PNG)).rejects.toThrow(`${URL_OF_PNG} is not media of this task.`);
    expect(opened).toHaveLength(1);
  });

  it('stops waiting when the tool call is cancelled', async () => {
    const controller = new AbortController();
    const read = createTaskMediaReader({
      parseBlobUrl,
      openBlobFile: blobFile(PNG),
      sessionHasMedia: async () => {
        controller.abort();
        return false;
      },
      ...clock(),
    });
    await expect(read(SESSION, URL_OF_PNG, controller.signal)).rejects.toThrow();
    expect(opened).toHaveLength(0);
  });

  it('refuses other addresses without looking anything up', async () => {
    let looked = false;
    const read = createTaskMediaReader({
      parseBlobUrl,
      openBlobFile: blobFile(PNG),
      sessionHasMedia: async () => {
        looked = true;
        return true;
      },
    });
    for (const url of ['/etc/passwd', 'cindy-media://client-wallpaper/x.webp', `cindy-media://blobs/${HASH}.png?x=1`]) {
      await expect(read(SESSION, url)).rejects.toThrow('is not a cindy-media://blobs/ address');
    }
    expect(looked).toBe(false);
  });

  it('refuses media that is gone, too large or not the bytes its address names', async () => {
    const owned = { parseBlobUrl, sessionHasMedia: async () => true };
    const gone = createTaskMediaReader({ ...owned, openBlobFile: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } });
    await expect(gone(SESSION, URL_OF_PNG)).rejects.toThrow('is no longer stored on this computer');

    const large = createTaskMediaReader({ ...owned, openBlobFile: blobFile(PNG) }, { maxBytes: PNG.byteLength - 1 });
    await expect(large(SESSION, URL_OF_PNG)).rejects.toThrow('cannot be written');

    const changed = createTaskMediaReader({ ...owned, openBlobFile: blobFile(Buffer.concat([PNG, Buffer.from('x')])) });
    await expect(changed(SESSION, URL_OF_PNG)).rejects.toThrow('could not be read intact');
    expect(opened).toEqual([{ closed: true }, { closed: true }]);
  });
});

const MIGRATIONS = ['0000_init.sql', '0070_woozy_harpoon.sql'].map((name) => path.resolve(__dirname, '../../../../drizzle', name));
const { default: migration0071 } = (await import('../../../../drizzle/scripts/0071_bright_ultron')) as {
  default: { run: (db: Database.Database) => void };
};

function freshDb(): LedgerDb {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  for (const migration of MIGRATIONS) {
    for (const statement of fs.readFileSync(migration, 'utf8').split('--> statement-breakpoint')) {
      if (statement.trim()) raw.exec(statement.trim());
    }
  }
  migration0071.run(raw);
  return drizzle(raw, { schema }) as unknown as LedgerDb;
}

describe('which media a task holds', () => {
  it('is media shown in the task’s messages or attached to it, never media of another task', async () => {
    const db = freshDb();
    for (const id of [SESSION, 'session-2']) {
      await db.run(sql`insert into sessions (id, status, created_at, updated_at) values (${id}, 'active', 1, 1)`);
    }
    const toolResult = JSON.stringify({ text: 'Generated image: cat_1.png', cindy_process_media: [{ kind: 'image', url: URL_OF_PNG }] });
    await db.run(sql`insert into messages (id, client_id, session_id, role, content, created_at)
      values ('m1', 'c1', 'session-2', 'tool_result', ${toolResult}, 1)`);
    expect(await sessionHoldsTaskMedia(db, SESSION, URL_OF_PNG, HASH)).toBe(false);
    expect(await sessionHoldsTaskMedia(db, 'session-2', URL_OF_PNG, HASH)).toBe(true);
    expect(await sessionHoldsTaskMedia(db, 'session-2', `cindy-media://blobs/${'c'.repeat(64)}.png`, 'c'.repeat(64))).toBe(false);

    const attached = 'd'.repeat(64);
    await ledger.recordBlob({ hash: attached, ext: '.png', mimeType: 'image/png', bytes: 8, isCache: false }, db);
    await ledger.addRef({ hash: attached, refKind: 'session-attachment', refId: SESSION, originKind: 'user' }, db);
    expect(await sessionHoldsTaskMedia(db, SESSION, `cindy-media://blobs/${attached}.png`, attached)).toBe(true);
    expect(await sessionHoldsTaskMedia(db, 'session-2', `cindy-media://blobs/${attached}.png`, attached)).toBe(false);
  });
});
