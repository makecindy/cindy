import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createSshMcpServer } from '../cindy_sshMcpServer.js';
import { SshToolRegistry } from '../ssh/registry.js';
import {
  registerSshAddHostTool,
  registerSshExecTool,
  registerSshHostStatusTool,
  registerSshListHostsTool,
  registerSshReloadConfigTool,
} from '../ssh/index.js';
import { OUTPUT_CAP_CHARS } from '../ssh/_shared.js';
import type { SshHostSnapshotLike, SshMcpDeps, SshPoolLike } from '../types.js';

function snapshot(partial: {
  id: string;
  hostname?: string;
  status?: SshHostSnapshotLike['status'];
  lastError?: string;
  identityFile?: string;
  identityAgent?: string;
  configuredIdentityFiles?: string[];
}): SshHostSnapshotLike {
  return {
    config: {
      id: partial.id,
      hostname: partial.hostname ?? `${partial.id}.example.com`,
      port: 22,
      user: 'deploy',
      authMethod: 'agent',
      ...(partial.identityFile ? { identityFile: partial.identityFile } : {}),
      ...(partial.identityAgent || partial.configuredIdentityFiles
        ? {
            sshAuthentication: {
              ...(partial.identityAgent ? { identityAgent: partial.identityAgent } : {}),
              ...(partial.configuredIdentityFiles
                ? { configuredIdentityFiles: partial.configuredIdentityFiles }
                : {}),
            },
          }
        : {}),
      source: 'manual',
    },
    status: partial.status ?? 'ready',
    ...(partial.lastError ? { lastError: partial.lastError } : {}),
    lastAuthLabel: 'ssh-agent',
    statusChangedAt: 1_700_000_000_000,
  };
}

interface FakeExecCall {
  cmd: string;
  opts?: { input?: string; timeoutMs?: number; label?: string; maxOutputBytes?: number };
}

function makeFakePool(
  snapshots: SshHostSnapshotLike[],
  execImpl?: (cmd: string) => Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    signal: string | null;
    truncated?: boolean;
  }>,
): { pool: SshPoolLike; execCalls: FakeExecCall[] } {
  const execCalls: FakeExecCall[] = [];
  const pool: SshPoolLike = {
    list: () => snapshots,
    get: (id) => {
      if (!snapshots.some((s) => s.config.id === id)) return undefined;
      return {
        exec: async (cmd, opts) => {
          execCalls.push({ cmd, opts });
          if (execImpl) return execImpl(cmd);
          return { stdout: 'ok\n', stderr: '', exitCode: 0, signal: null };
        },
      };
    },
  };
  return { pool, execCalls };
}

function makeDeps(
  pool: SshPoolLike,
  overrides?: Partial<SshMcpDeps>,
): { deps: SshMcpDeps; ensureReadyCalls: string[] } {
  const ensureReadyCalls: string[] = [];
  const deps: SshMcpDeps = {
    getPool: async () => pool,
    redactSensitiveText: (snapshot, text) => {
      const candidates = new Map<string, '<identity-agent>' | '<identity-file>'>();
      for (const value of [
        snapshot.config.identityFile,
        ...(snapshot.config.sshAuthentication?.configuredIdentityFiles ?? []),
      ]) {
        if (value) candidates.set(value, '<identity-file>');
      }
      const identityAgent = snapshot.config.sshAuthentication?.identityAgent;
      if (identityAgent) candidates.set(identityAgent, '<identity-agent>');
      return Array.from(candidates, ([value, replacement]) => ({ value, replacement }))
        .sort((left, right) => right.value.length - left.value.length)
        .reduce(
          (redacted, { value, replacement }) => redacted.split(value).join(replacement),
          text,
        );
    },
    ensureReady: async (id) => {
      ensureReadyCalls.push(id);
    },
    addHost: async () => {},
    reloadConfig: async () => ({ diagnostic: null, warningCount: 0 }),
    ...overrides,
  };
  return { deps, ensureReadyCalls };
}

