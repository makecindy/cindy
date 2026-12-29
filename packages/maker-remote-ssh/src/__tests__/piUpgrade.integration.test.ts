import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { resolvePosixShell } from '../../../../scripts/lib/posix-shell.mjs';
import { REMOTE_SERVER_SCHEMA_VERSION } from '../bootstrap/bootstrap-script.js';
import { installRemoteAgent, PINNED_PI_VERSION } from '../bootstrap/installer.js';
import type { RemoteHost } from '../RemoteHost.js';

it.each([
  ['startup failure', 'exit 42', false],
  ['wrong version', 'echo 0.0.1', false],
  ['empty output', 'exit 0', false],
  ['prints version but fails', 'echo "$EXPECTED"; exit 42', false],
  ['valid release', 'echo "pi v$EXPECTED"', true],
  ['extraction failure', 'echo "$EXPECTED"', false],
] as const)('checks Pi before replacing the installed version: %s', async (scenario, command, valid) => {
  const bash = resolvePosixShell('bash');
  if (!bash) throw new Error('Bash is required for Pi installer tests');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi upgrade-'));
  try {
    const schema = REMOTE_SERVER_SCHEMA_VERSION;
    const dir = path.join(home, '.xdt-server', schema);
    const run = (input: string, args: string[] = []) => {
      const result = spawnSync(bash, ['-s', '--', ...args], {
        cwd: home, input, encoding: 'utf8', timeout: 15000, windowsHide: true,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, EXPECTED: PINNED_PI_VERSION },
      });
      if (result.error) throw result.error;
      return result;
    };
    const setup = run([
      'set -e', 'mkdir -p ".xdt-server/$1/pi" pi',
      'printf "#!/bin/sh\\necho old\\n" > ".xdt-server/$1/pi/pi"',
      'chmod +x ".xdt-server/$1/pi/pi"',
      "cat >pi/pi <<'EOF_PI'", '#!/bin/sh', command, 'EOF_PI',
      'tar czf release.tgz pi',
    ].join('\n'), [schema]);
    expect(setup.status, setup.stderr).toBe(0);
    const digest = createHash('sha256').update(fs.readFileSync(path.join(home, 'release.tgz'))).digest('hex');
    const exec: RemoteHost['exec'] = async (_, options) => {
      const result = run([
        'export HOME="$PWD"',
        'uname() { case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; *) return 1 ;; esac; }',
        'curl() { cp release.tgz "$3"; }', 'wget() { return 1; }',
        scenario === 'extraction failure' ? 'tar() { return 1; }' : '',
        options?.input,
      ].join('\n'), [schema, PINNED_PI_VERSION, digest, digest, digest, digest]);
      return { exitCode: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr };
    };
    const result = await installRemoteAgent({ exec }, 'pi');
    expect.soft(result.ready).toBe(valid);
    expect.soft(result.installed).toBe(valid);
    expect.soft(fs.existsSync(path.join(dir, '.installed-pi'))).toBe(valid);
    const installed = run('".xdt-server/$1/pi/pi" --version', [schema]);
    expect.soft(installed.status).toBe(0);
    expect(installed.stdout.trim()).toBe(valid ? 'pi v' + PINNED_PI_VERSION : 'old');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
