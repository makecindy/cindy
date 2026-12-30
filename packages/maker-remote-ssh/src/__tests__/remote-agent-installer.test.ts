import { beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import codexPackage from '../../../../tools/codex-package/latest.json';
import { resolvePosixShell } from '../../../../scripts/lib/posix-shell.mjs';

import { BOOTSTRAP_SH, VERIFY_CODEX_LAYOUT_SH } from '../bootstrap/bootstrap-script.js';
import {
  installRemoteAgent,
  PINNED_CLAUDE_CODE_VERSION,
  PINNED_CODEX_RELEASE_VERSION,
  PINNED_PI_VERSION,
  probeRemoteAgent,
  uninstallRemoteAgent,
} from '../bootstrap/installer.js';
import type { RemoteHost } from '../RemoteHost.js';

describe('remote agent installer', () => {
  let bash: string;

  const runReadinessScenario = async (
    complete: boolean, version: string, getProxySetup?: () => Promise<string>,
  ) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-readiness-'));
    try {
      const installDir = path.join(root, '.xdt-server', 'v1');
      const current = path.join(installDir, 'codex-home', 'packages', 'standalone', 'current');
      const files = complete
        ? ['codex', 'bin/codex', 'bin/codex-code-mode-host', 'codex-path/rg', 'codex-resources/bwrap', 'codex-package.json']
        : ['codex'];
      for (const file of files) {
        const target = path.join(current, file);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, '#!/bin/sh\nprintf "codex-cli ' + version + '\\n"\n');
        chmodSync(target, 0o755);
      }
      writeFileSync(path.join(installDir, '.installed-codex'), '');
      const downloader = path.join(root, 'curl');
      writeFileSync(downloader, '#!/bin/sh\nprintf "child-proxy=%s\\n" "$https_proxy"\nexit 1\n');
      chmodSync(downloader, 0o755);
      const outputs: string[] = [];
      const host = {
        exec: async (command: string, opts: { input?: string }) => {
          const args = [...command.matchAll(/'([^']*)'/g)].map((match) => match[1]);
          expect(args).toContain(PINNED_CODEX_RELEASE_VERSION);
          expect(command).not.toContain('.invalid');
          const result = spawnSync(bash, ['-s', '--', ...args], {
            cwd: root, encoding: 'utf8',
            timeout: 20_000, killSignal: 'SIGKILL', windowsHide: true,
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
            input: 'export HOME="$PWD" PATH="$PWD:$PATH" https_proxy=http://ambient.invalid\nwget() { return 1; }\n' + opts.input,
          });
          expect(result.error).toBeUndefined();
          outputs.push(result.stdout);
          return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
        },
      } as Pick<RemoteHost, 'exec'> as RemoteHost;
      const probe = await probeRemoteAgent(host, 'codex');
      const install = await installRemoteAgent(host, 'codex', undefined, getProxySetup);
      return { probe, install, outputs };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  beforeAll(async () => {
    const shell = resolvePosixShell('bash');
    if (!shell) throw new Error('Git Bash is required for the remote bootstrap tests');
    bash = shell;
    await runReadinessScenario(false, PINNED_CODEX_RELEASE_VERSION);
  }, 60_000);

  it('passes the pinned Codex release to the remote bootstrap script', async () => {
    const calls: Array<{ command: string; input: string }> = [];
    const host = {
      exec: async (command: string, opts: { input?: string }) => {
        calls.push({ command, input: opts.input ?? '' });
        return {
          exitCode: 0,
          stdout: [
            'PROBE_START',
            'INSTALL_DIR /home/u/.xdt-server/v1',
            `READY ${PINNED_CODEX_RELEASE_VERSION}`,
          ].join('\n'),
          stderr: '',
        };
      },
    } as Pick<RemoteHost, 'exec'> as RemoteHost;

    const result = await installRemoteAgent(host, 'codex');

    expect(result.ready).toBe(true);
    expect(result.installedVersion).toBe(PINNED_CODEX_RELEASE_VERSION);
    expect(PINNED_CODEX_RELEASE_VERSION).toBe(codexPackage.version);
    expect(result.binaryPath).toBe('/home/u/.xdt-server/v1/codex-home/packages/standalone/current/codex');
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toContain(`'${PINNED_CODEX_RELEASE_VERSION}'`);
    expect(calls[0].input).toBe(BOOTSTRAP_SH);
  });

  it('runs install.sh with --release when a Codex release arg is present', () => {
    expect(BOOTSTRAP_SH).toContain('INSTALLER_URL="https://github.com/openai/codex/releases/download/rust-v$CODEX_RELEASE/install.sh"');
    expect(BOOTSTRAP_SH).toContain('sh "$INSTALLER_TMP" --release "$CODEX_RELEASE"');
  });

  it.each(['missing', 'broken', 'complete', 'incomplete archive', 'interrupted extraction', 'install fails', 'rollback fails'])(
    'checks bundled npm before installing Claude Code (%s)',
    (scenario) => {
      const home = mkdtempSync(path.join(os.tmpdir(), 'cindy npm-'));
      try {
        const run = (setup: string) => {
          const result = spawnSync(bash, ['-s', '--', 'claude-code', 'v1', '22.13.0', 'https://example.invalid', '', '1.2.3'], {
            cwd: home, encoding: 'utf8', windowsHide: true, timeout: 15_000,
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
            input: [
              'export HOME="$PWD" PATH="$PWD/system:$PATH"',
              'uname() { if [ "$1" = -s ]; then echo Linux; else echo x86_64; fi; }',
              'curl() { echo download >> "$HOME/downloads"; cp "$HOME/release.tgz" "$5"; }',
              'wget() { return 1; }',
              setup, BOOTSTRAP_SH,
            ].join('\n'),
          });
          if (result.error) throw result.error;
          return result;
        };
        const failed = scenario === 'incomplete archive' || scenario === 'interrupted extraction';
        const moveFailed = scenario === 'install fails' || scenario === 'rollback fails';
        const result = run([
          'set -e',
          'bin=.xdt-server/v1/node/bin',
          'mkdir -p "$bin" system release/bin',
          'printf \'#!/bin/sh\\necho system >> "$HOME/system-used"\\nexit 1\\n\' > system/node',
          'cp system/node system/npm',
          'printf "#!/bin/sh\\necho 22.13.0\\n" > release/bin/node',
          'cat > release/bin/npm <<\'EOF\'',
          '#!/bin/sh',
          '[ "$(node -p process.versions.node)" = 22.13.0 ] || exit 1',
          'if [ "$1" = --version ]; then echo 10.0.0; exit 0; fi',
          '[ "$1" = install ] || exit 1',
          'mkdir -p node_modules/.bin',
          'printf "#!/bin/sh\\necho 1.2.3\\n" > node_modules/.bin/claude',
          'chmod +x node_modules/.bin/claude',
          'EOF',
          'chmod +x system/* release/bin/*',
          failed ? '' : 'cp release/bin/node "$bin/node"',
          'echo old > "$bin/old"',
          scenario === 'complete' ? 'cp release/bin/npm "$bin/npm"' : '',
          scenario === 'broken' ? 'printf "#!/bin/sh\\nexit 1\\n" > "$bin/npm"; chmod +x "$bin/npm"' : '',
          scenario === 'incomplete archive' ? 'rm release/bin/npm' : '',
          'tar -czf release.tgz release',
          moveFailed ? 'mv() { [ "$1" != "$STAGE/new" ] && ' +
            (scenario === 'rollback fails' ? '[ "$1" != "$STAGE/old" ] && ' : '') + 'command mv "$@"; }' : '',
          scenario === 'interrupted extraction' ? 'tar() { command tar "$@"; return 1; }' : '',
          'set +e',
        ].join('\n'));

        const install = path.join(home, '.xdt-server', 'v1');
        if (moveFailed) {
          expect(result.status, result.stdout + result.stderr).toBe(7);
          const stages = readdirSync(install).filter(name => name.startsWith('.node-stage.'));
          const rollbackFailed = scenario === 'rollback fails';
          expect(stages).toHaveLength(rollbackFailed ? 1 : 0);
          const location = rollbackFailed ? stages[0] + '/old' : 'node';
          if (rollbackFailed) expect(result.stdout).toContain('/.xdt-server/v1/' + location);
          expect(existsSync(path.join(install, location, 'bin', 'old'))).toBe(true);
          const check = spawnSync(bash, ['-c', './' + location + '/bin/node -p process.versions.node'], {
            cwd: install, encoding: 'utf8', windowsHide: true, timeout: 5_000,
          });
          expect(check.status).toBe(0);
          expect(check.stdout.trim()).toBe('22.13.0');
          return;
        }
        const cached = scenario === 'complete';
        expect(result.status, result.stdout + result.stderr).toBe(failed ? 7 : 0);
        expect(existsSync(path.join(install, 'node', 'bin', 'old'))).toBe(cached || failed);
        expect(existsSync(path.join(install, '.installed-claude-code'))).toBe(!failed);
        expect(existsSync(path.join(home, 'system-used'))).toBe(false);
        if (failed) {
          expect(existsSync(path.join(install, 'node', 'bin', 'node'))).toBe(false);
          expect(run('').status).toBe(scenario === 'interrupted extraction' ? 0 : 7);
        } else {
          expect(result.stdout).toContain('READY 1.2.3');
          const ready = run('');
          expect(ready.stdout).toContain('READY 1.2.3');
          expect(ready.stdout).not.toContain('NODE_CACHED');
          expect(ready.stdout).not.toContain('NODE_INSTALL_START');
          const downloads = path.join(home, 'downloads');
          if (cached) expect(existsSync(downloads)).toBe(false);
          else expect(readFileSync(downloads, 'utf8').trim()).toBe('download');
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it('keeps the generated bootstrap valid bash', () => {
    const result = spawnSync(bash, ['-n'], { input: BOOTSTRAP_SH, encoding: 'utf8' });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    ['error', 'ENOTEMPTY', 'rename', true],
    ['ERR!', 'ENOTEMPTY', 'rename', true],
    ['error', 'ENOTEMPTY', 'unlink', false],
    ['error', 'EAI_AGAIN', 'rename', false],
  ] as const)('classifies npm %s %s %s and permits explicit repair', async (prefix, code, syscall, conflict) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-claude-install-'));
    try {
      const dir = path.join(root, '.xdt-server', 'v1');
      const bin = path.join(dir, 'node', 'bin');
      mkdirSync(bin, { recursive: true });
      const stub = (name: string, script: string) => {
        const file = path.join(bin, name);
        writeFileSync(file, '#!/bin/sh\n' + script + '\n');
        chmodSync(file, 0o755);
      };
      stub('node', 'echo 22.13.0');
      stub('npm', [
        'if [ "$1" = --version ]; then echo 10.0.0; exit 0; fi',
        'echo run >> "$HOME/calls"',
        "awk 'BEGIN { for (i=0; i<205; i++) print \"fixture-private-path\" }'",
        `echo "npm ${prefix} code ${code}" >&2`,
        `echo "npm ${prefix} syscall ${syscall}" >&2`,
        'exit 217',
      ].join('\n'));
      const host: Pick<RemoteHost, 'exec'> = {
        async exec(command, opts) {
          const args = [...command.matchAll(/'([^']*)'/g)].map(match => match[1]);
          const result = spawnSync(bash, ['-s', '--', ...args], {
            cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000,
            input: 'export HOME="$PWD"\n' + opts?.input,
          });
          if (result.error) throw result.error;
          return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, signal: result.signal };
        },
      };
      const events: unknown[] = [];
      const automatic = () => installRemoteAgent(host, 'claude-code', event => events.push(event), undefined,
        { automaticClaudeInstall: true });
      const first = await automatic();
      expect(first.ready).toBe(false);
      expect(first.error).toContain('npm install failed (exit 217)');
      expect(first.error?.includes('ENOTEMPTY (rename)')).toBe(conflict);
      expect((await automatic()).error).toBe(first.error);
      expect(readFileSync(path.join(root, 'calls'), 'utf8').trim().split(/\r?\n/)).toHaveLength(conflict ? 1 : 2);
      expect(existsSync(path.join(dir, '.installed-claude-code'))).toBe(false);
      if (conflict) expect(JSON.stringify(events)).not.toContain('fixture-private-path');
      stub('npm', `if [ "$1" = --version ]; then echo 10.0.0; exit 0; fi
mkdir -p node_modules/.bin
printf '#!/bin/sh\\necho ${PINNED_CLAUDE_CODE_VERSION}\\n' > node_modules/.bin/claude
chmod +x node_modules/.bin/claude`);
      expect((await installRemoteAgent(host, 'claude-code')).ready).toBe(true);
      expect((await automatic()).ready).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['keeps a valid claude.exe binary during upgrade', 'kept', '#!/bin/sh\nprintf "0.0.1\\n"\n'],
    ['wipes a placeholder claude.exe script during upgrade', 'wiped', 'echo "Error: claude native binary not installed." >&2\n'],
  ] as const)('%s', async (_name, expected, fixture) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-claude-exe-'));
    try {
      const dir = path.join(root, '.xdt-server', 'v1');
      const nodeBin = path.join(dir, 'node', 'bin');
      mkdirSync(nodeBin, { recursive: true });
      const stub = (name: string, script: string) => {
        const file = path.join(nodeBin, name);
        writeFileSync(file, '#!/bin/sh\n' + script + '\n');
        chmodSync(file, 0o755);
      };
      stub('node', 'echo 22.13.0');
      stub('npm', [
        'if [ "$1" = --version ]; then echo 10.0.0; exit 0; fi',
        `if [ -f node_modules/@anthropic-ai/claude-code/bin/claude.exe ]; then echo kept > "$HOME/observed"; else echo wiped > "$HOME/observed"; fi`,
        'mkdir -p node_modules/@anthropic-ai/claude-code/bin node_modules/.bin',
        `printf '#!/bin/sh\\nprintf "${PINNED_CLAUDE_CODE_VERSION}\\\\n"\\n' > node_modules/@anthropic-ai/claude-code/bin/claude.exe`,
        'chmod +x node_modules/@anthropic-ai/claude-code/bin/claude.exe',
        'ln -sf ../@anthropic-ai/claude-code/bin/claude.exe node_modules/.bin/claude',
      ].join('\n'));
      const packageDir = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
      mkdirSync(packageDir, { recursive: true });
      const target = path.join(packageDir, 'claude.exe');
      writeFileSync(target, fixture);
      chmodSync(target, 0o755);
      const binDir = path.join(dir, 'node_modules', '.bin');
      mkdirSync(binDir, { recursive: true });
      symlinkSync('../@anthropic-ai/claude-code/bin/claude.exe', path.join(binDir, 'claude'));
      writeFileSync(path.join(dir, '.installed-claude-code'), '');
      const host: Pick<RemoteHost, 'exec'> = {
        async exec(command, opts) {
          const args = [...command.matchAll(/'([^']*)'/g)].map(match => match[1]);
          const result = spawnSync(bash, ['-s', '--', ...args], {
            cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000,
            input: 'export HOME="$PWD"\n' + opts?.input,
          });
          if (result.error) throw result.error;
          return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, signal: result.signal };
        },
      };
      const events: unknown[] = [];
      const result = await installRemoteAgent(host, 'claude-code', event => events.push(event));
      expect(readFileSync(path.join(root, 'observed'), 'utf8').trim()).toBe(expected);
      expect(result.ready).toBe(true);
      const logs = events
        .map(event => (event as { kind?: string; line?: string }))
        .filter(event => event.kind === 'install-log')
        .map(event => event.line ?? '');
      expect(logs.some(line => line.includes('NFS') || line.includes('.nfs'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('quarantines stale Claude package trees before npm install', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-claude-stale-tree-'));
    try {
      const dir = path.join(root, '.xdt-server', 'v1');
      const nodeBin = path.join(dir, 'node', 'bin');
      const staleDir = path.join(dir, 'node_modules', '@anthropic-ai', '.claude-code-stale', 'bin');
      mkdirSync(nodeBin, { recursive: true });
      mkdirSync(staleDir, { recursive: true });
      writeFileSync(path.join(staleDir, '.nfs0000000000000001'), 'in use');
      const stub = (name: string, script: string) => {
        const file = path.join(nodeBin, name);
        writeFileSync(file, '#!/bin/sh\n' + script + '\n');
        chmodSync(file, 0o755);
      };
      stub('node', 'echo 22.13.0');
      stub('npm', [
        'if [ "$1" = --version ]; then echo 10.0.0; exit 0; fi',
        'if [ -e node_modules/@anthropic-ai/.claude-code-stale ]; then echo not-quarantined > "$HOME/observed"; else echo quarantined > "$HOME/observed"; fi',
        'mkdir -p node_modules/.bin',
        `printf '#!/bin/sh\\nprintf "${PINNED_CLAUDE_CODE_VERSION}\\\\n"\\n' > node_modules/.bin/claude`,
        'chmod +x node_modules/.bin/claude',
      ].join('\n'));
      const host: Pick<RemoteHost, 'exec'> = {
        async exec(command, opts) {
          const args = [...command.matchAll(/'([^']*)'/g)].map(match => match[1]);
          const result = spawnSync(bash, ['-s', '--', ...args], {
            cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000,
            input: 'export HOME="$PWD"\n' + opts?.input,
          });
          if (result.error) throw result.error;
          return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, signal: result.signal };
        },
      };

      const events: unknown[] = [];
      const result = await installRemoteAgent(host, 'claude-code', event => events.push(event));

      expect(result.ready).toBe(true);
      expect(readFileSync(path.join(root, 'observed'), 'utf8').trim()).toBe('quarantined');
      expect(readdirSync(dir).some(entry => entry.startsWith('.anthropic-ai-retired-'))).toBe(true);
      const logs = events
        .map(event => (event as { kind?: string; line?: string }))
        .filter(event => event.kind === 'install-log')
        .map(event => event.line ?? '');
      expect(logs.some(line => line.includes('.nfs') && line.includes('NFS') && line.toLowerCase().includes('local disk'))).toBe(true);
      expect(logs.every(line => !line.includes(root))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    [1, true],
    [2, false],
  ] as const)('retries a late npm rename conflict at most once (%i failures)', async (failures, ready) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-claude-rename-retry-'));
    try {
      const dir = path.join(root, '.xdt-server', 'v1');
      const nodeBin = path.join(dir, 'node', 'bin');
      mkdirSync(nodeBin, { recursive: true });
      const stub = (name: string, script: string) => {
        const file = path.join(nodeBin, name);
        writeFileSync(file, '#!/bin/sh\n' + script + '\n');
        chmodSync(file, 0o755);
      };
      stub('node', 'echo 22.13.0');
      stub('npm', [
        'if [ "$1" = --version ]; then echo 10.0.0; exit 0; fi',
        'attempts=$(cat "$HOME/npm-attempts" 2>/dev/null || echo 0)',
        'attempts=$((attempts + 1))',
        'echo "$attempts" > "$HOME/npm-attempts"',
        'if [ "$attempts" -le ' + failures + ' ]; then',
        '  mkdir -p node_modules/@anthropic-ai/.claude-code-retry/bin',
        '  printf in-use > node_modules/@anthropic-ai/.claude-code-retry/bin/.nfs0000000000000002',
        '  echo "npm error code ENOTEMPTY" >&2',
        '  echo "npm error syscall rename" >&2',
        '  exit 217',
        'fi',
        'mkdir -p node_modules/.bin',
        `printf '#!/bin/sh\\nprintf "${PINNED_CLAUDE_CODE_VERSION}\\\\n"\\n' > node_modules/.bin/claude`,
        'chmod +x node_modules/.bin/claude',
      ].join('\n'));
      const host: Pick<RemoteHost, 'exec'> = {
        async exec(command, opts) {
          const args = [...command.matchAll(/'([^']*)'/g)].map(match => match[1]);
          const result = spawnSync(bash, ['-s', '--', ...args], {
            cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000,
            input: 'export HOME="$PWD"\n' + opts?.input,
          });
          if (result.error) throw result.error;
          return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, signal: result.signal };
        },
      };

      const result = await installRemoteAgent(host, 'claude-code');

      expect(readFileSync(path.join(root, 'npm-attempts'), 'utf8').trim()).toBe('2');
      expect(result.ready).toBe(ready);
      if (!ready) expect(result.error).toContain('ENOTEMPTY (rename)');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])('copies the synthetic login only for the legacy installer (create-only %s)', async missingCodexOnly => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-login-mirror-'));
    try {
      const login = path.join(root, '.codex', 'auth.json');
      mkdirSync(path.dirname(login));
      const source = '{"testFixture":true}';
      writeFileSync(login, source);
      const host: Pick<RemoteHost, 'exec'> = {
        async exec(command, opts) {
          const args = [...command.matchAll(/'([^']*)'/g)].map(match => match[1]);
          const result = spawnSync(bash, ['-s', '--', ...args], {
            cwd: root, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL', windowsHide: true,
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
            input: 'export HOME="$PWD"\nawk() { return 0; }; curl() { return 1; }\n' + opts?.input,
          });
          expect(result.error).toBeUndefined();
          return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, signal: result.signal };
        },
      };
      await installRemoteAgent(host, 'codex', undefined, undefined,
        missingCodexOnly ? { missingCodexOnly, copyCodexLogin: false } : undefined);
      const mirrored = path.join(root, '.xdt-server', 'v1', 'codex-home', 'auth.json');
      expect(existsSync(mirrored)).toBe(!missingCodexOnly);
      expect(readFileSync(login, 'utf8')).toBe(source);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { name: 'legacy standalone requires upgrade', os: 'Darwin', legacy: true, missing: '', ok: false },
    { name: 'complete macOS package', os: 'Darwin', legacy: false, missing: 'codex-resources/bwrap', ok: true },
    { name: 'complete Linux package', os: 'Linux', legacy: false, missing: '', ok: true },
    { name: 'missing code-mode host', os: 'Darwin', legacy: false, missing: 'bin/codex-code-mode-host', ok: false },
    { name: 'missing ripgrep', os: 'Darwin', legacy: false, missing: 'codex-path/rg', ok: false },
    { name: 'missing package manifest', os: 'Darwin', legacy: false, missing: 'codex-package.json', ok: false },
    { name: 'missing Linux sandbox', os: 'Linux', legacy: false, missing: 'codex-resources/bwrap', ok: false },
  ])('checks $name using the remote layout guard', ({ os: remoteOs, legacy, missing, ok }) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-ssh-codex-layout-'));
    try {
      const files = legacy ? ['codex'] : [
        'codex', 'codex-package.json', 'bin/codex', 'bin/codex-code-mode-host',
        'codex-path/rg', 'codex-resources/bwrap',
      ];
      if (!legacy) mkdirSync(path.join(root, 'codex-resources'), { recursive: true });
      for (const file of files.filter((file) => file !== missing)) {
        const destination = path.join(root, file);
        mkdirSync(path.dirname(destination), { recursive: true });
        writeFileSync(destination, '#!/bin/sh\nexit 0\n');
        chmodSync(destination, 0o755);
      }
      const result = spawnSync(bash, ['-c', `
        BIN_PATH="$PWD/codex"
        uname() { printf '%s\n' '${remoteOs}'; }
        ${VERIFY_CODEX_LAYOUT_SH}
        verify_codex_layout
      `], { cwd: root, encoding: 'utf8' });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(ok ? 0 : 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('pins Claude Code for probe and install, and rejects a stale sentinel version', async () => {
    const calls: Array<{ command: string; input: string }> = [];
    const host = {
      exec: async (command: string, opts: { input?: string }) => {
        calls.push({ command, input: opts.input ?? '' });
        return {
          exitCode: 0,
          stdout: [
            'INSTALL_DIR /home/u/.xdt-server/v1',
            'NOT_INSTALLED',
          ].join('\n'),
          stderr: '',
        };
      },
    } as Pick<RemoteHost, 'exec'> as RemoteHost;

    const probe = await probeRemoteAgent(host, 'claude-code');
    expect(probe.installed).toBe(false);
    expect(calls[0].command).toContain(`'${PINNED_CLAUDE_CODE_VERSION}'`);
    expect(calls[0].input).toContain(
      '[ "${V%% *}" = "$CLAUDE_RELEASE" ]',
    );

    await installRemoteAgent(host, 'claude-code');
    expect(calls[1].command).toContain(`'${PINNED_CLAUDE_CODE_VERSION}'`);
    expect(calls[1].input).toContain(
      'NPM_PKG="@anthropic-ai/claude-code@$CLAUDE_RELEASE"',
    );
    expect(calls[1].input).toContain(
      '$AGENT_KIND version $V does not match managed pin',
    );
  });

  it.each([
    { name: 'legacy standalone', complete: false, version: PINNED_CODEX_RELEASE_VERSION, ready: false, proxy: 'ambient' },
    { name: 'old full package', complete: true, version: '0.0.1', ready: false, proxy: 'configured' },
    { name: 'current full package', complete: true, version: PINNED_CODEX_RELEASE_VERSION, ready: true, proxy: 'unavailable' },
  ])('probe and bootstrap agree on $name readiness', async ({ complete, version, ready, proxy }) => {
    const getProxySetup = proxy === 'ambient' ? undefined : async () => {
      if (proxy === 'unavailable') throw new Error('cached install attempted to start the proxy');
      return 'export https_proxy=http://configured.invalid\n';
    };
    const { probe, install, outputs } = await runReadinessScenario(complete, version, getProxySetup);
    expect(probe.installed).toBe(ready);
    expect(install.ready).toBe(ready);
    if (complete && !ready) {
      expect(outputs.at(-1)).toContain(`version codex-cli ${version} does not match managed pin`);
      expect(outputs.at(-1)).not.toContain('[verify-fail file]');
      expect(outputs.at(-1)).not.toContain('[verify-fail head]');
    }
    if (ready) {
      expect(outputs.at(-1)).not.toContain('INSTALL_START');
    } else {
      expect(outputs.at(-1)).toContain('INSTALL_START codex-package');
      expect(outputs.at(-1)).toContain(`child-proxy=http://${proxy}.invalid`);
    }
  });

  it('probes pi binary presence + version match', async () => {
    const calls: Array<{ command: string; input: string }> = [];
    const host = {
      exec: async (command: string, opts: { input?: string }) => {
        calls.push({ command, input: opts.input ?? '' });
        return {
          exitCode: 0,
          stdout: [
            'INSTALL_DIR /home/u/.xdt-server/v1',
            `READY ${PINNED_PI_VERSION}`,
          ].join('\n'),
          stderr: '',
        };
      },
    } as Pick<RemoteHost, 'exec'> as RemoteHost;

    const probe = await probeRemoteAgent(host, 'pi');
    expect(probe.installed).toBe(true);
    expect(probe.installedVersion).toBe(PINNED_PI_VERSION);
    expect(probe.binaryPath).toBe('/home/u/.xdt-server/v1/pi/pi');
    expect(calls[0].command).toContain(`'${PINNED_PI_VERSION}'`);
  });

  it('pi install passes the 4 POSIX SHA256 args and binary layout', async () => {
    const calls: Array<{ command: string; input: string }> = [];
    const host = {
      exec: async (command: string, opts: { input?: string }) => {
        calls.push({ command, input: opts.input ?? '' });
        return {
          exitCode: 0,
          stdout: [
            'INSTALL_DIR /home/u/.xdt-server/v1',
            'INSTALL_START pi',
            'INSTALL_LOG sha256 ok',
            'INSTALL_DONE',
            `READY ${PINNED_PI_VERSION}`,
          ].join('\n'),
          stderr: '',
        };
      },
    } as Pick<RemoteHost, 'exec'> as RemoteHost;

    const result = await installRemoteAgent(host, 'pi');
    expect(result.ready).toBe(true);
    expect(result.installedVersion).toBe(PINNED_PI_VERSION);
    expect(result.binaryPath).toBe('/home/u/.xdt-server/v1/pi/pi');
    expect(calls[0].command).toContain(`'${PINNED_PI_VERSION}'`);
    expect(calls[0].command.match(/'[0-9a-f]{64}'/g)?.length).toBe(4);
    expect(calls[0].input).toContain('pi-${OS_TAG}-${ARCH_TAG}.tar.gz');
    expect(calls[0].input).toContain('shasum -a 256 -c -');
    expect(calls[0].input).toContain('tar xzf "$TMP/pi.tgz" -C "$TMP/extract"');
    expect(calls[0].input).toContain('mv "$TMP/extract/pi" "$INSTALL_DIR/pi"');
  });

  it('pi uninstall kills pi-manager daemon (pidfile) then removes dirs', async () => {
    const calls: Array<{ command: string; label?: string }> = [];
    const host = {
      exec: async (command: string, opts?: { label?: string }) => {
        calls.push({ command, label: opts?.label });
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    } as Pick<RemoteHost, 'exec'> as RemoteHost;

    await uninstallRemoteAgent(host, 'pi');

    expect(calls.length).toBe(2);

    const killCmd = calls[0].command;
    expect(killCmd).toContain('pi-manager/pi-manager.pid');
    expect(killCmd).toContain('kill -0 "$PID"');
    expect(killCmd).toContain('grep -F -- "pi-manager.mjs"');
    expect(killCmd).toContain('grep -F -- "--socket');
    expect(killCmd).toContain('kill "$PID"');
    expect(killCmd).toContain('|| true');
    expect(killCmd).toContain('seq 1 15');
    expect(killCmd).toContain('kill -0 "$PID" 2>/dev/null || break');
    expect(killCmd).not.toContain('|| { echo KILLED; exit 0; }');
    expect(killCmd).toContain('kill -9 "$PID"');
    expect(killCmd).toContain('WARN: pi-manager daemon (PID $PID) still alive after SIGKILL');
    expect(killCmd).toContain('grep -v -F "grep"');
    expect(killCmd).toContain('[ "$ORPHAN" = "$$" ] && continue');
    expect(killCmd).not.toContain('pi-daemon.py kill');

    const rmCmd = calls[1].command;
    expect(rmCmd).toContain('rm -rf');
    expect(rmCmd).toContain('/pi ');
    expect(rmCmd).toContain('/pi-manager ');
    expect(rmCmd).toContain('/pi-daemon');
    expect(rmCmd).toContain('/pi-oneshot');
    expect(rmCmd).toContain('.installed-pi');
  });

  it('pi uninstall killDaemons runs BEFORE rm (kill depends on daemon process)', async () => {
    const labels: string[] = [];
    const host = {
      exec: async (_command: string, opts?: { label?: string }) => {
        labels.push(opts?.label ?? '');
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    } as Pick<RemoteHost, 'exec'> as RemoteHost;

    await uninstallRemoteAgent(host, 'pi');

    const killIdx = labels.findIndex((l) => l === 'uninstall-pi-kill-daemons');
    const rmIdx = labels.findIndex((l) => l === 'uninstall-pi');
    expect(killIdx).toBeGreaterThanOrEqual(0);
    expect(rmIdx).toBeGreaterThanOrEqual(0);
    expect(killIdx).toBeLessThan(rmIdx);
  });
});
