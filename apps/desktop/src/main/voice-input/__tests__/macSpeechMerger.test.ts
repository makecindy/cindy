import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);

it.skipIf(process.platform !== 'darwin')(
  'merges overlapping live and accurate macOS speech segments without losing or repeating text',
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'cindy-speech-merger-'));
    try {
      const native = path.resolve(import.meta.dirname, '../../../../native/voice-input');
      const tests = path.join(native, 'macos-speech-recognition-helper.test.swift');
      const main = path.join(directory, 'main.swift');
      const binary = path.join(directory, 'merger-test');
      await copyFile(path.join(native, 'macos-speech-recognition-helper.swift'), main);
      await exec('swiftc', ['-D', 'MAC_SPEECH_MERGER_TEST', main, tests, '-o', binary], { timeout: 120_000 });
      const { stdout } = await exec(binary, [], { timeout: 5000 });
      expect(stdout.trim().split('\n')).toEqual(['checked 43 snapshots', 'orders 23286 mismatches 0']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  130_000,
);
