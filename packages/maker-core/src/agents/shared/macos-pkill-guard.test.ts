import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyMacOsPkillGuardEnv,
  inspectMacOsPkillArgs,
  isMacOsPkillSignalArg,
  MACOS_PKILL_GUARD_ERROR_MESSAGE,
  MACOS_PKILL_GUARD_EXIT_CODE,
  MACOS_SYSTEM_PKILL_PATH,
  materializeMacOsPkillGuard,
  resolvePkillInPath,
  resolvesToSystemMacOsPkill,
  type MacOsPkillGuardMaterialized,
} from './macos-pkill-guard.js';

const tempDirs: string[] = [];

const SYNTHETIC_GUARD: MacOsPkillGuardMaterialized = {
  rootDir: '/tmp/cindy-pkill-guard-synthetic',
  guardDir: '/tmp/cindy-pkill-guard-synthetic/bin',
  pkillPath: '/tmp/cindy-pkill-guard-synthetic/bin/pkill',
  zdotDir: '/tmp/cindy-pkill-guard-synthetic/zdot',
  bashEnvPath: '/tmp/cindy-pkill-guard-synthetic/bash-env.sh',
};

const SHARED_BLOCKED_CASES: ReadonlyArray<{
  args: string[];
  firstPattern: string;
  trailingOption: string;
}> = [
  { args: ['-f', 'dev/server.mjs', '-n'], firstPattern: 'dev/server.mjs', trailingOption: '-n' },
  { args: ['-f', 'dev/server.mjs', '-o'], firstPattern: 'dev/server.mjs', trailingOption: '-o' },
  { args: ['-f', 'dev/server.mjs', '-9'], firstPattern: 'dev/server.mjs', trailingOption: '-9' },
  { args: ['-f', 'dev/server.mjs', '-KILL'], firstPattern: 'dev/server.mjs', trailingOption: '-KILL' },
  { args: ['-9', '-f', 'dev/server.mjs', '-n'], firstPattern: 'dev/server.mjs', trailingOption: '-n' },
  { args: ['-+15', '-f', 'test', '-n'], firstPattern: 'test', trailingOption: '-n' },
  { args: ['- 15', '-f', 'test', '-n'], firstPattern: 'test', trailingOption: '-n' },
  { args: ['-\t+15', '-f', 'test', '-n'], firstPattern: 'test', trailingOption: '-n' },
  { args: ['--15', '-f', 'test', '-n'], firstPattern: 'test', trailingOption: '-n' },
  { args: ['-', '-f', 'test', '-n'], firstPattern: 'test', trailingOption: '-n' },
  { args: ['-', 'pat1', '-n'], firstPattern: 'pat1', trailingOption: '-n' },
  { args: ['-SIGKILL', '-fn', 'dev/server.mjs', '-o'], firstPattern: 'dev/server.mjs', trailingOption: '-o' },
  { args: ['-term', '-fu', 'dash', 'dev/server.mjs', '-n'], firstPattern: 'dev/server.mjs', trailingOption: '-n' },
  { args: ['-fudash', 'dev/server.mjs', '-x'], firstPattern: 'dev/server.mjs', trailingOption: '-x' },
  { args: ['dev/server.mjs', '-f'], firstPattern: 'dev/server.mjs', trailingOption: '-f' },
  { args: ['-f', 'dev/server.mjs', '--newest'], firstPattern: 'dev/server.mjs', trailingOption: '--newest' },
  { args: ['-f', 'dev/server.mjs', '--', '-n'], firstPattern: 'dev/server.mjs', trailingOption: '--' },
  { args: ['-f', 'pat1', 'pat2', '-n'], firstPattern: 'pat1', trailingOption: '-n' },
  { args: ['-f', '-', '-n'], firstPattern: '-', trailingOption: '-n' },
  { args: ['-f', '', '-n'], firstPattern: '', trailingOption: '-n' },
  { args: ['-u', '--', 'pat1', '-n'], firstPattern: 'pat1', trailingOption: '-n' },
  { args: ['-f', 'secret_token_xyz_123\x1b[31m%s', '-n'], firstPattern: 'secret_token_xyz_123\x1b[31m%s', trailingOption: '-n' },
];

