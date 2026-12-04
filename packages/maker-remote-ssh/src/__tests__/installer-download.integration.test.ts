import { beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvePosixShell } from '../../../../scripts/lib/posix-shell.mjs';
import { BUNDLED_NODE_INSTALL_SH } from '../bootstrap/bootstrap-script.js';
import { installRemoteAgent } from '../bootstrap/installer.js';
import type { RemoteHost } from '../RemoteHost.js';

describe('remote installer download policy', () => {
  let bash: string;
  beforeAll(() => {
    const shell = resolvePosixShell('bash');
    if (!shell) throw new Error('Bash is required for the installer integration tests');
    bash = shell;
  });

  // #14430: the readiness fixture always provided curl, masking wget's lack
  // of SOCKS support. Run each shipped installer with isolated fake tools.
  it.each([
    ['SOCKS5', 'socks5://example.invalid', false, '', '', true],
    ['SOCKS5H', 'socks5h://example.invalid', false, '', '', true],
    ['SOCKS with curl', 'socks5h://example.invalid', true, 'curl', '', true],
    ['HTTP', 'http://example.invalid', false, 'wget', '', false],
    ['direct', '', false, 'wget', '', false],
    ['ambient SOCKS (wgetrc owns routing)', 'socks5://example.invalid', false, 'wget', '', false],
    ['SOCKS bypass', 'socks5://example.invalid', false, 'wget', 'unused.invalid,.ORG,GITHUB.COM', true],
    ['SOCKS suffix mismatch', 'socks5://example.invalid', false, '', 'odejs.org,ithub.com', true],
  ] as const)('chooses compatible downloaders for %s', async (_name, proxy, hasCurl, expected, bypass, managed) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-download-tool-'));
    try {
      const marker = path.join(root, 'download-tool');
      const run = (script: string, args: string[]) => {
        rmSync(marker, { force: true });
        const result = spawnSync(bash, ['-s', '--', ...args], {
          cwd: root, encoding: 'utf8',
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, https_proxy: proxy, no_proxy: bypass },
          input: [
            managed ? 'CINDY_INSTALL_SOCKS=1' : '',
            'export HOME="$PWD"',
            'uname() { if [ "$1" = -s ]; then echo Linux; else echo x86_64; fi; }',
            'curl() { echo curl > "$HOME/download-tool"; return 1; }',
            'wget() { echo wget > "$HOME/download-tool"; return 1; }',
            hasCurl ? '' : 'command() { if [ "$1 $2" = "-v curl" ]; then return 1; fi; builtin command "$@"; }',
            script,
          ].join('\n'),
        });
        expect(result.error).toBeUndefined();
        expect(existsSync(marker) ? readFileSync(marker, 'utf8').trim() : '').toBe(expected);
        if (!expected) {
          expect(result.status).toBe(7);
          expect(result.stdout).toContain('install curl');
          expect(result.stdout + result.stderr).not.toContain('example.invalid');
        }
        return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
      };
      run(BUNDLED_NODE_INSTALL_SH, []);
      const host = {
        exec: async (cmd: string, opts: { input: string }) =>
          run(opts.input, [...cmd.matchAll(/'([^']*)'/g)].map(match => match[1])),
      } as unknown as RemoteHost;
      await installRemoteAgent(host, 'claude-code');
      await installRemoteAgent(host, 'pi');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
