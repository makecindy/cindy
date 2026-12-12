import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { BackgroundJobExitEvent } from '../../controller/backgroundJobWakeup';
import { runOnce, ShellSession } from '../shell';

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-shell-output-')));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function emitCJK(count: number): string {
  return `"${process.execPath}" -e "process.stdout.write('\\u4e2d'.repeat(${count}))"`;
}

describe('shell 输出截断处的 UTF-8 字符边界', () => {
  it('runOnce 丢弃最早的输出后，剩余输出从完整字符开始', async () => {
    const result = await runOnce(emitCJK(3 * 1024 * 1024), { cwd: root });
    expect(result.exitCode).toBe(0);
    expect(result.output.length).toBeGreaterThan(8 * 1024 * 1024 - 256 * 1024);
    expect(result.output.length).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(result.output.length % 3).toBe(0);
    expect(result.output.toString('utf8')).not.toContain('\uFFFD');
  });

  it('readBackground 分页读取不把多字节字符切在页边界', async () => {
    const exited = Promise.withResolvers<BackgroundJobExitEvent>();
    const session = new ShellSession({
      workingDir: root,
      isAllowedCwd: () => true,
      tempDir: path.join(root, 'bg'),
      onBackgroundJobExit: exited.resolve,
    });
    try {
      const count = Math.floor(4 * 1024 * 1024 / 3) + 2;
      const started = await session.startBackground(emitCJK(count), root);
      expect(started.isError).toBeFalsy();
      const id = /bash_[0-9a-f]{8}/.exec(started.text)![0]!;
      await expect(exited.promise).resolves.toMatchObject({ id, exitCode: 0, errored: false });
      const first = await session.readBackground(id);
      const second = await session.readBackground(id);
      expect(first.text).toContain('<status>completed</status>');
      expect(first.text).not.toContain('\uFFFD');
      expect(second.text).toMatch(/<output>\n中中\n<\/output>/);
    } finally {
      await session.close();
    }
  });
});
