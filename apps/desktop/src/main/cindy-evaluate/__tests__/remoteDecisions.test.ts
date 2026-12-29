import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_AGENT_CHANNEL, providerShareGuestPeer, type InvokeResultPayload, type ProviderShareReceived } from '@cindy/device-link';
import { remoteProviderDisableKey } from '@cindy/model-providers';
import { createRemoteAgentHost } from '../../remote-agent/host/runHost.js';
import { OPENAI_DECISION_EXECUTION, SIMULATED_DECISION_EXECUTION } from '../decisionModelExecution.js';
import type { OwnDecisionModel } from '../ownModels.js';

const mocks = vi.hoisted(() => ({
  own: [] as Array<Omit<OwnDecisionModel, 'execution_mode' | 'capabilities'> & Partial<Pick<OwnDecisionModel, 'execution_mode' | 'capabilities'>>>,
  utility: vi.fn(),
  fetch: vi.fn(),
  acquire: vi.fn(),
  legacyBelowReserve: vi.fn(async () => undefined as boolean | undefined),
  hostedReserve: vi.fn(() => undefined as number | undefined),
}));

vi.mock('../ownModels.js', () => ({
  readOwnDecisionRouteHeaders: () => undefined,
  listOwnDecisionModels: (filters: { providerId?: string; isAllowed?(provider: string, model: string): boolean } = {}) => mocks.own
    .filter(item => (!filters.providerId || item.provider_id === filters.providerId) && (filters.isAllowed?.(item.provider_id, item.id) ?? true))
    .map(item => ({ ...SIMULATED_DECISION_EXECUTION, ...item })),
  resolveOwnDecisionModel: (model: string, providerId: string) => {
    const item = mocks.own.find(candidate => candidate.provider_id === providerId && candidate.id === model);
    return item && { ...SIMULATED_DECISION_EXECUTION, ...item };
  },
}));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({ requestUtilityText: mocks.utility }));
vi.mock('../../maker-host/index.js', () => ({ getMaker: () => ({}) }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: mocks.fetch }));
vi.mock('../../maker-host/anthropic-responses-bridge-host.js', () => ({ getChatgptBridgeAuthForDispatch: vi.fn() }));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  acquireSubscriptionAccount: mocks.acquire,
  readLegacySubscriptionBelowReserve: mocks.legacyBelowReserve,
}));
vi.mock('../../device-link/providerShareReserveRuntime.js', () => ({
  resolveDesktopHostedReservePercent: mocks.hostedReserve,
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({ readCustomProviderKey: () => 'fixture-api-key' }));

import { createRemoteDecisionJobs } from '../remoteDecisionJobs.js';
import { listHostedDecisionModels, runHostedDecision } from '../remoteDecisionHost.js';
import { callRemoteDecisions, configureRemoteDecisionsAccess, listRemoteDecisionModels } from '../remoteDecisions.js';

const share: ProviderShareReceived = {
  shareId: 'share-alpha',
  memberId: 'member-1',
  providerId: 'openai-host',
  providerLabel: 'Team OpenAI',
  hostDeviceId: 'host-dev',
  deviceName: 'Alice Mac',
  hostOnline: true,
  hostCapable: true,
  status: 'active',
  owner: { displayName: 'Alice', avatarUrl: null, region: 'cn' },
};

const questions = {
  kind: { type: 'choice', instructions: 'Pick category', criteria: { task: 'Task', chat: 'Chat' } },
};

const capsBase = { version: 1, maxRuns: 8, uploadChunkBytes: 1024, maxPayloadBytes: 8192 };

beforeEach(() => {
  mocks.own = [];
  mocks.utility.mockReset();
  mocks.fetch.mockReset();
  configureRemoteDecisionsAccess(undefined);
});

afterEach(() => {
  configureRemoteDecisionsAccess(undefined);
});

describe('remoteDecisions listing and dispatch', () => {
  it('lists same-account and shared remote decision models, skipping legacy peers and disabled remote providers', async () => {
    const invoke = vi.fn(async (deviceId: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      const req = args[0] as { op: string; action?: string };
      if (deviceId === 'dev-legacy') return { ok: true, result: capsBase };
      if (req.op === 'caps') return { ok: true, result: { ...capsBase, decisions: true } };
      if (deviceId === 'dev-mac') {
        return {
          ok: true,
          result: {
            models: [
              { id: 'gpt-6-luna', providerId: 'openai', name: 'GPT-6 Luna · OpenAI', modelName: 'GPT-6 Luna', subscription: true },
              { id: 'disabled-m', providerId: 'byok-off', name: 'Off · Disabled', modelName: 'Off', subscription: false },
            ],
          },
        };
      }
      if (deviceId === 'share:share-alpha') {
        return {
          ok: true,
          result: {
            models: [
              { id: 'gpt-6-sol', providerId: 'openai-host', name: 'Secret Host Label', modelName: 'GPT-6 Sol', subscription: true },
            ],
          },
        };
      }
      return { ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } };
    });
    configureRemoteDecisionsAccess({
      captureOwner: () => () => true,
      listLocations: async () => [
        { agentDeviceId: 'dev-mac', name: 'XDMacS' },
        { agentDeviceId: 'dev-legacy', name: 'OldLaptop' },
        { agentDeviceId: 'share:share-alpha', name: 'Team OpenAI · Alice' },
      ],
      findReceivedShare: id => (id === 'share-alpha' ? share : null),
      readDisableOverrides: () => ({
        disabledModels: {},
        disabledProviders: { [remoteProviderDisableKey('dev-mac', 'byok-off')]: true },
      }),
      invoke,
    });

    const models = await listRemoteDecisionModels();
    expect(models).toEqual([
      {
        id: 'gpt-6-luna',
        provider_id: 'openai',
        agent_device_id: 'dev-mac',
        device_name: 'XDMacS',
        name: 'GPT-6 Luna · OpenAI',
        source: 'remote',
        subscription: true,
        shared: false,
        ...SIMULATED_DECISION_EXECUTION,
      },
      {
        id: 'gpt-6-sol',
        provider_id: 'openai-host',
        agent_device_id: 'share:share-alpha',
        device_name: 'Team OpenAI · Alice',
        name: 'GPT-6 Sol · Team OpenAI',
        source: 'remote',
        subscription: true,
        shared: true,
        ...SIMULATED_DECISION_EXECUTION,
      },
    ]);
  });

  it('rejects unsupported peers, disabled remote providers, and invalid payloads before sending start', async () => {
    const invoke = vi.fn(async (deviceId: string): Promise<InvokeResultPayload> => ({
      ok: true,
      result: deviceId === 'dev-old' ? capsBase : { ...capsBase, decisions: true },
    }));
    configureRemoteDecisionsAccess({
      captureOwner: () => () => true,
      listLocations: async () => [],
      findReceivedShare: () => null,
      readDisableOverrides: () => ({
        disabledModels: {},
        disabledProviders: { [remoteProviderDisableKey('dev-disabled', 'openai')]: true },
      }),
      invoke,
    });

    await expect(callRemoteDecisions({
      agentDeviceId: 'dev-old', providerId: 'openai', modelId: 'gpt-6-luna',
      questions: { b: { type: 'box', instructions: 'Find' } }, state: 'text', assertCurrent: () => {},
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(invoke).not.toHaveBeenCalled();

    expect(await callRemoteDecisions({
      agentDeviceId: 'dev-disabled', providerId: 'openai', modelId: 'gpt-6-luna',
      questions, state: 'text', assertCurrent: () => {},
    })).toMatchObject({ ok: false, errorCode: 'MODEL_NOT_AUTHORIZED', outcomeKnown: true });
    expect(invoke).not.toHaveBeenCalled();

    expect(await callRemoteDecisions({
      agentDeviceId: 'share:share-missing', providerId: 'openai', modelId: 'gpt-6-luna',
      questions, state: 'text', assertCurrent: () => {},
    })).toMatchObject({ ok: false, errorCode: 'MODEL_NOT_AUTHORIZED', outcomeKnown: true });
    expect(invoke).not.toHaveBeenCalled();

    expect(await callRemoteDecisions({
      agentDeviceId: 'dev-old', providerId: 'openai', modelId: 'gpt-6-luna',
      questions, state: 'text', assertCurrent: () => {},
    })).toMatchObject({ ok: false, errorCode: 'MODEL_NOT_AUTHORIZED', outcomeKnown: true });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('dev-old', REMOTE_AGENT_CHANNEL, [{ op: 'caps' }], expect.anything());
  });

  it('reports SUBMISSION_OUTCOME_UNKNOWN when read fails after start was accepted', async () => {
    let calls = 0;
    const invoke = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]): Promise<InvokeResultPayload> => {
      const req = args[0] as { op: string; action?: string };
      if (req.op === 'caps') return { ok: true, result: { ...capsBase, decisions: true } };
      if (req.action === 'start') return { ok: true, result: { accepted: true } };
      if (req.action === 'read') {
        calls++;
        return { ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'timed out' } };
      }
      return { ok: true, result: {} };
    });
    configureRemoteDecisionsAccess({
      captureOwner: () => () => true,
      listLocations: async () => [],
      findReceivedShare: () => null,
      readDisableOverrides: () => ({ disabledModels: {}, disabledProviders: {} }),
      invoke,
    });

    const result = await callRemoteDecisions({
      agentDeviceId: 'dev-mac', providerId: 'openai', modelId: 'gpt-6-luna',
      questions, state: 'Please review PR #1', assertCurrent: () => {},
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'SUBMISSION_OUTCOME_UNKNOWN', retryable: false, outcomeKnown: false });
    expect(calls).toBe(1);
  });
});

