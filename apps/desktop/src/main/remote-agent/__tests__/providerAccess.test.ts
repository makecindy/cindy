import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AgentEvent, AgentSessionHandle } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import { providerShareGuestPeer } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startRemoteAgentSession } from '../controller/startRemote';
import { createIpcError } from '../../../shared/ipc-errors';
import { OWNER_TOKEN_LIMIT_UNREADABLE } from '../../../shared/providerShareBudget';
import { createGuestProviderRouteBinder, guestProviderModelIds, resolveGuestProviderId, resolveSharedProviderId } from '../host/providerAccess';
import { createRemoteAgentHost, type HostedStartInput } from '../host/runHost';
import { captureGuestRequestUsage, checkGuestProviderModel, guestProviderModelAllowed, guestProviderRouteForToken, resetGuestProviderRoutesForTest } from '../../maker-host/guest-provider-route-store';

const RG = path.resolve(__dirname, '../../../../../ripgrep-bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'rg.exe' : 'rg');

const view = (id: string, models: string[]): ProviderView => ({
  id,
  name: id,
  agents: ['claude-code'],
  connected: true,
  models: { 'claude-code': models.map((model) => ({ id: model, name: model, efforts: [], defaultEffort: null })) },
  routing: { 'claude-code': {} },
}) as unknown as ProviderView;

describe('resolveSharedProviderId', () => {
  const views = [view('xd', ['opus']), view('spark', ['opus', 'sonnet'])];
  const sharedOnly = (allowed: string[]) => (providerId: string) => allowed.includes(providerId);

  it.each([{}, { runtimeAxes: { effort: null, fastMode: false } }])('isolates unreadable limits to providers offering the requested model with %j', (context) => {
    const allowed = (id: string) => {
      if (id === 'xd') throw createIpcError('PRECONDITION_FAILED', OWNER_TOKEN_LIMIT_UNREADABLE);
      return true;
    };
    expect(resolveSharedProviderId(views, allowed, 'claude-code', 'sonnet', null, context)).toBe('spark');
    expect(() => resolveSharedProviderId(views, allowed, 'claude-code', 'opus', 'xd', context)).toThrow(OWNER_TOKEN_LIMIT_UNREADABLE);
    expect(() => resolveSharedProviderId([views[0]!], allowed, 'claude-code', 'opus', null, context)).toThrow(OWNER_TOKEN_LIMIT_UNREADABLE);
    expect(() => resolveSharedProviderId(views, allowed, 'claude-code', 'opus', null, context)).toThrow(OWNER_TOKEN_LIMIT_UNREADABLE);
  });

  it.each([
    ['disconnected', { connected: false }],
    ['suspended', { suspended: true }],
    ['model disabled', { models: { 'claude-code': [{ id: 'opus', name: 'opus', disabled: true, efforts: [], defaultEffort: null }] } }],
    ['routing disabled', { routing: { 'claude-code': { disabled: true } } }],
  ])('ignores unreadable limits on ineligible %s providers during auto-selection', (_label, patch) => {
    const ineligible = { ...view('xd', ['opus']), ...patch } as unknown as ProviderView;
    const candidateViews = [ineligible, view('spark', ['opus', 'sonnet'])];
    const allowed = (id: string) => {
      if (id === 'xd') throw createIpcError('PRECONDITION_FAILED', OWNER_TOKEN_LIMIT_UNREADABLE);
      return true;
    };
    expect(resolveSharedProviderId(candidateViews, allowed, 'claude-code', 'opus', null)).toBe('spark');
    expect(resolveSharedProviderId(candidateViews, allowed, 'claude-code', 'opus', null, { runtimeAxes: { effort: null, fastMode: false } })).toBe('spark');
  });

  it.each([{}, { runtimeAxes: { effort: null, fastMode: false } }])('checks only the preferred provider for a shared model with %j', (context) => {
    const allowed = vi.fn((id: string) => {
      if (id === 'spark') throw createIpcError('PRECONDITION_FAILED', OWNER_TOKEN_LIMIT_UNREADABLE);
      return true;
    });
    expect(resolveSharedProviderId([...views].reverse(), allowed, 'claude-code', 'opus', null, context)).toBe('xd');
    expect(allowed.mock.calls).toEqual([['xd']]);
  });

  it('ignores an unreadable secondary provider when falling back to disabled models', () => {
    const disabled = views.map(provider => ({
      ...provider,
      models: { 'claude-code': [{ id: 'opus', name: 'opus', disabled: true, efforts: [], defaultEffort: null }] },
    })) as unknown as ProviderView[];
    const allowed = (id: string) => {
      if (id === 'spark') throw createIpcError('PRECONDITION_FAILED', OWNER_TOKEN_LIMIT_UNREADABLE);
      return true;
    };
    expect(resolveSharedProviderId(disabled, allowed, 'claude-code', 'opus', null)).toBe('xd');
  });

  it('still rejects unreadable fallback provider when no eligible provider can serve the model', () => {
    const disabledOpus = {
      ...view('xd', ['opus']),
      models: { 'claude-code': [{ id: 'opus', name: 'opus', disabled: true, efforts: [], defaultEffort: null }] },
    } as unknown as ProviderView;
    const allowed = (id: string) => {
      if (id === 'xd') throw createIpcError('PRECONDITION_FAILED', OWNER_TOKEN_LIMIT_UNREADABLE);
      return true;
    };
    expect(() => resolveSharedProviderId([disabledOpus], allowed, 'claude-code', 'opus', null)).toThrow(OWNER_TOKEN_LIMIT_UNREADABLE);
    expect(resolveSharedProviderId([disabledOpus], allowed, 'claude-code', 'opus', null, { runtimeAxes: { effort: null, fastMode: false } })).toBeNull();
  });

  it('only accepts an explicit source this computer opened for remote use', () => {
    expect(resolveSharedProviderId(views, sharedOnly(['spark']), 'claude-code', 'opus', 'spark')).toBe('spark');
    expect(resolveSharedProviderId(views, sharedOnly(['spark']), 'claude-code', 'opus', 'xd')).toBeNull();
    expect(resolveSharedProviderId(views, sharedOnly(['gone']), 'claude-code', 'opus', 'gone')).toBeNull();
  });

  it('picks the default only among opened providers when no source is given', () => {
    expect(resolveSharedProviderId(views, sharedOnly(['spark']), 'claude-code', 'opus', null)).toBe('spark');
    expect(resolveSharedProviderId(views, sharedOnly(['xd']), 'claude-code', 'sonnet', undefined)).toBeNull();
    expect(resolveSharedProviderId(views, sharedOnly([]), 'claude-code', 'opus', null)).toBeNull();
  });
});

describe('resolveGuestProviderId (shared-provider guests)', () => {
  const views = [view('xd', ['opus', 'haiku']), view('spark', ['opus', 'sonnet'])];
  const allowed = (providerId: string) => providerId === 'spark';

  it('pins the source to the shared provider, also when none is given', () => {
    expect(resolveGuestProviderId(views, 'spark', allowed, 'claude-code', 'sonnet', 'spark')).toBe('spark');
    expect(resolveGuestProviderId(views, 'spark', allowed, 'claude-code', 'sonnet', null)).toBe('spark');
    expect(resolveGuestProviderId(views, 'spark', allowed, 'claude-code', 'opus', undefined)).toBe('spark');
  });

  it('refuses a model the shared provider does not offer, even if another provider here does', () => {
    expect(resolveGuestProviderId(views, 'spark', allowed, 'claude-code', 'haiku', null)).toBeNull();
    expect(resolveGuestProviderId(views, 'spark', allowed, 'claude-code', 'haiku', 'spark')).toBeNull();
    expect(resolveGuestProviderId(views, 'spark', allowed, 'claude-code', '', null)).toBeNull();
    expect(resolveGuestProviderId(views, 'spark', allowed, 'codex', 'sonnet', null)).toBeNull();
  });

  it('refuses another provider, a withdrawn share and a closed provider', () => {
    expect(resolveGuestProviderId(views, 'spark', allowed, 'claude-code', 'opus', 'xd')).toBeNull();
    expect(resolveGuestProviderId(views, undefined, allowed, 'claude-code', 'opus', null)).toBeNull();
    expect(resolveGuestProviderId(views, 'spark', () => false, 'claude-code', 'opus', null)).toBeNull();
  });

  it('lists the shared provider\'s models for the agent', () => {
    expect(guestProviderModelIds(views, 'spark', 'claude-code')).toEqual(['opus', 'sonnet']);
    expect(guestProviderModelIds(views, 'spark', 'codex')).toEqual([]);
    expect(guestProviderModelIds(views, 'gone', 'claude-code')).toEqual([]);
  });
});

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ra-access-')));
});

