import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteHost } from '@cindy/maker-remote-ssh';
import { createSshAgentActions } from '../remoteSshActionsCore.js';
import { createSshAgentTransport, type SshAgentPlatform } from '../remoteSshAgentTransportCore.js';

function resolveBash(): string {
  if (process.platform !== 'win32') return 'bash';
  const winPath = path.win32;
  const candidates: string[] = [];
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path');
  for (const entry of (pathKey ? process.env[pathKey] ?? '' : '').split(';')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (dir && winPath.isAbsolute(dir) && existsSync(winPath.join(dir, 'git.exe'))) {
      candidates.push(winPath.join(winPath.dirname(dir), 'bin', 'bash.exe'));
    }
  }
  candidates.push(
    winPath.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    winPath.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
  );
  if (process.env.LOCALAPPDATA) {
    candidates.push(winPath.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'));
  }
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error('Git Bash is required for remote SSH one-shot tests');
  return found;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makePlatform(): SshAgentPlatform {
  return {
    getRemoteClaudeEnv: () => ({ ANTHROPIC_API_KEY: 'test-key' }),
    readClaudeApiKey: () => 'test-key',
    claudeUpstreamEndpoint: () => 'https://example.invalid/v1',
    proxyEnv: async () => null,
    reconcileCodexProxy: async () => ({ markerChanged: false, daemonRestarted: false }),
    cleanupPi: async () => {},
    reportCleanupFailure: vi.fn(),
    forgetInstalled: vi.fn(),
  };
}

function makeIsolatedHost(bash: string, root: string): RemoteHost {
  const prelude = [
    'export HOME="$(pwd -P)"',
    'export PATH="/usr/bin:/bin"',
    'export SHELL="/bin/sh"',
    'unset ZDOTDIR',
  ].join('\n');
  return {
    id: 'fixture',
    exec: async (command: string, opts?: { input?: string }) => {
      const isProbe = command.startsWith('bash -l -s -- ') || command.startsWith('bash -s -- ');
      const args = isProbe
        ? ['-s', '--', ...[...command.matchAll(/'([^']*)'/g)].map((match) => match[1])]
        : ['-c', `${prelude}\n${command}`];
      const input = isProbe ? `${prelude}\n${opts?.input ?? ''}` : opts?.input;
      const result = spawnSync(bash, args, {
        cwd: root,
        encoding: 'utf8',
        timeout: 20_000,
        killSignal: 'SIGKILL',
        windowsHide: true,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        input,
      });
      expect(result.error).toBeUndefined();
      return {
        exitCode: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        signal: result.signal,
      };
    },
  } as unknown as RemoteHost;
}

function makeActions(host: RemoteHost) {
  const check = () => {};
  return createSshAgentActions(host.id, {
    assertCurrent: check,
    ...createSshAgentTransport(host, makePlatform(), check),
    closeSessions: async () => {},
    upgrade: async () => {},
    ensureDaemon: async () => {},
    reportDaemonFailure: () => {},
  });
}

describe('remote SSH probe contract projection and PATH-installed Claude one-shot', () => {
  const bash = resolveBash();

  it('omits internal fromPath and runtimeBinDir from probe IPC responses', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-ssh-probe-contract-'));
    tempDirs.push(root);
    const miseNodeBin = path.join(root, '.local', 'share', 'mise', 'installs', 'node', '24', 'bin');
    const shimsDir = path.join(root, '.local', 'share', 'mise', 'shims');
    const localBin = path.join(root, '.local', 'bin');
    mkdirSync(miseNodeBin, { recursive: true });
    mkdirSync(shimsDir, { recursive: true });
    mkdirSync(localBin, { recursive: true });

    writeFileSync(path.join(miseNodeBin, 'node'), '#!/bin/sh\nprintf "2.1.104 (Claude Code)\\n"\n');
    chmodSync(path.join(miseNodeBin, 'node'), 0o755);
    writeFileSync(path.join(miseNodeBin, 'claude'), '#!/usr/bin/env node\nconsole.log("unused");\n');
    chmodSync(path.join(miseNodeBin, 'claude'), 0o755);
    writeFileSync(path.join(shimsDir, 'claude'), '#!/bin/sh\nexit 127\n');
    chmodSync(path.join(shimsDir, 'claude'), 0o755);
    writeFileSync(
      path.join(localBin, 'mise'),
      '#!/bin/sh\nif [ "$1" = "which" ] && [ "$2" = "claude" ]; then printf \'%s\\n\' "$HOME/.local/share/mise/installs/node/24/bin/claude"; exit 0; fi\nexit 1\n',
    );
    chmodSync(path.join(localBin, 'mise'), 0o755);

    const actions = makeActions(makeIsolatedHost(bash, root));
    const { probe } = await actions.probe('claude-code');
    expect(probe.installed).toBe(true);
    expect(Object.keys(probe).sort()).toEqual([
      'agentKind',
      'binaryPath',
      'error',
      'installDir',
      'installed',
      'installedVersion',
      'nodeReady',
      'nodeVersion',
    ]);
    expect('fromPath' in probe).toBe(false);
    expect('runtimeBinDir' in probe).toBe(false);
  });

  it('runs Quick Test one-shot for mise-installed Claude using discovered node without bundled node', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-ssh-oneshot-mise-'));
    tempDirs.push(root);
    const miseNodeBin = path.join(root, '.local', 'share', 'mise', 'installs', 'node', '24', 'bin');
    const shimsDir = path.join(root, '.local', 'share', 'mise', 'shims');
    const localBin = path.join(root, '.local', 'bin');
    mkdirSync(miseNodeBin, { recursive: true });
    mkdirSync(shimsDir, { recursive: true });
    mkdirSync(localBin, { recursive: true });

    writeFileSync(
      path.join(miseNodeBin, 'node'),
      '#!/bin/sh\nif [ "$2" = "--version" ]; then printf "2.1.104 (Claude Code)\\n"; exit 0; fi\nPROMPT="$(cat)"\nprintf "OK:%s:%s\\n" "$ANTHROPIC_API_KEY" "$PROMPT"\n',
    );
    chmodSync(path.join(miseNodeBin, 'node'), 0o755);
    writeFileSync(path.join(miseNodeBin, 'claude'), '#!/usr/bin/env node\nconsole.log("unused");\n');
    chmodSync(path.join(miseNodeBin, 'claude'), 0o755);
    writeFileSync(path.join(shimsDir, 'claude'), '#!/bin/sh\nexit 127\n');
    chmodSync(path.join(shimsDir, 'claude'), 0o755);
    writeFileSync(
      path.join(localBin, 'mise'),
      '#!/bin/sh\nif [ "$1" = "which" ] && [ "$2" = "claude" ]; then printf \'%s\\n\' "$HOME/.local/share/mise/installs/node/24/bin/claude"; exit 0; fi\nexit 1\n',
    );
    chmodSync(path.join(localBin, 'mise'), 0o755);

    const actions = makeActions(makeIsolatedHost(bash, root));
    const { result } = await actions.oneShot('claude-code', 'hello-mise');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('OK:test-key:hello-mise');
  });

  it('runs Quick Test one-shot for standalone ~/.local/bin/claude falling back to bundled node', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-ssh-oneshot-bundled-'));
    tempDirs.push(root);
    const localBin = path.join(root, '.local', 'bin');
    const bundledNodeBin = path.join(root, '.xdt-server', 'v1', 'node', 'bin');
    mkdirSync(localBin, { recursive: true });
    mkdirSync(bundledNodeBin, { recursive: true });

    writeFileSync(
      path.join(bundledNodeBin, 'node'),
      '#!/bin/sh\nif [ "$1" = "-p" ] || [ "$1" = "-v" ]; then printf "22.13.0\\n"; exit 0; fi\nif [ "$2" = "--version" ]; then printf "2.1.104 (Claude Code)\\n"; exit 0; fi\nPROMPT="$(cat)"\nprintf "BUNDLED:%s\\n" "$PROMPT"\n',
    );
    chmodSync(path.join(bundledNodeBin, 'node'), 0o755);
    writeFileSync(path.join(localBin, 'claude'), '#!/usr/bin/env node\nconsole.log("unused");\n');
    chmodSync(path.join(localBin, 'claude'), 0o755);

    const actions = makeActions(makeIsolatedHost(bash, root));
    const { result } = await actions.oneShot('claude-code', 'hello-bundled');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('BUNDLED:hello-bundled');
  });

  it('runs Quick Test one-shot for npm symlinked cli.js resolving sibling prefix bin/node without bundled node', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-ssh-oneshot-symlink-'));
    tempDirs.push(root);
    const prefixDir = path.join(root, 'custom-node');
    const prefixBin = path.join(prefixDir, 'bin');
    const pkgDir = path.join(prefixDir, 'lib', 'node_modules', '@anthropic-ai', 'claude-code');
    const localBin = path.join(root, '.local', 'bin');
    mkdirSync(prefixBin, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(localBin, { recursive: true });

    writeFileSync(
      path.join(prefixBin, 'node'),
      '#!/bin/sh\nif [ "$2" = "--version" ]; then printf "2.1.104 (Claude Code)\\n"; exit 0; fi\nPROMPT="$(cat)"\nprintf "SYMLINK:%s\\n" "$PROMPT"\n',
    );
    chmodSync(path.join(prefixBin, 'node'), 0o755);
    const cliJs = path.join(pkgDir, 'cli.js');
    writeFileSync(cliJs, '#!/usr/bin/env node\nconsole.log("unused");\n');
    chmodSync(cliJs, 0o755);
    const binLink = path.join(prefixBin, 'claude');
    if (process.platform === 'win32') {
      writeFileSync(binLink, '#!/usr/bin/env node\nconsole.log("unused");\n');
      chmodSync(binLink, 0o755);
    } else {
      symlinkSync('../lib/node_modules/@anthropic-ai/claude-code/cli.js', binLink);
    }

    const host = makeIsolatedHost(bash, root);
    const transport = createSshAgentTransport(host, makePlatform(), () => {});
    const posixRoot = spawnSync(bash, ['-c', 'pwd -P'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    }).stdout.trim();
    const res = await transport.execute(
      'claude-code',
      `${posixRoot}/custom-node/lib/node_modules/@anthropic-ai/claude-code/cli.js`,
      'ANTHROPIC_API_KEY=test-key',
      'hello-symlink',
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe('SYMLINK:hello-symlink');
  });

  it('keeps managed Claude Quick Test one-shot using bundled node', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-ssh-oneshot-managed-'));
    tempDirs.push(root);
    const installDir = path.join(root, '.xdt-server', 'v1');
    const bundledNodeBin = path.join(installDir, 'node', 'bin');
    const managedBinDir = path.join(installDir, 'node_modules', '.bin');
    mkdirSync(bundledNodeBin, { recursive: true });
    mkdirSync(managedBinDir, { recursive: true });

    writeFileSync(
      path.join(bundledNodeBin, 'node'),
      '#!/bin/sh\nif [ "$1" = "-p" ]; then printf "22.13.0\\n"; exit 0; fi\nPROMPT="$(cat)"\nprintf "MANAGED:%s\\n" "$PROMPT"\n',
    );
    chmodSync(path.join(bundledNodeBin, 'node'), 0o755);
    writeFileSync(path.join(managedBinDir, 'claude'), '#!/usr/bin/env node\nconsole.log("unused");\n');
    chmodSync(path.join(managedBinDir, 'claude'), 0o755);

    const host = makeIsolatedHost(bash, root);
    const transport = createSshAgentTransport(host, makePlatform(), () => {});
    const posixRoot = spawnSync(bash, ['-c', 'pwd -P'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    }).stdout.trim();
    const res = await transport.execute(
      'claude-code',
      `${posixRoot}/.xdt-server/v1/node_modules/.bin/claude`,
      'ANTHROPIC_API_KEY=test-key',
      'hello-managed',
      { installDir: `${posixRoot}/.xdt-server/v1`, fromPath: false },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe('MANAGED:hello-managed');
  });
});
