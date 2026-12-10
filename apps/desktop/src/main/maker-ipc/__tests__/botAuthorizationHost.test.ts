import { advanceSessionRewindGeneration, withSendToSessionLock } from '../sendToSessionLock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'node:crypto';
import type { FeishuLocalHostPort } from '@cindy/mcps/feishu-local';
import type { GhostSetupAssessment, InstalledGhost } from '../../../shared/ghost';
import type { BotAuthorizationCard } from '../../../shared/botAuthorization';
import type { initBotAuthorizationService } from '../botAuthorizationService';

const state = vi.hoisted(() => ({
  assessment: vi.fn<() => GhostSetupAssessment>(),
  subscribe: vi.fn((_id: string, _listener: (event: { source: string; ref?: string }) => void) => () => {}),
  save: vi.fn(),
  profileStatus: 'active',
  login: vi.fn(async () => ({ ok: true })),
  continued: vi.fn(),
  visible: true,
  ghost: null as InstalledGhost | null,
  realService: false,
  persistedCard: null as BotAuthorizationCard | null,
  deps: null as unknown as Parameters<typeof initBotAuthorizationService>[0],
  execute: vi.fn(async () => ({ ok: true })),
  emit: vi.fn(),
  headless: false as boolean | string,
  feishuAuth: { state: 'ready', identity_alias: 'Fixture User', scopes: ['sheets:spreadsheet', 'drive:drive'] } as Record<string, unknown>,
  feishuConnect: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
  addImConnection: vi.fn<(input: unknown) => Promise<unknown>>(async () => ({})),
}));
vi.mock('node:crypto', { spy: true });
vi.mock('electron', () => ({ shell: { openExternal: vi.fn() } }));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../botAuthorizationService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../botAuthorizationService.js')>();
  return { ...actual, initBotAuthorizationService: (deps: typeof state.deps) => {
    state.deps = deps;
    return state.realService ? new actual.BotAuthorizationService(deps) : undefined;
  } };
});
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({ drizzle: { select: (fields: Record<string, unknown>) => {
    const query = {
      from: () => query, innerJoin: () => query, where: () => query,
      orderBy: async () => state.persistedCard ? [{ sessionId: 'session', meta: { botAuthorization: state.persistedCard } }] : [],
      limit: async () => 'meta' in fields
        ? (state.persistedCard ? [{ sessionId: 'session', meta: { botAuthorization: state.persistedCard } }] : [])
        : [{ id: 'bot', workingDir: '/bot', status: state.profileStatus }],
    };
    return query;
  } } }),
}));
vi.mock('../../localDb/ipc/messages.js', () => ({
  createMessage: state.save, patchMessageAgentMeta: vi.fn(),
  broadcastMessageAgentMetaUpdate: vi.fn(), updateMessageContent: vi.fn(),
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({}), isDataOwnerBroadcastScopeCurrent: () => true,
}));
vi.mock('../../cindy-brain/index.js', () => ({
  getGhostManager: () => ({ list: () => [] }),
  getGhostSetupAssessment: state.assessment,
  executeGhostSetupAction: state.execute, executeGhostSetupInlineAction: state.execute,
  isGhostAvailableForActiveSession: () => true,
  acquireGhostMutationLeaseForMcp: () => () => {}, captureGhostMutationOwnerForMcp: () => ({}),
}));
vi.mock('../../cindy-brain/ghostVisibility.desktop.js', () => ({
  classifyGhostVisibility: () => state.visible
    ? { ok: true, ghost: state.ghost }
    : { ok: false, errorCode: 'GHOST_DISABLED_IN_WORKDIR' },
}));
vi.mock('../../cindy-brain/ghostWorkdirPrefs.js', () => ({ isGhostDisabledForWorkdir: () => false }));
vi.mock('../../cindy-brain/ghostSetupChangeBus.js', () => ({
  getGhostSetupChangeBus: () => ({
    subscribe: state.subscribe,
    currentRevision: () => 1,
    emit: (event: { source: string; ref?: string }) => {
      state.emit(event);
      for (const [, wake] of state.subscribe.mock.calls) wake(event);
    },
  }),
}));
vi.mock('../../maker-host/grok-oauth-login.desktop.js', () => ({
  getGrokAccessToken: vi.fn(), hasGrokOAuthLogin: () => false, runGrokOAuthLogin: state.login,
  getGrokOAuthCredentialGeneration: () => 0, cancelGrokOAuthLogin: vi.fn(),
}));
vi.mock('../../mcp-integrations/ghostSetupInteractionSurface.js', () => ({
  isHeadlessGhostSetupTurn: (sessionId: string) => state.headless === true || state.headless === sessionId,
}));
vi.mock('../../im/shared/botImConnectionRuntime.js', () => ({
  parseBotImConnectionAddInput: (payload: Record<string, unknown>) => {
    const input = { ...payload };
    delete input.service;
    return input;
  },
  addBotImConnection: state.addImConnection,
}));
import { initializeBotAuthorizationHost } from '../botAuthorizationHost';
import { createIpcError } from '../../../shared/ipc-errors';