describe('remoteDecisionJobs lifecycle', () => {
  it('enforces idempotency, concurrency limits, authorization on read, and release cancellation', async () => {
    const jobs = createRemoteDecisionJobs();
    let allowed = true;
    const assertAllowed = () => { if (!allowed) throw new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] denied'); };
    let resolveRun!: (v: { ok: true; model: string; providerId: string; answers: Record<string, unknown> }) => void;
    let aborted = false;
    const run = vi.fn((signal: AbortSignal) => new Promise<{ ok: true; model: string; providerId: string; answers: Record<string, unknown> }>(resolve => {
      signal.addEventListener('abort', () => { aborted = true; });
      resolveRun = resolve;
    }));
    let secondAborted = false;
    const secondRun = vi.fn((signal: AbortSignal) => new Promise<{ ok: true; model: string; providerId: string; answers: Record<string, unknown> }>(() => {
      signal.addEventListener('abort', () => { secondAborted = true; });
    }));
    try {
      jobs.start('peer-1', '0f9c4a2e-6d1b-4c3a-9e8f-1a2b3c4d5e6f', assertAllowed, run);
      jobs.start('peer-1', '0f9c4a2e-6d1b-4c3a-9e8f-1a2b3c4d5e6f', assertAllowed, run);
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(jobs.read('peer-1', '0f9c4a2e-6d1b-4c3a-9e8f-1a2b3c4d5e6f')).toEqual({ state: 'pending' });
      jobs.start('peer-1', '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d', assertAllowed, secondRun);
      await vi.waitFor(() => expect(secondRun).toHaveBeenCalledTimes(1));
      expect(() => jobs.start('peer-1', '2b3c4d5e-6f7a-4b2c-9d3e-4f5a6b7c8d9e', assertAllowed, () => new Promise(() => {})))
        .toThrow('REMOTE_AGENT_BUSY');
      resolveRun({ ok: true, model: 'gpt-6-luna', providerId: 'openai', answers: { kind: { type: 'choice', choice: 'task', confidence: 0.9, probabilities: { task: 0.9, chat: 0.1 } } } });
      await vi.waitFor(() => expect(jobs.read('peer-1', '0f9c4a2e-6d1b-4c3a-9e8f-1a2b3c4d5e6f')).toMatchObject({ state: 'complete' }));
      allowed = false;
      expect(() => jobs.read('peer-1', '0f9c4a2e-6d1b-4c3a-9e8f-1a2b3c4d5e6f')).toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
      jobs.release('peer-1', '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d');
      expect(secondAborted).toBe(true);
      expect(aborted).toBe(false);
    } finally {
      jobs.dispose();
    }
  });

  it('isolates jobs with the same controller and requestId across different relays and scopes usage receipts to relayed jobs', async () => {
    const jobs = createRemoteDecisionJobs();
    const sharedId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const relayA = 'a'.repeat(32);
    const relayB = 'b'.repeat(32);
    let resolveA!: (v: { ok: true; model: string; providerId: string; answers: Record<string, unknown> }) => void;
    let resolveB!: (v: { ok: true; model: string; providerId: string; answers: Record<string, unknown> }) => void;
    let abortedA = false;
    let abortedB = false;
    try {
      jobs.start('group-host', sharedId, () => {}, (signal, reportUsage) => new Promise(resolve => {
        signal.addEventListener('abort', () => { abortedA = true; });
        reportUsage({
          kind: 'codex',
          samples: [{ model: 'gpt-6-luna', turns: 1, inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
        });
        resolveA = resolve;
      }), relayA);
      jobs.start('group-host', sharedId, () => {}, (signal, reportUsage) => new Promise(resolve => {
        signal.addEventListener('abort', () => { abortedB = true; });
        reportUsage({
          kind: 'codex',
          samples: [{ model: 'gpt-6-luna', turns: 1, inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
        });
        resolveB = resolve;
      }), relayB);
      jobs.start('group-host', sharedId, () => {}, async (_signal, reportUsage) => {
        reportUsage({
          kind: 'codex',
          samples: [{ model: 'gpt-6-luna', turns: 1, inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
        });
        return { ok: true, model: 'gpt-6-luna', providerId: 'openai', answers: { kind: { choice: 'direct' } } };
      });
      await vi.waitFor(() => {
        expect(resolveA).toBeTypeOf('function');
        expect(resolveB).toBeTypeOf('function');
        expect(jobs.read('group-host', sharedId)).toMatchObject({ state: 'complete' });
      });

      expect(jobs.read('group-host', sharedId)).not.toHaveProperty('usage');
      expect(jobs.release('group-host', sharedId, relayB)).toEqual({
        kind: 'codex',
        samples: [{ model: 'gpt-6-luna', turns: 1, inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
      });
      expect(abortedB).toBe(true);
      expect(abortedA).toBe(false);
      expect(jobs.read('group-host', sharedId, relayA)).toEqual({ state: 'pending' });

      resolveA({ ok: true, model: 'gpt-6-luna', providerId: 'openai', answers: { kind: { choice: 'guest-a' } } });
      await vi.waitFor(() => expect(jobs.read('group-host', sharedId, relayA)).toEqual({
        state: 'complete',
        model: 'gpt-6-luna',
        providerId: 'openai',
        answers: { kind: { choice: 'guest-a' } },
        usage: {
          kind: 'codex',
          samples: [{ model: 'gpt-6-luna', turns: 1, inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
        },
      }));
    } finally {
      jobs.dispose();
    }
  });
});

describe('end-to-end client to remote agent host decisions', () => {
  let runsRoot = '';

  beforeEach(async () => {
    runsRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-decisions-'));
  });

  afterEach(async () => {
    if (runsRoot) await fsp.rm(runsRoot, { recursive: true, force: true });
  });

  it('lists and executes decisions end-to-end across RemoteAgentHost for same-account and shared peers', async () => {
    mocks.own = [
      { id: 'gpt-6-luna', provider_id: 'openai-host', name: 'GPT-6 Luna · Secret Internal Name', modelName: 'GPT-6 Luna', source: 'own', subscription: true, agentKind: 'codex' },
      { id: 'private-only', provider_id: 'private-local', name: 'Private · Local', modelName: 'Private', source: 'own', subscription: false, agentKind: 'pi' },
    ];
    mocks.utility.mockImplementation(async (_maker: unknown, _prompt: string, opts: { validateResponse(text: string): boolean }) => {
      const reply = '{"kind":{"task":9,"chat":1}}';
      expect(opts.validateResponse(reply)).toBe(true);
      return { ok: true, text: reply, providerId: 'openai-host', model: 'gpt-6-luna', transport: 'codex-responses' };
    });

    const guestPeer = providerShareGuestPeer('share-alpha', 'member-1', 'guest-dev');
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async () => { throw new Error('unused'); },
      isControllerAuthorized: () => true,
      controllerTrust: controller => (controller === guestPeer ? 'guest' : 'owner'),
      providerAccess: {
        resolve: async () => 'openai-host',
        isAllowed: (providerId) => providerId === 'openai-host',
      },
      decisions: {
        list: (_controller, isGuest, isAllowed) => listHostedDecisionModels({
          isGuest,
          guestProviderId: isGuest ? 'openai-host' : undefined,
          isAllowed,
        }),
        run: (request, assertAllowed, signal) => runHostedDecision({ ...request, assertAllowed, signal }),
      },
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });

    try {
      configureRemoteDecisionsAccess({
        captureOwner: () => () => true,
        listLocations: async () => [
          { agentDeviceId: 'dev-mac', name: 'XDMacS' },
          { agentDeviceId: 'share:share-alpha', name: 'Team OpenAI · Alice' },
        ],
        findReceivedShare: id => (id === 'share-alpha' ? share : null),
        readDisableOverrides: () => ({ disabledModels: {}, disabledProviders: {} }),
        invoke: async (deviceId, _channel, args) => {
          const controller = deviceId === 'share:share-alpha' ? guestPeer : 'dev-controller';
          try {
            const result = await host.handle(controller, args[0]);
            return { ok: true, result };
          } catch (error) {
            return { ok: false, error: { code: 'IPC_ERROR', message: error instanceof Error ? error.message : String(error) } };
          }
        },
      });

      const listed = await listRemoteDecisionModels();
      expect(listed).toEqual([
        {
          id: 'gpt-6-luna',
          provider_id: 'openai-host',
          agent_device_id: 'dev-mac',
          device_name: 'XDMacS',
          name: 'GPT-6 Luna · Secret Internal Name',
          source: 'remote',
          subscription: true,
          shared: false,
          ...SIMULATED_DECISION_EXECUTION,
        },
        {
          id: 'gpt-6-luna',
          provider_id: 'openai-host',
          agent_device_id: 'share:share-alpha',
          device_name: 'Team OpenAI · Alice',
          name: 'GPT-6 Luna · Team OpenAI',
          source: 'remote',
          subscription: true,
          shared: true,
          ...SIMULATED_DECISION_EXECUTION,
        },
      ]);

      const ownerReply = await callRemoteDecisions({
        agentDeviceId: 'dev-mac',
        providerId: 'openai-host',
        modelId: 'gpt-6-luna',
        questions,
        state: 'Please review PR #42',
        assertCurrent: () => {},
      });
      expect(ownerReply).toEqual({
        ok: true,
        model: 'gpt-6-luna',
        provider_id: 'openai-host',
        agent_device_id: 'dev-mac',
        source: 'remote',
        answers: {
          kind: { type: 'choice', choice: 'task', confidence: 0.9, probabilities: { task: 0.9, chat: 0.1 } },
        },
        usage: null,
        estimated_cost: null,
      });

      const sharedReply = await callRemoteDecisions({
        agentDeviceId: 'share:share-alpha',
        providerId: 'openai-host',
        modelId: 'gpt-6-luna',
        questions,
        state: 'Please review PR #42',
        assertCurrent: () => {},
      });
      expect(sharedReply).toMatchObject({
        ok: true,
        model: 'gpt-6-luna',
        provider_id: 'openai-host',
        agent_device_id: 'share:share-alpha',
        source: 'remote',
        answers: { kind: { choice: 'task', confidence: 0.9 } },
      });
    } finally {
      await host.dispose();
    }
  });

  it('runs an image and more than 40 native questions through a shared host and reports native usage', async () => {
    const model = { id: 'gpt-6-luna', provider_id: 'openai-host', name: 'GPT-6 Luna', source: 'own', subscription: false,
      agentKind: 'codex', nativeAuth: 'api_key', ...OPENAI_DECISION_EXECUTION } satisfies OwnDecisionModel;
    const guest = providerShareGuestPeer('share-alpha', 'member-1', 'guest-dev');
    const recordGuestUsage = vi.fn();
    mocks.own = [model];
    mocks.fetch.mockImplementation(async (_url, init, beforeDispatch) => {
      beforeDispatch();
      const body = JSON.parse(init.body);
      return Response.json({
        answers: body.questions.map(({ name }: { name: string }) => ({ type: 'predicate', name, probability: 0.88 })),
        usage: { input_tokens: 200, output_tokens: 0, input_tokens_details: { cached_tokens: 20 } },
      });
    });
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true, startHosted: async () => { throw new Error('unused'); },
      isControllerAuthorized: () => true, controllerTrust: () => 'guest',
      providerAccess: { resolve: async () => model.provider_id, isAllowed: id => id === model.provider_id },
      decisions: {
        list: (_controller, isGuest, isAllowed) => listHostedDecisionModels({ isGuest, guestProviderId: model.provider_id, isAllowed }),
        run: (request, assertAllowed, signal, onUsage) => runHostedDecision({ ...request, assertAllowed, signal, onUsage }),
      },
      recordGuestUsage,
      captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot,
    });
    try {
      configureRemoteDecisionsAccess({
        captureOwner: () => () => true, listLocations: async () => [], findReceivedShare: () => share,
        readDisableOverrides: () => ({}),
        invoke: async (_device, _channel, args) => ({ ok: true, result: await host.handle(guest, args[0]) }),
      });
      const readImage = vi.fn(() => sharp({ create: { width: 300, height: 300, channels: 3, background: 'red' } }).png().toBuffer());
      const result = await callRemoteDecisions({
        agentDeviceId: 'share:share-alpha', providerId: model.provider_id, modelId: model.id,
        questions: Object.fromEntries(Array.from({ length: 41 }, (_, index) => [`item-${index}`, { type: 'noul', instructions: 'Mostly red?' }])),
        state: [{ type: 'image_url', image_url: { url: '/client/image.png' } }], readImage, assertCurrent: () => {},
      });
      expect(result).toMatchObject({
        ok: true, usage: { input_tokens: 200, output_tokens: 0, cached_tokens: 20 },
        answers: { 'item-40': { type: 'noul', noul: 0.88 } },
      });
      expect(readImage).toHaveBeenCalledExactlyOnceWith('/client/image.png');
      expect(JSON.parse(mocks.fetch.mock.calls[0][1].body).input).toEqual([{ role: 'user', content: [
        { type: 'input_image', image_url: expect.stringMatching(/^data:image\/png;base64,/) },
      ] }]);
      expect(recordGuestUsage).toHaveBeenCalledExactlyOnceWith(guest, expect.objectContaining({
        kind: 'codex', providerId: model.provider_id, samples: [
          { model: model.id, turns: 1, inputTokens: 180, outputTokens: 0, cacheReadTokens: 20, cacheCreateTokens: 0, sdkCostUsd: 0 },
        ],
      }));
      expect(mocks.utility).not.toHaveBeenCalled();
      const rejected = await runHostedDecision({
        providerId: model.provider_id, model: model.id, questions: { q: { type: 'noul', instructions: 'Red?' } },
        state: [{ type: 'image_url', image_url: { url: '/host/private.png' } }],
        assertAllowed: () => {}, signal: new AbortController().signal,
      });
      expect(rejected).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT', outcomeKnown: true });
      expect(mocks.fetch).toHaveBeenCalledOnce();
    } finally {
      await host.dispose();
    }
  });

  it('attributes direct guest decision usage across success and failed attempts and enforces member budget on the next request', async () => {
    mocks.own = [
      { id: 'gpt-6-luna', provider_id: 'openai-host', name: 'GPT-6 Luna · OpenAI', modelName: 'GPT-6 Luna', source: 'own', subscription: true, agentKind: 'codex' },
    ];
    let guestTokens = 0;
    const budgetLimit = 500;
    const guestUsageCalls: Array<{ controller: string; usage: unknown }> = [];
    const ownerUsageCalls: Array<{ controller: string; usage: unknown }> = [];
    let callIndex = 0;
    mocks.utility.mockImplementation(async (_maker: unknown, _prompt: string, opts: {
      validateResponse(text: string): boolean;
      onUsage?(tokens: { inputTokens?: number; outputTokens?: number }, route: { model?: string }): void;
    }) => {
      callIndex += 1;
      if (callIndex === 1) {
        opts.onUsage?.({ inputTokens: 200, outputTokens: 50 }, { model: 'gpt-6-luna' });
        return { ok: false, reason: 'all_candidates_failed', attempts: [{ providerId: 'openai-host', model: 'gpt-6-luna', transport: 'codex-responses', status: 'failed', reason: 'request_failed', outputRejected: true }] };
      }
      opts.onUsage?.({ inputTokens: 240, outputTokens: 60 }, { model: 'gpt-6-luna' });
      const reply = '{"kind":{"task":9,"chat":1}}';
      opts.validateResponse(reply);
      return { ok: true, text: reply, providerId: 'openai-host', model: 'gpt-6-luna', transport: 'codex-responses' };
    });

    const guestPeer = providerShareGuestPeer('share-alpha', 'member-1', 'guest-dev');
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async () => { throw new Error('unused'); },
      isControllerAuthorized: () => true,
      controllerTrust: controller => (controller === guestPeer ? 'guest' : 'owner'),
      recordGuestUsage: (controller, usage) => {
        guestUsageCalls.push({ controller, usage });
        for (const sample of usage.samples) guestTokens += sample.inputTokens + sample.outputTokens;
      },
      recordOwnerUsage: (controller, usage) => {
        ownerUsageCalls.push({ controller, usage });
      },
      providerAccess: {
        resolve: async () => 'openai-host',
        isAllowed: (providerId, controller) => {
          if (providerId !== 'openai-host') return false;
          if (controller === guestPeer && guestTokens >= budgetLimit) {
            throw new Error('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] member budget paused');
          }
          return true;
        },
      },
      decisions: {
        list: (_controller, isGuest, isAllowed) => listHostedDecisionModels({
          isGuest,
          guestProviderId: isGuest ? 'openai-host' : undefined,
          isAllowed,
        }),
        run: (request, assertAllowed, signal, onUsage) => runHostedDecision({ ...request, assertAllowed, signal, onUsage }),
      },
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });

    try {
      configureRemoteDecisionsAccess({
        captureOwner: () => () => true,
        listLocations: async () => [
          { agentDeviceId: 'dev-mac', name: 'XDMacS' },
          { agentDeviceId: 'share:share-alpha', name: 'Team OpenAI · Alice' },
        ],
        findReceivedShare: id => (id === 'share-alpha' ? share : null),
        readDisableOverrides: () => ({ disabledModels: {}, disabledProviders: {} }),
        invoke: async (deviceId, _channel, args) => {
          const controller = deviceId === 'share:share-alpha' ? guestPeer : 'dev-controller';
          try {
            const result = await host.handle(controller, args[0]);
            return { ok: true, result };
          } catch (error) {
            return { ok: false, error: { code: 'IPC_ERROR', message: error instanceof Error ? error.message : String(error) } };
          }
        },
      });

      const failedGuest = await callRemoteDecisions({
        agentDeviceId: 'share:share-alpha',
        providerId: 'openai-host',
        modelId: 'gpt-6-luna',
        questions,
        state: 'attempt 1 fails',
        assertCurrent: () => {},
      });
      expect(failedGuest).toMatchObject({ ok: false, errorCode: 'BAD_MODEL_OUTPUT' });
      expect(guestTokens).toBe(250);

      const crossingGuest = await callRemoteDecisions({
        agentDeviceId: 'share:share-alpha',
        providerId: 'openai-host',
        modelId: 'gpt-6-luna',
        questions,
        state: 'attempt 2 crosses budget',
        assertCurrent: () => {},
      });
      expect(crossingGuest).toMatchObject({ ok: true, answers: { kind: { choice: 'task' } } });
      expect(guestTokens).toBe(550);

      const blockedGuest = await callRemoteDecisions({
        agentDeviceId: 'share:share-alpha',
        providerId: 'openai-host',
        modelId: 'gpt-6-luna',
        questions,
        state: 'attempt 3 must be blocked',
        assertCurrent: () => {},
      });
      expect(blockedGuest).toMatchObject({
        ok: false,
        errorCode: 'UPSTREAM_UNAVAILABLE',
        message: '该共享供应商的模型额度已达上限',
      });
      expect(guestUsageCalls).toHaveLength(2);
      expect(guestUsageCalls[0]).toMatchObject({
        controller: guestPeer,
        usage: { kind: 'codex', providerId: 'openai-host', memberKey: 'local' },
      });

      const ownerReply = await callRemoteDecisions({
        agentDeviceId: 'dev-mac',
        providerId: 'openai-host',
        modelId: 'gpt-6-luna',
        questions,
        state: 'owner call',
        assertCurrent: () => {},
      });
      expect(ownerReply).toMatchObject({ ok: true });
      expect(ownerUsageCalls).toHaveLength(1);
      expect(ownerUsageCalls[0]).toMatchObject({
        controller: 'dev-controller',
        usage: { kind: 'codex', providerId: 'openai-host', memberKey: 'local' },
      });
    } finally {
      await host.dispose();
    }
  });

  it('isolates concurrent guests sharing the same requestId and attributes group-forwarded usage across success and failure', async () => {
    mocks.own = [
      { id: 'gpt-6-luna', provider_id: 'openai-member', name: 'GPT-6 Luna · Member', modelName: 'GPT-6 Luna', source: 'own', subscription: true, agentKind: 'codex' },
    ];
    let releaseGuestA!: () => void;
    let guestAStarted!: () => void;
    const guestAStartedPromise = new Promise<void>(resolve => { guestAStarted = resolve; });
    const guestAPromise = new Promise<void>(resolve => { releaseGuestA = resolve; });
    mocks.utility.mockImplementation(async (_maker: unknown, prompt: string, opts: {
      validateResponse(text: string): boolean;
      signal?: AbortSignal;
      onUsage?(tokens: { inputTokens?: number; outputTokens?: number }, route: { model?: string }): void;
    }) => {
      if (prompt.includes('STATE_GUEST_A')) {
        guestAStarted();
        await guestAPromise;
        expect(opts.signal?.aborted).toBe(false);
        opts.onUsage?.({ inputTokens: 300, outputTokens: 100 }, { model: 'gpt-6-luna' });
        const reply = '{"kind":{"task":9,"chat":1}}';
        opts.validateResponse(reply);
        return { ok: true, text: reply, providerId: 'openai-member', model: 'gpt-6-luna', transport: 'codex-responses' };
      }
      if (prompt.includes('STATE_GUEST_FAIL')) {
        opts.onUsage?.({ inputTokens: 150, outputTokens: 40 }, { model: 'gpt-6-luna' });
        return { ok: false, reason: 'all_candidates_failed', attempts: [{ providerId: 'openai-member', model: 'gpt-6-luna', transport: 'codex-responses', status: 'failed', reason: 'request_failed', outputRejected: true }] };
      }
      opts.onUsage?.({ inputTokens: 110, outputTokens: 20 }, { model: 'gpt-6-luna' });
      const reply = '{"kind":{"task":1,"chat":9}}';
      opts.validateResponse(reply);
      return { ok: true, text: reply, providerId: 'openai-member', model: 'gpt-6-luna', transport: 'codex-responses' };
    });

    const memberRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-decisions-member-'));
    const memberUsageCalls: Array<{ controller: string; usage: unknown }> = [];
    const memberCommands: Array<{ controller: string; command: unknown }> = [];
    const memberHost = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async () => { throw new Error('unused'); },
      isControllerAuthorized: () => true,
      controllerTrust: () => 'owner',
      recordGuestUsage: (controller, usage) => {
        memberUsageCalls.push({ controller, usage });
      },
      providerAccess: {
        resolve: async () => 'openai-member',
        isAllowed: providerId => providerId === 'openai-member',
      },
      decisions: {
        list: (_controller, isGuest, isAllowed) => listHostedDecisionModels({ isGuest, isAllowed }),
        run: (request, assertAllowed, signal, onUsage) => runHostedDecision({ ...request, assertAllowed, signal, onUsage }),
      },
      captureOwner: () => 'member-owner',
      isOwnerCurrent: () => true,
      runsRoot: memberRoot,
    });

    const groupUsageCalls: Array<{ controller: string; usage: { kind: string; providerId: string | null; memberKey: string; samples: Array<{ inputTokens: number; outputTokens: number; turns: number }> } }> = [];
    const guestA = providerShareGuestPeer('share-group', 'member-a', 'dev-a');
    const guestB = providerShareGuestPeer('share-group', 'member-b', 'dev-b');
    const groupHost = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async () => { throw new Error('unused'); },
      isControllerAuthorized: () => true,
      controllerTrust: () => 'guest',
      recordGuestUsage: (controller, usage) => {
        groupUsageCalls.push({ controller, usage });
      },
      providerAccess: {
        resolve: async () => 'group-provider',
        isAllowed: providerId => providerId === 'group-provider',
      },
      decisions: {
        list: () => [],
        run: () => { throw new Error('local fallback unused'); },
      },
      decisionMemberAllowed: () => true,
      groupRelay: {
        plan: async () => ({
          kind: 'member',
          memberKey: 'device:member-dev:openai-member',
          agentDeviceId: 'member-dev',
          providerId: 'openai-member',
          sameAccount: true,
        }),
        connect: () => ({
          invoke: async args => {
            memberCommands.push({ controller: 'group-host-dev', command: args[0] });
            return memberHost.handle('group-host-dev', args[0]);
          },
          poller: {} as never,
        }),
        noteStartFailure: () => false,
        noteRunFailure: () => false,
        trackRun: () => ({ setRunning() {}, release() {} }),
        forget: async () => {},
      },
      captureOwner: () => 'group-owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });

    const pollGuest = async (controller: string, requestId: string) => {
      let settled: { state: string; answers?: Record<string, unknown>; errorCode?: string } | undefined;
      await vi.waitFor(async () => {
        const res = await groupHost.handle(controller, { op: 'decisions', action: 'read', requestId }) as { state: string; answers?: Record<string, unknown>; errorCode?: string };
        expect(res.state).not.toBe('pending');
        settled = res;
      }, { timeout: 5_000 });
      return settled!;
    };

    try {
      const sharedRequestId = '11111111-2222-4333-8444-555555555555';
      await groupHost.handle(guestA, {
        op: 'decisions', action: 'start', requestId: sharedRequestId,
        providerId: 'group-provider', model: 'gpt-6-luna', questions, state: 'STATE_GUEST_A',
      });
      await guestAStartedPromise;

      await groupHost.handle(guestB, {
        op: 'decisions', action: 'start', requestId: sharedRequestId,
        providerId: 'group-provider', model: 'gpt-6-luna', questions, state: 'STATE_GUEST_B',
      });
      const resultB = await pollGuest(guestB, sharedRequestId);
      await groupHost.handle(guestB, { op: 'decisions', action: 'release', requestId: sharedRequestId });
      expect(resultB).toMatchObject({ state: 'complete', providerId: 'group-provider', answers: { kind: { choice: 'chat' } } });

      releaseGuestA();
      const resultA = await pollGuest(guestA, sharedRequestId);
      await groupHost.handle(guestA, { op: 'decisions', action: 'release', requestId: sharedRequestId });
      expect(resultA).toMatchObject({ state: 'complete', providerId: 'group-provider', answers: { kind: { choice: 'task' } } });

      const failedRequestId = '22222222-3333-4444-8555-666666666666';
      await groupHost.handle(guestB, {
        op: 'decisions', action: 'start', requestId: failedRequestId,
        providerId: 'group-provider', model: 'gpt-6-luna', questions, state: 'STATE_GUEST_FAIL',
      });
      const failedResult = await pollGuest(guestB, failedRequestId);
      await groupHost.handle(guestB, { op: 'decisions', action: 'release', requestId: failedRequestId });
      expect(failedResult).toMatchObject({ state: 'failed', errorCode: 'BAD_MODEL_OUTPUT' });

      const startRequestIds = memberCommands
        .map(entry => entry.command as { op: string; action?: string; requestId?: string })
        .filter(command => command.op === 'decisions' && command.action === 'start')
        .map(command => command.requestId);
      expect(new Set(startRequestIds).size).toBe(3);
      expect(startRequestIds).not.toContain(sharedRequestId);

      const guestATokens = groupUsageCalls
        .filter(entry => entry.controller === guestA)
        .flatMap(entry => entry.usage.samples)
        .reduce((sum, sample) => sum + sample.inputTokens + sample.outputTokens, 0);
      const guestBTokens = groupUsageCalls
        .filter(entry => entry.controller === guestB)
        .flatMap(entry => entry.usage.samples)
        .reduce((sum, sample) => sum + sample.inputTokens + sample.outputTokens, 0);
      expect(guestATokens).toBe(400);
      expect(guestBTokens).toBe(320);
      for (const entry of groupUsageCalls) {
        expect(entry.usage.providerId).toBe('group-provider');
        expect(entry.usage.memberKey).toBe('device:member-dev:openai-member');
      }
      expect(memberUsageCalls).toHaveLength(3);
    } finally {
      await groupHost.dispose();
      await memberHost.dispose();
      await fsp.rm(memberRoot, { recursive: true, force: true });
    }
  });
});

it('does not expose or run a desktop-only System One model for remote devices', async () => {
  const model = { id: 'system-one-local', provider_id: 'local-system-one', name: 'System One · Local System One',
    modelName: 'System One', source: 'own', subscription: false, agentKind: 'codex', nativeAuth: 'systemone',
    nativeAuthMode: 'api_key', nativeEndpoint: 'http://127.0.0.1/v1/systemone', ...OPENAI_DECISION_EXECUTION } satisfies OwnDecisionModel;
  mocks.own = [model];
  expect(listHostedDecisionModels({ isGuest: false, isAllowed: () => true })).toEqual([]);
  const result = await runHostedDecision({
    providerId: model.provider_id, model: model.id, questions, state: 'x',
    assertAllowed: () => {}, signal: new AbortController().signal,
  });
  expect(result).toMatchObject({ ok: false, errorCode: 'MODEL_NOT_AUTHORIZED', outcomeKnown: true });
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.utility).not.toHaveBeenCalled();
});

it('applies the host reserve to remote native and text decisions', async () => {
  mocks.hostedReserve.mockReturnValue(20);
  mocks.acquire.mockReset().mockRejectedValueOnce(
    new Error('[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"","reasons":["belowReserve"]}'),
  );
  const nativeModel = {
    id: 'gpt-5-mini', provider_id: 'openai', name: 'OpenAI · GPT-5 Mini',
    modelName: 'GPT-5 Mini', source: 'own', subscription: true, agentKind: 'codex',
    nativeAuth: 'subscription_pool', ...OPENAI_DECISION_EXECUTION,
  } satisfies OwnDecisionModel;
  mocks.own = [nativeModel];
  const blocked = await runHostedDecision({
    providerId: 'openai', model: 'gpt-5-mini', questions, state: 'x', executionMode: 'native', ownComputer: true,
    assertAllowed: () => {}, signal: new AbortController().signal,
  });
  expect(blocked).toMatchObject({ ok: false, errorCode: 'UPSTREAM_UNAVAILABLE', outcomeKnown: true });
  expect(mocks.acquire).toHaveBeenCalledWith('openai', expect.any(String), [], false, expect.objectContaining({
    remote: true, ownComputer: true, reservePercent: 20,
  }));

  mocks.utility.mockReset().mockResolvedValueOnce({ ok: false, reason: 'no_candidate', attempts: [] });
  const textModel = {
    id: 'gpt-5', provider_id: 'openai', name: 'OpenAI · GPT-5',
    modelName: 'GPT-5', source: 'own', subscription: true, agentKind: 'codex',
    ...SIMULATED_DECISION_EXECUTION,
  } satisfies OwnDecisionModel;
  mocks.own = [textModel];
  await runHostedDecision({
    providerId: 'openai', model: 'gpt-5', questions, state: 'x', ownComputer: true,
    assertAllowed: () => {}, signal: new AbortController().signal,
  });
  expect(mocks.utility).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.objectContaining({
    reservePercent: 20,
  }));
  mocks.hostedReserve.mockReturnValue(undefined);
});