function makeRegistry(deps: SshMcpDeps): SshToolRegistry {
  const registry = new SshToolRegistry();
  registerSshListHostsTool(registry, deps);
  registerSshHostStatusTool(registry, deps);
  registerSshExecTool(registry, deps);
  registerSshAddHostTool(registry, deps);
  registerSshReloadConfigTool(registry, deps);
  return registry;
}

async function callParsed(
  registry: SshToolRegistry,
  name: string,
  args: Record<string, unknown>,
): Promise<{ payload: Record<string, unknown>; isError: boolean; rawText: string }> {
  const result = await registry.call(name, args);
  const first = result.content[0];
  expect(first.type).toBe('text');
  return {
    payload: JSON.parse(first.text) as Record<string, unknown>,
    isError: result.isError === true,
    rawText: first.text,
  };
}

describe('ssh_list_hosts', () => {
  it('maps pool snapshots to host briefs', async () => {
    const { pool } = makeFakePool([
      snapshot({ id: 'web-1', hostname: '10.0.0.5' }),
      snapshot({ id: 'db-1', status: 'failed', lastError: 'boom' }),
    ]);
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_list_hosts', {});

    expect(isError).toBe(false);
    expect(payload.ok).toBe(true);
    const hosts = payload.hosts as Array<Record<string, unknown>>;
    expect(hosts).toHaveLength(2);
    expect(hosts[0]).toMatchObject({
      id: 'web-1',
      hostname: '10.0.0.5',
      port: 22,
      user: 'deploy',
      authMethod: 'agent',
      status: 'ready',
    });
    expect(hosts[1]).toMatchObject({ id: 'db-1', status: 'failed', lastError: 'boom' });
  });

  it('redacts local credential paths from model-visible host errors', async () => {
    const identityFile = '/Users/alice/.ssh/client-prod';
    const identityAgent = String.raw`C:\Users\alice\.ssh\agent.sock`;
    const { pool } = makeFakePool([
      snapshot({
        id: 'private-paths',
        status: 'failed',
        identityFile,
        identityAgent,
        configuredIdentityFiles: [identityFile],
        lastError: `IdentityFile ${identityFile} failed via ${identityAgent}`,
      }),
    ]);
    const { deps } = makeDeps(pool);
    const { payload } = await callParsed(makeRegistry(deps), 'ssh_list_hosts', {});

    const [listed] = payload.hosts as Array<Record<string, unknown>>;
    expect(listed.lastError).toBe(
      'IdentityFile <identity-file> failed via <identity-agent>',
    );
    expect(JSON.stringify(payload)).not.toContain('alice');
    expect(JSON.stringify(payload)).not.toContain('client-prod');
  });

  it('empty pool returns ok with guidance hint', async () => {
    const { pool } = makeFakePool([]);
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_list_hosts', {});

    expect(isError).toBe(false);
    expect(payload.ok).toBe(true);
    expect(payload.hosts).toEqual([]);
    expect(String(payload.hint)).toContain('ssh_add_host');
  });
});

describe('host resolution', () => {
  const hosts = [
    snapshot({ id: 'web-1', hostname: '10.0.0.5' }),
    snapshot({ id: 'web-2', hostname: '10.0.0.6' }),
    snapshot({ id: 'web-2b', hostname: '10.0.0.6' }),
  ];

  it('resolves by alias (id) exactly', async () => {
    const { pool } = makeFakePool(hosts);
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_host_status', {
      host: 'web-1',
    });
    expect(isError).toBe(false);
    expect((payload.host as Record<string, unknown>).id).toBe('web-1');
    expect(payload.statusChangedAt).toBe(new Date(1_700_000_000_000).toISOString());
  });

  it('resolves by unique hostname/IP', async () => {
    const { pool } = makeFakePool(hosts);
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_host_status', {
      host: '10.0.0.5',
    });
    expect(isError).toBe(false);
    expect((payload.host as Record<string, unknown>).id).toBe('web-1');
  });

  it('unknown name → HOST_NOT_FOUND with configured host list', async () => {
    const { pool } = makeFakePool(hosts);
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_host_status', {
      host: 'nope',
    });
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe('HOST_NOT_FOUND');
    const data = payload.data as Record<string, unknown>;
    expect(String(data.hint)).toContain('ssh_add_host');
    const configured = data.configuredHosts as Array<Record<string, unknown>>;
    expect(configured.map((h) => h.id)).toEqual(['web-1', 'web-2', 'web-2b']);
  });

  it('duplicate hostname → AMBIGUOUS_HOST with candidates', async () => {
    const { pool } = makeFakePool(hosts);
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_host_status', {
      host: '10.0.0.6',
    });
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe('AMBIGUOUS_HOST');
    const data = payload.data as Record<string, unknown>;
    const candidates = data.candidates as Array<Record<string, unknown>>;
    expect(candidates.map((h) => h.id)).toEqual(['web-2', 'web-2b']);
  });
});