const target = { kind: 'plugin' as const, id: 'art' };
const hostCapabilityTarget = { kind: 'host-capability' as const, id: 'feishu-local-cli' as const };
const feishuReadyAuth = { state: 'ready', identity_alias: 'Fixture User', scopes: ['sheets:spreadsheet', 'drive:drive'] };
const fakeFeishuPort = () => ({
  probeBinary: async () => ({ installed: true, binary_source: 'fixed-path', version: '1.0.57', version_supported: true }),
  readAuth: async () => state.feishuAuth,
  connect: (...args: unknown[]) => state.feishuConnect(...args),
} as never);
describe('authorization Host live plugin policy', () => {
  beforeEach(() => {
    state.assessment.mockReturnValue({ state: 'ready', revision: 1, groups: [] });
    state.subscribe.mockClear();
    state.visible = true;
    state.ghost = { dir: '/fake/art', namespace: null,
      manifest: { id: 'art', name: 'Art' },
      approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    } as InstalledGhost;
    state.realService = false;
    state.persistedCard = null;
    state.save.mockClear();
    state.profileStatus = 'active';
    state.login.mockClear();
    state.continued.mockClear();
    state.execute.mockClear();
    state.emit.mockClear();
    state.headless = false;
    state.feishuAuth = { ...feishuReadyAuth };
    state.feishuConnect.mockReset().mockImplementation(async () => {
      state.feishuAuth = { ...feishuReadyAuth };
      return { ok: true };
    });
    initializeBotAuthorizationHost(async (_card, validate) => {
      await validate();
      state.continued();
    });
  });

  it.each(['move', 'replace'] as const)('rejects a stale adapter after its physical target changes by %s', async (change) => {
    state.ghost = { ...state.ghost!, namespace: 'acme' };
    const adapter = await state.deps.adapter('session', { kind: 'plugin', id: 'art', namespace: 'acme' });
    state.ghost = change === 'move'
      ? { ...state.ghost, dir: '/fake/_ns/acme/art' }
      : { ...state.ghost, approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000002' } };
    await expect(adapter.assess()).rejects.toThrow();
    await expect(adapter.execute({ id: 'save', kind: 'inline_form' } as never,
      undefined, 'synthetic-secret')).rejects.toThrow();
    expect(state.execute).not.toHaveBeenCalled();
    const current = await state.deps.adapter('session', { kind: 'plugin', id: 'art', namespace: 'acme' });
    await expect(current.assess()).resolves.toMatchObject({ state: 'ready' });
  });

  it.each(['move', 'replace'] as const)('restores a moved card but rejects a changed approval (%s)', async (change) => {
    state.realService = true;
    state.ghost = { ...state.ghost!, namespace: 'acme' };
    state.save.mockImplementation(async (_sessionId, message) => {
      state.persistedCard = structuredClone(message.agentMeta.botAuthorization);
    });
    state.assessment.mockReturnValue({ state: 'required', revision: 1, groups: [{
      id: 'account', mode: 'any_of', items: [{ ref: 'oauth:account', kind: 'oauth', label: 'Account', state: 'missing',
        actions: [{ id: 'connect', kind: 'oauth_connect' }] }],
    }] });
    const service = initializeBotAuthorizationHost(async () => {});
    const sender = { id: 1, isDestroyed: () => false, send: vi.fn() };
    try {
      await service.request('session', { kind: 'plugin', id: 'art', namespace: 'acme' });
      const original = structuredClone(state.persistedCard!);
      service.invalidatePlugin('art');
      state.ghost = change === 'move' ? { ...state.ghost!, dir: '/fake/_ns/acme/art' }
        : { ...state.ghost!, approval: { state: 'approved', revision: 'replacement' } };
      const action = { kind: 'plugin_setup' as const, action: 'run_action' as const,
        actionId: original.snapshot.steps[0]!.action!.id, expectedRevision: original.snapshot.revision };
      expect(await service.resolve(original.snapshot.requestId, action, sender)).toBe(change === 'move');
      expect(state.execute).not.toHaveBeenCalled();
      const restored = state.persistedCard!;
      if (change === 'replace') {
        expect(restored.snapshot.terminal).toBe(true);
        return;
      }
      expect(restored.snapshot.ghost.id).toBe('_ns__acme__art');
      expect(restored.snapshot.revision).toBeGreaterThan(original.snapshot.revision);
      expect(await service.resolve(restored.snapshot.requestId, { ...action, expectedRevision: restored.snapshot.revision }, sender)).toBe(true);
      await vi.waitFor(() => expect(state.execute).toHaveBeenCalledTimes(1));
      expect(state.execute).toHaveBeenCalledWith(expect.objectContaining({ ghostId: '_ns__acme__art' }));
      expect(await service.resolve(restored.snapshot.requestId, {
        kind: 'plugin_setup', action: 'cancel', expectedRevision: state.persistedCard!.snapshot.revision,
      }, sender)).toBe(true);
      expect(state.persistedCard!.snapshot.terminal).toBe(true);
    } finally {
      await service.dispose();
      state.save.mockReset();
    }
  });

  it('runs the real Host and card lifecycle: dynamic plugin login saves a card and completion resumes once', async () => {
    state.realService = true;
    state.save.mockImplementation(async (_sessionId, message) => {
      state.persistedCard = structuredClone(message.agentMeta.botAuthorization);
    });
    state.assessment.mockReturnValue({ state: 'required', revision: 1, groups: [{
      id: 'account', mode: 'any_of', items: [{ ref: 'oauth:account', kind: 'oauth', label: 'Account', state: 'missing',
        actions: [{ id: 'connect', kind: 'oauth_connect' }] }],
    }] });
    const service = initializeBotAuthorizationHost(async (_card, validate, assertCurrent) => {
      await validate();
      assertCurrent();
      state.continued();
    });
    try {
      await expect(service.request('session', target)).resolves.toMatchObject({ ok: false, errorCode: 'SETUP_REQUIRED' });
      expect(state.persistedCard?.sessionId).toBe('session');
      expect(state.execute).not.toHaveBeenCalled();
      const card = state.persistedCard!;
      const sender = { id: 1, isDestroyed: () => false, send: vi.fn() };
      await service.resolve(card.snapshot.requestId, { kind: 'plugin_setup', action: 'run_action',
        actionId: card.snapshot.steps[0]!.action!.id, expectedRevision: card.snapshot.revision }, sender);
      await vi.waitFor(() => expect(state.execute).toHaveBeenCalledTimes(1));
      expect(state.continued).not.toHaveBeenCalled();
      state.assessment.mockReturnValue({ state: 'ready', revision: 2, groups: [] });
      for (const [, wake] of state.subscribe.mock.calls) {
        wake({ source: 'oauth' });
        wake({ source: 'oauth' });
      }
      await vi.waitFor(() => expect(state.continued).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(state.persistedCard?.snapshot.terminal).toBe(true));
    } finally {
      await service.dispose();
      state.save.mockReset();
    }
  });

  it.each(['oauth_connect', 'inline_form'] as const)('checks the action generation after asynchronous Host validation for %s', async (kind) => {
    const adapter = await state.deps.adapter('session', target);
    let current = true;
    const executing = adapter.execute({ id: 'connect', kind } as never, undefined,
      kind === 'inline_form' ? 'fake-secret' : undefined, undefined,
      () => { if (!current) throw new Error('card cleared or rewound'); });
    current = false;
    await expect(executing).rejects.toThrow('card cleared or rewound');
    expect(state.execute).not.toHaveBeenCalled();
  });

  it('rejects a card prepared before a clear even when its timestamp is newer', async () => {
    let generation = 0;
    initializeBotAuthorizationHost(async () => {}, () => {
      const captured = generation;
      return () => { if (generation !== captured) throw new Error('cleared'); };
    });
    const assertCurrent = state.deps.captureRequestGuard!('session');
    await state.deps.adapter('session', target);
    generation++;
    await expect(state.deps.save({ v: 1, sessionId: 'session', target, createdAt: Date.now(),
      snapshot: { kind: 'plugin_setup', requestId: 'pre-clear', revision: 1,
        ghost: { id: 'art', name: 'Art' }, steps: [] } }, assertCurrent)).rejects.toThrow('cleared');
    expect(state.save).not.toHaveBeenCalled();
  });

  it('rejects a prepared card when rewind wins the shared write boundary', async () => {
    await state.deps.adapter('session', target);
    const assertCurrent = state.deps.captureRequestGuard!('session');
    let release!: () => void;
    const rewind = withSendToSessionLock('session', async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      advanceSessionRewindGeneration('session');
    });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const saving = state.deps.save({ v: 1, sessionId: 'session', target, createdAt: 1,
      snapshot: { kind: 'plugin_setup', requestId: 'stale', revision: 1,
        ghost: { id: 'art', name: 'Art' }, steps: [] } }, assertCurrent);
    const rejected = expect(saving).rejects.toThrow('Authorization request was rewound');
    release();
    await rewind;
    await rejected;
    expect(state.save).not.toHaveBeenCalled();
  });

  it('keeps credential A pending after credential B completes until A reauth is resolved', async () => {
    const ready: GhostSetupAssessment = { state: 'ready', revision: 1, groups: [] };
    state.assessment.mockReturnValue({ ...ready, reauthSuggest: {
      ghostId: 'art', secretKey: 'A', missingScopes: ['write'], missingScopeCount: 1,
      requirement: { ref: 'oauth:A', kind: 'oauth', label: 'Account A', action: { id: 'connect:A', kind: 'oauth_connect' } },
    } });
    const adapter = await state.deps.adapter('session', { ...target, reauthorize: true });
    adapter.subscribe(vi.fn());
    const callback = state.subscribe.mock.calls[0][1];
    callback({ source: 'oauth', ref: 'B' });
    await expect(adapter.assess()).resolves.toMatchObject({ state: 'required', groups: [{ id: 'reauth:A' }] });
    await adapter.execute({ id: 'connect:A', kind: 'oauth_connect' }, undefined);
    await expect(adapter.assess()).resolves.toMatchObject({ state: 'required', groups: [{ id: 'reauth:A' }] });
    state.assessment.mockReturnValue(ready);
    await expect(adapter.assess()).resolves.toMatchObject({ state: 'ready' });
  });

  it('persists the validated credential-page link for the Desktop card', async () => {
    await state.deps.adapter('session', target);
    const card: BotAuthorizationCard = { v: 1, sessionId: 'session', target, createdAt: 1,
      snapshot: { kind: 'plugin_setup', requestId: 'r', revision: 1, ghost: { id: 'art', name: 'Art' },
        steps: [{ id: 'step', groupId: 'group', groupMode: 'any_of', title: 'Key', description: '', phase: 'pending',
          action: { id: 'inline', kind: 'inline_form', form: { fields: [{ id: 'value', type: 'secret', label: 'Key',
            required: true, maxLength: 4096, externalLink: { url: 'https://example.com/keys' } }] } } }] } };
    await state.deps.save(card);
    expect(state.save.mock.calls[0][1].agentMeta.botAuthorization.snapshot.steps[0].action.form.fields[0].externalLink)
      .toEqual({ url: 'https://example.com/keys' });
  });

  it.each(['paused', 'archived', 'deleting', 'error'])('rejects old plugin and Host cards when the Profile is %s', async (status) => {
    const plugin = await state.deps.adapter('session', target);
    const hostTarget = { kind: 'host' as const, id: 'grok' as const };
    const host = await state.deps.adapter('session', hostTarget);
    state.profileStatus = status;
    for (const [adapter, cardTarget] of [[plugin, target], [host, hostTarget]] as const) {
      await expect(state.deps.adapter('session', cardTarget)).rejects.toThrow('buddy is unavailable');
      await expect(adapter.assess()).rejects.toThrow('buddy is unavailable');
      await expect(adapter.execute({ id: 'connect', kind: 'oauth_connect' }, undefined)).rejects.toThrow('buddy is unavailable');
      await expect(state.deps.resume({ sessionId: 'session', target: cardTarget } as BotAuthorizationCard, () => {})).rejects.toThrow('buddy is unavailable');
    }
    expect(state.execute).not.toHaveBeenCalled();
    expect(state.login).not.toHaveBeenCalled();
    expect(state.continued).not.toHaveBeenCalled();
  });

  it('rechecks live visibility before assessment, credential mutation and continuation', async () => {
    const adapter = await state.deps.adapter('session', target);
    await expect(adapter.assess()).resolves.toMatchObject({ state: 'ready' });
    state.visible = false;
    await expect(adapter.assess()).rejects.toThrow('Plugin is unavailable');
    await expect(adapter.execute({ id: 'connect', kind: 'oauth_connect' }, undefined)).rejects.toThrow('Plugin is unavailable');
    await expect(state.deps.resume({ sessionId: 'session', target } as BotAuthorizationCard, () => {})).rejects.toThrow('Plugin is unavailable');
    expect(state.execute).not.toHaveBeenCalled();
    expect(state.continued).not.toHaveBeenCalled();
  });

  it('does not resume original work when a connection becomes incomplete again', async () => {
    await state.deps.adapter('session', target);
    state.assessment.mockReturnValue({ state: 'required', revision: 2, groups: [] });
    await expect(state.deps.resume({ sessionId: 'session', target } as BotAuthorizationCard, () => {})).rejects.toThrow('Plugin is not ready');
    expect(state.continued).not.toHaveBeenCalled();
  });

  it('permits dynamically discovered plugin actions and does not apply plugin policy to Host login', async () => {
    const adapter = await state.deps.adapter('session', target);
    await expect(adapter.execute({ id: 'connect', kind: 'oauth_connect' }, undefined)).resolves.toMatchObject({ ok: true });
    expect(state.execute).toHaveBeenCalledTimes(1);
    state.visible = false;
    await expect(state.deps.adapter('session', { kind: 'host', id: 'grok' })).resolves.toMatchObject({ identity: { id: 'grok' } });
  });

  describe('messaging platform connection (im-<channel>)', () => {
    const TOKEN = '123456789:AAFakeTelegramTokenForCardTests_x';
    const OWNER = '424242';
    const imTarget = { kind: 'host' as const, id: 'im-telegram' as const };
    const saved: string[] = [];
    let resumed: BotAuthorizationCard[] = [];
    beforeEach(() => {
      vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000003');
    });
    afterEach(() => vi.restoreAllMocks());
    const fill = async (service: ReturnType<typeof initializeBotAuthorizationHost>, key: string, value: string) => {
      const card = state.persistedCard!;
      const step = card.snapshot.steps.find(s => s.action?.id === `im-telegram:${key}`)!;
      expect(step.action?.kind).toBe('inline_form');
      const revision = card.snapshot.revision;
      expect(await service.submit(card.snapshot.requestId, { actionId: step.action!.id, expectedRevision: revision, value })).toBe(true);
      await vi.waitFor(() => expect(state.persistedCard!.snapshot.steps.some(s => s.phase === 'action_running')).toBe(false));
      await vi.waitFor(() => expect(state.persistedCard!.snapshot.revision).toBeGreaterThan(revision + 1));
    };
    const start = async () => {
      state.realService = true;
      saved.length = 0;
      resumed = [];
      state.addImConnection.mockReset().mockResolvedValue({});
      state.save.mockImplementation(async (_sessionId, message) => {
        saved.push(JSON.stringify(message));
        state.persistedCard = structuredClone(message.agentMeta.botAuthorization);
      });
      const service = initializeBotAuthorizationHost(async (card, validate) => {
        await validate();
        resumed.push(card);
      });
      const result = await service.request('session', imTarget);
      expect(result).toMatchObject({ ok: false, errorCode: 'SETUP_REQUIRED' });
      return service;
    };

    it('collects each field on the trusted card, adds the connection for the session teammate once, then resumes', async () => {
      const service = await start();
      try {
        expect(state.persistedCard!.snapshot.steps.map(s => [s.title, s.action?.kind])).toEqual([
          ['bots.channels.add.telegram.tokenLabel', 'inline_form'],
          ['bots.channels.add.telegram.ownerLabel', 'inline_form'],
        ]);
        await fill(service, 'token', ` ${TOKEN} `);
        expect(state.addImConnection).not.toHaveBeenCalled();
        expect(state.persistedCard!.snapshot.steps.find(s => s.title.endsWith('tokenLabel'))?.phase).toBe('satisfied');
        await fill(service, 'ownerUserId', OWNER);
        await vi.waitFor(() => expect(resumed).toHaveLength(1));
        expect(state.addImConnection).toHaveBeenCalledTimes(1);
        expect(state.addImConnection).toHaveBeenCalledWith({ botId: 'bot', channel: 'telegram', token: TOKEN, ownerUserId: OWNER });
        await vi.waitFor(() => expect(state.persistedCard!.snapshot.terminal).toBe(true));
        const { buildBotAuthorizationContinuation } = await import('../botAuthorizationService');
        const continuation = JSON.stringify(buildBotAuthorizationContinuation(resumed[0]!));
        for (const text of [...saved, continuation]) {
          expect(text).not.toContain(TOKEN.slice(10));
          expect(text).not.toContain(OWNER);
        }
      } finally {
        await service.dispose();
        state.save.mockReset();
      }
    });

    it('shows a rejected value or failed connection on the card and asks for the fields again', async () => {
      const service = await start();
      try {
        await fill(service, 'ownerUserId', '@not-numeric');
        expect(state.persistedCard!.snapshot.steps.find(s => s.action?.id === 'im-telegram:ownerUserId'))
          .toMatchObject({ phase: 'failed', errorCode: 'INLINE_INVALID' });
        state.addImConnection.mockRejectedValueOnce(
          createIpcError('PRECONDITION_FAILED', 'TOKEN_IN_USE: this Telegram bot is already connected on this computer'));
        await fill(service, 'token', TOKEN);
        await fill(service, 'ownerUserId', OWNER);
        expect(state.addImConnection).toHaveBeenCalledTimes(1);
        expect(state.persistedCard!.snapshot.steps.find(s => s.action?.id === 'im-telegram:ownerUserId'))
          .toMatchObject({ phase: 'failed', errorCode: 'AUTH_FAILED' });
        expect(resumed).toHaveLength(0);
        await fill(service, 'ownerUserId', OWNER);
        expect(state.addImConnection).toHaveBeenCalledTimes(1);
        expect(state.persistedCard!.snapshot.steps.find(s => s.action?.id === 'im-telegram:token')?.phase).toBe('pending');
        expect(saved.join('')).not.toContain(TOKEN.slice(10));
      } finally {
        await service.dispose();
        state.save.mockReset();
      }
    });
  });

  it('opens a first-party capability card for an ordinary local task and never exposes device codes', async () => {
    state.realService = true;
    state.feishuAuth = { state: 'missing', identity_alias: null, scopes: [], reason_code: 'SETUP_REQUIRED' };
    state.save.mockImplementation(async (_sessionId, message) => {
      state.persistedCard = structuredClone(message.agentMeta.botAuthorization);
    });
    const service = initializeBotAuthorizationHost(async (_card, validate) => {
      await validate();
      state.continued();
    }, undefined, fakeFeishuPort);
    try {
      await expect(service.request('session', hostCapabilityTarget)).resolves.toMatchObject({ ok: false, errorCode: 'SETUP_REQUIRED' });
      const card = state.persistedCard!;
      expect(card.target).toMatchObject(hostCapabilityTarget);
      expect(JSON.stringify(card)).not.toContain('device_code');
      expect(JSON.stringify(card)).not.toContain('token');
      const sender = { id: 1, isDestroyed: () => false, send: vi.fn() };
      expect(await service.resolve(card.snapshot.requestId, { kind: 'plugin_setup', action: 'run_action',
        actionId: card.snapshot.steps[0]!.action!.id, expectedRevision: card.snapshot.revision }, sender)).toBe(true);
      await vi.waitFor(() => expect(state.feishuConnect).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(state.continued).toHaveBeenCalledTimes(1));
      expect(JSON.stringify(state.persistedCard)).not.toContain('device_code');
    } finally {
      await service.dispose();
      state.save.mockReset();
    }
  });

  it('keeps plugin and Grok cards buddy-only while allowing only local interactive capability tasks', async () => {
    state.profileStatus = 'paused';
    initializeBotAuthorizationHost(async () => {}, undefined, fakeFeishuPort);
    await expect(state.deps.adapter('session', { kind: 'plugin', id: 'art' })).rejects.toThrow('buddy is unavailable');
    await expect(state.deps.adapter('session', { kind: 'host', id: 'grok' })).rejects.toThrow('buddy is unavailable');
    await expect(state.deps.adapter('session', hostCapabilityTarget)).resolves.toMatchObject({ identity: { id: 'feishu-local-cli' } });
    state.headless = true;
    await expect(state.deps.adapter('session', hostCapabilityTarget)).rejects.toThrow('buddy is unavailable');
    expect(state.feishuConnect).not.toHaveBeenCalled();
  });

  it('cancels a Feishu assessment during teardown without blocking the next account', async () => {
    state.realService = true;
    const started = Promise.withResolvers<void>();
    const port: FeishuLocalHostPort = fakeFeishuPort();
    const probeBinary = vi.fn<FeishuLocalHostPort['probeBinary']>().mockResolvedValue({
      installed: true, binary_source: 'fixed-path', version: '1.0.57', version_supported: true,
    });
    const readAuth = vi.fn<FeishuLocalHostPort['readAuth']>()
      .mockImplementationOnce(async (_operation, signal) => {
        started.resolve();
        if (!signal) throw new Error('Missing setup cancellation signal');
        return new Promise<Awaited<ReturnType<FeishuLocalHostPort['readAuth']>>>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }).mockResolvedValue({ ...feishuReadyAuth, state: 'ready' });
    port.probeBinary = probeBinary;
    port.readAuth = readAuth;
    const service = initializeBotAuthorizationHost(state.continued, undefined, () => port);
    try {
      const adapter = await state.deps.adapter('session', hostCapabilityTarget);
      const cancelled = expect(adapter.assess()).rejects.toMatchObject({ name: 'AbortError' });
      await started.promise;
      const signal = probeBinary.mock.calls[0]?.[1];

      expect(signal?.aborted).toBe(false);
      expect(readAuth.mock.calls[0]?.[1]).toBe(signal);
      await service.dispose();
      await cancelled;
      expect(signal?.aborted).toBe(true);

      const nextAdapter = await state.deps.adapter('session', hostCapabilityTarget);
      await expect(adapter.assess()).rejects.toMatchObject({ name: 'AbortError' });
      await expect(nextAdapter.assess()).resolves.toMatchObject({ state: 'ready' });
      expect(probeBinary).toHaveBeenCalledTimes(2);
      expect(probeBinary.mock.calls[1]?.[1]?.aborted).toBe(false);
      expect(readAuth.mock.calls[1]?.[1]).toBe(probeBinary.mock.calls[1]?.[1]);
    } finally {
      await service.dispose();
    }
  });

  it('cancels Feishu setup during teardown and renews the next setup signal', async () => {
    state.realService = true;
    const service = initializeBotAuthorizationHost(state.continued, undefined, fakeFeishuPort);
    const adapter = await state.deps.adapter('session', hostCapabilityTarget);
    await adapter.execute({ id: 'connect-feishu-local-cli', kind: 'oauth_connect' }, undefined);
    const input = state.feishuConnect.mock.calls[0]?.[0] as { signal?: AbortSignal } | undefined;
    const before = input?.signal?.aborted;
    await service.dispose();

    expect(before).toBe(false);
    expect(input?.signal?.aborted).toBe(true);
    const nextAdapter = await state.deps.adapter('session', hostCapabilityTarget);
    await nextAdapter.execute({ id: 'connect-feishu-local-cli', kind: 'oauth_connect' }, undefined);
    const nextInput = state.feishuConnect.mock.calls[1]?.[0] as { signal?: AbortSignal } | undefined;
    expect(nextInput?.signal?.aborted).toBe(false);
    await service.dispose();
    expect(nextInput?.signal?.aborted).toBe(true);
  });

  it('keeps reauthorize pending until the capability port completes a new login', async () => {
    initializeBotAuthorizationHost(async () => {}, undefined, fakeFeishuPort);
    const adapter = await state.deps.adapter('session', { ...hostCapabilityTarget, reauthorize: true });
    await expect(adapter.assess()).resolves.toMatchObject({ state: 'required' });
    adapter.subscribe(vi.fn());
    await expect(adapter.execute({ id: 'connect-feishu-local-cli', kind: 'oauth_connect' }, undefined)).resolves.toMatchObject({ ok: true });
    expect(state.feishuConnect).toHaveBeenCalledTimes(1);
    expect(state.emit).toHaveBeenCalledTimes(1);
    await expect(adapter.assess()).resolves.toMatchObject({ state: 'ready' });
  });
});