afterEach(() => {
  resetGuestProviderRoutesForTest();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('guest proxy binding for direct shares and same-account group relays', () => {
  it('keeps the exact GPT route for Codex, Pi and Claude Code after a grouped grant', async () => {
    const rootId = 'gpt-6.1-sol';
    const bridgeId = 'chatgpt/gpt-6.1-sol';
    const grants = new Set([rootId, bridgeId]);
    const provider: ProviderView = {
      ...view('openai', [bridgeId]),
      auth: { method: 'oauth' },
      agents: ['codex', 'pi', 'claude-code'],
      models: {
        codex: [{ id: rootId, name: 'GPT-6.1-Sol', contextWindow: 200_000, efforts: [], defaultEffort: null }],
        pi: [{ id: bridgeId, name: 'GPT-6.1-Sol', contextWindow: 200_000, efforts: [], defaultEffort: null }],
        'claude-code': [{ id: bridgeId, name: 'GPT-6.1-Sol', contextWindow: 200_000, efforts: [], defaultEffort: null }],
      },
    };
    const binder = createGuestProviderRouteBinder({
      readProviders: async () => [provider],
      guestAccess: () => ({ providerId: 'openai', memberId: 'alice' }),
      ownerAllowed: () => true, providerAllowed: () => true,
      modelAccess: {
        allows: (_providerId, model) => grants.has(model),
        read: () => ({ models: [...grants], providerModels: [...grants] }),
      },
    });
    for (const kind of ['codex', 'pi', 'claude-code'] as const) {
      const id = kind === 'codex' ? rootId : bridgeId;
      const binding = await binder({ kind, hostSessionId: `gpt-${kind}`, sessionId: `gpt-task-${kind}`, providerId: 'openai',
        controller: providerShareGuestPeer('share', 'alice', 'phone'), isCurrent: () => true });
      expect(binding?.modelIds).toEqual([id]);
      expect(await binding?.allowsModel?.(id)).toBe(true);
      grants.delete(id);
      expect(await binding?.allowsModel?.(id)).toBe(false);
      grants.add(id);
      binding?.release();
    }
  });
  it.each([false, true])('keeps the native usage owner correct for delegated=%s', async delegated => {
    const provider = { ...view('openai', []), auth: { method: 'oauth', native: 'codex' },
      models: { codex: [{ id: 'gpt', name: 'gpt', efforts: [], defaultEffort: null }] } } as unknown as ProviderView;
    const record = vi.fn();
    const binder = createGuestProviderRouteBinder({
      readProviders: async () => [provider], recordRequestUsage: record,
      receiptMeteringAllowed: () => !delegated,
      guestAccess: () => ({ providerId: 'openai', memberId: 'alice' }),
      ownerAllowed: () => true, providerAllowed: () => true,
      modelAccess: { allows: () => true, read: () => ({ models: null, providerModels: null }) },
    });
    const route = await binder({ kind: 'codex', hostSessionId: 'metered-host', sessionId: 'metered-task',
      providerId: 'openai', controller: providerShareGuestPeer('share', 'alice', 'phone'), isCurrent: () => true });
    expect(route?.receiptMetering).toBe(!delegated);
    expect(typeof captureGuestRequestUsage('metered-host', 'gpt')).toBe(delegated ? 'undefined' : 'function');
    route?.release();
  });

  it('enforces a changed member budget on the next request and exempts same-account callers', async () => {
    let blocked = true;
    const checks: Array<string | undefined> = [];
    const binder = createGuestProviderRouteBinder({
      readProviders: async () => [view('spark', ['opus', 'sonnet'])],
      guestAccess: () => ({ providerId: 'spark', memberId: 'alice' }), ownerAllowed: () => true, providerAllowed: () => true,
      modelAccess: { allows: () => true, read: () => ({ models: null, providerModels: null, memberBudget: { enabled: true, rules: [{}] } }) },
      memberBudgetAllows: async (_provider, model, member) => { checks.push(member); return !member || !blocked || model === 'sonnet'; },
    });
    const guest = await binder({ kind: 'claude-code', hostSessionId: 'guest-budget', sessionId: 'guest-task', providerId: 'spark', controller: providerShareGuestPeer('share', 'alice', 'phone'), isCurrent: () => true });
    const owner = await binder({ kind: 'claude-code', hostSessionId: 'owner-budget', sessionId: 'owner-task', providerId: 'spark', controller: 'owner-device', isCurrent: () => true });
    expect(guest!.modelIds).toEqual(['opus', 'sonnet']);
    blocked = false;
    checks.length = 0;
    expect(await guest!.allowsModel!('opus')).toBe(true);
    blocked = true;
    expect(await guest!.allowsModel!('opus')).toBe(false);
    expect(await guest!.allowsModel!('sonnet')).toBe(true);
    expect(await owner!.allowsModel!('opus')).toBe(true);
    expect(checks).toEqual(['alice', 'alice', 'alice', undefined]);
  });

  it('propagates relay 30d token limit denials and treats memberTokenLimit as restricted', async () => {
    const binder = createGuestProviderRouteBinder({
      readProviders: async () => [view('spark', ['opus', 'sonnet'])],
      guestAccess: () => ({ providerId: 'spark', memberId: 'alice' }),
      ownerAllowed: () => true,
      providerAllowed: () => true,
      modelAccess: {
        allows: () => true,
        read: () => ({ models: null, providerModels: null, memberTokenLimit: { enabled: true } }),
      },
    });
    const guest = await binder({
      kind: 'claude-code',
      hostSessionId: 'guest-token-limit',
      sessionId: 'guest-task-limit',
      providerId: 'spark',
      controller: providerShareGuestPeer('share', 'alice', 'phone'),
      isCurrent: () => true,
      relayModelAccess: {
        models: ['opus', 'sonnet'],
        allows: async () => {
          throw new Error('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] limit reached');
        },
      },
    });
    expect(await guest!.allowsModel!('opus')).toBe(false);
    expect(guest!.modelDenial?.('opus')?.code).toBe('REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED');
    guest?.release();
  });

  it('pins each concurrent delegated task to its own local provider and model', async () => {
    const peer = providerShareGuestPeer('share-1', 'member-1', 'guest-device');
    const taskProviders = new Map([['task-spark', 'spark'], ['task-xd', 'xd']]);
    const binder = createGuestProviderRouteBinder({
      readProviders: async () => [view('spark', ['opus']), view('xd', ['haiku'])],
      guestAccess: (_controller, sessionId) => {
        const providerId = taskProviders.get(sessionId);
        return providerId ? { providerId, memberId: 'member-1' } : null;
      },
      ownerAllowed: () => true, providerAllowed: () => true,
      modelAllowed: (_controller, model, sessionId) =>
        (sessionId === 'task-spark' && model === 'opus') || (sessionId === 'task-xd' && model === 'haiku'),
      modelRestricted: () => true,
      modelAccess: { allows: () => true, read: () => ({ models: null, providerModels: null }) },
    });
    const base = { kind: 'claude-code' as const, controller: peer, isCurrent: () => true };
    const spark = await binder({ ...base, sessionId: 'task-spark', hostSessionId: 'host-spark', providerId: 'spark' });
    const xd = await binder({ ...base, sessionId: 'task-xd', hostSessionId: 'host-xd', providerId: 'xd' });
    expect(spark).not.toBeNull();
    expect(xd).not.toBeNull();
    expect(await spark!.allowsModel?.('opus')).toBe(true);
    expect(await spark!.allowsModel?.('haiku')).toBe(false);
    expect(await xd!.allowsModel?.('haiku')).toBe(true);
    expect(await xd!.allowsModel?.('opus')).toBe(false);
    expect(await binder({ ...base, sessionId: 'task-spark', hostSessionId: 'wrong-source', providerId: 'xd' }))
      .toBeNull();
    taskProviders.set('task-spark', 'xd');
    expect(await spark!.allowsModel?.('opus')).toBe(false);
    expect(await xd!.allowsModel?.('haiku')).toBe(true);
    spark!.release();
    xd!.release();
  });

  it('lists future switch models while the delegated task executes only its currently granted model', async () => {
    const peer = providerShareGuestPeer('share-1', 'member-1', 'guest-device');
    let grantedModel = 'opus';
    const binder = createGuestProviderRouteBinder({
      readProviders: async () => [view('spark', ['opus', 'sonnet'])],
      guestAccess: () => ({ providerId: 'spark', memberId: 'member-1' }),
      ownerAllowed: () => true, providerAllowed: () => true,
      modelAllowed: (_controller, model, sessionId) => sessionId === 'task-1' && model === grantedModel,
      modelRestricted: () => true,
      modelAccess: { allows: () => true, read: () => ({ models: ['opus', 'sonnet'], providerModels: ['opus', 'sonnet'] }) },
    });
    const binding = await binder({ kind: 'claude-code', hostSessionId: 'host-task-1', sessionId: 'task-1',
      providerId: 'spark', controller: peer, isCurrent: () => true });
    expect(binding?.modelIds).toEqual(['opus', 'sonnet']);
    expect(await binding?.allowsModel?.('opus')).toBe(true);
    expect(await binding?.allowsModel?.('sonnet')).toBe(false);
    grantedModel = 'sonnet';
    expect(await binding?.allowsModel?.('opus')).toBe(false);
    expect(await binding?.allowsModel?.('sonnet')).toBe(true);
    binding?.release();
  });
  it('tells a failed relay check apart from a refusal and a usage limit, then recovers', async () => {
    const binder = createGuestProviderRouteBinder({
      readProviders: async () => [view('spark', ['opus'])], ownerAllowed: () => false, providerAllowed: () => true,
      guestAccess: () => ({ providerId: 'spark', memberId: 'm' }),
      modelAccess: { allows: () => true, read: () => ({ models: null, providerModels: null }) },
    });
    let answer: () => Promise<boolean> = async () => true;
    await binder({ kind: 'claude-code', controller: providerShareGuestPeer('share', 'alice', 'phone'), providerId: 'spark',
      sessionId: 'remote', hostSessionId: 'relay-check', isCurrent: () => true,
      relayModelAccess: { models: ['opus'], allows: () => answer() } });
    const check = () => checkGuestProviderModel('spark', 'opus', 'relay-check');

    answer = () => Promise.reject(new Error('aborted'));
    expect(await check()).toBe('check-failed');
    expect(await guestProviderModelAllowed('spark', 'opus', 'relay-check')).toBe(false);
    answer = async () => false;
    expect(await check()).toBe('denied');
    answer = () => Promise.reject(new Error('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] limit'));
    expect(await check()).toBe('denied');
    answer = async () => true;
    expect(await check()).toBe('allowed');
  });

  it('rejects a failed grant query or one arriving after the task binding was released', async () => {
    let finish!: (allowed: boolean) => void;
    let unavailable = true;
    const binder = createGuestProviderRouteBinder({
      readProviders: async () => [view('spark', ['opus', 'sonnet'])],
      guestAccess: () => null, ownerAllowed: () => true, providerAllowed: () => true,
      modelAccess: { allows: () => true, read: () => ({ models: null, providerModels: null }) },
    });
    const binding = await binder({ kind: 'claude-code', hostSessionId: 'late', sessionId: 'source-late', providerId: 'spark', controller: 'owner', isCurrent: () => true,
      relayModelAccess: { models: ['opus'], allows: () => unavailable ? Promise.reject(new Error('link unavailable')) : new Promise(resolve => { finish = resolve; }) } });
    expect(binding!.modelIds).toEqual(['opus']);
    expect(await guestProviderModelAllowed('spark', 'opus', 'late')).toBe(false);
    unavailable = false;
    const request = guestProviderModelAllowed('spark', 'opus', 'late');
    binding!.release();
    finish(true);
    expect(await request).toBe(false);
  });
  it.each(['relay', 'share'])('binds a %s with its live model permissions and an authorized CLI catalog', async (kind) => {
    const controller = kind === 'relay' ? 'owner-device' : providerShareGuestPeer('share-1', 'member-1', 'guest-device');
    let active = true;
    let providerEnabled = true;
    const providerModels = new Set(['opus']);
    const memberModels = new Set(['opus']);
    const binder = createGuestProviderRouteBinder({
      readProviders: async () => [view('spark', ['opus', 'sonnet'])],
      guestAccess: () => kind === 'share' && active ? { providerId: 'spark', memberId: 'member-1' } : null,
      ownerAllowed: () => active,
      providerAllowed: () => providerEnabled,
      modelAccess: {
        allows: (_providerId, model, memberId) => providerModels.has(model) && (!memberId || memberModels.has(model)),
        read: (_providerId, memberId) => ({ models: [...(memberId ? memberModels : providerModels)], providerModels: [...providerModels] }),
      },
    });
    const input = { kind: 'claude-code' as const, hostSessionId: 'bound-guest', sessionId: 'source-guest', providerId: 'spark', controller, isCurrent: () => true };
    const binding = await binder(input);
    expect(binding).not.toBeNull();
    expect(binding!.modelIds).toEqual(['opus']);
    expect(guestProviderRouteForToken(binding!.routeToken)).toEqual({ sessionId: input.hostSessionId, providerId: 'spark' });
    const allows = (model: string) => guestProviderModelAllowed('spark', model, input.hostSessionId);
    expect(await allows('opus')).toBe(true);
    expect(await allows('sonnet')).toBe(false);
    providerModels.add('sonnet');
    expect(await allows('sonnet')).toBe(kind === 'relay');
    memberModels.add('sonnet');
    expect(await allows('sonnet')).toBe(true);
    providerEnabled = false;
    expect(await allows('opus')).toBe(false);
    providerEnabled = true;
    active = false;
    expect(await allows('opus')).toBe(false);
    expect(await binder(input)).toBeNull();
    binding!.release();
    expect(guestProviderRouteForToken(binding!.routeToken)).toBeNull();
  });
});

function recordingHandle(input: HostedStartInput, calls: { sends: number; models: unknown[][] }): AgentSessionHandle {
  let closed!: () => void;
  const untilClosed = new Promise<void>((resolve) => {
    closed = resolve;
  });
  return {
    id: 'sdk-1',
    agentKind: input.kind,
    model: input.options.model,
    async send() {
      calls.sends += 1;
    },
    async steer() {},
    async abort() {},
    async close() {
      closed();
    },
    async setModel(...args: unknown[]) {
      calls.models.push(args);
    },
    events: () => ({
      async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
        await untilClosed;
      },
    }),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver() {},
  } as unknown as AgentSessionHandle;
}

async function setup(allowed: Set<string>, guest?: { sharedProviderId: string }, modelAllowed: (id: string, model: string) => boolean = () => true) {
  const project = path.join(root, 'proj');
  fs.mkdirSync(project, { recursive: true });
  const inputs: HostedStartInput[] = [];
  const calls = { sends: 0, models: [] as unknown[][] };
  const binds: Array<{ hostSessionId: string; providerId: string }> = [];
  const releases = { count: 0 };
  const views = guest ? [view('xd', ['opus', 'haiku']), view('spark', ['opus', 'sonnet'])] : [view('xd', ['opus']), view('spark', ['opus'])];
  const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    isAgentAvailable: () => true,
    startHosted: async (input) => {
      inputs.push(input);
      return recordingHandle(input, calls);
    },
    isControllerAuthorized: () => true,
    ...(guest ? { controllerTrust: () => 'guest' as const } : {}),
    providerAccess: {
      resolve: async (kind, model, providerId) => guest
        ? resolveGuestProviderId(views, guest.sharedProviderId, (id) => allowed.has(id) && modelAllowed(id, model), kind, model, providerId)
        : resolveSharedProviderId(views, (id) => allowed.has(id) && modelAllowed(id, model), kind, model, providerId),
      isAllowed: (id, _controller, model) => allowed.has(id) && modelAllowed(id, model ?? ''),
    },
    ...(guest ? {
      bindGuestProviderRoute: async ({ hostSessionId, providerId }: { hostSessionId: string; providerId: string }) => {
        binds.push({ hostSessionId, providerId });
        return { routeToken: 'route-token', modelIds: ['opus', 'sonnet'], release: () => { releases.count += 1; } };
      },
    } : {}),
    captureOwner: () => 'owner',
    isOwnerCurrent: () => true,
    runsRoot: path.join(root, 'host'),
  });
  const start = (providerId: string | null, model = 'opus') => startRemoteAgentSession('claude-code', {
    sessionId: `task-${randomUUID()}`,
    workingDir: project,
    model,
    providerId,
    permissionMode: 'default',
  }, {
    invoke: async (args) => JSON.parse(JSON.stringify(await host.handle('controller-1', JSON.parse(JSON.stringify(args[0]))) ?? null)),
    rgPath: RG,
    prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
    collectProjectFiles: async () => [],
    isGitRepo: async () => false,
    newId: randomUUID,
  });
  return { host, inputs, calls, binds, releases, start };
}