describe('ssh_exec', () => {
  it('runs command via ensureReady + exec, returns stdout/exitCode', async () => {
    const { pool, execCalls } = makeFakePool([snapshot({ id: 'web-1', hostname: '10.0.0.5' })]);
    const { deps, ensureReadyCalls } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: '10.0.0.5',
      command: 'uname -a',
    });

    expect(isError).toBe(false);
    expect(payload).toMatchObject({ ok: true, host: 'web-1', exitCode: 0, stdout: 'ok\n' });
    expect(ensureReadyCalls).toEqual(['web-1']);
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0].cmd).toBe('uname -a');
    expect(execCalls[0].opts?.timeoutMs).toBe(60_000);
    expect(execCalls[0].opts?.label).toContain('web-1');
    expect(execCalls[0].opts?.maxOutputBytes).toBe(512 * 1024);
  });

  it('non-zero exitCode is still ok:true (agent judges semantics)', async () => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })], async () => ({
      stdout: '',
      stderr: 'not found\n',
      exitCode: 127,
      signal: null,
    }));
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: 'no-such-bin',
    });
    expect(isError).toBe(false);
    expect(payload).toMatchObject({ ok: true, exitCode: 127, stderr: 'not found\n' });
  });

  it('quotes cwd and sends the shell closing delimiter after a trailing comment', async () => {
    const { pool, execCalls } = makeFakePool([snapshot({ id: 'web-1' })]);
    const { deps } = makeDeps(pool);
    await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: 'pwd # print working directory',
      cwd: `/srv/it's dir`,
    });
    expect(execCalls[0].cmd).toBe(`cd '/srv/it'\\''s dir' && (pwd # print working directory\n)`);
  });

  it.each([
    ['with cwd', { cwd: '/srv/app' }],
    ['without cwd', {}],
  ])('normalizes CRLF in multiline commands while passing stdin through unchanged (%s)', async (_label, extra) => {
    const { pool, execCalls } = makeFakePool([snapshot({ id: 'web-1' })]);
    const { deps } = makeDeps(pool);
    const command = [
      '{',
      '  printf \'%s\\n\' ok',
      '}',
      'find . \\( -name \'*.log\' -o -name \'*.txt\' \\)',
      '',
    ].join('\r\n');
    const input = 'line1\r\nline2\r\n';
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command,
      input,
      ...extra,
    });

    expect(isError).toBe(false);
    expect(payload).toMatchObject({ ok: true, exitCode: 0 });
    const normalized = command.replace(/\r\n/g, '\n');
    expect(execCalls[0].cmd).toBe(
      'cwd' in extra ? `cd '/srv/app' && (${normalized}\n)` : normalized,
    );
    expect(execCalls[0].opts?.input).toBe(input);
  });

  it.each([
    ['with cwd', { cwd: '/srv/app' }],
    ['without cwd', {}],
  ])('keeps literal CRLF inside quotes while normalizing command line breaks (%s)', async (_label, extra) => {
    const { pool, execCalls } = makeFakePool([snapshot({ id: 'web-1' })]);
    const { deps } = makeDeps(pool);
    const command = [
      "# don't touch quoted literals",
      "printf '%s' 'A\r\nB' | od -An -tx1",
      'printf "%s" "C\r\nD"',
      "echo it\\'s ok",
      '',
    ].join('\r\n');
    const expected = [
      "# don't touch quoted literals",
      "printf '%s' 'A\r\nB' | od -An -tx1",
      'printf "%s" "C\r\nD"',
      "echo it\\'s ok",
      '',
    ].join('\n');
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command,
      ...extra,
    });

    expect(isError).toBe(false);
    expect(payload).toMatchObject({ ok: true, exitCode: 0 });
    expect(execCalls[0].cmd).toBe(
      'cwd' in extra ? `cd '/srv/app' && (${expected}\n)` : expected,
    );
  });

  it('truncates oversized stdout head+tail and sets stdoutTruncated', async () => {
    const big = 'a'.repeat(OUTPUT_CAP_CHARS + 10_000);
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })], async () => ({
      stdout: big,
      stderr: '',
      exitCode: 0,
      signal: null,
    }));
    const { deps } = makeDeps(pool);
    const { payload } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: 'cat big.log',
    });
    expect(payload.stdoutTruncated).toBe(true);
    expect(payload.stderrTruncated).toBeUndefined();
    const stdout = payload.stdout as string;
    expect(stdout.length).toBeLessThanOrEqual(OUTPUT_CAP_CHARS);
    expect(stdout).toContain('[truncated');
  });

  it('source-level byte cap (result.truncated) → remoteOutputCapped + retry hint', async () => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })], async () => ({
      stdout: 'partial output',
      stderr: '',
      exitCode: null,
      signal: null,
      truncated: true,
    }));
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: 'cat huge.log',
    });
    expect(isError).toBe(false);
    expect(payload.remoteOutputCapped).toBe(true);
    expect(String(payload.hint)).toContain('提前终止');
  });

  it('exec timeout error → EXEC_TIMEOUT with nohup hint', async () => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })], async () => {
      throw new Error('cindy_ssh:ssh_exec(web-1) timed out after 60000ms');
    });
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: 'sleep 999',
    });
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe('EXEC_TIMEOUT');
    expect(String((payload.data as Record<string, unknown>).hint)).toContain('nohup');
  });

  it('ensureReady auth failure → SSH_AUTH_FAILED, hint passthrough, no command echo', async () => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })]);
    const { deps } = makeDeps(pool, {
      ensureReady: async () => {
        throw new Error(
          '[SSH_AUTH_FAILED] All configured authentication methods failed. Try: ssh-copy-id deploy@10.0.0.5',
        );
      },
    });
    const secretCommand = 'MY_SECRET_TOKEN=abc ./deploy.sh';
    const { payload, isError, rawText } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: secretCommand,
    });
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe('SSH_AUTH_FAILED');
    const hint = String((payload.data as Record<string, unknown>).hint);
    expect(hint).toContain('ssh-copy-id');
    expect(hint).toContain('重试无效');
    expect(rawText).not.toContain('MY_SECRET_TOKEN');
    expect(rawText).not.toContain('deploy.sh');
  });

  it('ensureReady connect failure → SSH_CONNECT_FAILED', async () => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })]);
    const { deps } = makeDeps(pool, {
      ensureReady: async () => {
        throw new Error('[SSH_CONNECT_FAILED] connect ETIMEDOUT 10.0.0.5:22');
      },
    });
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: 'true',
    });
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe('SSH_CONNECT_FAILED');
  });

  it.each([
    ['SSH_CONNECT_TIMEOUT', 'SSH connection to 203.0.113.10:2222 timed out before the TCP connection was established', '防火墙'],
    ['SSH_HANDSHAKE_TIMEOUT', 'SSH handshake with 203.0.113.10:2222 timed out after the TCP connection opened', 'sshd'],
    ['SSH_AUTH_TIMEOUT', 'SSH authentication with 203.0.113.10:2222 timed out after the handshake completed', 'ssh-agent'],
  ])('ensureReady %s keeps the dial stage and target in the hint', async (code, detail, marker) => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })]);
    const { deps } = makeDeps(pool, {
      ensureReady: async () => {
        throw new Error(`[${code}] ${detail}`);
      },
    });
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: 'true',
    });
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe(code);
    const hint = String((payload.data as Record<string, unknown>).hint);
    expect(hint).toContain('203.0.113.10:2222');
    expect(hint).toContain(marker);
  });

  it.each([
    ['SSH_CONFIG_AUTH_UNSUPPORTED', 'IdentityAgent none'],
    ['SSH_AGENT_UNAVAILABLE', '$SSH_AUTH_SOCK is not set'],
  ])('ensureReady %s remains a deterministic actionable error', async (code, detail) => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })]);
    const { deps } = makeDeps(pool, {
      ensureReady: async () => {
        throw new Error(`[${code}] ${detail}`);
      },
    });
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: 'true',
    });
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe(code);
    expect(String((payload.data as Record<string, unknown>).hint)).toContain('重复');
    if (code === 'SSH_CONFIG_AUTH_UNSUPPORTED') {
      expect(String((payload.data as Record<string, unknown>).hint)).toContain('条件 Include');
    }
  });

  it('includes explicit # xdt-maker:auth=key opt-in recovery guidance for SSH_AGENT_UNAVAILABLE', async () => {
    const { pool } = makeFakePool([snapshot({ id: 'st' })]);
    const { deps } = makeDeps(pool, {
      ensureReady: async () => {
        throw new Error('[SSH_AGENT_UNAVAILABLE] OpenSSH agent named pipe not available');
      },
    });
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'st',
      command: 'echo NO_AGENT_OK',
    });
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe('SSH_AGENT_UNAVAILABLE');
    const hint = String((payload.data as Record<string, unknown>).hint);
    expect(hint).toContain('ssh-agent');
    expect(hint).toContain('ssh-add');
    expect(hint).toContain('~/.ssh/config');
    expect(hint).toContain('~/.ssh/cindy.conf');
    expect(hint).toContain('Include');
    expect(hint).toContain('不要在 Include 后追加同名 Host 块');
    expect(hint).toContain('# xdt-maker:auth=agent');
    expect(hint).toContain('# xdt-maker:auth=key');
    expect(hint).toContain('替换');
    expect(hint).toContain('IdentityFile');
    expect(hint).toContain('重新读取 ~/.ssh/config');
    expect(hint).toContain('进程内存');
    expect(hint).toContain('未加密');
  });

  it('redacts local credential paths from ensureReady errors', async () => {
    const identityFile = '/Users/alice/.ssh/client-prod';
    const host = snapshot({ id: 'web-1', identityFile });
    const { pool } = makeFakePool([host]);
    const { deps } = makeDeps(pool, {
      ensureReady: async () => {
        throw new Error(
          `[SSH_CONFIG_AUTH_UNSUPPORTED] IdentityFile ${identityFile} has no public key`,
        );
      },
    });
    const { payload, rawText } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: 'true',
    });

    expect(payload.errorCode).toBe('SSH_CONFIG_AUTH_UNSUPPORTED');
    expect(String((payload.data as Record<string, unknown>).hint))
      .toContain('IdentityFile <identity-file> has no public key');
    expect(rawText).not.toContain('alice');
    expect(rawText).not.toContain('client-prod');
  });

  it('redacts configured and resolved Agent endpoints from status and error payloads', async () => {
    const literal = 'SSH_AUTH_SOCK';
    const endpoint = '/private/tmp/com.apple.launchd.example/Listeners';
    const host = snapshot({ id: 'web-1', identityAgent: literal });
    host.lastError = `connect ${endpoint} failed via ${literal}`;
    const { pool } = makeFakePool([host]);
    const { deps } = makeDeps(pool, {
      redactSensitiveText: (_snapshot, text) => text
        .split(endpoint).join('<identity-agent>')
        .split(literal).join('<identity-agent>'),
      ensureReady: async () => {
        throw new Error(`[SSH_AGENT_UNAVAILABLE] connect ${endpoint} failed via ${literal}`);
      },
    });
    const registry = makeRegistry(deps);

    const status = await callParsed(registry, 'ssh_host_status', { host: 'web-1' });
    const execution = await callParsed(registry, 'ssh_exec', {
      host: 'web-1',
      command: 'true',
    });
    for (const rawText of [status.rawText, execution.rawText]) {
      expect(rawText).not.toContain(endpoint);
      expect(rawText).not.toContain(literal);
      expect(rawText).toContain('<identity-agent>');
    }
  });

  it('fails closed when the host redaction callback throws', async () => {
    const endpoint = '/private/tmp/private-agent.sock';
    const host = snapshot({ id: 'web-1' });
    host.lastError = `connect ${endpoint} failed`;
    const { pool } = makeFakePool([host]);
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn() };
    const { deps } = makeDeps(pool, {
      logger,
      redactSensitiveText: () => {
        throw new Error(`redaction failed for ${endpoint}`);
      },
    });

    const { rawText } = await callParsed(makeRegistry(deps), 'ssh_host_status', {
      host: 'web-1',
    });
    expect(rawText).toContain('SSH error details are unavailable.');
    expect(rawText).not.toContain(endpoint);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(endpoint);
  });

  it('unprefixed unknown error falls back to SSH_CONNECT_FAILED', async () => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })], async () => {
      throw new Error('socket hangup');
    });
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: 'true',
    });
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe('SSH_CONNECT_FAILED');
  });
});

