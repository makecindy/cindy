import { describe, expect, it, vi, afterAll } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import fs from 'node:fs';
import path from 'node:path';

import { app } from 'electron';
import type { RemoteHost } from '@cindy/maker-remote-ssh';

import {
  renderManagedMcpBlock,
  buildRemoteCodexSessionMcpConfig,
  mergeManagedMcpBlock,
  ensureRemoteCodexMcpBridge,
  stripRemoteCodexMcpConfig,
  hasPendingRemoteMcpDrift,
  invalidateRemoteCodexMcpEndpointState,
  removeRemoteMcpForwardPref,
} from '../codex-remote-mcp.js';
import { killRemoteCodexDaemon } from '../agent-proxy.js';

vi.mock('../../mcp-integrations/remoteMcpBridgeToken.js', () => ({
  getRemoteMcpBridgeToken: vi.fn(() => 'test-persistent-token'),
}));

import { getRemoteMcpBridgeToken } from '../../mcp-integrations/remoteMcpBridgeToken.js';
import { registerAppServer, clearAppServerConfigs } from '../../mcp-apps/runtime.js';
import { CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY } from '../../mcp-integrations/codexBuiltinToolPolicy.js';

const SERVERS = ['cindy_orca', 'orca_worker_bridge'];

const testProfile = vi.hoisted(() => ({ root: null as string | null }));
vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('electron')>();
  const [fs, os, path] = await Promise.all([
    import('node:fs'), import('node:os'), import('node:path'),
  ]);
  const root = testProfile.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-remote-mcp-'));
  testProfile.root = root;
  return { ...actual, app: { ...actual.app, getPath: (name: string) => path.join(root, name) } };
});
afterAll(() => {
  if (testProfile.root) fs.rmSync(testProfile.root, { recursive: true, force: true });
});

function fakeHost(hostId: string, configContent: string) {
  const execCmds: string[] = [];
  const inputs: string[] = [];
  const host = {
    id: hostId,
    exec: async (cmd: string, opts?: { input?: string }) => {
      execCmds.push(cmd);
      if (opts?.input) inputs.push(opts.input);
      if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
        return { exitCode: 0, stdout: configContent, stderr: '' };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
    ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
      remotePort: spec.preferredRemotePort ?? 47921,
      close: async () => {},
    }),
  } as unknown as RemoteHost;
  return { host, execCmds, inputs };
}

function decodeWrittenConfig(inputs: string[]): string | null {
  for (const input of inputs) {
    const t = input.trim();
    if (t.length < 16 || !/^[A-Za-z0-9+/=]+$/.test(t)) continue;
    return Buffer.from(t, 'base64').toString('utf-8');
  }
  return null;
}

function prefsOf(hostId: string): { remotePort?: number; appliedFingerprint?: string; bridgeLocalPort?: number } | null {
  const file = path.join(app.getPath('userData'), 'remote-mcp-forwards.json');
  if (!fs.existsSync(file)) return null;
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<
    string,
    { remotePort?: number; appliedFingerprint?: string; bridgeLocalPort?: number }
  >;
  return raw[hostId] ?? null;
}

describe('renderManagedMcpBlock', () => {
  it('renders one mcp_servers table per server with bridge url and bearer env var', () => {
    const block = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-test' });
    expect(block).toContain('[mcp_servers.cindy_orca]');
    expect(block).toContain('url = "http://127.0.0.1:47921/mcp/cindy_orca"');
    expect(block).toContain('[mcp_servers.orca_worker_bridge]');
    expect(block).toContain('url = "http://127.0.0.1:47921/mcp/orca_worker_bridge"');
    expect(block.match(/bearer_token_env_var = "LIZI_MCP_TOKEN"/g)).toHaveLength(2);
    expect(block).toContain('startup_timeout_sec = 600');
  });

  it('is wrapped in managed begin/end markers', () => {
    const block = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-test' });
    expect(block.startsWith('# >>> cindy-remote-mcp')).toBe(true);
    expect(block.trimEnd().endsWith('# <<< cindy-remote-mcp <<<')).toBe(true);
  });

  it('embeds the token fingerprint so token rotation counts as config drift', () => {
    const oldBlock = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-old' });
    const rotated = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-new' });
    expect(oldBlock).toContain('# cindy-token-fingerprint: fp-old');
    const existing = mergeManagedMcpBlock('', oldBlock).next;
    const { changed, next } = mergeManagedMcpBlock(existing, rotated);
    expect(changed).toBe(true);
    expect(next).toContain('# cindy-token-fingerprint: fp-new');
    const quiet = mergeManagedMcpBlock(existing, oldBlock);
    expect(quiet.changed).toBe(false);
  });
});

