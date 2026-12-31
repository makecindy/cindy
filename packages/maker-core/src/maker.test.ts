import { describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  realpathSync,
  symlinkSync,
  unlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { snapshotDisabledSkillPaths } from './agents/shared/skill-activation.js';
import {
  Maker,
  SessionCreationCleanupPendingError,
  resumeReadsLocalCodexHistoryMarker,
  startReadsLocalStartupUserPrompt,
  type CreateSessionOptions,
  type SessionStartFailureContext,
} from './maker.js';
import { Session } from './session.js';
import { createAsyncQueue } from './agents/shared/async-queue.js';
import { runProjectQuery } from './agents/shared/project-query.js';
import {
  AgentNotAuthenticatedError,
  AgentStartupCleanupPendingError,
  AgentStartupStoppedError,
  AgentStartupResourcesReleasedError,
  LOCAL_AGENT_CLIENT,
  TurnPermissionPolicyUnsupportedError,
  type AgentSessionHandle,
  BaseAgent,
} from './agents/base-agent.js';
import type { SessionMeta, SessionStorage } from './interfaces/session-storage.js';
import type { AgentKind, PermissionMode } from './types/common.js';
import type { AgentEvent } from './types/events.js';
import { fingerprintPiProjectSkillEntrypoint } from './agents/pi/project-resource-assembly.js';

async function* neverEndingIterator(): AsyncGenerator<AgentEvent> {
  await new Promise<never>(() => {});
  yield undefined as never;
}

function createStorage(): SessionStorage {
  const rows = new Map<string, SessionMeta>();
  return {
    async create(meta) {
      const now = Date.now();
      const row = { ...meta, createdAt: now, updatedAt: now };
      rows.set(row.id, row);
      return row;
    },
    async get(id) {
      return rows.get(id) ?? null;
    },
    async list() {
      return [...rows.values()];
    },
    async update(id, patch) {
      const row = rows.get(id);
      if (!row) throw new Error(`missing ${id}`);
      const next = { ...row, ...patch, updatedAt: Date.now() };
      rows.set(id, next);
      return next;
    },
    async compareAndClearSdkSessionId(id, expectedSdkSessionId) {
      const row = rows.get(id);
      if (!row || row.sdkSessionId !== expectedSdkSessionId) return false;
      rows.set(id, { ...row, sdkSessionId: undefined, updatedAt: Date.now() });
      return true;
    },
    async delete(id) {
      rows.delete(id);
    },
  };
}

function createLogger() {
  const logger = {
    trace() {},
    debug() {},
    info() {},
    warn: vi.fn(),
    error() {},
    fatal() {},
    child() {
      return logger;
    },
  };
  return logger;
}

describe('Maker session creation source', () => {
  it('reports a new session row only to the creator, never on reuse or reopen', async () => {
    const maker = new Maker({ agents: { codex: createAgent(async () => createHandle({ id: 'thread' })) },
      storage: createStorage(), logger: createLogger() });
    const opts = { id: 'task', agentKind: 'codex' as const, workingDir: '/repo', model: 'm' };
    const observer = { assertStartCurrent: vi.fn(), onMetadataCreated: vi.fn() };
    try {
      const [first, concurrent] = await Promise.all([
        maker.createSession(opts, undefined, observer), maker.createSession(opts, undefined, observer),
      ]);
      expect(concurrent).toBe(first);
      expect(observer.onMetadataCreated).toHaveBeenCalledExactlyOnceWith(first);
      await maker.createSession(opts, undefined, observer);
      await maker.closeSessionIfCurrent(first, 'runtime-refresh');
      const reopened = await maker.createSession(opts, undefined, observer);
      expect(reopened).not.toBe(first);
      expect(observer.onMetadataCreated).toHaveBeenCalledOnce();
    } finally { await maker.shutdown(); }
  });

  it('keeps the initial source when reopening a task', async () => {
    const storage = createStorage();
    const maker = new Maker({ agents: { codex: createAgent(async () => createHandle({ id: 'thread' })) },
      storage, logger: createLogger() });
    const base = { agentKind: 'codex' as const, workingDir: '/repo', model: 'm' };
    try {
      for (const id of ['automatic', 'ordinary']) {
        const automatic = id === 'automatic';
        const session = await maker.createSession({ ...base, id, creationSource: automatic ? 'scheduler' : undefined });
        await maker.closeSessionIfCurrent(session, 'runtime-refresh');
        await maker.createSession({ ...base, id, creationSource: automatic ? undefined : 'scheduler' });
        expect((await storage.get(id))?.creationSource).toBe(automatic ? 'scheduler' : undefined);
      }
    } finally { await maker.shutdown(); }
  });
});

describe('Maker atomic idle close', () => {
  it('records runtime refresh only after an idle close is accepted', async () => {
    let busy = true;
    const handle = createHandle({ id: 'idle-thread' });
    handle.hasPendingHostOperation = () => busy;
    const close = vi.spyOn(handle, 'close');
    const maker = new Maker({ agents: { codex: createAgent(async () => handle) },
      storage: createStorage(), logger: createLogger() });
    const session = await maker.createSession({ id: 'idle-task', agentKind: 'codex', workingDir: '/repo', model: 'm' });
    const closed = vi.fn();
    maker.on(event => { if (event.type === 'session:closed') closed(event); });
    try {
      expect(await maker.closeSessionIfCurrent(session, 'runtime-refresh', { onlyIfIdle: true })).toBeUndefined();
      expect(close).not.toHaveBeenCalled();
      expect(maker.getSessionCloseReason(session)).toBe('unexpected');
      busy = false;
      expect(await maker.closeSessionIfCurrent(session, 'runtime-refresh', { onlyIfIdle: true })).toBe('closed');
      expect(closed).toHaveBeenCalledWith(expect.objectContaining({ session, reason: 'runtime-refresh' }));
    } finally { await maker.shutdown(); }
  });
});

describe('Maker agent status', () => {
  it('represents an optional unregistered runtime as binary-missing', async () => {
    const maker = new Maker({
      agents: {},
      storage: createStorage(),
      logger: createLogger(),
    });
    await expect(maker.getAgentStatus('pi')).resolves.toEqual({
      binaryReady: false,
      binaryPath: null,
      authReady: false,
    });
  });

  it('reports a registered agent whose lazy runtime is not installed as binary-missing', async () => {
    const agent = createAgent(async () => undefined, 'claude-code');
    Object.assign(agent, {
      getBinaryPath: () => { throw new Error('Claude Code is not installed'); },
      getAuthState: async () => ({ authenticated: true }),
    });
    const maker = new Maker({ agents: { 'claude-code': agent }, storage: createStorage(), logger: createLogger() });
    await expect(maker.getAgentStatus('claude-code')).resolves.toEqual({
      binaryReady: false,
      binaryPath: null,
      authReady: true,
      identity: undefined,
    });
  });

  it('skips agent.getAuthState when binaryOnly is requested', async () => {
    const getAuthState = vi.fn(async () => {
      throw new Error('auth probe should not run');
    });
    const agent = createAgent(async () => undefined, 'claude-code');
    Object.assign(agent, {
      getBinaryPath: () => '/usr/local/bin/claude',
      getAuthState,
    });
    const maker = new Maker({ agents: { 'claude-code': agent }, storage: createStorage(), logger: createLogger() });
    await expect(maker.getAgentStatus('claude-code', { binaryOnly: true })).resolves.toEqual({
      binaryReady: true,
      binaryPath: '/usr/local/bin/claude',
      authReady: false,
    });
    expect(getAuthState).not.toHaveBeenCalled();
  });

  it('registers an optional agent after construction idempotently', () => {
    const maker = new Maker({
      agents: {},
      storage: createStorage(),
      logger: createLogger(),
    });
    const pi = createAgent(async () => undefined, 'pi');

    expect(maker.registerAgent('pi', pi)).toBe(true);
    expect(maker.registerAgent('pi', pi)).toBe(false);
    expect(maker.listAvailableAgents()).toEqual(['pi']);
  });

  it('keeps a registered plugin engine out of the built-in engine roster', () => {
    const maker = new Maker({ agents: {}, storage: createStorage(), logger: createLogger() });
    maker.registerAgent('pi', createAgent(async () => undefined, 'pi'));
    expect(maker.registerAgent('acp', { ...createAgent(async () => undefined), kind: 'acp' } as BaseAgent)).toBe(true);
    expect(maker.listAvailableAgents()).toEqual(['pi']);
  });
});

function createAgent(
  startSession: (opts: CreateSessionOptions) => Promise<unknown>,
  kind: AgentKind = 'codex',
): BaseAgent {
  return {
    kind,
    capabilities: {
      availableModels: [],
      effortLevels: [],
      permissionModes: [],
      reasoning: { supported: false },
      images: { supported: false },
      slashCommands: { supported: false },
      customSlashCommands: { supported: false },
      memory: { supported: false },
      fork: { supported: false },
      rewind: { supported: false },
      extraDirs: { supported: false },
    },
    startSession,
    filterActiveSkillCommands: (result: unknown) => result,
    async dispose() {},
  } as unknown as BaseAgent;
}

describe('Maker Pi managed-package skill boundary', () => {
  it('uses async activation facts for previews, but preserves live and SSH filtering', async () => {
    const source = '/fixture/disabled-skill';
    const fallback = vi.fn(() => { throw new Error('blocking fallback'); });
    const readDisabled = vi.fn(async () => [source]);
    const agent = createAgent(async (opts) => ({ ...createHandle({ id: opts.sessionId! }), disabledSkillPaths: [] }));
    agent.listAgentSkills = vi.fn(async () => ({ skills: [{ kind: 'agent-skill' as const,
      name: 'demo', source: 'skill' as const, path: source }] }));
    agent.filterActiveSkillCommands = (result, remote, snapshot, current) => BaseAgent.prototype.filterActiveSkillCommands.call(
      { deps: { getDisabledSkillPaths: fallback } } as unknown as BaseAgent, result, remote, snapshot, current,
    );
    const maker = new Maker({ agents: { codex: agent }, storage: createStorage(), logger: createLogger() });
    try {
      expect((await maker.listAgentSkills('codex', { workingDir: '/repo' }, readDisabled)).skills).toEqual([]);
      expect(readDisabled).toHaveBeenCalledTimes(1);
      await maker.createSession({ id: 'live', agentKind: 'codex', workingDir: '/repo', model: 'm' });
      expect((await maker.listAgentSkills('codex', { workingDir: '/repo', sessionId: 'live' }, readDisabled)).skills).toHaveLength(1);
      expect((await maker.listAgentSkills('codex', { workingDir: '/repo', remoteHostId: 'ssh' }, readDisabled)).skills).toHaveLength(1);
      expect(readDisabled).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
    } finally { await maker.shutdown(); }
  });
  it('uses the runtime Skill view for host authorization checks', async () => {
    const agent = createAgent(async () => {
      throw new Error('not used');
    }, 'claude-code');
    agent.listRuntimeSkills = vi.fn(async () => ({ skills: [{
      kind: 'agent-skill' as const,
      name: 'learn',
      source: 'skill' as const,
      path: '/repo/.claude/skills/learn/SKILL.md',
    }] }));
    const maker = new Maker({
      agents: { 'claude-code': agent },
      storage: createStorage(),
      logger: createLogger(),
    });

    const result = await maker.listAgentRuntimeSkills('claude-code', {
      workingDir: '/repo/src',
      runtimeConfigDir: '/runtime/claude-home',
    });

    expect(result.skills.map((skill) => skill.name)).toEqual(['learn']);
    expect(agent.listRuntimeSkills).toHaveBeenCalledWith({
      workingDir: '/repo/src',
      runtimeConfigDir: '/runtime/claude-home',
    });
    await maker.shutdown();
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('keeps %s live palettes on their startup Skill snapshot', async (agentKind) => {
    const source = '/fixture/disabled-skill';
    let disabled: string[] = [source];
    const agent = createAgent(async (opts) => ({
      ...createHandle({ id: opts.sessionId ?? 'fixture', agentKind }),
      disabledSkillPaths: snapshotDisabledSkillPaths(disabled),
    }), agentKind);
    agent.listAgentSkills = vi.fn(async () => ({ skills: [{
      kind: 'agent-skill' as const, name: 'demo', source: 'skill' as const, path: source,
    }] }));
    agent.filterActiveSkillCommands = (result, remoteHostId, snapshot) => BaseAgent.prototype.filterActiveSkillCommands.call(
      { deps: { getDisabledSkillPaths: () => disabled } } as unknown as BaseAgent, result, remoteHostId, snapshot,
    );
    const maker = new Maker({ agents: { [agentKind]: agent }, storage: createStorage(), logger: createLogger() });
    await maker.createSession({ id: 'disabled-start', agentKind, workingDir: '/repo', model: 'm' });
    disabled = [];
    expect((await maker.listAgentSkills(agentKind, { workingDir: '/repo' })).skills).toHaveLength(1);
    expect((await maker.listAgentSkills(agentKind, { workingDir: '/repo', sessionId: 'disabled-start' })).skills).toEqual([]);
    await maker.createSession({ id: 'enabled-start', agentKind, workingDir: '/repo', model: 'm' });
    disabled = [source];
    expect((await maker.listAgentSkills(agentKind, { workingDir: '/repo' })).skills).toEqual([]);
    expect((await maker.listAgentSkills(agentKind, { workingDir: '/repo', sessionId: 'enabled-start' })).skills).toHaveLength(1);
    await maker.shutdown();
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('keeps %s disabled identities stable after alias retargeting', async (agentKind) => {
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-disabled-snapshot-'));
    const a = path.join(root, 'a');
    const b = path.join(root, 'b');
    const alias = path.join(root, 'alias');
    mkdirSync(a);
    mkdirSync(b);
    symlinkSync(a, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const agent = createAgent(async (opts) => ({
      ...createHandle({ id: opts.sessionId ?? 'fixture', agentKind }),
      disabledSkillPaths: snapshotDisabledSkillPaths([alias]),
    }), agentKind);
    agent.listAgentSkills = vi.fn(async () => ({ skills: [a, b].map((source) => ({
      kind: 'agent-skill' as const, name: path.basename(source), source: 'skill' as const, path: source,
    })) }));
    agent.filterActiveSkillCommands = (result, remoteHostId, snapshot) => BaseAgent.prototype.filterActiveSkillCommands.call(
      { deps: { getDisabledSkillPaths: () => [alias] } } as unknown as BaseAgent, result, remoteHostId, snapshot,
    );
    const maker = new Maker({ agents: { [agentKind]: agent }, storage: createStorage(), logger: createLogger() });
    try {
      await maker.createSession({ id: 'stable-disabled', agentKind, workingDir: root, model: 'm' });
      unlinkSync(alias);
      symlinkSync(b, alias, process.platform === 'win32' ? 'junction' : 'dir');
      const live = await maker.listAgentSkills(agentKind, { workingDir: root, sessionId: 'stable-disabled' });
      expect(live.skills.map((skill) => skill.name)).toEqual(['b']);
      const preview = await maker.listAgentSkills(agentKind, { workingDir: root });
      expect(preview.skills.map((skill) => skill.name)).toEqual(['a']);
    } finally { await maker.shutdown(); rmSync(root, { recursive: true, force: true }); }
  });

  it('allows package skills only for previews and ordinary local Pi tasks', async () => {
    const storage = createStorage();
    const base = {
      agentKind: 'pi' as const,
      workDir: '/repo',
      title: 'Pi',
      model: 'm',
    };
    await storage.create({ id: 'local', ...base });
    await storage.create({ id: 'review', ...base, reviewMode: true });
    await storage.create({ id: 'remote', ...base, remoteHostId: 'ssh-host' });
    const agent = createAgent(async () => {
      throw new Error('not used');
    }, 'pi');
    agent.listAgentSkills = vi.fn(async () => ({ skills: [] }));
    const maker = new Maker({ agents: { pi: agent }, storage, logger: createLogger() });

    await maker.listAgentSkills('pi', { workingDir: '/repo' });
    await maker.listAgentSkills('pi', { workingDir: '/repo', sessionId: 'local' });
    await maker.listAgentSkills('pi', { workingDir: '/repo', sessionId: 'review' });
    await maker.listAgentSkills('pi', { workingDir: '/repo', sessionId: 'remote' });

    expect(vi.mocked(agent.listAgentSkills).mock.calls.map(([options]) => (
      options.includeManagedPiPackages
    ))).toEqual([true, true, false, false]);
  });

  it('lists plugin-engine skills via fallback when no local acp engine is registered, honoring disabled paths and remoteHostId', async () => {
    const storage = createStorage();
    const fallback = vi.fn(async () => [
      { name: 'poteto-mode', description: 'Workflow', path: '/skills/poteto-mode/SKILL.md', scope: 'user' as const },
      { name: 'muted', path: '/skills/muted/SKILL.md', scope: 'repo' as const },
      { name: 'no-path' },
    ]);
    const maker = new Maker({
      agents: {},
      storage,
      logger: createLogger(),
      listFallbackPluginEngineSkills: fallback,
    });
    const res = await maker.listAgentSkills('acp', { workingDir: '/repo' }, async () => ['/skills/muted/SKILL.md']);
    expect(res).toEqual({
      skills: [{
        kind: 'agent-skill',
        name: 'poteto-mode',
        description: 'Workflow',
        source: 'skill',
        path: '/skills/poteto-mode/SKILL.md',
        scope: 'user',
        enabled: true,
      }],
    });
    expect(await maker.listAgentSkills('acp', { workingDir: '/repo', remoteHostId: 'ssh-host' })).toEqual({ skills: [] });

    const withoutFallback = new Maker({ agents: {}, storage, logger: createLogger() });
    await expect(withoutFallback.listAgentSkills('acp', { workingDir: '/repo' })).rejects.toThrow();
  });
});

function createHandle(args: {
  id: string;
  agentKind?: AgentKind;
  delivery?: { threadId: string; historyHasProductPrompt: boolean };
}): AgentSessionHandle {
  return {
    id: args.id,
    agentKind: args.agentKind ?? 'codex',
    model: 'gpt-5.4',
    codexProductPromptDelivery: args.delivery,
    async send() {},
    async steer() {},
    async abort() {},
    async close() {},
    async *events() { yield* neverEndingIterator(); },
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver() {},
    isTurnRunning: () => false,
  };
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('application-owned session lifecycle', () => {
  it.each(['device-one', 'share:one'])('creates a visible application task on %s without a local engine', async deviceId => {
    const storage = createStorage(), handle = createHandle({ id: 'remote-visible' });
    handle.send = vi.fn(async () => {});
    handle.close = vi.fn(async () => {});
    const startDeviceAgentSession = vi.fn(async () => handle);
    const maker = new Maker({ agents: {}, storage, logger: createLogger(), startDeviceAgentSession });
    try {
      const session = await maker.createSession({ id: 'visible-client', agentKind: 'codex', workingDir: '/repo',
        model: 'm', providerId: 'openai', agentDeviceId: deviceId,
        [LOCAL_AGENT_CLIENT]: { agentDeviceId: deviceId, url: 'http://127.0.0.1:1/mcp/client',
          token: 'fixture', hostToolsOnly: true } });
      expect(session.sdkSessionId).toBe('remote-visible');
      expect(await storage.get('visible-client')).toMatchObject({ agentDeviceId: deviceId, agentKind: 'codex' });
      await session.send('hello');
      expect(handle.send).toHaveBeenCalledOnce();
      expect(startDeviceAgentSession).toHaveBeenCalledOnce();
      await expect(maker.createSession({ id: 'local-client', agentKind: 'codex', workingDir: '/repo', model: 'm',
        [LOCAL_AGENT_CLIENT]: { url: 'http://127.0.0.1:1/mcp/client', token: 'fixture', hostToolsOnly: true },
      })).rejects.toThrow('not registered');
    } finally { await maker.shutdown(); }
    expect(handle.close).toHaveBeenCalledOnce();
  });
  it('does not start an agent on another computer when preparation sets hard read-only access', async () => {
    const startDeviceAgentSession = vi.fn(async () => createHandle({ id: 'must-not-launch' }));
    const maker = new Maker({
      agents: {},
      storage: createStorage(),
      logger: createLogger(),
      startDeviceAgentSession,
      lifecycleHooks: { prepareStartOptions: (_, opts) => { opts.readOnlyTools = true; } },
    });
    try {
      await expect(maker.createSession({
        id: 'group-readonly', agentKind: 'codex', model: 'm', workingDir: '/repo', agentDeviceId: 'device-one',
      })).rejects.toThrow('Read-only project access requires a supported local engine');
      expect(startDeviceAgentSession).not.toHaveBeenCalled();
    } finally {
      await maker.shutdown();
    }
  });
  it('starts a device agent for a read-only project query without a local engine', async () => {
    const startDeviceAgentSession = vi.fn(async () => createHandle({ id: 'remote-query' }));
    const maker = new Maker({ agents: {}, storage: createStorage(), logger: createLogger(), startDeviceAgentSession });
    const query = { requested: false, imLazyWorktree: true };
    try {
      const session = await maker.createSession({
        id: 'remote-query-session', agentKind: 'codex', model: 'm', workingDir: '/tmp/scratch',
        agentDeviceId: 'provider-share:owner', readOnlyTools: true, imProjectQuery: query,
        projectDir: '/repo', extraDirs: ['/repo'],
      });
      expect(startDeviceAgentSession).toHaveBeenCalledWith(expect.objectContaining({
        agentKind: 'codex', deviceId: 'provider-share:owner',
        options: expect.objectContaining({
          agentDeviceId: 'provider-share:owner', readOnlyTools: true, imProjectQuery: query,
          projectDir: '/repo', extraDirs: ['/repo'],
        }),
      }));
      expect(session.imProjectQuery).toBe(query);
      await expect(maker.createSession({
        id: 'acp-query-session', agentKind: 'acp', model: 'm', workingDir: '/tmp/scratch',
        agentDeviceId: 'provider-share:owner', readOnlyTools: true, imProjectQuery: { requested: false },
      })).rejects.toThrow('Read-only project access requires a supported local engine');
      expect(startDeviceAgentSession).toHaveBeenCalledOnce();
    } finally { await maker.shutdown(); }
  });
  it('routes an application session to its selected device without requiring a local engine', async () => {
    const storage = createStorage(), handle = createHandle({ id: 'remote-native' });
    const startDeviceAgentSession = vi.fn(async () => handle);
    const maker = new Maker({ agents: {}, storage, logger: createLogger(), startDeviceAgentSession });
    const opts = { sessionId: 'remote-client', workingDir: '/repo', model: 'm', providerId: 'openai',
      [LOCAL_AGENT_CLIENT]: { agentDeviceId: 'share:one', url: 'http://127.0.0.1:1/mcp/client', token: 'fixture', hostToolsOnly: true } };
    const session = await maker.startLocalAgentSession('codex', opts);
    expect(startDeviceAgentSession).toHaveBeenCalledWith({ agentKind: 'codex', deviceId: 'share:one', options: opts });
    expect(session.sdkSessionId).toBe('remote-native');
    expect(await storage.list()).toEqual([]);
    await maker.shutdown();
  });

  it('closes only local application sessions for the requested engine and leaves device-hosted ones running', async () => {
    const storage = createStorage();
    const localCodexHandle = createHandle({ id: 'local-codex' });
    localCodexHandle.close = vi.fn(async () => {});
    const localClaudeHandle = createHandle({ id: 'local-claude' });
    localClaudeHandle.close = vi.fn(async () => {});
    const remoteCodexHandle = createHandle({ id: 'remote-codex' });
    remoteCodexHandle.close = vi.fn(async () => {});
    const maker = new Maker({
      agents: {
        codex: createAgent(async () => localCodexHandle),
        'claude-code': createAgent(async () => localClaudeHandle),
      },
      storage,
      logger: createLogger(),
      startDeviceAgentSession: async () => remoteCodexHandle,
    });
    try {
      await maker.startLocalAgentSession('codex', {
        sessionId: 'local-codex-app',
        workingDir: '/repo',
        model: 'm',
        [LOCAL_AGENT_CLIENT]: { url: 'http://127.0.0.1:1', token: 'fixture', hostToolsOnly: false },
      });
      await maker.startLocalAgentSession('claude-code', {
        sessionId: 'local-claude-app',
        workingDir: '/repo',
        model: 'm',
        [LOCAL_AGENT_CLIENT]: { url: 'http://127.0.0.1:1', token: 'fixture', hostToolsOnly: false },
      });
      await maker.startLocalAgentSession('codex', {
        sessionId: 'remote-codex-app',
        workingDir: '/repo',
        model: 'm',
        [LOCAL_AGENT_CLIENT]: { agentDeviceId: 'share:peer', url: 'http://127.0.0.1:1', token: 'fixture', hostToolsOnly: true },
      });

      await maker.closeLocalAgentSessionsForEngine('codex');
      expect(localCodexHandle.close).toHaveBeenCalledTimes(1);
      expect(localClaudeHandle.close).not.toHaveBeenCalled();
      expect(remoteCodexHandle.close).not.toHaveBeenCalled();
    } finally {
      await maker.shutdown();
    }
  });

  it('closes locally hosted sessions for the target engine without touching other engines or remote tasks', async () => {
    const storage = createStorage();
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    let closedAwaited = false;
    const hostedClaudeHandle = createHandle({ id: 'hosted-claude', agentKind: 'claude-code' });
    hostedClaudeHandle.close = vi.fn(async () => {
      await closeGate;
      closedAwaited = true;
    });
    const hostedCodexHandle = createHandle({ id: 'hosted-codex', agentKind: 'codex' });
    hostedCodexHandle.close = vi.fn(async () => {});
    const remoteClaudeHandle = createHandle({ id: 'remote-claude', agentKind: 'claude-code' });
    remoteClaudeHandle.close = vi.fn(async () => {});
    const maker = new Maker({
      agents: {
        'claude-code': createAgent(async () => hostedClaudeHandle),
        codex: createAgent(async () => hostedCodexHandle),
      },
      storage,
      logger: createLogger(),
      startDeviceAgentSession: async () => remoteClaudeHandle,
    });
    const deviceHosted = {
      workingDir: '/repo',
      extraDirs: [],
      writableDirs: [],
      platform: 'darwin' as const,
      shell: 'zsh',
      isGitRepo: false,
      tunnelUrl: 'http://127.0.0.1:1',
      tunnelToken: 't',
      mcpServers: [],
    };
    try {
      const hostedClaude = await maker.startHostedAgentSession('claude-code', {
        workingDir: '/shadow',
        model: 'm',
        deviceHosted,
      });
      const hostedCodex = await maker.startHostedAgentSession('codex', {
        workingDir: '/shadow',
        model: 'm',
        deviceHosted,
      });
      await maker.startLocalAgentSession('claude-code', {
        sessionId: 'remote-claude-app',
        workingDir: '/repo',
        model: 'm',
        [LOCAL_AGENT_CLIENT]: { agentDeviceId: 'share:peer', url: 'http://127.0.0.1:1', token: 'fixture', hostToolsOnly: true },
      });

      const teardown = maker.closeLocalAgentSessionsForEngine('claude-code');
      await Promise.resolve();
      expect(hostedClaudeHandle.close).toHaveBeenCalledTimes(1);
      expect(closedAwaited).toBe(false);
      releaseClose();
      await teardown;
      expect(closedAwaited).toBe(true);
      expect(hostedCodexHandle.close).not.toHaveBeenCalled();
      expect(remoteClaudeHandle.close).not.toHaveBeenCalled();

      await hostedClaude.close();
      expect(hostedClaudeHandle.close).toHaveBeenCalledTimes(1);
      await hostedCodex.close();
      expect(hostedCodexHandle.close).toHaveBeenCalledTimes(1);
    } finally {
      await maker.shutdown();
    }
  });

  it('keeps failed hosted closes retryable and drains pending local startups for the target engine', async () => {
    let releaseStorageCreate!: () => void;
    const storageCreateGate = new Promise<void>((resolve) => { releaseStorageCreate = resolve; });
    const baseStorage = createStorage();
    const storage: SessionStorage = {
      ...baseStorage,
      create: async (meta) => {
        await storageCreateGate;
        return baseStorage.create(meta);
      },
    };
    let hostedCloseAttempts = 0;
    const hostedHandle = createHandle({ id: 'hosted-retry', agentKind: 'claude-code' });
    hostedHandle.close = vi.fn(async () => {
      hostedCloseAttempts += 1;
      if (hostedCloseAttempts === 1) throw new Error('close_timeout');
    });
    const activeHandle = createHandle({ id: 'pending-active', agentKind: 'claude-code' });
    activeHandle.close = vi.fn(async () => {});
    let releaseLocalAppStart!: () => void;
    const localAppStartGate = new Promise<void>((resolve) => { releaseLocalAppStart = resolve; });
    const localAppHandle = createHandle({ id: 'pending-local-app', agentKind: 'claude-code' });
    localAppHandle.close = vi.fn(async () => {});
    let claudeStartCount = 0;
    const maker = new Maker({
      agents: {
        'claude-code': createAgent(async (opts) => {
          claudeStartCount += 1;
          if (opts.deviceHosted) return hostedHandle;
          if (opts[LOCAL_AGENT_CLIENT]) {
            await localAppStartGate;
            return localAppHandle;
          }
          return activeHandle;
        }),
      },
      storage,
      logger: createLogger(),
    });
    try {
      const hosted = await maker.startHostedAgentSession('claude-code', {
        workingDir: '/shadow',
        model: 'm',
        deviceHosted: {
          workingDir: '/repo',
          extraDirs: [],
          writableDirs: [],
          platform: 'darwin',
          shell: 'zsh',
          isGitRepo: false,
          tunnelUrl: 'http://127.0.0.1:1',
          tunnelToken: 't',
          mcpServers: [],
        },
      });
      await expect(hosted.close()).rejects.toThrow('close_timeout');
      expect(hostedHandle.close).toHaveBeenCalledTimes(1);

      const pendingActive = maker.createSession({
        id: 'late-active-claude',
        agentKind: 'claude-code',
        workingDir: '/repo',
        model: 'm',
      });
      const pendingLocalApp = maker.startLocalAgentSession('claude-code', {
        sessionId: 'late-local-app-claude',
        workingDir: '/repo',
        model: 'm',
        [LOCAL_AGENT_CLIENT]: { url: 'http://127.0.0.1:1', token: 'fixture', hostToolsOnly: false },
      });

      let drainFinished = false;
      const drain = maker.closeLocalAgentSessionsForEngine('claude-code').then(() => {
        drainFinished = true;
      });
      await Promise.resolve();
      expect(drainFinished).toBe(false);

      releaseStorageCreate();
      releaseLocalAppStart();
      await Promise.all([pendingActive, pendingLocalApp, drain]);

      expect(claudeStartCount).toBe(3);
      expect(hostedHandle.close).toHaveBeenCalledTimes(2);
      expect(localAppHandle.close).toHaveBeenCalledTimes(1);
      expect(maker.listActiveSessions().map((s) => s.id)).toContain('late-active-claude');

      await hosted.close();
      expect(hostedHandle.close).toHaveBeenCalledTimes(2);
    } finally {
      await maker.shutdown();
    }
  });
  it('stores the ordinary recovery mode from the first write for a visible application task', async () => {
    const storage = createStorage();
    const create = vi.spyOn(storage, 'create');
    const maker = new Maker({ agents: { codex: createAgent(async () => createHandle({ id: 'app-thread' })) },
      storage, logger: createLogger() });
    try {
      const session = await maker.createSession({ id: 'visible', agentKind: 'codex', workingDir: '/repo',
        permissionMode: 'bypassPermissions', model: 'm',
        [LOCAL_AGENT_CLIENT]: { url: 'http://127.0.0.1:1', token: 'invalid-fixture', hostToolsOnly: true } });
      expect(session.permissionModeState.mode).toBe('bypassPermissions');
      expect(create.mock.calls[0][0].permissionMode).toBe('ask');
      expect((await storage.get('visible'))?.permissionMode).toBe('ask');
    } finally {
      await maker.shutdown();
    }
  });

  it('uses normal continuation settlement without storing an application transcript in Cindy tasks', async () => {
    const storage = createStorage(), queue = createAsyncQueue<AgentEvent>();
    const handle = createHandle({ id: 'native-client' });
    handle.events = () => queue;
    handle.close = vi.fn(async () => { queue.end(); });
    handle.beginTurnContinuationWait = id => id === 7 ? 'active' : null;
    const maker = new Maker({ agents: { codex: createAgent(async () => handle) }, storage, logger: createLogger() });
    const session = await maker.startLocalAgentSession('codex', { sessionId: 'client', workingDir: '/repo', model: 'm',
      [LOCAL_AGENT_CLIENT]: { url: 'http://127.0.0.1:1', token: 'invalid-fixture', hostToolsOnly: false } });
    const observed: string[] = [];
    session.onEvent(event => { if (event.type === 'done') observed.push(session.getObservedCurrentTurnTerminal().kind); });
    await session.send('hello');
    queue.push({ type: 'done', turnContinuationId: 7, data: { status: 'completed' } });
    await vi.waitFor(() => expect(observed).toEqual(['none']));
    queue.push({ type: 'done', data: { status: 'completed' } });
    await vi.waitFor(() => expect(observed).toEqual(['none', 'done']));
    expect(session.sdkSessionId).toBe('native-client');
    expect(await storage.list()).toEqual([]);
    expect(maker.listActiveSessions()).toEqual([]);
    await maker.shutdown({ reason: 'account-boundary' });
    expect(handle.close).toHaveBeenCalledWith({ reason: 'account-boundary' });
  });

  it('closes an application handle that finishes starting after shutdown instead of publishing it', async () => {
    const ready = createDeferred<AgentSessionHandle>(), storage = createStorage();
    const handle = createHandle({ id: 'late-client' });
    handle.close = vi.fn(async () => {});
    const maker = new Maker({ agents: { codex: createAgent(() => ready.promise) }, storage, logger: createLogger() });
    const opening = maker.startLocalAgentSession('codex', { workingDir: '/repo', model: 'm',
      [LOCAL_AGENT_CLIENT]: { url: 'http://127.0.0.1:1', token: 'invalid-fixture', hostToolsOnly: true } });
    const rejected = expect(opening).rejects.toThrow('stopped');
    const stopping = maker.shutdown({ reason: 'account-boundary' });
    ready.resolve(handle);
    await stopping; await rejected;
    expect(handle.close).toHaveBeenCalledWith({ reason: 'account-boundary' });
    expect(await storage.list()).toEqual([]);
  });
});

describe('Maker local Pi package generation fence', () => {
  it.each(['disable', 'remove', 'update'])(
    'closes an in-flight local Pi startup before publish after %s',
    async () => {
      const started = createDeferred<AgentSessionHandle>();
      const handle = createHandle({ id: 'pi-thread', agentKind: 'pi' });
      handle.close = vi.fn(async () => undefined);
      const startSession = vi.fn(async () => started.promise);
      const storage = createStorage();
      const maker = new Maker({
        agents: { pi: createAgent(startSession, 'pi') },
        storage,
        logger: createLogger(),
      });
      const creating = maker.createSession({
        id: 'local-pi',
        agentKind: 'pi',
        workingDir: '/repo',
        model: 'pi-model',
      });
      await vi.waitFor(() => expect(startSession).toHaveBeenCalledTimes(1));

      maker.advanceLocalPiPackageRuntimeGeneration();
      started.resolve(handle);

      await expect(creating).rejects.toThrow('invalidated by a package change');
      expect(handle.close).toHaveBeenCalledWith({ reason: 'navigation' });
      expect(maker.listActiveSessions()).toEqual([]);
      expect(await storage.get('local-pi')).toBeNull();
    },
  );

  it('rolls back a task created after package generation changes inside storage.get', async () => {
    const baseStorage = createStorage();
    const getEntered = createDeferred();
    const allowGet = createDeferred();
    const storage: SessionStorage = {
      ...baseStorage,
      async get(id) {
        getEntered.resolve();
        await allowGet.promise;
        return baseStorage.get(id);
      },
    };
    const handle = createHandle({ id: 'pi-thread-get-race', agentKind: 'pi' });
    handle.close = vi.fn(async () => undefined);
    const maker = new Maker({
      agents: { pi: createAgent(vi.fn(async () => handle), 'pi') },
      storage,
      logger: createLogger(),
    });
    const creating = maker.createSession({
      id: 'get-race',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    });
    await getEntered.promise;
    maker.advanceLocalPiPackageRuntimeGeneration();
    allowGet.resolve();

    await expect(creating).rejects.toThrow('invalidated by a package change');
    expect(handle.close).toHaveBeenCalledWith({ reason: 'navigation' });
    expect(await storage.get('get-race')).toBeNull();
    expect(maker.listActiveSessions()).toEqual([]);
  });

  it('rolls back a task created while package generation changes inside storage.create', async () => {
    const baseStorage = createStorage();
    const createEntered = createDeferred();
    const allowCreate = createDeferred();
    const storage: SessionStorage = {
      ...baseStorage,
      async create(meta) {
        createEntered.resolve();
        await allowCreate.promise;
        return baseStorage.create(meta);
      },
    };
    const handle = createHandle({ id: 'pi-thread-created-race', agentKind: 'pi' });
    handle.close = vi.fn(async () => undefined);
    const maker = new Maker({
      agents: { pi: createAgent(vi.fn(async () => handle), 'pi') },
      storage,
      logger: createLogger(),
    });

    const creating = maker.createSession({
      id: 'created-during-race',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    });
    await createEntered.promise;
    maker.advanceLocalPiPackageRuntimeGeneration();
    allowCreate.resolve();

    await expect(creating).rejects.toThrow('invalidated by a package change');
    expect(handle.close).toHaveBeenCalledWith({ reason: 'navigation' });
    expect(await storage.get('created-during-race')).toBeNull();
    expect(maker.listActiveSessions()).toEqual([]);
  });

  it('preserves existing metadata when generation changes inside storage.update', async () => {
    const baseStorage = createStorage();
    await baseStorage.create({
      id: 'updated-during-race',
      agentKind: 'pi',
      workDir: '/repo',
      title: 'Existing Pi task',
      model: 'pi-model',
      sdkSessionId: 'pi-thread-existing',
    });
    const updateEntered = createDeferred();
    const allowUpdate = createDeferred();
    const storage: SessionStorage = {
      ...baseStorage,
      async update(id, patch) {
        updateEntered.resolve();
        await allowUpdate.promise;
        return baseStorage.update(id, patch);
      },
    };
    const handle = createHandle({ id: 'pi-thread-replacement', agentKind: 'pi' });
    handle.close = vi.fn(async () => undefined);
    const maker = new Maker({
      agents: { pi: createAgent(vi.fn(async () => handle), 'pi') },
      storage,
      logger: createLogger(),
    });

    const creating = maker.createSession({
      id: 'updated-during-race',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
      resumeSessionId: 'pi-thread-existing',
    });
    await updateEntered.promise;
    maker.advanceLocalPiPackageRuntimeGeneration();
    allowUpdate.resolve();

    await expect(creating).rejects.toThrow('invalidated by a package change');
    expect(await storage.get('updated-during-race')).toMatchObject({
      title: 'Existing Pi task',
      sdkSessionId: 'pi-thread-existing',
    });
    expect(maker.listActiveSessions()).toEqual([]);
  });

  it('rejects a mutation during async onStartSucceeded without closing unpublished task ownership', async () => {
    const hookEntered = createDeferred();
    const allowHook = createDeferred();
    const onClose = vi.fn();
    const handle = createHandle({ id: 'pi-thread-hook-race', agentKind: 'pi' });
    handle.close = vi.fn(async () => undefined);
    const storage = createStorage();
    const maker = new Maker({
      agents: { pi: createAgent(vi.fn(async () => handle), 'pi') },
      storage,
      logger: createLogger(),
      lifecycleHooks: {
        async onStartSucceeded() {
          hookEntered.resolve();
          await allowHook.promise;
        },
        onClose,
      },
    });

    const creating = maker.createSession({
      id: 'hook-race',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    });
    await hookEntered.promise;
    maker.advanceLocalPiPackageRuntimeGeneration();
    allowHook.resolve();

    await expect(creating).rejects.toThrow('invalidated by a package change');
    expect(handle.close).toHaveBeenCalledWith({ reason: 'navigation' });
    expect(onClose).not.toHaveBeenCalled();
    expect(await storage.get('hook-race')).toBeNull();
    expect(maker.listActiveSessions()).toEqual([]);
  });

  it('does not publish a remote Worker whose release patch is rejected during startup', async () => {
    const entered = createDeferred();
    const released = createDeferred();
    const handle = createHandle({ id: 'released-during-start' });
    handle.setVendorOptions = vi.fn(async () => { throw new Error('release patch rejected'); });
    const storage = createStorage();
    const maker = new Maker({
      agents: { codex: createAgent(async () => handle) }, storage, logger: createLogger(),
      lifecycleHooks: {
        async onStartSucceeded() { entered.resolve(); await released.promise; },
        async beforeSessionPublish(session) { await session.setVendorOptions({ orcaRemoteWorker: false }); },
      },
    });
    const create = () => maker.createSession({ id: 'startup-release', agentKind: 'codex',
      workingDir: '/repo', model: 'm', vendorOptions: { orcaRemoteWorker: true } });
    try {
      const starting = create();
      await entered.promise;
      released.resolve();
      await expect(starting).rejects.toThrow('release patch rejected');
      expect(maker.getSession('startup-release')).toBeUndefined();
      expect(await storage.get('startup-release')).toBeNull();
    } finally { await maker.shutdown(); }
  });

  it('publishes a local Pi startup when generation stays unchanged across async hooks', async () => {
    const allowHook = createDeferred();
    const handle = createHandle({ id: 'pi-thread-current', agentKind: 'pi' });
    const maker = new Maker({
      agents: { pi: createAgent(vi.fn(async () => handle), 'pi') },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: { onStartSucceeded: async () => allowHook.promise },
    });
    const creating = maker.createSession({
      id: 'current-local-pi',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    });
    allowHook.resolve();

    await expect(creating).resolves.toBeInstanceOf(Session);
    expect(maker.listActiveSessions()).toHaveLength(1);
  });

  it('preserves an existing task sdkSessionId when its replacement startup becomes stale', async () => {
    const storage = createStorage();
    await storage.create({
      id: 'existing-local-pi',
      agentKind: 'pi',
      workDir: '/repo',
      title: 'Existing Pi task',
      model: 'pi-model',
      sdkSessionId: 'pi-thread-existing',
    });
    const started = createDeferred<AgentSessionHandle>();
    const staleHandle = createHandle({ id: 'pi-thread-stale', agentKind: 'pi' });
    staleHandle.close = vi.fn(async () => undefined);
    const startSession = vi.fn(async () => started.promise);
    const maker = new Maker({
      agents: { pi: createAgent(startSession, 'pi') },
      storage,
      logger: createLogger(),
    });
    const creating = maker.createSession({
      id: 'existing-local-pi',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
      resumeSessionId: 'pi-thread-existing',
    });
    await vi.waitFor(() => expect(startSession).toHaveBeenCalledTimes(1));

    maker.advanceLocalPiPackageRuntimeGeneration();
    started.resolve(staleHandle);

    await expect(creating).rejects.toThrow('invalidated by a package change');
    expect(staleHandle.close).toHaveBeenCalledWith({ reason: 'navigation' });
    expect(await storage.get('existing-local-pi')).toMatchObject({
      title: 'Existing Pi task',
      sdkSessionId: 'pi-thread-existing',
    });
    expect(maker.listActiveSessions()).toEqual([]);
  });

  it.each([
    ['remote', { remoteHostId: 'ssh-host' }],
    ['Review', { reviewMode: true as const }],
  ])('does not fence an in-flight %s Pi startup', async (_label, boundary) => {
    const started = createDeferred<AgentSessionHandle>();
    const handle = createHandle({ id: 'pi-thread', agentKind: 'pi' });
    handle.close = vi.fn(async () => undefined);
    const startSession = vi.fn(async () => started.promise);
    const maker = new Maker({
      agents: { pi: createAgent(startSession, 'pi') },
      storage: createStorage(),
      logger: createLogger(),
    });
    const creating = maker.createSession({
      id: 'excluded-pi',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
      ...boundary,
    });
    await vi.waitFor(() => expect(startSession).toHaveBeenCalledTimes(1));

    maker.advanceLocalPiPackageRuntimeGeneration();
    started.resolve(handle);

    await expect(creating).resolves.toBeInstanceOf(Session);
    expect(handle.close).not.toHaveBeenCalled();
    expect(maker.listActiveSessions()).toHaveLength(1);
  });
});

describe('Maker user prompt revision fence', () => {
  function createFencedMaker(
    startSession: Parameters<typeof createAgent>[0],
    revision: { current: string | null },
    hooks?: { getCodexHistoryHasProductPrompt?: (sessionId: string) => boolean | undefined | Promise<boolean | undefined> },
  ) {
    return new Maker({
      agents: { codex: createAgent(startSession, 'codex') },
      storage: createStorage(),
      logger: createLogger(),
      startupPromptRevision: () => revision.current,
      lifecycleHooks: hooks && hooks.getCodexHistoryHasProductPrompt
        ? { getCodexHistoryHasProductPrompt: hooks.getCodexHistoryHasProductPrompt }
        : undefined,
    });
  }

  it('retires a published local codex startup after the stored prompt revision changes mid-flight', async () => {
    const started = createDeferred<AgentSessionHandle>();
    const handle = createHandle({ id: 'cx-thread', agentKind: 'codex' });
    handle.close = vi.fn(async () => undefined);
    const startSession = vi.fn(async () => started.promise);
    const revision = { current: 'rev-1' as string | null };
    const maker = createFencedMaker(startSession, revision);
    const creating = maker.createSession({
      id: 'local-cx',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      startupUserPromptRevision: 'rev-1',
    });
    await vi.waitFor(() => expect(startSession).toHaveBeenCalledTimes(1));

    revision.current = 'rev-2';
    started.resolve(handle);

    const session = await creating;
    expect(session.id).toBe('local-cx');
    await vi.waitFor(() => expect(handle.close).toHaveBeenCalled());
    await vi.waitFor(() => expect(maker.listActiveSessions()).toEqual([]));
  });

  it('notifies the host when the fence retires a stale startup so engine cleanup can run', async () => {
    const handle = createHandle({ id: 'cx-stale-hook', agentKind: 'codex' });
    handle.close = vi.fn(async () => undefined);
    const onStaleStartupPromptRetired = vi.fn();
    const revision = { current: 'rev-2' as string | null };
    const maker = createFencedMaker(vi.fn(async () => handle), revision);
    maker.onStaleStartupPromptRetired = onStaleStartupPromptRetired;
    const session = await maker.createSession({
      id: 'local-cx-stale-hook',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      startupUserPromptRevision: 'rev-1',
    });
    expect(session.id).toBe('local-cx-stale-hook');
    await vi.waitFor(() => expect(onStaleStartupPromptRetired).toHaveBeenCalledWith(session));
    await vi.waitFor(() => expect(handle.close).toHaveBeenCalled());
  });

  it('voids the codex history marker for the runtime rebuilt after a stale startup', async () => {
    const staleHandle = createHandle({ id: 'cx-stale-void', agentKind: 'codex' });
    staleHandle.close = vi.fn(async () => undefined);
    const rebuiltHandle = createHandle({ id: 'cx-stale-void', agentKind: 'codex' });
    const startSession = vi.fn()
      .mockResolvedValueOnce(staleHandle)
      .mockResolvedValueOnce(rebuiltHandle);
    const revision = { current: 'rev-2' as string | null };
    const maker = createFencedMaker(startSession, revision);
    await maker.createSession({
      id: 'local-cx-void',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      startupUserPromptRevision: 'rev-1',
    });
    await vi.waitFor(() => expect(staleHandle.close).toHaveBeenCalled());
    await vi.waitFor(() => expect(maker.getSession('local-cx-void')).toBeUndefined());
    await maker.createSession({
      id: 'local-cx-void',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      codexHistoryHasProductPrompt: true,
    });
    expect(startSession.mock.calls[1][0]).toMatchObject({ codexHistoryHasProductPrompt: false });
  });

  it('retires the stale runtime before awaiting the stale-marker cleanup', async () => {
    const handle = createHandle({ id: 'cx-stale-order', agentKind: 'codex' });
    handle.close = vi.fn(async () => undefined);
    const revision = { current: 'rev-2' as string | null };
    const maker = createFencedMaker(vi.fn(async () => handle), revision);
    let releaseCleanup: () => void = () => {};
    const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve; });
    const closeReasonAtCleanup = vi.fn();
    maker.onStaleStartupPromptRetired = session => {
      closeReasonAtCleanup(maker.getSessionCloseReason(session));
      return cleanupGate;
    };
    const creating = maker.createSession({
      id: 'local-cx-stale-order',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      startupUserPromptRevision: 'rev-1',
    });
    await vi.waitFor(() => expect(closeReasonAtCleanup).toHaveBeenCalledWith('runtime-refresh'));
    releaseCleanup();
    await creating;
    await vi.waitFor(() => expect(handle.close).toHaveBeenCalled());
  });

  it('keeps the voided codex marker override across a failed replacement start', async () => {
    const staleHandle = createHandle({ id: 'cx-stale-retry', agentKind: 'codex' });
    staleHandle.close = vi.fn(async () => undefined);
    const failedHandle = createHandle({ id: 'cx-stale-retry', agentKind: 'codex' });
    const rebuiltHandle = createHandle({ id: 'cx-stale-retry', agentKind: 'codex' });
    const startSession = vi.fn()
      .mockResolvedValueOnce(staleHandle)
      .mockRejectedValueOnce(new Error('transient codex failure'))
      .mockResolvedValueOnce(rebuiltHandle)
      .mockResolvedValueOnce(rebuiltHandle);
    const revision = { current: 'rev-2' as string | null };
    const marker = { persisted: true as boolean | undefined };
    const maker = createFencedMaker(startSession, revision, {
      getCodexHistoryHasProductPrompt: async () => marker.persisted,
    });
    maker.onStaleStartupPromptRetired = () => Promise.reject(new Error('marker clear failed'));
    await maker.createSession({
      id: 'local-cx-retry',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      startupUserPromptRevision: 'rev-1',
    });
    await vi.waitFor(() => expect(staleHandle.close).toHaveBeenCalled());
    await vi.waitFor(() => expect(maker.getSession('local-cx-retry')).toBeUndefined());
    await expect(maker.createSession({
      id: 'local-cx-retry',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      resumeSessionId: 'cx-thread-retry',
    })).rejects.toThrow('transient codex failure');
    expect(startSession.mock.calls[1][0]).toMatchObject({ codexHistoryHasProductPrompt: false });
    const rebuilt = await maker.createSession({
      id: 'local-cx-retry',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      resumeSessionId: 'cx-thread-retry',
    });
    expect(startSession.mock.calls[2][0]).toMatchObject({ codexHistoryHasProductPrompt: false });
    await maker.closeSession('local-cx-retry');
    await vi.waitFor(() => expect(maker.getSession('local-cx-retry')).toBeUndefined());
    void rebuilt;
    await maker.createSession({
      id: 'local-cx-retry',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      resumeSessionId: 'cx-thread-retry',
    });
    expect(startSession.mock.calls[3][0]).toMatchObject({ codexHistoryHasProductPrompt: true });
  });

  it('leaves the revision unset for local starts whose boundary read no prompt, instead of claiming the current one', async () => {
    const handle = createHandle({ id: 'cx-unpinned', agentKind: 'codex' });
    handle.close = vi.fn(async () => undefined);
    const revision = { current: 'rev-1' as string | null };
    const maker = createFencedMaker(vi.fn(async () => handle), revision);
    const session = await maker.createSession({
      id: 'local-cx-unpinned',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
    });
    expect(session.startupUserPromptRevision).toBeNull();
    revision.current = 'rev-2';
    expect(maker.getSession('local-cx-unpinned')).toBe(session);
    expect(handle.close).not.toHaveBeenCalled();
  });

  it('pins the revision the lifecycle stamped during prepareStartOptions, not the pre-hook read', async () => {
    const handle = createHandle({ id: 'cx-hydrated', agentKind: 'codex' });
    handle.close = vi.fn(async () => undefined);
    const revision = { current: 'rev-uninitialized' as string | null };
    const maker = new Maker({
      agents: { codex: createAgent(vi.fn(async () => handle), 'codex') },
      storage: createStorage(),
      logger: createLogger(),
      startupPromptRevision: () => revision.current,
      lifecycleHooks: {
        prepareStartOptions: (_sessionId, options) => {
          revision.current = 'rev-initialized';
          options.startupUserPromptRevision = 'rev-initialized';
        },
      },
    });
    const session = await maker.createSession({
      id: 'local-cx-hydrated',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
    });
    expect(session.startupUserPromptRevision).toBe('rev-initialized');
    expect(handle.close).not.toHaveBeenCalled();
  });

  it('awaits the cold codex marker sweep before reading the resume marker', async () => {
    const handle = createHandle({ id: 'cx-resume-sweep', agentKind: 'codex' });
    handle.close = vi.fn(async () => undefined);
    const order: string[] = [];
    let releaseSweep: () => void = () => {};
    const sweepGate = new Promise<void>(resolve => { releaseSweep = resolve; });
    const markerRead = vi.fn(async () => {
      order.push('marker-read');
      return false;
    });
    const maker = new Maker({
      agents: { codex: createAgent(vi.fn(async () => handle), 'codex') },
      storage: createStorage(),
      logger: createLogger(),
      whenColdCodexMarkerSweepSettled: async () => {
        order.push('sweep-start');
        await sweepGate;
        order.push('sweep-done');
      },
      lifecycleHooks: { getCodexHistoryHasProductPrompt: markerRead },
    });
    const creating = maker.createSession({
      id: 'local-cx-resume-sweep',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      resumeSessionId: 'cx-thread-sweep',
    });
    await vi.waitFor(() => expect(order).toContain('sweep-start'));
    expect(order).not.toContain('marker-read');
    releaseSweep();
    await creating;
    expect(order).toEqual(['sweep-start', 'sweep-done', 'marker-read']);
    expect(markerRead).toHaveBeenCalledExactlyOnceWith('local-cx-resume-sweep');
  });

  it('keeps the cold codex marker barrier and marker read to local ordinary resumes only', async () => {
    const handle = createHandle({ id: 'cx-unrelated', agentKind: 'codex' });
    handle.close = vi.fn(async () => undefined);
    const sweep = vi.fn(async () => undefined);
    const markerRead = vi.fn(async () => true);
    const maker = new Maker({
      agents: { codex: createAgent(vi.fn(async () => handle), 'codex') },
      storage: createStorage(),
      logger: createLogger(),
      whenColdCodexMarkerSweepSettled: sweep,
      lifecycleHooks: { getCodexHistoryHasProductPrompt: markerRead },
    });
    await maker.createSession({
      id: 'review-cx',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      resumeSessionId: 'thread-review-cx',
      reviewMode: true,
    });
    expect(sweep).not.toHaveBeenCalled();
    expect(markerRead).not.toHaveBeenCalled();
    await maker.createSession({
      id: 'local-cx',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      resumeSessionId: 'thread-local-cx',
      startupUserPromptRevision: 'rev-1',
    });
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(markerRead).toHaveBeenCalledExactlyOnceWith('local-cx');
  });

  it('derives both local prompt predicates from the same start shape', () => {
    const ordinary = { agentKind: 'codex' as const };
    expect(startReadsLocalStartupUserPrompt(ordinary)).toBe(true);
    expect(resumeReadsLocalCodexHistoryMarker(ordinary)).toBe(true);
    for (const shape of [
      { agentKind: 'codex' as const, remoteHostId: 'other-box' },
      { agentKind: 'codex' as const, agentDeviceId: 'device-1' },
      { agentKind: 'codex' as const, reviewMode: true as const },
      { agentKind: 'acp' as const },
    ]) {
      expect(startReadsLocalStartupUserPrompt(shape)).toBe(false);
      expect(resumeReadsLocalCodexHistoryMarker(shape)).toBe(false);
    }
    expect(resumeReadsLocalCodexHistoryMarker(ordinary, true)).toBe(false);
    expect(startReadsLocalStartupUserPrompt({ ...ordinary, consumesStartupUserPrompt: false })).toBe(false);
    expect(startReadsLocalStartupUserPrompt({ agentKind: 'pi' })).toBe(true);
    expect(resumeReadsLocalCodexHistoryMarker({ agentKind: 'pi' })).toBe(false);
  });

  it('keeps prompt-independent bot starts out of the user-prompt fence', async () => {
    const handle = createHandle({ id: 'bot-thread', agentKind: 'codex' });
    handle.close = vi.fn(async () => undefined);
    const revision = { current: 'rev-2' as string | null };
    const maker = createFencedMaker(vi.fn(async () => handle), revision);
    const session = await maker.createSession({
      id: 'local-bot',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      botRuntimeProfile: {} as never,
      startupUserPromptRevision: 'rev-1',
    });
    expect(session.id).toBe('local-bot');
    await vi.waitFor(() => expect(session.getStatus()).toBe('active'));
    expect(handle.close).not.toHaveBeenCalled();
    expect(maker.isIsolatedBotSession('local-bot')).toBe(true);
    session.close();
    await vi.waitFor(() => expect(maker.isIsolatedBotSession('local-bot')).toBe(false));
  });

  it('registers bot isolation from start options hydrated by the lifecycle hook', async () => {
    const handle = createHandle({ id: 'bot-hydrated-thread', agentKind: 'codex' });
    const close = vi.spyOn(handle, 'close');
    const maker = new Maker({
      agents: { codex: createAgent(vi.fn(async () => handle), 'codex') },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: (_sessionId, options) => { options.botRuntimeProfile = {} as never; },
      },
    });
    const session = await maker.createSession({
      id: 'local-bot-hydrated',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
    });
    await vi.waitFor(() => expect(session.getStatus()).toBe('active'));
    expect(maker.isIsolatedBotSession('local-bot-hydrated')).toBe(true);
    expect(close).not.toHaveBeenCalled();
    session.close();
    await vi.waitFor(() => expect(maker.isIsolatedBotSession('local-bot-hydrated')).toBe(false));
  });

  it('marks ordinary sessions as non-isolated-bot for the retirement sweep', async () => {
    const handle = createHandle({ id: 'cx-plain', agentKind: 'codex' });
    const maker = new Maker({
      agents: { codex: createAgent(vi.fn(async () => handle), 'codex') },
      storage: createStorage(),
      logger: createLogger(),
    });
    const session = await maker.createSession({
      id: 'local-plain',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
    });
    await vi.waitFor(() => expect(session.getStatus()).toBe('active'));
    expect(maker.isIsolatedBotSession('local-plain')).toBe(false);
    expect(maker.isIsolatedBotSession('unknown-id')).toBe(false);
  });

  it('publishes a local codex startup when the stored prompt revision stays unchanged', async () => {
    const handle = createHandle({ id: 'cx-thread-ok', agentKind: 'codex' });
    const close = vi.spyOn(handle, 'close');
    const revision = { current: 'rev-1' as string | null };
    const maker = createFencedMaker(vi.fn(async () => handle), revision);
    const session = await maker.createSession({
      id: 'local-cx-ok',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      startupUserPromptRevision: 'rev-1',
    });
    expect(session.id).toBe('local-cx-ok');
    expect(close).not.toHaveBeenCalled();
  });

  it('fails open to the startup when the host cannot resolve the stored revision', async () => {
    const handle = createHandle({ id: 'cx-thread-unknown', agentKind: 'codex' });
    const close = vi.spyOn(handle, 'close');
    const maker = new Maker({
      agents: { codex: createAgent(vi.fn(async () => handle), 'codex') },
      storage: createStorage(),
      logger: createLogger(),
      startupPromptRevision: () => null,
    });
    const session = await maker.createSession({
      id: 'local-cx-unknown',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      startupUserPromptRevision: 'rev-1',
    });
    expect(session.id).toBe('local-cx-unknown');
    expect(close).not.toHaveBeenCalled();
  });

  it('treats engine kinds added later as startup-prompt consumers and fences them', async () => {
    const handle = createHandle({ id: 'future-thread', agentKind: 'codex' });
    handle.close = vi.fn(async () => undefined);
    const revision = { current: 'rev-2' as string | null };
    const maker = new Maker({
      agents: { 'future-engine': createAgent(vi.fn(async () => handle), 'codex') } as never,
      storage: createStorage(),
      logger: createLogger(),
      startupPromptRevision: () => revision.current,
    });
    await maker.createSession({
      id: 'local-future',
      agentKind: 'future-engine',
      workingDir: '/repo',
      model: 'm',
      startupUserPromptRevision: 'rev-1',
    } as unknown as Parameters<typeof maker.createSession>[0]);
    await vi.waitFor(() => expect(handle.close).toHaveBeenCalled());
  });

  it('retires a startup whose snapshot predates a save made during preflight', async () => {
    const handle = createHandle({ id: 'cx-preflight', agentKind: 'codex' });
    handle.close = vi.fn(async () => undefined);
    const revision = { current: 'rev-1' as string | null };
    const maker = createFencedMaker(vi.fn(async () => handle), revision);
    revision.current = 'rev-2';
    const session = await maker.createSession({
      id: 'local-cx-preflight',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'cx-model',
      userPrompt: 'stale preflight snapshot',
      startupUserPromptRevision: 'rev-1',
    });
    expect(session.id).toBe('local-cx-preflight');
    await vi.waitFor(() => expect(handle.close).toHaveBeenCalled());
    await vi.waitFor(() => expect(maker.listActiveSessions()).toEqual([]));
  });
});

describe('Maker initial plan persistence', () => {
  it.each(['xd', null, undefined])('stores initial provider %s with the new task', async (providerId) => {
    const storage = createStorage();
    const handle = createHandle({ id: 'provider-handle' });
    const maker = new Maker({ agents: { codex: createAgent(async () => handle) }, storage, logger: createLogger() });
    try {
      const session = await maker.createSession({ agentKind: 'codex', workingDir: '/repo', model: 'm', providerId });
      expect(await storage.get(session.id)).toMatchObject({ providerId });
    } finally { await maker.shutdown(); }
  });

  it.each([true, false, undefined])('stores initial plan mode %s with the new task', async (planMode) => {
    const storage = createStorage();
    const create = vi.spyOn(storage, 'create');
    const update = vi.spyOn(storage, 'update');
    const maker = new Maker({
      agents: { codex: createAgent(async () => createHandle({ id: 'plan-handle' })) },
      storage,
      logger: createLogger(),
    });
    try {
      const session = await maker.createSession({
        agentKind: 'codex', workingDir: '/repo', model: 'm', planMode,
      });
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].planMode).toBe(planMode);
      expect((await storage.get(session.id))?.planMode).toBe(planMode);
      expect(update).not.toHaveBeenCalled();
    } finally {
      await maker.shutdown();
    }
  });

  it.each(['codex', 'claude-code', 'pi'] as const)(
    'cleans up %s after a failed plan-bearing insert and permits retry without an orphan',
    async (agentKind) => {
      const close = vi.fn(async () => undefined);
      const start = vi.fn(async () => ({ ...createHandle({ id: 'plan-handle', agentKind }), close }));
      const storage = createStorage();
      const create = storage.create.bind(storage);
      const insert = vi.spyOn(storage, 'create')
        .mockRejectedValueOnce(new Error('storage unavailable'))
        .mockImplementation(create);
      const maker = new Maker({ agents: { [agentKind]: createAgent(start, agentKind) }, storage, logger: createLogger() });
      const opts: CreateSessionOptions = { agentKind, workingDir: '/repo', model: 'm', planMode: true, providerId: 'xd' };
      try {
        await expect(maker.createSession(opts)).rejects.toThrow('storage unavailable');
        expect(insert.mock.calls[0][0].planMode).toBe(true);
        expect(close).toHaveBeenCalledTimes(1);
        expect(maker.listActiveSessions()).toEqual([]);
        expect(await storage.list()).toEqual([]);
        const session = await maker.createSession(opts);
        expect(await storage.list()).toEqual([expect.objectContaining({ id: session.id, planMode: true, providerId: 'xd' })]);
        expect(maker.listActiveSessions()).toHaveLength(1);
      } finally {
        await maker.shutdown();
      }
    },
  );
});

describe('Maker session creation singleflight', () => {
  it('persists the durable resume id while exposing a distinct transient request id', async () => {
    const storage = createStorage();
    const handle = { ...createHandle({ id: 'sdk-source', agentKind: 'claude-code' }), requestSessionId: 'sdk-unaccepted-fork' };
    const maker = new Maker({
      agents: { 'claude-code': createAgent(async () => handle, 'claude-code') },
      storage, logger: createLogger(),
    });
    const session = await maker.createSession({ id: 'fork-task', agentKind: 'claude-code', workingDir: '/fixture', model: 'grok-4.6' });
    expect(session.sdkSessionId).toBe('sdk-source');
    expect(session.requestSessionId).toBe('sdk-unaccepted-fork');
    expect((await storage.get('fork-task'))?.sdkSessionId).toBe('sdk-source');
    await maker.closeSession('fork-task');
    expect((await storage.get('fork-task'))?.sdkSessionId).toBe('sdk-source');
  });

  it('reports the effective runtime cwd when recovering an existing task elsewhere', async () => {
    const storage = createStorage();
    await storage.create({ id: 'recovered-cwd', agentKind: 'codex', workDir: '/original', title: 'Existing task', model: 'test-model' });
    const startSession = vi.fn(async () => createHandle({ id: 'recovered-native' }));
    const maker = new Maker({ agents: { codex: createAgent(startSession) }, storage, logger: createLogger() });
    const session = await maker.createSession({ id: 'recovered-cwd', agentKind: 'codex', workingDir: '/conversation', model: 'test-model' });
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ workingDir: '/conversation' }));
    expect(session.workDir).toBe('/conversation');
    expect((await storage.get('recovered-cwd'))?.workDir).toBe('/original');
  });

  it('binds each rebuilt business session to a fresh runtime instance id', async () => {
    const seenInstanceIds: string[] = [];
    const startSession = vi.fn(async (opts: CreateSessionOptions) => {
      seenInstanceIds.push(opts.sessionInstanceId ?? '');
      return createHandle({ id: `thread-${seenInstanceIds.length}` });
    });
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
    });
    const options: CreateSessionOptions = {
      id: 'session-rebuilt',
      sessionInstanceId: 'caller-must-not-control-this',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
    };

    const first = await maker.createSession(options);
    expect(first.instanceId).toBe(seenInstanceIds[0]);
    expect(first.instanceId).not.toBe('caller-must-not-control-this');

    await maker.closeSession(options.id!);
    const second = await maker.createSession(options);

    expect(second.instanceId).toBe(seenInstanceIds[1]);
    expect(second.instanceId).not.toBe(first.instanceId);
  });

  it('shares one startup when the same business session is restored concurrently', async () => {
    let resolveStart!: (handle: AgentSessionHandle) => void;
    const startPending = new Promise<AgentSessionHandle>((resolve) => {
      resolveStart = resolve;
    });
    const startSession = vi.fn(() => startPending);
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
    });
    const created = vi.fn();
    maker.on((event) => {
      if (event.type === 'session:created') created(event.session);
    });
    const options: CreateSessionOptions = {
      id: 'session-1',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
      resumeSessionId: 'thread-1',
    };

    const preferences = { userPrompt: 'Original caller prompt', makerMemoryEnabled: true };
    const first = maker.createSession({ ...options, hostStartupPreferences: preferences });
    const second = maker.createSession({ ...options, hostStartupPreferences: { makerMemoryEnabled: false } });

    expect(startSession).toHaveBeenCalledTimes(1);
    resolveStart(createHandle({ id: 'thread-1' }));
    const [firstSession, secondSession] = await Promise.all([first, second]);

    expect(firstSession.hostStartupPreferences).toEqual(preferences);
    preferences.makerMemoryEnabled = false;
    const existingSession = await maker.createSession(options);
    expect(existingSession.hostStartupPreferences).toMatchObject({ userPrompt: 'Original caller prompt', makerMemoryEnabled: true });
    expect(secondSession).toBe(firstSession);
    expect(maker.listActiveSessions()).toEqual([firstSession]);
    expect(created).toHaveBeenCalledTimes(1);
    expect(created).toHaveBeenCalledWith(firstSession);
  });

  it('freezes the startup preferences captured by the host lifecycle', async () => {
    const preferences = { userPrompt: 'host authority', makerMemoryEnabled: true };
    const startSession = vi.fn(async () => createHandle({ id: 'thread-host-preferences' }));
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: { prepareStartOptions: (_id, opts) => { opts.hostStartupPreferences = preferences; } },
    });
    const session = await maker.createSession({ id: 'host-preferences', agentKind: 'codex',
      workingDir: '/repo', model: 'gpt-5.4' });
    expect(session.hostStartupPreferences).toEqual({ userPrompt: 'host authority', makerMemoryEnabled: true });
    preferences.userPrompt = 'changed later';
    expect(session.hostStartupPreferences?.userPrompt).toBe('host authority');
  });

  it('clears a failed startup so the same business session can be retried', async () => {
    const startupError = new Error('start failed');
    const startSession = vi.fn()
      .mockRejectedValueOnce(startupError)
      .mockResolvedValueOnce(createHandle({ id: 'thread-recovered' }));
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
    });
    const options: CreateSessionOptions = {
      id: 'session-1',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
      resumeSessionId: 'thread-1',
    };

    const first = maker.createSession(options);
    const joined = maker.createSession({ ...options });
    await expect(Promise.all([first, joined])).rejects.toBe(startupError);
    expect(startSession).toHaveBeenCalledTimes(1);
    expect(maker.listActiveSessions()).toEqual([]);

    await expect(maker.createSession({ ...options })).resolves.toBeInstanceOf(Session);
    expect(startSession).toHaveBeenCalledTimes(2);
  });

  it('closes the agent handle when session storage fails (non-Codex/PI path)', async () => {
    const closeSpy = vi.fn(async () => undefined);
    const startSession = vi.fn(async () => {
      const h = createHandle({ id: 'pi-handle', agentKind: 'pi' });
      h.close = closeSpy;
      return h;
    });
    const storage = createStorage();
    const origCreate = storage.create;
    storage.create = vi.fn(async () => {
      throw new Error('db lock');
    });
    const maker = new Maker({
      agents: { pi: createAgent(startSession, 'pi') },
      storage,
      logger: createLogger(),
    });
    const options: CreateSessionOptions = {
      id: 'session-storage-fail',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    };

    await expect(maker.createSession(options)).rejects.toThrow('db lock');
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(startSession).toHaveBeenCalledTimes(1);
    void origCreate;
  });

  it('blocks a replacement spawn until an unpublished handle is confirmed closed', async () => {
    let cleanupCanSucceed = false;
    const firstClose = vi.fn(async () => {
      if (!cleanupCanSucceed) throw new Error('termination unconfirmed');
    });
    const firstHandle = createHandle({ id: 'pi-orphan', agentKind: 'pi' });
    firstHandle.close = firstClose;
    const replacementHandle = createHandle({ id: 'pi-replacement', agentKind: 'pi' });
    const startSession = vi.fn()
      .mockResolvedValueOnce(firstHandle)
      .mockResolvedValueOnce(replacementHandle);
    const storage = createStorage();
    const originalCreate = storage.create;
    storage.create = vi
      .fn()
      .mockRejectedValueOnce(new Error('db lock'))
      .mockImplementation((input) => originalCreate.call(storage, input));
    const maker = new Maker({
      agents: { pi: createAgent(startSession, 'pi') },
      storage,
      logger: createLogger(),
    });
    const options: CreateSessionOptions = {
      id: 'session-storage-cleanup-fail',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    };

    await expect(maker.createSession(options)).rejects.toThrow('db lock');
    const pendingCleanup = await maker.createSession(options).catch(error => error);
    expect(pendingCleanup).toBeInstanceOf(SessionCreationCleanupPendingError);
    expect(pendingCleanup.cause).toMatchObject({ message: 'termination unconfirmed' });
    expect(startSession).toHaveBeenCalledTimes(1);

    cleanupCanSucceed = true;
    await expect(maker.createSession(options)).resolves.toBeInstanceOf(Session);
    expect(firstClose).toHaveBeenCalledTimes(3);
    expect(startSession).toHaveBeenCalledTimes(2);
  });

  it('retries quarantined unpublished handles during shutdown and remains idempotent', async () => {
    let cleanupCanSucceed = false;
    const close = vi.fn(async () => {
      if (!cleanupCanSucceed) throw new Error('termination unconfirmed');
    });
    const failedHandle = createHandle({ id: 'pi-orphan', agentKind: 'pi' });
    failedHandle.close = close;
    const storage = createStorage();
    storage.create = vi.fn(async () => {
      throw new Error('db lock');
    });
    const maker = new Maker({
      agents: { pi: createAgent(async () => failedHandle, 'pi') },
      storage,
      logger: createLogger(),
    });
    const options: CreateSessionOptions = {
      id: 'session-shutdown-cleanup',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    };

    await expect(maker.createSession(options)).rejects.toThrow('db lock');
    expect(close).toHaveBeenCalledTimes(1);

    cleanupCanSucceed = true;
    await maker.shutdown();
    await maker.shutdown();

    expect(close).toHaveBeenCalledTimes(2);
  });

  it('reclaims a cleanup entry registered after shutdown begins', async () => {
    const storageStarted = createDeferred();
    const storageGate = createDeferred();
    let closeAttempt = 0;
    const close = vi.fn(async () => {
      closeAttempt += 1;
      if (closeAttempt === 1) throw new Error('termination unconfirmed');
    });
    const failedHandle = createHandle({ id: 'pi-late-orphan', agentKind: 'pi' });
    failedHandle.close = close;
    const storage = createStorage();
    storage.create = vi.fn(async () => {
      storageStarted.resolve();
      await storageGate.promise;
      throw new Error('db lock');
    });
    const maker = new Maker({
      agents: { pi: createAgent(async () => failedHandle, 'pi') },
      storage,
      logger: createLogger(),
    });
    const options: CreateSessionOptions = {
      id: 'session-late-shutdown-cleanup',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    };

    const creating = maker.createSession(options);
    await storageStarted.promise;
    const shuttingDown = maker.shutdown();
    storageGate.resolve();

    await expect(creating).rejects.toThrow('db lock');
    await shuttingDown;
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('retains an active session owner when shutdown detach is unconfirmed and retries it later', async () => {
    let closeAttempts = 0;
    const close = vi.fn(async () => {
      closeAttempts += 1;
      if (closeAttempts === 1) throw new Error('termination unconfirmed');
    });
    const handle = createHandle({ id: 'active-pi-thread', agentKind: 'pi' });
    handle.close = close;
    const maker = new Maker({
      agents: { pi: createAgent(async () => handle, 'pi') },
      storage: createStorage(),
      logger: createLogger(),
    });
    const session = await maker.createSession({
      id: 'session-active-cleanup-retry',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    });

    await maker.shutdown();
    expect(close).toHaveBeenCalledTimes(1);
    expect(session.getStatus()).toBe('error');
    expect(maker.listActiveSessions()).toEqual([session]);

    await maker.shutdown();
    expect(close).toHaveBeenCalledTimes(2);
    expect(session.getStatus()).toBe('closed');
    expect(maker.listActiveSessions()).toEqual([]);
  });

  it('reports which sessions failed to detach instead of resolving as if none did', async () => {
    const failing = createHandle({ id: 'stuck-pi-thread', agentKind: 'pi' });
    failing.close = vi.fn(async () => { throw new Error('termination unconfirmed'); });
    const clean = createHandle({ id: 'clean-claude-thread', agentKind: 'claude-code' });
    const maker = new Maker({
      agents: {
        pi: createAgent(async () => failing, 'pi'),
        'claude-code': createAgent(async () => clean, 'claude-code'),
      },
      storage: createStorage(),
      logger: createLogger(),
    });
    await maker.createSession({
      id: 'session-detach-report-pi', agentKind: 'pi', workingDir: '/repo', model: 'pi-model',
    });
    await maker.createSession({
      id: 'session-detach-report-cc', agentKind: 'claude-code', workingDir: '/repo', model: 'cc-model',
    });

    const report = await maker.shutdown();

    expect(report.sessionFailures).toHaveLength(1);
    expect(report.sessionFailures[0]).toMatchObject({
      sessionId: 'session-detach-report-pi',
      agentKind: 'pi',
    });
    expect((report.sessionFailures[0]!.error as Error).message).toMatch(/termination unconfirmed/);
  });

  it('detaches active sessions before the creation barrier and reclaims late publications', async () => {
    const lifecycleStarted = createDeferred();
    const lifecycleGate = createDeferred();
    const initialClose = vi.fn(async () => undefined);
    const lateClose = vi.fn(async () => undefined);
    const initialHandle = createHandle({ id: 'initial-pi-thread', agentKind: 'pi' });
    initialHandle.close = initialClose;
    const lateHandle = createHandle({ id: 'late-pi-thread', agentKind: 'pi' });
    lateHandle.close = lateClose;
    const startSession = vi.fn(async (opts: CreateSessionOptions) =>
      opts.id === 'session-initial' ? initialHandle : lateHandle,
    );
    const agent = createAgent(startSession, 'pi');
    const dispose = vi.fn(async () => undefined);
    agent.dispose = dispose;
    const maker = new Maker({
      agents: { pi: agent },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: async (sessionId) => {
          if (sessionId !== 'session-late') return;
          lifecycleStarted.resolve();
          await lifecycleGate.promise;
        },
      },
    });

    await maker.createSession({
      id: 'session-initial',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    });
    const creatingLate = maker.createSession({
      id: 'session-late',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    });
    await lifecycleStarted.promise;

    const shuttingDown = maker.shutdown();
    await vi.waitFor(() => expect(initialClose).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
    expect(lateClose).not.toHaveBeenCalled();

    lifecycleGate.resolve();
    await creatingLate;
    await shuttingDown;

    expect(initialClose).toHaveBeenCalledTimes(1);
    expect(lateClose).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(maker.listActiveSessions()).toEqual([]);

    await maker.shutdown();
    expect(initialClose).toHaveBeenCalledTimes(1);
    expect(lateClose).toHaveBeenCalledTimes(1);
  });

  it('disposes an agent again after a lifecycle-blocked startup clears the creation barrier', async () => {
    const lifecycleStarted = createDeferred();
    const lifecycleGate = createDeferred();
    const close = vi.fn(async () => undefined);
    const handle = createHandle({ id: 'late-codex-thread' });
    handle.close = close;
    const startSession = vi.fn(async () => handle);
    const agent = createAgent(startSession);
    const dispose = vi.fn(async () => undefined);
    agent.dispose = dispose;
    const maker = new Maker({
      agents: { codex: agent },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: async () => {
          lifecycleStarted.resolve();
          await lifecycleGate.promise;
        },
      },
    });
    const options: CreateSessionOptions = {
      id: 'session-late-codex-host',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
    };

    const creating = maker.createSession(options);
    await lifecycleStarted.promise;
    const shuttingDown = maker.shutdown();
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
    expect(startSession).not.toHaveBeenCalled();

    lifecycleGate.resolve();
    await creating;
    await shuttingDown;

    expect(startSession).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('fences replacement creation while late shutdown cleanup is in flight', async () => {
    const closeGate = createDeferred();
    let closeAttempt = 0;
    const failedClose = vi.fn(async () => {
      closeAttempt += 1;
      if (closeAttempt === 1) throw new Error('termination unconfirmed');
      await closeGate.promise;
    });
    const failedHandle = createHandle({ id: 'pi-orphan', agentKind: 'pi' });
    failedHandle.close = failedClose;
    const startSession = vi.fn().mockResolvedValue(failedHandle);
    const storage = createStorage();
    storage.create = vi.fn(async () => {
      throw new Error('db lock');
    });
    const maker = new Maker({
      agents: { pi: createAgent(startSession, 'pi') },
      storage,
      logger: createLogger(),
    });
    const options: CreateSessionOptions = {
      id: 'session-shutdown-owner-race',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    };

    await expect(maker.createSession(options)).rejects.toThrow('db lock');
    const shuttingDown = maker.shutdown();
    await vi.waitFor(() => expect(failedClose).toHaveBeenCalledTimes(2));
    await expect(maker.createSession(options)).rejects.toThrow(/shutting down/);
    expect(startSession).toHaveBeenCalledTimes(1);

    closeGate.resolve();
    await shuttingDown;
    expect(failedClose).toHaveBeenCalledTimes(2);
  });

  it('rejects a second business task using the same live Codex thread until close completes', async () => {
    const threadId = '11111111-1111-1111-1111-111111111111';
    const closeGate = createDeferred();
    const firstHandle = createHandle({ id: threadId });
    firstHandle.close = vi.fn(() => closeGate.promise);
    const secondHandle = createHandle({ id: threadId });
    const startSession = vi.fn()
      .mockResolvedValueOnce(firstHandle)
      .mockResolvedValueOnce(secondHandle);
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
    });
    const options = (id: string): CreateSessionOptions => ({
      id,
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
      resumeSessionId: threadId,
    });

    await maker.createSession(options('session-a'));
    await expect(maker.createSession(options('session-b'))).rejects.toThrow(
      /already active in another Cindy task/i,
    );
    expect(startSession).toHaveBeenCalledTimes(1);

    const closing = maker.closeSession('session-a');
    await vi.waitFor(() => expect(firstHandle.close).toHaveBeenCalledTimes(1));
    await expect(maker.createSession(options('session-b'))).rejects.toThrow(
      /already active in another Cindy task/i,
    );
    expect(startSession).toHaveBeenCalledTimes(1);

    closeGate.resolve();
    await closing;
    const replacement = await maker.createSession(options('session-b'));
    expect(replacement.sdkSessionId).toBe(threadId);
    expect(startSession).toHaveBeenCalledTimes(2);
    await replacement.close();
  });

  it('scopes Codex thread claims by remote target and permits different threads', async () => {
    const sharedThread = '22222222-2222-2222-2222-222222222222';
    const otherThread = '33333333-3333-3333-3333-333333333333';
    const startSession = vi.fn(async (opts: CreateSessionOptions) =>
      createHandle({ id: opts.resumeSessionId! }),
    );
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
    });
    const base = {
      agentKind: 'codex' as const,
      workingDir: '/repo',
      model: 'gpt-5.4',
    };

    const local = await maker.createSession({
      ...base,
      id: 'session-local',
      resumeSessionId: sharedThread,
    });
    const remote = await maker.createSession({
      ...base,
      id: 'session-remote',
      remoteHostId: 'remote-1',
      resumeSessionId: sharedThread,
    });
    const other = await maker.createSession({
      ...base,
      id: 'session-other-thread',
      resumeSessionId: otherThread,
    });

    expect(startSession).toHaveBeenCalledTimes(3);
    await Promise.all([local.close(), remote.close(), other.close()]);
  });

  it('releases a provisional Codex thread claim when startup fails', async () => {
    const threadId = '44444444-4444-4444-4444-444444444444';
    const startSession = vi.fn()
      .mockRejectedValueOnce(new Error('resume failed'))
      .mockResolvedValueOnce(createHandle({ id: threadId }));
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
    });
    const options = (id: string): CreateSessionOptions => ({
      id,
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
      resumeSessionId: threadId,
    });

    await expect(maker.createSession(options('session-failed'))).rejects.toThrow('resume failed');
    const recovered = await maker.createSession(options('session-recovered'));

    expect(startSession).toHaveBeenCalledTimes(2);
    await recovered.close();
  });

  it('moves the Codex thread claim when the live handle reports a replacement id', async () => {
    const firstThread = '55555555-5555-5555-5555-555555555555';
    const nextThread = '66666666-6666-6666-6666-666666666666';
    const firstEvents = createAsyncQueue<AgentEvent>();
    const firstHandle = createHandle({ id: firstThread });
    firstHandle.events = () => firstEvents;
    const startSession = vi.fn(async (opts: CreateSessionOptions) =>
      opts.id === 'session-a'
        ? firstHandle
        : createHandle({ id: opts.resumeSessionId! }),
    );
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
    });
    const base = {
      agentKind: 'codex' as const,
      workingDir: '/repo',
      model: 'gpt-5.4',
    };
    const first = await maker.createSession({
      ...base,
      id: 'session-a',
      resumeSessionId: firstThread,
    });
    const moved = new Promise<void>((resolve) => {
      const unsubscribe = first.onEvent((event) => {
        if (event.type !== 'session_id' || event.data !== nextThread) return;
        unsubscribe();
        resolve();
      });
    });

    firstEvents.push({ type: 'session_id', data: nextThread, source: 'codex' });
    await moved;

    const oldThreadReuse = await maker.createSession({
      ...base,
      id: 'session-old-thread-reuse',
      resumeSessionId: firstThread,
    });
    await expect(maker.createSession({
      ...base,
      id: 'session-next-thread-conflict',
      resumeSessionId: nextThread,
    })).rejects.toThrow(/already active in another Cindy task/i);

    await Promise.all([first.close(), oldThreadReuse.close()]);
  });

  it('closes the Codex handle and releases its claim when session storage fails', async () => {
    const threadId = '77777777-7777-7777-7777-777777777777';
    const storage = createStorage();
    const create = storage.create.bind(storage);
    storage.create = vi.fn()
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockImplementation(create);
    const failedHandle = createHandle({ id: threadId });
    failedHandle.close = vi.fn(async () => {});
    const startSession = vi.fn()
      .mockResolvedValueOnce(failedHandle)
      .mockResolvedValueOnce(createHandle({ id: threadId }));
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage,
      logger: createLogger(),
    });
    const options = (id: string): CreateSessionOptions => ({
      id,
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
      resumeSessionId: threadId,
    });

    await expect(maker.createSession(options('session-storage-failed'))).rejects.toThrow(
      'storage unavailable',
    );
    expect(failedHandle.close).toHaveBeenCalledTimes(1);

    const recovered = await maker.createSession(options('session-storage-recovered'));
    expect(startSession).toHaveBeenCalledTimes(2);
    await recovered.close();
  });
});