const SHARED_ALLOWED_CASES: ReadonlyArray<string[]> = [
  [],
  ['-'],
  ['-', '-n'],
  ['-', '--', '-n'],
  ['-9'],
  ['-+15', '-n', '-f', 'dev/server.mjs'],
  ['- 15', '-f', 'dev/server.mjs'],
  ['-F', '/tmp/app.pid'],
  ['-n', '-f', 'dev/server.mjs'],
  ['-9', '-n', '-f', 'dev/server.mjs'],
  ['-SIGKILL', '-fn', 'dev/server.mjs'],
  ['-f', '-u', 'dash', '-P', '1234', 'pat1', 'pat2'],
  ['-f', '-udash', '-t', '-', 'pat1', 'pat2'],
  ['-f', '-t', '-n', 'pat1'],
  ['-f', '-c', 'staff', 'pat1'],
  ['-f', '--', '-n'],
  ['-f', '--', 'dev/server.mjs', '-n'],
  ['-9', '-f', '--', '-o', '-n'],
  ['-f', '-u'],
  ['-f', '-u', '-n'],
  ['-z', 'pat1', '-n'],
  ['--newest', 'pat1'],
  ['-f', 'pat1', '-'],
  ['-f', 'with space *glob*', 'second pat'],
];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function writeExecutable(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function runShell(
  file: string,
  args: string[],
  env: Record<string, string | undefined>,
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(file, args, {
    env: env as NodeJS.ProcessEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: result.status ?? -1,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('isMacOsPkillSignalArg', () => {
  it('matches Apple pkill.c strtol numeric and symbolic signal parsing', () => {
    for (const arg of [
      '-',
      '-0',
      '-9',
      '-15',
      '-+15',
      '--15',
      '- 15',
      '-\t+15',
      '-TERM',
      '-term',
      '-SIGTERM',
      '-sigkill',
      '-KILL',
      '-HUP',
      '-INT',
      '-USR1',
      '-USR2',
      '-IO',
      '-ILL',
      '-INFO',
      '-FPE',
    ]) {
      expect(isMacOsPkillSignalArg(arg), arg).toBe(true);
    }
    for (const arg of [
      '',
      '--',
      '-+',
      '- ',
      '- +',
      '-15 ',
      '-0x10',
      '-f',
      '-n',
      '-fn',
      '-9f',
      '-SIG',
      '-SIG15',
      '-SIGSIGKILL',
      '-BOGUS',
      '--TERM',
    ]) {
      expect(isMacOsPkillSignalArg(arg), arg).toBe(false);
    }
  });
});

describe('inspectMacOsPkillArgs', () => {
  it('blocks every case in the shared blocked table', () => {
    for (const testCase of SHARED_BLOCKED_CASES) {
      expect(inspectMacOsPkillArgs(testCase.args), JSON.stringify(testCase.args)).toEqual({
        kind: 'block',
        firstPattern: testCase.firstPattern,
        trailingOption: testCase.trailingOption,
      });
    }
  });

  it('allows every case in the shared allowed table', () => {
    for (const args of SHARED_ALLOWED_CASES) {
      expect(inspectMacOsPkillArgs(args), JSON.stringify(args)).toEqual({ kind: 'allow' });
    }
  });
});

describe('PATH resolution helpers (cross-platform POSIX paths)', () => {
  const executables = new Set(['/usr/bin/pkill', '/opt/homebrew/bin/pkill', './pkill']);
  const isExecutable = (filePath: string) => executables.has(filePath);
  const sameFile = (left: string, right: string) => {
    const normalize = (value: string) => (value === '/var/guard/bin' ? '/private/var/guard/bin' : value);
    return normalize(left) === normalize(right);
  };

  it('resolves system pkill only when no earlier non-system pkill shadows it', () => {
    expect(resolvePkillInPath('/usr/bin:/bin', { isExecutable, sameFile })).toBe('/usr/bin/pkill');
    expect(
      resolvePkillInPath('/var/guard/bin:/usr/bin', {
        excludeDirs: ['/private/var/guard/bin'],
        isExecutable,
        sameFile,
      }),
    ).toBe('/usr/bin/pkill');
    expect(resolvePkillInPath(':/usr/bin', { isExecutable, sameFile })).toBe('./pkill');
    expect(resolvesToSystemMacOsPkill('/usr/bin:/bin', { isExecutable, sameFile })).toBe(true);
    expect(resolvesToSystemMacOsPkill('/opt/homebrew/bin:/usr/bin', { isExecutable, sameFile })).toBe(false);
    expect(resolvesToSystemMacOsPkill('/usr/bin:/opt/homebrew/bin', { isExecutable, sameFile })).toBe(true);
    expect(resolvesToSystemMacOsPkill('', { isExecutable, sameFile })).toBe(false);
  });
});

describe('applyMacOsPkillGuardEnv (cross-platform pure unit tests)', () => {
  const executables = new Set(['/usr/bin/pkill', '/opt/homebrew/bin/pkill']);
  const isExecutable = (filePath: string) => executables.has(filePath);
  const sameFile = (left: string, right: string) => left === right;

  it('stays inactive on non-darwin platforms or when PATH resolves to non-system pkill', () => {
    const linuxEnv: Record<string, string | undefined> = { PATH: '/usr/bin:/bin' };
    expect(
      applyMacOsPkillGuardEnv(linuxEnv, {
        mode: 'path-only',
        platform: 'linux',
        guard: SYNTHETIC_GUARD,
        isExecutable,
        sameFile,
      }),
    ).toBe(false);
    expect(linuxEnv.PATH).toBe('/usr/bin:/bin');

    const gnuEnv: Record<string, string | undefined> = { PATH: '/opt/homebrew/bin:/usr/bin' };
    expect(
      applyMacOsPkillGuardEnv(gnuEnv, {
        mode: 'login-shell',
        platform: 'darwin',
        loginShell: '/bin/zsh',
        guard: SYNTHETIC_GUARD,
        isExecutable,
        sameFile,
      }),
    ).toBe(false);
    expect(gnuEnv.PATH).toBe('/opt/homebrew/bin:/usr/bin');
    expect(gnuEnv.ZDOTDIR).toBeUndefined();
    expect(gnuEnv.BASH_ENV).toBeUndefined();
  });

  it('prepends PATH only in path-only mode and targets only the detected shell in login-shell mode', () => {
    const pathOnlyEnv: Record<string, string | undefined> = { PATH: '/usr/bin:/bin' };
    expect(
      applyMacOsPkillGuardEnv(pathOnlyEnv, {
        mode: 'path-only',
        platform: 'darwin',
        loginShell: '/bin/zsh',
        guard: SYNTHETIC_GUARD,
        isExecutable,
        sameFile,
      }),
    ).toBe(true);
    expect(pathOnlyEnv.PATH).toBe(`${SYNTHETIC_GUARD.guardDir}:/usr/bin:/bin`);
    expect(pathOnlyEnv.ZDOTDIR).toBeUndefined();
    expect(pathOnlyEnv.BASH_ENV).toBeUndefined();

    const zshEnv: Record<string, string | undefined> = {
      PATH: '/usr/bin:/bin',
      ZDOTDIR: '/custom/zdot',
      BASH_ENV: '$HOME/be.sh',
    };
    expect(
      applyMacOsPkillGuardEnv(zshEnv, {
        mode: 'login-shell',
        platform: 'darwin',
        loginShell: '/bin/zsh',
        guard: SYNTHETIC_GUARD,
        isExecutable,
        sameFile,
      }),
    ).toBe(true);
    expect(zshEnv.PATH).toBe(`${SYNTHETIC_GUARD.guardDir}:/usr/bin:/bin`);
    expect(zshEnv.ZDOTDIR).toBe(SYNTHETIC_GUARD.zdotDir);
    expect(zshEnv.CINDY_ORIG_ZDOTDIR).toBe('/custom/zdot');
    expect(zshEnv.BASH_ENV).toBe('$HOME/be.sh');

    const emptyZdotEnv: Record<string, string | undefined> = {
      PATH: '/usr/bin:/bin',
      ZDOTDIR: '',
    };
    expect(
      applyMacOsPkillGuardEnv(emptyZdotEnv, {
        mode: 'login-shell',
        platform: 'darwin',
        loginShell: '/bin/zsh',
        guard: SYNTHETIC_GUARD,
        isExecutable,
        sameFile,
      }),
    ).toBe(true);
    expect(emptyZdotEnv.PATH).toBe(`${SYNTHETIC_GUARD.guardDir}:/usr/bin:/bin`);
    expect(emptyZdotEnv.ZDOTDIR).toBe('');

    const bashCleanEnv: Record<string, string | undefined> = {
      PATH: '/usr/bin:/bin',
    };
    expect(
      applyMacOsPkillGuardEnv(bashCleanEnv, {
        mode: 'login-shell',
        platform: 'darwin',
        loginShell: '/bin/bash',
        guard: SYNTHETIC_GUARD,
        isExecutable,
        sameFile,
      }),
    ).toBe(true);
    expect(bashCleanEnv.PATH).toBe(`${SYNTHETIC_GUARD.guardDir}:/usr/bin:/bin`);
    expect(bashCleanEnv.BASH_ENV).toBe(SYNTHETIC_GUARD.bashEnvPath);
    expect(bashCleanEnv.ZDOTDIR).toBeUndefined();

    const bashExistingEnv: Record<string, string | undefined> = {
      PATH: '/usr/bin:/bin',
      BASH_ENV: '$HOME/be.sh',
    };
    expect(
      applyMacOsPkillGuardEnv(bashExistingEnv, {
        mode: 'login-shell',
        platform: 'darwin',
        loginShell: '/bin/bash',
        guard: SYNTHETIC_GUARD,
        isExecutable,
        sameFile,
      }),
    ).toBe(true);
    expect(bashExistingEnv.PATH).toBe(`${SYNTHETIC_GUARD.guardDir}:/usr/bin:/bin`);
    expect(bashExistingEnv.BASH_ENV).toBe('$HOME/be.sh');
    expect(bashExistingEnv.ZDOTDIR).toBeUndefined();

    const fishEnv: Record<string, string | undefined> = {
      PATH: '/usr/bin:/bin',
    };
    expect(
      applyMacOsPkillGuardEnv(fishEnv, {
        mode: 'login-shell',
        platform: 'darwin',
        loginShell: '/opt/homebrew/bin/fish',
        guard: SYNTHETIC_GUARD,
        isExecutable,
        sameFile,
      }),
    ).toBe(true);
    expect(fishEnv.PATH).toBe(`${SYNTHETIC_GUARD.guardDir}:/usr/bin:/bin`);
    expect(fishEnv.ZDOTDIR).toBeUndefined();
    expect(fishEnv.BASH_ENV).toBeUndefined();
  });
});

// symlink-platform-skip: The materialized pkill guard and its stubs are #!/bin/sh scripts that spawnSync runs directly via their shebang with a colon-separated PATH, which Windows cannot execute.
describe.skipIf(process.platform === 'win32')('materialized pkill guard script with stub executor', () => {
  it('matches the shared table with PATH strictly limited to guard and stub directories', () => {
    const root = createTempDir('cindy-pkill-script-');
    const stubSysDir = path.join(root, 'fake-sys-bin');
    const stubSysPkill = path.join(stubSysDir, 'pkill');
    writeExecutable(
      stubSysPkill,
      [
        '#!/bin/sh',
        'printf "STUB_EXEC"',
        'for a in "$@"; do printf "|%s" "$a"; done',
        'printf "\\n"',
        'exit "${STUB_EXIT_CODE:-0}"',
        '',
      ].join('\n'),
    );

    const guard = materializeMacOsPkillGuard({ tmpRoot: root, systemPkillPath: stubSysPkill });
    const symlinkGuardDir = path.join(root, 'symlink-guard-bin');
    fs.symlinkSync(guard.guardDir, symlinkGuardDir);
    const isolatedEnv = { PATH: `${symlinkGuardDir}:${guard.guardDir}:${stubSysDir}` };

    for (const testCase of SHARED_BLOCKED_CASES) {
      const result = runShell(guard.pkillPath, testCase.args, isolatedEnv);
      expect(result.status, JSON.stringify(testCase.args)).toBe(MACOS_PKILL_GUARD_EXIT_CODE);
      expect(result.stdout, JSON.stringify(testCase.args)).toBe('');
      expect(result.stderr.trim(), JSON.stringify(testCase.args)).toBe(MACOS_PKILL_GUARD_ERROR_MESSAGE);
      expect(result.stderr, JSON.stringify(testCase.args)).not.toContain('secret_token_xyz_123');
      expect(result.stderr, JSON.stringify(testCase.args)).not.toContain('\x1b');
    }

    for (const args of SHARED_ALLOWED_CASES) {
      const result = runShell(guard.pkillPath, args, isolatedEnv);
      expect(result.status, JSON.stringify(args)).toBe(0);
      expect(result.stdout.trim(), JSON.stringify(args)).toBe(['STUB_EXEC', ...args].join('|'));
      expect(result.stderr, JSON.stringify(args)).toBe('');
    }

    for (const code of [0, 1, 2, 3]) {
      const result = runShell(guard.pkillPath, ['-n', '-f', 'dev/server.mjs'], {
        ...isolatedEnv,
        STUB_EXIT_CODE: String(code),
      });
      expect(result.status).toBe(code);
    }
  });

  it('passes through transparently when a non-system pkill shadows the system pkill in PATH', () => {
    const root = createTempDir('cindy-pkill-gnu-pass-');
    const stubSysDir = path.join(root, 'fake-sys-bin');
    const stubGnuDir = path.join(root, 'fake-gnu-bin');
    const stubSysPkill = path.join(stubSysDir, 'pkill');
    const stubGnuPkill = path.join(stubGnuDir, 'pkill');
    writeExecutable(stubSysPkill, '#!/bin/sh\necho SYS_STUB\nexit 0\n');
    writeExecutable(stubGnuPkill, '#!/bin/sh\necho "GNU_STUB:$*"\nexit 0\n');

    const guard = materializeMacOsPkillGuard({ tmpRoot: root, systemPkillPath: stubSysPkill });
    const result = runShell(guard.pkillPath, ['-f', 'dev/server.mjs', '-n'], {
      PATH: `${guard.guardDir}:${stubGnuDir}:${stubSysDir}`,
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('GNU_STUB:-f dev/server.mjs -n');
    expect(result.stderr).toBe('');
  });

  it('exits 127 when no underlying pkill exists in PATH', () => {
    const root = createTempDir('cindy-pkill-missing-');
    const guard = materializeMacOsPkillGuard({ tmpRoot: root, systemPkillPath: path.join(root, 'absent') });
    const result = runShell(guard.pkillPath, ['-f', 'foo'], { PATH: guard.guardDir });
    expect(result.status).toBe(127);
    expect(result.stderr).toContain('command not found');
  });
});

describe.skipIf(process.platform !== 'darwin')('macOS login-shell trampolines against real path_helper', () => {
  it('survives /etc/zprofile path_helper in zsh -lc, preserves user startup files, and restores ZDOTDIR without invoking pkill', () => {
    const root = createTempDir('cindy-pkill-zdot-');
    const userHome = path.join(root, 'home');
    const customZdot = path.join(root, 'custom-zdot');
    const extraBin = path.join(root, 'extra-rg-bin');
    fs.mkdirSync(userHome, { recursive: true });
    fs.mkdirSync(customZdot, { recursive: true });
    writeExecutable(path.join(extraBin, 'rg-sentinel'), '#!/bin/sh\necho RG_OK\n');
    fs.writeFileSync(path.join(customZdot, '.zshenv'), 'export U_ENV=1\nexport SEEN_ZDOT_ENV="${ZDOTDIR-unset}"\n');
    fs.writeFileSync(path.join(customZdot, '.zprofile'), 'export U_PROF=1\nexport SEEN_ZDOT_PROF="${ZDOTDIR-unset}"\nexport PATH="/user/custom/path:$PATH"\n');
    fs.writeFileSync(path.join(customZdot, '.zlogin'), 'export U_LOGIN=1\n');

    const guard = materializeMacOsPkillGuard({ tmpRoot: root, systemPkillPath: MACOS_SYSTEM_PKILL_PATH });
    const env: Record<string, string | undefined> = {
      HOME: userHome,
      PATH: `${extraBin}:/usr/bin:/bin`,
      ZDOTDIR: customZdot,
    };
    expect(applyMacOsPkillGuardEnv(env, { mode: 'login-shell', loginShell: '/bin/zsh', guard })).toBe(true);
    expect(env.BASH_ENV).toBeUndefined();

    const loginResult = runShell(
      '/bin/zsh',
      [
        '-lc',
        [
          'echo "FILES=$U_ENV/$U_PROF/$U_LOGIN"',
          'echo "SEEN=$SEEN_ZDOT_ENV|$SEEN_ZDOT_PROF"',
          'echo "ZDOTDIR=${ZDOTDIR-unset}"',
          'echo "ZDOT_TYPE=${(t)ZDOTDIR}"',
          'echo "ORIG_VAR=${CINDY_ORIG_ZDOTDIR-unset}"',
          'echo "BASH_ENV=${BASH_ENV-unset}"',
          'echo "RG=$(command -v rg-sentinel)"',
          'echo "PKILL=$(whence -p pkill)"',
        ].join('\n'),
      ],
      env,
    );

    expect(loginResult.status).toBe(0);
    expect(loginResult.stderr).toBe('');
    expect(loginResult.stdout).toContain('FILES=1/1/1');
    expect(loginResult.stdout).toContain(`SEEN=${customZdot}|${customZdot}`);
    expect(loginResult.stdout).toContain(`ZDOTDIR=${customZdot}`);
    expect(loginResult.stdout).toContain('ZDOT_TYPE=scalar-export');
    expect(loginResult.stdout).toContain('ORIG_VAR=unset');
    expect(loginResult.stdout).toContain('BASH_ENV=unset');
    expect(loginResult.stdout).toContain(`RG=${path.join(extraBin, 'rg-sentinel')}`);
    expect(loginResult.stdout).toContain(`PKILL=${guard.pkillPath}`);

    const nonLoginResult = runShell(
      '/bin/zsh',
      ['-c', 'echo "ZDOTDIR=${ZDOTDIR-unset}|PKILL=$(whence -p pkill)"'],
      env,
    );
    expect(nonLoginResult.status).toBe(0);
    expect(nonLoginResult.stderr).toBe('');
    expect(nonLoginResult.stdout).toContain(`ZDOTDIR=${customZdot}`);
    expect(nonLoginResult.stdout).toContain(`PKILL=${guard.pkillPath}`);
  });

  it('handles .zshenv redirecting ZDOTDIR (local or exported), unsetopt RCS, set -eu, and readonly PATH/path in zsh -lc', () => {
    for (const exportZdot of [false, true]) {
      const root = createTempDir(`cindy-pkill-zdot-redir-${exportZdot ? 'exp' : 'loc'}-`);
      const userHome = path.join(root, 'home');
      const redirected = path.join(userHome, 'dot');
      fs.mkdirSync(redirected, { recursive: true });
      fs.writeFileSync(
        path.join(userHome, '.zshenv'),
        `${exportZdot ? 'export ' : ''}ZDOTDIR="$HOME/dot"\nset -eu\n`,
      );
      fs.writeFileSync(path.join(redirected, '.zprofile'), 'export FROM_DOT_PROF=1\n');
      fs.writeFileSync(path.join(redirected, '.zlogin'), 'export FROM_DOT_LOGIN=1\n');

      const guard = materializeMacOsPkillGuard({ tmpRoot: root, systemPkillPath: MACOS_SYSTEM_PKILL_PATH });
      const env: Record<string, string | undefined> = { HOME: userHome, PATH: '/usr/bin:/bin', LANG: 'C' };
      expect(applyMacOsPkillGuardEnv(env, { mode: 'login-shell', loginShell: '/bin/zsh', guard })).toBe(true);

      const res = runShell(
        '/bin/zsh',
        [
          '-lc',
          [
            'echo "DOT=${FROM_DOT_PROF-0}/${FROM_DOT_LOGIN-0}"',
            'echo "ZDOTDIR=${ZDOTDIR-unset}"',
            'echo "ZDOT_TYPE=${(t)ZDOTDIR}"',
            'echo "PKILL=$(whence -p pkill)"',
          ].join('\n'),
        ],
        env,
      );
      expect(res.status).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.stdout).toContain('DOT=1/1');
      expect(res.stdout).toContain(`ZDOTDIR=${redirected}`);
      expect(res.stdout).toContain(exportZdot ? 'ZDOT_TYPE=scalar-export' : 'ZDOT_TYPE=scalar\n');
      expect(res.stdout).toContain(`PKILL=${guard.pkillPath}`);
    }

    const noRcsRoot = createTempDir('cindy-pkill-zdot-norcs-');
    const noRcsHome = path.join(noRcsRoot, 'home');
    fs.mkdirSync(noRcsHome, { recursive: true });
    fs.writeFileSync(path.join(noRcsHome, '.zshenv'), 'unsetopt RCS\n');
    const noRcsGuard = materializeMacOsPkillGuard({ tmpRoot: noRcsRoot, systemPkillPath: MACOS_SYSTEM_PKILL_PATH });
    const noRcsEnv: Record<string, string | undefined> = { HOME: noRcsHome, PATH: '/usr/bin:/bin' };
    expect(applyMacOsPkillGuardEnv(noRcsEnv, { mode: 'login-shell', loginShell: '/bin/zsh', guard: noRcsGuard })).toBe(true);
    const noRcsRes = runShell(
      '/bin/zsh',
      ['-lc', 'echo "ZDOTDIR=${ZDOTDIR-unset}|PKILL=$(whence -p pkill)"'],
      noRcsEnv,
    );
    expect(noRcsRes.status).toBe(0);
    expect(noRcsRes.stderr).toBe('');
    expect(noRcsRes.stdout).toContain('ZDOTDIR=unset');
    expect(noRcsRes.stdout).toContain(`PKILL=${noRcsGuard.pkillPath}`);

    for (const roTarget of ['PATH', 'path']) {
      const roRoot = createTempDir(`cindy-pkill-zdot-ro-${roTarget}-`);
      const roHome = path.join(roRoot, 'home');
      fs.mkdirSync(roHome, { recursive: true });
      fs.writeFileSync(path.join(roHome, '.zprofile'), `readonly ${roTarget}\n`);
      const roGuard = materializeMacOsPkillGuard({ tmpRoot: roRoot, systemPkillPath: MACOS_SYSTEM_PKILL_PATH });
      const roEnv: Record<string, string | undefined> = { HOME: roHome, PATH: '/usr/bin:/bin' };
      expect(applyMacOsPkillGuardEnv(roEnv, { mode: 'login-shell', loginShell: '/bin/zsh', guard: roGuard })).toBe(true);
      const roRes = runShell('/bin/zsh', ['-lc', 'echo "ZDOTDIR=${ZDOTDIR-unset}|OK=1"'], roEnv);
      expect(roRes.status).toBe(0);
      expect(roRes.stderr).toBe('');
      expect(roRes.stdout).toContain('ZDOTDIR=unset|OK=1');
    }

    const roZdotRoot = createTempDir('cindy-pkill-zdot-rozdot-');
    const roZdotHome = path.join(roZdotRoot, 'home');
    const roZdotDir = path.join(roZdotHome, 'dot');
    fs.mkdirSync(roZdotDir, { recursive: true });
    fs.writeFileSync(path.join(roZdotHome, '.zshenv'), 'readonly ZDOTDIR="$HOME/dot"\n');
    fs.writeFileSync(path.join(roZdotDir, '.zprofile'), 'export RO_ZDOT_PROF=1\n');
    const roZdotGuard = materializeMacOsPkillGuard({ tmpRoot: roZdotRoot, systemPkillPath: MACOS_SYSTEM_PKILL_PATH });
    const roZdotEnv: Record<string, string | undefined> = { HOME: roZdotHome, PATH: '/usr/bin:/bin' };
    expect(applyMacOsPkillGuardEnv(roZdotEnv, { mode: 'login-shell', loginShell: '/bin/zsh', guard: roZdotGuard })).toBe(true);
    const roZdotRes = runShell('/bin/zsh', ['-lc', 'echo "PROF=${RO_ZDOT_PROF-0}|ZDOTDIR=${ZDOTDIR-unset}"'], roZdotEnv);
    expect(roZdotRes.status).toBe(0);
    expect(roZdotRes.stderr).toBe('');
    expect(roZdotRes.stdout).toContain(`PROF=1|ZDOTDIR=${roZdotDir}`);
  });

  it('does not prepend the guard in zsh -lc when user .zprofile puts a custom pkill ahead of /usr/bin', () => {
    const root = createTempDir('cindy-pkill-zdot-gnu-');
    const userHome = path.join(root, 'home');
    const customGnuDir = path.join(root, 'custom-gnu-bin');
    const customGnuPkill = path.join(customGnuDir, 'pkill');
    fs.mkdirSync(userHome, { recursive: true });
    writeExecutable(customGnuPkill, '#!/bin/sh\necho "CUSTOM_GNU:$*"\nexit 0\n');
    fs.writeFileSync(path.join(userHome, '.zprofile'), `export PATH="${customGnuDir}:$PATH"\n`);

    const guard = materializeMacOsPkillGuard({ tmpRoot: root, systemPkillPath: MACOS_SYSTEM_PKILL_PATH });
    const env: Record<string, string | undefined> = {
      HOME: userHome,
      PATH: '/usr/bin:/bin',
    };
    expect(applyMacOsPkillGuardEnv(env, { mode: 'login-shell', loginShell: '/bin/zsh', guard })).toBe(true);

    const result = runShell('/bin/zsh', ['-lc', 'echo "PKILL=$(whence -p pkill)"'], env);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(`PKILL=${customGnuPkill}`);
  });

  it('survives /etc/profile path_helper in bash -lc when BASH_ENV is unset, preserves literal $HOME BASH_ENV, and avoids ZDOTDIR leakage', () => {
    const root = createTempDir('cindy-pkill-bashenv-');
    const userHome = path.join(root, 'home');
    fs.mkdirSync(userHome, { recursive: true });
    fs.writeFileSync(path.join(userHome, '.bash_profile'), 'export U_BP=1\n');

    const guard = materializeMacOsPkillGuard({ tmpRoot: root, systemPkillPath: MACOS_SYSTEM_PKILL_PATH });
    const cleanEnv: Record<string, string | undefined> = {
      HOME: userHome,
      PATH: '/usr/bin:/bin',
    };
    expect(applyMacOsPkillGuardEnv(cleanEnv, { mode: 'login-shell', loginShell: '/bin/bash', guard })).toBe(true);
    expect(cleanEnv.ZDOTDIR).toBeUndefined();

    const cleanResult = runShell(
      '/bin/bash',
      [
        '-lc',
        [
          'echo "BP=${U_BP-0}"',
          'echo "BASH_ENV=${BASH_ENV-unset}"',
          'echo "ZDOTDIR=${ZDOTDIR-unset}"',
          'echo "PKILL=$(type -P pkill)"',
        ].join('\n'),
      ],
      cleanEnv,
    );
    expect(cleanResult.status).toBe(0);
    expect(cleanResult.stderr).toBe('');
    expect(cleanResult.stdout).toContain('BP=1');
    expect(cleanResult.stdout).toContain('BASH_ENV=unset');
    expect(cleanResult.stdout).toContain('ZDOTDIR=unset');
    expect(cleanResult.stdout).toContain(`PKILL=${guard.pkillPath}`);

    const literalHome = path.join(root, 'home-literal');
    fs.mkdirSync(literalHome, { recursive: true });
    fs.writeFileSync(path.join(literalHome, 'be.sh'), 'export U_LITERAL_BE=1\n');
    const literalEnv: Record<string, string | undefined> = {
      HOME: literalHome,
      PATH: '/usr/bin:/bin',
      BASH_ENV: '$HOME/be.sh',
    };
    expect(applyMacOsPkillGuardEnv(literalEnv, { mode: 'login-shell', loginShell: '/bin/bash', guard })).toBe(true);
    expect(literalEnv.BASH_ENV).toBe('$HOME/be.sh');
    expect(literalEnv.ZDOTDIR).toBeUndefined();
    const literalResult = runShell(
      '/bin/bash',
      ['-lc', 'echo "LITERAL_BE=${U_LITERAL_BE-0}|BASH_ENV=${BASH_ENV-unset}|ZDOTDIR=${ZDOTDIR-unset}"'],
      literalEnv,
    );
    expect(literalResult.status).toBe(0);
    expect(literalResult.stderr).toBe('');
    expect(literalResult.stdout).toContain('LITERAL_BE=1|BASH_ENV=$HOME/be.sh|ZDOTDIR=unset');

    const overrideHome = path.join(root, 'home-override');
    const customBashEnv = path.join(overrideHome, 'custom-be.sh');
    fs.mkdirSync(overrideHome, { recursive: true });
    fs.writeFileSync(customBashEnv, 'export U_CUSTOM_BE=1\n');
    fs.writeFileSync(path.join(overrideHome, '.bash_profile'), `export BASH_ENV=${JSON.stringify(customBashEnv)}\n`);
    const overrideEnv: Record<string, string | undefined> = {
      HOME: overrideHome,
      PATH: '/usr/bin:/bin',
    };
    expect(applyMacOsPkillGuardEnv(overrideEnv, { mode: 'login-shell', loginShell: '/bin/bash', guard })).toBe(true);
    const overrideResult = runShell(
      '/bin/bash',
      ['-lc', 'echo "CUSTOM_BE=${U_CUSTOM_BE-0}|ZDOTDIR=${ZDOTDIR-unset}"'],
      overrideEnv,
    );
    expect(overrideResult.status).toBe(0);
    expect(overrideResult.stderr).toBe('');
    expect(overrideResult.stdout).toContain('CUSTOM_BE=1|ZDOTDIR=unset');

    const roHome = path.join(root, 'home-ro');
    fs.mkdirSync(roHome, { recursive: true });
    fs.writeFileSync(path.join(roHome, '.bash_profile'), 'readonly PATH\n');
    const roEnv: Record<string, string | undefined> = {
      HOME: roHome,
      PATH: '/usr/bin:/bin',
    };
    expect(applyMacOsPkillGuardEnv(roEnv, { mode: 'login-shell', loginShell: '/bin/bash', guard })).toBe(true);
    const roResult = runShell('/bin/bash', ['-lc', 'echo "RO_OK=1|BASH_ENV=${BASH_ENV-unset}"'], roEnv);
    expect(roResult.status).toBe(0);
    expect(roResult.stderr).toBe('');
    expect(roResult.stdout).toContain('RO_OK=1|BASH_ENV=unset');

    const gnuBashHome = path.join(root, 'home-bash-gnu');
    const gnuBashDir = path.join(root, 'bash-gnu-bin');
    const gnuBashPkill = path.join(gnuBashDir, 'pkill');
    fs.mkdirSync(gnuBashHome, { recursive: true });
    writeExecutable(gnuBashPkill, '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(path.join(gnuBashHome, '.bash_profile'), `export PATH=${JSON.stringify(gnuBashDir)}:"$PATH"\n`);
    const gnuBashEnv: Record<string, string | undefined> = {
      HOME: gnuBashHome,
      PATH: '/usr/bin:/bin',
    };
    expect(applyMacOsPkillGuardEnv(gnuBashEnv, { mode: 'login-shell', loginShell: '/bin/bash', guard })).toBe(true);
    const gnuBashResult = runShell('/bin/bash', ['-lc', 'echo "PKILL=$(type -P pkill)|BASH_ENV=${BASH_ENV-unset}"'], gnuBashEnv);
    expect(gnuBashResult.status).toBe(0);
    expect(gnuBashResult.stderr).toBe('');
    expect(gnuBashResult.stdout).toContain(`PKILL=${gnuBashPkill}|BASH_ENV=unset`);

    const spacePathHome = path.join(root, 'home-bash-space');
    fs.mkdirSync(spacePathHome, { recursive: true });
    fs.writeFileSync(path.join(spacePathHome, '.bash_profile'), 'export PATH="/usr/local/My Tools:$PATH"\n');
    const spacePathEnv: Record<string, string | undefined> = {
      HOME: spacePathHome,
      PATH: '/usr/bin:/bin:/Applications/Visual Studio Code.app/Contents/Resources/app/bin',
    };
    expect(applyMacOsPkillGuardEnv(spacePathEnv, { mode: 'login-shell', loginShell: '/bin/bash', guard })).toBe(true);
    const spacePathResult = runShell(
      '/bin/bash',
      ['-lc', 'echo "PKILL=$(type -P pkill)|BASH_ENV=${BASH_ENV-unset}"'],
      spacePathEnv,
    );
    expect(spacePathResult.status).toBe(0);
    expect(spacePathResult.stderr).toBe('');
    expect(spacePathResult.stdout).toContain(`PKILL=${guard.pkillPath}|BASH_ENV=unset`);
  });
});
