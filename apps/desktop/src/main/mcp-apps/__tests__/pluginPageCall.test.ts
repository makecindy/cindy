import { describe, expect, it, vi } from 'vitest';
import {
  pluginPageToolNeedsLiveSession,
  resolvePluginPageSessionContext,
} from '../pluginPageCall.js';

describe('pluginPageToolNeedsLiveSession', () => {
  it('defaults conservatively to true when manifest is missing and only requires live sessions for fs or workspace', () => {
    expect(pluginPageToolNeedsLiveSession(null)).toBe(true);
    expect(pluginPageToolNeedsLiveSession(undefined)).toBe(true);
    expect(pluginPageToolNeedsLiveSession({})).toBe(false);
    expect(pluginPageToolNeedsLiveSession({ fs: false, workspace: false })).toBe(false);
    expect(pluginPageToolNeedsLiveSession({ fs: true })).toBe(true);
    expect(pluginPageToolNeedsLiveSession({ workspace: true })).toBe(true);
  });
});

describe('resolvePluginPageSessionContext', () => {
  it('reuses an already-live local session without reading DB or restoring', async () => {
    const readColdSession = vi.fn();
    const restoreSession = vi.fn();
    const context = await resolvePluginPageSessionContext('task-1', {
      needsLiveSession: true,
      getSession: () => ({
        id: 'task-1',
        instanceId: 'inst-1',
        agentKind: 'acp',
        workDir: '/work/live',
        remoteHostId: null,
      }),
      readColdSession,
      restoreSession,
      assertCurrent: async () => {},
    });
    expect(context).toEqual({
      sessionId: 'task-1',
      sessionInstanceId: 'inst-1',
      agentKind: 'acp',
      workingDir: '/work/live',
    });
    expect(readColdSession).not.toHaveBeenCalled();
    expect(restoreSession).not.toHaveBeenCalled();
  });

  it('rejects a live remote SSH session', async () => {
    await expect(resolvePluginPageSessionContext('task-ssh', {
      needsLiveSession: false,
      getSession: () => ({
        id: 'task-ssh',
        instanceId: 'inst-ssh',
        agentKind: 'claude-code',
        workDir: '/remote',
        remoteHostId: 'ssh-host',
      }),
      readColdSession: vi.fn(),
      restoreSession: vi.fn(),
      assertCurrent: async () => {},
    })).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
  });

  it('reads persisted metadata for a cold session without calling restoreSession when live runtime is not required', async () => {
    const restoreSession = vi.fn();
    const readColdSession = vi.fn(async () => ({
      status: 'active',
      agentKind: 'acp',
      workingDir: '/work/cold',
      remoteHostId: null,
    }));
    const context = await resolvePluginPageSessionContext('task-cold', {
      needsLiveSession: false,
      getSession: () => undefined,
      readColdSession,
      restoreSession,
      assertCurrent: async () => {},
    });
    expect(context).toEqual({
      sessionId: 'task-cold',
      agentKind: 'acp',
      workingDir: '/work/cold',
    });
    expect(readColdSession).toHaveBeenCalledWith('task-cold');
    expect(restoreSession).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', null],
    ['deleted', { status: 'deleted', agentKind: 'acp', workingDir: '/work', remoteHostId: null }],
    ['remote', { status: 'active', agentKind: 'acp', workingDir: '/work', remoteHostId: 'ssh-1' }],
  ] as const)('rejects cold %s session metadata with MCP_APP_SESSION_UNAVAILABLE', async (_label, row) => {
    const restoreSession = vi.fn();
    await expect(resolvePluginPageSessionContext('task-cold', {
      needsLiveSession: false,
      getSession: () => undefined,
      readColdSession: async () => row,
      restoreSession,
      assertCurrent: async () => {},
    })).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
    expect(restoreSession).not.toHaveBeenCalled();
  });

  it('adopts a session that became live while reading cold metadata', async () => {
    let live: { id: string; instanceId: string; agentKind: string; workDir: string; remoteHostId: null } | undefined;
    const restoreSession = vi.fn();
    const context = await resolvePluginPageSessionContext('task-warming', {
      needsLiveSession: false,
      getSession: () => live,
      readColdSession: async () => {
        live = { id: 'task-warming', instanceId: 'inst-warm', agentKind: 'codex', workDir: '/work/warm', remoteHostId: null };
        return { status: 'active', agentKind: 'codex', workingDir: '/work/stale', remoteHostId: null };
      },
      restoreSession,
      assertCurrent: async () => {},
    });
    expect(context).toEqual({
      sessionId: 'task-warming',
      sessionInstanceId: 'inst-warm',
      agentKind: 'codex',
      workingDir: '/work/warm',
    });
    expect(restoreSession).not.toHaveBeenCalled();
  });

  it('restores a cold session when live runtime is required and rejects restored remote sessions', async () => {
    const restoreSession = vi.fn(async () => ({
      id: 'task-fs',
      instanceId: 'inst-restored',
      agentKind: 'claude-code',
      workDir: '/work/fs',
      remoteHostId: null,
    }));
    const context = await resolvePluginPageSessionContext('task-fs', {
      needsLiveSession: true,
      getSession: () => undefined,
      readColdSession: vi.fn(),
      restoreSession,
      assertCurrent: async () => {},
    });
    expect(context).toEqual({
      sessionId: 'task-fs',
      sessionInstanceId: 'inst-restored',
      agentKind: 'claude-code',
      workingDir: '/work/fs',
    });
    expect(restoreSession).toHaveBeenCalledWith('task-fs');

    await expect(resolvePluginPageSessionContext('task-fs', {
      needsLiveSession: true,
      getSession: () => undefined,
      readColdSession: vi.fn(),
      restoreSession: async () => ({
        id: 'task-fs',
        instanceId: 'inst-ssh',
        agentKind: 'claude-code',
        workDir: '/remote',
        remoteHostId: 'ssh-2',
      }),
      assertCurrent: async () => {},
    })).rejects.toThrow('MCP_APP_SESSION_UNAVAILABLE');
  });

  it('propagates authorization failure after cold metadata lookup', async () => {
    let valid = true;
    await expect(resolvePluginPageSessionContext('task-revoked', {
      needsLiveSession: false,
      getSession: () => undefined,
      readColdSession: async () => {
        valid = false;
        return { status: 'active', agentKind: 'acp', workingDir: '/work', remoteHostId: null };
      },
      restoreSession: vi.fn(),
      assertCurrent: async () => {
        if (!valid) throw new Error('MCP_APP_OWNER_CHANGED');
      },
    })).rejects.toThrow('MCP_APP_OWNER_CHANGED');
  });
});