describe('Maker session close events', () => {
  it('defers retirement of only the captured runtime and ignores its stale identity after rebuild', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    let running = false;
    const handle = createHandle({ id: 'old-thread', agentKind: 'pi' });
    handle.send = vi.fn(async () => { running = true; });
    handle.isTurnRunning = () => running;
    handle.events = () => queue;
    const replacement = createHandle({ id: 'new-thread', agentKind: 'pi' });
    replacement.close = vi.fn(replacement.close);
    const start = vi.fn().mockResolvedValueOnce(handle).mockResolvedValue(replacement);
    const maker = new Maker({ agents: { pi: createAgent(start, 'pi') }, storage: createStorage(), logger: createLogger() });
    const opts = { id: 'retiring', agentKind: 'pi' as const, workingDir: '/repo', model: 'm' };
    const old = await maker.createSession(opts);
    await old.send('work');
    expect(await maker.closeSessionIfCurrent(old, 'requested', { afterCurrentTurn: true })).toBe('deferred');
    expect(maker.getSession(old.id)).toBe(old);
    running = false;
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', result: 'done' } });
    await vi.waitFor(() => expect(maker.getSession(old.id)).toBeUndefined());
    const next = await maker.createSession(opts);
    await maker.closeSessionIfCurrent(old, 'requested', { afterCurrentTurn: true });
    expect(maker.getSession(next.id)).toBe(next);
    expect(replacement.close).not.toHaveBeenCalled();
    await next.close();
    queue.end();
  });

  it.each(['none', 'task', 'continuation', 'unavailable'] as const)('recycles drifted pi runtimes after background %s settles', async (kind) => {
    const queue = createAsyncQueue<AgentEvent>();
    const handle = createHandle({ id: 'drifted', agentKind: 'pi' });
    handle.hasProjectResourceDrift = () => true;
    let busy = kind !== 'none';
    handle.listBackgroundTasks = () => {
      if (busy && kind === 'unavailable') throw new Error('snapshot unavailable');
      return busy && kind === 'task' ? [{ taskId: 'subagent', taskType: 'local_agent' }] : [];
    };
    handle.countPendingWakeContinuations = () => busy && kind === 'continuation' ? 1 : 0;
    handle.events = () => queue;
    const start = vi.fn().mockResolvedValue(handle);
    const maker = new Maker({ agents: { pi: createAgent(start, 'pi') }, storage: createStorage(), logger: createLogger() });
    const session = await maker.createSession({ id: 'drifted', agentKind: 'pi' as const, workingDir: '/repo', model: 'm' });
    try {
      if (busy) {
        expect(await maker.recyclePiRuntimeIfResourcesDrifted(session)).toBe(false);
        expect(maker.getSession(session.id)).toBe(session);
        expect(session.hasStartedClosing()).toBe(false);
      }
      busy = false;
      expect(await maker.recyclePiRuntimeIfResourcesDrifted(session)).toBe(true);
      expect(maker.getSessionCloseReason(session)).toBe('runtime-refresh');
      expect(maker.getSession(session.id)).toBeUndefined();
    } finally {
      queue.end();
      await session.close();
    }
  });

  it('recycle is a no-op when project resources have not drifted', async () => {
    const handle = createHandle({ id: 'fresh', agentKind: 'pi' });
    handle.hasProjectResourceDrift = () => false;
    const start = vi.fn().mockResolvedValue(handle);
    const maker = new Maker({ agents: { pi: createAgent(start, 'pi') }, storage: createStorage(), logger: createLogger() });
    const session = await maker.createSession({ id: 'fresh', agentKind: 'pi' as const, workingDir: '/repo', model: 'm' });
    expect(await maker.recyclePiRuntimeIfResourcesDrifted(session)).toBe(false);
    expect(maker.getSession(session.id)).toBe(session);
    await session.close();
  });

  it.each([
    { initial: 'runtime-refresh', begun: false, next: 'agent-switch', expected: 'agent-switch' },
    { initial: 'runtime-refresh', begun: false, next: 'requested', expected: 'requested' },
    { initial: 'runtime-refresh', begun: true, next: 'agent-switch', expected: 'runtime-refresh' },
    { initial: 'requested', begun: false, next: 'agent-switch', expected: 'requested' },
    { initial: 'agent-switch', begun: false, next: 'runtime-refresh', expected: 'agent-switch' },
  ] as const)('preserves actual close ownership: $initial, begun=$begun, next=$next', async ({ initial, begun, next, expected }) => {
    const queue = createAsyncQueue<AgentEvent>();
    const exit = createDeferred();
    const handle = createHandle({ id: 'retiring-thread', agentKind: 'pi' });
    handle.events = () => queue;
    handle.close = vi.fn(async () => { await exit.promise; queue.end(); });
    const maker = new Maker({ agents: { pi: createAgent(async () => handle, 'pi') },
      storage: createStorage(), logger: createLogger() });
    const session = await maker.createSession({ id: 'retiring', agentKind: 'pi', workingDir: '/repo', model: 'm' });
    const closed = vi.fn();
    maker.on(event => { if (event.type === 'session:closed') closed(event); });
    const release = session.acquireTurnLease()!;
    expect(await maker.closeSessionIfCurrent(session, initial, { afterCurrentTurn: true })).toBe('deferred');
    if (begun) {
      release();
      await vi.waitFor(() => expect(handle.close).toHaveBeenCalledOnce());
    }
    const closing = maker.closeSession(session.id, next);
    exit.resolve();
    await closing;
    release();
    expect(closed).toHaveBeenCalledExactlyOnceWith({
      type: 'session:closed', sessionId: session.id, session, reason: expected,
    });
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it('keeps the original cause when an unconfirmed close is retried as a switch', async () => {
    const handle = createHandle({ id: 'failed-close', agentKind: 'pi' });
    handle.close = vi.fn().mockRejectedValueOnce(new Error('exit unconfirmed')).mockResolvedValue(undefined);
    const maker = new Maker({ agents: { pi: createAgent(async () => handle, 'pi') },
      storage: createStorage(), logger: createLogger() });
    const session = await maker.createSession({ id: 'failed-close', agentKind: 'pi', workingDir: '/repo', model: 'm' });
    await expect(maker.closeSession(session.id, 'runtime-refresh')).rejects.toThrow('exit unconfirmed');
    expect(session.getStatus()).toBe('error');
    await maker.closeSession(session.id, 'agent-switch');
    expect(maker.getSessionCloseReason(session)).toBe('runtime-refresh');
    expect(handle.close).toHaveBeenCalledTimes(2);
  });

  it('preserves the explicit close reason and exact Session identity', async () => {
    const maker = new Maker({
      agents: {
        codex: createAgent(async () => createHandle({ id: 'thread-1' })),
      },
      storage: createStorage(),
      logger: createLogger(),
    });
    const closed = vi.fn();
    maker.on((event) => {
      if (event.type === 'session:closed') closed(event);
    });
    const session = await maker.createSession({
      id: 'session-1',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
    });

    await maker.closeSession('session-1', 'agent-switch');

    expect(maker.getSessionCloseReason(session)).toBe('agent-switch');
    expect(closed).toHaveBeenCalledWith({
      type: 'session:closed',
      sessionId: 'session-1',
      session,
      reason: 'agent-switch',
    });
  });

  it('hands the close facts sampled at close request to onClose, not a post-close query', async () => {
    const hookGate = createDeferred();
    const onClose = vi.fn(async () => { await hookGate.promise; });
    const transientSamples: boolean[] = [];
    let transient = true;
    const maker = new Maker({
      agents: { pi: createAgent(async () => createHandle({ id: 'transient-thread', agentKind: 'pi' }), 'pi') },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: {
        isTransientCloseRequest: () => { transientSamples.push(transient); return transient; },
        onClose,
      },
    });
    const session = await maker.createSession({ id: 'transient-thread', agentKind: 'pi', workingDir: '/repo', model: 'm' });

    await maker.closeSession(session.id, 'runtime-refresh');
    expect(transientSamples).toEqual([true]);
    transient = false;
    hookGate.resolve();

    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onClose).toHaveBeenCalledWith(session.id, expect.anything(), {
      reason: 'runtime-refresh',
      transient: true,
    });
  });

  it('removes a session whose event iterator crashes and recreates it on the next request', async () => {
    const crashingHandle = createHandle({ id: 'thread-crashed' });
    crashingHandle.events = () => ({
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<AgentEvent>> {
            throw new Error('iterator crashed');
          },
        };
      },
    });
    crashingHandle.close = vi.fn(async () => undefined);
    const healthyHandle = createHandle({ id: 'thread-rebuilt' });
    const startSession = vi.fn()
      .mockResolvedValueOnce(crashingHandle)
      .mockResolvedValueOnce(healthyHandle);
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
    });
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    maker.on((event) => {
      if (event.type === 'session:closed' && event.sessionId === 'session-crash') {
        expect(event.reason).toBe('unexpected');
        expect(maker.getSessionCloseReason(event.session)).toBe('unexpected');
        expect(event.session.wasClosedByRuntime()).toBe(true);
        resolveClosed();
      }
    });
    const options: CreateSessionOptions = {
      id: 'session-crash',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
    };

    await maker.createSession(options);
    await closed;
    expect(maker.getSession('session-crash')).toBeUndefined();
    expect(maker.listActiveSessions()).toEqual([]);

    const rebuilt = await maker.createSession(options);
    expect(rebuilt.sdkSessionId).toBe('thread-rebuilt');
    expect(startSession).toHaveBeenCalledTimes(2);
  });

  it('retries a retained Pi error handle before recreating the session', async () => {
    const crashingHandle = createHandle({
      id: 'thread-crashed-close-retry',
      agentKind: 'pi',
    });
    crashingHandle.events = () => ({
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<AgentEvent>> {
            throw new Error('iterator crashed');
          },
        };
      },
    });
    let closeAttempts = 0;
    crashingHandle.close = vi.fn(async () => {
      closeAttempts += 1;
      if (closeAttempts === 1) throw new Error('transport close failed');
    });
    const healthyHandle = createHandle({
      id: 'thread-rebuilt-after-close-retry',
      agentKind: 'pi',
    });
    const startSession = vi.fn()
      .mockResolvedValueOnce(crashingHandle)
      .mockResolvedValueOnce(healthyHandle);
    const maker = new Maker({
      agents: { pi: createAgent(startSession, 'pi') },
      storage: createStorage(),
      logger: createLogger(),
    });
    const options: CreateSessionOptions = {
      id: 'session-crash-close-retry',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'pi-model',
    };

    const crashed = await maker.createSession(options);
    await vi.waitFor(() => expect(crashed.getStatus()).toBe('error'));
    expect(maker.getSession('session-crash-close-retry')).toBe(crashed);
    expect(maker.listActiveSessions()).toEqual([crashed]);

    const rebuilt = await maker.createSession(options);
    expect(rebuilt.sdkSessionId).toBe('thread-rebuilt-after-close-retry');
    expect(maker.getSession('session-crash-close-retry')).toBe(rebuilt);
    expect(maker.listActiveSessions()).toEqual([rebuilt]);
    expect(maker.listActiveSessions()).not.toContain(crashed);
    expect(closeAttempts).toBe(2);
    expect(startSession).toHaveBeenCalledTimes(2);
  });
});

