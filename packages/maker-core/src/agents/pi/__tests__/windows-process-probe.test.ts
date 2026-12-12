import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

import { describe, expect, it } from 'vitest';

import {
  readWindowsProcessCommandLine,
  readWindowsProcessStartTimeSec,
  readWindowsRecoveryProcessInventory,
} from '../windows-process-probe.js';

describe('windows-process-probe', () => {
  it('returns undefined on non-win32 platforms', () => {
    if (process.platform === 'win32') return;
    expect(readWindowsProcessStartTimeSec(process.pid)).toBeUndefined();
    expect(readWindowsProcessCommandLine(process.pid)).toBeUndefined();
    expect(readWindowsRecoveryProcessInventory(Date.now() + 5_000)).toBeUndefined();
  });

  it.skipIf(process.platform !== 'win32')(
    'reads start time, command line, and user process inventory natively on Windows without PowerShell',
    async () => {
      const expectedOwnStartSec = Math.round(Date.now() / 1_000 - process.uptime());
      const ownStartSec = readWindowsProcessStartTimeSec(process.pid);
      expect(typeof ownStartSec).toBe('number');
      expect(Math.abs((ownStartSec as number) - expectedOwnStartSec)).toBeLessThanOrEqual(5);

      const ownCmd = readWindowsProcessCommandLine(process.pid);
      expect(ownCmd).toEqual(expect.objectContaining({ status: 'text' }));
      if (ownCmd?.status === 'text') {
        expect(ownCmd.text.length).toBeGreaterThan(0);
      }

      const marker = `cindy-win32-probe-${randomUUID()}`;
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', marker], {
        stdio: 'ignore',
        windowsHide: true,
      });
      try {
        await once(child, 'spawn');
        const childPid = child.pid!;
        expect(childPid).toBeGreaterThan(0);

        const childStartSec = readWindowsProcessStartTimeSec(childPid);
        expect(typeof childStartSec).toBe('number');
        expect(Math.abs((childStartSec as number) - Math.round(Date.now() / 1_000))).toBeLessThanOrEqual(10);

        const childCmd = readWindowsProcessCommandLine(childPid);
        expect(childCmd?.status).toBe('text');
        if (childCmd?.status === 'text') {
          expect(childCmd.text).toContain(marker);
        }

        const inventory = readWindowsRecoveryProcessInventory(Date.now() + 5_000);
        expect(Array.isArray(inventory)).toBe(true);
        expect(inventory!.some((command) => command.includes(marker))).toBe(true);

        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;

        expect(readWindowsProcessStartTimeSec(childPid)).toBeNull();
        expect(readWindowsProcessCommandLine(childPid)).toEqual({ status: 'unreadable' });
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            void 0;
          }
        }
      }

      expect(readWindowsProcessStartTimeSec(0)).toBeNull();
      expect(readWindowsProcessStartTimeSec(-1)).toBeNull();
      expect(readWindowsProcessStartTimeSec(99_999_999)).toBeNull();
      expect(readWindowsProcessCommandLine(0)).toEqual({ status: 'unreadable' });
      expect(readWindowsProcessCommandLine(99_999_999)).toEqual({ status: 'unreadable' });
      expect(readWindowsRecoveryProcessInventory(Date.now() - 1)).toBeNull();
    },
  );
});
