import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { sha256 } from './lib.mjs';

let dir;
let file;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-file-hash-'));
  file = path.join(dir, 'file');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

it.each([0, 1, 4 * 1024 * 1024, 9 * 1024 * 1024 + 7])('hashes a file of %i bytes the same way as reading it whole', (size) => {
  const data = crypto.randomBytes(size);
  fs.writeFileSync(file, data);
  expect(sha256(file)).toBe(crypto.createHash('sha256').update(data).digest('hex'));
});

it.skipIf(process.platform === 'win32')('hashes a sparse file over 2 GiB', () => {
  fs.writeFileSync(file, '');
  fs.truncateSync(file, 2 ** 31 + 1);
  expect(sha256(file)).toMatch(/^[0-9a-f]{64}$/);
}, 60_000);
