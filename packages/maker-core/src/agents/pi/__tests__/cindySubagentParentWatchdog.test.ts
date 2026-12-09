import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CINDY_SUBAGENT_PARENT_PID_ENV,
  CINDY_SUBAGENT_PARENT_WATCHDOG_INTERVAL_MS,
  CINDY_SUBAGENT_PARENT_WATCHDOG_SOURCE,
} from '../cindy-subagent-source.js';

const PI_BINARY = process.env.CINDY_TEST_PI_BINARY || path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../../apps/pi-bin',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'pi.exe' : 'pi',
);
const piBinaryAvailable = existsSync(PI_BINARY);

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];

function track<T extends ChildProcess>(child: T): T {
  spawned.push(child);
  return child;
}

afterEach(async () => {
  for (const child of spawned.splice(0)) {
    try {
      child.kill('SIGKILL');
    } catch {
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function exitInfo(child: ChildProcess): { code: number | null } | null {
  return child.exitCode === null && child.signalCode === null ? null : { code: child.exitCode };
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (exitInfo(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function waitForStdout(child: ChildProcess, needle: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let seen = '';
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      seen += chunk;
      if (seen.includes(needle)) {
        clearTimeout(timer);
        resolve(true);
      }
    });
  });
}

async function writeWatchdogHarness(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'cindy-subagent-watchdog-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'watchdog.mjs');
  await writeFile(
    file,
    `${CINDY_SUBAGENT_PARENT_WATCHDOG_SOURCE}
installParentWatchdog();
const busy = setTimeout(function () {}, 120000);
process.stdout.write('ready\\n');
`,
    'utf8',
  );
  return file;
}

function spawnFakeParent(): ChildProcess {
  return track(
    spawn(process.execPath, ['-e', 'setTimeout(function () {}, 120000)'], { stdio: 'ignore' }),
  );
}

describe('cindy-subagent parent watchdog (executed)', () => {
  it('父进程被强杀后子代理自己退出,不留孤儿烧额度', async () => {
    const file = await writeWatchdogHarness();
    const parent = spawnFakeParent();
    expect(parent.pid).toBeGreaterThan(0);

    const child = track(
      spawn(process.execPath, [file], {
        env: { ...process.env, [CINDY_SUBAGENT_PARENT_PID_ENV]: String(parent.pid) },
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    expect(await waitForStdout(child, 'ready', 10_000)).toBe(true);

    await sleep(CINDY_SUBAGENT_PARENT_WATCHDOG_INTERVAL_MS * 1.5);
    expect(exitInfo(child)).toBeNull();

    parent.kill('SIGKILL');
    await waitForExit(parent, 5_000);

    expect(await waitForExit(child, 15_000)).toBe(true);
    expect(child.exitCode).toBe(0);
  }, 40_000);

  it.skipIf(!piBinaryAvailable || process.platform === 'win32')(
    'a real Pi child exits on stdin EOF when its runner is SIGKILLed',
    async () => {
      const dir = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'cindy-pi-eof-')));
      tempDirs.push(dir);
      const home = path.join(dir, 'home');
      const agentDir = path.join(dir, 'agent');
      await mkdir(home, { recursive: true });
      await mkdir(agentDir, { recursive: true });
      const pidFile = path.join(dir, 'pi-pid');
      const harness = path.join(dir, 'fake-runner.cjs');
      await writeFile(harness, [
        "'use strict';",
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        `const child = spawn(${JSON.stringify(PI_BINARY)}, ['--mode', 'rpc', '--no-approve', '--no-extensions'], {`,
        "  stdio: ['pipe', 'pipe', 'pipe'],",
        "  detached: process.platform !== 'win32',",
        `  cwd: ${JSON.stringify(dir)},`,
        `  env: Object.assign({}, process.env, { PI_OFFLINE: '1', HOME: ${JSON.stringify(home)}, USERPROFILE: ${JSON.stringify(home)}, PI_CODING_AGENT_DIR: ${JSON.stringify(agentDir)} }),`,
        '});',
        'child.stdout.on(\'data\', () => {});',
        'child.stderr.on(\'data\', () => {});',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        "process.stdout.write('ready\\n');",
        'setInterval(() => {}, 1000);',
      ].join('\n'));

      const runner = track(spawn(process.execPath, [harness], { stdio: ['ignore', 'pipe', 'pipe'] }));
      expect(await waitForStdout(runner, 'ready', 20_000)).toBe(true);

      const piPid = Number(await readFile(pidFile, 'utf8'));
      expect(Number.isSafeInteger(piPid)).toBe(true);
      await sleep(1_000);
      expect(() => process.kill(piPid, 0)).not.toThrow();

      runner.kill('SIGKILL');
      await waitForExit(runner, 10_000);

      let gone = false;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        try {
          process.kill(piPid, 0);
        } catch (error) {
          gone = (error as NodeJS.ErrnoException).code === 'ESRCH';
          if (gone) break;
        }
        await sleep(250);
      }
      if (!gone) {
        try { process.kill(piPid, 'SIGKILL'); } catch { }
      }
      expect(gone).toBe(true);
    },
    60_000,
  );

  it('没拿到父 pid 时不装看门狗(不影响独立运行的 pi)', async () => {
    const file = await writeWatchdogHarness();
    const env = { ...process.env };
    delete env[CINDY_SUBAGENT_PARENT_PID_ENV];

    const child = track(spawn(process.execPath, [file], { env, stdio: ['ignore', 'pipe', 'pipe'] }));
    expect(await waitForStdout(child, 'ready', 10_000)).toBe(true);

    await sleep(CINDY_SUBAGENT_PARENT_WATCHDOG_INTERVAL_MS * 1.5);
    expect(exitInfo(child)).toBeNull();
  }, 30_000);
});