describe('mergeManagedMcpBlock', () => {
  const block = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-test' });

  it('appends to an empty config', () => {
    const { next, changed } = mergeManagedMcpBlock('', block);
    expect(changed).toBe(true);
    expect(next).toBe(`${block}\n`);
  });

  it('appends below existing user content and preserves it', () => {
    const existing = 'model = "gpt-5.5"\n\n[history]\npersistence = "save-all"\n';
    const { next, changed } = mergeManagedMcpBlock(existing, block);
    expect(changed).toBe(true);
    expect(next).toContain('model = "gpt-5.5"');
    expect(next).toContain('[history]');
    expect(next).toContain(block);
    expect(next.indexOf('model = "gpt-5.5"')).toBeLessThan(next.indexOf(block));
  });

  it('is idempotent when content already matches (drift check stays quiet)', () => {
    const first = mergeManagedMcpBlock('', block);
    const second = mergeManagedMcpBlock(first.next, block);
    expect(second.changed).toBe(false);
    expect(second.next).toBe(first.next);
  });

  it('replaces a stale managed block in place (port change) and keeps surrounding content', () => {
    const stale = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-test' });
    const existing = `model = "gpt-5.5"\n\n${stale}\n\n[history]\npersistence = "save-all"\n`;
    const fresh = renderManagedMcpBlock({ remotePort: 47930, serverNames: SERVERS, tokenFingerprint: 'fp-test' });
    const { next, changed } = mergeManagedMcpBlock(existing, fresh);
    expect(changed).toBe(true);
    expect(next).toContain('url = "http://127.0.0.1:47930/mcp/cindy_orca"');
    expect(next).not.toContain('47921');
    expect(next).toContain('model = "gpt-5.5"');
    expect(next).toContain('[history]');
    expect(next.match(/# >>> cindy-remote-mcp/g)).toHaveLength(1);
  });

  it('drops a server removed from the bridge list on next merge', () => {
    const twoServers = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-test' });
    const existing = mergeManagedMcpBlock('', twoServers).next;
    const oneServer = renderManagedMcpBlock({ remotePort: 47921, serverNames: ['cindy_orca'], tokenFingerprint: 'fp-test' });
    const { next, changed } = mergeManagedMcpBlock(existing, oneServer);
    expect(changed).toBe(true);
    expect(next).toContain('[mcp_servers.cindy_orca]');
    expect(next).not.toContain('orca_worker_bridge');
  });

  it('matches markers by whole line only (a comment mentioning the marker text survives)', () => {
    const note = '# my note referencing # >>> cindy-remote-mcp (managed, do not edit) >>> inline';
    const existing = `${note}\nmodel = "gpt-5.5"\n`;
    const { next, changed, strippedUserServers } = mergeManagedMcpBlock(existing, block);
    expect(changed).toBe(true);
    expect(next).toContain(note);
    expect(next).toContain('model = "gpt-5.5"');
    expect(strippedUserServers).toEqual([]);
  });

  it('strips user-defined mcp_servers blocks for managed servers (invalid duplicate TOML)', () => {
    const existing = [
      'model = "gpt-5.5"',
      '',
      '[mcp_servers.cindy_orca]',
      'url = "http://127.0.0.1:11111/mcp/cindy_orca"',
      'startup_timeout_sec = 30',
      '',
      '[mcp_servers.cindy_orca.advanced]',
      'flag = true',
      '',
      '[history]',
      'persistence = "save-all"',
      '',
    ].join('\n');
    const { next, changed, strippedUserServers } = mergeManagedMcpBlock(existing, block, {
      serverNames: SERVERS,
    });
    expect(changed).toBe(true);
    expect(strippedUserServers).toEqual(['cindy_orca']);
    expect(next).not.toContain('11111');
    expect(next).not.toContain('[mcp_servers.cindy_orca.advanced]');
    expect(next).not.toContain('flag = true');
    expect(next).toContain('[history]');
    expect(next).toContain('model = "gpt-5.5"');
    expect(next.match(/\[mcp_servers\.cindy_orca\]/g)).toHaveLength(1);
  });

  it('keeps user-defined blocks for unmanaged servers untouched', () => {
    const existing = [
      '[mcp_servers.my_custom]',
      'url = "http://127.0.0.1:22222/mcp/my_custom"',
      '',
    ].join('\n');
    const { next, strippedUserServers } = mergeManagedMcpBlock(existing, block, {
      serverNames: SERVERS,
    });
    expect(strippedUserServers).toEqual([]);
    expect(next).toContain('[mcp_servers.my_custom]');
    expect(next).toContain('22222');
  });

  it('strips TOML-variant user headers (trailing comment / quoted key / array-of-tables)', () => {
    const variants = [
      '[mcp_servers.cindy_orca] # trailing note',
      '[mcp_servers."cindy_orca"]',
      "[[mcp_servers.cindy_orca]]",
    ];
    for (const header of variants) {
      const existing = `${header}\nurl = "http://127.0.0.1:11111/mcp/x"\n`;
      const { next, strippedUserServers } = mergeManagedMcpBlock(existing, block, {
        serverNames: SERVERS,
      });
      expect(strippedUserServers).toEqual(['cindy_orca']);
      expect(next).not.toContain('11111');
      expect(next.match(/\[mcp_servers\.cindy_orca\]/g)).toHaveLength(1);
    }
  });

  it('does not end a stripped user table on a multiline-string line that merely starts with [', () => {
    const existing = [
      '[mcp_servers.cindy_orca]',
      'instructions = """',
      '[not a header, no closing bracket',
      'still inside the string"',
      'url = "http://127.0.0.1:11111/mcp/x"',
      '',
      '[history]',
      'persistence = "save-all"',
      '',
    ].join('\n');
    const { next, strippedUserServers } = mergeManagedMcpBlock(existing, block, {
      serverNames: SERVERS,
    });
    expect(strippedUserServers).toEqual(['cindy_orca']);
    expect(next).not.toContain('not a header');
    expect(next).not.toContain('11111');
    expect(next).toContain('[history]');
  });

  it('an orphan managed begin strips only managed residue, never user config after it', () => {
    const existing = [
      '# >>> cindy-remote-mcp (managed, do not edit) >>>',
      '[mcp_servers.cindy_orca]',
      'url = "http://127.0.0.1:47921/mcp/cindy_orca"',
      '',
      '[history]',
      'persistence = "save-all"',
      '',
      'model = "gpt-5.5"',
      '',
    ].join('\n');
    const { next, changed, strippedUserServers } = mergeManagedMcpBlock(existing, block, {
      serverNames: SERVERS,
    });
    expect(changed).toBe(true);
    expect(next).toContain('[history]');
    expect(next).toContain('persistence = "save-all"');
    expect(next).toContain('model = "gpt-5.5"');
    expect(next.match(/# >>> cindy-remote-mcp/g)).toHaveLength(1);
    expect(strippedUserServers).toEqual([]);
    const second = mergeManagedMcpBlock(next, block, { serverNames: SERVERS });
    expect(second.changed).toBe(false);
  });
});

describe('mergeManagedMcpBlock helper-scalar residue (#4776)', () => {
  const HELPER_SERVERS = ['cindy_orca', 'cindy_helper'];
  const block = renderManagedMcpBlock({ remotePort: 47921, serverNames: HELPER_SERVERS, tokenFingerprint: 'fp-new' });
  const BEGIN = '# >>> cindy-remote-mcp (managed, do not edit) >>>';
  const END = '# <<< cindy-remote-mcp <<<';
  const outsideManaged = (text: string): string => {
    const start = text.indexOf(BEGIN);
    const end = text.indexOf(END);
    if (start === -1 || end === -1) return text;
    return text.slice(0, start) + text.slice(end + END.length);
  };
  const helperScalar = /^(enabled|startup_timeout_sec|tool_timeout_sec)\s*=/m;
  const USER_LINES = [
    'model = "gpt-5.5"',
    '',
    '[projects."/home/u/repo"]',
    'trust_level = "trusted"',
    '',
    '[mcp_servers.my_custom]',
    'url = "http://127.0.0.1:22222/mcp/my_custom"',
    '',
    '[history]',
    'persistence = "save-all"',
    '',
  ];
  const legacyManaged = (orphanCopies: number): string[] => [
    BEGIN,
    '# cindy-token-fingerprint: fp-old',
    '[mcp_servers.cindy_orca]',
    'url = "http://127.0.0.1:47000/mcp/cindy_orca"',
    'bearer_token_env_var = "LIZI_MCP_TOKEN"',
    '',
    '[mcp_servers.cindy_helper]',
    'url = "http://127.0.0.1:47000/mcp/cindy_helper"',
    'bearer_token_env_var = "LIZI_MCP_TOKEN"',
    END,
    ...Array.from({ length: orphanCopies }, () => [
      'enabled = false',
      'startup_timeout_sec = 600',
      'tool_timeout_sec = 600',
    ]).flat(),
    '',
  ];
  const expectUserConfigKept = (next: string) => {
    const parsed = parseToml(next) as Record<string, any>;
    expect(parsed.model).toBe('gpt-5.5');
    expect(parsed.projects['/home/u/repo'].trust_level).toBe('trusted');
    expect(parsed.mcp_servers.my_custom.url).toBe('http://127.0.0.1:22222/mcp/my_custom');
    expect(parsed.history.persistence).toBe('save-all');
    expect(parsed.mcp_servers.cindy_helper.enabled).toBe(false);
    expect(parsed.mcp_servers.cindy_helper.startup_timeout_sec).toBe(600);
    expect(parsed.mcp_servers.cindy_orca.url).toBe('http://127.0.0.1:47921/mcp/cindy_orca');
    return parsed;
  };

  const legacyPrefixResidue = (orphanCopies: number): string[] => [
    'model = "gpt-5.5"',
    '',
    '[projects."/home/u/repo"]',
    'trust_level = "trusted"',
    '',
    ...Array.from({ length: orphanCopies }, () => [
      'enabled = false',
      'startup_timeout_sec = 600',
      'tool_timeout_sec = 600',
      '',
    ]).flat(),
    BEGIN,
    '# cindy-token-fingerprint: fp-old',
    '[mcp_servers.cindy_orca]',
    'url = "http://127.0.0.1:47000/mcp/cindy_orca"',
    'bearer_token_env_var = "LIZI_MCP_TOKEN"',
    '',
    '[mcp_servers.cindy_helper]',
    'url = "http://127.0.0.1:47000/mcp/cindy_helper"',
    'bearer_token_env_var = "LIZI_MCP_TOKEN"',
    'enabled = false',
    'startup_timeout_sec = 600',
    'tool_timeout_sec = 600',
    END,
    '',
  ];

  it('recovers duplicated helper scalars the old merge left before the begin marker (#4946)', () => {
    const broken = legacyPrefixResidue(3).join('\n');
    expect(() => parseToml(broken)).toThrow();
    let config = broken;
    for (let refresh = 0; refresh < 5; refresh += 1) {
      const { next, strippedUserServers } = mergeManagedMcpBlock(config, block, { serverNames: HELPER_SERVERS });
      expect(strippedUserServers, `refresh ${refresh}`).toEqual([]);
      expect(() => parseToml(next), `refresh ${refresh}`).not.toThrow();
      const parsed = parseToml(next) as Record<string, any>;
      expect(parsed.model).toBe('gpt-5.5');
      expect(parsed.projects['/home/u/repo'].trust_level).toBe('trusted');
      expect(parsed.projects['/home/u/repo'].enabled, `refresh ${refresh}`).toBeUndefined();
      expect(parsed.projects['/home/u/repo'].startup_timeout_sec, `refresh ${refresh}`).toBeUndefined();
      expect(parsed.mcp_servers.cindy_helper.enabled).toBe(false);
      expect(next.match(/# >>> cindy-remote-mcp/g), `refresh ${refresh}`).toHaveLength(1);
      config = next;
    }
    expect(mergeManagedMcpBlock(config, block, { serverNames: HELPER_SERVERS }).changed).toBe(false);
  });

  it('keeps a single legitimate user scalar group that sits before the begin marker (#4946)', () => {
    const config = [
      'model = "gpt-5.5"',
      '',
      '[mcp_servers.my_custom]',
      'url = "http://127.0.0.1:22222/mcp/my_custom"',
      'enabled = true',
      'startup_timeout_sec = 30',
      '',
      BEGIN,
      '# cindy-token-fingerprint: fp-old',
      '[mcp_servers.cindy_orca]',
      'url = "http://127.0.0.1:47000/mcp/cindy_orca"',
      'bearer_token_env_var = "LIZI_MCP_TOKEN"',
      END,
      '',
    ].join('\n');
    const { next } = mergeManagedMcpBlock(config, block, { serverNames: HELPER_SERVERS });
    const parsed = parseToml(next) as Record<string, any>;
    expect(parsed.mcp_servers.my_custom.enabled).toBe(true);
    expect(parsed.mcp_servers.my_custom.startup_timeout_sec).toBe(30);
    expect(parsed.mcp_servers.my_custom.url).toBe('http://127.0.0.1:22222/mcp/my_custom');
  });

  it('stays valid TOML across five refreshes starting from the pre-fix layout', () => {
    let config = [...USER_LINES, ...legacyManaged(1)].join('\n');
    for (let refresh = 0; refresh < 5; refresh += 1) {
      const { next } = mergeManagedMcpBlock(config, block, { serverNames: HELPER_SERVERS });
      expect(() => parseToml(next), `refresh ${refresh}`).not.toThrow();
      expect(next.match(/\[mcp_servers\.cindy_helper\]/g), `refresh ${refresh}`).toHaveLength(1);
      expect(next.match(/# >>> cindy-remote-mcp/g), `refresh ${refresh}`).toHaveLength(1);
      expect(outsideManaged(next), `refresh ${refresh}`).not.toMatch(helperScalar);
      expectUserConfigKept(next);
      config = next;
    }
    expect(mergeManagedMcpBlock(config, block, { serverNames: HELPER_SERVERS }).changed).toBe(false);
  });

  it('recovers a config already broken by duplicated orphan helper scalars', () => {
    const broken = [...USER_LINES, ...legacyManaged(2)].join('\n');
    expect(() => parseToml(broken)).toThrow();
    const { next, changed, strippedUserServers } = mergeManagedMcpBlock(broken, block, { serverNames: HELPER_SERVERS });
    expect(changed).toBe(true);
    expect(strippedUserServers).toEqual([]);
    expect(() => parseToml(next)).not.toThrow();
    expect(next.match(/\[mcp_servers\.cindy_helper\]/g)).toHaveLength(1);
    expect(outsideManaged(next)).not.toMatch(helperScalar);
    expectUserConfigKept(next);
  });

  it('recovers orphan helper scalars left behind an orphan begin marker', () => {
    const interrupted = [
      ...USER_LINES,
      BEGIN,
      '# cindy-token-fingerprint: fp-old',
      '[mcp_servers.cindy_helper]',
      'url = "http://127.0.0.1:47000/mcp/cindy_helper"',
      'bearer_token_env_var = "LIZI_MCP_TOKEN"',
      'enabled = false',
      'startup_timeout_sec = 600',
      'tool_timeout_sec = 600',
      '',
    ].join('\n');
    const { next } = mergeManagedMcpBlock(interrupted, block, { serverNames: HELPER_SERVERS });
    expect(() => parseToml(next)).not.toThrow();
    expect(outsideManaged(next)).not.toMatch(helperScalar);
    expect(next.match(/\[mcp_servers\.cindy_helper\]/g)).toHaveLength(1);
    expectUserConfigKept(next);
  });

  it('does not strip user scalars that merely follow the managed block after a blank line and a header', () => {
    const existing = [
      ...USER_LINES,
      ...legacyManaged(0),
      '[mcp_servers.other_tool]',
      'enabled = false',
      'startup_timeout_sec = 30',
      '',
    ].join('\n');
    const { next } = mergeManagedMcpBlock(existing, block, { serverNames: HELPER_SERVERS });
    const parsed = expectUserConfigKept(next);
    expect(parsed.mcp_servers.other_tool.enabled).toBe(false);
    expect(parsed.mcp_servers.other_tool.startup_timeout_sec).toBe(30);
  });
});

describe('ensureRemoteCodexMcpBridge per-host serialization', () => {
  it('serializes concurrent ensures for the same host (second runs after first settles)', async () => {
    const order: string[] = [];
    let releaseFirst: (() => void) | null = null;
    let callIdx = 0;
    const deps = {
      ensureBridgeStarted: async () => {
        callIdx += 1;
        const mine = callIdx;
        order.push(`start-${mine}`);
        if (mine === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        order.push(`end-${mine}`);
        return null;
      },
    };
    const host = { id: 'host-serial-1' } as unknown as RemoteHost;

    const p1 = ensureRemoteCodexMcpBridge(host, deps);
    const p2 = ensureRemoteCodexMcpBridge(host, deps);
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(['start-1']);
    releaseFirst!();
    await Promise.all([p1, p2]);
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
  });

  it('different hosts run independently', async () => {
    let bridgeCalls = 0;
    const deps = {
      ensureBridgeStarted: async () => {
        bridgeCalls += 1;
        return null;
      },
    };
    const hostA = { id: 'host-serial-a' } as unknown as RemoteHost;
    const hostB = { id: 'host-serial-b' } as unknown as RemoteHost;
    const [ra, rb] = await Promise.all([
      ensureRemoteCodexMcpBridge(hostA, deps),
      ensureRemoteCodexMcpBridge(hostB, deps),
    ]);
    expect(ra.ok).toBe(false);
    expect(rb.ok).toBe(false);
    expect(bridgeCalls).toBe(2);
  });

  it('a failed ensure does not poison the lock for the next one', async () => {
    let bridgeCalls = 0;
    const deps = {
      ensureBridgeStarted: async () => {
        bridgeCalls += 1;
        if (bridgeCalls === 1) throw new Error('bridge exploded');
        return null;
      },
    };
    const host = { id: 'host-serial-fail' } as unknown as RemoteHost;
    const first = await ensureRemoteCodexMcpBridge(host, deps);
    expect(first.ok).toBe(false);
    const second = await ensureRemoteCodexMcpBridge(host, deps);
    expect(second.ok).toBe(false);
    expect(second.reason).toBe('bridge-unavailable');
    expect(bridgeCalls).toBe(2);
  });
});

describe('ensureRemoteCodexMcpBridge live-turn defer', () => {
  const bridgeDeps = {
    ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
  };

  it('writes config but defers daemon restart while a live turn exists on the host', async () => {
    const { host, execCmds } = fakeHost('host-defer-live', '');
    const result = await ensureRemoteCodexMcpBridge(host, {
      ...bridgeDeps,
      hasLiveTurnOnHost: () => true,
    });
    expect(result.ok).toBe(true);
    const joined = execCmds.join('\n');
    expect(joined).toContain('config.toml');
    expect(joined).toContain('base64 -d');
    expect(joined).not.toContain('bootstrap');
  });

  it('writes config and rebootstraps once the host has no live turn', async () => {
    const { host, execCmds } = fakeHost('host-defer-idle', '');
    const result = await ensureRemoteCodexMcpBridge(host, {
      ...bridgeDeps,
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(true);
    const joined = execCmds.join('\n');
    expect(joined).toContain('base64 -d');
    expect(joined).toContain('bootstrap');
    expect(joined).toContain('config.toml.tmp');
    expect(joined).toContain('mv ');
  });

  it('passes the bridge token to daemon bootstrap via stdin, never argv', async () => {
    const execCmds: string[] = [];
    const inputs: string[] = [];
    const host = {
      id: 'host-stdin-token',
      exec: async (cmd: string, opts?: { input?: string }) => {
        execCmds.push(cmd);
        if (opts?.input) inputs.push(opts.input);
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47921,
        close: async () => {},
      }),
    } as unknown as RemoteHost;

    const result = await ensureRemoteCodexMcpBridge(host, {
      ...bridgeDeps,
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(true);
    expect(execCmds.join('\n')).not.toContain('test-persistent-token');
    expect(inputs).toContain('LIZI_MCP_TOKEN=test-persistent-token\n\n');
  });

  it('streams the config payload via stdin, never argv (secrets in user config stay out of ps)', async () => {
    const { host, execCmds, inputs } = fakeHost('host-write-stdin', 'model = "gpt-5.5"\n');
    const result = await ensureRemoteCodexMcpBridge(host, {
      ...bridgeDeps,
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(true);
    const writeCmd = execCmds.find((c) => c.includes('base64 -d'));
    expect(writeCmd).toBeTruthy();
    expect(writeCmd).not.toContain('cindy-remote-mcp');
    expect(writeCmd!.match(/[A-Za-z0-9+/=]{40,}/g)).toBeNull();
    const written = decodeWrittenConfig(inputs);
    expect(written).toContain('[mcp_servers.cindy_orca]');
  });
});

describe('ensureRemoteCodexMcpBridge bootstrap retry', () => {
  it('retries bootstrap on next ensure after a failed bootstrap (config already written)', async () => {
    let bootstrapAttempts = 0;
    let configContent = '';
    const host = {
      id: 'host-bootstrap-retry',
      exec: async (cmd: string, opts?: { input?: string }) => {
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes(`'version'`)) {
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }
        if (cmd.includes('bootstrap')) {
          bootstrapAttempts += 1;
          if (bootstrapAttempts === 1) {
            return { exitCode: 1, stdout: '', stderr: 'timed out' };
          }
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47921,
        close: async () => {},
      }),
    } as unknown as RemoteHost;

    const deps = {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    };
    const first = await ensureRemoteCodexMcpBridge(host, deps);
    expect(first.ok).toBe(false);
    expect(bootstrapAttempts).toBe(1);

    const second = await ensureRemoteCodexMcpBridge(host, deps);
    expect(second.ok).toBe(true);
    expect(bootstrapAttempts).toBe(2);

    const third = await ensureRemoteCodexMcpBridge(host, deps);
    expect(third.ok).toBe(true);
    expect(bootstrapAttempts).toBe(2);
  });
});

describe('ensureRemoteCodexMcpBridge server whitelist', () => {
  it('writes only collab whitelist servers into the remote managed block', async () => {
    const { host, execCmds, inputs } = fakeHost('host-whitelist', '');
    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({
        port: 38080,
        serverNames: ['cindy_orca', 'cindy_memory', 'orca_worker_bridge', 'cindy_ssh'],
        bridgeInstanceId: 'bridge-1',
      }),
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(true);
    const written = decodeWrittenConfig(inputs);
    expect(written).not.toBeNull();
    expect(written).toContain('[mcp_servers.cindy_orca]');
    expect(written).toContain('[mcp_servers.orca_worker_bridge]');
    expect(written).not.toContain('cindy_memory');
    expect(written).not.toContain('cindy_ssh');
  });

  it('adds cindy_memory to the managed block when Maker Memory is globally enabled', async () => {
    const { host, inputs } = fakeHost('host-memory-on', '');
    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({
        port: 38080,
        serverNames: ['cindy_orca', 'cindy_memory', 'orca_worker_bridge', 'cindy_ssh'],
        bridgeInstanceId: 'bridge-1',
      }),
      hasLiveTurnOnHost: () => false,
      isMakerMemoryEnabled: () => true,
    });
    expect(result.ok).toBe(true);
    const written = decodeWrittenConfig(inputs);
    expect(written).not.toBeNull();
    expect(written).toContain('[mcp_servers.cindy_orca]');
    expect(written).toContain('[mcp_servers.cindy_memory]');
    expect(written).not.toContain('cindy_ssh');
  });

  it('keeps cindy_memory injected when collab is disabled but Maker Memory stays on', async () => {
    const { host, inputs } = fakeHost('host-memory-only', '');
    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({
        port: 38080,
        serverNames: ['cindy_orca', 'cindy_memory', 'orca_worker_bridge'],
        bridgeInstanceId: 'bridge-1',
      }),
      hasLiveTurnOnHost: () => false,
      isCollabEnabled: () => false,
      isMakerMemoryEnabled: () => true,
    });
    expect(result.ok).toBe(true);
    const written = decodeWrittenConfig(inputs);
    expect(written).not.toBeNull();
    expect(written).toContain('[mcp_servers.cindy_memory]');
    expect(written).not.toContain('[mcp_servers.cindy_orca]');
    expect(written).not.toContain('[mcp_servers.orca_worker_bridge]');
  });

  it('is a no-op success when the bridge exposes no whitelist server and nothing was ever injected', async () => {
    const { host, execCmds } = fakeHost('host-no-whitelist', '');
    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_memory'], bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(true);
    const joined = execCmds.join('\n');
    expect(joined).not.toContain('base64 -d');
    expect(joined).not.toContain('bootstrap');
  });

  it('clears a stale managed block and rebootstraps when collab gets disabled after a prior injection', async () => {
    const stale = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-old' });
    const existing = `model = "gpt-5.5"\n\n${stale}\n`;
    const { host, execCmds, inputs } = fakeHost('host-cleanup', existing);
    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_memory'], bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(true);
    const joined = execCmds.join('\n');
    expect(joined).toContain('base64 -d');
    expect(joined).toContain('bootstrap');
    const written = decodeWrittenConfig(inputs);
    expect(written).not.toBeNull();
    expect(written).not.toContain('cindy-remote-mcp');
    expect(written).toContain('model = "gpt-5.5"');
  });

  it('rebootstraps when the bridge instance is recreated with the same token and port', async () => {
    const { host: host1, inputs: inputs1 } = fakeHost('host-regen', '');
    const deps = (instanceId: string) => ({
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: instanceId }),
      hasLiveTurnOnHost: () => false,
    });
    const first = await ensureRemoteCodexMcpBridge(host1, deps('bridge-1'));
    expect(first.ok).toBe(true);
    const writtenFirst = decodeWrittenConfig(inputs1);
    expect(writtenFirst).toContain('# cindy-token-fingerprint:');

    const { host: host2, execCmds: execCmds2, inputs: inputs2 } = fakeHost('host-regen', writtenFirst ?? '');
    const second = await ensureRemoteCodexMcpBridge(host2, deps('bridge-2'));
    expect(second.ok).toBe(true);
    const joined2 = execCmds2.join('\n');
    expect(joined2).toContain('base64 -d');
    expect(joined2).toContain('bootstrap');
    const { host: host3, execCmds: execCmds3 } = fakeHost('host-regen', decodeWrittenConfig(inputs2) ?? '');
    const third = await ensureRemoteCodexMcpBridge(host3, deps('bridge-2'));
    expect(third.ok).toBe(true);
    const joined3 = execCmds3.join('\n');
    expect(joined3).not.toContain('base64 -d');
    expect(joined3).not.toContain('bootstrap');
  });
});

describe('ensureRemoteCodexMcpBridge drift self-heal (appliedFingerprint)', () => {

  it('preserves the alias port but clears endpoint-specific MCP state', async () => {
    const { host } = fakeHost('host-endpoint-change', '');
    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({
        port: 38080,
        serverNames: SERVERS,
        bridgeInstanceId: 'bridge-endpoint-change',
      }),
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(true);
    expect(prefsOf('host-endpoint-change')).toMatchObject({
      remotePort: 47921,
      appliedFingerprint: expect.any(String),
      bridgeLocalPort: 38080,
    });

    await invalidateRemoteCodexMcpEndpointState('host-endpoint-change');

    expect(prefsOf('host-endpoint-change')).toEqual({ remotePort: 47921 });
  });

  it('bootstraps on the next ensure once the live turn settles (deferred drift stays persistent)', async () => {
    let configContent = '';
    const execCmds: string[] = [];
    const host = {
      id: 'host-defer-heal',
      exec: async (cmd: string, opts?: { input?: string }) => {
        execCmds.push(cmd);
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47923,
        close: async () => {},
      }),
    } as unknown as RemoteHost;
    const deps = (live: boolean) => ({
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => live,
    });

    const first = await ensureRemoteCodexMcpBridge(host, deps(true));
    expect(first.ok).toBe(true);
    expect(execCmds.join('\n')).not.toContain('bootstrap');
    expect(prefsOf('host-defer-heal')?.appliedFingerprint).toBeUndefined();

    const second = await ensureRemoteCodexMcpBridge(host, deps(false));
    expect(second.ok).toBe(true);
    expect(execCmds.join('\n')).toContain('bootstrap');
    expect(prefsOf('host-defer-heal')?.appliedFingerprint).toBeTruthy();
  });

  it('retries bootstrap after an app restart even when config is unchanged (Greptile P1)', async () => {
    let bootstrapAttempts = 0;
    let configContent = '';
    const makeHost = () =>
      ({
        id: 'host-restart-heal',
        exec: async (cmd: string, opts?: { input?: string }) => {
          if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
            return { exitCode: 0, stdout: configContent, stderr: '' };
          }
          if (cmd.includes('bootstrap')) {
            bootstrapAttempts += 1;
            if (bootstrapAttempts === 1) {
              return { exitCode: 1, stdout: '', stderr: 'timed out' };
            }
            return { exitCode: 0, stdout: 'ok', stderr: '' };
          }
          if (cmd.includes('base64 -d')) {
            const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
            if (written !== null) configContent = written;
          }
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        },
        ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
          remotePort: spec.preferredRemotePort ?? 47924,
          close: async () => {},
        }),
      }) as unknown as RemoteHost;
    const deps = {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    };

    const first = await ensureRemoteCodexMcpBridge(makeHost(), deps);
    expect(first.ok).toBe(false);
    expect(bootstrapAttempts).toBe(1);

    vi.resetModules();
    const fresh = await import('../codex-remote-mcp.js');
    const second = await fresh.ensureRemoteCodexMcpBridge(makeHost(), deps);
    expect(second.ok).toBe(true);
    expect(bootstrapAttempts).toBe(2);
  });

  it('clears appliedFingerprint after the cleanup-path bootstrap so later ensures stay quiet', async () => {
    const stale = renderManagedMcpBlock({ remotePort: 47925, serverNames: SERVERS, tokenFingerprint: 'fp-old' });
    const { host, execCmds } = fakeHost('host-cleanup-quiet', `model = "gpt-5.5"\n\n${stale}\n`);
    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_memory'], bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(true);
    expect(execCmds.join('\n')).toContain('bootstrap');
    expect(prefsOf('host-cleanup-quiet')?.appliedFingerprint).toBeUndefined();

    const execCmds2: string[] = [];
    const host2 = {
      id: 'host-cleanup-quiet',
      exec: async (cmd: string) => {
        execCmds2.push(cmd);
        return { exitCode: 0, stdout: 'model = "gpt-5.5"\n', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47925,
        close: async () => {},
      }),
    } as unknown as RemoteHost;
    const second = await ensureRemoteCodexMcpBridge(host2, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_memory'], bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    expect(second.ok).toBe(true);
    expect(execCmds2.join('\n')).not.toContain('bootstrap');
  });
});

describe('daemon restarted outside MCP bootstrap', () => {
  it('re-bootstraps with the MCP token after killRemoteCodexDaemon', async () => {
    let configContent = '';
    const execCmds: string[] = [];
    const inputs: string[] = [];
    const host = {
      id: 'host-killed-daemon',
      exec: async (cmd: string, opts?: { input?: string }) => {
        execCmds.push(cmd);
        if (opts?.input) inputs.push(opts.input);
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47926,
        close: async () => {},
      }),
    } as unknown as RemoteHost;
    const deps = {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    };

    expect((await ensureRemoteCodexMcpBridge(host, deps)).daemonRebootstrapped).toBe(true);
    expect((await ensureRemoteCodexMcpBridge(host, deps)).daemonRebootstrapped).toBe(false);

    expect(await killRemoteCodexDaemon(host)).toEqual({ ok: true });
    const driftOpts = { collabEnabled: true, makerMemoryEnabled: false, bridgeInstanceId: 'bridge-1' };
    expect(hasPendingRemoteMcpDrift('host-killed-daemon', { ...driftOpts, token: 'test-persistent-token' })).toBe(true);
    expect(hasPendingRemoteMcpDrift('host-killed-daemon', { ...driftOpts, token: null })).toBe(true);

    inputs.length = 0;
    const healed = await ensureRemoteCodexMcpBridge(host, deps);
    expect(healed.daemonRebootstrapped).toBe(true);
    expect(inputs.some((input) => input.includes('LIZI_MCP_TOKEN=test-persistent-token'))).toBe(true);
    expect(prefsOf('host-killed-daemon')?.appliedFingerprint).toBeTruthy();
  });

  it('does not write back the fingerprint when the daemon is killed during bootstrap', async () => {
    let killedDuringBootstrap = false;
    const host = {
      id: 'host-kill-race',
      exec: async (cmd: string) => {
        if (cmd.includes('bootstrap') && !killedDuringBootstrap) {
          killedDuringBootstrap = true;
          await killRemoteCodexDaemon(host);
        }
        return { exitCode: 0, stdout: cmd.includes('config.toml') ? '' : 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47927,
        close: async () => {},
      }),
    } as unknown as RemoteHost;
    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(true);
    expect(killedDuringBootstrap).toBe(true);
    expect(hasPendingRemoteMcpDrift('host-kill-race', {
      collabEnabled: true,
      makerMemoryEnabled: false,
      token: 'test-persistent-token',
      bridgeInstanceId: 'bridge-1',
    })).toBe(true);
  });

  it('invalidates an ensure that completes while the kill script is still running', async () => {
    let killing = false;
    let ensureDuringKill: Promise<unknown> | null = null;
    const deps = {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    };
    const host = {
      id: 'host-kill-overlap',
      exec: async (cmd: string) => {
        if (cmd.includes('pkill') && !killing) {
          killing = true;
          ensureDuringKill = ensureRemoteCodexMcpBridge(host, deps);
          await ensureDuringKill;
        }
        return { exitCode: 0, stdout: cmd.includes('config.toml') ? '' : 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47928,
        close: async () => {},
      }),
    } as unknown as RemoteHost;
    expect((await ensureRemoteCodexMcpBridge(host, deps)).ok).toBe(true);
    expect(await killRemoteCodexDaemon(host)).toEqual({ ok: true });
    expect(ensureDuringKill).not.toBeNull();
    expect(hasPendingRemoteMcpDrift('host-kill-overlap', {
      collabEnabled: true,
      makerMemoryEnabled: false,
      token: 'test-persistent-token',
      bridgeInstanceId: 'bridge-1',
    })).toBe(true);
  });
});

describe('daemon kill recovery failure and lifecycle boundaries (#8781)', () => {
  function lifecycleHost(id: string) {
    const state = { config: 'model = "gpt-5.5"\n', tokenPresent: false, bootstraps: 0 };
    const host = {
      id,
      exec: async (_cmd: string, opts?: { label?: string; input?: string }) => {
        if (opts?.label === 'read codex config.toml') return { exitCode: 0, stdout: state.config, stderr: '' };
        if (opts?.label === 'write codex config.toml') state.config = Buffer.from(opts.input!.trim(), 'base64').toString('utf8');
        if (opts?.label === 'codex-daemon-bootstrap') {
          state.bootstraps++;
          state.tokenPresent = Boolean(opts.input?.includes('LIZI_MCP_TOKEN=test-persistent-token'));
        }
        if (opts?.label === 'kill-codex-daemon') state.tokenPresent = false;
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47921,
        close: async () => {},
      }),
    } as unknown as RemoteHost;
    const deps = {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    };
    return { host, state, deps };
  }

  it('defers recovery during a live turn and restores the token when idle', async () => {
    const { host, state, deps } = lifecycleHost('host-kill-live-turn');
    expect((await ensureRemoteCodexMcpBridge(host, deps)).ok).toBe(true);
    expect(state.tokenPresent).toBe(true);
    const before = state.bootstraps;
    await killRemoteCodexDaemon(host);
    const deferred = await ensureRemoteCodexMcpBridge(host, { ...deps, hasLiveTurnOnHost: () => true });
    expect(deferred).toEqual({ ok: true, daemonRebootstrapped: false });
    expect(state.bootstraps).toBe(before);
    expect(state.tokenPresent).toBe(false);
    expect((await ensureRemoteCodexMcpBridge(host, deps)).daemonRebootstrapped).toBe(true);
    expect(state.tokenPresent).toBe(true);
    expect((await ensureRemoteCodexMcpBridge(host, deps)).daemonRebootstrapped).toBe(false);
  });

  it('retains cleanup evidence after kill when the token becomes unavailable', async () => {
    const { host, state, deps } = lifecycleHost('host-kill-token-lost');
    expect((await ensureRemoteCodexMcpBridge(host, deps)).ok).toBe(true);
    await killRemoteCodexDaemon(host);
    vi.mocked(getRemoteMcpBridgeToken).mockReturnValue(null);
    try {
      expect(hasPendingRemoteMcpDrift(host.id, { collabEnabled: true, makerMemoryEnabled: false, token: null, bridgeInstanceId: 'bridge-1' })).toBe(true);
      expect((await ensureRemoteCodexMcpBridge(host, deps)).daemonRebootstrapped).toBe(true);
      expect(state.config).not.toContain('cindy-remote-mcp');
      expect(state.config).toContain('model = "gpt-5.5"');
      expect(state.tokenPresent).toBe(false);
      expect(prefsOf(host.id)?.appliedFingerprint).toBeUndefined();
    } finally {
      vi.mocked(getRemoteMcpBridgeToken).mockReturnValue('test-persistent-token');
    }
  });

  it.each(['warm', 'cold'] as const)('persists daemon invalidation without synchronous Main I/O (%s)', async (cache) => {
    const { host, deps } = lifecycleHost(`host-kill-async-io-${cache}`);
    expect((await ensureRemoteCodexMcpBridge(host, deps)).ok).toBe(true);
    let kill = killRemoteCodexDaemon;
    if (cache === 'cold') {
      // reset-modules: cold app restart must invalidate persisted state without synchronous reads.
      vi.resetModules();
      kill = (await import('../agent-proxy.js')).killRemoteCodexDaemon;
    }
    const syncIo = ['existsSync', 'readFileSync', 'mkdirSync', 'writeFileSync', 'renameSync'] as const;
    const spies = syncIo.map((name) => vi.spyOn(fs, name).mockImplementation(() => {
      throw new Error('synchronous Main I/O forbidden');
    }));
    try {
      expect(await kill(host)).toEqual({ ok: true });
      expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([]);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
    expect(prefsOf(host.id)?.appliedFingerprint).toBe('daemon-env-invalidated');
  });

  it('keeps invalidation immediate and serializes a slow write before host removal', async () => {
    const { host, state, deps } = lifecycleHost('host-kill-slow-write');
    const other = lifecycleHost('host-remove-during-write');
    expect((await ensureRemoteCodexMcpBridge(host, deps)).ok).toBe(true);
    expect((await ensureRemoteCodexMcpBridge(other.host, other.deps)).ok).toBe(true);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const writeFile = fs.promises.writeFile.bind(fs.promises);
    const slowWrite = vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return writeFile(...args);
    });
    let kill: Promise<unknown> | undefined;
    let removal: Promise<void> | undefined;
    try {
      kill = killRemoteCodexDaemon(host);
      expect(hasPendingRemoteMcpDrift(host.id, { collabEnabled: true, makerMemoryEnabled: false, token: 'test-persistent-token', bridgeInstanceId: 'bridge-1' })).toBe(true);
      await started;
      removal = removeRemoteMcpForwardPref(other.host.id);
      expect(state.tokenPresent).toBe(true);
      release();
      expect(await kill).toEqual({ ok: true });
      await removal;
      expect(prefsOf(other.host.id)).toBeNull();
      expect(prefsOf(host.id)?.appliedFingerprint).toBe('daemon-env-invalidated');
      expect(state.tokenPresent).toBe(false);
    } finally {
      release();
      await Promise.allSettled([kill, removal]);
      slowWrite.mockRestore();
    }
    expect((await ensureRemoteCodexMcpBridge(host, deps)).daemonRebootstrapped).toBe(true);
  });

  it.each(['success', 'exit-error', 'exec-error'] as const)(
    'preserves in-memory drift and the kill result if persistence fails (%s)', async (outcome) => {
      const { host, state, deps } = lifecycleHost(`host-kill-io-${outcome}`);
      expect((await ensureRemoteCodexMcpBridge(host, deps)).ok).toBe(true);
      const fingerprint = prefsOf(host.id)?.appliedFingerprint;
      const exec = host.exec.bind(host);
      host.exec = async (cmd, opts) => {
        if (opts?.label === 'kill-codex-daemon' && outcome !== 'success') {
          if (outcome === 'exec-error') throw new Error('synthetic exec failure');
          return { exitCode: 2, signal: null, stdout: '', stderr: 'synthetic kill failure' };
        }
        return exec(cmd, opts);
      };
      const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('synthetic EACCES'));
      try {
        const result = await killRemoteCodexDaemon(host);
        expect(result).toEqual(outcome === 'success'
          ? { ok: true }
          : { ok: false, reason: 'pkill_failed', detail: outcome === 'exec-error' ? 'synthetic exec failure' : 'synthetic kill failure' });
        expect(prefsOf(host.id)?.appliedFingerprint).toBe(fingerprint);
        expect(hasPendingRemoteMcpDrift(host.id, { collabEnabled: true, makerMemoryEnabled: false, token: 'test-persistent-token', bridgeInstanceId: 'bridge-1' })).toBe(true);
      } finally {
        rename.mockRestore();
      }
      expect((await ensureRemoteCodexMcpBridge(host, deps)).daemonRebootstrapped).toBe(true);
      expect(state.tokenPresent).toBe(true);
      expect((await ensureRemoteCodexMcpBridge(host, deps)).daemonRebootstrapped).toBe(false);
    },
  );
});