describe('remote agent provider access on the computer running the agent', () => {
  it('refuses to start on a provider that is not opened for remote use', async () => {
    const { host, inputs, start } = await setup(new Set(['spark']));
    await expect(start('xd')).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
    expect(inputs).toHaveLength(0);
    host.dispose();
  });

  it('starts with the opened provider made explicit, even when the other computer sent none', async () => {
    const { host, inputs, start } = await setup(new Set(['spark']));
    const handle = await start(null);
    expect(inputs[0]?.options.providerId).toBe('spark');
    await handle.close({ reason: 'navigation' });
    host.dispose();
  });

  it('checks a source switch and stops new turns once the provider is closed again', async () => {
    const allowed = new Set(['spark']);
    const { host, calls, start } = await setup(allowed);
    const handle = await start('spark');
    await expect(handle.setModel!('opus', { providerId: 'xd' })).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
    await handle.setModel!('opus', { providerId: null });
    expect(calls.models.at(-1)?.[1]).toMatchObject({ providerId: 'spark' });

    await handle.send({ content: [{ type: 'text', text: 'hi' }] } as never);
    expect(calls.sends).toBe(1);
    allowed.delete('spark');
    await expect(handle.send({ content: [{ type: 'text', text: 'again' }] } as never)).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
    expect(calls.sends).toBe(1);
    await handle.close({ reason: 'navigation' });
    host.dispose();
  });

  it('leaves a same-account model-only switch untouched', async () => {
    const { host, calls, start } = await setup(new Set(['spark']));
    const handle = await start('spark');
    await handle.setModel!('opus');
    expect(calls.models.at(-1)).toEqual(['opus', null]);
    await handle.close({ reason: 'navigation' });
    host.dispose();
  });
});

