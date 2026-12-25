import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStreamingHasher, computeHash } from '../downloader/integrity';

let workDir: string;

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-prime-race-'));
});

afterEach(() => {
  try {
    fs.rmSync(workDir, { recursive: true, force: true });
  } catch {
  }
});

describe('createStreamingHasher — bounded prime read', () => {
  it('does NOT re-hash bytes appended to the .part file after construction', async () => {
    const partPath = path.join(workDir, 'file.bin.part');
    const existing = crypto.randomBytes(1024 * 1024);
    fs.writeFileSync(partPath, existing);

    const hasher = createStreamingHasher(partPath);

    const appended = crypto.randomBytes(1024 * 1024);
    fs.appendFileSync(partPath, appended);

    await hasher.update(appended);

    const got = await hasher.digest();

    const expected = crypto
      .createHash('sha256')
      .update(existing)
      .update(appended)
      .digest('hex');

    expect(got).toBe(expected);
  });

  it('handles an empty .part file without deadlocking', async () => {
    const partPath = path.join(workDir, 'empty.bin.part');
    fs.writeFileSync(partPath, Buffer.alloc(0));

    const hasher = createStreamingHasher(partPath);
    const live = Buffer.from('hello world');
    await hasher.update(live);
    const got = await hasher.digest();

    const expected = crypto.createHash('sha256').update(live).digest('hex');
    expect(got).toBe(expected);
  });

  it('null path → starts fresh, only hashes update() chunks', async () => {
    const hasher = createStreamingHasher(null);
    const live = Buffer.from('claude rocks');
    await hasher.update(live);
    const got = await hasher.digest();
    expect(got).toBe(crypto.createHash('sha256').update(live).digest('hex'));
  });

  it('matches computeHash() for a fully-primed file with no live updates', async () => {
    const filePath = path.join(workDir, 'frozen.bin');
    const body = crypto.randomBytes(512 * 1024);
    fs.writeFileSync(filePath, body);

    const hasher = createStreamingHasher(filePath);
    const streamingDigest = await hasher.digest();
    const oneShotDigest = await computeHash(filePath);

    expect(streamingDigest).toBe(oneShotDigest);
  });
});