describe('daemon bootstrap env parity (codex-connector R18 P1)', () => {
  it('sources the agent-proxy env marker in the MCP bootstrap wrapper', async () => {
    const { host, execCmds } = fakeHost('host-proxy-env-parity', '');
    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(true);
    const bootstrapCmd = execCmds.find((c) => c.includes('bootstrap'));
    expect(bootstrapCmd).toBeTruthy();
    expect(bootstrapCmd).toContain('agent-proxy.env');
  });
});

describe('codex-connector R19 regressions', () => {
  it('retries bootstrap after a port rebind + failed bootstrap (applied fingerprint tracks remotePort)', async () => {
    let port = 47921;
    let bootstrapAttempts = 0;
    let configContent = '';
    const host = {
      id: 'host-port-drift',
      exec: async (cmd: string, opts?: { input?: string }) => {
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes('bootstrap')) {
          bootstrapAttempts += 1;
          if (bootstrapAttempts === 2) {
            return { exitCode: 1, stdout: '', stderr: 'timed out' };
          }
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async () => ({ remotePort: port, close: async () => {} }),
    } as unknown as RemoteHost;
    const deps = {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    };

    expect((await ensureRemoteCodexMcpBridge(host, deps)).ok).toBe(true);
    expect(bootstrapAttempts).toBe(1);

    port = 47930;
    expect((await ensureRemoteCodexMcpBridge(host, deps)).ok).toBe(false);
    expect(bootstrapAttempts).toBe(2);

    expect((await ensureRemoteCodexMcpBridge(host, deps)).ok).toBe(true);
    expect(bootstrapAttempts).toBe(3);
  });

  it('closes the stale forward when the bridge local port changes (R19 P2)', async () => {
    const closeCalls: Array<{ addr: string; port: number }> = [];
    let configContent = '';
    const host = {
      id: 'host-stale-forward',
      exec: async (cmd: string, opts?: { input?: string }) => {
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47921,
        close: async () => {},
      }),
      closeRemoteForward: async (addr: string, port: number) => {
        closeCalls.push({ addr, port });
      },
    } as unknown as RemoteHost;
    const deps = (bridgePort: number, instanceId: string) => ({
      ensureBridgeStarted: async () => ({ port: bridgePort, serverNames: SERVERS, bridgeInstanceId: instanceId }),
      hasLiveTurnOnHost: () => false,
    });

    await ensureRemoteCodexMcpBridge(host, deps(38080, 'bridge-1'));
    expect(closeCalls).toHaveLength(0);

    await ensureRemoteCodexMcpBridge(host, deps(38081, 'bridge-2'));
    expect(closeCalls).toEqual([{ addr: '127.0.0.1', port: 38080 }]);

    await ensureRemoteCodexMcpBridge(host, deps(38081, 'bridge-2'));
    expect(closeCalls).toHaveLength(1);
  });

  it('cleans the stale managed block when the token is lost after a prior injection (R19 P2)', async () => {
    const stale = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-old' });
    let configContent = `model = "gpt-5.5"\n\n${stale}\n`;
    const execCmds: string[] = [];
    const host = {
      id: 'host-token-lost',
      exec: async (cmd: string, opts?: { input?: string }) => {
        execCmds.push(cmd);
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47921,
        close: async () => {},
      }),
    } as unknown as RemoteHost;
    const deps = {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    };

    expect((await ensureRemoteCodexMcpBridge(host, deps)).ok).toBe(true);
    expect(prefsOf('host-token-lost')?.appliedFingerprint).toBeTruthy();

    const tokenMock = vi.mocked(getRemoteMcpBridgeToken);
    tokenMock.mockReturnValueOnce(null);
    const result = await ensureRemoteCodexMcpBridge(host, deps);
    expect(result.ok).toBe(true);
    const joined = execCmds.join('\n');
    expect(joined).toContain('bootstrap');
    expect(configContent).not.toContain('cindy-remote-mcp');
    expect(prefsOf('host-token-lost')?.appliedFingerprint).toBeUndefined();
  });

  it('returns token-unavailable without cleanup when the host was never injected', async () => {
    const tokenMock = vi.mocked(getRemoteMcpBridgeToken);
    tokenMock.mockReturnValueOnce(null);
    const { host, execCmds } = fakeHost('host-token-never', '');
    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('token-unavailable');
    expect(execCmds.join('\n')).not.toContain('bootstrap');
  });
});

