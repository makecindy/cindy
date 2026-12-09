import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createTaskMediaProvenance } from '../taskMediaProvenance';
import { createTaskMediaReader, type TaskMediaReadPorts } from '../taskMediaReadCore';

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
    const asked: Array<[string, string]> = [];
    const read = createTaskMediaReader({
      parseBlobUrl,
      openBlobFile: blobFile(PNG),
      sessionHasMedia: (sessionId, url) => {
        asked.push([sessionId, url]);
        return true;
      },
    });
    const media = await read(SESSION, URL_OF_PNG);
    expect(media.bytes.equals(PNG)).toBe(true);
    expect(media.mimeType).toBe('image/png');
    expect(asked).toEqual([[SESSION, URL_OF_PNG]]);
    expect(opened).toEqual([{ closed: true }]);
  });

  it('waits for media the task is still storing, and refuses media it never gets', async () => {
    const time = clock();
    let checks = 0;
    const arriving = createTaskMediaReader({
      parseBlobUrl,
      openBlobFile: blobFile(PNG),
      sessionHasMedia: () => ++checks >= 3,
      ...time,
    }, { waitMs: 1_000, pollMs: 100 });
    expect((await arriving(SESSION, URL_OF_PNG)).bytes.equals(PNG)).toBe(true);
    expect(time.waits).toEqual([100, 100]);

    const never = createTaskMediaReader({
      parseBlobUrl,
      openBlobFile: blobFile(PNG),
      sessionHasMedia: () => false,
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
      sessionHasMedia: () => {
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
      sessionHasMedia: () => {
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
    const owned = { parseBlobUrl, sessionHasMedia: () => true };
    const gone = createTaskMediaReader({ ...owned, openBlobFile: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } });
    await expect(gone(SESSION, URL_OF_PNG)).rejects.toThrow('is no longer stored on this computer');

    const large = createTaskMediaReader({ ...owned, openBlobFile: blobFile(PNG) }, { maxBytes: PNG.byteLength - 1 });
    await expect(large(SESSION, URL_OF_PNG)).rejects.toThrow('cannot be written');

    const changed = createTaskMediaReader({ ...owned, openBlobFile: blobFile(Buffer.concat([PNG, Buffer.from('x')])) });
    await expect(changed(SESSION, URL_OF_PNG)).rejects.toThrow('could not be read intact');
    expect(opened).toEqual([{ closed: true }, { closed: true }]);
  });

  it('returns nothing once the tool call is cancelled while the media is read', async () => {
    const controller = new AbortController();
    const open = blobFile(PNG);
    const read = createTaskMediaReader({
      parseBlobUrl,
      sessionHasMedia: () => true,
      openBlobFile: async (url) => {
        const opened = await open(url);
        controller.abort();
        return opened;
      },
    });
    await expect(read(SESSION, URL_OF_PNG, controller.signal)).rejects.toThrow();
    expect(opened).toEqual([{ closed: true }]);
  });
});

describe('which media a task holds', () => {
  it('is media Cindy stored from bytes the task handed over, never media another task got or a call only names', async () => {
    const provenance = createTaskMediaProvenance();
    provenance.remember('session-2', URL_OF_PNG);
    const read = createTaskMediaReader({
      parseBlobUrl,
      openBlobFile: blobFile(PNG),
      sessionHasMedia: (sessionId, url) => provenance.has(sessionId, url),
      ...clock(),
    }, { waitMs: 500, pollMs: 100 });
    await expect(read(SESSION, URL_OF_PNG)).rejects.toThrow('is not media of this task');
    expect((await read('session-2', URL_OF_PNG)).bytes.equals(PNG)).toBe(true);
  });

  it('keeps the most recent media of the most recent tasks within its limits', () => {
    const provenance = createTaskMediaProvenance({ sessions: 2, mediaPerSession: 2 });
    const media = (n: number) => `cindy-media://blobs/${String(n).repeat(64)}.png`;
    provenance.remember('a', media(1));
    provenance.remember('a', media(2));
    provenance.remember('a', media(1));
    provenance.remember('a', media(3));
    expect([1, 2, 3].map((n) => provenance.has('a', media(n)))).toEqual([true, false, true]);
    provenance.remember('b', media(4));
    provenance.remember('a', media(5));
    provenance.remember('c', media(6));
    expect([provenance.has('a', media(5)), provenance.has('b', media(4)), provenance.has('c', media(6))]).toEqual([true, false, true]);
    provenance.remember('', media(7));
    expect(provenance.has('', media(7))).toBe(false);
  });
});
