import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CcManagerProbeResult, InstallResult, ProbeResult, RemoteHost } from '@cindy/maker-remote-ssh';
import { PROTOCOL_VERSION as CC_MGR_PROTOCOL_VERSION } from '@cindy/maker-cc-manager/protocol';

const h = vi.hoisted(() => ({
  probeRemoteAgent: vi.fn<(host: unknown, kind: string) => Promise<ProbeResult>>(),
  installRemoteAgent: vi.fn<(...args: unknown[]) => Promise<InstallResult>>(),
  uninstallRemoteAgent: vi.fn<(...args: unknown[]) => Promise<void>>(),
  probeCcManager: vi.fn<(host: unknown) => Promise<CcManagerProbeResult>>(),
  installCcManagerBundle: vi.fn<(...args: unknown[]) => Promise<{ ready: boolean; error?: string; probe: CcManagerProbeResult }>>(),
  getInstallerProxySetup: vi.fn<() => (() => Promise<string>) | undefined>(),
}));

vi.mock('electron', () => ({
  app: { getAppPath: () => '/app' },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      statSync: (p: string) => {
        if (String(p).endsWith('cc-mgr.mjs')) {
          return { isFile: () => true, size: 128 } as ReturnType<typeof actual.statSync>;
        }
        return actual.statSync(p);
      },
    },
  };
});

vi.mock('@cindy/maker-remote-ssh', () => ({
  BUNDLED_NODE_INSTALL_SH: '#!/usr/bin/env bash\necho NODE_INSTALL_DONE 22.13.0\n',
  BUNDLED_NODE_VERSION: '22.13.0',
  REMOTE_SERVER_SCHEMA_VERSION: 'v1',
  REMOTE_CC_MGR_BUNDLE_PATH: '$HOME/.xdt-server/v1/cc-manager/cc-mgr.mjs',
  REMOTE_CC_MGR_PID_PATH: '$HOME/.xdt-server/v1/cc-manager/cc-mgr.pid',
  REMOTE_CC_MGR_SOCK_PATH: '$HOME/.xdt-server/v1/cc-manager/cc-mgr.sock',
  REMOTE_CLAUDE_SHIM_PATH: '$HOME/.xdt-server/v1/node_modules/.bin/claude',
  REMOTE_XDT_NODE_PATH: '$HOME/.xdt-server/v1/node/bin/node',
  probeRemoteAgent: h.probeRemoteAgent,
  installRemoteAgent: h.installRemoteAgent,
  uninstallRemoteAgent: h.uninstallRemoteAgent,
  probeCcManager: h.probeCcManager,
  installCcManagerBundle: h.installCcManagerBundle,
}));

vi.mock('../agent-proxy.js', () => ({
  getInstallerProxySetup: h.getInstallerProxySetup,
}));

import { CC_MGR_BUNDLE_VERSION } from '@cindy/maker-cc-manager';
import {
  clearCcManagerInstallCache,
  ensureCcManagerInstalledOrInstall,
  getRemoteClaudeBinaryPath,
  runCcMgrUpgrade,
} from '../cc-manager-install.js';

const managedProbe = (overrides: Partial<ProbeResult> = {}): ProbeResult => ({
  agentKind: 'claude-code',
  nodeReady: true,
  nodeVersion: '22.13.0',
  installed: true,
  installedVersion: '2.1.104 (Claude Code)',
  fromPath: false,
  installDir: '/home/u/.xdt-server/v1',
  binaryPath: '/home/u/.xdt-server/v1/node_modules/.bin/claude',
  error: null,
  ...overrides,
});

const pathProbe = (binaryPath = '/Users/u/.local/share/mise/installs/node/24/bin/claude', overrides: Partial<ProbeResult> = {}): ProbeResult => ({
  agentKind: 'claude-code',
  nodeReady: false,
  nodeVersion: null,
  installed: true,
  installedVersion: '2.1.104 (Claude Code)',
  fromPath: true,
  installDir: '/Users/u/.xdt-server/v1',
  binaryPath,
  error: null,
  ...overrides,
});

const ccMgrProbe = (overrides: Partial<CcManagerProbeResult> = {}): CcManagerProbeResult => ({
  nodeReady: true,
  ccManagerInstalled: true,
  ccManagerProtocolVersion: CC_MGR_PROTOCOL_VERSION,
  ccManagerVersion: CC_MGR_BUNDLE_VERSION,
  proxyInstalled: false,
  ccManagerBinaryPath: '/Users/u/.xdt-server/v1/cc-manager/cc-mgr.mjs',
  proxyBinaryPath: '/Users/u/.xdt-server/v1/cc-manager/proxy.mjs',
  nodeBinaryPath: '/Users/u/.xdt-server/v1/node/bin/node',
  installDir: '/Users/u/.xdt-server/v1',
  ...overrides,
});