describe('codex-connector R20 regressions', () => {
  it('cleanup path does not arm a forward, releases the stale one, and survives forward rejection (R20 P2)', async () => {
    const stale = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-old' });
    let configContent = `model = "gpt-5.5"\n\n${stale}\n`;
    const execCmds: string[] = [];
    const closeCalls: Array<{ addr: string; port: number }> = [];
    const host = {
      id: 'host-cleanup-noforward',
      exec: async (cmd: string, opts?: { input?: string }) => {
        execCmds.push(cmd);
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async () => {
        throw new Error('forwardIn rejected: administratively prohibited');
      },
      closeRemoteForward: async (addr: string, port: number) => {
        closeCalls.push({ addr, port });
      },
    } as unknown as RemoteHost;
    const deps = {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_memory'], bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    };

    const hostForInject = {
      id: 'host-cleanup-noforward',
      exec: async (cmd: string, opts?: { input?: string }) => {
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47921,
        close: async () => {},
      }),
    } as unknown as RemoteHost;
    expect((await ensureRemoteCodexMcpBridge(hostForInject, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    })).ok).toBe(true);
    expect(prefsOf('host-cleanup-noforward')?.bridgeLocalPort).toBe(38080);

    const result = await ensureRemoteCodexMcpBridge(host, deps);
    expect(result.ok).toBe(true);
    expect(execCmds.join('\n')).toContain('bootstrap');
    expect(configContent).not.toContain('cindy-remote-mcp');
    expect(closeCalls).toEqual([{ addr: '127.0.0.1', port: 38080 }]);
    expect(prefsOf('host-cleanup-noforward')?.bridgeLocalPort).toBeUndefined();
  });

  it('writes the remote config with umask 077 (R20 P2: secrets stay unreadable to other local users)', async () => {
    const { host, execCmds } = fakeHost('host-config-umask', '');
    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(true);
    const writeCmd = execCmds.find((c) => c.includes('base64 -d'));
    expect(writeCmd).toBeTruthy();
    expect(writeCmd).toContain('umask 077');
  });

  it('strips the managed block and rebootstraps when collab is globally disabled (R20 P2)', async () => {
    const stale = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-old' });
    let configContent = `model = "gpt-5.5"\n\n${stale}\n`;
    const execCmds: string[] = [];
    const host = {
      id: 'host-collab-gate',
      exec: async (cmd: string, opts?: { input?: string }) => {
        execCmds.push(cmd);
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47921,
        close: async () => {},
      }),
      closeRemoteForward: async () => {},
    } as unknown as RemoteHost;

    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
      isCollabEnabled: () => false,
    });
    expect(result.ok).toBe(true);
    expect(execCmds.join('\n')).toContain('bootstrap');
    expect(configContent).not.toContain('cindy-remote-mcp');
    expect(configContent).toContain('model = "gpt-5.5"');
  });
});

