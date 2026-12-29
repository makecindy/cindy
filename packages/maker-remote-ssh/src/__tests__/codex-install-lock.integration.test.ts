import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync,
  utimesSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CODEX_INSTALL_LOCK_SH } from '../bootstrap/bootstrap-script.js';
import { installRemoteAgent, PINNED_CODEX_RELEASE_VERSION, probeRemoteAgent } from '../bootstrap/installer.js';
import type { RemoteHost } from '../RemoteHost.js';

const posix = process.platform !== 'win32';
const has = (tool: string) => posix && spawnSync('bash', ['-c', `command -v ${tool}`]).status === 0;
const hasProc = posix && existsSync('/proc/self/stat');
const hasBootId = posix && existsSync('/proc/sys/kernel/random/boot_id');
const hide = (...tools: string[]) =>
  `command() { case "$*" in ${tools.map(tool => `"-v ${tool}"`).join('|')}) return 1;; esac; builtin command "$@"; }\n`;
const flockPrelude = '';
const lockfPrelude =
  hide('flock') + 'builtin command -v lockf >/dev/null || lockf() { command flock -n "$4" || return 75; }\n';
const neitherPrelude = hide('flock', 'lockf');
const environments = [
  { tool: 'flock', available: has('flock'), prelude: flockPrelude, mode: 'flock' },
  { tool: 'lockf', available: has('lockf') || has('flock'), prelude: lockfPrelude, mode: 'lockf' },
  { tool: 'neither', available: true, prelude: neitherPrelude, mode: 'pgrp' },
];
const kernelTool = has('lockf') ? 'lockf' : has('flock') ? 'flock' : null;
const kernelPrelude = kernelTool === 'lockf' ? hide('flock') : flockPrelude;

const fakeCurl = `awk() { return 0; }
curl() {
  if [ -e "$HOME/hold" ]; then
    : > "$HOME/started"
    while [ -e "$HOME/hold" ]; do
      if [ -e "$HOME/log-writes" ]; then
        printf 'tick\\n' >> "$HOME/writer.log"
      fi
      sleep 0.02
    done
    if [ -e "$HOME/log-writes" ]; then
      : > "$HOME/writer-done"
    fi
  fi
  [ ! -e "$HOME/download-fails" ] || return 1
  cp "$HOME/fake-install.sh" "$7"
}
`;

const fakeInstaller = `set -e
echo run >> "${'$'}{CODEX_HOME%/.xdt-server/v1/codex-home}/installs"
C="$CODEX_HOME/packages/standalone/current"
mkdir -p "$C/bin" "$C/codex-path" "$C/codex-resources"
for file in codex bin/codex bin/codex-code-mode-host codex-path/rg codex-resources/bwrap; do
  printf '#!/bin/sh\\necho codex-cli ${PINNED_CODEX_RELEASE_VERSION}\\n' > "$C/$file"
  chmod +x "$C/$file"
done
: > "$C/codex-package.json"
`;

