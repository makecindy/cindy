import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyPersistentPrecheckHookFailure,
  isTransientPrecheckHookFailure,
} from '@cindy/maker-scheduler';
import { configurePreRunPosixLauncher, configurePreRunWindowsJobAddon } from '../pre-run-hook.js';
import {
  executePreRunHook,
  formatPreRunHookFailure,
  legacyNodeExecutable,
  resolveHookNodeEnv,
} from '../pre-run-hook.js';

if (process.platform === 'win32') {
  configurePreRunWindowsJobAddon(path.resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node'));
} else {
  configurePreRunPosixLauncher(path.resolve('native/posix-scope-launcher/dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher'));
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    stat: async (file: string) => {
      if (file === '/opt/homebrew/bin/node' || file === '/usr/local/bin/node') throw new Error('not installed');
      return fs.stat(file);
    },
  };
});

const stdinPayload = {
  event: 'schedule-pre-run', scheduleId: 's', scheduleName: 'PR', runId: 'r', firedAt: 1, webhookHealthy: true,
} as const;

describe('PR gate tool lookup', () => {
  let home: string;
  let nodeBin: string;
  let bin: string;
  let command: string;
  let env: NodeJS.ProcessEnv;
  const run = (cmd = command) => executePreRunHook({ command: cmd, env, stdinPayload });

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'pr gate '));
    nodeBin = path.join(home, '.local', 'node', 'bin');
    bin = path.join(home, '.local', 'bin');
    mkdirSync(nodeBin, { recursive: true });
    mkdirSync(bin);
    const wrapper = path.join(home, 'pr-node.cjs');
    command = `node "${wrapper}" pr-heartbeat-gate.mjs https://github.com/org/repo/pull/42`;
    env = { HOME: path.join(home, 'elsewhere'), PATH: path.join(home, 'empty') };
    writeFileSync(wrapper, `
      console.log(process.env.PATH);
      if (process.env.CINDY_PR_WEBHOOK_HEALTHY !== '1') process.exit(3);
      if (process.env.QUERY && require('node:child_process').spawnSync('gh', ['--version']).status !== 0) process.exit(1);
      console.log('CINDY_PRECHECK_OK');
      process.exit(process.env.QUERY ? 0 : 2);
    `);
    const account = os.userInfo();
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...account, homedir: home });
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: 'test' });
  });

  afterEach(() => {
    Reflect.deleteProperty(process.versions, 'electron');
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('preserves an existing Node and the skip protocol', async () => {
    env.PATH = path.dirname(process.execPath);
    const result = await run();
    expect(result).toMatchObject({ decision: 'skip', exitCode: 2, checkSucceeded: true });
    expect(result.stdout.split(/\r?\n/)[0]).toBe(env.PATH);
    expect(env.CINDY_PR_WEBHOOK_HEALTHY).toBeUndefined();
  });

  describe.skipIf(process.platform === 'win32')('POSIX shell', () => {
    function installNode(dir = nodeBin) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    }
    function installGh(dir = bin) {
      writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }

    it.each(['neither', 'node', 'gh', 'both'])('resolves missing tools with %s on PATH', async (present) => {
      installNode();
      installGh();
      const existing = path.join(home, 'existing');
      mkdirSync(existing);
      if (present === 'node' || present === 'both') installNode(existing);
      if (present === 'gh' || present === 'both') installGh(existing);
      env.PATH = existing;
      env.QUERY = '1';
      const result = await run();
      expect(result).toMatchObject({ decision: 'run', exitCode: 0, checkSucceeded: true });
      const expected = [existing];
      if (present === 'neither' || present === 'gh') expected.push(nodeBin);
      if (present === 'neither' || present === 'node') expected.push(bin);
      expect(result.stdout.split('\n')[0]).toBe(expected.join(':'));
      expect(env.PATH).toBe(existing);
    });

    it('keeps earlier fallbacks and avoids duplicating a shared bin', async () => {
      installNode(bin);
      installGh();
      env.QUERY = '1';
      expect((await run()).stdout.split('\n')[0]).toBe(`${env.PATH}:${bin}`);
      const volta = path.join(home, '.volta', 'bin');
      installNode(volta);
      expect((await run()).stdout.split('\n')[0]).toBe(`${env.PATH}:${volta}:${bin}`);
    });

    it('fails on unavailable tools and recovers without changing a normal skip', async () => {
      installGh();
      expect(await run()).toMatchObject({ decision: 'block', exitCode: 127 });
      installNode();
      chmodSync(path.join(bin, 'gh'), 0o644);
      expect(await run()).toMatchObject({ decision: 'skip', checkSucceeded: true });
      env.QUERY = '1';
      expect(await run()).toMatchObject({ decision: 'block', exitCode: 1 });
      chmodSync(path.join(bin, 'gh'), 0o755);
      expect((await run()).decision).toBe('run');
    });

    it('does not extend unrelated, compound or overridden hooks', async () => {
      installNode();
      installGh();
      expect((await run('node -v')).exitCode).toBe(127);
      expect((await run(command + ' && echo done')).exitCode).toBe(127);
      env.PR_SNAPSHOT_SCRIPT = './custom.mjs';
      expect((await run()).exitCode).toBe(127);
    });

    it('does not use a caller-provided gh when the account is unavailable', async () => {
      const callerBin = path.join(env.HOME!, '.local', 'bin');
      mkdirSync(callerBin, { recursive: true });
      installGh(callerBin);
      installNode();
      env.PATH = nodeBin;
      env.QUERY = '1';
      vi.mocked(os.userInfo).mockImplementation(() => { throw new Error('no account'); });
      expect(await run()).toMatchObject({ decision: 'block', exitCode: 1 });
    });

    it('ignores caller HOME, unsafe account paths and non-executables', async () => {
      installNode(path.join(env.HOME!, '.local', 'node', 'bin'));
      installNode(path.join(env.HOME!, '.volta', 'bin'));
      installNode();
      chmodSync(path.join(nodeBin, 'node'), 0o644);
      expect((await run()).exitCode).toBe(127);
      chmodSync(path.join(nodeBin, 'node'), 0o755);
      for (const homedir of [`${home}:/tmp`, `${home}/../${path.basename(home)}`, 'relative']) {
        vi.mocked(os.userInfo).mockReturnValue({ ...os.userInfo(), homedir });
        expect((await run()).exitCode).toBe(127);
      }
    });

    it('preserves trailing whitespace in POSIX PATH entries for Node lookup and xdt-node', async () => {
      const spacedDir = path.join(home, 'portable-node ');
      installNode(spacedDir);
      const expectedNode = path.join(spacedDir, 'node');
      const spacedEnv = { PATH: spacedDir };

      expect(await legacyNodeExecutable(spacedEnv, { fallbackDirs: [] })).toBe(expectedNode);
      const resolved = await resolveHookNodeEnv(spacedEnv, { fallbackDirs: [], skipCache: true });
      expect(resolved.executable).toBe(expectedNode);
      expect(resolved.env).toBe(spacedEnv);

      const xdtResult = await executePreRunHook({
        command: 'xdt-node -e "process.stdout.write(process.env.CINDY_HOOK_NODE || \'\')"',
        env: spacedEnv,
        stdinPayload,
      });
      expect(xdtResult).toMatchObject({
        status: 'passed',
        decision: 'run',
        exitCode: 0,
        stdout: expectedNode,
      });
    });
  });

  describe.runIf(process.platform === 'win32')('Windows packaged Electron missing-Node detection and recovery', () => {
    let emptyDir: string;

    beforeEach(() => {
      emptyDir = path.join(home, 'empty-win-path');
      mkdirSync(emptyDir, { recursive: true });
      env = { PATH: emptyDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    });

    function installNodeCmdShim(dir: string, filename = 'node.cmd') {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, filename), `@echo off\r\n"${process.execPath}" %*\r\n`, 'utf8');
    }

    it('reports readable missing-Node guidance, decodes localized stderr without mojibake, and classifies as command-not-found', async () => {
      const result = await run();
      expect(result).toMatchObject({
        status: 'failed',
        decision: 'block',
        exitCode: 1,
      });
      expect(result.stderr).not.toContain('\uFFFD');
      expect(result.error).toMatch(/Node\.js 18\+.*PATH.*restart Cindy/i);
      expect(formatPreRunHookFailure(result)).toMatch(/pre-run hook failed: .*Node\.js 18\+.*PATH/i);
      expect(isTransientPrecheckHookFailure(result)).toBe(false);
      expect(classifyPersistentPrecheckHookFailure(result)).toBe('command-not-found');
    });

    it('recognizes Windows PATHEXT shims, recovers without stale negative cache, and preserves real script failures when Node exists', async () => {
      env = { Path: emptyDir, PathExt: '.CMD;.EXE' };
      expect((await resolveHookNodeEnv(env, { prGate: true })).executable).toBeUndefined();
      const missing = await run();
      expect(missing.error).toMatch(/Node\.js 18\+/i);

      installNodeCmdShim(emptyDir, 'node.cmd');
      expect((await resolveHookNodeEnv(env, { prGate: true })).executable).toBe(path.join(emptyDir, 'node.cmd'));
      const recovered = await run();
      expect(recovered).toMatchObject({ decision: 'skip', exitCode: 2, checkSucceeded: true });

      env = { Path: emptyDir, PathExt: '.CMD;.EXE', QUERY: '1' };
      const scriptFailure = await run();
      expect(scriptFailure).toMatchObject({ status: 'failed', decision: 'block', exitCode: 1 });
      expect(scriptFailure.error).toBeUndefined();
    });

    it('respects PATHEXT restrictions and protects explicit Node paths and compound custom commands', async () => {
      mkdirSync(path.join(emptyDir, 'node.exe'), { recursive: true });
      writeFileSync(path.join(emptyDir, 'node'), 'not-win32-exec', 'utf8');
      installNodeCmdShim(emptyDir, 'node.bat');

      expect((await resolveHookNodeEnv({ PATH: emptyDir, PATHEXT: '.EXE' }, { prGate: true, skipCache: true })).executable).toBeUndefined();
      expect((await resolveHookNodeEnv({ PATH: emptyDir, PATHEXT: '.BAT;.EXE' }, { prGate: true, skipCache: true })).executable).toBe(
        path.join(emptyDir, 'node.bat'),
      );

      const explicitNodeCmd = `"${process.execPath}" "${path.join(home, 'pr-node.cjs')}" pr-heartbeat-gate.mjs https://github.com/org/repo/pull/42`;
      const explicitResult = await run(explicitNodeCmd);
      expect(explicitResult).toMatchObject({ decision: 'skip', exitCode: 2, checkSucceeded: true });

      const compoundCmd = `set "PATH=${path.dirname(process.execPath)};%PATH%" && ${command}`;
      const compoundResult = await run(compoundCmd);
      expect(compoundResult).toMatchObject({ decision: 'skip', exitCode: 2, checkSucceeded: true });
    });

    it('preserves real script failures when portable Node exists in cwd or a relative PATH entry', async () => {
      const cwdWithNode = path.join(home, 'portable-cwd');
      installNodeCmdShim(cwdWithNode, 'node.cmd');
      const cwdResult = await executePreRunHook({
        command: 'node -e "console.error(\'script failed from cwd\'); process.exit(1)"',
        cwd: cwdWithNode,
        env,
        stdinPayload,
      });
      expect(cwdResult).toMatchObject({ status: 'failed', decision: 'block', exitCode: 1 });
      expect(cwdResult.error).toBeUndefined();
      expect(cwdResult.stderr).toContain('script failed from cwd');
      expect(formatPreRunHookFailure(cwdResult)).toContain('script failed from cwd');
      expect(formatPreRunHookFailure(cwdResult)).not.toMatch(/Node\.js 18\+/i);
      expect(classifyPersistentPrecheckHookFailure(cwdResult)).toBeNull();

      const cwdWithRelativePathNode = path.join(home, 'relative-path-cwd');
      installNodeCmdShim(path.join(cwdWithRelativePathNode, 'rel-node'), 'node.cmd');
      const relativeResult = await executePreRunHook({
        command: 'node -e "console.error(\'script failed from rel path\'); process.exit(1)"',
        cwd: cwdWithRelativePathNode,
        env: { PATH: `${emptyDir};rel-node`, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        stdinPayload,
      });
      expect(relativeResult).toMatchObject({ status: 'failed', decision: 'block', exitCode: 1 });
      expect(relativeResult.error).toBeUndefined();
      expect(relativeResult.stderr).toContain('script failed from rel path');
      expect(formatPreRunHookFailure(relativeResult)).toContain('script failed from rel path');
      expect(formatPreRunHookFailure(relativeResult)).not.toMatch(/Node\.js 18\+/i);
      expect(classifyPersistentPrecheckHookFailure(relativeResult)).toBeNull();
    });
  });
});
