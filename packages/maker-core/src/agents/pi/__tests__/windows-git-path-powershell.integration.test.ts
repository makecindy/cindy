import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  buildWindowsPathKindProbeScript,
  countWindowsPowerShellDiagnostics,
} from '../windows-git-path-powershell.js';

// Tier: explicit maker-core integration; these cases launch real Windows PowerShell processes.
const PATH_PROBE_TEST_PROCESS_TIMEOUT_MS = 60_000;

describe('Windows Git PATH PowerShell process integration', () => {
  it.runIf(process.platform === 'win32').each([0, 2_000])(
    'executes grouped path probes in Windows PowerShell with %i ms child delay',
    (delayMs) => {
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
      if (!systemRoot) throw new Error('Windows system root is unavailable');
      const tempRoot = mkdtempSync(path.join(tmpdir(), 'cindy-git-path-'));
      try {
        const staleRoot = path.join(tempRoot, 'stale-git');
        const validRoot = path.join(tempRoot, '有效 Git');
        const validCmd = path.join(validRoot, 'cmd');
        const validGit = path.join(validCmd, 'git.exe');
        mkdirSync(validCmd, { recursive: true });
        writeFileSync(validGit, '');
        const groups = [
          { paths: [path.join(staleRoot, 'cmd'), path.join(staleRoot, 'cmd', 'git.exe')] },
          { paths: [validCmd, validGit] },
        ];
        const runProbe = (script: string, childDelayMs = delayMs) => {
          // Inject latency in the real nested command, without adding a production
          // delay hook. This deterministically exercises the old 1250ms cutoff.
          const encoded = script.match(/\$probeCommand = '([^']+)'/)?.[1];
          if (!encoded) throw new Error('Missing nested probe command');
          const delayedCommand = Buffer.from(
            `Start-Sleep -Milliseconds ${childDelayMs}\n${Buffer.from(encoded, 'base64').toString('utf16le')}`,
            'utf16le',
          ).toString('base64');
          const label = `[windows-git-path-test] child-delay=${childDelayMs}ms`;
          const instrumentedScript = [
            `[Console]::Error.WriteLine('${label} START coordinator')`,
            script.replace(encoded, delayedCommand),
            `[Console]::Error.WriteLine('${label} END coordinator')`,
          ].join('\n');
          const started = performance.now();
          console.info(`${label} START process (timeout=${PATH_PROBE_TEST_PROCESS_TIMEOUT_MS}ms)`);
          try {
            return execFileSync(
              path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
              ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', instrumentedScript],
              {
                encoding: 'utf8',
                input: Buffer.from(JSON.stringify(groups), 'utf8'),
                stdio: ['pipe', 'pipe', 'inherit'],
                timeout: PATH_PROBE_TEST_PROCESS_TIMEOUT_MS,
                windowsHide: true,
              },
            );
          } finally {
            console.info(`${label} END process (${Math.round(performance.now() - started)}ms)`);
          }
        };
        if (delayMs > 0) {
          // Outlive even the outer deadline, so scheduler pauses cannot make the
          // negative case complete before the coordinator observes expiry.
          const expired = runProbe(
            buildWindowsPathKindProbeScript(4, 10_000, 2),
            PATH_PROBE_TEST_PROCESS_TIMEOUT_MS * 2,
          );
          expect(expired).toMatch(/__CINDY_WINDOWS_GIT_PATH_DIAGNOSTIC__\tpath-process-(timeout|budget)/);
          expect(expired).not.toContain(`F\t${Buffer.from(validGit, 'utf16le').toString('base64')}`);
        }

        // Correctness needs startup headroom at BOTH timeout layers. Production
        // callers retain their default 1250ms child budget and 3000ms outer budget.
        // On a loaded CI shard a nested powershell.exe has taken >9.5s just to start
        // (the coordinator's own startup and teardown are also outside its budget),
        // so the positive case waits up to 30s per child while the outer deadline
        // stays well above the coordinator budget at 60s.
        const output = runProbe(buildWindowsPathKindProbeScript(4, 30_000, 2, { operationTimeoutMs: 30_000 }));

        expect(output).toContain(`D\t${Buffer.from(validCmd, 'utf16le').toString('base64')}`);
        expect(output).toContain(`F\t${Buffer.from(validGit, 'utf16le').toString('base64')}`);
        expect(output).not.toContain(Buffer.from(path.join(staleRoot, 'cmd'), 'utf16le').toString('base64'));
        expect(countWindowsPowerShellDiagnostics(output)).toBe(0);
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    },
    PATH_PROBE_TEST_PROCESS_TIMEOUT_MS * 2 + 10_000,
  );

  // Regression: #6117 CI left a real child alive when the separate CIM cleanup
  // timed out. Exercise the production coordinator and keep the OS liveness
  // assertion; source-contract tests above cannot validate a Windows Job Object.
  // Tier: existing native Windows unit probe; macOS/Linux explicitly skip it.
  it.runIf(process.platform === 'win32').each(['terminated', 'exited'] as const)(
    'reaps live probe descendants when the coordinator is %s',
    async (exitMode) => {
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
      if (!systemRoot) throw new Error('Windows system root is unavailable');
      const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const productionScript = buildWindowsPathKindProbeScript(2, 30_000, 1, { operationTimeoutMs: 30_000 });
      const encoded = productionScript.match(/\$probeCommand = '([^']+)'/)?.[1];
      if (!encoded) throw new Error('Missing nested probe command');
      const sleepingCommand = Buffer.from('Start-Sleep -Seconds 120', 'utf16le').toString('base64');
      // Instrument the existing spawn boundary, never a production delay hook.
      // Publish the real child PID before terminating/exiting the coordinator.
      const script = productionScript.replace(encoded, sleepingCommand).replace(
        '[void]$process.Start()',
        [
          '[void]$process.Start()',
          '[Console]::Out.WriteLine("child=" + $process.Id)',
          '[Console]::Out.Flush()',
          ...(exitMode === 'exited' ? ['exit 0'] : []),
        ].join('\n'),
      );
      let childPid: number | undefined;
      let childGone = false;
      let coordinator: ReturnType<typeof spawn> | undefined;
      try {
        coordinator = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        const coordinatorExit = new Promise<void>((resolve) => {
          coordinator?.once('exit', () => resolve());
        });
        coordinator.stdin?.end(JSON.stringify([{ paths: ['unused-one', 'unused-two'] }]));
        let output = '';
        let errors = '';
        coordinator.stdout?.setEncoding('utf8');
        coordinator.stdout?.on('data', (chunk: string) => { output += chunk; });
        coordinator.stderr?.setEncoding('utf8');
        coordinator.stderr?.on('data', (chunk: string) => { errors += chunk; });
        await vi.waitFor(() => {
          childPid = Number(output.match(/child=(\d+)/)?.[1]);
          expect(Number.isInteger(childPid) && childPid > 0, JSON.stringify({ output, errors })).toBe(true);
        }, { timeout: PATH_PROBE_TEST_PROCESS_TIMEOUT_MS, interval: 50 });
        if (exitMode === 'terminated') expect(coordinator.kill()).toBe(true);
        await coordinatorExit;

        // Probe the actual OS process directly, without another cold PowerShell
        // startup. Only ESRCH proves absence; permission or other errors fail.
        await vi.waitFor(() => {
          let exists = true;
          try {
            process.kill(childPid!, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            exists = false;
          }
          expect(exists, JSON.stringify({ coordinatorPid: coordinator?.pid, childPid, output, errors })).toBe(false);
        }, { timeout: 8_000, interval: 50 });
        childGone = true;
      } finally {
        // Only this fixture's live coordinator is owned. A completed PID can
        // already be reused; do not send taskkill to it after a successful exit.
        if (coordinator && coordinator.exitCode === null && coordinator.signalCode === null) coordinator.kill();
        if (childPid && !childGone) {
          spawnSync('taskkill.exe', ['/PID', String(childPid), '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5_000 });
        }
      }
    },
    PATH_PROBE_TEST_PROCESS_TIMEOUT_MS + 15_000,
  );
});
