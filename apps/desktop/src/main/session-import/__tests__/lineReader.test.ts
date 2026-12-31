import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { splitJsonlLines } from '@cindy/maker-core/jsonl-lines';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readLines } from '../lineReader.js';

let root: string;
let file: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'import-lines-'));
  file = path.join(root, 'input.jsonl');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('uses only LF and CRLF as JSONL separators across UTF-8 chunks', async () => {
  const first = 'a'.repeat(65535) + '😀\u2028中\u2029';
  const second = 'b'.repeat(4 * 65536 - Buffer.byteLength(first) - 2);
  await writeFile(file, first + '\n' + second + '\r\n\none\rtwo');
  const lines = [];
  for await (const line of readLines(file)) lines.push(line);
  expect(lines.map(line => line.length)).toEqual([first.length, second.length, 0, 7]);
  expect(lines).toEqual([first, second, '', 'one\rtwo']);
});

it('accounts for split CRLF and unterminated lines when resuming by byte offset', async () => {
  const lines = [];
  const stream = Readable.from(['first\r', '\n', '\nnext\u2028', 'last']);
  for await (const item of splitJsonlLines(stream)) lines.push(item);
  expect(lines).toEqual([
    { line: 'first', endingBytes: 2 },
    { line: '', endingBytes: 1 },
    { line: 'next\u2028last', endingBytes: 0 },
  ]);
});

it('closes a stream on early return and surfaces an error after a complete line', async () => {
  const stream = Readable.from(['a\nb\n', 'c']);
  for await (const { line } of splitJsonlLines(stream)) {
    expect(line).toBe('a');
    break;
  }
  expect(stream.destroyed).toBe(true);

  const failure = new Error('read failed');
  const input = Readable.from((async function* () {
    yield 'ok\npartial';
    throw failure;
  })());
  const reader = splitJsonlLines(input);
  expect((await reader.next()).value).toEqual({ line: 'ok', endingBytes: 1 });
  await expect(reader.next()).rejects.toBe(failure);
  expect(input.destroyed).toBe(true);
});

it('stops at cancellation without delivering buffered lines', async () => {
  await writeFile(file, 'start\n' + 'more\n'.repeat(50000));
  const controller = new AbortController();
  const lines = readLines(file, { signal: controller.signal });
  expect((await lines.next()).value).toBe('start');
  controller.abort();
  expect((await lines.next()).done).toBe(true);
});

it('propagates read errors and closes the iterator', async () => {
  const lines = readLines(file);
  await expect(lines.next()).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await lines.next()).done).toBe(true);
});
