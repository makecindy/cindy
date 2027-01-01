import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const knobs = vi.hoisted(() => ({
  compactResponse: null as null | { success: boolean; data?: unknown; error?: string },
  waitForCompact: undefined as (() => Promise<void>) | undefined,
  waitForThinking: undefined as (() => Promise<void>) | undefined,
  lastCompactCommand: null as null | Record<string, unknown>,
  deliveries: [] as Array<{ type: string; message: string }>,
  onEvent: undefined as ((event: unknown) => void) | undefined,
  onExit: undefined as ((code: number | null, signal: string | null) => void) | undefined,
  onDelivery: vi.fn<() => Promise<{ success: boolean; error?: string }>>(),
  switchedTo: undefined as string | undefined,
}));

vi.mock('../transport.js', () => ({
  createPiStdioTransport: (opts: {
    onProcessSpawned?: (pid: number) => void | (() => void);
  }) => {
    opts.onProcessSpawned?.(1234);
    return {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 1234,
      isClosed: () => false,
    };
  },
  attachJsonlReader: () => {},
}));

vi.mock('../rpc-client.js', () => ({
  PiRpcProcess: class {
    isClosed = false;
    constructor(opts: {
      onEvent: (event: unknown) => void;
      onExit?: (code: number | null, signal: string | null) => void;
    }) {
      knobs.onEvent = opts.onEvent;
      knobs.onExit = opts.onExit;
    }
    async request(cmd: { type: string; message?: string; sessionPath?: string }): Promise<{ success: boolean; data?: unknown; error?: string }> {
      if (cmd.type === 'switch_session') knobs.switchedTo = cmd.sessionPath;
      if (cmd.type === 'get_tree') return { success: true, data: {
        leafId: 'branch', tree: [{ entry: { id: 'branch', type: 'message', message: { role: 'user', content: 'old' } } }],
      } };
      if ((cmd.type === 'prompt' || cmd.type === 'steer') && cmd.message) {
        knobs.deliveries.push({ type: cmd.type, message: cmd.message });
        return knobs.onDelivery();
      }
      if (cmd.type === 'get_state') {
        return { success: true, data: { sessionFile: '/mock/s.jsonl', model: { contextWindow: 200000 } } };
      }
      if (cmd.type === 'set_thinking_level') await knobs.waitForThinking?.();
      if (cmd.type === 'compact') {
        knobs.lastCompactCommand = cmd as Record<string, unknown>;
        await knobs.waitForCompact?.();
        return knobs.compactResponse ?? { success: true, data: {} };
      }
      return { success: true, data: { entries: [] } };
    }
    send(): void {}
    async close(): Promise<void> {
      this.isClosed = true;
      knobs.onExit?.(0, null);
    }
  },
}));

import { PiAgent } from '../index.js';
import type { AgentDeps, AgentSessionHandle } from '../../base-agent.js';
import type { Logger } from '../../../interfaces/logger.js';

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

