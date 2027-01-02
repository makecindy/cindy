import { spawn, type ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

import { capAppend, killProcessTree } from '../proc-util';

describe('capAppend', () => {
  it('caps accumulated output at the given limit', () => {
    expect(capAppend('', 'abc', 5)).toBe('abc');
    expect(capAppend('abc', 'defg', 5)).toBe('abcde');
    expect(capAppend('abcde', 'x', 5)).toBe('abcde');
  });
});

describe('killProcessTree', () => {
  it.runIf(process.platform === 'win32')(
    'win32: taskkill 对不存在的 pid 失败后回落 child.kill(Greptile P1 回归)',
    async () => {
      const kill = vi.fn();
      const fakeChild = { pid: 4_294_000_111, kill } as unknown as ChildProcess;
      killProcessTree(4_294_000_111, fakeChild);
      await vi.waitFor(() => expect(kill).toHaveBeenCalledWith('SIGKILL'), { timeout: 10_000 });
    },
    15_000,
  );

  it.runIf(process.platform === 'win32')(
    'win32: terminates a real child and grandchild tree via taskkill and settles true',
    async () => {
      const parentScript = [
        'const { spawn } = require("node:child_process");',
        'const grand = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });',
        'process.stdout.write(String(grand.pid) + "\\n");',
        'process.stdin.resume();',
      ].join(' ');
      const child = spawn(process.execPath, ['-e', parentScript], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      let grandchildPid: number | undefined;
      try {
        let buf = '';
        child.stdout!.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
        });
        await vi.waitFor(() => {
          const nl = buf.indexOf('\n');
          expect(nl).toBeGreaterThan(0);
          grandchildPid = Number(buf.slice(0, nl).trim());
          expect(Number.isSafeInteger(grandchildPid) && grandchildPid > 0).toBe(true);
        }, { timeout: 5_000 });

        const settled = await new Promise<boolean>((resolve) => {
          killProcessTree(child.pid, child, resolve);
        });
        expect(settled).toBe(true);
        await vi.waitFor(() => {
          let alive = true;
          try {
            process.kill(grandchildPid!, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
          }
          expect(alive).toBe(false);
        }, { timeout: 5_000 });
      } finally {
        try { child.kill('SIGKILL'); } catch {}
        if (grandchildPid) {
          try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
        }
      }
    },
    15_000,
  );

  it('falls back to child.kill when pid is missing', () => {
    const kill = vi.fn();
    killProcessTree(undefined, { kill } as unknown as ChildProcess);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });
});
