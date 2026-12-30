import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);

it.runIf(process.platform === 'darwin')('stops late H.264 streams without stopping their replacements', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-h264-lifetime-'));
  try {
    const source = fileURLToPath(new URL('../../native-macos/H264StreamLifetime.test.m', import.meta.url));
    const binary = path.join(directory, 'lifetime');
    await run('/usr/bin/clang', ['-fobjc-arc', '-fblocks', '-framework', 'Foundation', source, '-o', binary]);
    const { stderr } = await run(binary, [], { cwd: directory });
    expect(stderr).toBe('');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