function makeHost(
  id: string,
  execImpl: (command: string, opts?: { input?: string; label?: string }) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
): RemoteHost {
  return {
    id,
    getStatus: () => 'ready',
    exec: vi.fn(execImpl),
  } as unknown as RemoteHost;
}

beforeEach(() => {
  clearCcManagerInstallCache();
  h.probeRemoteAgent.mockReset();
  h.installRemoteAgent.mockReset();
  h.uninstallRemoteAgent.mockReset().mockResolvedValue(undefined);
  h.probeCcManager.mockReset();
  h.installCcManagerBundle.mockReset();
  h.getInstallerProxySetup.mockReset().mockReturnValue(undefined);
});

describe('cc-manager install source contract', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'src/main/remote-ssh/cc-manager-install.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('checks the managed Claude Code pin before taking the cc-manager fast path', () => {
    const start = source.indexOf(
      'export async function ensureCcManagerInstalledOrInstall(',
    );
    const end = source.indexOf(
      '\nexport function clearCcManagerInstallCache',
      start,
    );
    const body = source.slice(start, end);

    const agentProbe = body.indexOf(
      "await probeRemoteAgent(host, 'claude-code')",
    );
    const guardedFastPath = body.indexOf(
      'if (!forceReinstall && claudeRuntimeReady) {',
    );
    const ccManagerProbe = body.indexOf('await probeCcManager(host)');
    const runtimeInstall = body.indexOf(
      "await installRemoteAgent(host, 'claude-code'",
    );

    expect(agentProbe).toBeGreaterThan(-1);
    expect(agentProbe).toBeLessThan(guardedFastPath);
    expect(guardedFastPath).toBeLessThan(ccManagerProbe);
    expect(ccManagerProbe).toBeLessThan(runtimeInstall);
  });
});

