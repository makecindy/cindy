import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@cindy/maker-core', () => ({
  LOCAL_AGENT_CLIENT: Symbol('local-agent-client'),
  assertSendDispatched: (result: { accepted: boolean }) => {
    if (!result.accepted) throw new Error('not dispatched');
  },
}));
import { openLocalAgentRuntime, resolveLocalAgentClaudeSessionId } from '../runtime.js';
import { createLocalAgentGroupRouteResolver, type LocalAgentRouteResolver } from '../groupRoute.js';
import { LOCAL_AGENT_ROUTE } from '../catalog.js';
import { LOCAL_AGENT_CLIENT } from '@cindy/maker-core';
import { createProviderGroupRemoteClient } from '../../provider-group/remoteClient.js';
import {
  installLocalAgentVisibleSessionHost,
  localAppToolPolicy,
  takeOverLocalAgentVisibleSession,
} from '../visibleSessions.js';
import type { AgentEvent, Session } from '@cindy/maker-core';
import { acquireSendToSessionLock } from '../../maker-ipc/sendToSessionLock.js';
import { getSessionProvider } from '../../maker-host/session-provider-store.js';
import { buildUserProvider } from '@cindy/model-providers';
import { setCustomProviders } from '../../maker-host/active-catalog.js';
import { getSessionRoutingDescriptor } from '../../maker-host/provider-route.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function handle(id: string) {
  const ended = deferred();
  const statusListeners = new Set<Parameters<Session['onStatusChange']>[0]>();
  let closed = false;
  return {
    sdkSessionId: id,
    requestSessionId: id,
    getStatus: () => closed ? 'closed' : 'active',
    hasRecyclableProjectResourceDrift: () => false,
    send: vi.fn(async () => ({ accepted: true })),
    steer: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
    setEffort: vi.fn(async () => {}),
    setInteractionListener: vi.fn(),
    onEvent: vi.fn((_listener: (event: AgentEvent) => void) => () => {}),
    onStatusChange: vi.fn((listener: Parameters<Session['onStatusChange']>[0]) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    }),
    beginTurnContinuationWait: vi.fn<() => string | null>(() => null),
    getObservedCurrentTurnTerminal: vi.fn(() => ({ kind: 'none' })),
    close: vi.fn(async () => {
      closed = true;
      ended.resolve();
      for (const listener of statusListeners) listener('closed');
      statusListeners.clear();
    }),
  };
}
async function fixture(options: {
  opening?: (id: string) => void;
  released?: (id: string) => void;
  visible?: boolean;
  access?: 'none' | 'full';
  engine?: 'claude-code' | 'pi' | 'codex';
  route?: { deviceId: string; providerId: string };
  resolveRoute?: LocalAgentRouteResolver;
  resume?: string;
  ephemeral?: boolean;
  trackLoad?: Parameters<typeof openLocalAgentRuntime>[6];
} = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-local-runtime-'));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const first = handle('first');
  const maker = { startLocalAgentSession: vi.fn(async (..._args: any[]) => first) };
  const host = {
    open: vi.fn(async (opts: { id: string; permissionMode?: string }) => {
      options.opening?.(opts.id);
      return first;
    }),
    released: vi.fn(options.released),
    persistInput: vi.fn(async (..._args: any[]) => {}),
    close: vi.fn(async (_id: string, session: any) => session.close()),
  };
  installLocalAgentVisibleSessionHost(() => host as any);
  const events: unknown[] = [];
  const runtime = await openLocalAgentRuntime(
    maker as any,
    directory,
    {
      isolationKey: 'grant-a',
      mcpName: 'client',
      legacyRuntime: false,
      cwd: directory,
      model: {
        id: 'route',
        label: 'Model',
        provider: 'provider',
        model: 'model',
        engine: options.engine ?? 'pi',
        efforts: ['high'],
        images: true,
        isDefault: true,
        ...(options.route ? { [LOCAL_AGENT_ROUTE]: options.route } : {}),
      },
      access: options.access ?? 'none',
      tools: [],
      resume: options.resume,
      ephemeral: options.ephemeral,
      ...(options.visible ? { visibleSession: { title: 'TapTap', clientId: 'com.taptap.pc' } } : {}),
    },
    {
      url: 'http://127.0.0.1:1/mcp/fixture',
      token: 'invalid-fixture-token',
      emit: (event) => events.push(event),
    },
    undefined,
    options.resolveRoute,
    options.trackLoad,
  );
  cleanups.push(() => runtime.close());
  return { runtime, maker, first, host, directory, events };
}
const image = { type: 'image', mimeType: 'image/png', data: Buffer.from('png').toString('base64') };
async function inputFiles(directory: string) {
  const root = path.join(directory, 'clients', 'grant-a');
  const inputs = (await fs.readdir(root)).filter((name) => name.startsWith('input-'));
  return (await Promise.all(inputs.map((name) => fs.readdir(path.join(root, name))))).flat();
}
const message = { parts: [{ type: 'text', text: 'hello' }], effort: 'high' };

