import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { forEachHandleLine, scanHandleForPattern } from '../jsonl-file-stream.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jsonl-stream-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('forEachHandleLine', () => {
  it('matches split-by-newline semantics across empty, single, trailing-newline, CRLF, and multi-chunk lines', async () => {
    const dir = await makeTempDir();
    const cases: Array<{ name: string; content: Buffer; expectedLines: Buffer[]; expectedTrailing: boolean }> = [
      { name: 'empty', content: Buffer.alloc(0), expectedLines: [Buffer.alloc(0)], expectedTrailing: false },
      { name: 'only-nl', content: Buffer.from('\n'), expectedLines: [Buffer.alloc(0)], expectedTrailing: true },
      { name: 'single-no-nl', content: Buffer.from('abc'), expectedLines: [Buffer.from('abc')], expectedTrailing: false },
      { name: 'single-nl', content: Buffer.from('abc\n'), expectedLines: [Buffer.from('abc')], expectedTrailing: true },
      {
        name: 'double-nl',
        content: Buffer.from('a\n\n'),
        expectedLines: [Buffer.from('a'), Buffer.alloc(0)],
        expectedTrailing: true,
      },
      {
        name: 'crlf-and-raw-tail',
        content: Buffer.concat([Buffer.from('line1\r\nline2\r\n'), Buffer.from([0xe4])]),
        expectedLines: [Buffer.from('line1\r'), Buffer.from('line2\r'), Buffer.from([0xe4])],
        expectedTrailing: false,
      },
      {
        name: 'multi-chunk-line',
        content: Buffer.from(`${'x'.repeat(140_000)}\n${'y'.repeat(70_000)}\n`),
        expectedLines: [Buffer.from('x'.repeat(140_000)), Buffer.from('y'.repeat(70_000))],
        expectedTrailing: true,
      },
    ];

    for (const tc of cases) {
      const file = path.join(dir, `${tc.name}.jsonl`);
      await fs.writeFile(file, tc.content);
      const handle = await fs.open(file, 'r');
      const seen: Array<{ line: Buffer; index: number; isLast: boolean }> = [];
      try {
        const summary = await forEachHandleLine(handle, (line, index, isLast) => {
          seen.push({ line: Buffer.from(line), index, isLast });
        });
        expect(summary.lineCount).toBe(tc.expectedLines.length);
        expect(summary.hadTrailingNewline).toBe(tc.expectedTrailing);
        expect(summary.totalBytes).toBe(tc.content.length);
      } finally {
        await handle.close();
      }
      expect(seen.map((s) => s.line)).toEqual(tc.expectedLines);
      expect(seen.map((s) => s.index)).toEqual(tc.expectedLines.map((_, idx) => idx));
      expect(seen.map((s) => s.isLast)).toEqual(tc.expectedLines.map((_, idx) => idx === tc.expectedLines.length - 1));
    }
  });
});

describe('scanHandleForPattern', () => {
  it('detects patterns spanning the 64 KiB read chunk boundary and computes exact digest and line count', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'boundary.jsonl');
    const prefix = `${JSON.stringify({ pad: 'a'.repeat(65_510) })}\n`;
    const matchLine = `${JSON.stringify({ id: 'Bash_210' })}\n`;
    const payload = Buffer.from(prefix + matchLine, 'utf8');
    await fs.writeFile(file, payload);

    const handle = await fs.open(file, 'r');
    try {
      const summary = await scanHandleForPattern(handle, /"(?:id|tool_use_id)"\s*:\s*"[A-Za-z][A-Za-z0-9_-]*_\d+"/);
      expect(summary.patternMatched).toBe(true);
      expect(summary.lineCount).toBe(2);
      expect(summary.hadTrailingNewline).toBe(true);
      expect(summary.size).toBe(payload.length);
      expect(summary.digest).toBe(createHash('sha256').update(payload).digest('hex'));
    } finally {
      await handle.close();
    }
  });

  it('reports patternMatched=false and accurate counts when no match exists across multi-chunk content', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'nomatch.jsonl');
    const payload = Buffer.from(`${'中'.repeat(30_000)}\n{"id":"toolu_01AbC"}\n{"end":true}`, 'utf8');
    await fs.writeFile(file, payload);

    const handle = await fs.open(file, 'r');
    try {
      const summary = await scanHandleForPattern(handle, /"(?:id|tool_use_id)"\s*:\s*"[A-Za-z][A-Za-z0-9_-]*_\d+"/);
      expect(summary.patternMatched).toBe(false);
      expect(summary.lineCount).toBe(3);
      expect(summary.hadTrailingNewline).toBe(false);
      expect(summary.size).toBe(payload.length);
      expect(summary.digest).toBe(createHash('sha256').update(payload).digest('hex'));
    } finally {
      await handle.close();
    }
  });
});