describe('cc-manager fromPath Claude bootstrap and cache invalidation', () => {
  it('cold-starts a fromPath host by installing bundled node + cc-mgr bundle while skipping managed Claude CLI install', async () => {
    const miseClaude = '/Users/u/.local/share/mise/installs/node/24/bin/claude';
    const execCalls: Array<{ command: string; input?: string; label?: string }> = [];
    const host = makeHost('host-cold-path', async (command, opts) => {
      execCalls.push({ command, input: opts?.input, label: opts?.label });
      return { exitCode: 0, stdout: 'NODE_INSTALL_DONE 22.13.0\n', stderr: '' };
    });
    h.getInstallerProxySetup.mockReturnValue(async () => 'export https_proxy=http://127.0.0.1:8888\n');
    h.probeRemoteAgent.mockResolvedValue(pathProbe(miseClaude, { nodeReady: false }));
    h.probeCcManager
      .mockResolvedValueOnce(ccMgrProbe({ nodeReady: false, ccManagerInstalled: false }))
      .mockResolvedValueOnce(ccMgrProbe({ nodeReady: false, ccManagerInstalled: false }))
      .mockResolvedValueOnce(ccMgrProbe({ nodeReady: true, ccManagerInstalled: false }));
    h.installCcManagerBundle.mockResolvedValue({ ready: true, probe: ccMgrProbe() });

    await ensureCcManagerInstalledOrInstall({ host });

    expect(h.installRemoteAgent).not.toHaveBeenCalled();
    expect(h.uninstallRemoteAgent).not.toHaveBeenCalled();
    expect(execCalls.some((c) => c.label === 'cc-mgr-node-install')).toBe(true);
    const nodeCall = execCalls.find((c) => c.label === 'cc-mgr-node-install');
    expect(nodeCall?.input).toContain('https_proxy=http://127.0.0.1:8888');
    expect(nodeCall?.input).toContain('NODE_INSTALL_DONE');
    expect(h.installCcManagerBundle).toHaveBeenCalledOnce();

    await expect(getRemoteClaudeBinaryPath(host)).resolves.toBe(miseClaude);
  });

  it('skips both managed Claude CLI and bundled node downloads when bundled node is already ready on a fromPath host', async () => {
    const miseClaude = '/Users/u/.local/share/mise/installs/node/24/bin/claude';
    const execCalls: Array<{ command: string; label?: string }> = [];
    const host = makeHost('host-node-ready-path', async (command, opts) => {
      execCalls.push({ command, label: opts?.label });
      return { exitCode: 0, stdout: 'OK\n', stderr: '' };
    });
    h.probeRemoteAgent.mockResolvedValue(pathProbe(miseClaude, { nodeReady: true }));
    h.probeCcManager
      .mockResolvedValueOnce(ccMgrProbe({ nodeReady: true, ccManagerInstalled: false }))
      .mockResolvedValueOnce(ccMgrProbe({ nodeReady: true, ccManagerInstalled: false }));
    h.installCcManagerBundle.mockResolvedValue({ ready: true, probe: ccMgrProbe() });

    await ensureCcManagerInstalledOrInstall({ host });

    expect(h.installRemoteAgent).not.toHaveBeenCalled();
    expect(execCalls.some((c) => c.label === 'cc-mgr-node-install')).toBe(false);
    expect(h.installCcManagerBundle).toHaveBeenCalledOnce();
  });

  it('takes the fast path and cache hit for a fromPath binary with spaces/quotes using safe shell quoting without requiring the managed shim', async () => {
    const root = mkdtempSync(join(os.tmpdir(), 'cindy-cc-mgr-quote-'));
    try {
      const specialDir = join(root, "o'connor tools $(touch pwned)");
      mkdirSync(specialDir, { recursive: true });
      const specialClaude = join(specialDir, 'claude');
      writeFileSync(specialClaude, '#!/bin/sh\necho 2.1.104\n');
      chmodSync(specialClaude, 0o755);

      const xdtDir = join(root, '.xdt-server', 'v1');
      mkdirSync(join(xdtDir, 'cc-manager'), { recursive: true });
      mkdirSync(join(xdtDir, 'node', 'bin'), { recursive: true });
      writeFileSync(join(xdtDir, 'cc-manager', 'cc-mgr.mjs'), 'console.log(1)\n');
      writeFileSync(join(xdtDir, 'node', 'bin', 'node'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(xdtDir, 'node', 'bin', 'node'), 0o755);

      const commands: string[] = [];
      const host = makeHost('host-quoted-path', async (command) => {
        commands.push(command);
        const res = spawnSync('sh', ['-c', command], {
          cwd: root,
          encoding: 'utf8',
          env: { HOME: root, PATH: process.env.PATH },
        });
        return { exitCode: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
      });
      h.probeRemoteAgent.mockResolvedValue(pathProbe(specialClaude, { nodeReady: true }));
      h.probeCcManager.mockResolvedValue(ccMgrProbe({ nodeReady: true, ccManagerInstalled: true }));

      await ensureCcManagerInstalledOrInstall({ host });
      await ensureCcManagerInstalledOrInstall({ host });

      expect(h.installRemoteAgent).not.toHaveBeenCalled();
      expect(h.installCcManagerBundle).not.toHaveBeenCalled();
      expect(commands.every((cmd) => !cmd.includes('node_modules/.bin/claude'))).toBe(true);
      expect(spawnSync('test', ['-e', join(root, 'pwned')]).status).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('invalidates cache and falls back to managed Claude install if cached fromPath binary disappears', async () => {
    const miseClaude = '/Users/u/.local/share/mise/installs/node/24/bin/claude';
    const host = makeHost('host-path-removed', async () => ({ exitCode: 0, stdout: 'OK\n', stderr: '' }));

    h.probeRemoteAgent.mockResolvedValueOnce(pathProbe(miseClaude, { nodeReady: true }));
    h.probeCcManager.mockResolvedValueOnce(ccMgrProbe({ nodeReady: true, ccManagerInstalled: true }));
    await ensureCcManagerInstalledOrInstall({ host });
    expect(h.installRemoteAgent).not.toHaveBeenCalled();

    h.probeRemoteAgent
      .mockResolvedValueOnce(managedProbe({ installed: false, installedVersion: null, fromPath: false }))
      .mockResolvedValueOnce(managedProbe({ installed: false, installedVersion: null, fromPath: false }));
    h.probeCcManager.mockResolvedValueOnce(ccMgrProbe({ nodeReady: true, ccManagerInstalled: true }));
    h.installRemoteAgent.mockResolvedValueOnce({ ...managedProbe(), ready: true });
    h.installCcManagerBundle.mockResolvedValueOnce({ ready: true, probe: ccMgrProbe() });

    await ensureCcManagerInstalledOrInstall({ host });

    expect(h.installRemoteAgent).toHaveBeenCalledOnce();
    expect(h.installCcManagerBundle).toHaveBeenCalledOnce();
    await expect(getRemoteClaudeBinaryPath(host)).resolves.toBe('/home/u/.xdt-server/v1/node_modules/.bin/claude');
  });

  it('updates cached path without reinstalling managed Claude when external PATH binary moves', async () => {
    const claudeA = '/Users/u/.local/share/mise/installs/node/24/bin/claude';
    const claudeB = '/Users/u/.local/share/mise/installs/node/25/bin/claude';
    const host = makeHost('host-path-changed', async () => ({ exitCode: 0, stdout: 'OK\n', stderr: '' }));

    h.probeRemoteAgent.mockResolvedValueOnce(pathProbe(claudeA, { nodeReady: true }));
    h.probeCcManager.mockResolvedValueOnce(ccMgrProbe({ nodeReady: true, ccManagerInstalled: true }));
    await ensureCcManagerInstalledOrInstall({ host });

    h.probeRemoteAgent.mockResolvedValue(pathProbe(claudeB, { nodeReady: true }));
    await ensureCcManagerInstalledOrInstall({ host });

    expect(h.installRemoteAgent).not.toHaveBeenCalled();
    expect(h.installCcManagerBundle).not.toHaveBeenCalled();
    await expect(getRemoteClaudeBinaryPath(host)).resolves.toBe(claudeB);
  });

  it('invalidates managed cache and adopts fromPath Claude without restart when managed install is uninstalled', async () => {
    const miseClaude = '/Users/u/.local/share/mise/installs/node/24/bin/claude';
    let managedRemoved = false;
    const host = makeHost('host-managed-to-path', async (command) => {
      if (command.includes('.installed-claude-code') && managedRemoved) {
        return { exitCode: 0, stdout: 'MISSING\n', stderr: '' };
      }
      return { exitCode: 0, stdout: 'OK\n', stderr: '' };
    });

    h.probeRemoteAgent.mockResolvedValueOnce(managedProbe());
    h.probeCcManager.mockResolvedValueOnce(ccMgrProbe());
    await ensureCcManagerInstalledOrInstall({ host });
    await expect(getRemoteClaudeBinaryPath(host)).resolves.toBe('/home/u/.xdt-server/v1/node_modules/.bin/claude');

    managedRemoved = true;
    h.probeRemoteAgent.mockResolvedValue(pathProbe(miseClaude, { nodeReady: true }));
    h.probeCcManager.mockResolvedValue(ccMgrProbe());
    await ensureCcManagerInstalledOrInstall({ host });

    expect(h.installRemoteAgent).not.toHaveBeenCalled();
    await expect(getRemoteClaudeBinaryPath(host)).resolves.toBe(miseClaude);
  });

  it('switches from cached fromPath Claude to managed Claude without restart when managed install appears', async () => {
    const miseClaude = '/Users/u/.local/share/mise/installs/node/24/bin/claude';
    const host = makeHost('host-path-to-managed', async () => ({ exitCode: 0, stdout: 'OK\n', stderr: '' }));

    h.probeRemoteAgent.mockResolvedValueOnce(pathProbe(miseClaude, { nodeReady: true }));
    h.probeCcManager.mockResolvedValueOnce(ccMgrProbe());
    await ensureCcManagerInstalledOrInstall({ host });

    h.probeRemoteAgent
      .mockResolvedValueOnce(managedProbe())
      .mockResolvedValueOnce(managedProbe());
    h.probeCcManager.mockResolvedValueOnce(ccMgrProbe());
    await ensureCcManagerInstalledOrInstall({ host });

    expect(h.installRemoteAgent).not.toHaveBeenCalled();
    await expect(getRemoteClaudeBinaryPath(host)).resolves.toBe('/home/u/.xdt-server/v1/node_modules/.bin/claude');
  });

  it('runCcMgrUpgrade re-uploads bundle on a fromPath host without downloading managed Claude CLI', async () => {
    const miseClaude = '/Users/u/.local/share/mise/installs/node/24/bin/claude';
    const host = makeHost('host-upgrade-path', async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    h.probeRemoteAgent.mockResolvedValue(pathProbe(miseClaude, { nodeReady: true }));
    h.probeCcManager.mockResolvedValue(ccMgrProbe({ nodeReady: true, ccManagerInstalled: false }));
    h.installCcManagerBundle.mockResolvedValue({ ready: true, probe: ccMgrProbe() });

    await runCcMgrUpgrade(host);

    expect(h.installRemoteAgent).not.toHaveBeenCalled();
    expect(h.installCcManagerBundle).toHaveBeenCalledOnce();
  });

  it('getRemoteClaudeBinaryPath rejects when Claude is not installed even if binaryPath is populated', async () => {
    const host = makeHost('host-not-installed', async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    h.probeRemoteAgent.mockResolvedValue(managedProbe({ installed: false, installedVersion: null }));

    await expect(getRemoteClaudeBinaryPath(host)).rejects.toThrow('claude-code not installed');
  });
});