describe('Maker before-start lifecycle hook', () => {
  it('refuses to start when host authorization changes after preparation', async () => {
    let owner = 'alice';
    const startSession = vi.fn(async () => createHandle({ id: 'thread-1' }));
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: (_id, options) => { options.userPrompt = 'alice prompt'; },
        onBeforeStart: () => { owner = 'bob'; },
        assertStartCurrent: () => { if (owner !== 'alice') throw new Error('OWNER_CHANGED'); },
      },
    });
    await expect(maker.createSession({ id: 'changed-owner', agentKind: 'codex', workingDir: '/repo', model: 'gpt-5.4' }))
      .rejects.toThrow('OWNER_CHANGED');
    expect(startSession).not.toHaveBeenCalled();
    expect(maker.getSession('changed-owner')).toBeUndefined();
  });

  it('awaits host preparation before starting the agent', async () => {
    const order: string[] = [];
    const onBeforeStart = vi.fn(async () => {
      order.push('prepare');
    });
    const startSession = vi.fn(async () => {
      order.push('start');
      return createHandle({ id: 'thread-1' });
    });
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: (_id, options) => { options.workingDir = '/prepared'; },
        onBeforeStart,
      },
    });

    await maker.createSession({
      id: 'session-1',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
    });

    expect(order).toEqual(['prepare', 'start']);
    expect(onBeforeStart).toHaveBeenCalledWith({
      agentKind: 'codex',
      workingDir: '/prepared',
    });
  });

  it('keeps session startup fail-soft when host preparation fails', async () => {
    const logger = createLogger();
    const startSession = vi.fn(async () => createHandle({ id: 'thread-1' }));
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger,
      lifecycleHooks: {
        onBeforeStart: async () => {
          throw new Error('prepare failed');
        },
      },
    });

    await expect(maker.createSession({
      id: 'session-1',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
    })).resolves.toBeInstanceOf(Session);
    expect(startSession).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'lifecycleHooks.onBeforeStart threw; continuing session startup',
      expect.objectContaining({ sessionId: 'session-1', workingDir: '/repo' }),
    );
  });
});