describe.skipIf(!posix)('remote Codex install lock', () => {
  let root: string;
  let installDir: string;
  let marker: string;
  let children: Array<{ child: ChildProcess; detached: boolean }>;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'cindy codex lock-'));
    installDir = path.join(root, '.xdt-server', 'v1');
    marker = path.join(installDir, '.codex-install-lock');
    children = [];
    writeFileSync(path.join(root, 'fake-install.sh'), fakeInstaller);
  });

  afterEach(() => {
    rmSync(path.join(root, 'hold'), { force: true });
    for (const { child, detached } of children) {
      if (!child.pid) continue;
      try {
        if (detached) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  });

  const host = (prelude: string, detached = true) => {
    const exits: Array<number | null> = [];
    const target: Pick<RemoteHost, 'exec'> = {
      exec: (command, opts) => new Promise((resolve, reject) => {
        const args = [...command.matchAll(/'([^']*)'/g)].map(match => match[1]);
        const child = spawn('bash', ['-s', '--', ...args], {
          cwd: root, detached, env: { PATH: process.env.PATH },
        });
        children.push({ child, detached });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.stdin.on('error', () => {});
        child.on('error', reject);
        child.on('close', (exitCode, signal) => {
          exits.push(exitCode);
          resolve({ exitCode, stdout, stderr, signal: signal ?? null });
        });
        child.stdin.end('export HOME="$PWD"\n' + fakeCurl + prelude + opts?.input);
      }),
    };
    return { target, exits };
  };
  const probe = (prelude: string) => probeRemoteAgent(host(prelude).target, 'codex', { missingCodexOnly: true });
  const install = (prelude: string, target = host(prelude).target) =>
    installRemoteAgent(target, 'codex', undefined, undefined, { copyCodexLogin: false, missingCodexOnly: true });

  const waitFor = async (check: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 10_000;
    while (!await check()) {
      if (Date.now() > deadline) throw new Error('timed out');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const startHeldInstall = async (prelude: string, detached = true) => {
    writeFileSync(path.join(root, 'hold'), '');
    const done = install(prelude, host(prelude, detached).target);
    await waitFor(() => existsSync(path.join(root, 'started')));
    return { done, child: children.at(-1)!.child };
  };
  const release = () => rmSync(path.join(root, 'hold'), { force: true });
  const writeMarker = (owner?: string) => {
    mkdirSync(marker, { recursive: true });
    if (owner) writeFileSync(path.join(marker, owner), '');
  };
  const ageMarker = () => {
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    utimesSync(marker, hourAgo, hourAgo);
  };
  const expectTakeover = async (prelude: string) => {
    expect((await probe(prelude)).installed).toBe(false);
    expect((await install(prelude)).ready).toBe(true);
    expect(existsSync(marker)).toBe(false);
  };
  const expectBusy = async (prelude: string) => {
    const probing = host(prelude);
    await expect(probeRemoteAgent(probing.target, 'codex', { missingCodexOnly: true }))
      .rejects.toMatchObject({ reason: 'busy' });
    const installing = host(prelude);
    await expect(install(prelude, installing.target)).rejects.toMatchObject({ reason: 'busy' });
    expect([...probing.exits, ...installing.exits]).toEqual([12, 12]);
  };
  const waitForWriterGrowth = async (beforeSize: number) => {
    const logPath = path.join(root, 'writer.log');
    await waitFor(() => existsSync(logPath) && readFileSync(logPath, 'utf8').length > beforeSize);
    return readFileSync(logPath, 'utf8').length;
  };
  const runLockSnippet = (snippet: string, env: NodeJS.ProcessEnv = { PATH: process.env.PATH }) =>
    spawnSync('bash', ['-s'], {
      cwd: root,
      env,
      encoding: 'utf8',
      input: `set -u\nINSTALL_DIR="$PWD/.xdt-server/v1"\n${CODEX_INSTALL_LOCK_SH}\n${snippet}\n`,
    });

  describe.each(environments)('with $tool', ({ available, prelude, mode }) => {
    it.skipIf(!available)('takes over after the installer is killed', async () => {
      const first = await startHeldInstall(prelude);
      expect(readdirSync(marker)).toEqual([expect.stringMatching(new RegExp(`^owner@${mode}@`))]);
      process.kill(-first.child.pid!, 'SIGKILL');
      await first.done;
      release();
      expect(readdirSync(marker)).toHaveLength(1);

      await expectTakeover(prelude);
    }, 30_000);

    it.skipIf(!available)('leaves a running installer alone and is free once it exits', async () => {
      writeFileSync(path.join(root, 'download-fails'), '');
      const first = await startHeldInstall(prelude);
      const owner = readdirSync(marker);

      await expectBusy(prelude);
      expect(readdirSync(marker)).toEqual(owner);

      release();
      expect((await first.done).ready).toBe(false);
      expect(existsSync(marker)).toBe(false);
      rmSync(path.join(root, 'download-fails'));
      await expectTakeover(prelude);
    }, 30_000);

    it.skipIf(!available)('lets at most one of several callers reclaim a dead owner', async () => {
      writeMarker(`owner@pgrp@${os.hostname()}@${process.pid}@earlier-start`);

      await Promise.allSettled([1, 2, 3, 4].map(() => install(prelude)));

      const installs = path.join(root, 'installs');
      if (existsSync(installs)) expect(readFileSync(installs, 'utf8')).toBe('run\n');
      if (!existsSync(installs)) await expectTakeover(prelude);
    }, 30_000);

    it.skipIf(!available)('stays busy when only the parent bash is killed while its child keeps writing', async () => {
      writeFileSync(path.join(root, 'log-writes'), '');
      const first = await startHeldInstall(prelude);
      const exited = new Promise(resolve => first.child.once('exit', resolve));
      first.child.kill('SIGKILL');
      await exited;
      const writtenBefore = await waitForWriterGrowth(0);

      await expectBusy(prelude);
      expect(existsSync(path.join(root, 'installs'))).toBe(false);
      await waitForWriterGrowth(writtenBefore);

      release();
      await waitFor(() => existsSync(path.join(root, 'writer-done')));
      await first.done;
      await expectTakeover(prelude);
    }, 30_000);
  });

  describe.skipIf(!kernelTool)('cross-mode child protection after parent bash is killed', () => {
    it('does not let a toolless caller preempt an active child of a kernel-locked installer', async () => {
      writeFileSync(path.join(root, 'log-writes'), '');
      const first = await startHeldInstall(kernelPrelude);
      const owner = readdirSync(marker);
      const exited = new Promise(resolve => first.child.once('exit', resolve));
      first.child.kill('SIGKILL');
      await exited;
      const writtenBefore = await waitForWriterGrowth(0);

      await expectBusy(neitherPrelude);
      expect(existsSync(path.join(root, 'installs'))).toBe(false);
      expect(readdirSync(marker)).toEqual(owner);
      await waitForWriterGrowth(writtenBefore);

      release();
      await waitFor(() => existsSync(path.join(root, 'writer-done')));
      await first.done;
      await expectBusy(neitherPrelude);
      await expectTakeover(kernelPrelude);
    }, 30_000);

    it('does not let a kernel-locking caller preempt an active child of a toolless installer', async () => {
      writeFileSync(path.join(root, 'log-writes'), '');
      const first = await startHeldInstall(neitherPrelude);
      const owner = readdirSync(marker);
      const exited = new Promise(resolve => first.child.once('exit', resolve));
      first.child.kill('SIGKILL');
      await exited;
      const writtenBefore = await waitForWriterGrowth(0);

      await expectBusy(kernelPrelude);
      expect(existsSync(path.join(root, 'installs'))).toBe(false);
      expect(readdirSync(marker)).toEqual(owner);
      await waitForWriterGrowth(writtenBefore);

      release();
      await waitFor(() => existsSync(path.join(root, 'writer-done')));
      await first.done;
      await expectTakeover(kernelPrelude);
    }, 30_000);

    it('refuses to reclaim a kernel lock recorded by a different lock tool', async () => {
      const otherTool = kernelTool === 'lockf' ? 'flock' : 'lockf';
      writeMarker(`owner@${otherTool}@${os.hostname()}@${process.pid}@kernel`);
      await expectBusy(kernelPrelude);
    }, 30_000);
  });

  it('refuses takeover when a toolless installer shares an external process group', async () => {
    writeFileSync(path.join(root, 'log-writes'), '');
    const first = await startHeldInstall(neitherPrelude, false);
    expect(readdirSync(marker)).toEqual([expect.stringMatching(/^owner@pid@/)]);
    const exited = new Promise(resolve => first.child.once('exit', resolve));
    first.child.kill('SIGKILL');
    await exited;
    const writtenBefore = await waitForWriterGrowth(0);

    await expectBusy(neitherPrelude);
    if (kernelTool) await expectBusy(kernelPrelude);
    expect(existsSync(path.join(root, 'installs'))).toBe(false);
    await waitForWriterGrowth(writtenBefore);

    release();
    await waitFor(() => existsSync(path.join(root, 'writer-done')));
    await first.done;
  }, 30_000);

  it('keeps a live record that appears while another caller is reclaiming', async () => {
    const pauseWhileJudging = `uname() {
      if [ "$1" = -n ] && [ ! -e "$HOME/go" ]; then
        : > "$HOME/judging"
        while [ ! -e "$HOME/go" ]; do sleep 0.02; done
      fi
      command uname "$@"
    }\n`;
    writeMarker(`owner@pgrp@${os.hostname()}@${process.pid}@earlier-start`);
    const late = install(neitherPrelude + pauseWhileJudging).then(() => 'installed', error => error.reason);
    await waitFor(() => existsSync(path.join(root, 'judging')));
    const first = await startHeldInstall(neitherPrelude);
    const owner = readdirSync(marker);

    writeFileSync(path.join(root, 'go'), '');

    expect(await late).toBe('busy');
    expect(readdirSync(marker)).toEqual(owner);
    release();
    expect((await first.done).ready).toBe(true);
    expect(readFileSync(path.join(root, 'installs'), 'utf8')).toBe('run\n');
  }, 30_000);

  it.skipIf(hasProc)('stays busy on ps query failure for an active owner even when self query succeeds', async () => {
    writeFileSync(path.join(root, 'log-writes'), '');
    const first = await startHeldInstall(neitherPrelude);
    const [ownerName] = readdirSync(marker);
    const firstPid = ownerName.split('@')[3];
    const failTargetPs = neitherPrelude + `ps() {
      case " $* " in
        *" -p ${firstPid} "*) return 1 ;;
      esac
      command ps "$@"
    }\n`;
    const writtenBefore = await waitForWriterGrowth(0);

    await expectBusy(failTargetPs);
    expect(existsSync(path.join(root, 'installs'))).toBe(false);
    expect(readdirSync(marker)).toEqual([ownerName]);
    await waitForWriterGrowth(writtenBefore);

    release();
    expect((await first.done).ready).toBe(true);
  }, 30_000);

  it('distinguishes confirmed ESRCH from process-query failures and EPERM', async () => {
    const sleeper = spawn('sleep', ['60'], { detached: true });
    children.push({ child: sleeper, detached: true });
    const alivePid = sleeper.pid!;
    const record = `owner@pgrp@${os.hostname()}@${alivePid}@live-id`;
    writeMarker(record);

    const queryFail = runLockSnippet(`
      codex_process_id() {
        if [ "$1" = "${alivePid}" ]; then return 1; fi
        printf 'self-id'
      }
      codex_lock_held reclaim
    `);
    expect(queryFail.status).toBe(0);
    expect(readdirSync(marker)).toEqual([record]);

    const whitespaceId = runLockSnippet(`
      codex_process_id() {
        if [ "$1" = "${alivePid}" ]; then printf '   '; return 0; fi
        printf 'self-id'
      }
      codex_lock_held reclaim
    `);
    expect(whitespaceId.status).toBe(0);
    expect(readdirSync(marker)).toEqual([record]);

    const exited = new Promise(resolve => sleeper.once('exit', resolve));
    process.kill(-alivePid, 'SIGKILL');
    await exited;

    const eperm = runLockSnippet(`
      codex_process_id() { return 1; }
      kill() { printf 'bash: kill: (%s) - Operation not permitted\\n' "$3" >&2; return 1; }
      codex_lock_held reclaim
    `);
    expect(eperm.status).toBe(0);
    expect(readdirSync(marker)).toEqual([record]);

    const confirmedDead = runLockSnippet(
      'codex_lock_held reclaim',
      { PATH: process.env.PATH, LANG: 'zh_CN.UTF-8' },
    );
    expect(confirmedDead.status).toBe(1);
    expect(readdirSync(marker)).toEqual([]);
  }, 30_000);

  it.each([
    ['an earlier boot (pgrp)', 'pgrp', '00000000-0000-0000-0000-000000000000-1'],
    ...(hasBootId ? [['an earlier boot (pid)', 'pid', '00000000-0000-0000-0000-000000000000-1']] : []),
    ['a reused process id', 'pgrp', 'earlier-start'],
    ...(has('flock') ? [['a released flock guard', 'flock', 'kernel']] : []),
    ...(has('lockf') ? [['a released lockf guard', 'lockf', 'kernel']] : []),
  ])('reclaims an owner record left by %s', async (_name, mode, identity) => {
    writeMarker(`owner@${mode}@${os.hostname()}@${process.pid}@${identity}`);
    await expectTakeover(mode === 'lockf' ? lockfPrelude : mode === 'flock' ? flockPrelude : neitherPrelude);
  }, 30_000);

  it('does not judge another host by its process id without a kernel lock', async () => {
    writeMarker(`owner@pgrp@another-host@${process.pid}@earlier-start`);
    await expectBusy(neitherPrelude);
  }, 30_000);

  it('reclaims an ownerless marker from an earlier installer only once it is old', async () => {
    writeMarker();
    await expectBusy(flockPrelude);
    ageMarker();
    await expectTakeover(flockPrelude);
  }, 30_000);

  it.each(['directory', 'dangling', 'guard', 'guard-only'])('refuses a symlinked lock (%s)', async kind => {
    mkdirSync(installDir, { recursive: true });
    const outside = path.join(root, 'outside');
    const link = kind === 'guard' || kind === 'guard-only'
      ? path.join(installDir, '.codex-install-guard')
      : marker;
    if (kind === 'directory') {
      mkdirSync(outside);
      writeFileSync(path.join(outside, 'owner@pgrp@x@1@dead'), 'keep');
      utimesSync(outside, new Date(0), new Date(0));
    }
    symlinkSync(outside, link);
    if (kind === 'guard') writeMarker(`owner@pgrp@${os.hostname()}@${process.pid}@earlier-start`);

    await expectBusy(flockPrelude);

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    if (kind === 'directory') {
      expect(readdirSync(outside)).toEqual(['owner@pgrp@x@1@dead']);
      expect(readFileSync(path.join(outside, 'owner@pgrp@x@1@dead'), 'utf8')).toBe('keep');
    } else {
      expect(existsSync(outside)).toBe(false);
    }
  }, 30_000);

  it('still reports an incompatible installation behind a leftover lock', async () => {
    mkdirSync(path.join(installDir, 'codex-home', 'packages', 'standalone'), { recursive: true });
    writeMarker();
    ageMarker();

    for (const run of [probe, install]) {
      await expect(run(flockPrelude)).rejects.toMatchObject({ reason: 'incompatible' });
    }
  }, 30_000);
});