describe('ssh_add_host', () => {
  function makeAddDeps(overrides?: Partial<SshMcpDeps>) {
    const hosts: SshHostSnapshotLike[] = [];
    const { pool } = makeFakePool(hosts);
    const added: unknown[] = [];
    const { deps, ensureReadyCalls } = makeDeps(pool, {
      addHost: async (input) => {
        added.push(input);
        hosts.push(snapshot({ id: input.id, hostname: input.hostname, status: 'disconnected' }));
      },
      ...overrides,
    });
    return { deps, added, ensureReadyCalls };
  }

  it('adds through the settings flow, then connects once', async () => {
    const { deps, added, ensureReadyCalls } = makeAddDeps();
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_add_host', {
      alias: 'nas',
      hostname: '192.168.68.51',
      user: 'dash',
      port: 2222,
    });
    expect(isError).toBe(false);
    expect(added).toEqual([{ id: 'nas', hostname: '192.168.68.51', user: 'dash', port: 2222 }]);
    expect(ensureReadyCalls).toEqual(['nas']);
    expect(payload).toMatchObject({ added: true, connected: true, host: { id: 'nas' } });
  });

  it('keeps the host and reports auth failure with password-login guidance', async () => {
    const { deps } = makeAddDeps({
      ensureReady: async () => {
        throw new Error('[SSH_AUTH_FAILED] SSH agent has no key the remote accepts.');
      },
    });
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_add_host', {
      alias: 'nas',
      hostname: '192.168.68.51',
      user: 'dash',
    });
    expect(isError).toBe(false);
    expect(payload).toMatchObject({ added: true, connected: false });
    const connectError = payload.connectError as { errorCode: string; hint: string };
    expect(connectError.errorCode).toBe('SSH_AUTH_FAILED');
    expect(connectError.hint).toContain('ssh-copy-id');
  });

  it('trims the alias once, so the pool lookup and connect use the saved name', async () => {
    const { deps, added, ensureReadyCalls } = makeAddDeps();
    const { payload } = await callParsed(makeRegistry(deps), 'ssh_add_host', {
      alias: ' nas ',
      hostname: '192.168.68.51',
      user: 'dash',
    });
    expect(added).toEqual([{ id: 'nas', hostname: '192.168.68.51', user: 'dash' }]);
    expect(ensureReadyCalls).toEqual(['nas']);
    expect(payload).toMatchObject({ added: true, connected: true });
  });

  it('treats a failed display-name save as an added host, not a failed add', async () => {
    const hosts: SshHostSnapshotLike[] = [];
    const { pool } = makeFakePool(hosts);
    const { deps, ensureReadyCalls } = makeDeps(pool, {
      addHost: async (input) => {
        hosts.push(snapshot({ id: input.id, status: 'disconnected' }));
        throw new Error('[SSH_HOST_PREFS_WRITE_FAILED] local preferences were not saved');
      },
    });
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_add_host', {
      alias: 'nas',
      hostname: '192.168.68.51',
      user: 'dash',
    });
    expect(isError).toBe(false);
    expect(payload).toMatchObject({ added: true, connected: true });
    expect(String(payload.warning)).toContain('无需重试');
    expect(ensureReadyCalls).toEqual(['nas']);
  });

  it('maps an existing alias to HOST_ALREADY_EXISTS without connecting', async () => {
    const { deps, ensureReadyCalls } = makeAddDeps({
      addHost: async () => {
        throw new Error('[ALREADY_EXISTS] host already exists: nas');
      },
    });
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_add_host', {
      alias: 'nas',
      hostname: '192.168.68.51',
      user: 'dash',
    });
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe('HOST_ALREADY_EXISTS');
    expect(ensureReadyCalls).toEqual([]);
  });
});