describe('Maker start-option lifecycle hooks', () => {
  it.each([false, true])('passes the prepared options to the turn hook after worker checks (remote=%s)', async remote => {
    const order: string[] = [];
    let prepared: CreateSessionOptions | undefined;
    const handle = createHandle({ id: 'worker-turn' });
    handle.send = async () => { order.push('send'); };
    const maker = new Maker({
      agents: { codex: createAgent(async () => handle) }, storage: createStorage(), logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions(_, options) { prepared = options; },
        async beforeSessionPublish() { order.push('verify'); },
        async beforeTurn(_session, _signal, start) {
          expect(start).toBe(prepared);
          order.push('turn');
        },
      },
    });
    try {
      const session = await maker.createSession({ id: 'worker-turn', agentKind: 'codex',
        workingDir: '/repo', model: 'm', vendorOptions: { orcaRemoteWorker: remote } });
      expect(prepared).toBeDefined();
      expect(order).toEqual(remote ? ['verify'] : []);
      await session.send('first');
      expect(order).toEqual(remote ? ['verify', 'verify', 'turn', 'send'] : ['turn', 'send']);
    } finally { await maker.shutdown(); }
  });

  it('prepares mutable start options before the agent and marks success before publish', async () => {
    const order: string[] = [];
    const startSession = vi.fn(async (opts: CreateSessionOptions) => {
      order.push('start');
      expect(opts.vendorOptions).toMatchObject({ orcaRole: 'lead' });
      expect(opts.userPrompt).toBe('orca instructions');
      return createHandle({ id: 'thread-1' });
    });
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: async (_sessionId, opts) => {
          order.push('prepare');
          opts.vendorOptions = { orcaRole: 'lead' };
          opts.userPrompt = 'orca instructions';
        },
        onStartSucceeded: async (sessionId, opts) => {
          order.push('succeeded');
          expect(sessionId).toBe('session-1');
          expect(opts.vendorOptions).toMatchObject({ orcaRole: 'lead' });
          expect(maker.getSession(sessionId)).toBeUndefined();
        },
      },
    });
    maker.on((event) => {
      if (event.type === 'session:created') order.push('publish');
    });

    await maker.createSession({
      id: 'session-1',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
    });

    expect(order).toEqual(['prepare', 'start', 'succeeded', 'publish']);
  });

  it('blocks agent startup when start-option preparation fails', async () => {
    const startSession = vi.fn(async () => createHandle({ id: 'thread-1' }));
    const onStartSucceeded = vi.fn();
    const onStartFailed = vi.fn();
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: async () => {
          throw new Error('prepare failed');
        },
        onStartSucceeded,
        onStartFailed,
      },
    });

    await expect(maker.createSession({
      id: 'session-1',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
    })).rejects.toThrow('prepare failed');
    expect(startSession).not.toHaveBeenCalled();
    expect(onStartSucceeded).not.toHaveBeenCalled();
    expect(onStartFailed).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1', stage: 'prepare' }),
    );
    expect(maker.listActiveSessions()).toEqual([]);
  });

  it('binds a delayed close and a failed rebuild to their own startup options', async () => {
    const closeEntered = createDeferred();
    const allowClose = createDeferred();
    const prepared: CreateSessionOptions[] = [];
    const disposed: CreateSessionOptions[] = [];
    const startSession = vi.fn(async () => createHandle({ id: 'thread-lifecycle' }));
    const onStartFailed = vi.fn();
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: async (_id, options) => {
          prepared.push(options);
          if (prepared.length === 2) {
            await Promise.resolve();
            throw new Error('replacement preparation failed');
          }
        },
        onStartFailed,
        onClose: async (_id, options) => {
          closeEntered.resolve();
          await allowClose.promise;
          disposed.push(options);
        },
      },
    });
    const options: CreateSessionOptions = {
      id: 'same-task', agentKind: 'codex', workingDir: '/repo', model: 'gpt-5.4',
    };
    const first = await maker.createSession(options);
    await first.close();
    await closeEntered.promise;
    await expect(maker.createSession(options)).rejects.toThrow('replacement preparation failed');
    const replacement = await maker.createSession(options);
    allowClose.resolve();
    await vi.waitFor(() => expect(disposed).toHaveLength(1));
    expect(new Set(prepared).size).toBe(3);
    expect(prepared).not.toContain(options);
    expect(disposed[0]).toBe(prepared[0]);
    expect(onStartFailed).toHaveBeenCalledWith(expect.objectContaining({
      options: prepared[1], stage: 'prepare', runtimeMayBeAlive: false,
    }));
    expect(maker.getSession('same-task')).toBe(replacement);
    await replacement.close();
    await vi.waitFor(() => expect(disposed).toHaveLength(2));
    expect(disposed[1]).toBe(prepared[2]);
  });

  it.each([false, true])('reports whether a failed startup still has a live handle: %s', async (cleanupFails) => {
    const handle = createHandle({ id: 'failed-storage' });
    handle.close = vi.fn(async () => {
      if (cleanupFails) throw new Error('termination unconfirmed');
    });
    const storage = createStorage();
    storage.create = vi.fn().mockRejectedValue(new Error('storage unavailable'));
    const onStartFailed = vi.fn();
    const maker = new Maker({
      agents: { codex: createAgent(async () => handle) },
      storage, logger: createLogger(), lifecycleHooks: { onStartFailed },
    });
    await expect(maker.createSession({
      id: 'storage-failure', agentKind: 'codex', workingDir: '/repo', model: 'gpt-5.4',
    })).rejects.toThrow('storage unavailable');
    expect(onStartFailed).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'storage', runtimeMayBeAlive: cleanupFails,
    }));
  });

  it('runs startup cleanup when a prepared runtime cannot claim its thread', async () => {
    const threadId = '11111111-1111-4111-8111-111111111111';
    const startSession = vi.fn(async () => createHandle({ id: threadId }));
    const onStartFailed = vi.fn();
    const maker = new Maker({
      agents: { codex: createAgent(startSession) }, storage: createStorage(), logger: createLogger(),
      lifecycleHooks: { onStartFailed },
    });
    const options: CreateSessionOptions = {
      id: 'thread-owner', agentKind: 'codex', workingDir: '/repo', model: 'gpt-5.4',
      resumeSessionId: threadId,
    };
    const owner = await maker.createSession(options);
    await expect(maker.createSession({ ...options, id: 'thread-conflict' })).rejects.toThrow('already active');
    expect(startSession).toHaveBeenCalledOnce();
    expect(onStartFailed).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'thread-conflict', stage: 'agent-start', runtimeMayBeAlive: false,
    }));
    await owner.close();
  });

  it('releases deferred failed-start resources without touching the successful replacement', async () => {
    const cleanupEntered = createDeferred();
    const allowCleanup = createDeferred();
    const leased = new Set<CreateSessionOptions>();
    const prepared: CreateSessionOptions[] = [];
    const failedHandle = createHandle({ id: 'failed-pi', agentKind: 'pi' });
    failedHandle.close = vi.fn().mockRejectedValueOnce(new Error('still alive')).mockResolvedValue(undefined);
    const storage = createStorage();
    const create = storage.create.bind(storage);
    storage.create = vi.fn().mockRejectedValueOnce(new Error('storage failed')).mockImplementation(create);
    const maker = new Maker({
      agents: { pi: createAgent(vi.fn()
        .mockResolvedValueOnce(failedHandle)
        .mockResolvedValueOnce(createHandle({ id: 'replacement-pi', agentKind: 'pi' })), 'pi') },
      storage, logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: (_id, options) => { prepared.push(options); leased.add(options); },
        onStartFailed: ({ options, runtimeMayBeAlive }) => { if (!runtimeMayBeAlive) leased.delete(options); },
        onStartCleanupSucceeded: async (_id, options) => {
          cleanupEntered.resolve();
          await allowCleanup.promise;
          leased.delete(options);
        },
        onClose: (_id, options) => { leased.delete(options); },
      },
    });
    const options: CreateSessionOptions = {
      id: 'same-failed-task', agentKind: 'pi', workingDir: '/repo', model: 'pi-model',
    };
    await expect(maker.createSession(options)).rejects.toThrow('storage failed');
    expect(leased.size).toBe(1);
    const replacement = await maker.createSession(options);
    await cleanupEntered.promise;
    expect(leased.size).toBe(2);
    allowCleanup.resolve();
    await vi.waitFor(() => expect(leased).toEqual(new Set([prepared[1]])));
    expect(maker.getSession(options.id!)).toBe(replacement);
    await replacement.close();
    await vi.waitFor(() => expect(leased.size).toBe(0));
  });

  it('keeps an adapter-owned unpublished runtime protected until its own close completes', async () => {
    const stopped = createDeferred();
    const cleanupEntered = createDeferred();
    const allowCleanup = createDeferred();
    const pending = new AgentStartupCleanupPendingError('opaque adapter failure', {
      cause: new Error('startup RPC failed'), whenStopped: stopped.promise,
    });
    const leased = new Set<CreateSessionOptions>();
    const prepared: CreateSessionOptions[] = [];
    const onStartFailed = vi.fn(({ options, runtimeMayBeAlive }: SessionStartFailureContext) => {
      if (!runtimeMayBeAlive) leased.delete(options);
    });
    const maker = new Maker({
      agents: { pi: createAgent(vi.fn().mockRejectedValueOnce(pending)
        .mockResolvedValueOnce(createHandle({ id: 'recovered-pi', agentKind: 'pi' })), 'pi') },
      storage: createStorage(), logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: (_id, options) => { prepared.push(options); leased.add(options); },
        onStartFailed,
        onStartCleanupSucceeded: async (_id, options) => {
          cleanupEntered.resolve();
          await allowCleanup.promise;
          leased.delete(options);
        },
        onClose: (_id, options) => { leased.delete(options); },
      },
    });
    const options: CreateSessionOptions = {
      id: 'adapter-cleanup', agentKind: 'pi', workingDir: '/repo', model: 'pi-model',
    };
    await expect(maker.createSession(options)).rejects.toBe(pending);
    expect(onStartFailed).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'agent-start', runtimeMayBeAlive: true,
    }));
    expect(leased).toEqual(new Set([prepared[0]]));
    stopped.resolve();
    await cleanupEntered.promise;
    const replacement = await maker.createSession(options);
    expect(leased.size).toBe(2);
    allowCleanup.resolve();
    await vi.waitFor(() => expect(leased).toEqual(new Set([prepared[1]])));
    await replacement.close();
    await vi.waitFor(() => expect(leased.size).toBe(0));
  });

  it('retries unpublished adapter cleanup before reopening a guarded task', async () => {
    const stopped = createDeferred();
    let guarded = false;
    const retryCleanup = vi.fn().mockRejectedValueOnce(new Error('still unconfirmed'))
      .mockImplementation(async () => { stopped.resolve(); });
    const pending = new AgentStartupCleanupPendingError('startup cleanup pending', {
      cause: new Error('native unsubscribe failed'), whenStopped: stopped.promise, retryCleanup,
    });
    const startSession = vi.fn().mockRejectedValueOnce(pending)
      .mockResolvedValueOnce(createHandle({ id: 'reopened-thread' }));
    const onStartCleanupSucceeded = vi.fn(async () => { guarded = false; });
    const maker = new Maker({
      agents: { codex: createAgent(startSession) }, storage: createStorage(), logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: () => { if (guarded) throw new Error('workdir still guarded'); },
        onStartFailed: ({ runtimeMayBeAlive }) => { guarded = runtimeMayBeAlive === true; },
        onStartCleanupSucceeded,
      },
    });
    const options: CreateSessionOptions = { id: 'guarded-reopen', agentKind: 'codex', workingDir: '/repo', model: 'gpt-5.4' };
    await expect(maker.createSession(options)).rejects.toBe(pending);
    expect(guarded).toBe(true);
    await expect(maker.createSession(options)).rejects.toThrow('Previous session startup cleanup is still pending');
    expect(guarded).toBe(true);
    expect(startSession).toHaveBeenCalledOnce();
    const reopened = await maker.createSession(options);
    expect(retryCleanup).toHaveBeenCalledTimes(2);
    expect(onStartCleanupSucceeded).toHaveBeenCalledOnce();
    expect(guarded).toBe(false);
    expect(startSession).toHaveBeenCalledTimes(2);
    await reopened.close();
  });

  it('does not release adapter startup resources when exit confirmation fails', async () => {
    let rejectStopped!: (error: unknown) => void;
    const whenStopped = new Promise<void>((_resolve, reject) => { rejectStopped = reject; });
    const pending = new AgentStartupCleanupPendingError('adapter failed', {
      cause: new Error('startup RPC failed'), whenStopped,
    });
    const logger = createLogger();
    const onStartFailed = vi.fn();
    const onStartCleanupSucceeded = vi.fn();
    const maker = new Maker({
      agents: { pi: createAgent(vi.fn().mockRejectedValue(pending), 'pi') },
      storage: createStorage(), logger,
      lifecycleHooks: { onStartFailed, onStartCleanupSucceeded },
    });
    await expect(maker.createSession({
      id: 'unconfirmed-exit', agentKind: 'pi', workingDir: '/repo', model: 'pi-model',
    })).rejects.toBe(pending);
    rejectStopped(new Error('exit could not be verified'));
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(
      'adapter startup cleanup remains unconfirmed', expect.objectContaining({ sessionId: 'unconfirmed-exit' }),
    ));
    expect(onStartFailed).toHaveBeenCalledWith(expect.objectContaining({ runtimeMayBeAlive: true }));
    expect(onStartCleanupSucceeded).not.toHaveBeenCalled();
  });

  it.each([
    ...(['codex', 'claude-code', 'pi'] as const).flatMap((kind) =>
      [new TypeError('startup RPC failed'), 'non-Error startup failure'].map((error) => ({ kind, error, preserve: false }))),
    ...[new TypeError('startup RPC failed'), 'non-Error startup failure'].map(error => ({ kind: 'codex' as const, error, preserve: true })),
  ])(
    'releases only the confirmed-stopped $kind startup and permits a fresh task (preserve: $preserve): $error', async ({ kind, error: startupError, preserve }) => {
      const otherStartup = {} as CreateSessionOptions;
      const leased = new Set<CreateSessionOptions>([otherStartup]);
      const onStartFailed = vi.fn(({ options, runtimeMayBeAlive }: SessionStartFailureContext) => {
        if (!runtimeMayBeAlive) leased.delete(options);
      });
      const onStartCleanupSucceeded = vi.fn();
      const stoppedError = new AgentStartupStoppedError(startupError);
      const startSession = vi.fn()
        .mockRejectedValueOnce(stoppedError)
        .mockResolvedValueOnce(createHandle({ id: 'fresh-sdk-session' }));
      const maker = new Maker({
        agents: { [kind]: createAgent(startSession, kind) },
        storage: createStorage(), logger: createLogger(),
        lifecycleHooks: {
          prepareStartOptions: (_id, options) => { leased.add(options); },
          onStartFailed, onStartCleanupSucceeded,
        },
      });
      await expect(maker.createSession({
        id: 'confirmed-exit', agentKind: kind, workingDir: '/repo', model: 'test-model',
        preserveStartupStoppedError: preserve,
      })).rejects.toBe(preserve ? stoppedError : startupError);
      expect(startSession.mock.calls[0]![0]).not.toHaveProperty('preserveStartupStoppedError');
      expect(onStartFailed).toHaveBeenCalledOnce();
      expect(onStartFailed).toHaveBeenCalledWith(expect.objectContaining({
        stage: 'agent-start', error: startupError, runtimeMayBeAlive: false,
      }));
      expect(leased).toEqual(new Set([otherStartup]));
      expect(onStartCleanupSucceeded).not.toHaveBeenCalled();
      const replacement = await maker.createSession({
        id: 'fresh-task', agentKind: kind, workingDir: '/repo', model: 'test-model',
      });
      expect(maker.getSession('fresh-task')).toBe(replacement);
      expect(startSession).toHaveBeenCalledTimes(2);
      await replacement.close();
    },
  );

  it.each([
    new Error('ordinary startup failure'),
    Object.assign(new Error('ordinary startup failure'), { name: 'AgentStartupStoppedError' }),
  ])('preserves runtime protection for an adapter failure without exit evidence: %s', async (error) => {
    const onStartFailed = vi.fn();
    const onStartCleanupSucceeded = vi.fn();
    const startSession = vi.fn().mockRejectedValue(error);
    const maker = new Maker({
      agents: { codex: createAgent(startSession) }, storage: createStorage(), logger: createLogger(),
      lifecycleHooks: { onStartFailed, onStartCleanupSucceeded },
    });
    await expect(maker.createSession({
      id: 'unknown-startup-exit', agentKind: 'codex', workingDir: '/repo', model: 'gpt-5.4',
    })).rejects.toThrow('ordinary startup failure');
    expect(startSession).toHaveBeenCalledOnce();
    expect(onStartFailed).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'unknown-startup-exit', stage: 'agent-start', runtimeMayBeAlive: true,
    }));
    expect(onStartCleanupSucceeded).not.toHaveBeenCalled();
  });

  it.each([false, true])('releases task resources without claiming shared-process exit (preserve: %s)', async preserve => {
    const cause = new Error('post-resume startup failed');
    const onStartFailed = vi.fn();
    const agent = createAgent(vi.fn().mockRejectedValue(new AgentStartupResourcesReleasedError(cause)));
    const maker = new Maker({ agents: { codex: agent }, storage: createStorage(), logger: createLogger(),
      lifecycleHooks: { onStartFailed } });
    await expect(maker.createSession({ id: 'released-thread', agentKind: 'codex', workingDir: '/repo',
      model: 'gpt-5.4', preserveStartupStoppedError: preserve })).rejects.toBe(cause);
    expect(onStartFailed).toHaveBeenCalledWith(expect.objectContaining({ runtimeMayBeAlive: false, error: cause }));
  });

  it('does not run the success hook when agent startup fails', async () => {
    const onStartSucceeded = vi.fn();
    const onStartFailed = vi.fn();
    const maker = new Maker({
      agents: { codex: createAgent(vi.fn().mockRejectedValue(new Error('start failed'))) },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: { onStartSucceeded, onStartFailed },
    });

    await expect(maker.createSession({
      id: 'session-1',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
    })).rejects.toThrow('start failed');
    expect(onStartSucceeded).not.toHaveBeenCalled();
    expect(onStartFailed).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1', stage: 'agent-start' }),
    );
  });

  it('releases the startup lease when authentication fails before spawning an agent', async () => {
    const leased = new Set<CreateSessionOptions>();
    const onStartFailed = vi.fn(({ options, runtimeMayBeAlive }: SessionStartFailureContext) => {
      if (!runtimeMayBeAlive) leased.delete(options);
    });
    const authError = new AgentNotAuthenticatedError('claude-code', 'not authenticated');
    const maker = new Maker({
      agents: { 'claude-code': createAgent(vi.fn().mockRejectedValue(authError), 'claude-code') },
      storage: createStorage(), logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: (_id, options) => { leased.add(options); },
        onStartFailed,
      },
    });
    await expect(maker.createSession({
      id: 'auth-failure', agentKind: 'claude-code', workingDir: '/repo', model: 'claude-model',
    })).rejects.toBe(authError);
    expect(onStartFailed).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'agent-start', error: authError, runtimeMayBeAlive: false,
    }));
    expect(leased).toHaveLength(0);
  });

  it('preserves the original startup error when the failure hook also fails', async () => {
    const logger = createLogger();
    const maker = new Maker({
      agents: { codex: createAgent(vi.fn().mockRejectedValue(new Error('start failed'))) },
      storage: createStorage(),
      logger,
      lifecycleHooks: {
        onStartFailed: async () => {
          throw new Error('audit failed');
        },
      },
    });

    await expect(maker.createSession({
      id: 'session-1',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
    })).rejects.toThrow('start failed');
    expect(logger.warn).toHaveBeenCalledWith(
      'lifecycleHooks.onStartFailed threw; preserving original startup error',
      expect.objectContaining({ sessionId: 'session-1', stage: 'agent-start' }),
    );
  });
});

