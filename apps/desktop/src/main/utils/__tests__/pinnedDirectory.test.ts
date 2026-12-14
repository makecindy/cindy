import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { configureUserDataDir } from '../../userDataPath.js';
import { pinDirectory, readPinnedFile } from '../pinnedDirectory.js';

let scratch: string;

beforeEach(() => {
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-dir-test-')));
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

it('pins a symlinked configured userData root and its children while rejecting symlinked descendants and non-userData symlink roots', async () => {
  if (process.platform === 'win32') return;
  const physicalTarget = path.join(scratch, 'external-userdata');
  const symlinkRoot = path.join(scratch, 'Cindy');
  const otherSymlinkRoot = path.join(scratch, 'Other');
  const nested = path.join(symlinkRoot, 'owners', 'A');
  const outside = path.join(scratch, 'outside');
  fs.mkdirSync(physicalTarget, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(physicalTarget, symlinkRoot);
  fs.symlinkSync(physicalTarget, otherSymlinkRoot);
  fs.mkdirSync(nested, { recursive: true });
  const file = path.join(nested, 'data.txt');
  fs.writeFileSync(file, 'hello');

  configureUserDataDir(symlinkRoot);

  const rootPin = pinDirectory(symlinkRoot, symlinkRoot);
  try {
    const physicalStat = fs.lstatSync(physicalTarget, { bigint: true });
    expect(rootPin.stat.dev).toBe(physicalStat.dev);
    expect(rootPin.stat.ino).toBe(physicalStat.ino);
  } finally {
    rootPin.close();
  }

  const childPin = pinDirectory(symlinkRoot, nested);
  try {
    expect(fs.readFileSync(path.join(childPin.path, 'data.txt'), 'utf8')).toBe('hello');
  } finally {
    childPin.close();
  }

  const bytes = await readPinnedFile(symlinkRoot, file, 1024);
  expect(bytes.toString('utf8')).toBe('hello');

  expect(() => pinDirectory(otherSymlinkRoot, otherSymlinkRoot)).toThrow('Physical directory changed');

  const escapedChild = path.join(symlinkRoot, 'owners', 'escaped');
  fs.symlinkSync(outside, escapedChild);
  expect(() => pinDirectory(symlinkRoot, escapedChild)).toThrow('Physical directory changed');

  const outsideFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(outsideFile, 'secret');
  const linkedFile = path.join(nested, 'linked.txt');
  fs.symlinkSync(outsideFile, linkedFile);
  await expect(readPinnedFile(symlinkRoot, linkedFile, 1024)).rejects.toThrow('Physical directory changed');
});