describe('codex-connector R21 regressions', () => {
  it('does not release the forward while a live turn defers cleanup; releases after the turn settles (R21 P2)', async () => {
    const stale = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-old' });
    let configContent = `model = "gpt-5.5"\n\n${stale}\n`;
    const closeCalls: Array<{ addr: string; port: number }> = [];
    const host = {
      id: 'host-defer-norelease',
      exec: async (cmd: string, opts?: { input?: string }) => {
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47921,
        close: async () => {},
      }),
      closeRemoteForward: async (addr: string, port: number) => {
        closeCalls.push({ addr, port });
      },
    } as unknown as RemoteHost;
    const deps = (live: boolean) => ({
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_memory'], bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => live,
    });

    const hostForInject = {
      ...host,
      exec: async (cmd: string, opts?: { input?: string }) => {
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    } as unknown as RemoteHost;
    expect((await ensureRemoteCodexMcpBridge(hostForInject, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    })).ok).toBe(true);

    const first = await ensureRemoteCodexMcpBridge(host, deps(true));
    expect(first.ok).toBe(true);
    expect(closeCalls).toHaveLength(0);

    const second = await ensureRemoteCodexMcpBridge(host, deps(false));
    expect(second.ok).toBe(true);
    expect(closeCalls).toEqual([{ addr: '127.0.0.1', port: 38080 }]);
  });

  it('stripRemoteCodexMcpConfig strips the block, clears env, and skips entirely during a live turn (R21 P1)', async () => {
    const stale = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-old' });
    let configContent = `model = "gpt-5.5"\n\n${stale}\n`;
    const execCmds: string[] = [];
    const host = {
      id: 'host-strip-shutdown',
      exec: async (cmd: string, opts?: { input?: string }) => {
        execCmds.push(cmd);
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47921,
        close: async () => {},
      }),
      closeRemoteForward: async () => {},
    } as unknown as RemoteHost;

    expect((await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    })).ok).toBe(true);
    expect(prefsOf('host-strip-shutdown')?.appliedFingerprint).toBeTruthy();
    execCmds.length = 0;

    const liveStrip = await stripRemoteCodexMcpConfig(host, { hasLiveTurnOnHost: () => true });
    expect(liveStrip.daemonRebootstrapped).toBe(false);
    expect(execCmds.join('\n')).not.toContain('base64 -d');
    expect(execCmds.join('\n')).not.toContain('bootstrap');

    const idleStrip = await stripRemoteCodexMcpConfig(host, { hasLiveTurnOnHost: () => false });
    expect(idleStrip.daemonRebootstrapped).toBe(true);
    const joined = execCmds.join('\n');
    expect(joined).toContain('base64 -d');
    expect(joined).toContain('bootstrap');
    expect(configContent).not.toContain('cindy-remote-mcp');
    expect(configContent).toContain('model = "gpt-5.5"');
    expect(prefsOf('host-strip-shutdown')?.appliedFingerprint).toBeUndefined();
  });
});