describe('ssh_reload_config', () => {
  it('returns the refreshed hosts and surfaces a config diagnostic', async () => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })]);
    const { deps } = makeDeps(pool, {
      reloadConfig: async () => ({ diagnostic: 'syntax', warningCount: 0 }),
    });
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_reload_config', {});
    expect(isError).toBe(false);
    expect((payload.hosts as Array<{ id: string }>).map((h) => h.id)).toEqual(['web-1']);
    expect(payload.diagnostic).toBe('syntax');
  });
});

describe('registry semantics', () => {
  it('unknown tool → UNKNOWN_TOOL with available list', async () => {
    const { pool } = makeFakePool([]);
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_nope', {});
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe('UNKNOWN_TOOL');
    expect((payload.data as Record<string, unknown>).available).toEqual([
      'ssh_list_hosts',
      'ssh_host_status',
      'ssh_exec',
      'ssh_add_host',
      'ssh_reload_config',
    ]);
  });

  it('strict args: unknown field → INVALID_ARGS with schema', async () => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })]);
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: 'true',
      cmd: 'typo-field',
    });
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe('INVALID_ARGS');
    expect((payload.data as Record<string, unknown>).schema).toBeDefined();
  });

  it('timeoutMs above cap → INVALID_ARGS', async () => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })]);
    const { deps } = makeDeps(pool);
    const { payload, isError } = await callParsed(makeRegistry(deps), 'ssh_exec', {
      host: 'web-1',
      command: 'true',
      timeoutMs: 999_999_999,
    });
    expect(isError).toBe(true);
    expect(payload.errorCode).toBe('INVALID_ARGS');
  });
});

