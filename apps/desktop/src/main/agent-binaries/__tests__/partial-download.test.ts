import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { discardPartialDownload, downloadDiscardingRejected, type RunDownload } from '../partial-download.js';

let base = '';
let outside = '';
let engineRoot = '';

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'partial-download-'));
  outside = path.join(base, 'outside');
  engineRoot = path.join(base, 'engines');
  fs.mkdirSync(outside);
});

afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

function savePartial(target: string, etag = '"v1"'): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(`${target}.part`, 'half');
  fs.writeFileSync(`${target}.meta.json`, JSON.stringify({
    version: 1, url: 'https://cdn.test/x', totalSize: 8, sha256: 'a'.repeat(64), etag, lastModified: null, createdAt: '', updatedAt: '',
  }));
}

it('discards inside an engine root that the user moved with a link', () => {
  fs.symlinkSync(outside, engineRoot, 'junction');
  const target = path.join(engineRoot, 'codex', '1.0.0', 'codex.gz');
  savePartial(target);
  discardPartialDownload(engineRoot, target);
  expect(fs.readdirSync(path.dirname(target))).toEqual([]);
});

it('starts over without touching files behind a link when the saved record cannot be sent', async () => {
  fs.mkdirSync(engineRoot);
  fs.symlinkSync(outside, path.join(engineRoot, 'codex'), 'junction');
  const target = path.join(engineRoot, 'codex', '1.0.0', 'codex.gz');
  savePartial(target, '"v1"\nx');
  const run = vi.fn<RunDownload>().mockRejectedValue(new Error('stopped'));
  const options = { url: 'https://cdn.test/x', targetPath: target, sha256: 'a'.repeat(64) };

  await expect(downloadDiscardingRejected(engineRoot, options, run)).rejects.toThrow('stopped');
  expect(run).toHaveBeenCalledWith({ ...options, resume: false });
  expect(fs.existsSync(`${target}.part`)).toBe(true);
});

it('keeps the new download resumable once the unusable record is gone', async () => {
  const target = path.join(engineRoot, 'codex', '1.0.0', 'codex.gz');
  savePartial(target, '"v1"\nx');
  const run = vi.fn<RunDownload>().mockRejectedValue(new Error('stopped'));
  const options = { url: 'https://cdn.test/x', targetPath: target, sha256: 'a'.repeat(64) };

  await expect(downloadDiscardingRejected(engineRoot, options, run)).rejects.toThrow('stopped');
  expect(run).toHaveBeenCalledWith(options);
  expect(fs.readdirSync(path.dirname(target))).toEqual([]);
});