describe('hasPendingRemoteMcpDrift (R23 P1 lightweight live-send gate)', () => {
  const base = { collabEnabled: true, makerMemoryEnabled: false, token: 'tok', bridgeInstanceId: 'bridge-1' };

  it('is true when the host was never injected (no applied fingerprint)', () => {
    expect(hasPendingRemoteMcpDrift('host-drift-new', base)).toBe(true);
  });

  it('is false once the applied fingerprint matches the full desired state', async () => {
    const { host } = fakeHost('host-drift-match', '');
    await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    expect(hasPendingRemoteMcpDrift('host-drift-match', {
      collabEnabled: true,
      makerMemoryEnabled: false,
      token: 'test-persistent-token',
      bridgeInstanceId: 'bridge-1',
    })).toBe(false);
    expect(hasPendingRemoteMcpDrift('host-drift-match', {
      collabEnabled: true,
      makerMemoryEnabled: false,
      token: 'test-persistent-token',
      bridgeInstanceId: 'bridge-2',
    })).toBe(true);
  });

  it('is true after a bridge shutdown strip (applied cleared) when collab stays enabled', async () => {
    const { host } = fakeHost('host-drift-strip', '');
    await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    await stripRemoteCodexMcpConfig(host, { hasLiveTurnOnHost: () => false });
    expect(hasPendingRemoteMcpDrift('host-drift-strip', {
      collabEnabled: true,
      makerMemoryEnabled: false,
      token: 'test-persistent-token',
      bridgeInstanceId: null,
    })).toBe(true);
  });

  it('follows cleanup semantics when both gates are off or token is missing', async () => {
    const { host } = fakeHost('host-drift-collab-off', '');
    await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    expect(hasPendingRemoteMcpDrift('host-drift-collab-off', { ...base, collabEnabled: false })).toBe(true);
    expect(hasPendingRemoteMcpDrift('host-drift-collab-off', { ...base, token: null })).toBe(true);
    await stripRemoteCodexMcpConfig(host, { hasLiveTurnOnHost: () => false });
    expect(hasPendingRemoteMcpDrift('host-drift-collab-off', { ...base, collabEnabled: false })).toBe(false);
  });

  it('treats a Maker Memory toggle as drift (server set is part of the desired state)', async () => {
    const { host } = fakeHost('host-drift-memory', '');
    await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    const opts = {
      collabEnabled: true,
      token: 'test-persistent-token',
      bridgeInstanceId: 'bridge-1',
    };
    expect(hasPendingRemoteMcpDrift('host-drift-memory', { ...opts, makerMemoryEnabled: false })).toBe(false);
    expect(hasPendingRemoteMcpDrift('host-drift-memory', { ...opts, makerMemoryEnabled: true })).toBe(true);
  });
});