describe('Maker codex prompt lifecycle hooks', () => {
  it('hydrates codex history prompt state before startSession and persists delivery facts after success', async () => {
    const startSession = vi.fn(async () => ({
      id: 'thread-1',
      agentKind: 'codex',
      model: 'gpt-5.4',
      codexProductPromptDelivery: {
        threadId: 'thread-1',
        historyHasProductPrompt: false,
      },
      async send() {},
      async steer() {},
      async abort() {},
      async close() {},
      async *events() {},
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      setInteractionResolver() {},
      isTurnRunning: () => false,
    }));
    const getCodexHistoryHasProductPrompt = vi.fn(async () => false);
    const onCodexProductPromptDelivery = vi.fn(async () => undefined);
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: {
        getCodexHistoryHasProductPrompt,
        onCodexProductPromptDelivery,
      },
    });

    await maker.createSession({
      id: 'session-1',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
      resumeSessionId: 'thread-1',
    });

    expect(getCodexHistoryHasProductPrompt).toHaveBeenCalledWith('session-1');
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-1',
      codexHistoryHasProductPrompt: false,
    }));
    expect(onCodexProductPromptDelivery).toHaveBeenCalledWith({
      sessionId: 'session-1',
      threadId: 'thread-1',
      historyHasProductPrompt: false,
    });
  });

  it('does not persist codex prompt state for broken handles', async () => {
    const startSession = vi.fn(async () => ({
      id: '<failed>',
      agentKind: 'codex',
      model: 'gpt-5.4',
      codexProductPromptDelivery: {
        threadId: 'thread-1',
        historyHasProductPrompt: true,
      },
      async send() {},
      async abort() {},
      async close() {},
      async *events() {},
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      setInteractionResolver() {},
      isTurnRunning: () => false,
    }));
    const onCodexProductPromptDelivery = vi.fn(async () => undefined);
    const maker = new Maker({
      agents: { codex: createAgent(startSession) },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: { onCodexProductPromptDelivery },
    });

    await maker.createSession({
      id: 'session-1',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
      resumeSessionId: 'thread-1',
    });

    expect(onCodexProductPromptDelivery).not.toHaveBeenCalled();
  });

  it('routes codex prompt lifecycle hooks only through createSession resume success paths', async () => {
    const codexStartSession = vi.fn(async (opts: CreateSessionOptions) => {
      if (opts.id === 'codex-resume') {
        return createHandle({
          id: 'thread-resume',
          delivery: { threadId: 'thread-resume', historyHasProductPrompt: true },
        });
      }
      if (opts.id === 'codex-failed') {
        return createHandle({
          id: '<failed>',
          delivery: { threadId: 'thread-failed', historyHasProductPrompt: false },
        });
      }
      return createHandle({ id: 'thread-new' });
    });
    const claudeStartSession = vi.fn(async () => createHandle({
      id: 'claude-thread',
      agentKind: 'claude-code',
    }));
    const getCodexHistoryHasProductPrompt = vi.fn(async () => false);
    const onCodexProductPromptDelivery = vi.fn(async () => undefined);
    const maker = new Maker({
      agents: {
        codex: createAgent(codexStartSession),
        'claude-code': createAgent(claudeStartSession, 'claude-code'),
      },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: {
        getCodexHistoryHasProductPrompt,
        onCodexProductPromptDelivery,
      },
    });

    await maker.createSession({
      id: 'codex-resume',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
      resumeSessionId: 'thread-resume',
    });
    await maker.createSession({
      id: 'codex-failed',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
      resumeSessionId: 'thread-failed',
    });
    await maker.createSession({
      id: 'codex-new',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
    });
    await maker.createSession({
      id: 'claude-resume',
      agentKind: 'claude-code',
      workingDir: '/repo',
      model: 'claude-sonnet-4-5',
      resumeSessionId: 'claude-thread',
    });

    expect(getCodexHistoryHasProductPrompt).toHaveBeenCalledTimes(2);
    expect(getCodexHistoryHasProductPrompt).toHaveBeenNthCalledWith(1, 'codex-resume');
    expect(getCodexHistoryHasProductPrompt).toHaveBeenNthCalledWith(2, 'codex-failed');
    expect(codexStartSession).toHaveBeenCalledWith(expect.objectContaining({
      id: 'codex-resume',
      sessionId: 'codex-resume',
      resumeSessionId: 'thread-resume',
      codexHistoryHasProductPrompt: false,
    }));
    expect(onCodexProductPromptDelivery).toHaveBeenCalledTimes(1);
    expect(onCodexProductPromptDelivery).toHaveBeenCalledWith({
      sessionId: 'codex-resume',
      threadId: 'thread-resume',
      historyHasProductPrompt: true,
    });
  });
});

describe('Maker session capabilities', () => {
  it('persists dialogue workspace kind separately from the allocated working directory', async () => {
    const storage = createStorage();
    const maker = new Maker({
      agents: { codex: createAgent(async () => createHandle({ id: 'dialogue-thread' }), 'codex') },
      storage,
      logger: createLogger(),
    });

    await maker.createSession({
      id: 'dialogue-session',
      agentKind: 'codex',
      workingDir: '/userData/dialogues/2026-06-29/dialogue-session',
      workspaceKind: 'dialogue',
      model: 'gpt-5.4',
    });

    await expect(maker.getSessionMeta('dialogue-session')).resolves.toMatchObject({
      id: 'dialogue-session',
      workDir: '/userData/dialogues/2026-06-29/dialogue-session',
      workspaceKind: 'dialogue',
    });
  });

  it('marks remote Codex session rewind as platform-limited without mutating agent capabilities', async () => {
    const agent = createAgent(async () => createHandle({ id: 'remote-thread' }), 'codex');
    agent.capabilities.rewind = { supported: true };
    const maker = new Maker({
      agents: { codex: agent },
      storage: createStorage(),
      logger: createLogger(),
    });

    const session = await maker.createSession({
      id: 'remote-session',
      agentKind: 'codex',
      workingDir: '/remote/repo',
      model: 'gpt-5.4',
      remoteHostId: 'remote-1',
    });

    expect(session.capabilities.rewind).toMatchObject({
      supported: false,
      reason: 'platform-limited',
    });
    expect(agent.capabilities.rewind).toEqual({ supported: true });
  });
});

describe('Session engine MCP tool status', () => {
  it('reads the live engine and reports an engine without a status entry as null', async () => {
    const read = vi.fn(async () => ({ state: 'connected' as const, tools: [{ name: 'search' }] }));
    const codex = createAgent(async (opts) => ({
      ...createHandle({ id: opts.sessionId ?? 'with-status' }), readMcpServerTools: read,
    }));
    const pi = createAgent(async (opts) => createHandle({ id: opts.sessionId ?? 'plain', agentKind: 'pi' }), 'pi');
    const maker = new Maker({ agents: { codex, pi }, storage: createStorage(), logger: createLogger() });
    try {
      const withStatus = await maker.createSession({ id: 'with-status', agentKind: 'codex', workingDir: '/repo', model: 'm' });
      const plain = await maker.createSession({ id: 'plain', agentKind: 'pi', workingDir: '/repo', model: 'm' });
      expect(await withStatus.readMcpServerTools('custom_omc')).toEqual({ state: 'connected', tools: [{ name: 'search' }] });
      expect(read).toHaveBeenCalledWith('custom_omc');
      expect(await plain.readMcpServerTools('custom_omc')).toBeNull();
    } finally { await maker.shutdown(); }
  });
});