describe('session-stable plugin policy', () => {
  async function makeServerClient(
    deps: SshMcpDeps,
  ): Promise<{ client: Client; cleanup: () => Promise<void> }> {
    const server = createSshMcpServer(deps);
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'gate-test-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    return {
      client,
      cleanup: async () => {
        await client.close();
        await server.close();
      },
    };
  }

  it('does not re-read host plugin settings after the server is created', async () => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1' })]);
    const { deps } = makeDeps(pool);
    const liveGate = vi.fn(() => false);
    const legacyDeps = {
      ...deps,
      isEnabledForWorkdir: liveGate,
    };
    const { client, cleanup } = await makeServerClient(legacyDeps);

    const result = await client.callTool({
      name: 'call_tool',
      arguments: { name: 'ssh_list_hosts', args: {} },
    });
    const payload = JSON.parse(
      (result.content as Array<{ type: string; text: string }>)[0].text,
    ) as { ok: boolean };
    expect(payload.ok).toBe(true);
    expect(liveGate).not.toHaveBeenCalled();
    await cleanup();
  });
});

describe('cindy_ssh MCP server (in-process smoke)', () => {
  let client: Client;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const { pool } = makeFakePool([snapshot({ id: 'web-1', hostname: '10.0.0.5' })]);
    const { deps } = makeDeps(pool);
    const server = createSshMcpServer(deps);

    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'lizi-ssh-smoke-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    cleanup = async () => {
      await client.close();
      await server.close();
    };
  });

  it('list_tools → call_tool(ssh_list_hosts) round-trips', async () => {
    const listResult = await client.callTool({ name: 'list_tools', arguments: {} });
    const listPayload = JSON.parse(
      (listResult.content as Array<{ type: string; text: string }>)[0].text,
    ) as { ok: boolean; categories: Array<{ name: string; tool_count: number }> };
    expect(listPayload.ok).toBe(true);
    expect(listPayload.categories).toEqual([{ name: 'ssh', tool_count: 5 }]);

    const callResult = await client.callTool({
      name: 'call_tool',
      arguments: { name: 'ssh_list_hosts', args: {} },
    });
    const callPayload = JSON.parse(
      (callResult.content as Array<{ type: string; text: string }>)[0].text,
    ) as { ok: boolean; hosts: Array<{ id: string }> };
    expect(callPayload.ok).toBe(true);
    expect(callPayload.hosts.map((h) => h.id)).toEqual(['web-1']);

    await cleanup();
  });
});