describe('codex-connector R24 regressions', () => {
  it('readConfigCmd only suppresses the missing-file case and propagates other read failures (R24 P2)', async () => {
    const { host, execCmds } = fakeHost('host-read-perm-fail', '');
    (host as { exec: (cmd: string, opts?: { input?: string }) => Promise<{ exitCode: number; stdout: string; stderr: string }> }).exec =
      async (cmd: string) => {
        execCmds.push(cmd);
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 1, stdout: '', stderr: 'cat: config.toml: Permission denied' };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      };

    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('read remote config.toml failed');
    expect(execCmds.join('\n')).not.toContain('base64 -d');

    const readCmd = execCmds.find((c) => c.includes('cat "$CODEX_HOME/config.toml"'));
    expect(readCmd).toContain('[ -f "$CODEX_HOME/config.toml" ]');
    expect(readCmd).not.toContain('|| true');
  });
});

describe('codex-connector R27 regressions', () => {
  it('runs cleanup-only strip when the bridge is unavailable but the host was previously injected (R27 P2)', async () => {
    const stale = renderManagedMcpBlock({ remotePort: 47921, serverNames: SERVERS, tokenFingerprint: 'fp-old' });
    let configContent = `model = "gpt-5.5"\n\n${stale}\n`;
    const execCmds: string[] = [];
    const host = {
      id: 'host-bridge-down-cleanup',
      exec: async (cmd: string, opts?: { input?: string }) => {
        execCmds.push(cmd);
        if (cmd.includes('cat "$CODEX_HOME/config.toml"')) {
          return { exitCode: 0, stdout: configContent, stderr: '' };
        }
        if (cmd.includes('base64 -d')) {
          const written = decodeWrittenConfig(opts?.input ? [opts.input] : []);
          if (written !== null) configContent = written;
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      ensureRemoteForward: async (spec: { localHost: string; localPort: number; preferredRemotePort?: number }) => ({
        remotePort: spec.preferredRemotePort ?? 47921,
        close: async () => {},
      }),
      closeRemoteForward: async () => {},
    } as unknown as RemoteHost;

    expect((await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: SERVERS, bridgeInstanceId: 'bridge-1' }),
      hasLiveTurnOnHost: () => false,
    })).ok).toBe(true);
    expect(prefsOf('host-bridge-down-cleanup')?.appliedFingerprint).toBeTruthy();
    execCmds.length = 0;

    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => null,
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(true);
    expect(result.daemonRebootstrapped).toBe(true);
    const joined = execCmds.join('\n');
    expect(joined).toContain('base64 -d');
    expect(joined).toContain('bootstrap');
    expect(configContent).not.toContain('cindy-remote-mcp');
    expect(prefsOf('host-bridge-down-cleanup')?.appliedFingerprint).toBeUndefined();
  });

  it('still returns bridge-unavailable when the bridge is down and there is nothing to clean', async () => {
    const { host, execCmds } = fakeHost('host-bridge-down-virgin', '');
    const result = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => null,
      hasLiveTurnOnHost: () => false,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('bridge-unavailable');
    expect(execCmds.join('\n')).not.toContain('bootstrap');
  });
});


