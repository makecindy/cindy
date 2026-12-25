import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { expect, it, onTestFinished } from 'vitest';
import { readLines } from '../lineReader';

async function collect(file: string): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of readLines(file)) lines.push(line);
  return lines;
}

it('splits plain and compressed transcripts only at LF or CRLF', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-lines-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const long = `${'\u4e2d\u2028'.repeat(40_000)}\u{1f642}`;
  const expected = ['a\u2028b\u2029c', 'd\re', '', long, 'last'];
  const text = `${expected[0]}\n${expected[1]}\r\n\n${long}\r\nlast`;
  const plain = path.join(dir, 'sample.jsonl');
  const compressed = path.join(dir, 'sample.jsonl.zst');
  await writeFile(plain, text);
  await writeFile(compressed, zstdCompressSync(Buffer.from(text)));

  expect(await collect(plain)).toEqual(expected);
  expect(await collect(compressed)).toEqual(expected);
});