describe('PiAgent.compactSession (mocked pi process)', () => {
  let agentHome = '';
  let cwd = '';

  beforeEach(() => {
    knobs.compactResponse = null;
    knobs.waitForCompact = undefined;
    knobs.waitForThinking = undefined;
    knobs.lastCompactCommand = null;
    knobs.deliveries.length = 0;
    knobs.onExit = undefined;
    knobs.onDelivery.mockReset().mockResolvedValue({ success: true });
    knobs.switchedTo = undefined;
    agentHome = mkdtempSync(path.join(tmpdir(), 'pi-compact-unit-home-'));
    cwd = mkdtempSync(path.join(tmpdir(), 'pi-compact-unit-cwd-'));
  });
  afterEach(() => {
    rmSync(agentHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function buildDeps(): AgentDeps {
    return {
      auth: {
        getState: async () => ({ authenticated: true, identity: 't', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9' },
      binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          { id: 'm', displayName: 'M', contextWindow: 200_000, efforts: [], defaultEffort: null },
        ],
      },
      resolvePiGatewayModelApi: () => 'openai-responses',
      resolvePiAgentHome: () => agentHome,
    };
  }

  async function start(options: Partial<Parameters<PiAgent['startSession']>[0]> = {}): Promise<AgentSessionHandle> {
    return new PiAgent(buildDeps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm', ...options });
  }

  async function deliver(handle: AgentSessionHandle, kind: 'send' | 'steer' = 'send', content = 'next') {
    await handle[kind]!({ type: 'user', content });
    return knobs.deliveries.at(-1)!.message;
  }

  it('honors full access across drive references, mode changes and compaction without new folder grants', async () => {
    const handle = await start({ permissionMode: 'bypassPermissions' });
    try {
      expect(await deliver(handle)).toBe('next');
      expect(await deliver(handle, 'steer')).toBe('next');
      await handle.setExtraDirs!(['C:\\']);
      await handle.setWritableDirs!(['D:\\work']);
      const drives = await deliver(handle);
      expect(drives).toContain('- C:\\');
      expect(drives).toContain('- D:\\work');
      expect(drives).toContain('Full access is enabled');
      expect(drives).not.toContain('Stay inside those grants');
      expect(drives).not.toContain('Do not modify them');
      await handle.setPermissionMode!('ask');
      const restricted = await deliver(handle);
      expect(restricted).toContain('Stay inside those grants');
      expect(restricted).not.toContain('Full access is enabled');
      expect(restricted).toContain('Full access is now disabled');
      await handle.setPermissionMode!('bypassPermissions');
      expect(await deliver(handle)).toContain('Full access is enabled');
      await handle.setExtraDirs!([]);
      await handle.setWritableDirs!([]);
      expect(await deliver(handle)).toContain('No extra folder grant is needed');
      await handle.compactSession!();
      expect(await deliver(handle)).toContain('Full access is enabled');
      await handle.setPermissionMode!('auto');
      expect(await deliver(handle)).toContain('Disregard all earlier extra directory grants');
    } finally { await handle.close(); }
  });

  it('sends the directory prefix once across 50 ordinary prompt and steer RPCs', async () => {
    const handle = await start({ extraDirs: ['/refs/a'], writableDirs: ['/dest'] });
    try {
      const first = await deliver(handle);
      expect(first).toContain('- /refs/a');
      expect(first).toContain('- /dest');
      for (let turn = 1; turn < 50; turn++) {
        expect(await deliver(handle, turn % 2 ? 'steer' : 'send')).toBe('next');
      }
      const prefixBytes = (message: string) => Buffer.byteLength(message) - Buffer.byteLength('next');
      expect(prefixBytes(first) * 50).toBe(28_400);
      expect(knobs.deliveries.reduce((total, delivery) => total + prefixBytes(delivery.message), 0)).toBe(568);
    } finally { await handle.close(); }
  });

  it('reasserts once if an accepted follow-up is dropped without a user message event', async () => {
    const handle = await start();
    try {
      await deliver(handle);
      knobs.onEvent!({ type: 'agent_start' });
      await handle.setExtraDirs!(['/queued']);
      expect(await deliver(handle)).toContain('- /queued');
      await handle.setExtraDirs!([]);
      expect(await deliver(handle, 'steer')).toContain('Disregard all earlier extra directory grants.');
      knobs.onEvent!({ type: 'agent_settled' });
      expect(await deliver(handle)).toContain('Disregard all earlier extra directory grants.');
      expect(await deliver(handle)).toBe('next');
    } finally { await handle.close(); }
  });

  it('replaces changed grants, ignores reorder and duplicates, and explicitly revokes the final grant once', async () => {
    const handle = await start();
    try {
      expect(await deliver(handle)).toBe('next');
      await handle.setExtraDirs!(['/b', '/a']);
      expect(await deliver(handle, 'steer')).toContain('- /a\n- /b');
      await handle.setExtraDirs!(['/a', '/b', '/a']);
      expect(await deliver(handle)).toBe('next');
      await handle.setExtraDirs!(['/a']);
      expect(await deliver(handle)).toContain('replace all earlier');
      await handle.setExtraDirs!([]);
      await handle.setWritableDirs!(['/a']);
      const moved = await deliver(handle, 'steer');
      expect(moved).not.toContain('<cindy-extra-reference-directories>');
      expect(moved).toContain('<cindy-extra-writable-directories>');
      await handle.setWritableDirs!([]);
      knobs.onDelivery.mockResolvedValueOnce({ success: false, error: 'refused' });
      await expect(deliver(handle, 'steer')).rejects.toThrow('refused');
      expect(await deliver(handle)).toContain('No extra reference or writable directories');
      expect(await deliver(handle)).toBe('next');
    } finally { await handle.close(); }
  });

  it('preserves executable slash commands and sends live library mappings independently', async () => {
    const handle = await start();
    try {
      await handle.setExtraDirs!([cwd, '/refs'], cwd);
      expect(await deliver(handle, 'send', '/skill:example')).toBe('/skill:example');
      expect(await deliver(handle, 'steer', '/skill:example')).toBe('/skill:example');
      knobs.onDelivery.mockRejectedValueOnce(new Error('interrupted'));
      await expect(deliver(handle)).rejects.toThrow('interrupted');
      expect(await deliver(handle)).toContain('- /refs');
      const ref = 'library:assets/aa/' + 'a'.repeat(64) + '/blob.png';
      const next = await deliver(handle, 'steer', ref);
      expect(next).not.toContain('<cindy-extra-reference-directories>');
      expect(next).toContain(JSON.stringify({ libraryRoot: cwd }));
      expect(next).toContain(JSON.stringify({ ref, path: path.join(cwd, ref.slice('library:'.length)) }));
    } finally { await handle.close(); }
  });

  it('invalidates on successful manual or automatic compaction, even during dispatch', async () => {
    const handle = await start({ extraDirs: ['/ref'] });
    try {
      knobs.onDelivery.mockImplementationOnce(async () => {
        knobs.onEvent!({ type: 'compaction_end', reason: 'threshold', result: { summary: 'short' } });
        return { success: true };
      });
      expect(await deliver(handle)).toContain('- /ref');
      expect(await deliver(handle, 'steer')).toContain('- /ref');
      knobs.onEvent!({ type: 'compaction_end', reason: 'threshold', aborted: true });
      expect(await deliver(handle)).toBe('next');
      await handle.compactSession!();
      expect(await deliver(handle)).toContain('- /ref');
      expect(await deliver(handle)).toBe('next');
    } finally { await handle.close(); }
  });

  it.each([[], ['/ref']])('reasserts the current snapshot on native resume: %j', async (...dirs) => {
    const resumeSessionId = path.join(cwd, 'resume.jsonl');
    writeFileSync(resumeSessionId, '');
    const handle = await start({ resumeSessionId, extraDirs: dirs });
    try {
      expect(knobs.switchedTo).toBe(resumeSessionId);
      const restored = await deliver(handle);
      expect(restored).toContain('Full access is now disabled');
      expect(restored).toContain(dirs.length ? '- /ref' : 'No extra reference or writable directories');
      expect(await deliver(handle)).toBe('next');
    } finally { await handle.close(); }
  });

  it('keeps fresh input unchanged after compaction and branch navigation when no directory was ever granted', async () => {
    const handle = await start();
    try {
      await handle.compactSession!();
      expect(await deliver(handle)).toBe('next');
      await handle.navigateSessionTree!('branch');
      expect(knobs.deliveries.at(-1)?.message).toMatch(/^\/cindy-branch-switch /);
      expect(await deliver(handle)).toBe('next');
    } finally { await handle.close(); }
  });

  it('checks the navigation dispatch guard right before the branch switch and sends nothing when it refuses', async () => {
    const handle = await start();
    try {
      expect(handle.navigationDispatchGuard).toBe(true);
      const before = knobs.deliveries.length;
      await expect(handle.navigateSessionTree!('branch', {}, () => { throw new Error('writer changed'); }))
        .rejects.toThrow('writer changed');
      expect(knobs.deliveries.length).toBe(before);
      let checked = 0;
      await handle.navigateSessionTree!('branch', {}, () => {
        checked++;
        expect(knobs.deliveries.length).toBe(before);
      });
      expect(checked).toBe(1);
      expect(knobs.deliveries.length).toBe(before + 1);
      expect(knobs.deliveries.at(-1)?.message).toMatch(/^\/cindy-branch-switch /);
    } finally { await handle.close(); }
  });

  it('declares manualCompact capability', () => {
    expect(new PiAgent(buildDeps()).capabilities.manualCompact?.supported).toBe(true);
  });

  it('parses tokensBefore/estimatedTokensAfter and omits missing numbers', async () => {
    knobs.compactResponse = {
      success: true,
      data: { summary: 'x', tokensBefore: 150000, estimatedTokensAfter: 32000, extra: 'ignored' },
    };
    const handle = await start();
    const result = await handle.compactSession?.();
    expect(result).toEqual({ tokensBefore: 150000, estimatedTokensAfter: 32000 });
    await handle.close();
  });

  it('passes customInstructions through when provided, omits when blank', async () => {
    const handle = await start();
    await handle.compactSession?.('  keep the API design decisions  ');
    expect(knobs.lastCompactCommand).toEqual({ type: 'compact', customInstructions: 'keep the API design decisions' });
    knobs.lastCompactCommand = null;
    await handle.compactSession?.('   ');
    expect(knobs.lastCompactCommand).toEqual({ type: 'compact' });
    await handle.close();
  });

  it('maps benign "nothing to compact / too small" refusal to noop (not throw)', async () => {
    const handle = await start();
    knobs.compactResponse = { success: false, error: 'Nothing to compact (session too small)' };
    await expect(handle.compactSession?.()).resolves.toEqual({ noop: true });
    knobs.compactResponse = { success: false, error: 'context too small' };
    await expect(handle.compactSession?.()).resolves.toEqual({ noop: true });
    await handle.close();
  });

  it('rechecks delivery after waiting for a Pi RPC and never compacts after revocation', async () => {
    const handle = await start();
    let releaseThinking!: () => void;
    const thinkingReply = new Promise<void>(resolve => { releaseThinking = resolve; });
    knobs.waitForThinking = () => thinkingReply;
    const change = handle.setThinkingEnabled!(false);
    let authorized = true;
    const beforeDelivery = vi.fn(async () => {
      if (!authorized) throw new Error('PERMISSION_DENIED');
    });
    const compact = handle.compactSession!(undefined, beforeDelivery);
    const rejected = expect(compact).rejects.toThrow('PERMISSION_DENIED');
    await Promise.resolve();
    expect(knobs.lastCompactCommand).toBeNull();
    authorized = false;
    releaseThinking();
    try {
      await change;
      await rejected;
      expect(beforeDelivery).toHaveBeenCalledOnce();
      expect(knobs.lastCompactCommand).toBeNull();
    } finally {
      await handle.close();
    }
  });

  it('throws on a genuine compact failure', async () => {
    const handle = await start();
    knobs.compactResponse = { success: false, error: 'gateway 500' };
    await expect(handle.compactSession?.()).rejects.toThrow(/gateway 500/);
    await expect(handle.compactSession?.(undefined, async () => {})).rejects.toMatchObject({
      code: 'COMPACT_FAILED',
      message: 'Pi native context compaction failed',
      cause: expect.objectContaining({ message: 'pi compact failed: gateway 500' }),
    });
    await handle.close();
  });

  it('reports busy and emits foreground manualCompact status while compactSession is in flight', async () => {
    knobs.compactResponse = {
      success: true,
      data: { tokensBefore: 150000, estimatedTokensAfter: 32000 },
    };
    const handle = await start();
    const statuses: Array<{ turnScope?: string; data: Record<string, unknown> }> = [];
    const iter = handle.events()[Symbol.asyncIterator]();
    let stopDraining = false;
    const draining = (async () => {
      while (!stopDraining) {
        const next = await iter.next();
        if (next.done) break;
        if (next.value.type === 'status') {
          statuses.push({ turnScope: next.value.turnScope, data: next.value.data as Record<string, unknown> });
        }
      }
    })();
    let releaseCompact!: () => void;
    const compactGate = new Promise<void>((resolve) => { releaseCompact = resolve; });
    let compactDispatched!: () => void;
    const dispatched = new Promise<void>((resolve) => { compactDispatched = resolve; });
    knobs.waitForCompact = async () => {
      compactDispatched();
      await compactGate;
    };
    try {
      expect(handle.isTurnRunning?.()).toBe(false);
      const compact = handle.compactSession!();
      await dispatched;
      expect(handle.isTurnRunning?.()).toBe(true);
      await vi.waitFor(() => {
        expect(statuses).toContainEqual({
          turnScope: undefined,
          data: expect.objectContaining({
            status: 'Compacting...',
            isRunning: true,
            manualCompact: true,
          }),
        });
      });
      releaseCompact();
      await expect(compact).resolves.toEqual({ tokensBefore: 150000, estimatedTokensAfter: 32000 });
      expect(handle.isTurnRunning?.()).toBe(false);
      await vi.waitFor(() => {
        expect(statuses.at(-1)).toEqual({
          turnScope: undefined,
          data: expect.objectContaining({
            status: 'Done',
            isRunning: false,
            contextTokens: 32000,
            contextWindow: 200000,
          }),
        });
      });
    } finally {
      releaseCompact();
      stopDraining = true;
      await handle.close();
      await draining;
    }
  });

  it('clears busy state and emits Done without zeroing contextTokens when compactSession fails or beforeDispatch rejects', async () => {
    const handle = await start();
    const statuses: Array<{ turnScope?: string; data: Record<string, unknown> }> = [];
    const iter = handle.events()[Symbol.asyncIterator]();
    let stopDraining = false;
    const draining = (async () => {
      while (!stopDraining) {
        const next = await iter.next();
        if (next.done) break;
        if (next.value.type === 'status') {
          statuses.push({ turnScope: next.value.turnScope, data: next.value.data as Record<string, unknown> });
        }
      }
    })();
    try {
      await expect(handle.compactSession!(undefined, async () => {
        throw new Error('DENIED');
      })).rejects.toThrow('DENIED');
      expect(handle.isTurnRunning?.()).toBe(false);
      expect(statuses.some((entry) => entry.data.manualCompact === true)).toBe(false);

      knobs.compactResponse = { success: false, error: 'pi process exited (code=null, signal=SIGTERM)' };
      await expect(handle.compactSession!()).rejects.toThrow(/SIGTERM/);
      expect(handle.isTurnRunning?.()).toBe(false);
      await vi.waitFor(() => {
        expect(statuses.at(-1)).toEqual({
          turnScope: undefined,
          data: { status: 'Done', isRunning: false },
        });
      });
    } finally {
      stopDraining = true;
      await handle.close();
      await draining;
    }
  });
});
