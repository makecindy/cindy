import { beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

  it('keeps the generated bootstrap valid bash', () => {
    const result = spawnSync(bash, ['-n'], { input: BOOTSTRAP_SH, encoding: 'utf8' });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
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

  const resolvePosixRoot = (root: string): string => {
    const res = spawnSync(bash, ['-c', 'pwd -P'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 10_000,
      killSignal: 'SIGKILL',
      windowsHide: true,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    expect(res.error).toBeUndefined();
    expect(res.status, res.stderr).toBe(0);
    return res.stdout.trim();
  };

  const makeIsolatedBashHost = (
    root: string,
    extraRelPathDirs: string[] = [],
    options?: { shellExpr?: string },
  ): Pick<RemoteHost, 'exec'> => ({
    async exec(command, opts) {
      const args = [...command.matchAll(/'([^']*)'/g)].map((match) => match[1]);
      const pathEntries = [
        ...extraRelPathDirs.map((rel) => `"$HOME/${rel.replace(/(["\\$`])/g, '\\$1')}"`),
        '/usr/bin',
        '/bin',
      ].join(':');
      const shellExpr = options?.shellExpr ?? '/bin/sh';
      const prelude = [
        'export HOME="$(pwd -P)"',
        `export PATH=${pathEntries}`,
        `export SHELL=${shellExpr}`,
        'unset ZDOTDIR',
      ].join('\n');
      const result = spawnSync(bash, ['-s', '--', ...args], {
        cwd: root,
        encoding: 'utf8',
        timeout: 20_000,
        killSignal: 'SIGKILL',
        windowsHide: true,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        input: `${prelude}\n${opts?.input ?? ''}`,
      });
      expect(result.error).toBeUndefined();
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, signal: result.signal };
    },
  });

  it('discovers PATH-installed claude (including spaces in path/version) when managed install is absent', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-claude-path-probe-'));
    try {
      const binDir = path.join(root, 'custom tools', 'bin');
      mkdirSync(binDir, { recursive: true });
      const claudeBin = path.join(binDir, 'claude');
      writeFileSync(claudeBin, '#!/bin/sh\nprintf "2.1.104 (Claude Code)\\n"\n');
      chmodSync(claudeBin, 0o755);

      const posixRoot = resolvePosixRoot(root);
      const host = makeIsolatedBashHost(root, ['custom tools/bin']);
      const probe = await probeRemoteAgent(host, 'claude-code');
      expect(probe.installed).toBe(true);
      expect(probe.fromPath).toBe(true);
      expect(probe.binaryPath).toBe(`${posixRoot}/custom tools/bin/claude`);
      expect(probe.installedVersion).toBe('2.1.104 (Claude Code)');
      expect(probe.nodeReady).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the claude-code probe script valid bash', async () => {
    let capturedScript = '';
    const host = {
      exec: async (_command: string, opts?: { input?: string }) => {
        capturedScript = opts?.input ?? '';
        return { exitCode: 0, stdout: 'INSTALL_DIR /home/u/.xdt-server/v1\nNOT_INSTALLED\n', stderr: '' };
      },
    } as Pick<RemoteHost, 'exec'> as RemoteHost;

    await probeRemoteAgent(host, 'claude-code');
    const syntax = spawnSync(bash, ['-n'], { input: capturedScript, encoding: 'utf8' });
    expect(syntax.error).toBeUndefined();
    expect(syntax.status, syntax.stderr).toBe(0);
  });

  it('resolves mise-shimmed claude to the real binary path and runs --version with sibling node even without bundled node', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-claude-mise-probe-'));
    try {
      const realNodeBinDir = path.join(root, '.local', 'share', 'mise', 'installs', 'node', '24', 'bin');
      const shimsDir = path.join(root, '.local', 'share', 'mise', 'shims');
      const localBinDir = path.join(root, '.local', 'bin');
      mkdirSync(realNodeBinDir, { recursive: true });
      mkdirSync(shimsDir, { recursive: true });
      mkdirSync(localBinDir, { recursive: true });

      const fakeNode = path.join(realNodeBinDir, 'node');
      writeFileSync(fakeNode, '#!/bin/sh\nprintf "2.1.104 (Claude Code)\\n"\n');
      chmodSync(fakeNode, 0o755);

      const realClaude = path.join(realNodeBinDir, 'claude');
      writeFileSync(realClaude, '#!/usr/bin/env node\nconsole.log("unused");\n');
      chmodSync(realClaude, 0o755);

      const miseShim = path.join(shimsDir, 'claude');
      writeFileSync(miseShim, '#!/bin/sh\nexit 127\n');
      chmodSync(miseShim, 0o755);

      const fakeMise = path.join(localBinDir, 'mise');
      writeFileSync(
        fakeMise,
        '#!/bin/sh\nif [ "$1" = "which" ] && [ "$2" = "claude" ]; then printf \'%s\\n\' "$HOME/.local/share/mise/installs/node/24/bin/claude"; exit 0; fi\nexit 1\n',
      );
      chmodSync(fakeMise, 0o755);

      const posixRoot = resolvePosixRoot(root);
      const host = makeIsolatedBashHost(root, []);
      const probe = await probeRemoteAgent(host, 'claude-code');
      expect(probe.installed).toBe(true);
      expect(probe.fromPath).toBe(true);
      expect(probe.binaryPath).toBe(`${posixRoot}/.local/share/mise/installs/node/24/bin/claude`);
      expect(probe.runtimeBinDir).toBe(`${posixRoot}/.local/share/mise/installs/node/24/bin`);
      expect(probe.installedVersion).toBe('2.1.104 (Claude Code)');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('discovers claude configured only in ~/.zshrc by invoking interactive zsh and ignoring rc stdout noise', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-claude-zshrc-probe-'));
    try {
      const nvmBinDir = path.join(root, '.nvm', 'versions', 'node', 'v22.14.0', 'bin');
      const fakeShellDir = path.join(root, 'shells');
      mkdirSync(nvmBinDir, { recursive: true });
      mkdirSync(fakeShellDir, { recursive: true });

      const fakeNode = path.join(nvmBinDir, 'node');
      writeFileSync(fakeNode, '#!/bin/sh\nprintf "2.1.104 (Claude Code)\\n"\n');
      chmodSync(fakeNode, 0o755);

      const nvmClaude = path.join(nvmBinDir, 'claude');
      writeFileSync(nvmClaude, '#!/usr/bin/env node\nconsole.log("unused");\n');
      chmodSync(nvmClaude, 0o755);

      writeFileSync(
        path.join(root, '.zshrc'),
        'echo "welcome banner from zshrc"\nexport PATH="$HOME/.nvm/versions/node/v22.14.0/bin:$PATH"\n',
      );

      const fakeZsh = path.join(fakeShellDir, 'zsh');
      writeFileSync(
        fakeZsh,
        [
          '#!/usr/bin/env bash',
          'INTERACTIVE=0',
          'CMD=""',
          'while [ "$#" -gt 0 ]; do',
          '  case "$1" in',
          '    -*i*) INTERACTIVE=1; case "$1" in *c*) shift; CMD="$1" ;; esac ;;',
          '    -c) shift; CMD="$1" ;;',
          '    -*c*) shift; CMD="$1" ;;',
          '  esac',
          '  shift || true',
          'done',
          'whence() { if [ "$1" = "-p" ]; then type -P "$2"; else command -v "$1"; fi; }',
          'if [ "$INTERACTIVE" = "1" ] && [ -f "$HOME/.zshrc" ]; then . "$HOME/.zshrc"; fi',
          'eval "$CMD"',
          '',
        ].join('\n'),
      );
      chmodSync(fakeZsh, 0o755);

      const posixRoot = resolvePosixRoot(root);
      const fakeHost = makeIsolatedBashHost(root, [], { shellExpr: '"$HOME/shells/zsh"' });
      const fakeProbe = await probeRemoteAgent(fakeHost, 'claude-code');
      expect(fakeProbe.installed).toBe(true);
      expect(fakeProbe.fromPath).toBe(true);
      expect(fakeProbe.binaryPath).toBe(`${posixRoot}/.nvm/versions/node/v22.14.0/bin/claude`);
      expect(fakeProbe.runtimeBinDir).toBe(`${posixRoot}/.nvm/versions/node/v22.14.0/bin`);
      expect(fakeProbe.installedVersion).toBe('2.1.104 (Claude Code)');

      if (existsSync('/bin/zsh')) {
        const realHost = makeIsolatedBashHost(root, [], { shellExpr: '/bin/zsh' });
        const realProbe = await probeRemoteAgent(realHost, 'claude-code');
        expect(realProbe.installed).toBe(true);
        expect(realProbe.fromPath).toBe(true);
        expect(realProbe.binaryPath).toBe(`${posixRoot}/.nvm/versions/node/v22.14.0/bin/claude`);
        expect(realProbe.runtimeBinDir).toBe(`${posixRoot}/.nvm/versions/node/v22.14.0/bin`);
        expect(realProbe.installedVersion).toBe('2.1.104 (Claude Code)');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('falls back to ~/.local/bin/claude when a stale mise shim exists and mise which fails', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-claude-stale-mise-fallback-'));
    try {
      const shimsDir = path.join(root, '.local', 'share', 'mise', 'shims');
      const localBinDir = path.join(root, '.local', 'bin');
      mkdirSync(shimsDir, { recursive: true });
      mkdirSync(localBinDir, { recursive: true });

      const staleShim = path.join(shimsDir, 'claude');
      writeFileSync(staleShim, '#!/bin/sh\nexit 127\n');
      chmodSync(staleShim, 0o755);

      const failingMise = path.join(localBinDir, 'mise');
      writeFileSync(failingMise, '#!/bin/sh\nexit 1\n');
      chmodSync(failingMise, 0o755);

      const standaloneClaude = path.join(localBinDir, 'claude');
      writeFileSync(standaloneClaude, '#!/bin/sh\nprintf "2.1.104 (Claude Code)\\n"\n');
      chmodSync(standaloneClaude, 0o755);

      const posixRoot = resolvePosixRoot(root);
      const hostWithoutShimsOnPath = makeIsolatedBashHost(root, []);
      const probeFixedOrder = await probeRemoteAgent(hostWithoutShimsOnPath, 'claude-code');
      expect(probeFixedOrder.installed).toBe(true);
      expect(probeFixedOrder.fromPath).toBe(true);
      expect(probeFixedOrder.binaryPath).toBe(`${posixRoot}/.local/bin/claude`);
      expect(probeFixedOrder.installedVersion).toBe('2.1.104 (Claude Code)');

      const hostWithStaleShimOnPath = makeIsolatedBashHost(root, ['.local/share/mise/shims']);
      const probePathOrder = await probeRemoteAgent(hostWithStaleShimOnPath, 'claude-code');
      expect(probePathOrder.installed).toBe(true);
      expect(probePathOrder.fromPath).toBe(true);
      expect(probePathOrder.binaryPath).toBe(`${posixRoot}/.local/bin/claude`);
      expect(probePathOrder.installedVersion).toBe('2.1.104 (Claude Code)');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves managed Claude priority and stale-pin upgrade behavior, and falls back to PATH after managed uninstall', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-claude-managed-priority-'));
    try {
      const userBinDir = path.join(root, 'user-bin');
      mkdirSync(userBinDir, { recursive: true });
      const userClaude = path.join(userBinDir, 'claude');
      writeFileSync(userClaude, '#!/bin/sh\nprintf "2.1.999 (Claude Code)\\n"\n');
      chmodSync(userClaude, 0o755);

      const installDir = path.join(root, '.xdt-server', 'v1');
      const managedBin = path.join(installDir, 'node_modules', '.bin', 'claude');
      mkdirSync(path.dirname(managedBin), { recursive: true });
      writeFileSync(managedBin, `#!/bin/sh\nprintf "${PINNED_CLAUDE_CODE_VERSION} (Claude Code)\\n"\n`);
      chmodSync(managedBin, 0o755);
      const sentinel = path.join(installDir, '.installed-claude-code');
      writeFileSync(sentinel, '');

      const posixRoot = resolvePosixRoot(root);
      const host = makeIsolatedBashHost(root, ['user-bin']);

      const managedProbe = await probeRemoteAgent(host, 'claude-code');
      expect(managedProbe.installed).toBe(true);
      expect(managedProbe.fromPath).toBe(false);
      expect(managedProbe.binaryPath).toBe(`${posixRoot}/.xdt-server/v1/node_modules/.bin/claude`);
      expect(managedProbe.installedVersion).toBe(`${PINNED_CLAUDE_CODE_VERSION} (Claude Code)`);

      writeFileSync(managedBin, '#!/bin/sh\nprintf "1.0.0 (Claude Code)\\n"\n');
      chmodSync(managedBin, 0o755);
      const staleProbe = await probeRemoteAgent(host, 'claude-code');
      expect(staleProbe.installed).toBe(false);
      expect(staleProbe.fromPath).toBe(false);

      rmSync(sentinel);
      const fallbackProbe = await probeRemoteAgent(host, 'claude-code');
      expect(fallbackProbe.installed).toBe(true);
      expect(fallbackProbe.fromPath).toBe(true);
      expect(fallbackProbe.binaryPath).toBe(`${posixRoot}/user-bin/claude`);
      expect(fallbackProbe.installedVersion).toBe('2.1.999 (Claude Code)');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not short-circuit explicit installRemoteAgent(claude-code) when only fromPath Claude is installed', async () => {
    const calls: Array<{ command: string; input: string }> = [];
    const host = {
      exec: async (command: string, opts?: { input?: string }) => {
        calls.push({ command, input: opts?.input ?? '' });
        if (calls.length === 1) {
          return {
            exitCode: 0,
            stdout: [
              'INSTALL_DIR /home/u/.xdt-server/v1',
              'NODE_MISSING',
              'PATH_READY /home/u/.local/share/mise/installs/node/24/bin/claude\t2.1.104 (Claude Code)',
            ].join('\n'),
            stderr: '',
          };
        }
        return {
          exitCode: 0,
          stdout: [
            'PROBE_START',
            'INSTALL_DIR /home/u/.xdt-server/v1',
            'NODE_INSTALL_DONE 22.13.0',
            `READY ${PINNED_CLAUDE_CODE_VERSION}`,
          ].join('\n'),
          stderr: '',
        };
      },
    } as Pick<RemoteHost, 'exec'> as RemoteHost;

    const result = await installRemoteAgent(host, 'claude-code', undefined, async () => '');
    expect(calls).toHaveLength(2);
    expect(calls[1].input).toContain('NPM_PKG="@anthropic-ai/claude-code@$CLAUDE_RELEASE"');
    expect(result.ready).toBe(true);
    expect(result.fromPath).toBe(false);
    expect(result.binaryPath).toBe('/home/u/.xdt-server/v1/node_modules/.bin/claude');
  });

  it('keeps codex probe managed-only even when codex exists on PATH', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-path-ignored-'));
    try {
      const userBinDir = path.join(root, 'user-bin');
      mkdirSync(userBinDir, { recursive: true });
      const userCodex = path.join(userBinDir, 'codex');
      writeFileSync(userCodex, `#!/bin/sh\nprintf "codex-cli ${PINNED_CODEX_RELEASE_VERSION}\\n"\n`);
      chmodSync(userCodex, 0o755);

      const host = makeIsolatedBashHost(root, ['user-bin']);
      const probe = await probeRemoteAgent(host, 'codex');
      expect(probe.installed).toBe(false);
      expect(probe.fromPath).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