describe('shared-provider guest models on the computer running the agent', () => {
  const guest = { sharedProviderId: 'spark' };

  it('refuses to start a guest on a model the shared provider does not offer', async () => {
    const { host, inputs, binds, start } = await setup(new Set(['spark', 'xd']), guest);
    await expect(start(null, 'haiku')).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
    await expect(start('xd', 'opus')).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
    expect(inputs).toHaveLength(0);
    expect(binds).toHaveLength(0);
    host.dispose();
  });

  it('binds the guest to the shared provider and checks every model switch', async () => {
    const { host, inputs, calls, binds, releases, start } = await setup(new Set(['spark', 'xd']), guest);
    const handle = await start(null, 'opus');
    expect(inputs[0]?.options.providerId).toBe('spark');
    expect(inputs[0]?.guestProvider).toEqual({ providerId: 'spark', modelIds: ['opus', 'sonnet'], routeToken: 'route-token' });
    expect(binds).toEqual([{ hostSessionId: inputs[0]!.hostSessionId, providerId: 'spark' }]);

    await expect(handle.setModel!('haiku')).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
    await expect(handle.setModel!('opus', { providerId: 'xd' })).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
    await handle.setModel!('sonnet');
    expect(calls.models).toEqual([['sonnet', { providerId: 'spark' }]]);

    await handle.close({ reason: 'navigation' });
    await vi.waitFor(() => expect(releases.count).toBe(1));
    host.dispose();
  });
});