describe('local client runtime lifecycle', () => {
  it('removes only the ephemeral local Codex history after a late replacement stops', async () => {
    const f = await fixture({ ephemeral: true, engine: 'codex' });
    const [, initial] = f.maker.startLocalAgentSession.mock.calls[0];
    const root = path.join(f.directory, 'clients', 'grant-a');
    const storage = initial[LOCAL_AGENT_CLIENT].storageDirectory;
    expect(initial).toMatchObject({ providerId: 'provider', model: 'model', resumeSessionId: undefined });
    expect(initial[LOCAL_AGENT_CLIENT].hostToolsOnly).toBe(true);
    expect(path.dirname(path.dirname(storage))).toBe(root);
    const history = path.join(storage, 'native-history');
    const durable = path.join(root, 'codex', 'native-history');
    await fs.mkdir(history, { recursive: true });
    await fs.mkdir(durable, { recursive: true });
    const entered = deferred(), resume = deferred(), replacement = handle('replacement');
    f.maker.startLocalAgentSession.mockImplementationOnce(async (_, options) => {
      entered.resolve();
      await resume.promise;
      expect(options[LOCAL_AGENT_CLIENT].storageDirectory).toBe(storage);
      await fs.writeFile(path.join(history, 'last-input'), 'turn');
      return replacement;
    });
    await f.runtime.call('instructions', { instructions: 'new context' });
    const sending = expect(f.runtime.call('send', message)).rejects.toMatchObject({ code: 'SESSION_UNAVAILABLE' });
    await entered.promise;
    const closing = f.runtime.close();
    resume.resolve();
    await Promise.all([sending, closing]);
    expect(replacement.close).toHaveBeenCalledOnce();
    expect(replacement.send).not.toHaveBeenCalled();
    expect(getSessionProvider(initial.sessionId)).toBeNull();
    expect(await fs.readdir(root)).toEqual(['codex']);
    expect(await fs.readdir(durable)).toEqual([]);
  });

  it('releases a hidden ephemeral engine when setup fails after launch', async () => {
    const status = vi.fn();
    let launchedId = '';
    await expect(fixture({
      ephemeral: true,
      engine: 'codex',
      trackLoad: (id, _route, session) => {
        launchedId = id;
        session.onStatusChange(status);
        throw new Error('registration failed');
      },
    })).rejects.toThrow('registration failed');
    expect(status).toHaveBeenCalledWith('closed');
    expect(getSessionProvider(launchedId)).toBeNull();
  });

  it('keeps visible ephemeral tasks available for Cindy handoff', async () => {
    const f = await fixture({ ephemeral: true, visible: true, engine: 'codex' });
    const id = f.runtime.visibleSessionId!;
    expect(f.host.open.mock.calls[0][0]).toMatchObject({
      [LOCAL_AGENT_CLIENT]: { storageDirectory: path.join(f.directory, 'clients', 'grant-a', 'codex') },
    });
    expect(localAppToolPolicy(id)).toBe('client-only');
    await takeOverLocalAgentVisibleSession(id);
    expect(f.host.close).toHaveBeenCalledWith(id, f.first);
    expect(localAppToolPolicy(id)).toBeNull();
  });

  it.each(['codex', 'pi', 'claude-code'] as const)('keeps the original %s model and client-only policy on a share', async engine => {
    const f = await fixture({ engine, ephemeral: true, route: { deviceId: 'share:fixture', providerId: 'shared' } });
    const [kind, options] = f.maker.startLocalAgentSession.mock.calls[0];
    expect(kind).toBe(engine);
    expect(options).toMatchObject({ providerId: 'shared', model: 'model', resumeSessionId: undefined });
    expect(options[LOCAL_AGENT_CLIENT]).toMatchObject({
      agentDeviceId: 'share:fixture', hostToolsOnly: true,
      storageDirectory: path.join(f.directory, 'clients', 'grant-a', engine),
    });
    const permission = f.first.setInteractionListener.mock.calls[0][0];
    expect(await permission({ kind: 'permission', toolName: 'read' })).toMatchObject({ behavior: 'deny' });
  });

  it('routes the first hidden Codex turn through its selected provider until close', async () => {
    const upstream = 'https://local-agent.example.invalid/v1';
    setCustomProviders([buildUserProvider({
      id: 'provider', name: 'Fixture provider',
      runtimes: { codex: { baseUrl: upstream, wireProtocol: 'openai-responses', models: [{ id: 'model', name: 'Model' }] } },
    })]);
    try {
      const f = await fixture({ engine: 'codex' });
      const { sessionId, model } = f.maker.startLocalAgentSession.mock.calls[0][1];
      let routedUpstream: string | undefined;
      f.first.send.mockImplementationOnce(async () => {
        routedUpstream = getSessionRoutingDescriptor(sessionId, 'codex', model)?.upstream;
        return { accepted: true };
      });
      await f.runtime.call('send', message);
      expect(f.first.send).toHaveBeenCalledTimes(1);
      expect(routedUpstream).toBe(upstream);
      expect(resolveLocalAgentClaudeSessionId('first')).toBeNull();
      await f.runtime.close();
      expect(getSessionProvider(sessionId)).toBeNull();
    } finally {
      setCustomProviders([]);
    }
  });
  it('keeps concurrent local Claude provider selections until their own handles close', async () => {
    const [a, b] = await Promise.all(['provider-a', 'provider-b'].map(providerId =>
      fixture({ engine: 'claude-code', resolveRoute: async () => ({ providerId }) }),
    ));
    const aId = a.maker.startLocalAgentSession.mock.calls[0][1].sessionId;
    const bId = b.maker.startLocalAgentSession.mock.calls[0][1].sessionId;
    a.first.requestSessionId = 'native-a';
    b.first.requestSessionId = 'native-b';

    expect(getSessionProvider(aId)).toBe('provider-a');
    expect(getSessionProvider(bId)).toBe('provider-b');
    expect(resolveLocalAgentClaudeSessionId('native-a')).toBe(aId);
    expect(resolveLocalAgentClaudeSessionId('native-b')).toBe(bId);
    await a.runtime.close();
    expect(getSessionProvider(aId)).toBeNull();
    expect(resolveLocalAgentClaudeSessionId('native-a')).toBeNull();
    expect(getSessionProvider(bId)).toBe('provider-b');
    expect(resolveLocalAgentClaudeSessionId('native-b')).toBe(bId);
  });

  it.each(['claude-code', 'codex'] as const)('clears the old request identity and provider when a %s instructions rebuild fails', async (engine) => {
    const f = await fixture({ engine });
    const sessionId = f.maker.startLocalAgentSession.mock.calls[0][1].sessionId;
    f.maker.startLocalAgentSession.mockImplementationOnce(async () => {
      expect(resolveLocalAgentClaudeSessionId('first')).toBeNull();
      expect(getSessionProvider(sessionId)).toBe('provider');
      throw new Error('native start failed');
    });
    await f.runtime.call('instructions', { instructions: 'new context' });
    await expect(f.runtime.call('send', message)).rejects.toThrow('native start failed');
    expect(getSessionProvider(sessionId)).toBeNull();
    expect(resolveLocalAgentClaudeSessionId('first')).toBeNull();
  });

  it('uses the local group strategy and retains its selected route on resume', async () => {
    const pick = vi.fn(async () => ({ kind: 'member' as const, label: 'remote', resolved: [],
      member: { key: 'device:remote:member', kind: 'device' as const, agentDeviceId: 'remote',
        providerId: 'member', limit: 1, weight: 1, paused: false } }));
    const remotePick = vi.fn();
    const resolver = createLocalAgentGroupRouteResolver({ local: { pick }, remote: { pick: remotePick },
      localDeviceId: () => 'self', assertCurrent: () => {} });
    const f = await fixture({ resolveRoute: resolver });
    expect(pick).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'provider', localTask: true,
      reserveFor: expect.any(String), agentKind: 'pi', model: 'model' }));
    expect(remotePick).not.toHaveBeenCalled();
    expect(f.maker.startLocalAgentSession.mock.calls[0][1][LOCAL_AGENT_CLIENT]).toMatchObject({
      agentDeviceId: 'remote', groupAssigned: true,
    });
    const reopened = await fixture({ resume: f.runtime.id, resolveRoute: resolver });
    expect(pick).toHaveBeenCalledOnce();
    expect(reopened.maker.startLocalAgentSession.mock.calls[0][1]).toMatchObject({ providerId: 'member', resumeSessionId: 'first' });
  });
  it('registers resolved and resumed handles and reports a silent pending send before it settles', async () => {
    const changed = vi.fn();
    const trackLoad = vi.fn(() => changed);
    const route = { providerId: 'member', groupAssigned: true,
      groupBinding: { providerId: 'group', memberKey: 'device:self:member', groupDeviceId: 'owner' } };
    const f = await fixture({ resolveRoute: async () => route, trackLoad });
    expect(trackLoad).toHaveBeenCalledWith(expect.stringMatching(/^local-agent-/), route, f.first);
    const pending = deferred();
    f.first.send.mockImplementationOnce(async () => { await pending.promise; return { accepted: true }; });
    await f.runtime.call('send', message);
    expect(changed).toHaveBeenCalledTimes(1);
    await f.runtime.call('interrupt', {});
    expect(changed).toHaveBeenCalledTimes(2);
    pending.resolve();
    await Promise.resolve();
    const reopened = await fixture({ resume: f.runtime.id, trackLoad });
    expect(trackLoad).toHaveBeenLastCalledWith(expect.any(String), route, reopened.first);
    await reopened.runtime.call('instructions', { instructions: 'new' });
    await reopened.runtime.call('send', message);
    expect(trackLoad).toHaveBeenCalledTimes(3);
  });
  it.each([
    ['device', 'b'.repeat(64), 'b'.repeat(64), false],
    ['device', 'c'.repeat(64), undefined, false],
    ['local', null, 'a'.repeat(64), false],
    ['share', 'share:fixture', 'share:fixture', false],
    ['device', 'b'.repeat(64), 'b'.repeat(64), true],
    ['device', 'c'.repeat(64), undefined, true],
  ] as const)('starts the selected %s group member and pins it across instruction rebuilds (%s, %s, visible=%s)', async (kind, memberDevice, expectedDevice, visible) => {
    const invoke = vi.fn(async () => ({ ok: true, result: {
      kind: 'member', member: { kind, agentDeviceId: memberDevice, providerId: 'member-provider' }, label: 'B',
    } }));
    const resolver = createLocalAgentGroupRouteResolver({
      remote: createProviderGroupRemoteClient(invoke), localDeviceId: () => 'c'.repeat(64), assertCurrent: () => {},
    });
    const f = await fixture({ visible, route: { deviceId: 'a'.repeat(64), providerId: 'group-provider' }, resolveRoute: resolver });
    const started = (fixture: typeof f, index: number) => visible
      ? fixture.host.open.mock.calls[index][0]
      : fixture.maker.startLocalAgentSession.mock.calls[index][1];
    const opts = started(f, 0);
    if (visible) expect(opts.agentDeviceId).toBe(expectedDevice);
    expect(opts.providerId).toBe(kind === 'local' ? 'group-provider' : 'member-provider');
    expect(opts[LOCAL_AGENT_CLIENT]).toMatchObject({ groupAssigned: true, hostToolsOnly: true, mcpName: 'client' });
    expect(opts[LOCAL_AGENT_CLIENT].agentDeviceId).toBe(expectedDevice);
    expect(opts[LOCAL_AGENT_CLIENT].storageDirectory).toBe(path.join(f.directory, 'clients', 'grant-a', 'pi'));
    expect(invoke).toHaveBeenCalledWith('a'.repeat(64), 'provider-group:remote', [expect.objectContaining({
      action: 'pick', providerId: 'group-provider', agentKind: 'pi', model: 'model', exclude: [],
    })]);
    await f.runtime.call('instructions', { instructions: 'updated' });
    await f.runtime.call('send', message);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(started(f, 1)).toMatchObject({ providerId: opts.providerId, resumeSessionId: 'first' });
    expect(started(f, 1)[LOCAL_AGENT_CLIENT]).toEqual(opts[LOCAL_AGENT_CLIENT]);
    const reopened = await fixture({ visible, route: { deviceId: 'a'.repeat(64), providerId: 'group-provider' },
      resolveRoute: resolver, resume: f.runtime.id });
    expect(invoke).toHaveBeenCalledTimes(1);
    const restored = started(reopened, 0);
    if (visible) expect(restored.agentDeviceId).toBe(expectedDevice);
    expect(restored).toMatchObject({ providerId: opts.providerId, resumeSessionId: 'first' });
    expect(restored[LOCAL_AGENT_CLIENT].agentDeviceId).toBe(expectedDevice);
    expect(restored[LOCAL_AGENT_CLIENT].groupAssigned).toBe(true);
  });

  it.each(['none', 'legacy', 'unavailable', 'denied', 'owner-changed'] as const)('handles group selection %s without silently switching suppliers', async outcome => {
    let current = true;
    const invoke = vi.fn(async () => {
      if (outcome === 'owner-changed') current = false;
      if (outcome === 'legacy' || outcome === 'denied') return { ok: false, error: {
        code: outcome === 'legacy' ? 'CHANNEL_NOT_ALLOWED' : 'ACCESS_REVOKED', message: 'private fixture details',
      } };
      return { ok: true, result: { kind: outcome === 'unavailable' ? 'unavailable' : 'none' } };
    });
    const resolveRoute = createLocalAgentGroupRouteResolver({
      remote: createProviderGroupRemoteClient(invoke), localDeviceId: () => 'c'.repeat(64),
      assertCurrent: () => { if (!current) throw new Error('owner changed'); },
    });
    const opening = fixture({ route: { deviceId: 'a'.repeat(64), providerId: 'group-provider' }, resolveRoute });
    if (outcome === 'owner-changed') await expect(opening).rejects.toThrow('owner changed');
    else if (outcome === 'unavailable' || outcome === 'denied') {
      await expect(opening).rejects.toMatchObject({ code: 'REMOTE_AGENT_UNAVAILABLE',
        message: '远程供应商暂不可用，请在 Cindy 中检查连接或更新远端版本。' });
    } else {
      const f = await opening;
      const opts = f.maker.startLocalAgentSession.mock.calls[0][1];
      expect(opts.providerId).toBe('group-provider');
      expect(opts[LOCAL_AGENT_CLIENT].agentDeviceId).toBe('a'.repeat(64));
      expect(opts[LOCAL_AGENT_CLIENT].groupAssigned).toBeUndefined();
    }
  });

  it('leaves direct shared suppliers to the owner instead of using same-account group management', async () => {
    const pick = vi.fn();
    const f = await fixture({ route: { deviceId: 'share:fixture', providerId: 'shared-provider' },
      resolveRoute: createLocalAgentGroupRouteResolver({ remote: { pick }, localDeviceId: () => null, assertCurrent: () => {} }) });
    expect(pick).not.toHaveBeenCalled();
    expect(f.maker.startLocalAgentSession.mock.calls[0][1][LOCAL_AGENT_CLIENT].agentDeviceId).toBe('share:fixture');
  });

  it('resumes pre-group bindings on their original source and rejects corrupt new bindings', async () => {
    const resolveRoute = vi.fn();
    const route = { deviceId: 'a'.repeat(64), providerId: 'group-provider' };
    const f = await fixture({ route, resolveRoute, resume: 'old-native-thread' });
    expect(resolveRoute).not.toHaveBeenCalled();
    const opts = f.maker.startLocalAgentSession.mock.calls[0][1];
    expect(opts.resumeSessionId).toBe('old-native-thread');
    expect(opts[LOCAL_AGENT_CLIENT].agentDeviceId).toBe(route.deviceId);
    await expect(fixture({ route, resolveRoute, resume: 'local-agent-group-v1:invalid' })).rejects.toMatchObject({ code: 'RESUME_UNAVAILABLE' });
  });

  it.each(['DEVICE_LIMIT', 'TOTAL_LIMIT'])('preserves busy status without exposing %s details on open', async limit => {
    const opening = vi.fn(() => { throw new Error(`[REMOTE_AGENT_BUSY] [${limit}] private host details`); });
    await expect(fixture({
      route: { deviceId: 'share:fixture', providerId: 'remote' },
      visible: true, engine: 'codex', opening,
    })).rejects.toMatchObject({ code: 'REMOTE_AGENT_BUSY', message: '共享设备正在忙，请稍后重试。' });
    expect(opening).toHaveBeenCalledOnce();
  });

  it('does not classify embedded peer text as a retryable busy response', async () => {
    const failure = new Error('[REMOTE_AGENT_SHARE_REMOVED] [REMOTE_AGENT_BUSY] private host details');
    await expect(fixture({ visible: true, opening: () => { throw failure; } })).rejects.toMatchObject({
      code: 'REMOTE_AGENT_SHARE_REMOVED', message: '远程供应商暂不可用，请在 Cindy 中检查连接或更新远端版本。',
    });
  });

  it.each(['REMOTE_AGENT_PEER_TOO_OLD', 'REMOTE_AGENT_SHARE_UNAVAILABLE'])('preserves the %s code when rebuilding an application session', async (code) => {
    const f = await fixture();
    f.maker.startLocalAgentSession.mockRejectedValueOnce(new Error(`[${code}] private peer details`));
    await f.runtime.call('instructions', { instructions: 'updated' });
    await expect(f.runtime.call('send', message)).rejects.toMatchObject({
      code,
      message: '远程供应商暂不可用，请在 Cindy 中检查连接或更新远端版本。',
    });
    expect(f.first.send).not.toHaveBeenCalled();
  });
  it('does not auto-approve a shared supplier credential confirmation', async () => {
    const f = await fixture();
    const listener = f.first.setInteractionListener.mock.calls[0][0];
    const answer = await listener({kind:'permission',toolName:'read',metadata:{hostOwnedConfirmation:'shared_provider_credential'}});
    expect(answer).toEqual({kind:'permission',behavior:'deny',reason:'host_interaction_unavailable'});
  });
  it('does not auto-approve a catastrophic delete confirmation in full access mode', async () => {
    const f = await fixture({ access: 'full' });
    const listener = f.first.setInteractionListener.mock.calls[0][0];
    const answer = await listener({
      kind: 'permission',
      toolName: 'Bash',
      input: { command: 'rm -rf ~' },
      metadata: { permissionScope: 'once', hostOwnedConfirmation: 'catastrophic_delete' },
    });
    expect(answer).toEqual({ kind: 'permission', behavior: 'deny', reason: 'host_interaction_unavailable' });
  });
  it('persists visible steer before delivery and never delivers a failed write', async () => {
    const f = await fixture({ visible: true });
    await f.runtime.call('send', { parts: message.parts });
    const delivered = vi.fn();
    f.first.steer.mockImplementation(async (...args: any[]) => {
      await args[1]?.beforeProviderStart?.();
      delivered();
    });
    f.host.persistInput.mockRejectedValueOnce(new Error('disk unavailable'));
    await expect(f.runtime.call('steer', { parts: [image] })).rejects.toThrow('disk unavailable');
    expect(delivered).not.toHaveBeenCalled();
    expect(await inputFiles(f.directory)).toEqual([]);
    f.host.persistInput.mockImplementationOnce(async () => {
      expect(delivered).not.toHaveBeenCalled();
    });
    await f.runtime.call('steer', { parts: message.parts });
    expect(delivered).toHaveBeenCalledOnce();
  });

  it.each([
    ['none', 'client-only'],
    ['full', 'native'],
  ] as const)('projects the %s tool grant only while the app holds the task', async (access, expected) => {
    const f = await fixture({ visible: true, access });
    const id = f.runtime.visibleSessionId!;
    expect(localAppToolPolicy(id)).toBe(expected);
    expect(f.host.open.mock.calls[0][0].permissionMode).toBe('bypassPermissions');
    expect(f.host.close).not.toHaveBeenCalled();
    await takeOverLocalAgentVisibleSession(id);
    expect(localAppToolPolicy(id)).toBeNull();
    expect(f.host.released).toHaveBeenCalledWith(id);
  });

  it('clears the displayed app control when a visible task fails to finish opening', async () => {
    let openedId: string | undefined;
    const released = vi.fn((id: string) => expect(localAppToolPolicy(id)).toBeNull());
    await expect(fixture({ visible: true, released, opening: id => {
      openedId = id;
      expect(localAppToolPolicy(id)).toBe('client-only');
      throw new Error('open failed after task publication');
    } })).rejects.toThrow();
    expect(released).toHaveBeenCalledExactlyOnceWith(openedId);
  });

  it('fences the app before handing the visible task to Cindy', async () => {
    const f = await fixture({ visible: true });
    const entered = deferred(), finish = deferred();
    cleanups.push(async () => { finish.resolve(); });
    f.host.close.mockImplementationOnce(async () => {
      entered.resolve();
      await finish.promise;
      await f.first.close();
    });
    let ready = false;
    const takeover = takeOverLocalAgentVisibleSession(f.runtime.visibleSessionId!).then(() => {
      ready = true;
    });
    await entered.promise;
    expect(ready).toBe(false);
    await expect(f.runtime.call('send', message)).rejects.toThrow('已关闭');
    await expect(f.runtime.call('steer', message)).rejects.toThrow('已关闭');
    finish.resolve();
    await takeover;
    expect(ready).toBe(true);
    await takeOverLocalAgentVisibleSession(f.runtime.visibleSessionId!);
    expect(f.host.close).toHaveBeenCalledTimes(1);
    expect(f.first.send).not.toHaveBeenCalled();
    f.first.onEvent.mock.calls[0][0]({ type: 'text', data: { text: 'private Cindy output' } } as AgentEvent);
    expect(f.events).toEqual([]);
  });

  it('joins an API close queued behind the Cindy send lease without waiting on itself', async () => {
    const f = await fixture({ visible: true });
    const release = await acquireSendToSessionLock(f.runtime.visibleSessionId!);
    cleanups.push(async () => { release(); });
    const closing = f.runtime.close();
    try {
      await takeOverLocalAgentVisibleSession(f.runtime.visibleSessionId!, true);
      expect(f.first.close).toHaveBeenCalledOnce();
    } finally {
      release();
    }
    await closing;
    expect(f.host.close).toHaveBeenCalledOnce();
  });

  it('does not reopen an external engine waiting behind a Cindy takeover', async () => {
    const f = await fixture({ visible: true });
    const release = await acquireSendToSessionLock(f.runtime.visibleSessionId!);
    cleanups.push(async () => { release(); });
    await f.runtime.call('instructions', { instructions: 'new instructions' });
    const sending = f.runtime.call('send', message);
    const rejected = expect(sending).rejects.toThrow('已关闭');
    try {
      await vi.waitFor(() => expect(f.first.close).toHaveBeenCalledOnce());
      await takeOverLocalAgentVisibleSession(f.runtime.visibleSessionId!, true);
    } finally {
      release();
    }
    await rejected;
    expect(f.host.open).toHaveBeenCalledOnce();
    expect(f.first.send).not.toHaveBeenCalled();
  });

  it('blocks takeover on failed handoff and retries without reopening the app runtime', async () => {
    const f = await fixture({ visible: true });
    f.host.close.mockRejectedValueOnce(new Error('handoff unavailable'));
    await expect(takeOverLocalAgentVisibleSession(f.runtime.visibleSessionId!))
      .rejects.toThrow('handoff unavailable');
    await expect(f.runtime.call('send', message)).rejects.toThrow('已关闭');
    await takeOverLocalAgentVisibleSession(f.runtime.visibleSessionId!);
    expect(f.host.close).toHaveBeenCalledTimes(2);
    expect(f.host.open).toHaveBeenCalledTimes(1);
  });

  it('publishes opted-in sessions with durable input and the same app capability', async () => {
    const f = await fixture({ visible: true });
    expect(f.maker.startLocalAgentSession).not.toHaveBeenCalled();
    expect(f.runtime.visibleSessionId).toEqual(expect.any(String));
    expect(f.host.open.mock.calls[0][0]).toMatchObject({
      id: f.runtime.visibleSessionId,
      title: 'TapTap',
      workspaceKind: 'dialogue',
      makerMemoryEnabled: false,
    });
    f.first.send.mockImplementation(async (...args: any[]) => {
      await args[1].onAccepted();
      return { accepted: true };
    });
    await f.runtime.call('send', { parts: message.parts });
    await vi.waitFor(() => expect(f.host.persistInput).toHaveBeenCalledTimes(1));
    expect(f.host.persistInput.mock.calls[0][1]).toEqual({ type: 'user', content: message.parts });
    expect((f.first.send.mock.calls[0] as any)[0].content.at(-1).text).toContain(
      'app_id: com.taptap.pc',
    );
    await f.runtime.close();
    expect(f.host.close).toHaveBeenCalledWith(f.runtime.visibleSessionId, f.first);
  });

  it('does not dispatch an opted-in input if its durable task record cannot be saved', async () => {
    const f = await fixture({ visible: true });
    f.host.persistInput.mockRejectedValueOnce(new Error('disk unavailable'));
    const dispatched = vi.fn();
    f.first.send.mockImplementation(async (...args: any[]) => {
      await args[1].onAccepted();
      dispatched();
      return { accepted: true };
    });
    await f.runtime.call('send', { parts: message.parts });
    await vi.waitFor(() =>
      expect(f.events).toContainEqual({
        type: 'turn_end',
        data: { status: 'failed', message: 'Cindy 未能完成本次发送。' },
      }),
    );
    expect(dispatched).not.toHaveBeenCalled();
  });

  it('passes slash-prefixed app text as a literal instead of rejecting paths or running a native command', async () => {
    const f = await fixture();
    await f.runtime.call('send', { parts: [{ type: 'text', text: '/workspace/example' }] });
    expect(f.first.send).toHaveBeenCalledWith({
      type: 'user',
      content: [{ type: 'text', text: ' /workspace/example' }],
    }, undefined);
  });
  it('keeps the app execution busy across a provider continuation until Session observes its final boundary', async () => {
    const f = await fixture();
    await f.runtime.call('send', { parts: message.parts });
    const deliver = f.first.onEvent.mock.calls[0][0];
    f.first.beginTurnContinuationWait.mockReturnValueOnce('active');
    deliver({ type: 'done', turnContinuationId: 7, data: { status: 'completed' } });
    await expect(f.runtime.call('send', { parts: message.parts })).rejects.toMatchObject({
      code: 'BUSY',
    });
    f.first.getObservedCurrentTurnTerminal.mockReturnValue({ kind: 'done' });
    deliver({ type: 'done', data: { status: 'completed' } });
    await f.runtime.call('send', { parts: message.parts });
    expect(f.first.send).toHaveBeenCalledTimes(2);
  });
  it('reserves a send before awaiting effort so a concurrent send cannot double-submit', async () => {
    const f = await fixture(),
      entered = deferred(),
      held = deferred();
    f.first.setEffort.mockImplementation(async () => {
      entered.resolve();
      await held.promise;
    });
    const sending = f.runtime.call('send', message);
    await entered.promise;
    const rejected = expect(f.runtime.call('send', message)).rejects.toMatchObject({
      code: 'BUSY',
    });
    held.resolve();
    await sending;
    await rejected;
    expect(f.first.send).toHaveBeenCalledTimes(1);
  });
  it('does not send after an interrupt arrives during effort preparation', async () => {
    const f = await fixture(),
      entered = deferred(),
      held = deferred();
    f.first.setEffort.mockImplementation(async () => {
      entered.resolve();
      await held.promise;
    });
    const sending = f.runtime.call('send', message);
    const rejected = expect(sending).rejects.toMatchObject({ code: 'INTERRUPTED' });
    await entered.promise;
    await f.runtime.call('interrupt', {});
    held.resolve();
    await rejected;
    expect(f.first.send).not.toHaveBeenCalled();
  });
  it('does not restart an engine after close during an instructions rebuild', async () => {
    const f = await fixture(),
      entered = deferred(),
      held = deferred();
    f.first.close.mockImplementation(async () => {
      entered.resolve();
      await held.promise;
    });
    await f.runtime.call('instructions', { instructions: 'new context' });
    const sending = f.runtime.call('send', message);
    const rejected = expect(sending).rejects.toMatchObject({ code: 'SESSION_UNAVAILABLE' });
    await entered.promise;
    const closing = f.runtime.close();
    held.resolve();
    await closing;
    await rejected;
    expect(f.maker.startLocalAgentSession).toHaveBeenCalledTimes(1);
    expect(f.first.send).not.toHaveBeenCalled();
  });
  it.each(['pi', 'claude-code'] as const)('closes a late %s replacement engine after its grant was closed', async (engine) => {
    const f = await fixture({ engine }),
      entered = deferred(),
      held = deferred(),
      late = handle('late');
    cleanups.push(() => late.close());
    f.maker.startLocalAgentSession.mockImplementationOnce(async () => {
      entered.resolve();
      await held.promise;
      return late;
    });
    await f.runtime.call('instructions', { instructions: 'new context' });
    const sending = f.runtime.call('send', message);
    const rejected = expect(sending).rejects.toMatchObject({ code: 'SESSION_UNAVAILABLE' });
    await entered.promise;
    await f.runtime.close();
    held.resolve();
    await rejected;
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(late.close).toHaveBeenCalledWith({ reason: 'account-boundary' });
    expect(late.send).not.toHaveBeenCalled();
    expect(getSessionProvider(f.maker.startLocalAgentSession.mock.calls[0][1].sessionId)).toBeNull();
    expect(resolveLocalAgentClaudeSessionId('late')).toBeNull();
  });
  it('rebuilds again when instructions change while a rebuild is still starting', async () => {
    const f = await fixture(),
      entered = deferred(),
      held = deferred(),
      second = handle('second'),
      third = handle('third');
    cleanups.push(
      () => second.close(),
      () => third.close(),
    );
    f.maker.startLocalAgentSession
      .mockImplementationOnce(async () => {
        entered.resolve();
        await held.promise;
        return second;
      })
      .mockImplementationOnce(async () => third);
    await f.runtime.call('instructions', { instructions: 'first update' });
    const sending = f.runtime.call('send', message);
    await entered.promise;
    await f.runtime.call('instructions', { instructions: 'latest' });
    held.resolve();
    await sending;
    second.getObservedCurrentTurnTerminal.mockReturnValue({ kind: 'done' });
    second.onEvent.mock.calls[0][0]({ type: 'done', data: { status: 'completed' } });
    await f.runtime.call('send', message);
    expect(f.maker.startLocalAgentSession).toHaveBeenLastCalledWith(
      'pi',
      expect.objectContaining({ userPrompt: 'latest' }),
    );
    expect(third.send).toHaveBeenCalledTimes(1);
  });
  it.each(['declines', 'rejects'] as const)('releases execution and reports settled load when the engine %s a send', async (outcome) => {
    const changed = vi.fn();
    const f = await fixture({ trackLoad: () => changed });
    if (outcome === 'declines') f.first.send.mockResolvedValueOnce({ accepted: false });
    else f.first.send.mockRejectedValueOnce(new Error('fixture engine unavailable'));
    await f.runtime.call('send', message);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(f.runtime.call('send', message)).resolves.toEqual({}));
    expect(f.first.send).toHaveBeenCalledTimes(2);
  });
  it('ends a send that an interrupt cancels before the supplier accepts it', async () => {
    const f = await fixture(),
      reserved = deferred();
    let cancel!: (value: { accepted: boolean }) => void;
    f.first.send.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          cancel = resolve;
          reserved.resolve();
        }),
    );
    f.first.abort.mockImplementationOnce(async () => cancel({ accepted: false }));
    await f.runtime.call('send', { parts: message.parts });
    await reserved.promise;
    await f.runtime.call('interrupt', {});
    await vi.waitFor(() =>
      expect(f.events).toContainEqual({
        type: 'turn_end',
        data: { status: 'interrupted', message: '' },
      }),
    );
  });
  it('keeps the effort chosen by send.effort when instructions rebuild the session', async () => {
    const f = await fixture(),
      second = handle('second');
    cleanups.push(() => second.close());
    f.maker.startLocalAgentSession.mockImplementationOnce(async () => second);
    await f.runtime.call('send', message);
    f.first.getObservedCurrentTurnTerminal.mockReturnValue({ kind: 'done' });
    f.first.onEvent.mock.calls[0][0]({ type: 'done', data: { status: 'completed' } });
    await f.runtime.call('instructions', { instructions: 'new context' });
    await f.runtime.call('send', { parts: message.parts });
    expect(f.maker.startLocalAgentSession).toHaveBeenLastCalledWith(
      'pi',
      expect.objectContaining({ effort: 'high', userPrompt: 'new context' }),
    );
  });
  it('removes accepted input images once their turn settles', async () => {
    const f = await fixture();
    await f.runtime.call('send', { parts: [image] });
    expect(await inputFiles(f.directory)).toHaveLength(1);
    f.first.getObservedCurrentTurnTerminal.mockReturnValue({ kind: 'done' });
    f.first.onEvent.mock.calls[0][0]({ type: 'done', data: { status: 'completed' } });
    await vi.waitFor(async () => expect(await inputFiles(f.directory)).toEqual([]));
  });
  it('removes images written for a send that is rejected before the engine takes it', async () => {
    const f = await fixture();
    await expect(
      f.runtime.call('send', { parts: [image, { type: 'unsupported' }] }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    f.first.setEffort.mockRejectedValueOnce(new Error('effort unavailable'));
    await expect(f.runtime.call('send', { ...message, parts: [image] })).rejects.toThrow(
      'effort unavailable',
    );
    expect(await inputFiles(f.directory)).toEqual([]);
    await f.runtime.call('send', { parts: [image] });
    expect(await inputFiles(f.directory)).toHaveLength(1);
  });
});