describe('Maker Pi runtime skill status', () => {
  it('keeps managed skills pinned to the active session launch snapshot', async () => {
    const managedPath = '/managed/context-mode/SKILL.md';
    const agent = createAgent(async (opts) => {
      const handle = createHandle({ id: `pi-${opts.sessionId}`, agentKind: 'pi' });
      handle.getRuntimeCapabilities = () => ({
        sessionId: opts.sessionId,
        capturedAt: '2026-08-16T00:00:00.000Z',
        generation: 1,
        status: 'loaded',
        source: 'pi:get_commands',
        commands: [{
          name: 'skill:poteto-mode', source: 'skill',
          sourceInfo: { path: '/pstack/skills/poteto-mode/SKILL.md', scope: 'user', origin: 'package' },
        }],
        managedPackageSkills: [
          {
            sourcePath: managedPath,
            name: 'context-mode-old',
            description: 'Launch-time name',
            runtimeCommandName: 'skill:context-mode-old',
          },
          {
            sourcePath: '/managed/unproven/SKILL.md',
            name: 'unproven-at-launch',
          },
        ],
      });
      return handle;
    }, 'pi');
    agent.listAgentSkills = vi.fn(async () => ({
      skills: [
        {
          kind: 'agent-skill' as const,
          name: 'context-mode-renamed',
          source: 'skill' as const,
          scope: 'user' as const,
          path: managedPath,
          runtimeStatus: 'approved' as const,
          runtimeCommandName: 'skill:context-mode-renamed',
        },
        {
          kind: 'agent-skill' as const,
          name: 'installed-after-start',
          source: 'skill' as const,
          scope: 'user' as const,
          path: '/managed/new/SKILL.md',
          runtimeStatus: 'approved' as const,
          runtimeCommandName: 'skill:installed-after-start',
        },
      ],
    }));
    const maker = new Maker({
      agents: { pi: agent },
      storage: createStorage(),
      logger: createLogger(),
    });
    await maker.createSession({
      id: 'managed-snapshot',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'm',
    });

    const active = await maker.listAgentSkills('pi', {
      workingDir: '/repo',
      sessionId: 'managed-snapshot',
    });
    const preview = await maker.listAgentSkills('pi', { workingDir: '/repo' });

    expect(active.skills).toEqual([
      expect.objectContaining({
        name: 'context-mode-old',
        path: managedPath,
        origin: 'package',
        runtimeStatus: 'loaded',
        runtimeCommandName: 'skill:context-mode-old',
      }),
      expect.objectContaining({
        name: 'unproven-at-launch',
        runtimeStatus: 'unknown',
        origin: 'package',
      }),
      expect.objectContaining({
        name: 'poteto-mode', runtimeCommandName: 'skill:poteto-mode', runtimeStatus: 'loaded',
      }),
    ]);
    expect(active.skills.some((skill) => skill.name === 'installed-after-start')).toBe(false);
    expect(preview.skills.map((skill) => skill.name)).toEqual([
      'context-mode-renamed',
      'installed-after-start',
    ]);
    expect(preview.skills.every((skill) => skill.runtimeStatus === 'approved')).toBe(true);
  });

  it('fails partial project mappings closed without leaking them across live sessions', async () => {
    const agent = createAgent(async (opts) => {
      const handle = createHandle({ id: `pi-${opts.sessionId}`, agentKind: 'pi' });
      handle.getRuntimeCapabilities = () => ({
        sessionId: opts.sessionId,
        capturedAt: '2026-08-08T00:00:00.000Z',
        generation: 1,
        status: 'loaded',
        source: 'pi:get_commands',
        projectResources: {
          status: 'approved',
          reason: 'runtime-skills-confirmed',
          approvalRevision: `rev-${opts.sessionId}`,
          requestedSkillCount: 1,
          loadedSkillCount: 1,
          loadedSkills: [{
            sourcePath: `/repo/.pi/skills/${opts.sessionId}-skill`,
            runtimePath: `/isolated/${opts.sessionId}/project-resources/skills/0/${opts.sessionId}-skill`,
            commandName: `skill:${opts.sessionId}-frontmatter-name`,
          }],
        },
        commands: [
          {
            name: `skill:${opts.sessionId}-frontmatter-name`,
            source: 'skill',
            sourceInfo: {
              source: 'local',
              scope: 'temporary',
              baseDir: `/isolated/${opts.sessionId}/project-resources/skills/0/${opts.sessionId}-skill`,
              path: `/isolated/${opts.sessionId}/project-resources/skills/0/${opts.sessionId}-skill/SKILL.md`,
            },
          },
          {
            name: 'skill:single-file-frontmatter-name',
            source: 'skill',
            sourceInfo: {
              source: 'local',
              scope: 'temporary',
              baseDir: '/repo/.pi/skills',
              path: '/repo/.pi/skills/single-file.md',
            },
          },
          {
            name: 'skill:user-collision',
            source: 'skill',
            sourceInfo: { source: 'auto', scope: 'user', baseDir: '/home/.agents/skills' },
          },
          {
            name: 'skill:malformed-collision',
            source: 'skill',
            sourceInfo: {
              source: 'local',
              scope: 'temporary',
              baseDir: '/repo/.pi/skills/malformed-collision',
              path: '/other/SKILL.md',
            },
          },
        ],
      });
      return handle;
    }, 'pi');
    const projectSkill = (name: string, skillPath: string) => ({
      kind: 'agent-skill' as const,
      name,
      source: 'skill' as const,
      scope: 'repo' as const,
      path: skillPath,
      runtimeStatus: 'discovered' as const,
    });
    agent.listAgentSkills = vi.fn(async () => ({
      skills: [
        projectSkill('one-skill', '/repo/.pi/skills/one-skill'),
        projectSkill('one-skill', '/repo/.agents/skills/one-skill'),
        projectSkill('two-skill', '/repo/.pi/skills/two-skill'),
        projectSkill('single-file', '/repo/.pi/skills/single-file.md'),
        projectSkill('user-collision', '/repo/.pi/skills/user-collision'),
        projectSkill('malformed-collision', '/repo/.pi/skills/malformed-collision'),
      ],
    }));
    const maker = new Maker({
      agents: { pi: agent },
      storage: createStorage(),
      logger: createLogger(),
    });
    await maker.createSession({
      id: 'one',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'm',
    });
    await maker.createSession({
      id: 'two',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'm',
    });

    const one = await maker.listAgentSkills('pi', { workingDir: '/repo', sessionId: 'one' });
    const two = await maker.listAgentSkills('pi', { workingDir: '/repo', sessionId: 'two' });
    const preview = await maker.listAgentSkills('pi', { workingDir: '/repo' });
    const wrongProject = await maker.listAgentSkills('pi', {
      workingDir: '/other-repo',
      sessionId: 'one',
    });

    expect(one.skills.map((skill) => [skill.name, skill.runtimeStatus])).toEqual([
      ['one-skill', 'discovered'],
      ['one-skill', 'discovered'],
      ['two-skill', 'discovered'],
      ['single-file', 'loaded'],
      ['user-collision', 'discovered'],
      ['malformed-collision', 'discovered'],
    ]);
    expect(one.skills[0]).toMatchObject({
      name: 'one-skill',
      runtimeStatus: 'discovered',
    });
    expect(one.skills[3]).toMatchObject({
      name: 'single-file',
      runtimeStatus: 'loaded',
      runtimeCommandName: 'skill:single-file-frontmatter-name',
    });
    expect(two.skills.map((skill) => [skill.name, skill.runtimeStatus])).toEqual([
      ['one-skill', 'discovered'],
      ['one-skill', 'discovered'],
      ['two-skill', 'discovered'],
      ['single-file', 'loaded'],
      ['user-collision', 'discovered'],
      ['malformed-collision', 'discovered'],
    ]);
    expect(one.errors).toContainEqual(expect.objectContaining({
      path: '/repo/.pi/skills/one-skill',
    }));
    expect(two.errors).toContainEqual(expect.objectContaining({
      path: '/repo/.pi/skills/two-skill',
    }));
    expect(preview.skills.every((skill) => skill.runtimeStatus === 'discovered')).toBe(true);
    expect(wrongProject.skills.every((skill) => skill.runtimeStatus === 'discovered')).toBe(true);
  });

  it('marks Windows project-scope --skill loaded when frontmatter name differs from the folder', async () => {
    const agent = createAgent(async (opts) => {
      const handle = createHandle({ id: `pi-${opts.sessionId}`, agentKind: 'pi' });
      handle.getRuntimeCapabilities = () => ({
        sessionId: opts.sessionId,
        capturedAt: '2026-09-14T00:00:00.000Z',
        generation: 1,
        status: 'loaded',
        source: 'pi:get_commands',
        commands: [{
          name: 'skill:frontmatter-alias',
          source: 'skill',
          sourceInfo: {
            source: 'local',
            scope: 'project',
            baseDir: '/repo/.pi/skills/folder-name',
            path: '/repo/.pi/skills/folder-name/SKILL.md',
          },
        }],
      });
      return handle;
    }, 'pi');
    agent.listAgentSkills = vi.fn(async () => ({
      skills: [{
        kind: 'agent-skill' as const,
        name: 'folder-name',
        source: 'skill' as const,
        scope: 'repo' as const,
        path: '/repo/.pi/skills/folder-name/SKILL.md',
        runtimeStatus: 'discovered' as const,
      }],
    }));
    const maker = new Maker({
      agents: { pi: agent },
      storage: createStorage(),
      logger: createLogger(),
    });
    await maker.createSession({
      id: 'win-alias',
      agentKind: 'pi',
      workingDir: '/repo',
      model: 'm',
    });
    const listed = await maker.listAgentSkills('pi', {
      workingDir: '/repo',
      sessionId: 'win-alias',
    });
    expect(listed.skills[0]).toMatchObject({
      name: 'folder-name',
      runtimeStatus: 'loaded',
      runtimeCommandName: 'skill:frontmatter-alias',
    });
  });

  it('keeps a project skill discovered when its source no longer matches the launch snapshot', async () => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'maker-pi-skill-source-')));
    const repoRoot = path.join(root, 'repo');
    const sourcePath = path.join(repoRoot, '.pi', 'skills', 'demo');
    const runtimePath = path.join(root, 'config-home', 'project-resources', 'skills', '0', 'demo');
    const writeSkill = (skillRoot: string, skillContent: string, assetContent: string): void => {
      mkdirSync(path.join(skillRoot, 'assets'), { recursive: true });
      writeFileSync(path.join(skillRoot, 'SKILL.md'), skillContent);
      writeFileSync(path.join(skillRoot, 'assets', 'fixture.txt'), assetContent);
    };
    try {
      writeSkill(sourcePath, '# approved\n', 'approved asset\n');
      writeSkill(runtimePath, '# approved\n', 'approved asset\n');
      const snapshotFingerprint = await fingerprintPiProjectSkillEntrypoint(runtimePath, runtimePath);
      const sourceFingerprint = await fingerprintPiProjectSkillEntrypoint(sourcePath, repoRoot);
      expect(snapshotFingerprint?.contentDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(sourceFingerprint?.sourceStateDigest).toMatch(/^[a-f0-9]{64}$/);

      const agent = createAgent(async (opts) => {
        const handle = createHandle({ id: `pi-${opts.sessionId}`, agentKind: 'pi' });
        handle.getRuntimeCapabilities = () => ({
          sessionId: opts.sessionId,
          capturedAt: '2026-08-11T00:00:00.000Z',
          generation: 1,
          status: 'loaded',
          source: 'pi:get_commands',
          projectResources: {
            status: 'approved',
            reason: 'runtime-skills-confirmed',
            approvalRevision: 'rev-source-snapshot',
            requestedSkillCount: 1,
            loadedSkillCount: 1,
            loadedSkills: [{
              sourcePath,
              runtimePath,
              commandName: 'skill:demo',
              snapshotDigest: snapshotFingerprint!.contentDigest,
              sourceFingerprint: sourceFingerprint!.sourceStateDigest,
              canonicalRepoRoot: repoRoot,
            }],
          },
          commands: [{
            name: 'skill:demo',
            source: 'skill',
            sourceInfo: {
              source: 'local',
              scope: 'temporary',
              baseDir: runtimePath,
              path: path.join(runtimePath, 'SKILL.md'),
            },
          }],
        });
        return handle;
      }, 'pi');
      agent.listAgentSkills = vi.fn(async () => ({
        skills: [{
          kind: 'agent-skill' as const,
          name: 'demo',
          source: 'skill' as const,
          scope: 'repo' as const,
          path: sourcePath,
          runtimeStatus: 'discovered' as const,
        }],
      }));
      const maker = new Maker({
        agents: { pi: agent },
        storage: createStorage(),
        logger: createLogger(),
      });
      await maker.createSession({
        id: 'source-snapshot',
        agentKind: 'pi',
        workingDir: repoRoot,
        model: 'm',
      });

      const initial = await maker.listAgentSkills('pi', {
        workingDir: repoRoot,
        sessionId: 'source-snapshot',
      });
      expect(initial.skills[0]).toMatchObject({ runtimeStatus: 'loaded' });

      const realRealpath = fsPromises.realpath.bind(fsPromises);
      let delayed = false;
      vi.spyOn(fsPromises, 'realpath').mockImplementation(async (...args) => {
        if (!delayed) {
          delayed = true;
          // real-wait: keep the realpath operation pending to exercise the cancellation race.
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        return realRealpath(...args);
      });
      const slowFilesystem = await maker.listAgentSkills('pi', {
        workingDir: repoRoot,
        sessionId: 'source-snapshot',
      });
      expect(delayed).toBe(true);
      expect(slowFilesystem.skills[0]).toMatchObject({ runtimeStatus: 'loaded' });
      vi.restoreAllMocks();

      writeFileSync(path.join(sourcePath, 'assets', 'fixture.txt'), 'changed! asset\n');
      const changedAsset = await maker.listAgentSkills('pi', {
        workingDir: repoRoot,
        sessionId: 'source-snapshot',
      });
      expect(changedAsset.skills[0]).toMatchObject({ runtimeStatus: 'discovered' });
      expect(changedAsset.errors).toContainEqual(expect.objectContaining({ path: sourcePath }));

      writeFileSync(path.join(sourcePath, 'SKILL.md'), '# changed in place\n');
      const changedFile = await maker.listAgentSkills('pi', {
        workingDir: repoRoot,
        sessionId: 'source-snapshot',
      });
      expect(changedFile.skills[0]).toMatchObject({ runtimeStatus: 'discovered' });
      expect(changedFile.errors).toContainEqual(expect.objectContaining({ path: sourcePath }));

      rmSync(sourcePath, { recursive: true, force: true });
      writeSkill(sourcePath, '# approved\n', 'replacement asset\n');
      const replacedDirectory = await maker.listAgentSkills('pi', {
        workingDir: repoRoot,
        sessionId: 'source-snapshot',
      });
      expect(replacedDirectory.skills[0]).toMatchObject({ runtimeStatus: 'discovered' });
      expect(replacedDirectory.errors?.[0]?.message).toContain('restart the session');
    } finally {
      vi.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Session turn send guard', () => {
  it('reserves the turn synchronously while handle.send is still awaiting', async () => {
    let publishRelease!: (release: () => void) => void;
    const releaseReady = new Promise<() => void>((resolve) => {
      publishRelease = resolve;
    });
    let handleTurnRunning = false;
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        publishRelease(resolve);
      });
      handleTurnRunning = true;
    });
    handle.isTurnRunning = () => handleTurnRunning;
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: path.join('workspace', 'repo'),
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    const firstSend = session.send('first');
    await Promise.resolve();

    await expect(session.send('second')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    expect(handle.send).toHaveBeenCalledTimes(1);

    const releaseSend = await releaseReady;
    releaseSend();
    await firstSend;

    expect(session.isTurnRunning()).toBe(true);
  });

  it('keeps the reservation when abort runs before handle.send observes a running turn', async () => {
    let publishRelease!: (release: () => void) => void;
    const releaseReady = new Promise<() => void>((resolve) => {
      publishRelease = resolve;
    });
    let handleTurnRunning = false;
    let sendCalls = 0;
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => {
      sendCalls += 1;
      if (sendCalls > 1) {
        throw new Error('second send reached handle');
      }
      await new Promise<void>((resolve) => {
        publishRelease(() => {
          handleTurnRunning = true;
          resolve();
        });
      });
    });
    handle.isTurnRunning = () => handleTurnRunning;
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: path.join('workspace', 'repo'),
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    const firstSend = session.send('first');
    const releaseSend = await releaseReady;

    await session.abort();

    await expect(session.send('second')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    expect(handle.send).toHaveBeenCalledTimes(1);

    releaseSend();
    await firstSend;
  });

  it('cancels a dispatching reservation before handle.send accepts input', async () => {
    let releaseSend!: () => void;
    let resolveSendStarted!: () => void;
    let sendOpts: Parameters<AgentSessionHandle['send']>[1];
    const sendStarted = new Promise<void>((resolve) => {
      resolveSendStarted = resolve;
    });
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async (_message, opts) => {
      sendOpts = opts;
      resolveSendStarted();
      await new Promise<void>((resolve, reject) => {
        releaseSend = resolve;
        opts?.signal?.addEventListener('abort', () => reject(new Error('send cancelled')), { once: true });
      });
    });
    handle.abort = vi.fn(async () => undefined);
    handle.isTurnRunning = () => false;
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: path.join('workspace', 'repo'),
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    const firstSend = session.send('first');
    await sendStarted;
    await session.abort();
    const signalWasAborted = sendOpts?.signal?.aborted;
    releaseSend();

    await expect(firstSend).resolves.toEqual({ accepted: false, reason: 'cancelled-before-dispatch' });
    expect(signalWasAborted).toBe(true);
    expect(handle.abort).toHaveBeenCalledTimes(1);
  });

  it('does not release a dispatching reservation from an older terminal event', async () => {
    let releaseSend!: () => void;
    let resolveSendStarted!: () => void;
    let sendCalls = 0;
    const sendStarted = new Promise<void>((resolve) => {
      resolveSendStarted = resolve;
    });
    const handle = createHandle({ id: 'thread-1' });
    const events = createAsyncQueue<AgentEvent>();
    handle.events = () => events;
    handle.send = vi.fn(async () => {
      sendCalls += 1;
      if (sendCalls > 1) {
        throw new Error('second send reached handle');
      }
      resolveSendStarted();
      await new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
    });
    handle.isTurnRunning = () => false;
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const terminalEventObserved = new Promise<void>((resolveEvent) => {
      const unsubscribe = session.onEvent(() => {
        unsubscribe();
        resolveEvent();
      });
    });

    const firstSend = session.send('first');
    await sendStarted;
    events.push({ type: 'done', data: {}, source: 'codex' });
    await terminalEventObserved;

    await expect(session.send('second')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });

    releaseSend();
    await expect(firstSend).resolves.toEqual({ accepted: true });
    events.end();
  });

  it('does not start handle.send when onAccepted fails', async () => {
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => undefined);
    const acceptError = new Error('accept failed');
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    await expect(session.send('first', { onAccepted: () => { throw acceptError; } })).rejects.toBe(acceptError);
    expect(handle.send).not.toHaveBeenCalled();
    await expect(session.send('second')).resolves.toEqual({ accepted: true });
    expect(handle.send).toHaveBeenCalledTimes(1);
  });

  it('does not run accepted persistence or provider send when beforeProviderStart fails', async () => {
    const beforeError = new Error('durable acceptance CAS failed');
    const handle = createHandle({ id: 'thread-before-provider-start' });
    handle.send = vi.fn(async () => undefined);
    const session = new Session({
      id: 'before-provider-start-failure',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const onAccepted = vi.fn();

    await expect(
      session.send('first', {
        beforeProviderStart: () => {
          throw beforeError;
        },
        onAccepted,
      }),
    ).rejects.toBe(beforeError);

    expect(onAccepted).not.toHaveBeenCalled();
    expect(handle.send).not.toHaveBeenCalled();
    await expect(session.send('second')).resolves.toEqual({ accepted: true });
  });

  it('keeps the session reusable when provider option preflight rejects before dispatch', async () => {
    vi.useFakeTimers();
    const preflightError = new TurnPermissionPolicyUnsupportedError('pi', 'ask');
    const handle = createHandle({ id: 'thread-send-preflight' });
    handle.validateSendOptions = vi.fn(() => {
      throw preflightError;
    });
    handle.send = vi.fn(async () => undefined);
    handle.close = vi.fn(async () => undefined);
    const session = new Session({
      id: 'send-preflight',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const beforeProviderStart = vi.fn();
    const onAccepted = vi.fn();
    const send = () => session.send('message', { beforeProviderStart, onAccepted });

    try {
      await expect(send()).rejects.toBe(preflightError);
      await expect(send()).rejects.toBe(preflightError);
      expect(session.isTurnRunning()).toBe(false);
      expect(session.getStatus()).toBe('active');

      await vi.advanceTimersByTimeAsync(300);
      await expect(send()).rejects.toBe(preflightError);

      expect(handle.validateSendOptions).toHaveBeenCalledTimes(3);
      expect(beforeProviderStart).not.toHaveBeenCalled();
      expect(onAccepted).not.toHaveBeenCalled();
      expect(handle.send).not.toHaveBeenCalled();
      expect(handle.close).not.toHaveBeenCalled();
      expect(session.getStatus()).toBe('active');
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs reservation state preparation before provider option preflight', async () => {
    const order: string[] = [];
    const handle = createHandle({ id: 'thread-reserved-preflight' });
    handle.validateSendOptions = vi.fn(() => {
      order.push('preflight');
    });
    handle.send = vi.fn(async () => {
      order.push('provider');
    });
    const session = new Session({
      id: 'reserved-preflight',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    await expect(
      session.send('first', {
        afterTurnReserved: () => {
          order.push('reserved');
        },
      }),
    ).resolves.toEqual({ accepted: true });

    expect(order).toEqual(['reserved', 'preflight', 'provider']);
  });

  it('stops before validation or durable acceptance when cancelled during reservation preparation', async () => {
    let releasePreparation!: () => void;
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = resolve;
    });
    const handle = createHandle({ id: 'thread-reserved-cancelled' });
    handle.validateSendOptions = vi.fn();
    handle.send = vi.fn(async () => undefined);
    handle.abort = vi.fn(async () => undefined);
    const session = new Session({
      id: 'reserved-cancelled',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const beforeProviderStart = vi.fn();
    const onAccepted = vi.fn();
    const sending = session.send('first', {
      afterTurnReserved: () => preparation,
      beforeProviderStart,
      onAccepted,
    });
    await Promise.resolve();

    await session.abort();
    releasePreparation();

    await expect(sending).resolves.toEqual({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    });
    expect(handle.validateSendOptions).not.toHaveBeenCalled();
    expect(beforeProviderStart).not.toHaveBeenCalled();
    expect(onAccepted).not.toHaveBeenCalled();
    expect(handle.send).not.toHaveBeenCalled();
  });

  it('does not run reservation preparation when the external signal is already aborted', async () => {
    const handle = createHandle({ id: 'thread-pre-cancelled' });
    handle.send = vi.fn(handle.send);
    const session = new Session({
      id: 'reserved-pre-cancelled',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const afterTurnReserved = vi.fn();
    const controller = new AbortController();
    controller.abort();

    await expect(
      session.send('first', { signal: controller.signal, afterTurnReserved }),
    ).resolves.toEqual({ accepted: false, reason: 'cancelled-before-dispatch' });
    expect(afterTurnReserved).not.toHaveBeenCalled();
    expect(handle.send).not.toHaveBeenCalled();
  });

  it('does not run reservation state preparation when another turn is active', async () => {
    let releaseSend!: () => void;
    const sendBarrier = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const handle = createHandle({ id: 'thread-reserved-busy' });
    handle.send = vi.fn(async () => sendBarrier);
    const session = new Session({
      id: 'reserved-busy',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    const firstSend = session.send('first');
    await vi.waitFor(() => expect(handle.send).toHaveBeenCalledOnce());
    const afterTurnReserved = vi.fn();

    await expect(session.send('second', { afterTurnReserved })).rejects.toMatchObject({
      code: 'SESSION_RUNNING',
    });
    expect(afterTurnReserved).not.toHaveBeenCalled();

    releaseSend();
    await expect(firstSend).resolves.toEqual({ accepted: true });
  });

  it('awaits beforeProviderStart before accepted persistence and provider dispatch', async () => {
    const order: string[] = [];
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const handle = createHandle({ id: 'thread-before-provider-order' });
    handle.send = vi.fn(async () => {
      order.push('provider');
    });
    const session = new Session({
      id: 'before-provider-start-order',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    const sending = session.send('first', {
      beforeProviderStart: async () => {
        order.push('barrier-start');
        await barrier;
        order.push('barrier-end');
      },
      onAccepted: () => {
        order.push('accepted');
      },
    });
    await vi.waitFor(() => expect(order).toEqual(['barrier-start']));
    await expect(session.send('second')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });

    releaseBarrier();
    await expect(sending).resolves.toEqual({ accepted: true });
    expect(order).toEqual(['barrier-start', 'barrier-end', 'accepted', 'provider']);
  });

  it('awaits the host turn lifecycle barrier and releases an undispatched generation', async () => {
    const order: string[] = [];
    const handle = createHandle({ id: 'thread-host-turn-lifecycle' });
    handle.send = vi.fn(async () => {
      order.push('provider');
    });
    const session = new Session({
      id: 'host-turn-lifecycle',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    session.setTurnLifecycleObserver({
      beforeProviderStart: async (turnGeneration) => {
        order.push(`host:${turnGeneration}`);
      },
      onUndispatched: async (turnGeneration) => {
        order.push(`undispatched:${turnGeneration}`);
      },
      onTerminal: vi.fn(),
    });

    await expect(
      session.send('first', {
        beforeProviderStart: () => {
          order.push('caller');
        },
        onAccepted: () => {
          order.push('accepted');
          throw new Error('persist failed');
        },
      }),
    ).rejects.toThrow('persist failed');

    expect(order).toEqual(['host:1', 'caller', 'accepted', 'undispatched:1']);
    expect(handle.send).not.toHaveBeenCalled();
  });

  it('reports the exact observed generation before terminal event listeners', async () => {
    const events = createAsyncQueue<AgentEvent>();
    const handle = createHandle({ id: 'thread-host-turn-terminal' });
    handle.events = () => events;
    handle.send = vi.fn(async () => undefined);
    const session = new Session({
      id: 'host-turn-terminal',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const order: string[] = [];
    let observerEvent: AgentEvent | null = null;
    let listenerEvent: AgentEvent | null = null;
    session.setTurnLifecycleObserver({
      beforeProviderStart: vi.fn(),
      onUndispatched: vi.fn(),
      onTerminal: ({ turnGeneration, event, isCurrentGeneration }) => {
        observerEvent = event;
        order.push(`terminal:${turnGeneration}:${isCurrentGeneration}`);
      },
    });
    const terminalObserved = new Promise<void>((resolve) => {
      const unsubscribe = session.onEvent((event) => {
        listenerEvent = event;
        order.push('listener');
        unsubscribe();
        resolve();
      });
    });

    await session.send('first');
    events.push({ type: 'done', data: {}, source: 'codex' });
    await terminalObserved;

    expect(order).toEqual(['terminal:1:true', 'listener']);
    expect(listenerEvent).toBe(observerEvent);
    events.end();
  });

  it('does not end the foreground lifecycle for a background terminal event', async () => {
    const events = createAsyncQueue<AgentEvent>();
    const handle = createHandle({ id: 'thread-host-turn-background-terminal' });
    handle.events = () => events;
    handle.send = vi.fn(async () => undefined);
    const session = new Session({
      id: 'host-turn-background-terminal',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const onTerminal = vi.fn();
    session.setTurnLifecycleObserver({
      beforeProviderStart: vi.fn(),
      onUndispatched: vi.fn(),
      onTerminal,
    });
    const backgroundObserved = new Promise<void>((resolve) => {
      const unsubscribe = session.onEvent((event) => {
        if (event.turnScope !== 'background') return;
        unsubscribe();
        resolve();
      });
    });

    await session.send('first');
    events.push({ type: 'done', data: {}, source: 'codex', turnScope: 'background' });
    await backgroundObserved;

    expect(onTerminal).not.toHaveBeenCalled();
    events.end();
  });

  it('does not persist acceptance when cancelled during the pre-provider barrier', async () => {
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const handle = createHandle({ id: 'thread-before-provider-cancelled' });
    handle.send = vi.fn(async () => undefined);
    handle.abort = vi.fn(async () => undefined);
    const session = new Session({
      id: 'before-provider-cancelled',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const onAccepted = vi.fn();
    const sending = session.send('first', {
      beforeProviderStart: () => barrier,
      onAccepted,
    });
    await Promise.resolve();

    await session.abort();
    releaseBarrier();

    await expect(sending).resolves.toEqual({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    });
    expect(onAccepted).not.toHaveBeenCalled();
    expect(handle.send).not.toHaveBeenCalled();
  });

  it('runs onDispatching after acceptance and immediately before vendor send', async () => {
    const calls: string[] = [];
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => {
      calls.push('vendor');
    });
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    await expect(session.send('first', {
      onAccepted: () => {
        calls.push('accepted');
      },
      onDispatching: () => {
        calls.push('dispatching');
      },
    })).resolves.toEqual({ accepted: true });

    expect(calls).toEqual(['accepted', 'dispatching', 'vendor']);
  });

  it('keeps the reservation while onAccepted is awaiting', async () => {
    let releaseAccepted!: () => void;
    const acceptedReady = new Promise<void>((resolve) => {
      releaseAccepted = resolve;
    });
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => undefined);
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    const firstSend = session.send('first', { onAccepted: () => acceptedReady });
    await Promise.resolve();

    await expect(session.send('second')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    expect(handle.send).not.toHaveBeenCalled();

    releaseAccepted();
    await firstSend;
    expect(handle.send).toHaveBeenCalledTimes(1);
  });

  it('does not release an accepting reservation from an older terminal event', async () => {
    let releaseAccepted!: () => void;
    const acceptedReady = new Promise<void>((resolve) => {
      releaseAccepted = resolve;
    });
    const events = createAsyncQueue<AgentEvent>();
    let terminalEventConsumed!: () => void;
    const terminalEventObserved = new Promise<void>((resolve) => {
      terminalEventConsumed = resolve;
    });
    const handle = createHandle({ id: 'thread-1' });
    handle.events = () => ({
      [Symbol.asyncIterator]() {
        const inner = events[Symbol.asyncIterator]();
        let yieldedCount = 0;
        return {
          async next() {
            if (yieldedCount === 1) terminalEventConsumed();
            const result = await inner.next();
            if (!result.done) yieldedCount += 1;
            return result;
          },
        };
      },
    });
    handle.send = vi.fn(async () => undefined);
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const seen: AgentEvent[] = [];
    session.onEvent((event) => {
      seen.push(event);
    });

    const firstSend = session.send('first', { onAccepted: () => acceptedReady });
    await Promise.resolve();
    events.push({ type: 'status', data: { isRunning: false }, source: 'codex' });
    await terminalEventObserved;

    expect(seen).toEqual([]);
    await expect(session.send('second')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    expect(handle.send).not.toHaveBeenCalled();

    releaseAccepted();
    await firstSend;
    expect(handle.send).toHaveBeenCalledTimes(1);
    events.end();
  });

  it('does not start handle.send when abort happens while onAccepted is awaiting', async () => {
    let releaseAccepted!: () => void;
    const acceptedReady = new Promise<void>((resolve) => {
      releaseAccepted = resolve;
    });
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => undefined);
    handle.abort = vi.fn(async () => undefined);
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    const firstSend = session.send('first', { onAccepted: () => acceptedReady });
    await Promise.resolve();

    await session.abort();
    await expect(session.send('second')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });

    releaseAccepted();
    await expect(firstSend).resolves.toEqual({ accepted: false, reason: 'cancelled-before-dispatch' });
    expect(handle.send).not.toHaveBeenCalled();

    await session.send('second');
    expect(handle.send).toHaveBeenCalledTimes(1);
  });

  it('emits a terminal error and closes the session after the event iterator crashes', async () => {
    const crash = new Error('events crashed token=private-fixture');
    const logger = createLogger();
    const logCrash = vi.spyOn(logger, 'error');
    let crashIterator!: () => void;
    const crashReady = new Promise<void>((resolve) => {
      crashIterator = resolve;
    });
    let releaseClose!: () => void;
    const closeReady = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => undefined);
    handle.close = vi.fn(async () => closeReady);
    const crashingEvents: AsyncIterable<never> = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<never>> {
            await crashReady;
            throw crash;
          },
        };
      },
    };
    handle.events = () => crashingEvents;
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger,
    });
    const order: string[] = [];
    const terminalEvents: AgentEvent[] = [];
    session.onEvent((event) => {
      if (event.type === 'error') {
        terminalEvents.push(event);
        order.push('error');
      }
    });
    let closedObserved = false;
    const statusChanged = new Promise<void>((resolve) => {
      session.onStatusChange((status) => {
        if (status === 'closed') {
          closedObserved = true;
          order.push('closed');
          resolve();
        }
      });
    });

    await session.send('first');
    crashIterator();
    await Promise.resolve();
    await Promise.resolve();

    expect(terminalEvents).toContainEqual(expect.objectContaining({
      type: 'error',
      data: expect.objectContaining({
        reason: 'session_event_loop_crashed',
        message: 'Session event loop stopped unexpectedly: Error: events crashed token=[REDACTED]',
        isTerminal: true,
      }),
    }));
    expect(session.getObservedCurrentTurnTerminal()).toMatchObject({
      kind: 'error', message: 'Session event loop stopped unexpectedly: Error: events crashed token=[REDACTED]',
    });
    expect(logCrash).toHaveBeenCalledWith('event loop crashed', expect.objectContaining({
      stack: expect.stringContaining('maker.test.ts'),
    }));
    expect(JSON.stringify(logCrash.mock.calls)).not.toContain('private-fixture');
    expect(order).toEqual(['error']);
    expect(closedObserved).toBe(false);
    expect(handle.close).toHaveBeenCalledTimes(1);
    expect(session.getStatus()).toBe('active');
    await expect(session.send('second')).rejects.toThrow('is closing');

    releaseClose();
    await statusChanged;
    expect(order).toEqual(['error', 'closed']);
    expect(session.getStatus()).toBe('closed');
    await expect(session.send('third')).rejects.toThrow('is closed');
    expect(handle.send).toHaveBeenCalledTimes(1);
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('does not publish closed when an iterator crash cannot close the handle', async () => {
    const handle = createHandle({ id: 'thread-crash-close-failed' });
    handle.close = vi.fn(async () => {
      throw new Error('transport close failed');
    });
    handle.events = () => ({
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<never>> {
            throw new Error('events crashed');
          },
        };
      },
    });
    const session = new Session({
      id: 'session-crash-close-failed',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const terminalErrors: AgentEvent[] = [];
    session.onEvent((event) => {
      if (event.type === 'error') terminalErrors.push(event);
    });
    const statusChanged = new Promise<void>((resolve) => {
      session.onStatusChange((status) => {
        if (status === 'error') resolve();
      });
    });

    await statusChanged;

    expect(terminalErrors).toContainEqual(expect.objectContaining({
      type: 'error',
      data: expect.objectContaining({
        reason: 'session_event_loop_crashed',
        isTerminal: true,
      }),
    }));
    expect(session.getStatus()).toBe('error');
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('emits a terminal error before closing when the event iterator ends during an active turn', async () => {
    let releaseEnd!: () => void;
    const endReady = new Promise<void>((resolve) => {
      releaseEnd = resolve;
    });
    let running = false;
    const handle = createHandle({ id: 'thread-natural-end-active-turn' });
    handle.send = vi.fn(async () => {
      running = true;
    });
    handle.isTurnRunning = () => running;
    handle.events = () => ({
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<never>> {
            await endReady;
            return { done: true, value: undefined as never };
          },
        };
      },
    });
    const session = new Session({
      id: 'session-natural-end-active-turn',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const order: string[] = [];
    const terminalErrors: AgentEvent[] = [];
    session.onEvent((event) => {
      if (event.type === 'error') {
        terminalErrors.push(event);
        order.push('error');
      }
    });
    const closed = new Promise<void>((resolve) => {
      session.onStatusChange((status) => {
        if (status === 'closed') {
          order.push('closed');
          resolve();
        }
      });
    });

    await session.send('first');
    releaseEnd();
    await closed;

    expect(terminalErrors).toContainEqual(expect.objectContaining({
      type: 'error',
      data: expect.objectContaining({
        reason: 'session_event_loop_crashed',
        isTerminal: true,
      }),
    }));
    expect(order).toEqual(['error', 'closed']);
    expect(session.getStatus()).toBe('closed');
  });

  it('clears the turn stall watchdog when the event iterator ends naturally', async () => {
    vi.useFakeTimers();
    try {
      let releaseEnd!: () => void;
      const endReady = new Promise<void>((resolve) => {
        releaseEnd = resolve;
      });
      let running = false;
      const handle = createHandle({ id: 'thread-natural-end' });
      handle.send = vi.fn(async () => {
        running = true;
      });
      handle.isTurnRunning = () => running;
      handle.events = () => ({
        [Symbol.asyncIterator]() {
          let ended = false;
          return {
            async next(): Promise<IteratorResult<AgentEvent>> {
              if (!ended) {
                ended = true;
                await endReady;
                return { done: false, value: { type: 'done', data: {}, source: 'codex' } };
              }
              return { done: true, value: undefined as never };
            },
          };
        },
      });
      const session = new Session({
        id: 'session-natural-end',
        agentKind: 'codex',
        workDir: '/repo',
        handle,
        capabilities: createAgent(async () => handle).capabilities,
        logger: createLogger(),
        turnStallMs: 1_000,
      });
      const closed = new Promise<void>((resolve) => {
        session.onStatusChange((status) => {
          if (status === 'closed') resolve();
        });
      });

      await session.send('first');
      const terminalErrors: AgentEvent[] = [];
      session.onEvent((event) => {
        if (event.type === 'error') terminalErrors.push(event);
      });
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      running = false;
      releaseEnd();
      await closed;
      expect(vi.getTimerCount()).toBe(0);
      expect(terminalErrors).toEqual([]);
      expect(session.wasClosedByRuntime()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels an in-flight send when the event iterator ends naturally', async () => {
    let releaseEnd!: () => void;
    const endReady = new Promise<void>((resolve) => {
      releaseEnd = resolve;
    });
    let sendEntered!: () => void;
    const sendReady = new Promise<void>((resolve) => {
      sendEntered = resolve;
    });
    const handle = createHandle({ id: 'thread-natural-end-pending-send' });
    handle.send = vi.fn(async (_message, opts) => {
      sendEntered();
      await new Promise<void>((resolve) => {
        if (opts?.signal?.aborted) {
          resolve();
          return;
        }
        opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    });
    handle.events = () => ({
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<never>> {
            await endReady;
            return { done: true, value: undefined as never };
          },
        };
      },
    });
    const session = new Session({
      id: 'session-natural-end-pending-send',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const closed = new Promise<void>((resolve) => {
      session.onStatusChange((status) => {
        if (status === 'closed') resolve();
      });
    });
    const terminalErrors: AgentEvent[] = [];

    session.onEvent((event) => {
      if (event.type === 'error') terminalErrors.push(event);
    });
    const sendPromise = session.send('first');
    await sendReady;
    releaseEnd();
    await closed;

    await expect(sendPromise).rejects.toMatchObject({
      code: 'TURN_DISPATCH_UNCONFIRMED',
    });
    expect(terminalErrors).toContainEqual(expect.objectContaining({
      type: 'error',
      data: expect.objectContaining({
        reason: 'session_event_loop_crashed',
        isTerminal: true,
      }),
    }));
    expect(session.getStatus()).toBe('closed');
  });

  it('lets an explicit close own the closed status when the event iterator ends first', async () => {
    let releaseEnd!: () => void;
    const endReady = new Promise<void>((resolve) => {
      releaseEnd = resolve;
    });
    let releaseClose!: () => void;
    const closeReady = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const handle = createHandle({ id: 'thread-natural-end-during-close' });
    handle.close = vi.fn(async () => closeReady);
    handle.events = () => ({
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<never>> {
            await endReady;
            return { done: true, value: undefined as never };
          },
        };
      },
    });
    const session = new Session({
      id: 'session-natural-end-during-close',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const terminalErrors: AgentEvent[] = [];
    session.onEvent((event) => {
      if (event.type === 'error') terminalErrors.push(event);
    });

    const closePromise = session.close();
    releaseEnd();
    await Promise.resolve();
    await Promise.resolve();

    expect(session.getStatus()).toBe('active');
    expect(terminalErrors).toEqual([]);

    releaseClose();
    await closePromise;
    expect(session.getStatus()).toBe('closed');
    expect(handle.close).toHaveBeenCalledTimes(1);
    expect(session.wasClosedByRuntime()).toBe(false);
  });

  it('does not report direct close() or closeIfIdle() as a runtime self-close', async () => {
    const createIdleSession = (id: string) => {
      const handle = createHandle({ id: `thread-${id}` });
      handle.close = vi.fn(async () => undefined);
      return new Session({
        id,
        agentKind: 'codex',
        workDir: '/repo',
        handle,
        capabilities: createAgent(async () => handle).capabilities,
        logger: createLogger(),
      });
    };
    const direct = createIdleSession('session-direct-close');
    await direct.close();
    expect(direct.getStatus()).toBe('closed');
    expect(direct.wasClosedByRuntime()).toBe(false);

    const idle = createIdleSession('session-close-if-idle');
    await expect(idle.closeIfIdle()).resolves.toBe(true);
    expect(idle.getStatus()).toBe('closed');
    expect(idle.wasClosedByRuntime()).toBe(false);
  });

  it('does not revive a closed session when abort is called after the event iterator crashes', async () => {
    const crash = new Error('events crashed');
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => undefined);
    handle.abort = vi.fn(async () => undefined);
    const crashingEvents: AsyncIterable<never> = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<never>> {
            throw crash;
          },
        };
      },
    };
    handle.events = () => crashingEvents;
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const statusChanged = new Promise<void>((resolve) => {
      session.onStatusChange((status) => {
        if (status === 'closed') resolve();
      });
    });

    await expect(session.send('first')).rejects.toMatchObject({
      code: 'TURN_DISPATCH_UNCONFIRMED',
    });
    await statusChanged;
    await session.abort();

    expect(session.getStatus()).toBe('closed');
    await expect(session.send('second')).rejects.toThrow('is closed');
    expect(handle.send).toHaveBeenCalledTimes(1);
  });

  it('does not revive a closed session when the event iterator crashes while abort is awaiting', async () => {
    let releaseAbort!: () => void;
    const abortReady = new Promise<void>((resolve) => {
      releaseAbort = resolve;
    });
    let crashIterator!: () => void;
    const crashReady = new Promise<void>((resolve) => {
      crashIterator = resolve;
    });
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => undefined);
    handle.abort = vi.fn(async () => {
      await abortReady;
    });
    const crashingEvents: AsyncIterable<never> = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<never>> {
            await crashReady;
            throw new Error('events crashed during abort');
          },
        };
      },
    };
    handle.events = () => crashingEvents;
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const statusChanged = new Promise<void>((resolve) => {
      session.onStatusChange((status) => {
        if (status === 'closed') resolve();
      });
    });

    await session.send('first');
    const abortPromise = session.abort();
    crashIterator();
    await statusChanged;
    releaseAbort();
    await abortPromise;

    expect(session.getStatus()).toBe('closed');
    await expect(session.send('second')).rejects.toThrow('is closed');
    expect(handle.send).toHaveBeenCalledTimes(1);
  });

  it('does not duplicate a current terminal error when the iterator crashes while provider send is pending', async () => {
    let markSendEntered!: () => void;
    const sendEntered = new Promise<void>((resolve) => {
      markSendEntered = resolve;
    });
    let releaseSend!: () => void;
    const sendReady = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => {
      markSendEntered();
      await sendReady;
    });
    handle.isTurnRunning = () => false;
    handle.close = vi.fn(async () => undefined);
    handle.events = () => ({
      [Symbol.asyncIterator]() {
        let first = true;
        return {
          async next(): Promise<IteratorResult<AgentEvent>> {
            if (first) {
              first = false;
              await sendEntered;
              return {
                done: false,
                value: {
                  type: 'error',
                  data: {
                    message: 'terminal error before provider send settled',
                    reason: 'original_terminal',
                    isTerminal: true,
                  },
                  source: 'codex',
                },
              };
            }
            throw new Error('events crashed after terminal error');
          },
        };
      },
    });
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const terminalReasons: Array<string | undefined> = [];
    session.onEvent((event) => {
      if (event.type === 'error') {
        terminalReasons.push((event.data as { reason?: string }).reason);
      }
    });
    const closed = new Promise<void>((resolve) => {
      session.onStatusChange((status) => {
        if (status === 'closed') resolve();
      });
    });

    const sendPromise = session.send('first');
    await closed;
    releaseSend();
    await expect(sendPromise).rejects.toMatchObject({
      code: 'TURN_DISPATCH_UNCONFIRMED',
    });

    expect(terminalReasons).toEqual(['original_terminal']);
  });

  it('does not attribute a queued prior-turn error to a newer non-Codex dispatch', async () => {
    let releasePriorError!: () => void;
    const priorErrorReady = new Promise<void>((resolve) => {
      releasePriorError = resolve;
    });
    let releaseCrash!: () => void;
    const crashReady = new Promise<void>((resolve) => {
      releaseCrash = resolve;
    });
    let sendEntered!: () => void;
    const sendReady = new Promise<void>((resolve) => {
      sendEntered = resolve;
    });
    let running = false;
    const handle = createHandle({ id: 'thread-queued-prior-error', agentKind: 'claude-code' });
    handle.isTurnRunning = () => running;
    handle.send = vi.fn(async (message, opts) => {
      if (message.content === 'first') {
        running = false;
        return;
      }
      sendEntered();
      await new Promise<void>((resolve) => {
        if (opts?.signal?.aborted) {
          resolve();
          return;
        }
        opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    });
    handle.events = () => ({
      [Symbol.asyncIterator]() {
        let first = true;
        return {
          async next(): Promise<IteratorResult<AgentEvent>> {
            if (first) {
              first = false;
              await priorErrorReady;
              return {
                done: false,
                value: {
                  type: 'error',
                  data: {
                    message: 'queued prior-turn terminal error',
                    reason: 'prior_terminal',
                    isTerminal: true,
                  },
                  source: 'claude-code',
                },
              };
            }
            await crashReady;
            throw new Error('events crashed during newer dispatch');
          },
        };
      },
    });
    const session = new Session({
      id: 'session-queued-prior-error',
      agentKind: 'claude-code',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle, 'claude-code').capabilities,
      logger: createLogger(),
    });
    const terminalReasons: Array<string | undefined> = [];
    session.onEvent((event) => {
      if (event.type === 'error') {
        terminalReasons.push((event.data as { reason?: string }).reason);
      }
    });
    const closed = new Promise<void>((resolve) => {
      session.onStatusChange((status) => {
        if (status === 'closed') resolve();
      });
    });

    await session.send('first');
    const secondSend = session.send('second');
    await sendReady;
    releasePriorError();
    await Promise.resolve();
    releaseCrash();
    await closed;

    await expect(secondSend).rejects.toMatchObject({
      code: 'TURN_DISPATCH_UNCONFIRMED',
    });
    expect(terminalReasons).toEqual(['prior_terminal', 'session_event_loop_crashed']);
  });

  it('reports a crash after a queued prior-turn terminal event when a newer turn is running', async () => {
    let releasePriorDone!: () => void;
    const priorDoneReady = new Promise<void>((resolve) => {
      releasePriorDone = resolve;
    });
    let releaseCrash!: () => void;
    const crashReady = new Promise<void>((resolve) => {
      releaseCrash = resolve;
    });
    let running = false;
    const handle = createHandle({ id: 'thread-1' });
    handle.isTurnRunning = () => running;
    handle.send = vi.fn(async (message) => {
      running = message.content === 'second';
    });
    handle.close = vi.fn(async () => undefined);
    handle.events = () => ({
      [Symbol.asyncIterator]() {
        let first = true;
        return {
          async next(): Promise<IteratorResult<AgentEvent>> {
            if (first) {
              first = false;
              await priorDoneReady;
              return { done: false, value: { type: 'done', data: {}, source: 'codex' } };
            }
            await crashReady;
            throw new Error('events crashed during newer turn');
          },
        };
      },
    });
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const terminalErrors: AgentEvent[] = [];
    session.onEvent((event) => {
      if (event.type === 'error') terminalErrors.push(event);
    });
    const closed = new Promise<void>((resolve) => {
      session.onStatusChange((status) => {
        if (status === 'closed') resolve();
      });
    });

    await session.send('first');
    running = false;
    await session.send('second');
    releasePriorDone();
    await Promise.resolve();
    releaseCrash();
    await closed;

    expect(terminalErrors).toContainEqual(expect.objectContaining({
      type: 'error',
      data: expect.objectContaining({
        reason: 'session_event_loop_crashed',
        isTerminal: true,
      }),
    }));
  });

  it('does not call handle.send when close happens during onAccepted', async () => {
    let releaseAccepted!: () => void;
    const acceptedReady = new Promise<void>((resolve) => {
      releaseAccepted = resolve;
    });
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => undefined);
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    const firstSend = session.send('first', { onAccepted: () => acceptedReady });
    await Promise.resolve();
    await session.close();
    releaseAccepted();

    await expect(firstSend).rejects.toThrow('is closed');
    expect(handle.send).not.toHaveBeenCalled();
    expect(session.isTurnRunning()).toBe(false);
  });

  it('keeps the session open when closeIfIdle loses to an accepting send', async () => {
    let releaseAccepted!: () => void;
    const acceptedReady = new Promise<void>((resolve) => {
      releaseAccepted = resolve;
    });
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => undefined);
    handle.close = vi.fn(async () => undefined);
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    const send = session.send('first', { onAccepted: () => acceptedReady });
    await Promise.resolve();

    await expect(session.closeIfIdle()).resolves.toBe(false);
    expect(handle.close).not.toHaveBeenCalled();

    releaseAccepted();
    await expect(send).resolves.toEqual({ accepted: true });
  });

  it('rejects a send that starts after closeIfIdle reserves the session close', async () => {
    let releaseClose!: () => void;
    const handle = createHandle({ id: 'thread-1' });
    handle.send = vi.fn(async () => undefined);
    handle.close = vi.fn(() => new Promise<void>((resolve) => {
      releaseClose = resolve;
    }));
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });

    const close = session.closeIfIdle();

    await expect(session.send('late send')).rejects.toThrow('is closing');
    expect(handle.send).not.toHaveBeenCalled();

    releaseClose();
    await expect(close).resolves.toBe(true);
  });

  it('releases the failed send reservation but fences reuse until terminal drain closes', async () => {
    const handle = createHandle({ id: 'thread-1' });
    const firstError = new Error('boom');
    handle.close = vi.fn(async () => undefined);
    handle.send = vi.fn()
      .mockRejectedValueOnce(firstError)
      .mockResolvedValueOnce(undefined);
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: createAgent(async () => handle).capabilities,
      logger: createLogger(),
    });
    const closed = new Promise<void>((resolve) => {
      session.onStatusChange((status) => {
        if (status === 'closed') resolve();
      });
    });

    await expect(session.send('first')).rejects.toBe(firstError);
    expect(session.isTurnRunning()).toBe(false);
    await expect(session.send('second')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    expect(handle.send).toHaveBeenCalledTimes(1);

    await closed;
    expect(session.getStatus()).toBe('closed');
    expect(handle.close).toHaveBeenCalledTimes(1);
  });
});

describe('Session permission mode leases', () => {
  it('serializes live changes and skips a stale conditional restore', async () => {
    const handle = createHandle({ id: 'permission-thread' });
    const applied: PermissionMode[] = [];
    handle.setPermissionMode = vi.fn(async (mode: PermissionMode) => {
      applied.push(mode);
    });
    const baseCapabilities = createAgent(async () => handle).capabilities;
    const session = new Session({
      id: 'permission-session',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: {
        ...baseCapabilities,
        permissionModes: [
          { id: 'ask', displayName: 'Ask' },
          { id: 'auto', displayName: 'Auto' },
          { id: 'bypassPermissions', displayName: 'Full access' },
        ],
        setPermissionModeMidSession: { supported: true },
      },
      logger: createLogger(),
      permissionMode: 'bypassPermissions',
    });

    const temporary = await session.setPermissionModeTracked('ask');
    const userChange = session.setPermissionMode('auto');
    const restored = session.setPermissionModeIfUnchanged(temporary, 'bypassPermissions');

    await expect(userChange).resolves.toBeUndefined();
    await expect(restored).resolves.toBe(false);
    expect(applied).toEqual(['ask', 'auto']);
    expect(session.permissionModeState).toEqual({ mode: 'auto', generation: 2 });
  });

  it('waits for an in-flight permission transition before reserving the next turn', async () => {
    const handle = createHandle({ id: 'permission-transition-thread' });
    handle.send = vi.fn(async () => undefined);
    let releasePermission!: () => void;
    handle.setPermissionMode = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releasePermission = resolve;
        }),
    );
    const baseCapabilities = createAgent(async () => handle).capabilities;
    const session = new Session({
      id: 'permission-transition-session',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: {
        ...baseCapabilities,
        permissionModes: [
          { id: 'ask', displayName: 'Ask' },
          { id: 'bypassPermissions', displayName: 'Full access' },
        ],
        setPermissionModeMidSession: { supported: true },
      },
      logger: createLogger(),
      permissionMode: 'bypassPermissions',
    });

    const permissionChange = session.setPermissionModeTracked('ask');
    expect(session.stablePermissionModeState).toBeNull();
    const nextTurn = session.send('after permission restore');
    await vi.waitFor(() => expect(handle.setPermissionMode).toHaveBeenCalledOnce());

    expect(handle.send).not.toHaveBeenCalled();
    releasePermission();
    await expect(permissionChange).resolves.toMatchObject({ mode: 'ask' });
    expect(session.stablePermissionModeState).toEqual({ mode: 'ask', generation: 1 });
    await expect(nextTurn).resolves.toEqual({ accepted: true });
    expect(handle.send).toHaveBeenCalledOnce();
  });

  it.each(['ask', 'auto', 'bypassPermissions'] as const)('applies %s immediately during a host turn lease without admitting another turn', async (mode) => {
    const handle = createHandle({ id: 'permission-host-lease-thread' });
    const applied: PermissionMode[] = [];
    handle.setPermissionMode = vi.fn(async (mode: PermissionMode) => {
      applied.push(mode);
    });
    handle.send = vi.fn(async () => undefined);
    const baseCapabilities = createAgent(async () => handle).capabilities;
    const session = new Session({
      id: 'permission-host-lease-session',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: {
        ...baseCapabilities,
        permissionModes: [
          { id: 'ask', displayName: 'Ask' },
          { id: 'auto', displayName: 'Auto' },
          { id: 'bypassPermissions', displayName: 'Full access' },
        ],
        setPermissionModeMidSession: { supported: true },
        turnPermissionPolicy: {
          supported: { supported: true },
          unsupportedPermissionModes: ['bypassPermissions'],
        },
      },
      logger: createLogger(),
      permissionMode: 'bypassPermissions',
    });

    const releaseLease = session.acquireTurnLease();
    const temporary = await session.setPermissionModeTracked('ask');
    const externalChange = session.setPermissionMode(mode);
    await expect(externalChange).resolves.toBeUndefined();
    expect(applied).toEqual(['ask', mode]);
    expect(session.stablePermissionModeState).toEqual({ mode, generation: 2 });
    await expect(
      session.setPermissionModeIfUnchanged(temporary, 'bypassPermissions'),
    ).resolves.toBe(false);
    expect(applied).toEqual(['ask', mode]);

    const nextTurn = session.send('after leased permission change');
    await Promise.resolve();
    expect(handle.send).not.toHaveBeenCalled();
    releaseLease();
    await expect(nextTurn).resolves.toEqual({ accepted: true });
    expect(applied).toEqual(['ask', mode]);
    expect(handle.send).toHaveBeenCalledOnce();
  });

});

describe('Maker invalid-resume persistence bridge', () => {
  it.each(['claude-code', 'pi'] as const)('does not recover or replay a visible %s local app session', async (agentKind) => {
    const storage = createStorage();
    const replay = vi.fn();
    const startSession = vi.fn(async (opts: CreateSessionOptions) => {
      const handle = createHandle({ id: 'sdk-old', agentKind });
      handle.send = vi.fn(async () => {
        if (await opts.onInvalidResumeSession?.('sdk-old')) replay();
        else throw new Error('native history unavailable');
      });
      return handle;
    });
    const maker = new Maker({
      agents: { [agentKind]: createAgent(startSession, agentKind) },
      storage,
      logger: createLogger(),
    });
    const session = await maker.createSession({
      id: 'visible-local-app', agentKind, workingDir: '/repo', model: 'm',
      resumeSessionId: 'sdk-old',
      [LOCAL_AGENT_CLIENT]: { url: 'http://127.0.0.1:1', token: 'invalid-fixture', hostToolsOnly: true },
    });
    try {
      await expect(session.send('app input')).rejects.toThrow('native history unavailable');
      expect(replay).not.toHaveBeenCalled();
      expect((await storage.get(session.id))?.sdkSessionId).toBe('sdk-old');
    } finally {
      await session.close();
    }
  });

  it('injects a compare-and-clear callback for resumed Claude sessions', async () => {
    const storage = createStorage();
    await storage.create({
      id: 'session-1',
      agentKind: 'claude-code',
      workDir: '/repo',
      title: 'Resume me',
      model: 'claude-opus-4-6',
      sdkSessionId: 'sdk-old',
    });
    const startSession = vi.fn(async (opts: CreateSessionOptions) => {
      expect(await opts.onInvalidResumeSession?.('sdk-old')).toBe(true);
      expect(await opts.onInvalidResumeSession?.('sdk-old')).toBe(false);
      return createHandle({ id: '<pending>', agentKind: 'claude-code' });
    });
    const maker = new Maker({
      agents: { 'claude-code': createAgent(startSession, 'claude-code') },
      storage,
      logger: createLogger(),
    });
    await maker.createSession({
      id: 'session-1',
      agentKind: 'claude-code',
      workingDir: '/repo',
      model: 'claude-opus-4-6',
      resumeSessionId: 'sdk-old',
    });
    expect((await storage.get('session-1'))?.sdkSessionId).toBeUndefined();
  });

  it('closes a late startup without replacing the newly selected plugin checkpoint', async () => {
    const storage = createStorage();
    const id = 'switching';
    await storage.create({ id, agentKind: 'claude-code', workDir: '/repo', title: 'Test', model: 'old' });
    const handle = createHandle({ id: 'late-id', agentKind: 'claude-code' });
    const maker = new Maker({
      agents: { 'claude-code': createAgent(async () => {
        await storage.update(id, { agentKind: 'acp', providerId: 'acp-plugin:example:engine', sdkSessionId: 'plugin-id' });
        return handle;
      }, 'claude-code') },
      storage, logger: createLogger(),
    });
    await expect(maker.createSession({ id, agentKind: 'claude-code', workingDir: '/repo', model: 'old' }))
      .rejects.toThrow('ownership changed');
    expect((await storage.get(id))?.sdkSessionId).toBe('plugin-id');
    expect(maker.getSession(id)).toBeUndefined();
  });

  it('keeps the native identity and returns the failure when a plugin resume is unavailable', async () => {
    const storage = createStorage();
    await storage.create({
      id: 'session-1',
      agentKind: 'acp',
      workDir: '/repo',
      title: 'Resume me',
      model: 'default',
      providerId: 'acp-plugin:dsh-acp:dsh',
      sdkSessionId: 'sdk-old',
    });
    const failure = new Error('[PLUGIN_ENGINE_RESUME_UNAVAILABLE] The plugin engine could not restore the previous conversation.');
    const startSession = vi.fn(async (opts: CreateSessionOptions) => {
      expect(opts.onInvalidResumeSession).toBeUndefined();
      throw new AgentStartupStoppedError(failure);
    });
    const maker = new Maker({
      agents: { acp: { ...createAgent(startSession), kind: 'acp' } as BaseAgent },
      storage,
      logger: createLogger(),
    });
    await expect(maker.createSession({
      id: 'session-1',
      agentKind: 'acp',
      workingDir: '/repo',
      model: 'default',
      providerId: 'acp-plugin:dsh-acp:dsh',
      resumeSessionId: 'sdk-old',
    })).rejects.toBe(failure);
    expect(startSession).toHaveBeenCalledOnce();
    expect((await storage.get('session-1'))?.sdkSessionId).toBe('sdk-old');
  });

  it.each([
    { name: 'none when the start froze none', extra: {}, expected: undefined },
    { name: 'the frozen text otherwise', extra: { hostStartupPreferences: { userPrompt: 'MY PERSONAL' } }, expected: 'MY PERSONAL' },
  ])('gives a plugin engine only personal instructions frozen at start: $name', async ({ extra, expected }) => {
    const startSession = vi.fn<(opts: CreateSessionOptions) => Promise<AgentSessionHandle>>(async () => createHandle({ id: 'sdk-1' }));
    const maker = new Maker({
      agents: { acp: { ...createAgent(startSession), kind: 'acp' } as BaseAgent },
      storage: createStorage(),
      logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: async (_sessionId, opts) => {
          opts.userPrompt = `${opts.userPrompt ?? ''}\n\nORCA LEAD ROLE`;
        },
      },
    });
    await maker.createSession({
      id: 'session-1', agentKind: 'acp', workingDir: '/repo', model: 'default',
      providerId: 'acp-plugin:dsh-acp:dsh', userPrompt: 'MY PERSONAL', ...extra,
    });
    expect(startSession.mock.lastCall?.[0].userPrompt).toBe(expected);
  });

  it('injects a compare-and-clear callback for fresh (non-resume) Claude sessions too', async () => {
    const storage = createStorage();
    let captured: CreateSessionOptions['onInvalidResumeSession'];
    const startSession = vi.fn(async (opts: CreateSessionOptions) => {
      captured = opts.onInvalidResumeSession;
      return createHandle({ id: 'sdk-fresh', agentKind: 'claude-code' });
    });
    const maker = new Maker({
      agents: { 'claude-code': createAgent(startSession, 'claude-code') },
      storage,
      logger: createLogger(),
    });
    await maker.createSession({
      id: 'session-fresh',
      agentKind: 'claude-code',
      workingDir: '/repo',
      model: 'claude-opus-4-6',
    });

    expect(captured).toBeDefined();
    expect((await storage.get('session-fresh'))?.sdkSessionId).toBe('sdk-fresh');
    expect(await captured?.('sdk-fresh')).toBe(true);
    expect((await storage.get('session-fresh'))?.sdkSessionId).toBeUndefined();
    expect(await captured?.('sdk-fresh')).toBe(false);
  });

  it('clears after in-flight writes and ignores stale session_id events that arrive after recovery', async () => {
    const baseStorage = createStorage();
    await baseStorage.create({
      id: 'session-1',
      agentKind: 'claude-code',
      workDir: '/repo',
      title: 'Resume me',
      model: 'claude-opus-4-6',
      sdkSessionId: 'sdk-old',
    });

    let releaseOldWrite!: () => void;
    let markOldWriteStarted!: () => void;
    const oldWriteStarted = new Promise<void>((resolve) => {
      markOldWriteStarted = resolve;
    });
    const oldWriteGate = new Promise<void>((resolve) => {
      releaseOldWrite = resolve;
    });
    let shouldBlockOldWrite = true;
    const persistedSdkSessionIds: string[] = [];
    const compareAndClear = vi.fn((id: string, expectedSdkSessionId: string) =>
      baseStorage.compareAndClearSdkSessionId(id, expectedSdkSessionId),
    );
    const storage: SessionStorage = {
      ...baseStorage,
      async update(id, patch) {
        if (typeof patch.sdkSessionId === 'string') {
          persistedSdkSessionIds.push(patch.sdkSessionId);
          if (patch.sdkSessionId === 'sdk-old' && shouldBlockOldWrite) {
            shouldBlockOldWrite = false;
            markOldWriteStarted();
            await oldWriteGate;
          }
        }
        return baseStorage.update(id, patch);
      },
      compareAndClearSdkSessionId: compareAndClear,
    };

    const oldEvents = createAsyncQueue<AgentEvent>();
    const freshEvents = createAsyncQueue<AgentEvent>();
    const oldHandle = createHandle({ id: '<pending>', agentKind: 'claude-code' });
    oldHandle.events = () => oldEvents;
    oldHandle.close = vi.fn(async () => oldEvents.end());
    const freshHandle = createHandle({ id: '<pending>', agentKind: 'claude-code' });
    freshHandle.events = () => freshEvents;
    freshHandle.close = vi.fn(async () => freshEvents.end());

    let startCount = 0;
    const startSession = vi.fn(async (opts: CreateSessionOptions) => {
      startCount += 1;
      if (startCount === 1) return oldHandle;
      expect(await opts.onInvalidResumeSession?.('sdk-old')).toBe(true);
      return freshHandle;
    });
    const maker = new Maker({
      agents: { 'claude-code': createAgent(startSession, 'claude-code') },
      storage,
      logger: createLogger(),
    });

    await maker.createSession({
      id: 'session-1',
      agentKind: 'claude-code',
      workingDir: '/repo',
      model: 'claude-opus-4-6',
      resumeSessionId: 'sdk-old',
    });
    oldEvents.push({ type: 'session_id', data: 'sdk-old', source: 'claude-code' });
    await oldWriteStarted;
    await maker.closeSession('session-1');

    const recoveredSessionPromise = maker.createSession({
      id: 'session-1',
      agentKind: 'claude-code',
      workingDir: '/repo',
      model: 'claude-opus-4-6',
      resumeSessionId: 'sdk-old',
    });
    await vi.waitFor(() => expect(startSession).toHaveBeenCalledTimes(2));
    expect(compareAndClear).not.toHaveBeenCalled();

    releaseOldWrite();
    await recoveredSessionPromise;
    expect(compareAndClear).toHaveBeenCalledTimes(1);
    expect((await storage.get('session-1'))?.sdkSessionId).toBeUndefined();

    freshEvents.push({ type: 'session_id', data: 'sdk-old', source: 'claude-code' });
    freshEvents.push({ type: 'session_id', data: 'sdk-fresh', source: 'claude-code' });
    await vi.waitFor(async () =>
      expect((await storage.get('session-1'))?.sdkSessionId).toBe('sdk-fresh'),
    );
    expect(persistedSdkSessionIds).toEqual(['sdk-old', 'sdk-fresh']);
    await maker.closeSession('session-1');
  });
});

describe('cancelled creation ownership', () => {
  it.each(['prepare', 'native', 'storage', 'succeeded'] as const)(
    'cleans a cancelled %s attempt before starting its replacement', async stage => {
      const gate = createDeferred();
      const entered = createDeferred();
      const storage = createStorage();
      const oldHandle = createHandle({ id: 'old-native' });
      const newHandle = createHandle({ id: 'new-native' });
      const closed = vi.spyOn(oldHandle, 'close');
      let starts = 0;
      const pause = async () => { entered.resolve(); await gate.promise; };
      const write = storage.create.bind(storage);
      if (stage === 'storage') storage.create = async input => {
        const row = await write(input);
        if (starts === 1) await pause();
        return row;
      };
      let prepared = 0;
      const maker = new Maker({
        agents: { codex: createAgent(async () => {
          starts++;
          if (stage === 'native' && starts === 1) await pause();
          return starts === 1 ? oldHandle : newHandle;
        }) }, storage, logger: createLogger(),
        lifecycleHooks: {
          prepareStartOptions: async () => { if (stage === 'prepare' && prepared++ === 0) await pause(); },
          onStartSucceeded: async () => { if (stage === 'succeeded' && starts === 1) await pause(); },
        },
      });
      const created = vi.fn();
      maker.on(e => { if (e.type === 'session:created') created(e.session); });
      const opts: CreateSessionOptions = { id: 'cancelled-task', agentKind: 'codex', workingDir: '/repo', model: 'm' };
      const signal = new AbortController();
      const old = maker.createSession(opts, signal.signal).catch(e => e);
      await entered.promise;
      signal.abort(new Error('cancelled attempt'));
      const replacement = maker.createSession(opts);
      gate.resolve();
      expect(String(await old)).toContain('cancelled attempt');
      const current = await replacement;
      expect(current.getStatus()).toBe('active');
      expect(maker.getSession(opts.id!)).toBe(current);
      expect(created).toHaveBeenCalledTimes(1);
      expect(starts).toBe(stage === 'prepare' ? 1 : 2);
      expect(closed).toHaveBeenCalledTimes(stage === 'prepare' ? 0 : 1);
      if (stage === 'storage' || stage === 'succeeded') {
        expect(await storage.get(opts.id!)).toMatchObject({ sdkSessionId: 'new-native' });
      }
      await maker.shutdown();
    },
  );

  it('bounds replacement waits without losing the old cleanup barrier or another task', async () => {
    vi.useFakeTimers();
    const gate = createDeferred();
    const oldHandle = createHandle({ id: 'old-native' });
    const closed = vi.spyOn(oldHandle, 'close');
    let starts = 0;
    const maker = new Maker({ agents: { codex: createAgent(async () => {
      if (++starts === 1) { await gate.promise; return oldHandle; }
      return createHandle({ id: 'native-' + starts });
    }) }, storage: createStorage(), logger: createLogger() });
    const opts: CreateSessionOptions = { id: 'cancelled-task', agentKind: 'codex', workingDir: '/repo', model: 'm' };
    const cancel = new AbortController();
    const old = maker.createSession(opts, cancel.signal).catch(e => e);
    cancel.abort(new Error('cancelled attempt'));
    try {
      const waiting = maker.createSession(opts).catch(e => e);
      await vi.advanceTimersByTimeAsync(1000);
      expect(String(await waiting)).toContain('cleanup is still pending; retry');
      expect(starts).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      const sibling = await maker.createSession({ ...opts, id: 'sibling' });
      expect(sibling.getStatus()).toBe('active');
      const nextCancel = new AbortController();
      const nextWait = maker.createSession(opts, nextCancel.signal).catch(e => e);
      const abortReason = new Error('replacement cancelled');
      nextCancel.abort(abortReason);
      const aborted = await nextWait;
      expect(aborted).toBe(abortReason);
      expect(String(aborted)).toContain('replacement cancelled');
      expect(vi.getTimerCount()).toBe(0);
      gate.resolve();
      expect(String(await old)).toContain('cancelled attempt');
      expect(closed).toHaveBeenCalledTimes(1);
      const replacement = await maker.createSession(opts);
      expect(replacement.getStatus()).toBe('active');
      expect(maker.getSession('sibling')).toBe(sibling);
      await maker.shutdown();
    } finally { gate.resolve(); vi.useRealTimers(); }
  });

  it('does not begin an already cancelled creation, including anonymous starts', async () => {
    const start = vi.fn(async () => createHandle({ id: 'native' }));
    const maker = new Maker({ agents: { codex: createAgent(start) }, storage: createStorage(), logger: createLogger() });
    const abort = new AbortController(); abort.abort(new Error('cancelled attempt'));
    await expect(maker.createSession({ agentKind: 'codex', workingDir: '/repo', model: 'm' }, abort.signal)).rejects.toThrow('cancelled attempt');
    expect(start).not.toHaveBeenCalled();
    const normal = await maker.createSession({ agentKind: 'codex', workingDir: '/repo', model: 'm' });
    expect(normal.getStatus()).toBe('active');
    await maker.shutdown();
  });
});

it('does not reuse a published session while cancelled creation cleanup is pending', async () => {
  const gate = createDeferred();
  const firstHandle = createHandle({ id: 'first-native' });
  const close = vi.spyOn(firstHandle, 'close').mockImplementation(() => gate.promise);
  const start = vi.fn().mockResolvedValueOnce(firstHandle).mockResolvedValueOnce(createHandle({ id: 'second-native' }));
  const maker = new Maker({ agents: { codex: createAgent(start) }, storage: createStorage(), logger: createLogger() });
  const opts: CreateSessionOptions = { id: 'cancelled-role-task', agentKind: 'codex', workingDir: '/repo', model: 'm' };
  const first = await maker.createSession(opts);
  const closing = maker.closeSessionIfCurrent(first);
  const replacement = maker.createSession(opts);
  expect(start).toHaveBeenCalledTimes(1);
  gate.resolve(); await closing;
  const second = await replacement;
  expect(second).not.toBe(first);
  expect(second.getStatus()).toBe('active');
  expect(maker.getSession(opts.id!)).toBe(second);
  expect(close).toHaveBeenCalledTimes(1);
  await maker.shutdown();
});

it.each(['unpublished', 'published'] as const)(
  'classifies rejected %s cleanup without losing ownership or its cause', async publication => {
    const gate = createDeferred();
    const cleanupError = new Error('termination unconfirmed');
    const oldHandle = createHandle({ id: 'old-native' });
    let cleanupAllowed = false;
    const close = vi.spyOn(oldHandle, 'close').mockImplementation(async () => {
      if (!cleanupAllowed) throw cleanupError;
    });
    let starts = 0;
    const storage = createStorage();
    const maker = new Maker({ agents: { codex: createAgent(async () => {
      if (++starts === 1) { await gate.promise; return oldHandle; }
      return createHandle({ id: 'replacement-native' });
    }) }, storage, logger: createLogger() });
    const options: CreateSessionOptions = { id: 'cleanup-owner', agentKind: 'codex', workingDir: '/repo', model: 'm' };
    const abort = new AbortController();
    const starting = maker.createSession(options, abort.signal);
    const settled = starting.catch(error => error);
    if (publication === 'unpublished') abort.abort(new Error('cancelled startup'));
    gate.resolve();
    if (publication === 'published') {
      const session = await starting;
      await expect(maker.closeSessionIfCurrent(session)).rejects.toBe(cleanupError);
    } else {
      expect(String(await settled)).toContain('cancelled startup');
    }
    const beforeRetry = await storage.get(options.id!);
    const failed = await maker.createSession(options).catch(error => error);
    expect(failed).toBeInstanceOf(SessionCreationCleanupPendingError);
    expect(failed.cause).toBe(cleanupError);
    expect(starts).toBe(1);
    expect(close).toHaveBeenCalledTimes(2);
    expect(await storage.get(options.id!)).toEqual(beforeRetry);
    cleanupAllowed = true;
    const replacement = await maker.createSession(options);
    expect(starts).toBe(2);
    expect(replacement.getStatus()).toBe('active');
    expect(maker.getSession(options.id!)).toBe(replacement);
    await maker.shutdown();
  },
);

describe('Maker synchronous app quit reservation', () => {
  it.each(['claude-code', 'codex'] as const)('fences both %s registries and preserves adapter shutdown terminals', async (agentKind) => {
    const handles: AgentSessionHandle[] = [];
    const maker = new Maker({ storage: createStorage(), logger: createLogger(),
      agents: { [agentKind]: createAgent(async () => {
        const handle = createHandle({ id: `quit-${handles.length}`, agentKind });
        handle.close = vi.fn(async () => {});
        handle.abort = vi.fn(async () => {});
        handles.push(handle);
        return handle;
      }, agentKind) } });
    const task = await maker.createSession({ id: 'quit-task', agentKind, workingDir: '/repo', model: 'm' });
    const client = await maker.startLocalAgentSession(agentKind, { sessionId: 'quit-client', workingDir: '/repo', model: 'm',
      [LOCAL_AGENT_CLIENT]: { url: 'http://127.0.0.1:1', token: 'fixture', hostToolsOnly: true } });
    const seen: AgentEvent[] = [];
    task.onEvent(event => seen.push(event));
    client.onEvent(event => seen.push(event));
    await task.send('task');
    await client.send('client');
    maker.prepareForAppQuit();
    maker.prepareForAppQuit();
    expect(seen).toEqual([]);
    for (const handle of handles) {
      expect(handle.close).not.toHaveBeenCalled();
      expect(handle.abort).not.toHaveBeenCalled();
    }
    await expect(maker.createSession({ id: 'too-late', agentKind, workingDir: '/repo', model: 'm' }))
      .rejects.toThrow('shutting down');
    await maker.shutdown({ reason: 'app-quit' });
    for (const handle of handles) expect(handle.close).toHaveBeenCalledOnce();
    expect(seen.map(event => [event.type, event.data])).toEqual(agentKind === 'claude-code' ? [
      ['done', { status: 'cancelled' }], ['done', { status: 'cancelled' }],
    ] : []);
    expect(maker.listActiveSessions()).toEqual([]);
  });
});

describe('ordinary task on-demand checkout', () => {
  function fixture(
    activate = vi.fn(async (_signal: AbortSignal) => {}),
    hooks: {
      beforeTurn?: (session: Session, signal?: AbortSignal) => Promise<void>;
      onBeforeStart?: (ctx: { agentKind: string; workingDir?: string }) => void | Promise<void>;
    } = {},
    agentKind: 'codex' | 'pi' = 'codex',
  ) {
    const read = createAsyncQueue<AgentEvent>(), write = createAsyncQueue<AgentEvent>();
    const initial = createHandle({ id: '1111' }), next = createHandle({ id: '1111' });
    initial.events = () => read;
    next.events = () => write;
    initial.send = vi.fn(async () => {});
    next.send = vi.fn(async () => {});
    initial.close = vi.fn(async () => read.end());
    next.close = vi.fn(async () => write.end());
    initial.setPermissionMode = vi.fn(async () => {});
    initial.setPlanMode = vi.fn(async () => {});
    initial.getExecutionPlanMode = vi.fn(() => false);
    initial.setEffort = vi.fn(async () => {});
    next.setExtraDirs = vi.fn(async () => {});
    next.setWritableDirs = vi.fn(async () => {});
    const release = vi.fn();
    const acquireCheckoutLock = vi.fn(async (_signal: AbortSignal) => release);
    const snapshot = { commit: 'a'.repeat(40), read: vi.fn(), activate, activated: false, isOwnerTurn: vi.fn(() => true), acquireCheckoutLock };
    const query = { requested: false, snapshot, invoke: vi.fn() };
    const start = vi.fn(async (opts: CreateSessionOptions) => opts.readOnlyTools ? initial : next);
    const storage = createStorage();
    const agent = createAgent(start);
    agent.capabilities.setPermissionModeMidSession = { supported: true };
    agent.capabilities.planMode = { supported: true };
    agent.capabilities.extraDirs = { supported: true };
    agent.capabilities.writableDirs = { supported: true };
    agent.capabilities.permissionModes.push(
      { id: 'ask', displayName: 'Ask' }, { id: 'auto', displayName: 'Auto' }, { id: 'bypassPermissions', displayName: 'Bypass' },
    );
    const maker = new Maker({ agents: { [agentKind]: agent }, storage, logger: createLogger(),
      lifecycleHooks: {
        prepareStartOptions: (_, options) => {
          options.imProjectQuery = query;
          options.readOnlyTools = true;
        },
        ...(hooks.beforeTurn ? { beforeTurn: hooks.beforeTurn } : {}),
        ...(hooks.onBeforeStart ? { onBeforeStart: hooks.onBeforeStart } : {}),
      },
    });
    const open = () => maker.createSession({
      id: 'snapshot', agentKind, workingDir: '/isolated', model: 'm', permissionMode: 'bypassPermissions', extraDirs: ['/base'],
    });
    return { storage, open, initial, next, query, read, write, start, maker, release };
  }

  const search = { operation: 'search_issues_and_prs', arguments_json: '{"owner":"owner","repo":"repo","q":"macOS in:title"}' };

  it.each(['success', 'failure', 'cancel'] as const)('only restores Pi worktree tools after successful checkout: %s', async outcome => {
    const f = fixture(vi.fn(async () => {
      if (outcome === 'failure') throw new Error('Checkout failed');
    }), {}, 'pi');
    const session = await f.open();
    const events: AgentEvent[] = [];
    session.onEvent(event => events.push(event));
    try {
      expect(f.start.mock.calls[0][0].restoreWorktreeTools).toBeUndefined();
      await session.send('Continue after checkout');
      f.query.requested = true;
      f.read.push({ type: 'done', data: { cancelled: outcome === 'cancel' } });
      if (outcome === 'success') {
        await vi.waitFor(() => expect(f.next.send).toHaveBeenCalledOnce());
        expect(f.start.mock.calls[1][0]).toMatchObject({
          restoreWorktreeTools: true, resumeSessionId: '1111', readOnlyTools: undefined,
        });
      } else {
        await vi.waitFor(() => expect(events.some(event => event.type === (outcome === 'failure' ? 'error' : 'done')
          && event.turnContinuationId === undefined)).toBe(true));
        expect(f.start).toHaveBeenCalledOnce();
        expect(f.next.send).not.toHaveBeenCalled();
      }
    } finally { await f.maker.shutdown(); }
  });

  function queryOptions(session: Session) {
    return {
      query: session.imProjectQuery!,
      context: {
        agentKind: 'codex' as const, workingDir: session.workDir, sessionId: session.id, sessionInstanceId: session.instanceId,
      },
      deps: {
        mcpProviders: [{ name: 'cindy', toClaudeSdkConfig: () => ({ type: 'sdk', name: 'cindy', instance: {} }) }],
        getMcpToolApprovalPolicy: () => 'prompt' as const,
      },
      resolve: vi.fn(async () => ({ kind: 'permission' as const, behavior: 'deny' as const })),
      isCurrent: () => true,
      memoryEnabled: false,
    };
  }

  it('uses the live full access mode for ordinary project queries while keeping the checkout read-only', async () => {
    const f = fixture();
    const session = await f.open();
    try {
      await session.send('Search issues');
      const options = queryOptions(session);
      f.query.invoke.mockResolvedValue('issues');
      const result = await runProjectQuery(search, options);
      expect(options.resolve).not.toHaveBeenCalled();
      expect(result).toBe('issues');
      const change = session.setPermissionMode('ask');
      await expect(runProjectQuery(search, options)).resolves.toBeUndefined();
      await change;
      await expect(runProjectQuery(search, options)).resolves.toBeUndefined();
      await session.setPermissionMode('auto');
      await expect(runProjectQuery(search, options)).resolves.toBeUndefined();
      expect(options.resolve).toHaveBeenCalledTimes(3);
      await session.setPermissionMode('bypassPermissions');
      await expect(runProjectQuery(search, options)).resolves.toBe('issues');
      expect(f.query.invoke).toHaveBeenCalledTimes(2);
      expect(f.start).toHaveBeenCalledOnce();
      expect(f.start.mock.calls[0][0]).toMatchObject({ readOnlyTools: true, extraDirs: [], writableDirs: [] });
      expect(f.query.snapshot.activate).not.toHaveBeenCalled();
    } finally { await f.maker.shutdown(); }
  });

  it('keeps explicit, per-call and unclassified approvals under full access', async () => {
    const f = fixture();
    const session = await f.open();
    try {
      await session.send('Search issues');
      const options = queryOptions(session);
      const policy = { origin: { kind: 'desktop' as const }, confirmationSurface: 'desktop' as const, forceConfirmToolCall: () => true };
      await runProjectQuery(search, { ...options, policy });
      await runProjectQuery(search, { ...options, deps: { ...options.deps, getMcpToolApprovalPolicy: () => 'prompt-each-time' } });
      await runProjectQuery(search, { ...options, deps: { mcpProviders: options.deps.mcpProviders } });
      expect(options.resolve).toHaveBeenCalledTimes(3);
      expect(f.query.invoke).not.toHaveBeenCalled();
      const document = vi.fn();
      options.query.snapshot!.document = document;
      await runProjectQuery({ operation: 'snapshot_document', arguments_json: '{"content":"notes","format":"md"}' }, options);
      expect(options.resolve).toHaveBeenLastCalledWith(expect.objectContaining({ toolName: 'cindy_project_query' }));
      expect(document).not.toHaveBeenCalled();
    } finally { await f.maker.shutdown(); }
  });

  it('does not transfer full access to IM queries, guests or a different session instance', async () => {
    const f = fixture();
    const session = await f.open();
    try {
      await session.send('Search issues');
      const options = queryOptions(session);
      await runProjectQuery(search, { ...options, query: { requested: false, invoke: f.query.invoke } });
      await runProjectQuery(search, { ...options, context: { ...options.context, sessionInstanceId: 'other' } });
      await runProjectQuery(search, { ...options, context: { ...options.context, sessionId: 'other' } });
      const policy = { origin: { kind: 'im' as const, channel: 'feishu' as const },
        confirmationSurface: 'channel' as const, forceConfirmToolCall: () => false };
      await runProjectQuery(search, { ...options, policy });
      f.query.snapshot.isOwnerTurn.mockReturnValue(false);
      await runProjectQuery(search, options);
      expect(options.resolve).toHaveBeenCalledTimes(5);
      expect(f.query.invoke).not.toHaveBeenCalled();
    } finally { await f.maker.shutdown(); }
  });

  it.each([{ kind: 'user', surface: 'im' }, { kind: 'scheduler' }, { kind: 'goal' }] as const)(
    'keeps approval on a restricted turn with origin %o even without a turn policy', async origin => {
      const f = fixture();
      const session = await f.open();
      try {
        await session.send('Search issues', { origin });
        const options = queryOptions(session);
        await runProjectQuery(search, options);
        expect(options.resolve).toHaveBeenCalledOnce();
        expect(f.query.invoke).not.toHaveBeenCalled();
      } finally { await f.maker.shutdown(); }
    },
  );

  it.each(['permission', 'plan', 'guest', 'checkout', 'session'])('drops stale results after a %s change during a query', async change => {
    const f = fixture();
    const session = await f.open();
    try {
      await session.send('Search issues');
      const options = queryOptions(session);
      const finish = createDeferred<string>();
      f.query.invoke.mockReturnValue(finish.promise);
      const result = runProjectQuery(search, options);
      expect(f.query.invoke).toHaveBeenCalledOnce();
      const current = f.query.invoke.mock.calls[0][3];
      expect(current()).toBe(true);
      if (change === 'permission') {
        await session.setPermissionMode('ask');
        await session.setPermissionMode('bypassPermissions');
      }
      if (change === 'plan') vi.mocked(f.initial.getExecutionPlanMode!).mockReturnValue(true);
      if (change === 'guest') f.query.snapshot.isOwnerTurn.mockReturnValue(false);
      if (change === 'checkout') f.query.snapshot.activated = true;
      if (change === 'session') await session.close();
      expect(current()).toBe(false);
      finish.resolve('stale');
      await expect(result).resolves.toBeUndefined();
    } finally { await f.maker.shutdown(); }
  });

  it('reads without checkout then upgrades once under the original task, with a single terminal event and preserved read-only usage', async () => {
    const f = fixture();
    const session = await f.open();
    const terminal: AgentEvent[] = [];
    const events: AgentEvent[] = [];
    session.onEvent(event => {
      events.push({ ...event });
      if (event.type === 'done' && event.turnContinuationId === undefined) terminal.push(event);
    });
    try {
      await session.send('What changed?');
      expect(f.start.mock.calls[0][0]).toMatchObject({ readOnlyTools: true, extraDirs: [], writableDirs: [] });
      expect(f.initial.send).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('snapshot_read') }), expect.anything());
      expect(f.initial.send).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('snapshot_log') }), expect.anything());
      f.read.push({ type: 'done', data: {} });
      await vi.waitFor(() => expect(terminal).toHaveLength(1));
      expect(f.query.snapshot.activate).not.toHaveBeenCalled();
      await session.send('Fix it');
      f.query.requested = true;
      const readOnlyUsage = { promptTokens: 120, completionTokens: 18 };
      f.read.push({ type: 'status', source: 'codex', data: { isRunning: false } });
      f.read.push({ type: 'done', source: 'codex', data: { usage: readOnlyUsage } });
      await vi.waitFor(() => expect(f.next.send).toHaveBeenCalledOnce());
      expect(f.start.mock.calls[1][0]).toMatchObject({
        workingDir: '/isolated', resumeSessionId: '1111', readOnlyTools: undefined, imProjectQuery: undefined,
      });
      expect(f.next.send).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('Fix it') }), expect.anything());
      expect(terminal).toHaveLength(1);
      expect(session.getObservedCurrentTurnTerminal().kind).toBe('none');
      const continuationStatus = events.find(
        event => event.type === 'status' && (event.data as { isRunning?: boolean } | null)?.isRunning === false && event.turnContinuationId !== undefined,
      );
      const continuationDone = events.find(
        event => event.type === 'done' && event.turnContinuationId !== undefined,
      );
      expect(continuationStatus?.turnContinuationId).toEqual(expect.any(Number));
      expect(continuationDone).toMatchObject({
        type: 'done',
        source: 'codex',
        turnContinuationId: continuationStatus?.turnContinuationId,
        data: { usage: readOnlyUsage },
      });
      expect(session.beginTurnContinuationWait(continuationDone?.turnContinuationId)).toBe('active');
      f.write.push({ type: 'done', data: {} });
      await vi.waitFor(() => expect(terminal).toHaveLength(2));
      await session.send('Thanks');
      expect(f.next.send).toHaveBeenLastCalledWith({ type: 'user', content: 'Thanks' }, expect.anything());
      expect(f.query.snapshot.activate).toHaveBeenCalledOnce();
      expect(await f.storage.list()).toHaveLength(1);
    } finally { await f.maker.shutdown(); }
  });

  it('carries the latest permission mode into a promoted checkout', async () => {
    const f = fixture();
    const session = await f.open();
    try {
      await session.send('Build');
      await session.setPermissionMode('ask');
      f.query.requested = true;
      f.read.push({ type: 'done', data: { status: 'completed' } });
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2));
      expect(f.start.mock.calls[1][0].permissionMode).toBe('ask');
    } finally { await f.maker.shutdown(); }
  });

  it('propagates a stop during the first writable dispatch to the in-flight send', async () => {
    const f = fixture();
    const ready = createDeferred<AbortSignal>();
    const finish = createDeferred();
    const session = await f.open();
    f.next.send = async (_, options) => {
      ready.resolve(options!.signal!);
      await finish.promise;
      options!.signal!.throwIfAborted();
    };
    try {
      await session.send('Build');
      f.query.requested = true;
      f.read.push({ type: 'done', data: {} });
      const signal = await ready.promise;
      const stopping = session.abort();
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
      finish.resolve();
      await stopping;
    } finally { finish.resolve(); await f.maker.shutdown(); }
  });

  it.each([{ status: 'cancelled' }, { status: 'failed' }, { raw: { status: 'interrupted' } }, { silentStop: true },
    { subtype: 'error_during_execution' }])('does not promote an unsuccessful engine result %o', async data => {
    const f = fixture();
    const session = await f.open();
    const terminal = createDeferred();
    session.onEvent(event => { if (event.type === 'done') terminal.resolve(); });
    try {
      await session.send('Build');
      f.query.requested = true;
      f.read.push({ type: 'done', data });
      await terminal.promise;
      expect(f.query.snapshot.activate).not.toHaveBeenCalled();
      expect(f.start).toHaveBeenCalledOnce();
    } finally { await f.maker.shutdown(); }
  });

  it.each(['cancelled', 'failed', 'closed'])('never falls back to a writable directory when %s', async reason => {
    const gate = createDeferred();
    const activate = vi.fn(async (_signal: AbortSignal) => {
      if (reason === 'failed') throw new Error('checkout failed');
      await gate.promise;
    });
    const f = fixture(activate);
    const session = await f.open();
    const events: AgentEvent[] = [];
    session.onEvent(event => events.push(event));
    try {
      await session.send('Run tests');
      f.query.requested = true;
      f.read.push({ type: 'done', data: { cancelled: reason === 'cancelled' } });
      if (reason === 'closed') {
        await vi.waitFor(() => expect(activate).toHaveBeenCalledOnce());
        const closing = session.close();
        gate.resolve();
        await closing;
        expect(activate.mock.calls[0][0].aborted).toBe(true);
      } else {
        await vi.waitFor(() => expect(events.some(event => event.type === (reason === 'failed' ? 'error' : 'done'))).toBe(true));
        expect(activate).toHaveBeenCalledTimes(reason === 'failed' ? 1 : 0);
      }
      await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(reason === 'cancelled' ? 0 : 1));
      expect(f.next.send).not.toHaveBeenCalled();
      expect(f.start).toHaveBeenCalledOnce();
    } finally { gate.resolve(); await f.maker.shutdown(); }
  });

  it('keeps the read-only engine when stopped while waiting for the checkout lock', async () => {
    const f = fixture();
    f.initial.abort = vi.fn(async () => {});
    const lock = createDeferred<typeof f.release>();
    const acquire = f.query.snapshot.acquireCheckoutLock.mockReturnValueOnce(lock.promise);
    const session = await f.open();
    try {
      await session.send('Edit file');
      f.query.requested = true;
      f.read.push({ type: 'done', data: {} });
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
      await session.abort();
      expect(acquire.mock.calls[0][0].aborted).toBe(true);
      lock.resolve(f.release);
      await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce());
      expect(f.initial.abort).not.toHaveBeenCalled();
      expect(f.initial.close).not.toHaveBeenCalled();
      expect(f.query.snapshot.activate).not.toHaveBeenCalled();
      expect(f.next.send).not.toHaveBeenCalled();
    } finally { lock.resolve(f.release); await f.maker.shutdown(); }
  });

  it('runs onBeforeStart on checkout activation and applies beforeTurn project directories before first continuation send', async () => {
    const order: string[] = [];
    const onBeforeStart = vi.fn(async () => { order.push('onBeforeStart'); });
    const beforeTurn = vi.fn(async (session: Session) => {
      order.push(`beforeTurn:${String(Boolean(session.imProjectQuery?.snapshot?.activated))}`);
      if (session.imProjectQuery?.snapshot?.activated) {
        await session.setExtraDirs(['/extra-read']);
        await session.setWritableDirs(['/extra-write']);
      }
    });
    const f = fixture(vi.fn(async () => { order.push('activate'); }), { beforeTurn, onBeforeStart });
    const originalNextSend = f.next.send;
    f.next.send = vi.fn(async (msg, opts) => {
      order.push('next.send');
      return originalNextSend(msg, opts);
    });
    const session = await f.open();
    try {
      expect(onBeforeStart).not.toHaveBeenCalled();
      await session.send('Edit file');
      expect(f.next.setExtraDirs).not.toHaveBeenCalled();
      f.query.requested = true;
      f.read.push({ type: 'done', data: {} });
      await vi.waitFor(() => expect(f.next.send).toHaveBeenCalledOnce());
      expect(order).toEqual(['beforeTurn:false', 'activate', 'onBeforeStart', 'beforeTurn:true', 'next.send']);
      expect(onBeforeStart).toHaveBeenCalledWith({ agentKind: 'codex', workingDir: '/isolated' });
      expect(f.next.setExtraDirs).toHaveBeenCalledWith(['/extra-read'], undefined, undefined);
      expect(f.next.setWritableDirs).toHaveBeenCalledWith(['/extra-write'], undefined);
      f.write.push({ type: 'done', data: {} });
    } finally { await f.maker.shutdown(); }
  });

  it('closes the newly resumed engine if continuation send fails and retries in writable mode', async () => {
    const retryWrite = createAsyncQueue<AgentEvent>();
    const retryNext = createHandle({ id: '1111' });
    retryNext.events = () => retryWrite;
    retryNext.send = vi.fn(async () => {});
    retryNext.close = vi.fn(async () => retryWrite.end());
    let writeCount = 0;
    const activate = vi.fn(async () => {});
    const f = fixture(activate);
    f.next.send = vi.fn(async () => { throw new Error('continuation failed'); });
    f.start.mockImplementation(async (opts: CreateSessionOptions) => (
      opts.readOnlyTools ? f.initial : (writeCount++ === 0 ? f.next : retryNext)
    ));
    const session = await f.open();
    const events: AgentEvent[] = [];
    session.onEvent(event => events.push(event));
    try {
      await session.send('Edit file');
      f.query.requested = true;
      f.read.push({ type: 'done', data: {} });
      await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true));
      expect(f.next.close).toHaveBeenCalledWith({ reason: 'navigation' });
      const err = events.find(event => event.type === 'error');
      expect((err?.data as { message?: string })?.message).toContain('continuation failed');
      expect(session.getStatus()).toBe('active');
      expect(f.query.snapshot.activated).toBe(true);

      await session.send('Retry after transient send failure');
      expect(activate).toHaveBeenCalledOnce();
      expect(f.start).toHaveBeenCalledTimes(3);
      expect(f.start.mock.calls[2][0]).toMatchObject({
        workingDir: '/isolated', resumeSessionId: '1111', readOnlyTools: undefined, imProjectQuery: undefined,
      });
      expect(retryNext.send).toHaveBeenCalledWith({ type: 'user', content: 'Retry after transient send failure' }, expect.anything());
      retryWrite.push({ type: 'done', data: {} });
      await vi.waitFor(() => expect(events.some(event => event.type === 'done' && event.turnContinuationId === undefined)).toBe(true));
    } finally { retryWrite.end(); await f.maker.shutdown(); }
  });

  it.each(['resume', 'beforeTurn'] as const)(
    'stays active and retries in writable mode when %s fails after checkout activation',
    async stage => {
      const retryWrite = createAsyncQueue<AgentEvent>();
      const retryNext = createHandle({ id: '1111' });
      retryNext.events = () => retryWrite;
      retryNext.send = vi.fn(async () => {});
      retryNext.close = vi.fn(async () => retryWrite.end());
      retryNext.setExtraDirs = vi.fn(async () => {});
      retryNext.setWritableDirs = vi.fn(async () => {});
      let writeCount = 0;
      let beforeTurnCount = 0;
      const activate = vi.fn(async () => {});
      const f = fixture(activate, {
        beforeTurn: async session => {
          beforeTurnCount++;
          if (session.imProjectQuery?.snapshot?.activated) {
            if (stage === 'beforeTurn' && beforeTurnCount === 2) throw new Error('beforeTurn transient failure');
            await session.setExtraDirs(['/extra-read']);
            await session.setWritableDirs(['/extra-write']);
          }
        },
      });
      f.start.mockImplementation(async (opts: CreateSessionOptions) => {
        if (opts.readOnlyTools) return f.initial;
        if (stage === 'resume' && writeCount++ === 0) throw new Error('resume transient failure');
        return writeCount++ === 0 ? f.next : retryNext;
      });
      const session = await f.open();
      const events: AgentEvent[] = [];
      session.onEvent(event => events.push(event));
      try {
        await session.send('Edit file');
        f.query.requested = true;
        f.read.push({ type: 'done', data: {} });
        await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true));
        expect(session.getStatus()).toBe('active');
        expect(f.query.snapshot.activated).toBe(true);
        if (stage === 'beforeTurn') expect(f.next.close).toHaveBeenCalledWith({ reason: 'navigation' });

        await session.send('Retry writable');
        expect(activate).toHaveBeenCalledOnce();
        expect(retryNext.setExtraDirs).toHaveBeenCalledWith(['/extra-read'], undefined, undefined);
        expect(retryNext.setWritableDirs).toHaveBeenCalledWith(['/extra-write'], undefined);
        expect(retryNext.send).toHaveBeenCalledWith({ type: 'user', content: 'Retry writable' }, expect.anything());
        retryWrite.push({ type: 'done', data: {} });
      } finally { retryWrite.end(); await f.maker.shutdown(); }
    },
  );

  it('reopens a read-only engine so a failed checkout activation can be retried on the next send', async () => {
    const retryEvents = createAsyncQueue<AgentEvent>();
    const retryInitial = createHandle({ id: '1111' });
    retryInitial.events = () => retryEvents;
    retryInitial.send = vi.fn(async () => {});
    retryInitial.close = vi.fn(async () => retryEvents.end());
    let attempt = 0;
    const activate = vi.fn(async () => {
      if (attempt++ === 0) throw new Error('disk full');
    });
    const f = fixture(activate);
    let readOnlyCount = 0;
    f.start.mockImplementation(async (opts: CreateSessionOptions) => (
      opts.readOnlyTools ? (readOnlyCount++ === 0 ? f.initial : retryInitial) : f.next
    ));
    const session = await f.open();
    const events: AgentEvent[] = [];
    session.onEvent(event => events.push(event));
    try {
      await session.send('Edit file');
      f.query.requested = true;
      f.read.push({ type: 'done', data: {} });
      await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true));
      expect(session.getStatus()).toBe('active');
      expect(f.initial.close).toHaveBeenCalledWith({ reason: 'navigation' });
      expect(f.start).toHaveBeenCalledTimes(1);
      expect(f.next.send).not.toHaveBeenCalled();

      await session.setPermissionMode('ask');
      expect(f.initial.setPermissionMode).not.toHaveBeenCalled();

      await session.send('Retry edit');
      expect(f.start).toHaveBeenCalledTimes(2);
      expect(f.start.mock.calls[1][0]).toMatchObject({
        readOnlyTools: true, extraDirs: [], writableDirs: [], permissionMode: 'ask', resumeSessionId: '1111',
      });
      expect(f.initial.send).toHaveBeenCalledTimes(1);
      expect(retryInitial.send).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('Retry edit') }), expect.anything());

      f.query.requested = true;
      retryEvents.push({ type: 'done', data: {} });
      await vi.waitFor(() => expect(f.next.send).toHaveBeenCalledOnce());
      expect(activate).toHaveBeenCalledTimes(2);
      expect(f.start.mock.calls[2][0]).toMatchObject({
        workingDir: '/isolated', permissionMode: 'ask', readOnlyTools: undefined, imProjectQuery: undefined,
      });
      f.write.push({ type: 'done', data: {} });
    } finally { await f.maker.shutdown(); }
  });

  it('reports turn running and pending host operation throughout checkout continuation wait and closes cleanly', async () => {
    const activateGate = createDeferred();
    const f = fixture(vi.fn(async () => { await activateGate.promise; }));
    const lock = createDeferred<typeof f.release>();
    f.query.snapshot.acquireCheckoutLock.mockReturnValueOnce(lock.promise);
    f.initial.setExtraDirs = vi.fn(async () => {});
    const session = await f.open();
    const statusObservations: Array<{ running: boolean; hostPending: boolean; continuationId: number | undefined }> = [];
    const doneObservations: Array<{ running: boolean; hostPending: boolean; continuationId: number | undefined }> = [];
    let settled = false;
    session.onEvent(event => {
      const data = event.data as { isRunning?: boolean } | null;
      if (event.type === 'status' && data?.isRunning === false && event.turnContinuationId !== undefined) {
        statusObservations.push({
          running: session.isTurnRunning(),
          hostPending: session.hasPendingHostOperation(),
          continuationId: event.turnContinuationId,
        });
      }
      if (event.type === 'done' && event.turnContinuationId !== undefined) {
        doneObservations.push({
          running: session.isTurnRunning(),
          hostPending: session.hasPendingHostOperation(),
          continuationId: event.turnContinuationId,
        });
      }
      if (event.type === 'done' && event.turnContinuationId === undefined) {
        settled = true;
      }
    });
    try {
      await session.send('Edit file');
      f.query.requested = true;
      f.read.push({ type: 'status', source: 'codex', data: { isRunning: false } });
      await vi.waitFor(() => expect(statusObservations).toHaveLength(1));
      expect(statusObservations[0]).toEqual({
        running: true,
        hostPending: true,
        continuationId: expect.any(Number),
      });
      expect(session.isTurnRunning()).toBe(true);
      expect(session.hasPendingHostOperation()).toBe(true);

      f.read.push({ type: 'done', source: 'codex', data: {} });
      await vi.waitFor(() => expect(doneObservations).toHaveLength(1));
      expect(doneObservations[0]).toEqual({
        running: true,
        hostPending: true,
        continuationId: statusObservations[0].continuationId,
      });
      await vi.waitFor(() => expect(f.query.snapshot.acquireCheckoutLock).toHaveBeenCalledOnce());
      expect(f.initial.close).not.toHaveBeenCalled();
      await session.setExtraDirs(['/reference']);
      lock.resolve(f.release);
      await vi.waitFor(() => expect(f.query.snapshot.activate).toHaveBeenCalledOnce());
      expect(f.release).not.toHaveBeenCalled();
      expect(session.isTurnRunning()).toBe(true);
      expect(session.hasPendingHostOperation()).toBe(true);

      activateGate.resolve();
      await vi.waitFor(() => expect(f.next.send).toHaveBeenCalledOnce());
      expect(f.start.mock.calls[1][0].extraDirs).toEqual(['/reference']);
      expect(f.release).toHaveBeenCalledOnce();
      f.write.push({ type: 'done', data: {} });
      await vi.waitFor(() => expect(settled).toBe(true));
      expect(session.isTurnRunning()).toBe(false);
      expect(session.hasPendingHostOperation()).toBe(false);
    } finally {
      lock.resolve(f.release);
      activateGate.resolve();
      await f.maker.shutdown();
    }
  });

  it('clears pending continuation liveness after terminal cancel or session close', async () => {
    const f = fixture();
    const session = await f.open();
    const terminal = createDeferred();
    let seenStatusContinuation = false;
    session.onEvent(event => {
      if (event.type === 'status' && event.turnContinuationId !== undefined) {
        seenStatusContinuation = true;
      }
      if (event.type === 'done' && event.turnContinuationId === undefined) {
        terminal.resolve();
      }
    });
    try {
      await session.send('Try edit');
      f.query.requested = true;
      f.read.push({ type: 'status', source: 'codex', data: { isRunning: false } });
      await vi.waitFor(() => expect(seenStatusContinuation).toBe(true));
      expect(session.isTurnRunning()).toBe(true);

      f.read.push({ type: 'done', source: 'codex', data: { cancelled: true } });
      await terminal.promise;
      expect(session.isTurnRunning()).toBe(false);
      expect(session.hasPendingHostOperation()).toBe(false);

      await session.send('Try close while waiting');
      seenStatusContinuation = false;
      f.query.requested = true;
      f.read.push({ type: 'status', source: 'codex', data: { isRunning: false } });
      await vi.waitFor(() => expect(seenStatusContinuation).toBe(true));
      expect(session.isTurnRunning()).toBe(true);

      await session.close();
      expect(session.isTurnRunning()).toBe(false);
      expect(session.hasPendingHostOperation()).toBe(false);
    } finally {
      await f.maker.shutdown();
    }
  });
});