describe.each([false, true])('remote model access, shared guest=%s', (guest) => {
  it('blocks a model on start, a model-only switch, and sends after access is revoked', async () => {
    const models = new Set(['opus']);
    const { host, calls, inputs, start } = await setup(new Set(['spark']), guest ? { sharedProviderId: 'spark' } : undefined, (_id, model) => models.has(model));
    try {
      await expect(start('spark', 'sonnet')).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
      expect(inputs).toHaveLength(0);
      const handle = await start('spark', 'opus');
      await expect(handle.setModel!('sonnet')).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
      expect(calls.models).toHaveLength(0);
      await handle.send({ content: [{ type: 'text', text: 'allowed' }] } as never);
      models.clear();
      await expect(handle.send({ content: [{ type: 'text', text: 'blocked' }] } as never)).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
      await expect(handle.steer!({ content: [{ type: 'text', text: 'blocked' }] } as never)).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
      expect(calls.sends).toBe(1);
      await handle.close({ reason: 'navigation' });
    } finally { host.dispose(); }
  });
});

describe('resolveSharedProviderId quota-aware selection', () => {
  const quotaError = (id: string) =>
    Object.assign(new Error(`[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] ${id}`), {
      code: 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED',
    });

  it.each([false, true])('skips exhausted unrelated and fallback providers during unpinned selection (runtimeAxes=%s)', (withAxes) => {
    const views = [view('exhausted-other', ['haiku']), view('exhausted-opus', ['opus']), view('healthy-opus', ['opus'])];
    const exhausted = new Set(['exhausted-other', 'exhausted-opus']);
    const assertQuota = vi.fn((id: string) => {
      if (exhausted.has(id)) throw quotaError(id);
    });
    const baseContext = {
      ...(withAxes ? { runtimeAxes: { effort: null, fastMode: false } } : {}),
      quotaAllows: (id: string) => !exhausted.has(id),
      assertQuota,
    };

    expect(resolveSharedProviderId(views, () => true, 'claude-code', 'opus', null, baseContext)).toBe('healthy-opus');
    expect(assertQuota).not.toHaveBeenCalled();

    expect(resolveSharedProviderId(views, () => true, 'claude-code', 'sonnet', null, baseContext)).toBeNull();
    expect(assertQuota).not.toHaveBeenCalled();

    expect(() => resolveSharedProviderId(views, () => true, 'claude-code', 'haiku', null, baseContext))
      .toThrow('REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED');
    expect(assertQuota).toHaveBeenCalledExactlyOnceWith('exhausted-other');

    assertQuota.mockClear();
    expect(() => resolveSharedProviderId(views, () => true, 'claude-code', 'opus', 'exhausted-opus', baseContext))
      .toThrow('REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED');
    expect(assertQuota).toHaveBeenCalledExactlyOnceWith('exhausted-opus');

    assertQuota.mockClear();
    expect(resolveSharedProviderId(views, () => true, 'claude-code', 'opus', 'missing-provider', baseContext)).toBeNull();
    expect(assertQuota).not.toHaveBeenCalled();
  });

  it('reports quota denial instead of falling back to a disabled model copy on another provider', () => {
    const disabledCopy = (id: string) => ({
      ...view(id, []),
      models: {
        'claude-code': [{ id: 'opus', name: 'opus', efforts: [], defaultEffort: null, disabled: true }],
      },
    }) as unknown as ProviderView;
    const views = [view('exhausted-opus', ['opus']), disabledCopy('disabled-opus')];
    const assertQuota = vi.fn((id: string) => {
      if (id === 'exhausted-opus') throw quotaError(id);
    });
    expect(() => resolveSharedProviderId(views, () => true, 'claude-code', 'opus', null, {
      quotaAllows: (id) => id !== 'exhausted-opus',
      assertQuota,
    })).toThrow('REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED');
    expect(assertQuota).toHaveBeenCalledExactlyOnceWith('exhausted-opus');

    assertQuota.mockClear();
    const disabledOnly = [disabledCopy('exhausted-opus'), disabledCopy('healthy-disabled')];
    expect(() => resolveSharedProviderId(disabledOnly, () => true, 'claude-code', 'opus', null, {
      quotaAllows: (id) => id !== 'exhausted-opus',
      assertQuota,
    })).toThrow('REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED');
    expect(assertQuota).toHaveBeenCalledExactlyOnceWith('exhausted-opus');
  });

  it('still fails closed when the preferred provider has an unreadable owner limit', () => {
    const views = [view('broken-opus', ['opus']), view('healthy-opus', ['opus'])];
    const quotaAllows = (id: string) => {
      if (id === 'broken-opus') throw createIpcError('PRECONDITION_FAILED', OWNER_TOKEN_LIMIT_UNREADABLE);
      return true;
    };
    expect(() => resolveSharedProviderId(views, () => true, 'claude-code', 'opus', null, {
      quotaAllows,
      assertQuota: () => {},
    })).toThrow(OWNER_TOKEN_LIMIT_UNREADABLE);
  });

  it('does not invoke isAllowed for an explicit provider absent from views', () => {
    const isAllowed = vi.fn(() => {
      throw createIpcError('PRECONDITION_FAILED', OWNER_TOKEN_LIMIT_UNREADABLE);
    });
    expect(resolveSharedProviderId([view('spark', ['opus'])], isAllowed, 'claude-code', 'opus', 'missing-provider')).toBeNull();
    expect(isAllowed).not.toHaveBeenCalled();
  });

  it('skips runtime-incompatible fallback providers to find a compatible provider with quota', () => {
    const withFast = (id: string, supportsFastMode = false) => ({
      ...view(id, []),
      models: {
        'claude-code': [{ id: 'opus', name: 'opus', efforts: [], defaultEffort: null, supportsFastMode }],
      },
    }) as unknown as ProviderView;
    const views = [withFast('exhausted-fast', true), withFast('healthy-no-fast'), withFast('healthy-fast', true)];
    const assertQuota = vi.fn((id: string) => {
      if (id === 'exhausted-fast') throw quotaError(id);
    });
    expect(resolveSharedProviderId(views, () => true, 'claude-code', 'opus', null, {
      runtimeAxes: { effort: null, fastMode: true },
      quotaAllows: (id) => id !== 'exhausted-fast',
      assertQuota,
    })).toBe('healthy-fast');
    expect(assertQuota).not.toHaveBeenCalled();

    expect(() => resolveSharedProviderId(views.slice(0, 2), () => true, 'claude-code', 'opus', null, {
      runtimeAxes: { effort: null, fastMode: true },
      quotaAllows: (id) => id !== 'exhausted-fast',
      assertQuota,
    })).toThrow('REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED');
    expect(assertQuota).toHaveBeenCalledExactlyOnceWith('exhausted-fast');

    expect(() => resolveSharedProviderId([withFast('healthy-no-fast')], () => true, 'claude-code', 'opus', null, {
      runtimeAxes: { effort: null, fastMode: true },
      quotaAllows: () => true,
      assertQuota,
    })).toThrow('Fast setting');
  });
});
