import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ShellSession } from '../shell';

describe.skipIf(process.platform !== 'win32')('Windows background shell', () => {
  it('captures stdout and stderr from a real background command', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'shell-windows-output-'));
    let exited!: () => void;
    const done = new Promise<void>(resolve => { exited = resolve; });
    const session = new ShellSession({ workingDir: dir, tempDir: dir, isAllowedCwd: () => true,
      backgroundWorkTimeoutMs: 0, onBackgroundJobExit: () => exited() });
    try {
      const started = await session.startBackground('echo stdout-line; echo stderr-line >&2', dir);
      expect(started.isError).toBe(false);
      const id = started.text.match(/ID: (bash_[a-f0-9]+)/)?.[1];
      expect(id).toBeDefined();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([done, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('background command timed out')), 10_000); })]);
      } finally { clearTimeout(timer); }
      const result = await session.readBackground(id!);
      expect(result.text).toContain('<exit_code>0</exit_code>');
      expect(result.text).toContain('stdout-line');
      expect(result.text).toContain('stderr-line');
    } finally {
      await session.close();
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 20_000);
});
