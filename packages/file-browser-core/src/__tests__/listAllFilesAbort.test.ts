import { getEventListeners } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listAllFiles } from '../listAllFiles.js';

async function createFakeRg(dir: string, pidFile: string, mode: 'hang' | 'fast'): Promise<string> {
  const scriptPath = path.join(dir, `fake-rg-${mode}.mjs`);
  const body =
    mode === 'hang'
      ? [
          `import { writeFileSync } from 'node:fs';`,
          `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');`,
          `process.stdout.write('started.txt\\0');`,
          `setInterval(() => {}, 60000);`,
        ].join('\n')
      : [
          `process.stdout.write('a.txt\\0b.txt\\0');`,
          `process.exit(0);`,
        ].join('\n');
  if (process.platform === 'win32') {
    await writeFile(scriptPath, body, 'utf8');
    const cmdPath = path.join(dir, `fake-rg-${mode}.cmd`);
    await writeFile(cmdPath, `@"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  await writeFile(scriptPath, `#!${process.execPath}\n${body}\n`, 'utf8');
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('listAllFiles AbortSignal support', () => {
  let tmpDir = '';

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fbc-list-abort-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('rejects immediately when signal is already aborted without spawning rg or leaking listeners', async () => {
    const pidFile = path.join(tmpDir, 'should-not-exist.pid');
    const rgPath = await createFakeRg(tmpDir, pidFile, 'hang');
    const controller = new AbortController();
    controller.abort();

    await expect(
      listAllFiles({ workdir: tmpDir, rgPath, signal: controller.signal }),
    ).rejects.toThrow('listAllFiles aborted');

    await expect(readFile(pidFile, 'utf8')).rejects.toThrow();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  // symlink-platform-skip: Windows cannot spawn a .cmd shim directly without a shell.
  it.skipIf(process.platform === 'win32')('kills in-flight rg promptly on abort and removes abort listener', async () => {
    const pidFile = path.join(tmpDir, 'rg.pid');
    const rgPath = await createFakeRg(tmpDir, pidFile, 'hang');
    const controller = new AbortController();

    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const listing = listAllFiles({
      workdir: tmpDir,
      rgPath,
      signal: controller.signal,
      accepts: (relPath) => {
        if (relPath === 'started.txt') markStarted();
        return true;
      },
    });

    await started;
    const rgPid = Number((await readFile(pidFile, 'utf8')).trim());
    expect(Number.isInteger(rgPid) && rgPid > 0).toBe(true);

    controller.abort();
    await expect(listing).rejects.toThrow('listAllFiles aborted');

    expect(isProcessAlive(rgPid)).toBe(false);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  // symlink-platform-skip: Windows cannot spawn a .cmd shim directly without a shell.
  it.skipIf(process.platform === 'win32')('does not accumulate abort listeners across repeated completions', async () => {
    const rgPath = await createFakeRg(tmpDir, path.join(tmpDir, 'unused.pid'), 'fast');
    const controller = new AbortController();

    for (let i = 0; i < 6; i++) {
      const result = await listAllFiles({
        workdir: tmpDir,
        rgPath,
        signal: controller.signal,
      });
      expect(result.files).toEqual(['a.txt', 'b.txt']);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    }
  });

  it('does not accumulate abort listeners across repeated spawn errors', async () => {
    const missingRg = path.join(tmpDir, 'nonexistent-rg-binary');
    const controller = new AbortController();

    for (let i = 0; i < 3; i++) {
      await expect(
        listAllFiles({
          workdir: tmpDir,
          rgPath: missingRg,
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    }
  });
});
