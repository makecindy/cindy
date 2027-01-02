import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { resolvePosixShell } from '../../../../scripts/lib/posix-shell.mjs';
import { checkRemoteCodexAuth } from '../bootstrap/installer.js';
import type { RemoteHost } from '../RemoteHost.js';

describe('checkRemoteCodexAuth', () => {
  let bash: string;

  beforeAll(() => {
    const shell = resolvePosixShell('bash');
    if (!shell) throw new Error('Bash is required for checkRemoteCodexAuth tests');
    bash = shell;
  });

  const runWithStatStub = async (statScript: string, createAuthFile: boolean) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-auth-check-'));
    try {
      const binDir = path.join(root, 'bin');
      mkdirSync(binDir, { recursive: true });
      const statPath = path.join(binDir, 'stat');
      writeFileSync(statPath, statScript);
      chmodSync(statPath, 0o755);
      if (createAuthFile) {
        const authDir = path.join(root, '.xdt-server', 'v1', 'codex-home');
        mkdirSync(authDir, { recursive: true });
        writeFileSync(path.join(authDir, 'auth.json'), '{"tokens":{}}');
      }
      const host: Pick<RemoteHost, 'exec'> = {
        exec: async (_command, opts) => {
          const result = spawnSync(bash, ['-s'], {
            cwd: root,
            encoding: 'utf8',
            timeout: 15_000,
            killSignal: 'SIGKILL',
            windowsHide: true,
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
            input: `export HOME="$PWD" PATH="$PWD/bin:$PATH"\n${opts?.input ?? ''}`,
          });
          if (result.error) throw result.error;
          return {
            exitCode: result.status,
            signal: result.signal,
            stdout: result.stdout,
            stderr: result.stderr,
          };
        },
      };
      return await checkRemoteCodexAuth(host);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it('detects existing remote auth.json and mtime with GNU stat behavior', async () => {
    const epoch = 1735100000;
    const gnuStat = [
      '#!/bin/sh',
      'if [ "$1" = "-f" ]; then',
      '  echo "stat: cannot read file system information for \'$2\': No such file or directory" >&2',
      '  printf \'  File: "%s"\\n    ID: 1234567890abcdef Namelen: 255     Type: ext2/ext3\\nBlock size: 4096       Fundamental block size: 4096\\n\' "$3"',
      '  exit 1',
      'fi',
      'if [ "$1" = "-c" ] && [ "$2" = "%Y" ] && [ -f "$3" ]; then',
      `  printf '%s\\n' '${epoch}'`,
      '  exit 0',
      'fi',
      'exit 1',
      '',
    ].join('\n');

    const state = await runWithStatStub(gnuStat, true);
    expect(state).toEqual({
      remoteExists: true,
      remoteMtime: new Date(epoch * 1000).toISOString(),
    });
  });

  it('detects existing remote auth.json and mtime with macOS BSD stat behavior', async () => {
    const epoch = 1735200000;
    const bsdStat = [
      '#!/bin/sh',
      'if [ "$1" = "-c" ]; then',
      '  echo "stat: illegal option -- c" >&2',
      '  exit 1',
      'fi',
      'if [ "$1" = "-f" ] && [ "$2" = "%m" ] && [ -f "$3" ]; then',
      `  printf '%s\\n' '${epoch}'`,
      '  exit 0',
      'fi',
      'exit 1',
      '',
    ].join('\n');

    const state = await runWithStatStub(bsdStat, true);
    expect(state).toEqual({
      remoteExists: true,
      remoteMtime: new Date(epoch * 1000).toISOString(),
    });
  });

  it('reports absent when remote auth.json does not exist', async () => {
    const unusedStat = '#!/bin/sh\nexit 1\n';

    const state = await runWithStatStub(unusedStat, false);
    expect(state).toEqual({
      remoteExists: false,
      remoteMtime: null,
    });
  });

  it('reports existing without mtime when stat fails on both flags', async () => {
    const failingStat = '#!/bin/sh\nexit 1\n';

    const state = await runWithStatStub(failingStat, true);
    expect(state).toEqual({
      remoteExists: true,
      remoteMtime: null,
    });
  });

  it('parses EXISTS from multi-line output even when mtime is non-numeric or followed by extra lines', async () => {
    const epoch = 1735300000;
    const hostWithMultiLineNonNumeric: Pick<RemoteHost, 'exec'> = {
      exec: async () => ({
        exitCode: 0,
        signal: null,
        stdout: [
          'EXISTS   File: "/home/u/.xdt-server/v1/codex-home/auth.json"',
          '    ID: 1234567890abcdef Namelen: 255     Type: ext2/ext3',
          '1735100000',
        ].join('\n'),
        stderr: '',
      }),
    };
    await expect(checkRemoteCodexAuth(hostWithMultiLineNonNumeric)).resolves.toEqual({
      remoteExists: true,
      remoteMtime: null,
    });

    const hostWithSurroundingNoise: Pick<RemoteHost, 'exec'> = {
      exec: async () => ({
        exitCode: 0,
        signal: null,
        stdout: [
          'Welcome to Linux',
          `EXISTS ${epoch}`,
          'Logout notice',
        ].join('\n'),
        stderr: '',
      }),
    };
    await expect(checkRemoteCodexAuth(hostWithSurroundingNoise)).resolves.toEqual({
      remoteExists: true,
      remoteMtime: new Date(epoch * 1000).toISOString(),
    });
  });
});