it('lists, renames and removes SSH hosts through native tools with safe receipts', async () => {
  const original = snapshot({ id: 'home', identityFile: '/private/key', hostname: 'host.example' });
  const { pool } = makeFakePool([original]);
  let displayName = '旧名字';
  const update = vi.fn(async (patch: { id: string; displayName?: string }) => {
    displayName = patch.displayName!;
    return { ...original, config: { ...original.config, displayName } };
  });
  const remove = vi.fn(async () => {});
  const { deps } = makeDeps(pool, { updateHost: update, removeHost: remove,
    listHosts: async () => [{ ...original, config: { ...original.config, displayName } }] });
  const server = createSshMcpServer(deps);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'ssh-management', version: '1' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const catalog = await client.callTool({ name: 'list_tools', arguments: { category: 'ssh' } });
    expect(JSON.stringify(catalog)).toContain('ssh_update_host');
    const call = (name: string, args = {}) => client.callTool({ name: 'call_tool', arguments: { name, args } });
    expect(JSON.stringify(await call('ssh_list_hosts'))).toContain('旧名字');
    const described = await client.callTool({ name: 'list_tools', arguments: { name: 'ssh_update_host' } });
    const metadata = JSON.parse((described.content as Array<{ text: string }>)[0].text);
    expect(metadata.tool.inputSchema.properties).toHaveProperty('displayName');
    expect(update).not.toHaveBeenCalled();
    const receipt = await call('ssh_update_host', { id: 'home', displayName: '家里主机' });
    expect(receipt.isError).not.toBe(true);
    expect(update).toHaveBeenCalledExactlyOnceWith({ id: 'home', displayName: '家里主机' });
    expect(JSON.stringify(receipt)).toContain('家里主机');
    expect(JSON.stringify(receipt)).not.toContain('/private/key');
    expect((await call('ssh_update_host', { id: 'home' })).isError).toBe(true);
    await call('ssh_remove_host', { id: 'home' });
    expect(remove).toHaveBeenCalledExactlyOnceWith('home');
  } finally { await client.close(); await server.close(); }
});

it('preserves structured error codes thrown from authorizeCall.run', async () => {
  const { pool } = makeFakePool([snapshot({ id: 'web-1' })]);
  const { deps } = makeDeps(pool, {
    authorizeCall: async () => ({
      ok: true,
      run: async () => {
        throw Object.assign(new Error('path blocked'), { code: 'PATH_NOT_ALLOWED' });
      },
    }),
  });
  const server = createSshMcpServer(deps);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'ssh-auth-code', version: '1' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const res = await client.callTool({ name: 'call_tool', arguments: { name: 'ssh_list_hosts', args: {} } });
    const parsed = JSON.parse((res.content as Array<{ text: string }>)[0].text) as { ok: boolean; errorCode: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.errorCode).toBe('PATH_NOT_ALLOWED');
  } finally {
    await client.close();
    await server.close();
  }
});