describe('remote helper transport', () => {
  const helperConfigOpts = {
    bridgeInstanceId: 'helper-bridge', serverNames: ['cindy_helper'],
    collabEnabled: false, makerMemoryEnabled: false,
  };

  it('keeps the shared helper disabled and enables a bound ordinary thread with collab and memory off', async () => {
    const { host, inputs } = fakeHost('host-helper-only', '');
    const ensured = await ensureRemoteCodexMcpBridge(host, {
      ensureBridgeStarted: async () => ({ port: 38991, serverNames: ['cindy_helper'], bridgeInstanceId: 'helper-bridge' }),
      isCollabEnabled: () => false, isMakerMemoryEnabled: () => false,
    });
    expect(ensured.ok).toBe(true);
    expect(decodeWrittenConfig(inputs)).toContain('[mcp_servers.cindy_helper]');
    expect(decodeWrittenConfig(inputs)).toContain('enabled = false');
    const config = buildRemoteCodexSessionMcpConfig(host.id, 'bot-instance', helperConfigOpts);
    expect(config).toMatchObject({
      'mcp_servers.cindy_helper.url': 'http://127.0.0.1:47921/mcp/cindy_helper?instance=bot-instance',
      'mcp_servers.cindy_helper.bearer_token_env_var': 'LIZI_MCP_TOKEN',
      'mcp_servers.cindy_helper.enabled': true,
    });
    expect(buildRemoteCodexSessionMcpConfig(host.id, '', helperConfigOpts)).toEqual({});
    expect(buildRemoteCodexSessionMcpConfig(host.id, 'bot-instance', {
      ...helperConfigOpts, vendorOptions: { __cindyDisabledBuiltinPluginIds: ['xdt_helper'] },
    })['mcp_servers.cindy_helper.enabled']).toBe(false);
    expect(buildRemoteCodexSessionMcpConfig('missing-host', 'bot-instance', helperConfigOpts)).toEqual({});
    expect(buildRemoteCodexSessionMcpConfig(host.id, 'bot-instance', { ...helperConfigOpts, serverNames: [] })).toEqual({});
    expect(hasPendingRemoteMcpDrift(host.id, {
      collabEnabled: false, makerMemoryEnabled: false, botHelperAvailable: true,
      token: 'test-persistent-token', bridgeInstanceId: 'helper-bridge',
    })).toBe(false);
  });

  it.each(['first-injection', 'helper-added', 'token', 'bridge'] as const)(
    'withholds the helper during deferred %s and exposes it after bootstrap', async (drift) => {
      const { host, execCmds } = fakeHost(`host-helper-deferred-${drift}`, '');
      const bridge = { port: 38991, serverNames: [...SERVERS, 'cindy_helper'], bridgeInstanceId: 'helper-bridge' };
      const opts = () => ({ ...bridge, collabEnabled: true, makerMemoryEnabled: false });
      const deps = (live: boolean) => ({
        ensureBridgeStarted: async () => bridge,
        hasLiveTurnOnHost: () => live,
      });
      try {
        if (drift !== 'first-injection') {
          if (drift === 'helper-added') bridge.serverNames = [...SERVERS];
          expect((await ensureRemoteCodexMcpBridge(host, deps(false))).ok).toBe(true);
        }
        bridge.serverNames = [...SERVERS, 'cindy_helper'];
        if (drift === 'token') vi.mocked(getRemoteMcpBridgeToken).mockReturnValue('test-rotated-token');
        if (drift === 'bridge') bridge.bridgeInstanceId = 'helper-bridge-next';
        expect(buildRemoteCodexSessionMcpConfig(host.id, 'bot-instance', opts())).toEqual({});
        execCmds.length = 0;
        expect(await ensureRemoteCodexMcpBridge(host, deps(true)))
          .toMatchObject({ ok: true, daemonRebootstrapped: false });
        expect(execCmds.join('\n')).not.toContain('bootstrap');
        expect(buildRemoteCodexSessionMcpConfig(host.id, 'bot-instance', opts())).toEqual({});

        expect(await ensureRemoteCodexMcpBridge(host, deps(false)))
          .toMatchObject({ ok: true, daemonRebootstrapped: true });
        expect(buildRemoteCodexSessionMcpConfig(host.id, 'bot-instance', opts()))
          .toHaveProperty('mcp_servers.cindy_helper.url', 'http://127.0.0.1:47921/mcp/cindy_helper?instance=bot-instance');
      } finally {
        vi.mocked(getRemoteMcpBridgeToken).mockReturnValue('test-persistent-token');
      }
    },
  );
});

describe('remote App transports', () => {
  it('renders custom App transports disabled without depending on the current registry', () => {
    const block = parseToml(renderManagedMcpBlock({
      remotePort: 47921, serverNames: ['example'], tokenFingerprint: 'test-fingerprint',
    })) as { mcp_servers: Record<string, { enabled?: boolean }> };
    expect(block.mcp_servers.example.enabled).toBe(false);
  });
  it.each([false, true])('disables process-wide discovery and binds ordinary/Bot threads with helper=%s', async (helper) => {
    registerAppServer('example', () => ({ id: 'example', url: 'https://example.invalid/mcp', transport: 'http' }));
    try {
      const { host, inputs } = fakeHost(`host-app-${helper}`, '');
      const serverNames = ['example', ...(helper ? ['cindy_helper'] : [])];
      expect(await ensureRemoteCodexMcpBridge(host, {
        ensureBridgeStarted: async () => ({ port: 38991, serverNames, bridgeInstanceId: 'app-bridge' }),
        isCollabEnabled: () => false, isMakerMemoryEnabled: () => false,
      })).toMatchObject({ ok: true });
      const written = parseToml(decodeWrittenConfig(inputs)!) as { mcp_servers: Record<string, { enabled?: boolean }> };
      expect(written.mcp_servers.example.enabled).toBe(false);
      const opts = { bridgeInstanceId: 'app-bridge', serverNames, collabEnabled: false, makerMemoryEnabled: false };
      const ordinary = buildRemoteCodexSessionMcpConfig(host.id, 'app-instance', opts);
      expect(ordinary).toMatchObject({
        'mcp_servers.example.url': 'http://127.0.0.1:47921/mcp/example?instance=app-instance',
        'mcp_servers.example.enabled': true,
        'mcp_servers.example.bearer_token_env_var': 'LIZI_MCP_TOKEN',
      });
      const vendorOptions = { [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: [], cindyRuntimeMcpServerNames: [] as string[] };
      expect(buildRemoteCodexSessionMcpConfig(host.id, 'bot-instance', { ...opts, vendorOptions }))
        .toHaveProperty('mcp_servers.example.enabled', false);
      vendorOptions.cindyRuntimeMcpServerNames = ['example'];
      expect(buildRemoteCodexSessionMcpConfig(host.id, 'bot-instance', { ...opts, vendorOptions }))
        .toHaveProperty('mcp_servers.example.enabled', true);
      if (helper) expect(ordinary['mcp_servers.cindy_helper.enabled']).toBe(true);
    } finally { clearAppServerConfigs(); }
  });
});
