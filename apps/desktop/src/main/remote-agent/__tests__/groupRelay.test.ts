import fs from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { isProviderSharePeer, parseRemoteAgentPollResult, parseRemoteAgentStreamItem, providerShareGuestPeer, REMOTE_AGENT_MAX_RUNS_PER_CONTROLLER } from '@cindy/device-link';
import { AgentNotAuthenticatedError, AgentStartupStoppedError, TurnDispatchRejectedError, TurnDispatchUnconfirmedError, TurnPermissionPolicyUnsupportedError, type AgentEvent, type AgentSessionHandle } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProviderGroupGuestRelay } from '../../provider-group/guestRelay';
import { createProviderGroupGuestSwitch } from '../../provider-group/guestSwitch';
import { createProviderGroupExternalLoad } from '../../provider-group/externalLoad';
import type { ProviderGroupRouter } from '../../provider-group/router';
import { decideProviderGroupFailure, providerGroupUnavailableError } from '../../provider-group/failurePolicy';

import { RemoteAgentPoller, type RemoteAgentInvoke } from '../controller/poller';
import { RemoteAgentRemoteError, RemoteAgentRunClient, type RemoteAgentRunHandlers } from '../controller/runClient';
import { createRemoteAgentHandle, parseStartedInfo } from '../controller/proxyHandle';
import { startRemoteAgentSession, type StartRemoteAgentDeps } from '../controller/startRemote';
import { ExecutorWorkspace } from '../executor/workspace';
import { LineSplitter } from '../eventLog';
import { relayConnId, relayErrorInfoFrom, relayKeyFor, relaySessionIdFor, reshareKeyFor, type RelayRunFailure } from '../host/groupRelay';
import { startHostedAfterFastPolicy } from '../host/hostedStartOptions';
import { createGuestProviderRouteBinder, resolveGuestProviderId } from '../host/providerAccess';
import { guestProviderRouteForToken } from '../../maker-host/guest-provider-route-store';
import type { Delegation } from '@cindy/agent-net-protocol';
import {
  agentNetPoolGuest, beginPoolTurn, capturePoolExecution, configureAgentNetPoolGuests, poolModelAllowed, setAgentNetPoolGuests,
} from '../../device-link/agentNetPoolGuest';
import { createProviderShareUsageStore } from '../../device-link/providerShareUsageStore';
import { memberBudgetStatus } from '../../device-link/providerShareBudgetCalculation';
import { canSwitchRelayMemberAccount, subscriptionProviderForMember } from '../host/relayMemberAccountProbe';
import {
  createRemoteAgentHost,
  remoteAgentErrorInfo,
  hostSessionIdFor,
  MAX_DIRECT_GUEST_OPERATIONS,
  type GroupRelayMember,
  type GroupRelayPlan,
  type HostedStartInput,
  type RemoteAgentGroupRelayDeps,
} from '../host/runHost';
import { classifySteerFailure } from '../../maker-ipc/steerDeliveryCore';
import { managedSkillDigest } from '../managedSkillDigest';

const GUEST_A = 'share-guest-a';
const GUEST_B = 'share-guest-b';
const OWNER_DEVICE = 'group-owner-mac';
const SESSION = 'task-1';

let root: string;

interface Started {
  input: HostedStartInput;
  handle?: AgentSessionHandle;
  sends: unknown[];
  modelChanges: unknown[][];
  modelProbes: unknown[][];
  emit(event: AgentEvent): void;
  running: boolean;
  end(error?: Error): void;
}

function fakeAgentHost(name: string, started: Started[], options: {
  trust: (controller: string) => 'guest' | 'owner';
  captureGuestExecution?: Parameters<typeof createRemoteAgentHost>[0]['captureGuestExecution'];
  capturePoolGuestExecution?: Parameters<typeof createRemoteAgentHost>[0]['capturePoolGuestExecution'];
  settleContextWindowBudget?: Parameters<typeof createRemoteAgentHost>[0]['settleContextWindowBudget'];
  guestRelayCapable?: boolean;
  purge?: (hostSessionIds: readonly string[], nativeIds: readonly string[]) => Promise<void>;
  groupRelay?: RemoteAgentGroupRelayDeps;
  directGuestExecution?: Parameters<typeof createRemoteAgentHost>[0]['directGuestExecution'];
  captureOwner?: () => unknown;
  isOwnerCurrent?: (owner: unknown) => boolean;
  isAgentAvailable?: Parameters<typeof createRemoteAgentHost>[0]['isAgentAvailable'];
  prepareImageEvent?: Parameters<typeof createRemoteAgentHost>[0]['prepareImageEvent'];
  imageArtifacts?: Parameters<typeof createRemoteAgentHost>[0]['imageArtifacts'];
  checkHostedReserve?: Parameters<typeof createRemoteAgentHost>[0]['checkHostedReserve'];
  onSteer?: () => void;
  failStart?: boolean;
  beforeStart?: (input: HostedStartInput) => Promise<void>;
  canSwitchLocalAccount?: (input: { providerId: string; hostSessionId: string; model: string }) => Promise<boolean>;
  endImmediately?: boolean;
  onSend?: (record: Started) => void | Promise<void>;
    validateSendOptions?: AgentSessionHandle['validateSendOptions'];
  reshare?: Parameters<typeof createRemoteAgentHost>[0]['reshare'];
  resolveProvider?: NonNullable<Parameters<typeof createRemoteAgentHost>[0]['providerAccess']>['resolve'];
  modelAccess?: Partial<NonNullable<Parameters<typeof createRemoteAgentHost>[0]['providerAccess']>>;
  bindGuestProviderRoute?: Parameters<typeof createRemoteAgentHost>[0]['bindGuestProviderRoute'];
  managedSkills?: Parameters<typeof createRemoteAgentHost>[0]['managedSkills'];
  relaySwitchLog?: Parameters<typeof createRemoteAgentHost>[0]['relaySwitchLog'];
  log?: Parameters<typeof createRemoteAgentHost>[0]['log'];
}) {
  return createRemoteAgentHost({ checkHostedReserve: options.checkHostedReserve ?? (async () => 'ok' as const),
    relaySwitchLog: options.relaySwitchLog,
    settleContextWindowBudget: options.settleContextWindowBudget,
    ...(options.managedSkills ? { managedSkills: options.managedSkills } : {}),
    forkHosted: async (_kind, opts) => ({ newSdkSessionId: `${opts.sourceSdkSessionId}-fork`, uuidMap: new Map([['old', 'new']]) }),
    prepareImageEvent: options.prepareImageEvent,
    imageArtifacts: options.imageArtifacts,
    isAgentAvailable: options.isAgentAvailable ?? (() => true),
    startHosted: async (input) => {
      if (options.failStart) throw new Error('the agent could not start');
      if (!input.groupProviderId) await options.beforeStart?.(input);
      return startHostedAfterFastPolicy(input, async () => options.beforeStart?.(input), async () => {
        const queue: AgentEvent[] = [];
        let wake: (() => void) | null = null;
        let ended = false;
        let endError: Error | undefined;
        const record: Started = {
          input,
          sends: [],
          modelChanges: [],
          modelProbes: [],
          running: false,
          emit(event) {
            queue.push(event);
            wake?.();
            wake = null;
          },
          end(error) {
            ended = true;
            endError = error;
            wake?.();
            wake = null;
          },
        };
        started.push(record);
        const handle: AgentSessionHandle = {
          id: `sdk-${name}-${input.hostSessionId}`,
          agentKind: input.kind,
          model: input.options.model,
          validateSendOptions: options.validateSendOptions,
          async send(message, opts) {
            if (opts) options.validateSendOptions?.(opts);
            record.sends.push(message);
            await options.onSend?.(record);
          },
          async steer() { options.onSteer?.(); },
          async setModel(...args: unknown[]) { record.modelChanges.push(args); },
          requiresModelSwitchRebuild(...args: unknown[]) { record.modelProbes.push(args); return false; },
          async abort() {},
          isTurnRunning: () => record.running,
          async close() {},
          events: () => ({
            [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => ({
              next: async () => {
                if (options.endImmediately) return { value: undefined as unknown as AgentEvent, done: true };
                while (queue.length === 0 && !ended) await new Promise<void>((resolve) => { wake = resolve; });
                if (queue.length === 0 && endError) throw endError;
                if (queue.length === 0) return { value: undefined as unknown as AgentEvent, done: true };
                return { value: queue.shift()!, done: false };
              },
            }),
          }),
          getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
          setInteractionResolver() {},
        };
        record.handle = handle;
        return handle;
      });
    },
    isControllerAuthorized: () => true,
    ...(options.canSwitchLocalAccount ? { canSwitchLocalAccount: options.canSwitchLocalAccount } : {}),
    controllerTrust: options.trust,
    captureGuestExecution: options.captureGuestExecution,
    capturePoolGuestExecution: options.capturePoolGuestExecution,
    providerAccess: {
      resolve: options.resolveProvider ?? (async (_kind, _model, providerId) => providerId ?? 'shared-provider'),
      isAllowed: () => true,
      ...options.modelAccess,
    },
    ...(options.guestRelayCapable === false ? {} : {
      bindGuestProviderRoute: options.bindGuestProviderRoute ?? (async () => ({ routeToken: 'route', modelIds: ['claude-opus'], release: () => {} })),
    }),
    ...(options.purge ? { purgeHostedTranscripts: options.purge } : {}),
    ...(options.groupRelay ? { groupRelay: options.groupRelay } : {}),
    ...(options.directGuestExecution ? { directGuestExecution: options.directGuestExecution } : {}),
    ...(options.reshare ? { reshare: options.reshare } : {}),
    ...(options.log ? { log: options.log } : {}),
    captureOwner: options.captureOwner ?? (() => 'owner'),
    isOwnerCurrent: options.isOwnerCurrent ?? (() => true),
    runsRoot: path.join(root, name),
  });
}

function openPayload(sessionId: string, extra: Record<string, unknown> = {}) {
  return {
    sessionId,
    virtualWorkspace: true,
    options: { model: 'claude-opus', ...(extra.options as object | undefined) },
    workspace: { workingDir: '/Users/guest/proj', platform: 'darwin', shell: 'zsh' },
    projectFiles: [],
    ancestorFiles: [],
    personal: { files: [] },
    mcpServers: [],
    ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'options')),
  };
}

const jsonRoundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

async function waitFor(condition: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForStarted(host: ReturnType<typeof fakeAgentHost>, peer: string, id: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  const splitter = new LineSplitter(64 * 1024 * 1024);
  let cursor = 0;
  let lastEvent = 'none';
  while (Date.now() < deadline) {
    const result = parseRemoteAgentPollResult(await host.handle(peer, {
      op: 'poll', runs: [{ runId: id, cursor }], waitMs: Math.max(0, deadline - Date.now()),
    }));
    const run = result.runs.find(item => item.runId === id);
    if (!run || run.missing) throw new Error(`Run ${id} disappeared before startup`);
    cursor = run.cursor;
    for (const line of splitter.push(Buffer.from(run.data ?? '', 'base64'))) {
      const item = parseRemoteAgentStreamItem(line);
      if (!item) continue;
      lastEvent = item.t;
      if (item.t === 'start-failed') throw new RemoteAgentRemoteError(item.error);
      if (item.t === 'started') return;
      if (item.t === 'closed') throw new Error(`Run ${id} closed before startup: ${item.reason}`);
    }
    if (run.done) throw new Error(`Run ${id} ended before startup; last event: ${lastEvent}`);
  }
  throw new Error(`Run ${id} did not start within 3000ms; cursor: ${cursor}; last event: ${lastEvent}`);
}

function readOwnerGuestIndex(): Record<string, { controller: string; forgetPending?: string[]; nativeIds: string[] }> {
  return JSON.parse(fs.readFileSync(path.join(root, 'owner', 'guest-sessions.json'), 'utf8'));
}

async function waitForGuestPurge(controller: string, env: ReturnType<typeof setup>): Promise<void> {
  for (
    let requestIndex = 0;
    requestIndex < env.relay.forget.mock.results.length;
    requestIndex += 1
  ) {
    await Promise.allSettled([env.relay.forget.mock.results[requestIndex].value]);
  }
  await waitFor(() =>
    Object.values(readOwnerGuestIndex()).every((record) => record.controller !== controller),
  );
}

const MEMBER_MINI: GroupRelayMember = { memberKey: 'device:mini:anthropic-2', agentDeviceId: 'mini', providerId: 'anthropic-2', sameAccount: true };
const MEMBER_STUDIO: GroupRelayMember = { memberKey: 'device:studio:anthropic', agentDeviceId: 'studio', providerId: 'anthropic', sameAccount: true };

function startFailurePolicy(
  autoSwitch: boolean,
  options: { members?: GroupRelayMember[]; groupDeleted?: boolean; router?: ProviderGroupRouter } = {},
) {
  const router = options.router ?? ({ markCooling: vi.fn() } as unknown as ProviderGroupRouter);
  const externalLoad = createProviderGroupExternalLoad({ now: Date.now });
  const members = options.members ?? [MEMBER_MINI, MEMBER_STUDIO];
  return createProviderGroupGuestRelay({ readLocalReservePercent: () => 0, 
    scope: () => ({ router, externalLoad, isCurrent: () => true }),
    readGroup: () => (options.groupDeleted ? null : { strategy: 'order', autoSwitch, members: [
      { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'shared-provider', limit: 4, weight: 1, paused: false },
      ...members.map((m) => ({ key: m.memberKey, kind: 'device' as const, agentDeviceId: m.agentDeviceId, providerId: m.providerId, limit: 4, weight: 1, paused: false })),
    ] }),
    connect: () => { throw new Error('not used for failure decisions'); },
    now: Date.now,
    log: { warn: vi.fn() },
  }).noteStartFailure;
}

function setup(options: {
  plans?: Array<GroupRelayPlan | null>;
  canSwitchMemberAccount?: RemoteAgentGroupRelayDeps['canSwitchMemberAccount'];
  miniCapable?: boolean;
  isMemberAllowed?: (providerId: string, memberKey: string) => boolean;
  switchWorthy?: (failure: RelayRunFailure) => boolean;
  mini?: { checkHostedReserve?: Parameters<typeof createRemoteAgentHost>[0]['checkHostedReserve']; onSteer?: () => void; settleContextWindowBudget?: Parameters<typeof createRemoteAgentHost>[0]['settleContextWindowBudget'];
    beforeStart?: (input: HostedStartInput) => Promise<void>; failStart?: boolean; endImmediately?: boolean; onSend?: (record: Started) => void | Promise<void>;
    validateSendOptions?: AgentSessionHandle['validateSendOptions'];
    modelAccess?: Partial<NonNullable<Parameters<typeof createRemoteAgentHost>[0]['providerAccess']>>;
    isAgentAvailable?: Parameters<typeof createRemoteAgentHost>[0]['isAgentAvailable'] };
  log?: Parameters<typeof createRemoteAgentHost>[0]['log'];
  memberBinder?: Parameters<typeof createRemoteAgentHost>[0]['bindGuestProviderRoute'];
  owner?: { checkHostedReserve?: Parameters<typeof createRemoteAgentHost>[0]['checkHostedReserve']; onSteer?: () => void; settleContextWindowBudget?: Parameters<typeof createRemoteAgentHost>[0]['settleContextWindowBudget'];
    isOwnerCurrent?: (owner: unknown) => boolean; failStart?: boolean; onSend?: (record: Started) => void | Promise<void>;
    beforeStart?: (input: HostedStartInput) => Promise<void>;
    canSwitchLocalAccount?: (input: { providerId: string; hostSessionId: string; model: string }) => Promise<boolean>;
    validateSendOptions?: AgentSessionHandle['validateSendOptions'];
    managedSkills?: Parameters<typeof createRemoteAgentHost>[0]['managedSkills'];
    resolveProvider?: NonNullable<Parameters<typeof createRemoteAgentHost>[0]['providerAccess']>['resolve'];
    prepareImageEvent?: Parameters<typeof createRemoteAgentHost>[0]['prepareImageEvent'];
    modelAccess?: Partial<NonNullable<Parameters<typeof createRemoteAgentHost>[0]['providerAccess']>>;
    directGuestExecution?: Parameters<typeof createRemoteAgentHost>[0]['directGuestExecution'];
    isAgentAvailable?: Parameters<typeof createRemoteAgentHost>[0]['isAgentAvailable'];
    relaySwitchLog?: Parameters<typeof createRemoteAgentHost>[0]['relaySwitchLog'];
    log?: Parameters<typeof createRemoteAgentHost>[0]['log'] };
  intercept?: (agentDeviceId: string, request: Record<string, unknown>, forward: () => Promise<unknown>) => Promise<unknown>;
} = {}) {
  const memberStarted: Record<string, Started[]> = { mini: [], studio: [] };
  const members = {
    mini: fakeAgentHost('mini', memberStarted.mini, {
      trust: () => 'owner',
      guestRelayCapable: options.miniCapable ?? true,
      bindGuestProviderRoute: options.memberBinder,
      purge: async () => undefined,
      ...options.mini,
    }),
    studio: fakeAgentHost('studio', memberStarted.studio, { trust: () => 'owner', purge: async () => undefined }),
  };
  const memberInvoke = (agentDeviceId: string): RemoteAgentInvoke => async (args, invokeOptions) => {
    const request = jsonRoundTrip(args[0]) as Record<string, unknown>;
    const forward = async () => {
      invokeOptions?.preSend?.();
      return jsonRoundTrip(await members[agentDeviceId as keyof typeof members].handle(OWNER_DEVICE, request));
    };
    return options.intercept ? options.intercept(agentDeviceId, request, forward) : forward();
  };
  const pollers = new Map<string, RemoteAgentPoller>();
  const plans = [...(options.plans ?? [{ kind: 'member', ...MEMBER_MINI }])];
  const relay = {
    ...(options.canSwitchMemberAccount ? {
      canSwitchMemberAccount: options.canSwitchMemberAccount,
      isSwitchMemberCurrent: (id: string, member: GroupRelayMember) => options.isMemberAllowed?.(id, member.memberKey) ?? true,
    } : {}),
    plan: vi.fn<RemoteAgentGroupRelayDeps['plan']>(async () => plans.shift() ?? null),
    connect: vi.fn((agentDeviceId: string) => {
      let poller = pollers.get(agentDeviceId);
      if (!poller) {
        poller = new RemoteAgentPoller(memberInvoke(agentDeviceId));
        pollers.set(agentDeviceId, poller);
      }
      return { invoke: poller.invoke, poller };
    }),
    ...(options.isMemberAllowed ? { isMemberAllowed: vi.fn(options.isMemberAllowed) } : {}),
    noteStartFailure: vi.fn<RemoteAgentGroupRelayDeps['noteStartFailure']>(() => true),
    noteRunFailure: vi.fn((_providerId: string, _member: GroupRelayMember, failure: RelayRunFailure) =>
      options.switchWorthy?.(failure) ?? true),
    trackRun: vi.fn(() => ({ setRunning: vi.fn(), release: vi.fn() })),
    forget: vi.fn(async (agentDeviceId: string, relayKey: string) => {
      await memberInvoke(agentDeviceId)([{ op: 'forget', relay: relayKey }]);
    }),
  } satisfies RemoteAgentGroupRelayDeps;
  const ownerStarted: Started[] = [];
  const owner = fakeAgentHost('owner', ownerStarted, {
    trust: (controller) => (controller.startsWith('share-') || isProviderSharePeer(controller) ? 'guest' : 'owner'),
    purge: async () => undefined,
    groupRelay: relay,
    ...(options.owner?.log ? { log: options.owner.log } : {}),
    ...options.owner,
  });
  return { owner, members, memberStarted, ownerStarted, relay };
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-group-relay-')));
});

afterEach(async () => {
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

let runSeq = 0;
function runId(): string {
  runSeq += 1;
  return `11111111-${runSeq.toString(16).padStart(4, '0')}-4111-8111-${String(runSeq).padStart(12, '0')}`;
}

async function openAsGuest(
  env: Pick<ReturnType<typeof setup>, 'owner'>,
  guest: string,
  payload: Record<string, unknown>,
  observer?: Partial<RemoteAgentRunHandlers>,
  startupSignal?: AbortSignal,
  agentKind: 'claude-code' | 'codex' | 'pi' = 'claude-code',
) {
  const poller = new RemoteAgentPoller(async (args) => {
    const request = jsonRoundTrip(args[0]) as { op: string };
    return jsonRoundTrip(await env.owner.handle(guest, request, request.op === 'open' ? startupSignal : undefined));
  });
  let counter = 0;
  const stream: Array<{ t: 'event'; event: AgentEvent } | { t: 'state'; state: Record<string, unknown> }> = [];
  const client = new RemoteAgentRunClient(runId(), poller, {
    onEvent: (event) => {
      stream.push({ t: 'event', event: event as AgentEvent });
      observer?.onEvent?.(event);
    },
    onState: (state) => {
      stream.push({ t: 'state', state });
      observer?.onState?.(state);
    },
    onRequest: async () => ({ type: 'callback', value: undefined }),
    onWs: () => undefined,
    walkApproval: observer?.walkApproval,
    onClosed: (reason, error, idleReclaimed) => {
      closedReason = reason;
      observer?.onClosed?.(reason, error, idleReclaimed);
    },
  }, () => `22222222-2222-4222-8222-${String(++counter + runSeq * 100).padStart(12, '0')}`);
  let closedReason: string | null = null;
  const started = await client.open(agentKind, payload);
  return { client, started, stream, isClosed: () => closedReason !== null, closedReason: () => closedReason };
}

const USAGE_LIMIT_ERROR: AgentEvent = {
  type: 'error',
  data: { message: 'You have hit your usage limit', isTerminal: true, usageLimit: true },
} as AgentEvent;

function switchTokenIn(stream: Awaited<ReturnType<typeof openAsGuest>>['stream']): string | undefined {
  for (const item of stream) {
    if (item.t === 'state' && typeof item.state.providerGroupSwitch === 'string') return item.state.providerGroupSwitch;
  }
  return undefined;
}

function guestStartDeps(env: ReturnType<typeof setup>): StartRemoteAgentDeps {
  return {
    invoke: async args => jsonRoundTrip(await env.owner.handle(GUEST_A, jsonRoundTrip(args[0]))),
    rgPath: path.resolve(__dirname, '../../../../../ripgrep-bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'rg.exe' : 'rg'),
    prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
    collectProjectFiles: async () => [],
    isGitRepo: async () => false,
    newId: runId,
  };
}

describe('provider group relay for shared users', () => {
  it.each(['direct', 'member'] as const)('delivers the requested task budget to the %s executor before applying its limit', async placement => {
    const direct = placement === 'direct';
    const settleOwner = vi.fn((_kind: string, _provider: string | null, _model: string, budget: number) =>
      Math.min(budget, direct ? 536_000 : 272_000));
    const settleMember = vi.fn((_kind: string, _provider: string | null, _model: string, budget: number) =>
      Math.min(budget, 536_000));
    const env = setup({
      plans: [direct ? null : { kind: 'member', ...MEMBER_MINI }],
      owner: { settleContextWindowBudget: settleOwner },
      mini: { settleContextWindowBudget: settleMember },
    });
    try {
      const handle = await startRemoteAgentSession('claude-code', {
        sessionId: SESSION, workingDir: root, model: 'claude-opus', providerId: 'shared-provider', contextWindowBudget: 536_000,
      }, guestStartDeps(env));
      try {
        const executor = direct ? env.ownerStarted : env.memberStarted.mini;
        const providerId = direct ? 'shared-provider' : MEMBER_MINI.providerId;
        const settle = direct ? settleOwner : settleMember;
        expect(settle).toHaveBeenCalledWith('claude-code', providerId, 'claude-opus', 536_000, { guest: true });
        expect(direct ? settleMember : settleOwner).not.toHaveBeenCalled();
        expect(executor[0].input.options.contextWindowBudget).toBe(536_000);
        await expect(handle.requiresModelSwitchRebuild!('claude-opus', { contextWindowBudget: 268_000 })).resolves.toBe(true);
        expect(settle).toHaveBeenLastCalledWith('claude-code', providerId, 'claude-opus', 268_000, { guest: true });
        await handle.setModel!('claude-sonnet', { providerId: 'shared-provider' });
        expect(executor[0].modelChanges.at(-1)).toEqual(['claude-sonnet', { providerId, contextWindowBudget: 536_000 }]);
      } finally {
        await handle.close({ reason: 'navigation' });
      }
    } finally {
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it.each([
    { label: 'issues a credential', hasReplacement: true },
    { label: 'declines a credential', hasReplacement: false },
  ])('logs a common cause after the executor disconnects and the Host $label', async ({ hasReplacement }) => {
    const rows: Record<string, unknown>[] = [];
    const env = setup({
      plans: [
        { kind: 'member', ...MEMBER_MINI },
        ...(hasReplacement ? [{ kind: 'member' as const, ...MEMBER_STUDIO }, { kind: 'member' as const, ...MEMBER_STUDIO }] : []),
      ],
      owner: { relaySwitchLog: (_message, row) => rows.push(row) },
      mini: { onSend: item => { item.running = true; } },
    });
    const switches = createProviderGroupGuestSwitch();
    const opts = { sessionId: SESSION, workingDir: root, model: 'claude-opus', providerId: 'shared-provider' };
    const deps: StartRemoteAgentDeps = {
      ...guestStartDeps(env),
      relaySwitchLog: (_message, row) => rows.push(row),
    };
    try {
      const first = await startRemoteAgentSession('claude-code', opts, {
        ...deps, groupSwitch: { offer: (token, trace) => switches.offer(SESSION, token, trace) },
      });
      try {
        await first.send({ type: 'user', content: 'only on the initial executor' });
        expect(env.memberStarted.mini[0].sends).toHaveLength(1);
        env.memberStarted.mini[0].end();
        for await (const _event of first.events()) {}
        const rejection = rows.find(row => row.role === 'host' && row.stage === 'rejection');
        expect(rejection).toMatchObject({ reason: 'connection-unavailable' });
        expect(rows).toContainEqual(expect.objectContaining({
          role: 'host', stage: 'credential', outcome: hasReplacement ? 'issued' : 'abandoned',
          reason: hasReplacement ? 'connection-unavailable' : 'no-candidate',
        }));
        expect(rows).toContainEqual(expect.objectContaining({
          role: 'visitor', stage: 'rejection', runRef: rejection?.runRef, reason: rejection?.reason,
        }));
        expect(switches.claim(SESSION)).toBe(hasReplacement);
        if (!hasReplacement) {
          expect(env.memberStarted.studio).toHaveLength(0);
          expect(rows.filter(row => row.role === 'visitor').map(row => row.stage)).toEqual(['rejection']);
          return;
        }
        const token = switches.takeForOpen(SESSION);
        expect(token).toBeTypeOf('string');
        const trace = switches.traceForOpen(SESSION, token!);
        const next = await startRemoteAgentSession('claude-code', opts, {
          ...deps, groupSwitch: { token, trace, offer: () => {} },
        });
        try {
          expect(env.memberStarted.studio).toHaveLength(1);
          const start = rows.find(row => row.role === 'visitor' && row.stage === 'startup');
          expect(start).toMatchObject({
            outcome: 'started', previousRunRef: rejection?.runRef, reason: rejection?.reason,
          });
          expect(rows).toContainEqual(expect.objectContaining({
            role: 'host', stage: 'startup', runRef: start?.runRef, reason: rejection?.reason,
          }));
        } finally { await next.close({ reason: 'navigation' }); }
      } finally { await first.close({ reason: 'navigation' }); }
    } finally {
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it('keeps a relay transport failure with account text unconfirmed after the executor received the send', async () => {
    const message = { type: 'user', content: 'accepted before the reply was lost' };
    const diagnostic = '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login';
    const accepted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const env = setup({
      plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }],
      mini: { async onSend() { accepted.resolve(); await release.promise; } },
      intercept: async (_device, request, forward) => {
        const response = await forward();
        if (request.op !== 'call' || request.method !== 'send') return response;
        await accepted.promise;
        throw new Error(diagnostic);
      },
    });
    try {
      const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      await expect(guest.client.call('send', [message])).rejects.toMatchObject({
        info: { code: 'AGENT_ERROR', message: diagnostic },
      });
      expect(env.memberStarted.mini[0].sends).toEqual([message]);
      expect(switchTokenIn(guest.stream)).toBeUndefined();
      expect(env.memberStarted.studio).toHaveLength(0);
      release.resolve();
      await guest.client.close('close', 'navigation');
    } finally {
      release.resolve();
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it.each(['removed-before-local-start', 'removed-before-started', 'budget-rejected-after-reserve', 'local-auth-rejected', 'local-limited'] as const)(
    'checks local relay replacement authority and failure (%s)', async scenario => {
      const limited = new AgentStartupStoppedError(new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] fixture'));
      let localAllowed = true;
      let localReached = false;
      let budgetRejected = false;
      const load = { release: vi.fn(), setRunning: vi.fn() };
      const env = setup({
        plans: [{ kind: 'member', ...MEMBER_MINI }],
        canSwitchMemberAccount: async () => false,
        isMemberAllowed: (_id, member) => member !== 'local' || localAllowed,
        mini: { beforeStart: async ({ options }) => { if (options.resumeSessionId) throw limited; } },
        owner: {
          modelAccess: { isAllowed: () => {
            if (budgetRejected) throw new Error('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] guest budget');
            return true;
          } },
          beforeStart: async () => {
            await Promise.resolve();
            localReached = true;
            if (scenario === 'removed-before-local-start') localAllowed = false;
            else if (scenario === 'local-auth-rejected') throw new AgentNotAuthenticatedError('claude-code', 'Not logged in');
            else if (scenario === 'local-limited') throw limited;
          },
        },
      });
      const rename = fs.promises.rename.bind(fs.promises);
      let registrationRevoked = false;
      const registration = scenario === 'removed-before-started' ? vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (to === path.join(root, 'owner', 'guest-sessions.json') && env.ownerStarted.length === 1) {
          registrationRevoked = true;
          localAllowed = false;
        }
        return rename(from, to);
      }) : undefined;
      try {
        const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
        await first.client.close('close', 'navigation');
        env.relay.plan.mockImplementation(async ({ reserve }) => {
          if (reserve && scenario === 'budget-rejected-after-reserve') budgetRejected = true;
          return { kind: 'local', ...(reserve ? { load } : {}) };
        });
        let token: string | undefined;
        await expect(openAsGuest(env, GUEST_A, openPayload(SESSION, {
          acceptsGroupSwitch: true, options: { resumeSessionId: first.started.id },
        }), { onState: state => {
          if (typeof state.providerGroupSwitch === 'string') token = state.providerGroupSwitch;
        } })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
        expect(token).toEqual(expect.any(String));
        const planCalls = env.relay.plan.mock.calls.length;
        const replacement = openAsGuest(env, GUEST_A, openPayload(SESSION, {
          acceptsGroupSwitch: true, groupSwitchToken: token,
        }));
        if (scenario === 'budget-rejected-after-reserve') {
          await expect(replacement).rejects.toThrow('REMOTE_AGENT_MEMBER_BUDGET_PAUSED');
          expect(load.release).toHaveBeenCalledOnce();
          expect(localReached).toBe(false);
          expect(env.ownerStarted).toHaveLength(0);
          expect(env.relay.plan).toHaveBeenCalledTimes(planCalls + 1);
          return;
        }
        await expect(replacement).rejects.toThrow(scenario.startsWith('removed-') ? 'selected provider group member'
          : scenario === 'local-auth-rejected' ? 'Not logged in' : 'SUBSCRIPTION_ACCOUNT_LIMITED');
        expect(localReached).toBe(true);
        expect(env.relay.plan).toHaveBeenCalledTimes(planCalls + 1);
        if (scenario === 'removed-before-local-start') expect(env.ownerStarted).toHaveLength(0);
        else if (scenario === 'removed-before-started') {
          expect(registrationRevoked).toBe(true);
          expect(env.ownerStarted).toHaveLength(1);
          expect(env.ownerStarted[0]!.sends).toEqual([]);
        } else expect(env.relay.noteStartFailure).toHaveBeenLastCalledWith('shared-provider',
          expect.objectContaining({ memberKey: 'local' }), expect.any(Error), 'claude-opus');
      } finally {
        registration?.mockRestore();
        await env.owner.dispose();
        await Promise.all(Object.values(env.members).map(member => member.dispose()));
      }
    },
  );

  it('starts a new replacement round 30 minutes after the first offer despite an intervening blocked resume', async () => {
    let elapsed = 0;
    const dateNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => dateNow() + elapsed);
    const candidate = { kind: 'member', ...MEMBER_MINI } as const;
    const env = setup({
      plans: [candidate], canSwitchMemberAccount: async () => true,
      mini: { beforeStart: async ({ options }) => {
        if (options.resumeSessionId) throw new AgentStartupStoppedError(new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] resetAtMs=1797141600000'));
      } },
    });
    try {
      const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      await first.client.close('close', 'navigation');
      env.relay.plan.mockResolvedValue(candidate);
      const resume = async () => {
        let token: string | undefined;
        await expect(openAsGuest(env, GUEST_A, openPayload(SESSION, {
          acceptsGroupSwitch: true, options: { resumeSessionId: first.started.id },
        }), { onState: state => {
          if (typeof state.providerGroupSwitch === 'string') token = state.providerGroupSwitch;
        } })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
        return token;
      };
      expect(await resume()).toEqual(expect.any(String));
      elapsed = 25 * 60000;
      expect(await resume()).toBeUndefined();
      elapsed = 31 * 60000;
      expect(await resume()).toEqual(expect.any(String));
    } finally {
      clock.mockRestore();
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it.each(['during-upload', 'during-open-write', 'fallback-member-removed'] as const)('checks replacement authority immediately before open (%s)', async scenario => {
    let originalAllowed = true;
    let studioAllowed = true;
    let replacing = false;
    let induced = false;
    let memberOpens = 0;
    const load = { release: vi.fn(), setRunning: vi.fn() };
    const limited = new AgentStartupStoppedError(new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] resetAtMs=1797141600000'));
    const env = setup({
      canSwitchMemberAccount: async () => scenario !== 'fallback-member-removed',
      isMemberAllowed: (_providerId, key) => key !== MEMBER_STUDIO.memberKey || studioAllowed,
      owner: { modelAccess: { isAllowed: () => originalAllowed } },
      mini: { beforeStart: async ({ options }) => {
        if (options.resumeSessionId) throw limited;
      } },
      intercept: async (device, request, forward) => {
        if (replacing && scenario === 'during-upload' && device === 'mini' && request.op === 'upload') {
          induced = true;
          originalAllowed = false;
        }
        if (replacing && scenario === 'fallback-member-removed' && device === 'studio' && request.op === 'caps') {
          induced = true;
          studioAllowed = false;
        }
        if (replacing && scenario === 'during-open-write' && device === 'mini' && request.op === 'open') {
          induced = true;
          originalAllowed = false;
        }
        const reply = await forward();
        if (replacing && request.op === 'open') memberOpens++;
        return reply;
      },
    });
    try {
      const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      await first.client.close('close', 'navigation');
      env.relay.plan.mockImplementation(async ({ reserve }) => ({
        kind: 'member',
        ...(scenario === 'fallback-member-removed' ? MEMBER_STUDIO : MEMBER_MINI),
        ...(reserve ? { load } : {}),
      }));
      let offer: string | undefined;
      await expect(openAsGuest(env, GUEST_A, openPayload(SESSION, {
        acceptsGroupSwitch: true, options: { resumeSessionId: first.started.id },
      }), { onState: state => {
        if (typeof state.providerGroupSwitch === 'string') offer = state.providerGroupSwitch;
      } })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
      expect(offer).toEqual(expect.any(String));
      replacing = true;
      const result = await openAsGuest(env, GUEST_A, openPayload(SESSION, {
        groupSwitchToken: offer, acceptsGroupSwitch: true,
        ...(scenario === 'during-upload' ? { projectFiles: [{ path: 'CLAUDE.md', data: randomBytes(120000).toString('base64') }] } : {}),
      })).then(async run => {
        await run.client.close('close', 'navigation');
        return 'started';
      }, error => error instanceof Error ? error.name : 'failed');
      expect(induced).toBe(true);
      expect.soft(result).not.toBe('started');
      expect(memberOpens).toBe(0);
      expect(load.release).toHaveBeenCalledOnce();
    } finally {
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it.each(['ready', 'already-tried', 'no-account', 'full', 'unknown', 'timeout', 'revoked', 'changed', 'failed', 'cancelled', 'superseded', 'none'] as const)(
    'recovers a stopped relay resume using the original pool before moving devices (%s)', async (scenario) => {
      const limited = '[SUBSCRIPTION_ACCOUNT_LIMITED] resetAtMs=1797141600000';
      let allowed = true;
      let current = true;
      let resumes = 0;
      let replacements = 0;
      const cancel = new AbortController();
      const redeemProbe = Promise.withResolvers<void>();
      let probes = 0;
      let releaseProbe: (() => void) | undefined;
      const probeWaiting = new Promise<void>(resolve => { releaseProbe = resolve; });
      const alternative = scenario === 'no-account' || scenario === 'full';
      const offers = !['unknown', 'timeout', 'revoked', 'changed', 'none'].includes(scenario);
      const candidate = { kind: 'member', ...MEMBER_MINI } as const;
      const canSwitchMemberAccount = vi.fn(async () => {
        if (scenario === 'no-account' || scenario === 'none' || (scenario === 'already-tried' && resumes === 1)) return false;
        if (scenario === 'revoked') allowed = false;
        if (scenario === 'changed') current = false;
        if (scenario === 'cancelled' && ++probes === 2) {
          redeemProbe.resolve();
          await probeWaiting;
        }
        return true;
      });
      const env = setup({
        plans: [candidate],
        canSwitchMemberAccount,
        owner: { modelAccess: { isAllowed: () => allowed }, isOwnerCurrent: () => current },
        mini: { beforeStart: async ({ options }) => {
          if (options.resumeSessionId) {
            resumes++;
            if (scenario === 'unknown') throw new Error(limited);
            if (scenario === 'timeout') throw new Error('[TIMEOUT] startup result unknown');
            throw new AgentStartupStoppedError(new Error(limited));
          }
          if (resumes !== 0) {
            replacements++;
            if (scenario === 'failed') throw new AgentStartupStoppedError(new Error(limited));
            await probeWaiting;
          }
        } },
      });
      try {
        const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
        await first.client.close('close', 'navigation');
        env.relay.plan.mockImplementation(async (input) => {
          if (input.exclude.has(MEMBER_MINI.memberKey)) {
            return alternative ? { kind: 'member', ...MEMBER_STUDIO } : null;
          }
          return scenario === 'full' ? { kind: 'unavailable', full: true } : candidate;
        });
        let offer: string | undefined;
        const resume = () => openAsGuest(env, GUEST_A, openPayload(SESSION, {
          acceptsGroupSwitch: true, options: { resumeSessionId: first.started.id },
        }), { onState: state => {
          if (typeof state.providerGroupSwitch === 'string') offer = state.providerGroupSwitch;
        } });
        if (scenario === 'already-tried') {
          await expect(resume()).rejects.toThrow(limited);
          expect(offer).toBeUndefined();
        }
        await expect(resume()).rejects.toThrow(scenario === 'timeout' ? '[REMOTE_AGENT_UNAVAILABLE]' : limited);
        if (!offers) {
          expect(offer).toBeUndefined();
          if (scenario === 'unknown' || scenario === 'timeout') expect(canSwitchMemberAccount).not.toHaveBeenCalled();
          return;
        }
        expect(offer).toEqual(expect.any(String));
        expect(canSwitchMemberAccount).toHaveBeenCalledWith(expect.objectContaining({
          member: MEMBER_MINI, relay: relayKeyFor(GUEST_A), sessionId: relaySessionIdFor(GUEST_A, SESSION), model: 'claude-opus',
        }));
        if (scenario !== 'no-account') expect(env.relay.plan).toHaveBeenCalledWith(expect.objectContaining({
          onlyMember: MEMBER_MINI.memberKey, exclude: new Set(),
        }));
        const replacement = () => openAsGuest(env, GUEST_A, openPayload(SESSION,
          { acceptsGroupSwitch: true, groupSwitchToken: offer }), undefined, cancel.signal);
        if (scenario === 'cancelled') {
          const result = expect(replacement()).rejects.toThrow('handoff');
          await redeemProbe.promise;
          cancel.abort();
          releaseProbe?.();
          await result;
          expect(replacements).toBe(0);
          await expect(replacement()).rejects.toThrow('handoff');
          return;
        }
        if (scenario === 'superseded') {
          const oldOffer = offer;
          await expect(resume()).rejects.toThrow(limited);
          expect(offer).toBe(oldOffer);
          await expect(replacement()).rejects.toThrow('handoff');
          expect(replacements).toBe(0);
          return;
        }
        if (scenario === 'failed') {
          await expect(replacement()).rejects.toThrow(limited);
          expect(replacements).toBe(1);
          expect(env.relay.noteStartFailure).toHaveBeenCalledTimes(2);
          expect(env.relay.noteStartFailure).toHaveBeenLastCalledWith(
            'shared-provider', MEMBER_MINI, expect.objectContaining({ message: limited }), 'claude-opus',
          );
          await expect(replacement()).rejects.toThrow('handoff');
          return;
        }
        const replacementRun = replacement();
        const duplicate = alternative ? undefined : expect(replacement()).rejects.toThrow('handoff');
        releaseProbe?.();
        const restarted = await replacementRun;
        await duplicate;
        await restarted.client.call('send', [{ type: 'user', content: 'First queued message' }]);
        await restarted.client.call('send', [{ type: 'user', content: 'Second queued message' }]);
        const receiving = alternative ? env.memberStarted.studio : env.memberStarted.mini.slice(1);
        expect(receiving).toHaveLength(1);
        expect(receiving[0].sends).toEqual([
          { type: 'user', content: 'First queued message' },
          { type: 'user', content: 'Second queued message' },
        ]);
        await restarted.client.close('close', 'navigation');
        await expect(replacement()).rejects.toThrow('handoff');
      } finally {
        releaseProbe?.();
        await env.owner.dispose();
        await Promise.all(Object.values(env.members).map(member => member.dispose()));
      }
    },
  );

  it.each(['stop', 'new-open', 'revoked'] as const)(
    'does not offer cold account recovery after %s during the initial candidate probe', async scenario => {
      const probeEntered = Promise.withResolvers<void>();
      const releaseProbe = Promise.withResolvers<void>();
      const originalError = '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts';
      const candidate = { kind: 'member', ...MEMBER_MINI } as const;
      let allowed = true;
      let executorOpens = 0;
      const env = setup({
        plans: [candidate],
        canSwitchMemberAccount: async () => {
          probeEntered.resolve();
          await releaseProbe.promise;
          return true;
        },
        owner: { modelAccess: { isAllowed: () => allowed } },
        mini: { beforeStart: async ({ options }) => {
          if (options.resumeSessionId) throw new AgentStartupStoppedError(new Error(originalError));
        } },
        intercept: async (_device, request, forward) => {
          if (request.op === 'open') executorOpens++;
          return forward();
        },
      });
      const opening = runId();
      const read = async (cursor: number) => {
        const result = parseRemoteAgentPollResult(await env.owner.handle(GUEST_A, {
          op: 'poll', runs: [{ runId: opening, cursor }], waitMs: 500,
        }));
        return result.runs[0]!;
      };
      try {
        const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
        await first.client.close('close', 'navigation');
        env.relay.plan.mockResolvedValue(candidate);
        await env.owner.handle(GUEST_A, {
          op: 'open', runId: opening, agentKind: 'claude-code', payload: { json: openPayload(SESSION, {
            acceptsGroupSwitch: true, options: { resumeSessionId: first.started.id },
          }) },
        });
        await Promise.race([
          probeEntered.promise,
          waitForStarted(env.owner, GUEST_A, opening).then(() => { throw new Error('unexpected successful resume'); }),
        ]);
        let successor: Awaited<ReturnType<typeof openAsGuest>> | undefined;
        if (scenario === 'stop') {
          await env.owner.handle(GUEST_A, { op: 'close', runId: opening, mode: 'close', reason: 'navigation' });
        } else if (scenario === 'new-open') {
          successor = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
        } else allowed = false;

        releaseProbe.resolve();
        const items: Array<ReturnType<typeof parseRemoteAgentStreamItem>> = [];
        let cursor = 0;
        const splitter = new LineSplitter(64 * 1024 * 1024);
        await vi.waitFor(async () => {
          const run = await read(cursor);
          cursor = run.cursor;
          const lines = splitter.push(Buffer.from(run.data ?? '', 'base64'));
          items.push(...lines.map(line => parseRemoteAgentStreamItem(line)));
          expect(run.done).toBe(true);
        });
        expect(items).not.toContainEqual(expect.objectContaining({ t: 'state',
          state: expect.objectContaining({ providerGroupSwitch: expect.any(String) }) }));
        if (scenario !== 'stop') expect(items).toContainEqual(expect.objectContaining({ t: 'start-failed',
          error: expect.objectContaining({ message: originalError }) }));
        expect(env.relay.plan.mock.calls.every(([input]) => input.onlyMember === undefined)).toBe(true);
        expect(executorOpens).toBe(scenario === 'new-open' ? 3 : 2);
        await successor?.client.close('close', 'navigation');
      } finally {
        releaseProbe.resolve();
        await env.owner.dispose();
        await Promise.all(Object.values(env.members).map(member => member.dispose()));
      }
    },
  );

  it('renews only the current member connection while a guest walk prompt is open', async () => {
    const observed: Array<{ connId: string; requestId: number }> = [];
    const env = setup({ intercept: async (_device, request, forward) => {
      if (request.op === 'poll') {
        for (const run of request.runs as Array<{ walkApproval?: (typeof observed)[number] }>) {
          if (run.walkApproval) observed.push(run.walkApproval);
        }
      }
      return forward();
    } });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION), {
      walkApproval: () => ({ connId: 'r1-c2', requestId: 81 }),
    });
    try {
      for (let i = 0; i < 2; i++) {
        env.memberStarted.mini[0].emit({ type: 'status', source: 'claude-code', data: { status: 'poll' } });
        await waitFor(() => observed.length > i);
      }
      expect(observed).toContainEqual({ connId: 'c2', requestId: 81 });
      expect(observed.every(entry => entry.connId === 'c2' && entry.requestId === 81)).toBe(true);
    } finally {
      await guest.client.close('close', 'navigation');
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it('delivers a member EOF to the unfinished guest turn even after an idle snapshot', async () => {
    let interrupt = false;
    const env = setup({
      mini: { onSend: record => { record.running = true; } },
      intercept: async (device, request, forward) => {
        const result = await forward();
        if (device !== 'mini' || request.op !== 'poll' || !interrupt) return result;
        interrupt = false;
        const data = Buffer.from(JSON.stringify({ t: 'state', state: { turnRunning: false } }) + '\n');
        return { runs: (request.runs as Array<{ runId: string; cursor: number }>).map(run => ({
          ...run, cursor: run.cursor + data.length, data: data.toString('base64'), done: true,
        })) };
      },
    });
    let controller: ReturnType<typeof createRemoteAgentHandle> | undefined;
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }), {
      onEvent: event => controller?.onEvent(event),
      onState: state => controller?.onState(state),
      onClosed: (reason, error) => controller?.onClosed(reason, error?.message, guest.client.runId),
    });
    controller = createRemoteAgentHandle({
      client: guest.client, started: parseStartedInfo(guest.started, 'claude-code'),
      workspace: new ExecutorWorkspace({ workingDir: root }),
      recordApproval() {}, newId: runId, dispose: async () => undefined,
    });
    try {
      await controller.handle.send({ type: 'user', content: 'work once' });
      interrupt = true;
      env.memberStarted.mini[0].emit({ type: 'status', source: 'claude-code', data: { status: 'wake-poll' } });
      const seen: AgentEvent[] = [];
      for await (const event of controller.handle.events()) seen.push(event);
      expect(seen.filter(event => event.type === 'error')).toEqual([expect.objectContaining({
        data: expect.objectContaining({ reason: 'remote_agent_closed', remoteCloseReason: 'ended', remoteRunId: guest.client.runId }),
      })]);
      expect(guest.closedReason()).toBe('ended');
      expect(env.memberStarted.mini[0].sends).toHaveLength(1);
      expect(env.relay.plan).toHaveBeenCalledTimes(2);
      expect(env.relay.noteRunFailure).toHaveBeenCalledOnce();
      expect(env.relay.noteRunFailure.mock.calls[0][2]).toMatchObject({ reason: 'remote_agent_closed' });
      expect(switchTokenIn(guest.stream)).toBeUndefined();
    } finally {
      await controller.handle.close({ reason: 'navigation' });
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  const signedOutProvider: ProviderView = {
    id: 'shared-provider', name: 'Shared', source: 'builtin', auth: { method: 'none' },
    connected: false, agents: ['claude-code'],
    models: { 'claude-code': ['claude-opus', 'claude-sonnet'].map(id => ({
      id, name: id, contextWindow: 200_000, efforts: [], defaultEffort: null,
    })) },
    routing: { 'claude-code': { upstream: 'https://example.invalid', authStrategy: 'none' } },
  };
  const signedOutResolver = (allowed = true): NonNullable<Parameters<typeof createRemoteAgentHost>[0]['providerAccess']>['resolve'] =>
    async (kind, model, providerId, _controller, _sessionId, context) => resolveGuestProviderId(
      [signedOutProvider], 'shared-provider', () => allowed, kind, model, providerId, context,
    );

  it('starts and sends through a signed-out group computer using the real provider resolver', async () => {
    const env = setup({ owner: { resolveProvider: signedOutResolver() } });
    try {
      const { client } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
      await client.call('send', [{ content: 'hello', attachments: [] }, {}]);
      expect(env.ownerStarted).toHaveLength(0);
      expect(env.memberStarted.mini[0].sends).toHaveLength(1);
      await client.close('close', 'navigation');
    } finally {
      for (const host of [env.owner, ...Object.values(env.members)]) {
        await host.abortAll();
        await host.dispose();
      }
    }
  });

  it.each(['model', 'fork'] as const)('performs %s on the executor through a signed-out coordinator', async operation => {
    const env = setup({ owner: { resolveProvider: signedOutResolver() } });
    try {
      const { client, started } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
      if (operation === 'model') {
        await expect(client.call('requiresModelSwitchRebuild', ['not-shared', { contextWindowBudget: null }]))
          .rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
        await expect(client.call('requiresModelSwitchRebuild', ['claude-sonnet', {
          providerId: 'shared-provider', contextWindowBudget: null,
        }])).resolves.toBe(false);
        expect(env.memberStarted.mini[0].modelProbes).toEqual([
          ['claude-sonnet', { providerId: 'anthropic-2', contextWindowBudget: null }],
        ]);
        await expect(client.call('setModel', ['not-shared', {}])).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
        expect(env.memberStarted.mini[0].modelChanges).toHaveLength(0);
        await client.call('setModel', ['claude-sonnet', {}]);
        expect(env.memberStarted.mini[0].modelChanges).toEqual([['claude-sonnet', { providerId: 'anthropic-2' }]]);
      } else {
        const fork = await env.owner.handle(GUEST_A, { op: 'fork', sourceSessionId: SESSION,
          newSessionId: 'signed-out-fork', agentKind: 'claude-code', sourceSdkSessionId: started.id,
          model: 'claude-opus', providerId: 'shared-provider' }) as { newSdkSessionId: string };
        expect(fork.newSdkSessionId).toBe(`${started.id}-fork`);
        const child = await openAsGuest(env, GUEST_A, openPayload('signed-out-fork', {
          options: { resumeSessionId: fork.newSdkSessionId },
        }));
        expect(env.memberStarted.mini[1].input.options.resumeSessionId).toBe(fork.newSdkSessionId);
        await child.client.close('close', 'navigation');
      }
      await client.call('send', [{ content: 'after change', attachments: [] }, {}]);
      expect(env.memberStarted.mini[0].sends).toHaveLength(1);
      expect(env.ownerStarted).toHaveLength(0);
      await client.close('close', 'navigation');
    } finally {
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); await host.dispose(); }
    }
  });

  it('keeps a local fork on the raw login check after the coordinator signs out', async () => {
    let connected = true;
    const env = setup({ plans: [{ kind: 'local' }], owner: {
      resolveProvider: async (kind, model, providerId, _controller, _sessionId, context) => resolveGuestProviderId(
        [{ ...signedOutProvider, connected }], 'shared-provider', () => true, kind, model, providerId, context,
      ),
    } });
    try {
      const { client, started } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
      connected = false;
      await expect(client.call('setModel', ['claude-sonnet', {}])).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
      expect(env.ownerStarted[0].modelChanges).toHaveLength(0);
      await expect(env.owner.handle(GUEST_A, { op: 'fork', sourceSessionId: SESSION,
        newSessionId: 'local-fork', agentKind: 'claude-code', sourceSdkSessionId: started.id,
        model: 'claude-opus', providerId: 'shared-provider' })).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
      await client.close('close', 'navigation');
    } finally {
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); await host.dispose(); }
    }
  });

  it.each([
    ['local', {}, true, 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED'],
    ['no-group', {}, true, 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED'],
    ['unavailable', {}, true, 'REMOTE_AGENT_UNAVAILABLE'],
    ['fallback', {}, true, 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED'],
    ['assigned', { groupAssigned: true }, true, 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED'],
    ['relayed', { relay: relayKeyFor(GUEST_A) }, true, 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED'],
    ['model', { options: { model: 'not-shared' } }, true, 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED'],
    ['revoked', {}, false, 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED'],
  ] as const)('rejects a signed-out group startup at the %s boundary', async (boundary, extra, allowed, code) => {
    const release = vi.fn();
    const local: GroupRelayPlan = { kind: 'local', load: { setRunning: vi.fn(), release } };
    const plans: GroupRelayPlan[] = boundary === 'local'
      ? [local]
      : boundary === 'fallback' ? [{ kind: 'member', ...MEMBER_MINI }, local]
      : boundary === 'unavailable' ? [{ kind: 'unavailable' }]
      : boundary === 'no-group' ? [] : [{ kind: 'member', ...MEMBER_MINI }];
    const env = setup({ plans, owner: { resolveProvider: signedOutResolver(allowed) },
      mini: { failStart: boundary === 'fallback' } });
    try {
      await expect(openAsGuest(env, GUEST_A, openPayload(SESSION, extra))).rejects.toThrow(code);
      expect(env.ownerStarted).toHaveLength(0);
      expect(env.memberStarted.mini).toHaveLength(0);
      if (boundary === 'local' || boundary === 'fallback') expect(release).toHaveBeenCalledOnce();
    } finally {
      for (const host of [env.owner, ...Object.values(env.members)]) {
        await host.abortAll();
        await host.dispose();
      }
    }
  });

  it('forwards an intentional member disconnect without offering a group switch', async () => {
    const env = setup({ plans: [{ kind: 'member', ...MEMBER_MINI }] });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    try {
      await guest.client.call('send', [{ content: 'run' }, {}]);
      await env.members.mini.abortAll('navigation');
      await waitFor(() => guest.isClosed());
      expect(guest.closedReason()).toBe('controller-disconnected');
      expect(switchTokenIn(guest.stream)).toBeUndefined();
      expect(env.relay.noteRunFailure).not.toHaveBeenCalled();
      expect(env.relay.plan).toHaveBeenCalledTimes(1);
    } finally {
      await guest.client.close('close', 'navigation');
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });

  it('does not let a group relay discard external application isolation on an older member', async () => {
    const env = setup({ intercept: async (_device, request, forward) => {
      const result = await forward();
      if (request.op === 'caps') delete (result as { localApplication?: boolean }).localApplication;
      return result;
    } });
    try {
      await expect(openAsGuest(env, GUEST_A, openPayload(SESSION, {
        options: { localApplication: { mcpName: 'hhh', hostToolsOnly: true, storageKey: 'a'.repeat(64) } }, mcpServers: ['hhh'],
      }))).rejects.toThrow();
      expect(env.memberStarted.mini).toHaveLength(0);
      expect(env.memberStarted.studio).toHaveLength(0);
    } finally { await env.owner.dispose(); await Promise.all(Object.values(env.members).map(member => member.dispose())); }
  });
  it('forwards the first local hold with the process startup reply to the group member', async () => {
    let forwarded: Record<string, unknown> | undefined;
    const env = setup({ intercept: async (_device, request, forward) => {
      if (request.op === 'push') forwarded = request;
      return forward();
    } });
    const { client } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    try {
      await env.owner.handle(GUEST_A, {
        op: 'push', runId: client.runId, seq: 1, hold: true,
        frames: [{ connId: relayConnId(1, 'exec-1'), kind: 'message', data: '{"id":1,"result":{}}' }],
      });
      await vi.waitFor(() => expect(forwarded).toBeDefined());
      expect(forwarded).toMatchObject({
        hold: true,
        frames: [{ connId: 'exec-1', kind: 'message', data: '{"id":1,"result":{}}' }],
      });
    } finally {
      await client.close('close', 'navigation');
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });

  it('projects the original member catalog and rechecks every child call across the relay', async () => {
    const allowed = new Set(['claude-opus']);
    const ledger = createProviderShareUsageStore(path.join(root, 'ratio-usage.json'));
    const record = (model: string, tokens: number) => ledger.record('share', GUEST_A, { providerId: 'shared-provider', kind: 'claude-code', memberKey: 'mini',
      samples: [{ model, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0, turns: 0 }] });
    record('claude-opus', 60); record('claude-sonnet', 140);
    const policy = { basis: 'member-input-output-7d' as const, enabled: true, recommendedModel: 'claude-sonnet',
      rules: [{ id: 'limit', models: ['claude-opus'], maxPercent: 50 }] };
    let executorAllowed = true;
    const binder = createGuestProviderRouteBinder({
      readProviders: async () => [{ id: MEMBER_MINI.providerId, models: { 'claude-code': [
        { id: 'claude-opus' }, { id: 'claude-sonnet' },
      ] } }] as never,
      guestAccess: () => null, ownerAllowed: () => true, providerAllowed: () => executorAllowed,
      modelAccess: { allows: () => true, read: () => ({ models: null, providerModels: null }) },
    });
    const check = vi.fn((_provider: string, controller: string, model?: string) => {
      if (controller !== GUEST_A || (model && !allowed.has(model))) return false;
      const status = memberBudgetStatus(ledger.memberTokenSnapshot(new Set(['share']), 'shared-provider', GUEST_A), policy);
      if (model && status.rules.some(rule => rule.models.includes(model) && rule.blocked))
        throw new Error('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] Model share reached');
      return true;
    });
    const env = setup({ memberBinder: binder, owner: { modelAccess: {
      isAllowed: check, models: async () => [...allowed], restricted: () => true,
    } } });
    try {
      const { client } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
      try {
        const input = env.memberStarted.mini[0].input;
        expect(input.guestProvider!.modelIds).toEqual(['claude-opus']);
        const decision = async (model: string) => {
          const response = await fetch(input.tunnel.url + '/cindy/model-access', { method: 'POST',
            headers: { Authorization: 'Bearer ' + input.tunnel.token }, body: JSON.stringify({ model }) });
          return await response.json() as { allowed: boolean; code?: string };
        };
        const allows = async (model: string) => (await decision(model)).allowed;
        expect(await allows('claude-opus')).toBe(true);
        expect(await allows('claude-sonnet')).toBe(false);
        record('claude-opus', 200);
        expect(await decision('claude-opus')).toEqual({ allowed: false, code: 'REMOTE_AGENT_MEMBER_BUDGET_PAUSED' });
        await expect(client.call('send', [{ content: 'blocked', attachments: [] }, {}])).rejects.toThrow('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]');
        expect(env.memberStarted.mini[0].sends).toHaveLength(0);
        record('claude-sonnet', 200);
        expect(await allows('claude-opus')).toBe(true);
        await client.call('send', [{ content: 'resumed', attachments: [] }, {}]);
        expect(env.memberStarted.mini[0].sends).toHaveLength(1);
        allowed.clear();
        expect(await allows('claude-opus')).toBe(false);
        allowed.add('claude-opus');
        expect(await allows('claude-opus')).toBe(true);
        executorAllowed = false;
        expect(await allows('claude-opus')).toBe(false);
      } finally { await client.close('close', 'navigation'); }
    } finally {
      await ledger.flush();
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });

  it.each([true, false])('handles a legacy executor with restricted=%s and stops it when new restrictions appear', async restrictedAtStart => {
    let restricted = restrictedAtStart;
    const env = setup({
      plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }],
      owner: { modelAccess: { models: async () => ['claude-opus'], restricted: () => restricted } },
      intercept: async (id, request, forward) => {
        const result = await forward();
        return id === 'mini' && request.op === 'caps' ? { ...(result as object), relayModelAccess: undefined } : result;
      },
    });
    try {
      const { client } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
      try {
        expect(env.memberStarted.mini).toHaveLength(restrictedAtStart ? 0 : 1);
        expect(env.memberStarted.studio).toHaveLength(restrictedAtStart ? 1 : 0);
        restricted = true;
        await env.owner.revalidateModelAccess();
        expect(env.owner.runCount()).toBe(restrictedAtStart ? 1 : 0);
      } finally { await client.close('close', 'navigation'); }
    } finally { for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); } }
  });
  it('starts and releases a same-account group relay through the production guest binder', async () => {
    const binder = createGuestProviderRouteBinder({
      readProviders: async () => [],
      guestAccess: () => null,
      ownerAllowed: controller => controller === OWNER_DEVICE,
      providerAllowed: provider => provider === MEMBER_MINI.providerId,
      modelAccess: { allows: () => true, read: () => ({ models: null, providerModels: null }) },
    });
    const env = setup({ memberBinder: binder });
    try {
      const { client } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
      try {
        const input = env.memberStarted.mini[0].input;
        expect(input.guest).toBe(true);
        expect(input.guestHome).toContain(path.join('mini', 'guest-homes'));
        const token = input.guestProvider!.routeToken;
        expect(guestProviderRouteForToken(token)).toEqual({ sessionId: input.hostSessionId, providerId: MEMBER_MINI.providerId });
        await client.call('send', [{ content: 'hello', attachments: [] }, {}]);
        expect(env.memberStarted.mini[0].sends).toHaveLength(1);
        await client.close('close', 'navigation');
        await vi.waitFor(() => expect(guestProviderRouteForToken(token)).toBeNull());
      } finally { await client.close('close', 'navigation'); }
    } finally {
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });

  it('forks and resumes on the original member without allocating another group member', async () => {
    const env = setup({ owner: { isAgentAvailable: () => false } });
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    const request = { op: 'fork', sourceSessionId: SESSION, newSessionId: 'child-task',
      agentKind: 'claude-code', sourceSdkSessionId: first.started.id, model: 'claude-opus', upToMessageId: 'old' };
    await first.client.close('close', 'navigation');
    const child = await env.owner.handle(GUEST_A, request) as { newSdkSessionId: string; uuidMap: unknown };
    expect(child).toEqual({ newSdkSessionId: `${first.started.id}-fork`, uuidMap: [['old', 'new']] });
    await expect(env.owner.handle(GUEST_B, request)).rejects.toThrow('REMOTE_AGENT_INVALID');
    await expect(env.owner.handle(GUEST_A, { ...request, sourceSessionId: 'child-task',
      newSessionId: 'grandchild-task', sourceSdkSessionId: child.newSdkSessionId }))
      .resolves.toMatchObject({ newSdkSessionId: `${child.newSdkSessionId}-fork` });
    const resumed = await openAsGuest(env, GUEST_A, openPayload('child-task', { options: { resumeSessionId: child.newSdkSessionId } }));
    expect(env.memberStarted.mini[1].input.options.resumeSessionId).toBe(child.newSdkSessionId);
    expect(env.relay.plan).toHaveBeenCalledTimes(1);
    await resumed.client.close('close', 'navigation');
  });
  it('masks a member whose agent became unavailable before a guest fork', async () => {
    let available = true;
    const env = setup({ mini: { isAgentAvailable: () => available } });
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    await first.client.close('close', 'navigation');
    available = false;
    await expect(env.owner.handle(GUEST_A, { op: 'fork', sourceSessionId: SESSION, newSessionId: 'child-task',
      agentKind: 'claude-code', sourceSdkSessionId: first.started.id, model: 'claude-opus', upToMessageId: 'old',
      acceptsForkFailed: true })).rejects.toThrow(/^\[REMOTE_AGENT_UNAVAILABLE\]/);
  });
  it('hands a shared user’s new task to the chosen computer, which runs it isolated as a shared user', async () => {
    const env = setup();
    const { client, started } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    expect(env.ownerStarted).toHaveLength(0);
    expect(env.memberStarted.mini).toHaveLength(1);
    const input = env.memberStarted.mini[0].input;
    expect(input.guest).toBe(true);
    expect(input.guestProvider?.providerId).toBe('anthropic-2');
    expect(input.options.providerId).toBe('anthropic-2');
    expect(input.hostSessionId).not.toBe(hostSessionIdFor(OWNER_DEVICE, SESSION));
    expect(input.guestHome).toContain(path.join('mini', 'guest-homes'));
    expect(started.id).toBe(`sdk-mini-${input.hostSessionId}`);
    await client.call('send', [{ content: 'hello', attachments: [] }, {}]);
    expect(env.memberStarted.mini[0].sends).toHaveLength(1);
    expect(env.relay.trackRun).toHaveBeenCalledWith('shared-provider', MEMBER_MINI.memberKey);
    await client.close('close', 'navigation');
  });

  it('carries the upstream artifact identity and clear generation through the provider-group relay', async () => {
    let finishPreparation!: () => void;
    const waiting = new Promise<void>((resolve) => { finishPreparation = resolve; });
    const prepareImageEvent = vi.fn(async (_sessionId: string, event: AgentEvent) => { await waiting; return event; });
    const env = setup({ owner: { prepareImageEvent } });
    const { client, stream, isClosed } = await openAsGuest(env, GUEST_A, openPayload(SESSION, { imageDeliveryEpoch: 123, acceptsImageDeliveryReceipts: true }));
    try {
      env.memberStarted.mini[0].emit({ type: 'image', source: 'codex', data: { kind: 'generation', blockId: 'image', deliveryEpoch: 999, url: 'data:image/png;base64,bytes' } } as AgentEvent);
      env.memberStarted.mini[0].end();
      await vi.waitFor(() => expect(prepareImageEvent).toHaveBeenCalledTimes(1));
      expect(isClosed()).toBe(false);
      finishPreparation();
      const call = prepareImageEvent.mock.calls[0] as unknown as [string, AgentEvent, { agentDeviceId: string; sessionId: string; relay: string }, boolean];
      expect(call[3]).toBe(true);
      expect(call[0]).toBe(hostSessionIdFor(GUEST_A, SESSION));
      expect(call[1].data).toMatchObject({ deliveryEpoch: 123 });
      expect(call[2]).toMatchObject({ agentDeviceId: 'mini', relay: relayKeyFor(GUEST_A) });
      const imageArtifacts = vi.fn(async (_sessionId: string) => ({ ok: true }));
      const member = fakeAgentHost('release-member', [], { trust: () => 'owner', imageArtifacts });
      try {
        await member.handle(OWNER_DEVICE, { op: 'images', ...call[2], action: 'release', imageId: 'a'.repeat(64) });
        expect(imageArtifacts.mock.calls[0]?.[0]).toBe(env.memberStarted.mini[0].input.hostSessionId);
        await member.handle('other-owner', { op: 'images', ...call[2], action: 'release', imageId: 'a'.repeat(64) });
        expect(imageArtifacts.mock.calls[1]?.[0]).not.toBe(imageArtifacts.mock.calls[0]?.[0]);
      } finally { member.dispose(); }
      await vi.waitFor(() => expect(stream.some((item) => item.t === 'event' && item.event.type === 'image')).toBe(true));
    } finally { finishPreparation(); await client.close('close', 'navigation'); }
  });

  it('keeps two shared users apart on the computer even with the same task id', async () => {
    const env = setup({ plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_MINI }] });
    const a = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    const b = await openAsGuest(env, GUEST_B, openPayload(SESSION));
    const [first, second] = env.memberStarted.mini.map((record) => record.input);
    expect(first.hostSessionId).not.toBe(second.hostSessionId);
    expect(first.guestHome).not.toBe(second.guestHome);
    await a.client.close('close', 'navigation');
    await b.client.close('close', 'navigation');
  });

  it('resumes only on the computer that ran the conversation, and never another shared user’s', async () => {
    const env = setup();
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    const nativeId = first.started.id as string;
    await first.client.close('close', 'navigation');
    await waitFor(() => env.members.mini.runCount() === 0);

    const resumed = await openAsGuest(env, GUEST_A, openPayload(SESSION, { options: { resumeSessionId: nativeId } }));
    expect(env.relay.plan).toHaveBeenCalledTimes(1);
    expect(env.memberStarted.mini).toHaveLength(2);
    expect(env.memberStarted.mini[1].input.options.resumeSessionId).toBe(nativeId);
    await resumed.client.close('close', 'navigation');

    await expect(openAsGuest(env, GUEST_B, openPayload(SESSION, { options: { resumeSessionId: nativeId } })))
      .rejects.toThrow(/cannot be resumed/);
  });

  it('moves on to the next computer when the first cannot isolate shared users', async () => {
    const env = setup({ miniCapable: false, plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }] });
    const { client } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    expect(env.memberStarted.mini).toHaveLength(0);
    expect(env.memberStarted.studio).toHaveLength(1);
    expect(env.relay.noteStartFailure).toHaveBeenCalledWith('shared-provider', MEMBER_MINI, expect.any(Error), 'claude-opus');
    expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({ exclude: new Set([MEMBER_MINI.memberKey]) }));
    const archive = { op: 'worker-archive', sessionId: relaySessionIdFor(GUEST_A, SESSION) };
    await expect(env.owner.handle(GUEST_A, { ...archive, sessionId: SESSION })).rejects.toThrow(/cannot be confirmed/);
    await expect(env.members.mini.handle(OWNER_DEVICE, archive)).rejects.toThrow(/cannot be confirmed/);
    await client.close('close', 'navigation');
    const successor = runId();
    await env.members.mini.handle(OWNER_DEVICE, { op: 'open', runId: successor, agentKind: 'claude-code',
      payload: { json: openPayload(archive.sessionId) } });
    await waitForStarted(env.members.mini, OWNER_DEVICE, successor);
    await expect(env.members.mini.handle(OWNER_DEVICE, { ...archive, runId: successor })).resolves.toMatchObject({ runtimeClosed: true });
  });

  it('moves on to the next computer when this computer was picked but its agent does not start', async () => {
    const env = setup({ owner: { failStart: true }, plans: [{ kind: 'local' }, { kind: 'member', ...MEMBER_MINI }] });
    const { client } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    expect(env.memberStarted.mini).toHaveLength(1);
    expect(env.relay.noteStartFailure).toHaveBeenCalledWith('shared-provider', expect.objectContaining({ memberKey: 'local' }), expect.any(Error), 'claude-opus');
    expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({ exclude: new Set(['local']) }));
    await client.close('close', 'navigation');
  });

  it.each(['local', 'remote', 'old-peer'] as const)('关闭自动换电脑后 %s 启动失败不尝试下一台', async (kind) => {
    const env = setup({
      ...(kind === 'local' ? { owner: { failStart: true } } : { mini: { failStart: true } }),
      ...(kind === 'old-peer' ? { miniCapable: false } : {}),
      plans: [kind === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }],
    });
    env.relay.noteStartFailure.mockImplementation(startFailurePolicy(false));
    await expect(openAsGuest(env, GUEST_A, openPayload(SESSION))).rejects.toThrow();
    expect(env.relay.noteStartFailure).toHaveBeenCalledTimes(1);
    expect(env.relay.plan).toHaveBeenCalledTimes(1);
    expect(env.memberStarted.studio).toHaveLength(0);
  });

  it.each(['INVALID_PARAMS', 'SESSION_RUNNING', 'PRECONDITION_FAILED'])(
    '中转启动的 %s 任务错误不会逐台重试', async (code) => {
      const env = setup({
        plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }],
        intercept: async (_device, request, forward) => {
          if (request.op === 'open') throw new Error(`[${code}] task cannot start`);
          return forward();
        },
      });
      env.relay.noteStartFailure.mockImplementation(startFailurePolicy(true));
      await expect(openAsGuest(env, GUEST_A, openPayload(SESSION))).rejects.toThrow(code);
      expect(env.relay.plan).toHaveBeenCalledTimes(1);
      expect(env.memberStarted.studio).toHaveLength(0);
    },
  );

  it('runs locally when the group picks this computer, and refuses when no computer can run it', async () => {
    const local = setup({ plans: [{ kind: 'local' }] });
    const { client } = await openAsGuest(local, GUEST_A, openPayload(SESSION));
    expect(local.ownerStarted).toHaveLength(1);
    expect(local.ownerStarted[0].input.guest).toBe(true);
    await client.close('close', 'navigation');

    const none = setup({ plans: [{ kind: 'unavailable' }] });
    await expect(openAsGuest(none, GUEST_A, openPayload(SESSION))).rejects.toThrow(/REMOTE_AGENT_UNAVAILABLE/);

    const unavailable = setup({ plans: [
      { kind: 'unavailable', full: true },
      { kind: 'unavailable', usageLimit: { resetAtMs: 1794978600000 } },
      { kind: 'unavailable', cooling: { model: 'claude-fable-5-2', resetAtMs: 1794978600000 } },
    ] });
    await expect(openAsGuest(unavailable, GUEST_A, openPayload(SESSION))).rejects.toThrow('[REMOTE_AGENT_GROUP_FULL]');
    await expect(openAsGuest(unavailable, GUEST_B, openPayload(SESSION)))
      .rejects.toThrow(/^\[REMOTE_AGENT_GROUP_USAGE_LIMIT\].*resets_at: 1794978600000$/);
    await expect(openAsGuest(unavailable, GUEST_B, openPayload('session-cooling')))
      .rejects.toThrow(/^\[REMOTE_AGENT_GROUP_COOLING\][\s\S]*model=claude-fable-5-2[\s\S]*resetAtMs=1794978600000$/);
    expect(unavailable.ownerStarted).toHaveLength(0);
  });

  it('asks the computer to forget a removed shared user, and the computer clears only that user', async () => {
    const env = setup({ plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_MINI }] });
    const a = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    const b = await openAsGuest(env, GUEST_B, openPayload(SESSION));
    const homeA = env.memberStarted.mini[0].input.guestHome!;
    const homeB = env.memberStarted.mini[1].input.guestHome!;
    expect(fs.existsSync(homeA) && fs.existsSync(homeB)).toBe(true);
    await env.owner.purgeControllers((controller) => controller === GUEST_A);
    await waitForGuestPurge(GUEST_A, env);
    expect(fs.existsSync(homeA)).toBe(false);
    expect(env.relay.forget).toHaveBeenCalledWith('mini', relayKeyFor(GUEST_A));
    expect(fs.existsSync(homeB)).toBe(true);
    await env.members.mini.handle('someone-else', { op: 'forget', relay: relayKeyFor(GUEST_B) });
    expect(fs.existsSync(homeB)).toBe(true);
    await b.client.close('close', 'navigation');
    void a;
  });

  it('locates only for guests, preserves legacy O tasks, and claims a fresh fallback', async () => {
    const started: Started[] = [];
    const locate = vi.fn(async () => null);
    const allocate = vi.fn(async () => ({ deviceId: 'member', generation: runId() }));
    const acceptRelay = vi.fn(async () => undefined);
    const direct = {
      ownerScope: () => 'account', locate, allocate, acceptRelay,
      status: () => undefined, release: async () => undefined, switch: async () => ({}),
      sessionAllowed: () => true, sessionDelegated: () => false,
      usage: () => undefined, delegate: async () => true, forget: () => true,
    };
    const makeHost = () => fakeAgentHost('legacy-location', started, {
      trust: (controller) => controller === OWNER_DEVICE ? 'owner' : 'guest', directGuestExecution: direct,
    });
    let host = makeHost();
    try {
      await expect(host.handle(OWNER_DEVICE, { op: 'direct-locate', sessionId: SESSION })).rejects.toThrow('REMOTE_AGENT_INVALID');
      expect(locate).not.toHaveBeenCalled();
      expect(await host.handle(GUEST_A, { op: 'direct-locate', sessionId: SESSION })).toBeNull();
      await host.handle(GUEST_A, { op: 'open', runId: runId(), agentKind: 'claude-code',
        payload: { json: openPayload(SESSION) } });
      await waitFor(() => started.length === 1);
      expect(acceptRelay).toHaveBeenCalledWith(GUEST_A, SESSION, false);
      const request = { op: 'allocate', agentKind: 'claude-code', model: 'claude-opus', sessionId: SESSION };
      expect(await host.handle(GUEST_A, request)).toBeNull();
      expect(allocate).not.toHaveBeenCalled();
      await host.abortAll();
      host.dispose();
      host = makeHost();
      expect(await host.handle(GUEST_A, request)).toBeNull();
      expect(allocate).not.toHaveBeenCalled();
      expect(await host.handle(GUEST_B, request)).toMatchObject({ deviceId: 'member' });
      expect(allocate).toHaveBeenCalledTimes(1);
    } finally {
      await host.abortAll();
      host.dispose();
    }
  });

  it('opens and sends as a scoped pool guest, bills the source member and refuses a revoked approval', async () => {
    const resourceId = 'pool-00000000-0000-4000-8000-000000000000';
    const controller = providerShareGuestPeer(resourceId, 'C', 'C1');
    const upstream = providerShareGuestPeer('share-b', 'A', 'A1');
    const record = vi.fn();
    const decision = { id: 'approval', decidedAt: 1, key: 'consent', shareId: 'share-b', memberId: 'A', deviceId: 'A1', state: 'approved' };
    const scope = { memberId: 'C', memberVersion: 2, guestSubject: 'c-subject' };
    configureAgentNetPoolGuests({
      owner: () => 'B', host: () => 'B1', network: () => 'network-b', approvals: () => [decision],
      source: peer => peer === upstream ? { shareId: 'share-b', memberId: 'A', providerId: 'served-by-b' } : null,
      proof: () => ({ kind: 'provider-share', resourceId, guestDeviceId: 'C1', networkId: 'network-b',
        hostDeviceId: 'B1', scope, expiresAt: Date.now() + 60_000 } as Delegation),
      revoke: () => {},
    });
    setAgentNetPoolGuests('share-b', [{ ...scope, resourceId, sourceMemberId: 'A', sourceDeviceId: 'A1',
      generation: 'approval-1', key: decision.key, limit: 1, models: ['claude-opus'] }]);
    const started: Started[] = [];
    const owner = fakeAgentHost('pool-source', started, {
      trust: () => 'guest',
      capturePoolGuestExecution: peer => capturePoolExecution(peer, record),
      resolveProvider: async (_, model, _id, peer) => poolModelAllowed(peer, model) ? agentNetPoolGuest(peer)?.access.providerId ?? null : null,
      directGuestExecution: {
        ownerScope: () => 'B', allocate: async () => null, status: () => {}, release: async () => {},
        switch: async () => ({}), usage: () => {}, delegate: async () => false, forget: () => false,
        sessionAllowed: peer => !!agentNetPoolGuest(peer), sessionDelegated: peer => !!agentNetPoolGuest(peer),
        beginDelegatedTurn: async (peer, _session, _execution, complete) => beginPoolTurn(peer, complete),
      },
    });
    try {
      const { client } = await openAsGuest({ owner }, controller, openPayload('isolated'));
      await client.call('send', [{ content: 'a scoped message', attachments: [] }, {}]);
      expect(started[0].input.hostSessionId).toBe(hostSessionIdFor(controller, 'isolated'));
      expect(started[0].input.hostSessionId).not.toBe(hostSessionIdFor(upstream, 'isolated'));
      expect(started[0].sends).toHaveLength(1);
      started[0].emit({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
      await waitFor(() => record.mock.calls.length > 0);
      expect(record).toHaveBeenCalledWith('share-b', 'A', expect.objectContaining({ providerId: 'served-by-b' }));
      decision.state = 'rejected';
      await expect(client.call('send', [{ content: 'blocked', attachments: [] }, {}])).rejects.toThrow();
      expect(started[0].sends).toHaveLength(1);
      await client.close('close', 'navigation');
    } finally {
      await owner.dispose();
      configureAgentNetPoolGuests(null);
    }
  });

  it('forgets only the direct guest delegated by this owner, including after the lease is gone', async () => {
    const started: Started[] = [];
    const purge = vi.fn(async () => undefined);
    const peer = providerShareGuestPeer('share-a', 'member-a', 'guest-pc');
    const other = providerShareGuestPeer('share-b', 'member-b', 'other-pc');
    let ownerGeneration = 1;
    const directSessions = new Map<string, Set<string>>();
    const makeHost = () => fakeAgentHost('direct-member', started, {
      trust: (controller) => isProviderSharePeer(controller) ? 'guest' : 'owner', purge,
      captureOwner: () => ({ ownerScopeKey: `account-one:${ownerGeneration}` }),
      directGuestExecution: {
        ownerScope: () => 'account-one',
        allocate: async () => null, status: () => undefined, release: async () => undefined,
        switch: async () => ({}),
        sessionAllowed: (controller, sessionId) => directSessions.get(controller)?.has(sessionId) === true,
        sessionDelegated: (controller, sessionId) => directSessions.get(controller)?.has(sessionId) === true,
        usage: () => undefined,
        delegate: async (_owner, request) => {
          const key = providerShareGuestPeer(request.shareId, request.memberId, request.guestDeviceId);
          const sessions = directSessions.get(key) ?? new Set<string>();
          sessions.add(request.sessionId);
          directSessions.set(key, sessions);
          return true;
        },
        forget: (_owner, controller) => { directSessions.delete(controller); return true; },
      },
    });
    let host = makeHost();
    const grant = (shareId: string, memberId: string, guestDeviceId: string, cleanupEpoch = 1,
      sessionId = 'task-direct') => ({
      op: 'delegate' as const, action: 'grant' as const, shareId, memberId, guestDeviceId,
      sessionId, providerId: 'shared-provider', model: 'claude-opus',
      generation: '11111111-1111-4111-8111-111111111111', cleanupEpoch,
    });
    const open = (controller: string, sessionId: string, extra: Record<string, unknown> = {}, id = runId()) =>
      host.handle(controller, { op: 'open', runId: id, agentKind: 'claude-code',
        payload: { json: openPayload(sessionId, extra) } });
    try {
      const directRunId = runId(), relayRunId = runId();
      await host.handle(OWNER_DEVICE, grant('share-a', 'member-a', 'guest-pc'));
      await host.handle(OWNER_DEVICE, grant('share-b', 'member-b', 'other-pc', 1, 'task-other'));
      await open(peer, 'task-direct', {}, directRunId);
      await open(other, 'task-other');
      await open(peer, 'task-relay', { relay: relayKeyFor(peer) }, relayRunId);
      await waitFor(() => started.length === 3);
      const directHome = started.find((item) => item.input.hostSessionId === hostSessionIdFor(peer, 'task-direct'))!.input.guestHome!;
      const otherHome = started.find((item) => item.input.hostSessionId === hostSessionIdFor(other, 'task-other'))!.input.guestHome!;
      const relayScope = `${peer}\0relay:${relayKeyFor(peer)}`;
      const relayHome = started.find((item) => item.input.hostSessionId === hostSessionIdFor(relayScope, 'task-relay'))!.input.guestHome!;
      const peerHash = createHash('sha256').update(peer).digest('hex').slice(0, 16);
      const base = path.join(root, 'direct-member');
      const directWorkspace = path.join(base, 'workspaces', peerHash, hostSessionIdFor(peer, 'task-direct'));
      const directAttachments = path.join(base, 'attachments', peerHash, directRunId);
      const relayWorkspace = path.join(base, 'workspaces', peerHash, hostSessionIdFor(relayScope, 'task-relay'));
      const relayAttachments = path.join(base, 'attachments', peerHash, relayRunId);
      host.dispose();
      await waitFor(() => !fs.existsSync(directWorkspace) && !fs.existsSync(relayWorkspace)
        && !fs.existsSync(directAttachments) && !fs.existsSync(relayAttachments));
      directSessions.clear();
      host = makeHost();
      for (const dir of [directHome, otherHome, relayHome, directWorkspace, directAttachments,
        relayWorkspace, relayAttachments]) fs.mkdirSync(dir, { recursive: true });
      const forget = { op: 'forget', directGuest: { shareId: 'share-a', memberId: 'member-a',
        guestDeviceId: 'guest-pc', forgetId: '22222222-2222-4222-8222-222222222222', cleanupEpoch: 1 } };
      await expect(host.handle('other-owner', forget)).rejects.toThrow('REMOTE_AGENT_INVALID');
      await expect(host.handle(peer, forget)).rejects.toThrow('REMOTE_AGENT_INVALID');
      ownerGeneration = 2;
      await host.handle(OWNER_DEVICE, forget);
      expect(purge).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(directHome)).toBe(false);
      expect(fs.existsSync(otherHome)).toBe(true);
      expect(fs.existsSync(relayHome)).toBe(true);
      expect(fs.existsSync(directWorkspace)).toBe(false);
      expect(fs.existsSync(directAttachments)).toBe(false);
      expect(fs.existsSync(relayWorkspace)).toBe(true);
      expect(fs.existsSync(relayAttachments)).toBe(true);
      expect(purge).toHaveBeenCalledWith(expect.arrayContaining([hostSessionIdFor(peer, 'task-direct')]),
        expect.arrayContaining([expect.stringContaining('sdk-direct-member')]));
      await host.handle(OWNER_DEVICE, forget);
      expect(purge).toHaveBeenCalledTimes(1);
      await host.handle(OWNER_DEVICE, grant('share-a', 'member-a', 'guest-pc', 2, 'task-new'));
      await open(peer, 'task-new');
      await waitFor(() => started.length === 4);
      const newHome = started.find((item) => item.input.hostSessionId === hostSessionIdFor(peer, 'task-new'))!.input.guestHome!;
      await host.handle(OWNER_DEVICE, forget);
      expect(fs.existsSync(newHome)).toBe(true);
      expect(purge).toHaveBeenCalledTimes(1);
    } finally {
      await host.dispose();
    }
  });

  it('acknowledges a repeated direct forget only after its tombstone is durable', async () => {
    const started: Started[] = [];
    const peer = providerShareGuestPeer('share-durable', 'member-durable', 'guest-pc');
    const sessions = new Set<string>();
    const purge = vi.fn(async () => undefined);
    const makeHost = () => fakeAgentHost('direct-forget-durable', started, {
      trust: (controller) => isProviderSharePeer(controller) ? 'guest' : 'owner', purge,
      directGuestExecution: {
        ownerScope: () => 'account-one',
        allocate: async () => null, status: () => undefined, release: async () => undefined,
        switch: async () => ({}), usage: () => undefined,
        sessionAllowed: (_controller, sessionId) => sessions.has(sessionId),
        sessionDelegated: (_controller, sessionId) => sessions.has(sessionId),
        delegate: async (_owner, request) => { sessions.add(request.sessionId); return true; },
        forget: () => { sessions.clear(); return true; },
      },
    });
    let host = makeHost();
    const grant = (sessionId: string, cleanupEpoch: number) => host.handle(OWNER_DEVICE, {
      op: 'delegate', action: 'grant', shareId: 'share-durable', memberId: 'member-durable', guestDeviceId: 'guest-pc',
      sessionId, cleanupEpoch, providerId: 'shared-provider', model: 'claude-opus',
      generation: '11111111-1111-4111-8111-111111111111',
    });
    const open = (sessionId: string, extra = {}) => host.handle(peer, {
      op: 'open', runId: runId(), agentKind: 'claude-code', payload: { json: openPayload(sessionId, extra) },
    });
    const indexFile = path.join(root, 'direct-forget-durable', 'guest-sessions.json');
    const readRecord = () => Object.values(JSON.parse(fs.readFileSync(indexFile, 'utf8')) as Record<string,
      { controller: string; nativeIds: string[]; hostSessionIds: string[]; cleanupEpoch: number; lastDirectForgetId?: string }>)
      .find((record) => record.controller === peer)!;
    const request = { op: 'forget', directGuest: { shareId: 'share-durable', memberId: 'member-durable',
      guestDeviceId: 'guest-pc', forgetId: '22222222-2222-4222-8222-222222222222', cleanupEpoch: 1 } };
    let acknowledgements = 0;
    const forget = () => host.handle(OWNER_DEVICE, request).then(() => { acknowledgements += 1; });
    const originalRename = fs.promises.rename.bind(fs.promises);
    let failRename = false;
    let failedWrites = 0;
    let nativeIdWritten: (() => void) | undefined;
    const nextNativeIdWrite = () => new Promise<void>((resolve) => { nativeIdWritten = resolve; });
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === indexFile && failRename) {
        failedWrites += 1;
        throw Object.assign(new Error('injected guest index rename failure'), { code: 'EIO' });
      }
      await originalRename(from, to);
      if (String(to) === indexFile && readRecord()?.nativeIds.length === 1) {
        nativeIdWritten?.();
        nativeIdWritten = undefined;
      }
    });
    try {
      await grant('old-task', 1);
      const oldNativeIdWritten = nextNativeIdWrite();
      await open('old-task');
      await oldNativeIdWritten;
      expect(started).toHaveLength(1);
      expect(readRecord().nativeIds).toHaveLength(1);
      const oldNative = readRecord().nativeIds[0];
      failRename = true;
      await expect(forget()).rejects.toThrow('injected guest index rename failure');
      await expect(forget()).rejects.toThrow('injected guest index rename failure');
      expect(acknowledgements).toBe(0);
      expect(failedWrites).toBe(2);
      expect(readRecord().nativeIds).toEqual([oldNative]);
      expect(readRecord().lastDirectForgetId).toBeUndefined();
      failRename = false;
      await forget();
      expect(acknowledgements).toBe(1);
      expect(readRecord()).toMatchObject({ hostSessionIds: [], nativeIds: [], cleanupEpoch: 1,
        lastDirectForgetId: request.directGuest.forgetId });
      const purges = purge.mock.calls.length;
      host.dispose();
      host = makeHost();
      await forget();
      expect(purge).toHaveBeenCalledTimes(purges);
      expect(readRecord().nativeIds).toEqual([]);
      await grant('new-task', 2);
      await expect(open('new-task', { options: { resumeSessionId: oldNative } })).rejects.toThrow('REMOTE_AGENT_INVALID');
      const newNativeIdWritten = nextNativeIdWrite();
      await open('new-task');
      await newNativeIdWritten;
      expect(started).toHaveLength(2);
      expect(readRecord().nativeIds).toHaveLength(1);
      await forget();
      expect(readRecord().cleanupEpoch).toBe(2);
      expect(readRecord().nativeIds).toEqual([`sdk-direct-forget-durable-${started[1].input.hostSessionId}`]);
      expect(fs.existsSync(started[1].input.guestHome!)).toBe(true);
    } finally {
      rename.mockRestore();
      await host.abortAll();
      host.dispose();
    }
  });

  it.each([false, true])('joins pending allocation retries without consuming other guests admission (failure=%s)', async failFirst => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const other = providerShareGuestPeer('share', 'member', 'other-guest');
    const allocation = { deviceId: 'executor', generation: '11111111-1111-4111-8111-111111111111', leaseDurationMs: 60_000 };
    let firstAttempt = true;
    const allocate = vi.fn(async (controller: string) => {
      if (controller === peer && firstAttempt) {
        firstAttempt = false;
        enter(); await gate;
        if (failFirst) throw new Error('authorization unavailable');
      }
      return allocation;
    });
    const host = fakeAgentHost('allocate-queue', [], { trust: () => 'guest', directGuestExecution: {
      ownerScope: () => 'owner', allocate, status() {}, release: async () => {},
      switch: async () => ({}), usage() {}, delegate: async () => false, forget: () => false,
      sessionAllowed: () => true, sessionDelegated: () => true,
    } });
    const request = { op: 'allocate', sessionId: 'task', agentKind: 'codex', model: 'model' };
    const head = Promise.allSettled([host.handle(peer, request)]);
    let duplicates: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await entered;
      duplicates = Promise.allSettled(Array.from({ length: 255 }, () => host.handle(peer, request)));
      await expect(host.handle(other, request)).resolves.toEqual({ ...allocation, directStatusBatch: true });
      release();
      const results = [...await head, ...await duplicates];
      expect(results.every(result => result.status === (failFirst ? 'rejected' : 'fulfilled'))).toBe(true);
      if (!failFirst) expect(results.every(result => result.status === 'fulfilled'
        && JSON.stringify(result.value) === JSON.stringify({ ...allocation, directStatusBatch: true }))).toBe(true);
      expect(allocate).toHaveBeenCalledTimes(2);
      await expect(host.handle(peer, request)).resolves.toEqual({ ...allocation, directStatusBatch: true });
      expect(allocate).toHaveBeenCalledTimes(3);
    } finally { release(); await head; await duplicates; await host.dispose(); }
  });

  it('does not join an allocation across changed arguments, a revocation or an account change', async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const order: string[] = [];
    let first = true;
    let ownerScope = 'owner';
    const host = fakeAgentHost('allocate-mutations', [], { trust: controller => controller === OWNER_DEVICE ? 'owner' : 'guest',
      directGuestExecution: {
        ownerScope: () => ownerScope,
        allocate: async (_controller, request) => {
          if (first) { first = false; enter(); await gate; }
          order.push(`allocate:${request.model}`);
          return null;
        },
        status() {}, release: async () => {}, switch: async () => ({}), usage() {}, forget: () => false,
        delegate: async () => { order.push('revoke'); return false; },
        sessionAllowed: () => true, sessionDelegated: () => true,
      },
    });
    const request = { op: 'allocate', sessionId: 'task', agentKind: 'codex', model: 'model' };
    const head = host.handle(peer, request);
    let waiting: Promise<unknown[]> | undefined;
    try {
      await entered;
      waiting = Promise.all([
        host.handle(peer, { ...request, model: 'other-model' }),
        host.handle(peer, request),
        host.handle(OWNER_DEVICE, { op: 'delegate', action: 'revoke', shareId: 'share', memberId: 'member',
          guestDeviceId: 'guest', providerId: 'provider', model: 'model', sessionId: 'task',
          generation: '11111111-1111-4111-8111-111111111111' }),
        host.handle(peer, request),
      ]);
      release(); await head; await waiting;
      expect(order).toEqual(['allocate:model', 'allocate:other-model', 'allocate:model', 'revoke', 'allocate:model']);
      first = true;
      const old = Promise.allSettled([host.handle(peer, request)]);
      ownerScope = 'another-owner';
      await expect(host.handle(peer, request)).resolves.toBeNull();
      expect(await old).toEqual([expect.objectContaining({ status: 'rejected' })]);
    } finally { release(); await head; await waiting; await host.dispose(); }
  });

  it.each(['allocate', 'revoke', 'forget'] as const)('does not join a queued %s from an older owner generation', async kind => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    let generation = 1;
    const mutate = vi.fn();
    const host = fakeAgentHost(`generation-${kind}`, [], {
      trust: controller => controller === OWNER_DEVICE ? 'owner' : 'guest',
      captureOwner: () => ({ generation }),
      isOwnerCurrent: captured => (captured as { generation: number }).generation === generation,
      directGuestExecution: {
        ownerScope: () => 'same-account',
        allocate: async (_controller, request) => {
          if (request.model === 'blocked') { enter(); await gate; }
          else mutate();
          return null;
        },
        delegate: async () => { mutate(); return false; },
        forget: () => { mutate(); return false; },
        status() {}, release: async () => {}, switch: async () => ({}), usage() {},
        sessionAllowed: () => true, sessionDelegated: () => false,
      },
    });
    const allocate = { op: 'allocate', sessionId: 'task', agentKind: 'claude-code', model: 'claude-opus' };
    const request = kind === 'allocate' ? allocate : kind === 'revoke'
      ? { op: 'delegate', action: 'revoke', shareId: 'share', memberId: 'member', guestDeviceId: 'guest',
        sessionId: 'task', providerId: 'provider', model: 'claude-opus', generation: '11111111-1111-4111-8111-111111111111' }
      : { op: 'forget', directGuest: { shareId: 'share', memberId: 'member', guestDeviceId: 'guest',
        forgetId: '22222222-2222-4222-8222-222222222222', cleanupEpoch: 1 } };
    const controller = kind === 'allocate' ? peer : OWNER_DEVICE;
    const head = host.handle(peer, { ...allocate, model: 'blocked' });
    let old: Promise<PromiseSettledResult<unknown>[]> | undefined;
    let current: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await entered;
      old = Promise.allSettled([host.handle(controller, request)]);
      generation += 1;
      current = Promise.allSettled([host.handle(controller, request), host.handle(controller, request)]);
      release(); await head;
      expect(await old).toEqual([expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({
        message: expect.stringContaining('direct guest account changed'),
      }) })]);
      expect((await current).map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(mutate).toHaveBeenCalledTimes(1);
      await host.handle(controller, request);
      expect(mutate).toHaveBeenCalledTimes(2);
    } finally { release(); await head; await old; await current; await host.abortAll(); await host.dispose(); }
  });

  it.each(['inline', 'uploaded', 'invalid-upload'] as const)('reserves a preparing %s open before another allocation', async mode => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const order: string[] = [];
    let allocations = 0;
    const host = fakeAgentHost(`allocate-open-${mode}`, [], { trust: () => 'guest', directGuestExecution: {
      ownerScope: () => 'owner',
      allocate: async () => {
        const attempt = ++allocations;
        if (attempt === 1) { enter(); await gate; }
        order.push(`allocate:${attempt}`);
        return null;
      },
      acceptDelegated: async () => { order.push('open'); },
      status() {}, release: async () => {}, switch: async () => ({}), usage() {},
      delegate: async () => false, forget: () => false,
      sessionAllowed: () => true, sessionDelegated: () => true,
    } });
    const uploadId = '33333333-3333-4333-8333-333333333333';
    const input = openPayload('task');
    const bytes = mode === 'invalid-upload' ? Buffer.from('invalid gzip') : gzipSync(Buffer.from(JSON.stringify(input)));
    if (mode !== 'inline') await host.handle(peer, { op: 'upload', uploadId, index: 0, data: bytes.toString('base64') });
    const request = { op: 'allocate', sessionId: 'task', agentKind: 'claude-code', model: 'claude-opus' };
    const head = host.handle(peer, request);
    let opening: Promise<PromiseSettledResult<unknown>[]> | undefined;
    let next: Promise<unknown> | undefined;
    try {
      await entered;
      opening = Promise.allSettled([host.handle(peer, { op: 'open', runId: runId(), agentKind: 'claude-code',
        payload: mode === 'inline' ? { json: input } : { uploadId, chunks: 1, bytes: bytes.length } })]);
      next = host.handle(peer, request);
      release(); await head; await next;
      const [opened] = await opening;
      expect(opened.status).toBe(mode === 'invalid-upload' ? 'rejected' : 'fulfilled');
      expect(order).toEqual(mode === 'invalid-upload' ? ['allocate:1', 'allocate:2'] : ['allocate:1', 'open', 'allocate:2']);
    } finally { release(); await head; await next; await opening; await host.abortAll(); await host.dispose(); }
  });

  it('keeps a decoded relay open out of the direct allocation critical section', async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const host = fakeAgentHost('allocate-relay-boundary', [], {
      trust: () => 'guest',
      resolveProvider: async () => { enter(); await gate; return 'shared-provider'; },
      directGuestExecution: {
        ownerScope: () => 'owner', allocate: async () => null, status() {}, release: async () => {},
        switch: async () => ({}), usage() {}, delegate: async () => false, forget: () => false,
        sessionAllowed: () => true, sessionDelegated: () => false,
      },
    });
    const opening = host.handle(peer, { op: 'open', runId: runId(), agentKind: 'claude-code',
      payload: { json: openPayload('relay-task', { relay: relayKeyFor(GUEST_A) }) } });
    try {
      await entered;
      await expect(host.handle(peer, { op: 'allocate', sessionId: 'direct-task', agentKind: 'claude-code', model: 'claude-opus' })).resolves.toBeNull();
    } finally { release(); await opening; await host.abortAll(); await host.dispose(); }
  });

  it.each(['gzip', 'json'] as const)('retires failed %s preparations while a prior mutation is still running', async mode => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const other = providerShareGuestPeer('share', 'member', 'other');
    const host = fakeAgentHost(`failed-preparation-${mode}`, [], { trust: () => 'guest', directGuestExecution: {
      ownerScope: () => 'owner',
      allocate: async controller => { if (controller === peer) { enter(); await gate; } return null; },
      status() {}, release: async () => {}, switch: async () => ({}), usage() {},
      delegate: async () => false, forget: () => false,
      sessionAllowed: () => true, sessionDelegated: () => false,
    } });
    const request = { op: 'allocate', sessionId: 'task', agentKind: 'claude-code', model: 'claude-opus' };
    const head = host.handle(peer, request);
    const uploadId = '33333333-3333-4333-8333-333333333333';
    const bytes = mode === 'gzip' ? Buffer.from('invalid gzip') : gzipSync(Buffer.from('{'));
    try {
      await entered;
      for (let i = 0; i < 255; i++) {
        await host.handle(peer, { op: 'upload', uploadId, index: 0, data: bytes.toString('base64') });
        await expect(host.handle(peer, { op: 'open', runId: runId(), agentKind: 'claude-code',
          payload: { uploadId, chunks: 1, bytes: bytes.length } })).rejects.toThrow();
      }
      await expect(host.handle(other, request)).resolves.toBeNull();
    } finally { release(); await head; await host.abortAll(); await host.dispose(); }
  });

  it('fences allocation receipts when a relay open bypasses the full direct queue', async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const peer = providerShareGuestPeer('share', 'member', 'guest');
    const other = providerShareGuestPeer('share', 'member', 'other');
    let first = true;
    const allocate = vi.fn(async (controller: string) => {
      if (first) { first = false; enter(); await gate; }
      else if (controller === other) await gate;
      return null;
    });
    const warn = vi.fn();
    const host = fakeAgentHost('full-relay-boundary', [], { trust: () => 'guest', log: { info: vi.fn(), warn }, directGuestExecution: {
      ownerScope: () => 'owner', allocate, status() {}, release: async () => {}, switch: async () => ({}), usage() {},
      delegate: async () => false, forget: () => false,
      sessionAllowed: () => true, sessionDelegated: () => false,
    } });
    const request = { op: 'allocate', sessionId: 'task', agentKind: 'claude-code', model: 'claude-opus' };
    const head = host.handle(peer, request);
    let fillers: Promise<unknown[]> | undefined;
    let later: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await entered;
      fillers = Promise.all(Array.from({ length: MAX_DIRECT_GUEST_OPERATIONS - 1 }, (_, i) => host.handle(other, { ...request, sessionId: `queued-${i}` })));
      const uploadId = '33333333-3333-4333-8333-333333333333';
      const bytes = Buffer.from('invalid gzip');
      await host.handle(peer, { op: 'upload', uploadId, index: 0, data: bytes.toString('base64') });
      await expect(host.handle(peer, { op: 'open', runId: runId(), agentKind: 'claude-code',
        payload: { uploadId, chunks: 1, bytes: bytes.length } })).rejects.toThrow();
      await host.handle(peer, { op: 'open', runId: runId(), agentKind: 'claude-code',
        payload: { json: openPayload('relay-task', { relay: relayKeyFor(GUEST_A) }) } });
      later = Promise.allSettled([host.handle(peer, request), host.handle(peer, { ...request, sessionId: 'task-2' })]);
      release(); await head; await fillers;
      expect(await later).toEqual([
        expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({
          message: expect.stringContaining('too many pending shared task operations'),
        }) }),
        expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({
          message: expect.stringContaining('too many pending shared task operations'),
        }) }),
      ]);
      const queueWarns = warn.mock.calls.filter(([msg]) => msg === 'remote agent direct guest operation queue is full');
      expect(queueWarns).toHaveLength(1);
      expect(queueWarns[0][1]).toEqual({
        stage: 'queue',
        reason: 'capacity',
        activeCount: MAX_DIRECT_GUEST_OPERATIONS,
        queueCount: 2,
        limit: MAX_DIRECT_GUEST_OPERATIONS,
        suppressed: 0,
      });
      await expect(host.handle(peer, request)).resolves.toBeNull();
      expect(allocate).toHaveBeenCalledTimes(MAX_DIRECT_GUEST_OPERATIONS + 1);
    } finally { release(); await head; await fillers; await later; await host.abortAll(); await host.dispose(); }
  });

  it.each(['direct-release', 'direct-switch', 'standby-prepare'] as const)(
    'does not borrow an allocation receipt across a service-serialized %s', async op => {
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const peer = providerShareGuestPeer('share', 'member', 'guest');
      let first = true;
      const allocate = vi.fn(async () => { if (first) { first = false; enter(); await gate; } return null; });
      const host = fakeAgentHost(`allocate-${op}`, [], { trust: () => 'guest', directGuestExecution: {
        ownerScope: () => 'owner', allocate, status() {}, release: async () => {},
        switch: async () => ({}), usage() {}, delegate: async () => false, forget: () => false,
        sessionAllowed: () => true, sessionDelegated: () => false,
      } });
      const request = { op: 'allocate', sessionId: '22222222-2222-4222-8222-222222222222', agentKind: 'codex', model: 'model' };
      const head = host.handle(peer, request);
      let waiting: Promise<unknown[]> | undefined;
      try {
        await entered;
        waiting = Promise.all([
          host.handle(peer, { ...request, op, generation: '11111111-1111-4111-8111-111111111111' }),
          host.handle(peer, request),
        ]);
        release(); await head; await waiting;
        expect(allocate).toHaveBeenCalledTimes(op === 'standby-prepare' ? 3 : 2);
      } finally { release(); await head; await waiting; await host.dispose(); }
    });

  it.each([false, true])('coalesces pending revocation retries without consuming other peers admission (failure=%s)', async failFirst => {
    let release!: () => void;
    let enter!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let firstAttempt = true;
    const delegate = vi.fn(async (_owner: string, request: { sessionId: string }) => {
      if (request.sessionId === 'blocked' && firstAttempt) {
        firstAttempt = false;
        enter(); await gate;
        if (failFirst) throw new Error('native cleanup failed');
      }
      return false;
    });
    const host = fakeAgentHost('revoke-queue', [], { trust: () => 'owner', directGuestExecution: {
      ownerScope: () => 'owner', allocate: async () => null, status() {}, release: async () => {},
      switch: async () => ({}), usage() {}, delegate, forget: () => false,
      sessionAllowed: () => true, sessionDelegated: () => true,
    } });
    const revoke = { op: 'delegate', action: 'revoke', shareId: 'share', memberId: 'member', guestDeviceId: 'guest',
      providerId: 'provider', model: 'model', sessionId: 'blocked', generation: '11111111-1111-4111-8111-111111111111' };
    const first = host.handle(OWNER_DEVICE, revoke);
    const firstResult = Promise.allSettled([first]);
    let duplicates: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await entered;
      duplicates = Promise.allSettled(Array.from({ length: 255 }, () => host.handle(OWNER_DEVICE, revoke)));
      await expect(host.handle(OWNER_DEVICE, { ...revoke, guestDeviceId: 'other-guest', sessionId: 'other-task' })).resolves.toEqual({});
      release();
      const results = [...await firstResult, ...await duplicates];
      expect(results.every(result => result.status === (failFirst ? 'rejected' : 'fulfilled'))).toBe(true);
      expect(delegate).toHaveBeenCalledTimes(2);
      await expect(host.handle(OWNER_DEVICE, revoke)).resolves.toEqual({});
      expect(delegate).toHaveBeenCalledTimes(3);
    } finally { release(); await firstResult; await duplicates; await host.dispose(); }
  });

  it('keeps later revocations behind a grant and never shares another owners acknowledgment', async () => {
    let release!: () => void;
    let enter!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const leases = new Set(['blocked']);
    let first = true;
    const host = fakeAgentHost('revoke-grant-queue', [], { trust: () => 'owner', directGuestExecution: {
      ownerScope: () => 'owner', allocate: async () => null, status() {}, release: async () => {},
      switch: async () => ({}), usage() {}, forget: () => false,
      sessionAllowed: () => true, sessionDelegated: () => true,
      delegate: async (owner, request) => {
        if (owner !== OWNER_DEVICE) throw new Error('foreign owner');
        if (first) { first = false; enter(); await gate; }
        if (request.action === 'revoke') leases.delete(request.sessionId);
        else leases.add(request.sessionId);
        return false;
      },
    } });
    const request = { op: 'delegate', action: 'revoke', shareId: 'share', memberId: 'member', guestDeviceId: 'guest',
      providerId: 'provider', model: 'model', sessionId: 'blocked', generation: '11111111-1111-4111-8111-111111111111' };
    const head = host.handle(OWNER_DEVICE, request);
    let result: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await entered;
      result = Promise.allSettled([
        host.handle(OWNER_DEVICE, { ...request, action: 'grant' }),
        host.handle(OWNER_DEVICE, request),
        host.handle('other-owner', request),
      ]);
      release();
      await head;
      expect(await result).toEqual([
        { status: 'fulfilled', value: {} }, { status: 'fulfilled', value: {} },
        expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ message: 'foreign owner' }) }),
      ]);
      expect(leases.size).toBe(0);
    } finally { release(); await head; await result; await host.dispose(); }
  });

  it.each([false, true])('joins duplicate direct forgets until cleanup settles (failure=%s)', async (failFirst) => {
    const started: Started[] = [];
    const peer = providerShareGuestPeer('share-race', 'member-race', 'guest-pc');
    const sessions = new Set<string>();
    let releasePurge!: () => void;
    let enteredPurge!: () => void;
    const purging = new Promise<void>((resolve) => { enteredPurge = resolve; });
    const barrier = new Promise<void>((resolve) => { releasePurge = resolve; });
    const purge = vi.fn(async () => undefined).mockImplementationOnce(async () => {
      enteredPurge();
      await barrier;
      if (failFirst) throw new Error('transcript cleanup failed');
    });
    const host = fakeAgentHost('direct-forget-race', started, {
      trust: (controller) => isProviderSharePeer(controller) ? 'guest' : 'owner', purge,
      directGuestExecution: {
        ownerScope: () => 'account-one',
        allocate: async () => null, status: () => undefined, release: async () => undefined,
        switch: async () => ({}), usage: () => undefined,
        sessionAllowed: (_controller, sessionId) => sessions.has(sessionId),
        sessionDelegated: (_controller, sessionId) => sessions.has(sessionId),
        delegate: async (_owner, request) => { sessions.add(request.sessionId); return true; },
        forget: () => { sessions.clear(); return true; },
      },
    });
    const grant = (sessionId: string, cleanupEpoch: number) => host.handle(OWNER_DEVICE, {
      op: 'delegate', action: 'grant', shareId: 'share-race', memberId: 'member-race', guestDeviceId: 'guest-pc',
      sessionId, cleanupEpoch, providerId: 'shared-provider', model: 'claude-opus',
      generation: '11111111-1111-4111-8111-111111111111',
    });
    const oldRunId = runId();
    const newRunId = runId();
    const open = (sessionId: string, id: string) => host.handle(peer, { op: 'open', runId: id, agentKind: 'claude-code',
      payload: { json: openPayload(sessionId, { projectFiles: [{ path: 'AGENTS.md', data: Buffer.from('new task').toString('base64') }] }) } });
    const forget = { op: 'forget', directGuest: { shareId: 'share-race', memberId: 'member-race',
      guestDeviceId: 'guest-pc', forgetId: '22222222-2222-4222-8222-222222222222', cleanupEpoch: 1 } };
    const results: string[] = [];
    const capture = (label: string, work: Promise<unknown>) => work.then(() => { results.push(`${label}:ok`); },
      () => { results.push(`${label}:failed`); });
    try {
      await grant('old-task', 1);
      await open('old-task', oldRunId);
      await waitForStarted(host, peer, oldRunId);
      expect(started).toHaveLength(1);
      const first = capture('F1', host.handle(OWNER_DEVICE, forget));
      await purging;
      const second = host.handle(OWNER_DEVICE, forget);
      const secondResult = capture('F2', second);
      const reopened = second.then(async () => {
        await grant('new-task', 2);
        await open('new-task', newRunId);
      }, () => undefined);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const earlyResults = [...results];
      releasePurge();
      await Promise.all([first, secondResult, reopened]);
      expect(earlyResults).toEqual([]);
      expect(results.sort()).toEqual(failFirst ? ['F1:failed', 'F2:failed'] : ['F1:ok', 'F2:ok']);
      expect(purge).toHaveBeenCalledTimes(1);
      if (failFirst) {
        await host.handle(OWNER_DEVICE, forget);
        await grant('new-task', 2);
        await open('new-task', newRunId);
      }
      await waitForStarted(host, peer, newRunId);
      expect(started).toHaveLength(2);
      const session = started[1].input;
      const indexFile = path.join(root, 'direct-forget-race', 'guest-sessions.json');
      await waitFor(() => fs.readFileSync(indexFile, 'utf8').includes(`sdk-direct-forget-race-${session.hostSessionId}`));
      await host.handle(OWNER_DEVICE, { ...forget, directGuest: { ...forget.directGuest,
        forgetId: '33333333-3333-4333-8333-333333333333' } });
      const records = JSON.parse(fs.readFileSync(indexFile, 'utf8')) as Record<string,
        { controller: string; cleanupEpoch: number; nativeIds: string[] }>;
      const record = Object.values(records).find((item) => item.controller === peer)!;
      expect(record.cleanupEpoch).toBe(2);
      expect(record.nativeIds).toContain(`sdk-direct-forget-race-${session.hostSessionId}`);
      expect(fs.existsSync(session.guestHome!)).toBe(true);
      expect(fs.readFileSync(path.join(session.shadowDir, 'AGENTS.md'), 'utf8')).toContain('new task');
    } finally {
      releasePurge();
      host.dispose();
    }
  });

  it('ends a revoked direct task without exposing its buffer or restarting it', async () => {
    const started: Started[] = [];
    const sessions = new Set(['revoked', 'sibling']);
    const peer = providerShareGuestPeer('share-revoke', 'member-revoke', 'guest-pc');
    const host = fakeAgentHost('direct-revoke', started, {
      trust: () => 'guest',
      directGuestExecution: {
        ownerScope: () => 'account-one', allocate: async () => null, status() {},
        release: async () => {}, switch: async () => ({}), usage() {}, delegate: async () => false, forget: () => false,
        sessionAllowed: (_peer, sessionId) => sessions.has(sessionId),
        sessionDelegated: (_peer, sessionId) => sessions.has(sessionId),
      },
    });
    const ids = [runId(), runId()];
    try {
      for (const [index, sessionId] of ['revoked', 'sibling'].entries()) {
        await host.handle(peer, { op: 'open', runId: ids[index], agentKind: 'claude-code', payload: { json: openPayload(sessionId) } });
      }
      await waitFor(() => started.length === 2);
      sessions.delete('revoked');
      const result = await host.handle(peer, { op: 'poll', runs: ids.map(id => ({ runId: id, cursor: 0 })), waitMs: 0 }) as {
        runs: Array<{ runId: string; missing?: boolean; data?: string; done?: boolean }>;
      };
      const denied = result.runs.find(run => run.runId === ids[0])!;
      expect(denied.missing).not.toBe(true);
      expect(denied.done).toBe(true);
      expect(Buffer.from(denied.data!, 'base64').toString()).toBe(JSON.stringify({ t: 'closed', reason: 'access-revoked' }) + '\n');
      const sibling = result.runs.find(run => run.runId === ids[1]);
      expect(sibling?.missing).not.toBe(true);
      expect(sibling?.done).not.toBe(true);
    } finally { host.dispose(); }
  });

  it('drains a direct startup after publishing the shutdown boundary', async () => {
    const started: Started[] = [];
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const starting = new Promise<void>(resolve => { entered = resolve; });
    let shadow = '';
    const host = fakeAgentHost('direct-shutdown', started, {
      trust: () => 'guest',
      beforeStart: async input => { shadow = input.shadowDir; entered(); await barrier; },
      directGuestExecution: {
        ownerScope: () => 'account-one', allocate: async () => null, status() {},
        release: async () => {}, switch: async () => ({}), usage() {}, delegate: async () => false, forget: () => false,
        sessionAllowed: () => true, sessionDelegated: () => true,
      },
    });
    const id = runId();
    try {
      await host.handle(GUEST_A, { op: 'open', runId: id, agentKind: 'claude-code', payload: { json: openPayload('shutdown-task') } });
      await starting;
      await host.abortAll('app-quit');
      const result = await host.handle(GUEST_A, { op: 'poll', runs: [{ runId: id, cursor: 0 }], waitMs: 0 }) as { runs: Array<{ data: string }> };
      expect(Buffer.from(result.runs[0].data, 'base64').toString()).toContain('"reason":"provider-restarting"');
      host.dispose();
      expect(fs.existsSync(shadow)).toBe(true);
      release();
      await waitFor(() => !fs.existsSync(shadow));
    } finally { release(); host.dispose(); }
  });

  it('drains direct startup before forgetting and queues a newer grant/open without blocking relay or poll', async () => {
    const started: Started[] = [];
    const peer = providerShareGuestPeer('share-start', 'member-start', 'guest-pc');
    const sessions = new Set<string>();
    let releaseStart!: () => void;
    let enteredStart!: () => void;
    let revoked!: () => void;
    const starting = new Promise<void>((resolve) => { enteredStart = resolve; });
    const barrier = new Promise<void>((resolve) => { releaseStart = resolve; });
    const revoking = new Promise<void>((resolve) => { revoked = resolve; });
    const oldSessionId = hostSessionIdFor(peer, 'old-task');
    const purge = vi.fn(async () => undefined);
    const host = fakeAgentHost('direct-start-race', started, {
      trust: (controller) => isProviderSharePeer(controller) ? 'guest' : 'owner', purge,
      beforeStart: async (input) => {
        if (input.hostSessionId !== oldSessionId) return;
        enteredStart();
        await barrier;
        fs.mkdirSync(input.guestHome!, { recursive: true });
        fs.writeFileSync(path.join(input.guestHome!, 'late-native.txt'), 'old history');
      },
      directGuestExecution: {
        ownerScope: () => 'account-one',
        allocate: async () => null, status: () => undefined, release: async () => undefined,
        switch: async () => ({}), usage: () => undefined,
        sessionAllowed: (_controller, sessionId) => sessions.has(sessionId),
        sessionDelegated: (_controller, sessionId) => sessions.has(sessionId),
        delegate: async (_owner, request) => { sessions.add(request.sessionId); return true; },
        forget: () => { sessions.clear(); revoked(); return true; },
      },
    });
    const grant = (sessionId: string, cleanupEpoch: number) => host.handle(OWNER_DEVICE, {
      op: 'delegate', action: 'grant', shareId: 'share-start', memberId: 'member-start', guestDeviceId: 'guest-pc',
      sessionId, cleanupEpoch, providerId: 'shared-provider', model: 'claude-opus',
      generation: '11111111-1111-4111-8111-111111111111',
    });
    const oldRunId = runId();
    const open = (sessionId: string, extra = {}, id = runId()) => host.handle(peer, { op: 'open', runId: id, agentKind: 'claude-code',
      payload: { json: openPayload(sessionId, extra) } });
    let pending: Promise<unknown> | undefined;
    try {
      await grant('old-task', 1);
      await open('old-task', {}, oldRunId);
      await starting;
      let forgetAcknowledged = false;
      const forget = host.handle(OWNER_DEVICE, { op: 'forget', directGuest: {
        shareId: 'share-start', memberId: 'member-start', guestDeviceId: 'guest-pc',
        forgetId: '22222222-2222-4222-8222-222222222222', cleanupEpoch: 1,
      } }).then(() => { forgetAcknowledged = true; });
      await revoking;
      const newGrant = grant('new-task', 2);
      const newRunId = runId();
      const newOpen = open('new-task', {}, newRunId);
      pending = Promise.all([forget, newGrant, newOpen]);
      const relayRunId = runId();
      await open('relay-task', { relay: relayKeyFor(peer) }, relayRunId);
      await waitForStarted(host, peer, relayRunId);
      expect(started.some((item) => item.input.hostSessionId !== oldSessionId)).toBe(true);
      await host.handle(peer, { op: 'poll', runs: [{ runId: oldRunId, cursor: 0 }], waitMs: 0 });
      await host.handle(OWNER_DEVICE, { op: 'delegate', action: 'grant',
        shareId: 'other-share', memberId: 'other-member', guestDeviceId: 'other-pc',
        sessionId: 'other-task', cleanupEpoch: 1, providerId: 'shared-provider', model: 'claude-opus',
        generation: '11111111-1111-4111-8111-111111111111' });
      expect(forgetAcknowledged).toBe(false);
      expect(purge).not.toHaveBeenCalled();
      expect(sessions.has('new-task')).toBe(false);
      expect(sessions.has('other-task')).toBe(true);
      releaseStart();
      await pending;
      await waitForStarted(host, peer, newRunId);
      expect(started).toHaveLength(3);
      const newSession = started.find((item) => item.input.hostSessionId === hostSessionIdFor(peer, 'new-task'))!.input;
      expect(fs.existsSync(newSession.guestHome!)).toBe(true);
      expect(fs.existsSync(path.join(newSession.guestHome!, 'late-native.txt'))).toBe(false);
      const relaySession = started.find((item) => item.input.hostSessionId !== oldSessionId && item.input !== newSession)!.input;
      expect(fs.existsSync(relaySession.guestHome!)).toBe(true);
      expect(purge).toHaveBeenCalledTimes(1);
      expect(purge).toHaveBeenCalledWith([oldSessionId], []);
      const indexFile = path.join(root, 'direct-start-race', 'guest-sessions.json');
      await waitFor(() => fs.readFileSync(indexFile, 'utf8').includes(`sdk-direct-start-race-${newSession.hostSessionId}`));
      const records = JSON.parse(fs.readFileSync(indexFile, 'utf8')) as Record<string,
        { controller: string; relay?: string; cleanupEpoch: number; nativeIds: string[] }>;
      const record = Object.values(records).find((item) => item.controller === peer && !item.relay)!;
      expect(record.cleanupEpoch).toBe(2);
      expect(record.nativeIds).toEqual([`sdk-direct-start-race-${newSession.hostSessionId}`]);
    } finally {
      releaseStart();
      await pending?.catch(() => undefined);
      host.dispose();
    }
  });

  it('retires the cached Worker receipt when a same-account controller opens a shared route', async () => {
    const member = fakeAgentHost('member', [], { trust: () => 'owner' });
    const target = { op: 'worker-archive', sessionId: 'worker' };
    const open = async (id: string, extra = {}) => {
      await member.handle(OWNER_DEVICE, { op: 'open', runId: id, agentKind: 'claude-code',
        payload: { json: openPayload(target.sessionId, extra) } });
      await waitForStarted(member, OWNER_DEVICE, id);
    };
    try {
      const native = runId();
      await open(native);
      await expect(member.handle(OWNER_DEVICE, { ...target, runId: native })).resolves.toMatchObject({ runtimeClosed: true });
      const shared = runId();
      await open(shared, { relay: relayKeyFor(GUEST_A), groupAssigned: true });
      await expect(member.handle(OWNER_DEVICE, target)).rejects.toThrow(/cannot be confirmed/);
      await member.handle(OWNER_DEVICE, { op: 'close', runId: shared, mode: 'close', reason: 'navigation' });
      await expect(member.handle(OWNER_DEVICE, { ...target, runId: native })).rejects.toThrow(/cannot be confirmed/);
      await expect(member.handle(OWNER_DEVICE, target)).rejects.toThrow(/cannot be confirmed/);
    } finally { await member.dispose(); }
  });

  it('runs a relayed task from a same-account computer as a shared user, never with owner trust', async () => {
    const started: Started[] = [];
    const member = fakeAgentHost('member', started, { trust: () => 'owner' });
    const poller = new RemoteAgentPoller(async (args) => jsonRoundTrip(await member.handle(OWNER_DEVICE, jsonRoundTrip(args[0]))));
    const client = new RemoteAgentRunClient(runId(), poller, {
      onEvent: () => undefined,
      onState: () => undefined,
      onRequest: async () => ({ type: 'callback', value: undefined }),
      onWs: () => undefined,
      onClosed: () => undefined,
    }, () => '33333333-3333-4333-8333-333333333333');
    await client.open('claude-code', openPayload('relayed', { relay: relayKeyFor(GUEST_A), groupAssigned: true }));
    expect(started[0].input.guest).toBe(true);
    expect(started[0].input.hostSessionId).toBe(hostSessionIdFor(`${OWNER_DEVICE}\0relay:${relayKeyFor(GUEST_A)}`, 'relayed'));
    expect(started[0].input.hostSessionId).not.toBe(hostSessionIdFor(`${GUEST_A}\0relay:${relayKeyFor(GUEST_A)}`, 'relayed'));
    await expect(new RemoteAgentRunClient(runId(), poller, {
      onEvent: () => undefined,
      onState: () => undefined,
      onRequest: async () => ({ type: 'callback', value: undefined }),
      onWs: () => undefined,
      onClosed: () => undefined,
    }, () => '44444444-4444-4444-8444-444444444444')
      .open('claude-code', openPayload('relayed-2', { relay: relayKeyFor(GUEST_A), options: { resumeSessionId: 'owner-native' } })))
      .rejects.toThrow(/cannot be resumed/);
    await client.close('close', 'navigation');
  });

  it.each([
    { groupAssigned: true },
    { groupAssigned: true, relay: relayKeyFor(GUEST_A) },
  ])('keeps the local group policy on a guest execution even when routing was already assigned: %j', async (extra) => {
    const env = setup({ plans: [{ kind: 'local' }] });
    const started: Started[] = [];
    const host = fakeAgentHost('policy-host', started, { trust: () => 'guest', groupRelay: env.relay });
    try {
      await host.handle(GUEST_A, { op: 'open', runId: runId(), agentKind: 'claude-code', payload: { json: openPayload('policy-task', extra) } });
      await waitFor(() => started.length > 0);
      expect(started[0].input.groupProviderId).toBe('shared-provider');
      expect(env.relay.plan).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });

  it('runs a delegated guest locally when G omits groupAssigned while ordinary guests still use the group', async () => {
    const env = setup();
    const started: Started[] = [];
    const delegated = new Set<string>();
    const directPeer = providerShareGuestPeer('share-a', 'member-a', 'guest-pc');
    const ordinaryPeer = providerShareGuestPeer('share-b', 'member-b', 'guest-pc');
    const grantKey = (controller: string, sessionId: string) => JSON.stringify([controller, sessionId]);
    const host = fakeAgentHost('assigned-member', started, {
      trust: (controller) => controller === OWNER_DEVICE ? 'owner' : 'guest',
      groupRelay: env.relay,
      directGuestExecution: {
        ownerScope: () => 'account-one',
        allocate: async () => null, status: () => undefined, release: async () => undefined,
        switch: async () => ({}),
        sessionAllowed: () => true,
        sessionDelegated: (controller, sessionId) => delegated.has(grantKey(controller, sessionId)),
        usage: () => undefined,
        delegate: async (_owner, request) => {
          delegated.add(grantKey(providerShareGuestPeer(request.shareId, request.memberId,
            request.guestDeviceId), request.sessionId));
          return false;
        },
        forget: () => true,
      },
    });
    try {
      await host.handle(OWNER_DEVICE, { op: 'delegate', action: 'grant',
        shareId: 'share-a', memberId: 'member-a', guestDeviceId: 'guest-pc',
        sessionId: 'direct-task', providerId: 'shared-provider', model: 'claude-opus',
        generation: '11111111-1111-4111-8111-111111111111', cleanupEpoch: 1 });
      await host.handle(directPeer, { op: 'open', runId: runId(), agentKind: 'claude-code',
        payload: { json: openPayload('direct-task') } });
      expect(env.relay.plan).not.toHaveBeenCalled();
      await waitFor(() => started.length === 1);
      expect(started[0].input.guest).toBe(true);
      await host.handle(ordinaryPeer, { op: 'open', runId: runId(), agentKind: 'claude-code',
        payload: { json: openPayload('ordinary-task') } });
      await waitFor(() => env.memberStarted.mini.length === 1);
      expect(env.relay.plan).toHaveBeenCalledTimes(1);
    } finally {
      for (const item of [host, env.owner, ...Object.values(env.members)]) {
        await item.abortAll();
        item.dispose();
      }
    }
  });
});

describe('provider group guest relay admission', () => {
  const peer = (device: string, member = 'member-a') => providerShareGuestPeer('share-a', member, device);
  const allocation = { op: 'allocate', agentKind: 'claude-code', model: 'claude-opus', sessionId: 'allocated' };

  function group(failStart = false) {
    const allocate = vi.fn(async (): Promise<{ deviceId: string; generation: string } | null> =>
      ({ deviceId: 'mini', generation: runId() }));
    const acceptRelay = vi.fn(async () => {});
    const env = setup({ owner: { failStart, directGuestExecution: {
      ownerScope: () => 'account', allocate: (controller, _, onPolicy) => {
        if (controller !== peer('denied')) onPolicy?.(controller !== peer('restricted') && controller !== peer('restricted', 'other'));
        return allocate();
      }, acceptRelay, status() {}, release: async () => {}, switch: async () => ({}),
      sessionAllowed: () => true, sessionDelegated: (_, id) => id === 'delegated',
      usage() {}, delegate: async () => true, forget: () => true,
    } } });
    env.relay.plan.mockImplementation(async () => ({ kind: 'member', ...MEMBER_MINI }));
    env.relay.noteStartFailure.mockReturnValue(false);
    const open = (device: string, session = device) => openAsGuest(env, peer(device), openPayload(session));
    return { env, allocate, acceptRelay, open, dispose: async () => {
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(host => host.dispose()));
    } };
  }

  it('counts racing opens across devices, releases rejected reservations and preserves direct, owner and resumed tasks', async () => {
    const { env, acceptRelay, open, dispose } = group();
    try {
      await env.owner.handle(peer('healthy', 'other'), allocation);
      const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => open('guest-' + i)));
      const opened = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
      expect(opened).toHaveLength(4);
      expect(results.find(result => result.status === 'rejected')?.reason.message).toContain('[MEMBER_RELAY_LIMIT]');
      expect(env.memberStarted.mini).toHaveLength(4);
      expect(acceptRelay).toHaveBeenCalledTimes(4);
      const release = vi.fn();
      env.relay.plan.mockResolvedValueOnce({ kind: 'member', ...MEMBER_MINI, load: { setRunning: vi.fn(), release } });
      acceptRelay.mockClear();
      await expect(open('rotated')).rejects.toThrow('[MEMBER_RELAY_LIMIT]');
      expect(release).toHaveBeenCalledTimes(1);
      expect(acceptRelay).not.toHaveBeenCalled();
      const direct = await open('rotated', 'delegated');
      const owner = await openAsGuest(env, OWNER_DEVICE, openPayload('owner-local'));
      expect(env.ownerStarted).toHaveLength(2);
      await direct.client.close('close', 'navigation');
      await owner.client.close('close', 'navigation');
      const other = await openAsGuest(env, peer('other', 'other'), openPayload('other-task'));
      await other.client.close('close', 'navigation');
      await env.owner.handle(peer('fallback'), allocation);
      const fallback = await open('fallback', 'allocated');
      await fallback.client.close('close', 'navigation');
      await expect(open('fallback', 'different')).rejects.toThrow('[MEMBER_RELAY_LIMIT]');
      const resumed = await openAsGuest(env, peer('fallback'), openPayload('allocated',
        { options: { resumeSessionId: fallback.started.id } }));
      await resumed.client.close('close', 'navigation');
      await opened[0].client.close('close', 'navigation');
      acceptRelay.mockRejectedValueOnce(new Error('handoff failed'));
      await expect(open('handoff')).rejects.toThrow('handoff failed');
      const connect = env.relay.connect.getMockImplementation()!;
      env.relay.connect.mockImplementationOnce(() => { throw new Error('executor offline'); });
      await expect(open('failed')).rejects.toThrow('executor offline');
      env.relay.connect.mockImplementation(connect);
      const replacement = await open('replacement');
      env.memberStarted.mini.at(-1)!.end(new Error('stream stopped'));
      await waitFor(replacement.isClosed);
      const recovered = await open('recovered');
      await recovered.client.close('close', 'navigation');
    } finally { await dispose(); }
  });

  it('counts live direct fallbacks against fresh relays without blocking or charging a matching fallback', async () => {
    const { env, open, dispose } = group();
    try {
      const fallback = async (device: string) => {
        await env.owner.handle(peer(device), { ...allocation, sessionId: device });
        return open(device);
      };
      const active = await Promise.all(['a', 'b', 'c', 'd'].map(fallback));
      await expect(open('rotated')).rejects.toThrow('[MEMBER_RELAY_LIMIT]');
      const extra = await fallback('extra');
      await extra.client.close('close', 'navigation');
      await expect(open('extra')).rejects.toThrow('[MEMBER_RELAY_LIMIT]');
      await active[0].client.close('close', 'navigation');
      for (let i = 0; i < 12; i++) {
        const next = await open('fresh-' + i);
        await next.client.close('close', 'navigation');
      }
      await expect(open('limited')).rejects.toThrow('[MEMBER_RELAY_RATE]');
    } finally { await dispose(); }
  });

  it('keeps a resumed relay in member concurrency without counting another new open', async () => {
    const { env, open, dispose } = group();
    try {
      await env.owner.handle(peer('healthy', 'other'), allocation);
      const original = await open('returning');
      await Promise.all(['a', 'b', 'c'].map(id => open(id)));
      await original.client.close('close', 'navigation');
      const resumed = await openAsGuest(env, peer('returning'), openPayload('returning',
        { options: { resumeSessionId: original.started.id } }));
      await expect(open('rotated')).rejects.toThrow('[MEMBER_RELAY_LIMIT]');
      await resumed.client.close('close', 'navigation');
      for (let i = 0; i < 8; i++) {
        const next = await open('next-' + i);
        await next.client.close('close', 'navigation');
      }
      await expect(open('extra')).rejects.toThrow('[MEMBER_RELAY_RATE]');
    } finally { await dispose(); }
  });

  it('tracks local failover and returns the slot when connecting the replacement throws', async () => {
    const { env, open, dispose } = group(true);
    try {
      await env.owner.handle(peer('ok'), allocation);
      await Promise.all(['a', 'b', 'c'].map(id => open(id)));
      env.relay.noteStartFailure.mockReturnValue(true);
      env.relay.plan.mockResolvedValueOnce({ kind: 'local' });
      env.relay.connect.mockImplementationOnce(() => { throw new Error('replacement offline'); });
      await expect(open('failed-local')).rejects.toThrow('replacement offline');
      expect(env.owner.runCount()).toBe(3);
      env.relay.plan.mockResolvedValueOnce({ kind: 'local' });
      const switched = await open('switched');
      await expect(open('busy')).rejects.toThrow('[MEMBER_RELAY_LIMIT]');
      await switched.client.close('close', 'navigation');
      const replacement = await open('replacement');
      await replacement.client.close('close', 'navigation');
    } finally { await dispose(); }
  });

  it('admits relays during cold start and degradation, then counts the survivors when direct allocation recovers', async () => {
    const { env, allocate, open, dispose } = group();
    try {
      const first = await Promise.all(Array.from({ length: 5 }, (_, i) => open('legacy-' + i)));
      await env.owner.handle(peer('healthy', 'other'), allocation);
      await expect(open('after-cold-start')).rejects.toThrow('[MEMBER_RELAY_LIMIT]');
      expect(env.owner.runCount()).toBe(5);
      await Promise.all(first.map(item => item.client.close('close', 'navigation')));
      await env.owner.handle(peer('ok'), allocation);
      const guests = await Promise.all(Array.from({ length: 4 }, (_, i) => open('guest-' + i)));
      await expect(open('extra')).rejects.toThrow('[MEMBER_RELAY_LIMIT]');
      allocate.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      await env.owner.handle(peer('restricted'), allocation);
      await env.owner.handle(peer('restricted', 'other'), allocation);
      const allowed = await open('restricted', 'allocated');
      await allowed.client.close('close', 'navigation');
      allocate.mockResolvedValueOnce(null);
      await env.owner.handle(peer('denied'), allocation);
      await expect(open('denied', 'allocated')).rejects.toThrow('[MEMBER_RELAY_LIMIT]');
      await expect(open('extra')).rejects.toThrow('[MEMBER_RELAY_LIMIT]');
      allocate.mockResolvedValueOnce(null);
      await env.owner.handle(peer('unavailable', 'other'), allocation);
      await expect(open('extra')).rejects.toThrow('[MEMBER_RELAY_LIMIT]');
      allocate.mockRejectedValueOnce(new Error('allocation unavailable'));
      await expect(env.owner.handle(peer('unavailable'), allocation)).rejects.toThrow('allocation unavailable');
      const degraded = await open('extra');
      await guests[0].client.close('close', 'navigation');
      await env.owner.handle(peer('recovered', 'other'), allocation);
      await expect(open('after-recovery')).rejects.toThrow('[MEMBER_RELAY_LIMIT]');
      await degraded.client.close('close', 'navigation');
      const replacement = await open('replacement');
      await replacement.client.close('close', 'navigation');
    } finally { await dispose(); }
  });
});

describe('provider group relay: starting, load and cleanup', () => {
  it.each(['caps', 'open'])('rechecks the reserved member after %s before sending any task', async phase => {
    let allowed = true;
    const load = { setRunning: vi.fn(), release: vi.fn(), assertOpen: vi.fn(() => {
      if (!allowed) throw new Error('revoked');
    }) };
    const env = setup({
      plans: [{ kind: 'member', ...MEMBER_MINI, load }],
      intercept: async (_, request, forward) => {
        if (request.op === phase) allowed = false;
        return forward();
      },
    });
    try {
      env.relay.noteStartFailure.mockReturnValue(false);
      await expect(openAsGuest(env, GUEST_A, openPayload(SESSION))).rejects.toThrow();
      expect(load.assertOpen).toHaveBeenCalled();
      expect(env.memberStarted.mini).toHaveLength(0);
      expect(load.release).toHaveBeenCalled();
    } finally {
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });

  it('releases a replacement reservation when the owner retires during connect', async () => {
    const load = { setRunning: vi.fn(), release: vi.fn() };
    const env = setup({ miniCapable: false, plans: [
      { kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO, load },
    ] });
    const connect = env.relay.connect.getMockImplementation()!;
    env.relay.connect.mockImplementation(device => {
      if (device === 'studio') throw new Error('retired');
      return connect(device);
    });
    try {
      await expect(openAsGuest(env, GUEST_A, openPayload(SESSION))).rejects.toThrow();
      expect(load.release).toHaveBeenCalledTimes(1);
    } finally {
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });

  it('tries every computer in the group before giving up, however many there are', async () => {
    const unreachable = Array.from({ length: 9 }, (_, i): GroupRelayPlan => ({
      kind: 'member',
      memberKey: `device:off${i}:anthropic`,
      agentDeviceId: `off${i}`,
      providerId: 'anthropic',
      sameAccount: true,
    }));
    const env = setup({ plans: [...unreachable, { kind: 'member', ...MEMBER_STUDIO }] });
    const { client } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    expect(env.relay.noteStartFailure).toHaveBeenCalledTimes(9);
    expect(env.memberStarted.studio).toHaveLength(1);
    await client.close('close', 'navigation');
  });

  it('releases reserved group load when final admission throws a member budget pause', async () => {
    const load = { setRunning: vi.fn(), release: vi.fn() };
    const paused = Object.assign(new Error('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] Model share reached'), {
      code: 'REMOTE_AGENT_MEMBER_BUDGET_PAUSED',
    });
    const env = setup({ plans: [{ kind: 'local', load }], owner: { modelAccess: { isAllowed: () => { throw paused; } } } });
    try {
      await expect(env.owner.handle(GUEST_A, {
        op: 'open', runId: runId(), agentKind: 'claude-code', payload: { json: openPayload(SESSION) },
      })).rejects.toBe(paused);
      expect(load.release).toHaveBeenCalledTimes(1);
      expect(env.owner.runCount()).toBe(0);
      expect(env.ownerStarted).toHaveLength(0);
    } finally {
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });

  it('keeps an owner 30-day token limit refusal when the remaining computers are cooling', async () => {
    const refusal = new Error('[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] This provider account has reached its 30-day token usage limit.');
    const isAllowed = vi.fn(() => { throw refusal; });
    const env = setup({
      plans: [
        { kind: 'member', ...MEMBER_MINI },
        { kind: 'unavailable', cooling: { model: 'claude-opus', resetAtMs: 1_900_000_000_000 } },
      ],
      mini: { modelAccess: { isAllowed } },
    });
    env.relay.noteStartFailure.mockImplementation(startFailurePolicy(true, { members: [MEMBER_MINI, MEMBER_STUDIO] }));
    try {
      const result = await openAsGuest(env, GUEST_A, openPayload(SESSION)).catch((error: unknown) => error);
      expect(isAllowed).toHaveBeenCalledWith(MEMBER_MINI.providerId, OWNER_DEVICE, 'claude-opus', expect.any(String));
      expect(env.relay.noteStartFailure).toHaveBeenCalledWith('shared-provider', MEMBER_MINI, refusal, 'claude-opus');
      expect(env.relay.plan).toHaveBeenCalledTimes(2);
      expect(env.memberStarted.mini).toHaveLength(0);
      expect(env.memberStarted.studio).toHaveLength(0);
      expect(result).toBeInstanceOf(RemoteAgentRemoteError);
      expect(result).toMatchObject({ info: { code: 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED', message: refusal.message } });
    } finally {
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });

  it('counts the load from the moment it picks, including tasks the group runs on this computer', async () => {
    const localLoad = { setRunning: vi.fn(), release: vi.fn() };
    const memberLoad = { setRunning: vi.fn(), release: vi.fn() };
    const env = setup({ plans: [{ kind: 'local', load: localLoad }, { kind: 'member', ...MEMBER_MINI, load: memberLoad }] });
    const local = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({ reserve: true }));
    expect(env.ownerStarted).toHaveLength(1);
    env.ownerStarted[0].emit({ type: 'text', data: { text: 'hi' } } as AgentEvent);
    await waitFor(() => localLoad.setRunning.mock.calls.length > 0);
    await local.client.close('close', 'navigation');
    await waitFor(() => localLoad.release.mock.calls.length > 0);

    const relayed = await openAsGuest(env, GUEST_A, openPayload('task-2'));
    expect(env.relay.trackRun).not.toHaveBeenCalled();
    await relayed.client.close('close', 'navigation');
    await waitFor(() => memberLoad.release.mock.calls.length > 0);
  });

  it('remembers a computer it handed the task to even if the agent failed to start there', async () => {
    const env = setup({ mini: { failStart: true }, plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }] });
    const { client } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    expect(env.memberStarted.studio).toHaveLength(1);
    await client.close('close', 'navigation');
    await env.owner.purgeControllers((controller) => controller === GUEST_A);
    await waitForGuestPurge(GUEST_A, env);
    expect(env.relay.forget).toHaveBeenCalledWith('mini', relayKeyFor(GUEST_A));
    expect(env.relay.forget).toHaveBeenCalledWith('studio', relayKeyFor(GUEST_A));
  });

  it('waits for both computers to finish cleanup before polling the persisted guest index', async () => {
    function cleanupGate() {
      let release = () => {};
      let enter = () => {};
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      return { pending, entered, release, enter };
    }
    const cleanups = { mini: cleanupGate(), studio: cleanupGate() };
    const env = setup({
      mini: { failStart: true },
      plans: [
        { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO },
      ],
      intercept: async (agentDeviceId, request, forward) => {
        if (request.op === 'forget') {
          const cleanup = cleanups[agentDeviceId as keyof typeof cleanups];
          cleanup.enter();
          await cleanup.pending;
        }
        return forward();
      },
    });
    const { client } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    await client.close('close', 'navigation');
    await env.owner.purgeControllers((controller) => controller === GUEST_A);
    await cleanups.studio.entered;

    let outcome: 'purged' | Error | undefined;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
    const purged = waitForGuestPurge(GUEST_A, env).then(
      () => {
        outcome = 'purged';
      },
      (error: Error) => {
        outcome = error;
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(3_100);
      const whileStudioPending = outcome;
      vi.useRealTimers();
      cleanups.studio.release();
      await cleanups.mini.entered;
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
      await vi.advanceTimersByTimeAsync(3_100);
      const whileMiniPending = outcome;
      vi.useRealTimers();
      cleanups.mini.release();
      await purged;
      for (const request of env.relay.forget.mock.results) await request.value;
      await waitForGuestPurge(GUEST_A, env);

      expect(whileMiniPending).toBeUndefined();
      expect(whileStudioPending).toBeUndefined();
      expect(outcome).toBe('purged');
      expect(env.relay.forget).toHaveBeenCalledTimes(2);
      expect(env.relay.forget).toHaveBeenCalledWith('mini', relayKeyFor(GUEST_A));
      expect(env.relay.forget).toHaveBeenCalledWith('studio', relayKeyFor(GUEST_A));
    } finally {
      vi.useRealTimers();
      cleanups.mini.release();
      cleanups.studio.release();
    }
  });

  it('keeps the computers it could not reach when deleting a shared user, and asks them again later', async () => {
    const env = setup();
    const { client } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    await client.close('close', 'navigation');
    env.relay.forget.mockRejectedValueOnce(new Error('DEVICE_OFFLINE'));
    await env.owner.purgeControllers((controller) => controller === GUEST_A);
    await waitFor(() => env.relay.forget.mock.calls.length === 1);
    await waitFor(() => Object.values(readOwnerGuestIndex()).some((record) => record.forgetPending?.includes('mini')));
    expect(Object.values(readOwnerGuestIndex()).every((record) => record.nativeIds.length === 0)).toBe(true);

    await env.owner.purgeControllers((controller) => controller === GUEST_A);
    await waitFor(() => env.relay.forget.mock.calls.length === 2);
    await waitForGuestPurge(GUEST_A, env);
    expect(Object.keys(readOwnerGuestIndex())).toHaveLength(0);
  });

  it('does not let a shared user get more tasks by filling in its own relay key', async () => {
    const started: Started[] = [];
    const host = fakeAgentHost('solo', started, { trust: () => 'guest' });
    const open = (i: number) => host.handle(GUEST_A, {
      op: 'open',
      runId: runId(),
      agentKind: 'claude-code',
      payload: { json: openPayload(`t${i}`, { relay: `r${i}` }) },
    });
    for (let i = 0; i < REMOTE_AGENT_MAX_RUNS_PER_CONTROLLER; i += 1) await open(i);
    await expect(open(99)).rejects.toThrow(/REMOTE_AGENT_BUSY/);
    await host.abortAll();
  });

  it('does not start the task on the computer when it ended while the computer was being checked', async () => {
    let releaseCaps!: () => void;
    const capsGate = new Promise<void>((resolve) => {
      releaseCaps = resolve;
    });
    let capsAsked!: () => void;
    const asked = new Promise<void>((resolve) => {
      capsAsked = resolve;
    });
    const env = setup({
      intercept: async (_device, request, forward) => {
        if (request.op === 'caps') {
          capsAsked();
          await capsGate;
        }
        return forward();
      },
    });
    const id = runId();
    await env.owner.handle(GUEST_A, { op: 'open', runId: id, agentKind: 'claude-code', payload: { json: openPayload(SESSION) } });
    await asked;
    await env.owner.handle(GUEST_A, { op: 'close', runId: id, mode: 'close', reason: 'navigation' });
    releaseCaps();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(env.memberStarted.mini).toHaveLength(0);
    expect(env.members.mini.runCount()).toBe(0);
  });

  it('passes on the end of a task that finished on the computer right after starting', async () => {
    const holder: { env?: ReturnType<typeof setup> } = {};
    holder.env = setup({
      mini: { endImmediately: true },
      intercept: async (_device, request, forward) => {
        if (request.op === 'poll') {
          await waitFor(() => holder.env!.memberStarted.mini.length === 1 && holder.env!.members.mini.runCount() === 0);
        }
        return forward();
      },
    });
    const guest = await openAsGuest(holder.env, GUEST_A, openPayload(SESSION));
    await waitFor(() => guest.isClosed());
  });

  it('closes the task on the computer when the answer to opening it was lost, then tries the next one', async () => {
    let lostRunId: unknown;
    const closed: unknown[] = [];
    const env = setup({
      plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }],
      intercept: async (device, request, forward) => {
        const result = await forward();
        if (device === 'mini' && request.op === 'close') closed.push(request.runId);
        if (device === 'mini' && request.op === 'open' && lostRunId === undefined) {
          lostRunId = request.runId;
          throw Object.assign(new Error('request timed out'), { code: 'INVOKE_TIMEOUT' });
        }
        return result;
      },
    });
    const { client } = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    expect(env.memberStarted.studio).toHaveLength(1);
    expect(closed).toContain(lostRunId);
    await waitFor(() => env.members.mini.runCount() === 0);
    await client.close('close', 'navigation');
  });
});

describe('provider group "switch to another computer" for shared users', () => {
  it('accepts an account-handoff token with no excluded machines once per round', async () => {
    const switched = vi.fn(async () => true).mockResolvedValueOnce(false);
    const env = setup({ owner: { directGuestExecution: { switched, ownerScope: () => 'owner',
      sessionAllowed: () => true, sessionDelegated: () => false } as never } });
    const guest = providerShareGuestPeer('share', 'member', 'laptop');
    const excluded = new Set([MEMBER_MINI.memberKey]);
    const token = env.owner.issueDirectGroupSwitchToken(guest, SESSION, excluded, true);
    expect(token).toBeTruthy();
    expect(env.owner.issueDirectGroupSwitchToken(guest, SESSION, excluded, true)).toBeNull();
    const payload = (groupSwitchToken: string) => openPayload(SESSION, {
      acceptsGroupSwitch: true, groupSwitchToken, requireGroupSwitchToken: true,
    });
    await expect(openAsGuest(env, guest, payload('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')))
      .rejects.toThrow('standby task handoff has expired or is no longer authorized');
    expect(switched).not.toHaveBeenCalled();
    await expect(openAsGuest(env, guest, payload(token!))).rejects.toThrow('standby task handoff could not be confirmed');
    expect(env.relay.plan).not.toHaveBeenCalled();
    const opened = await openAsGuest(env, guest, payload(token!));
    try {
      expect(switched).toHaveBeenCalledWith(guest, SESSION, token);
      expect(env.relay.plan).toHaveBeenCalledWith(expect.objectContaining({ exclude: new Set() }));
      expect(env.memberStarted.mini[0].input.options.resumeSessionId).toBeUndefined();
      const next = env.owner.issueDirectGroupSwitchToken(guest, SESSION, excluded);
      expect(next).toBeTruthy();
    } finally {
      await opened.client.close('close', 'navigation');
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });
  it.each((['local', 'member'] as const).flatMap(placement => (['quota', 'auth'] as const).map(cause => ({ placement, cause }))))(
    'settles $cause replies through one switch offer on $placement', async ({ placement, cause }) => {
    const rejection = cause === 'quota' ? 'You have hit your usage limit' : '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login';
    const terminal: AgentEvent = cause === 'quota' ? USAGE_LIMIT_ERROR
      : { type: 'error', data: { message: rejection, sdkError: 'authentication_failed', errorStatus: 401, isTerminal: true } } as AgentEvent;
    for (const eventFirst of [true, false]) {
      const onSend = (record: Started) => {
        if (eventFirst) record.emit(terminal);
        throw new Error(rejection);
      };
      const env = setup({
        plans: [
          placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
          { kind: 'member', ...MEMBER_STUDIO },
          { kind: 'member', ...MEMBER_STUDIO },
        ],
        ...(placement === 'local' ? { owner: { onSend } } : { mini: { onSend } }),
      });
      const first = await openAsGuest(env, GUEST_A, openPayload(`${SESSION}-${eventFirst}`, { acceptsGroupSwitch: true }));
      const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
      try {
        await expect(first.client.call('send', [{ type: 'user', content: 'finish the task' }, { throwOnStartFailure: true }]))
          .rejects.toThrow(rejection);
        const token = switchTokenIn(first.stream);
        expect(token).toBeDefined();
        const errors = () => first.stream.filter(item => item.t === 'event' && item.event.type === 'error');
        expect(errors()).toHaveLength(1);
        if (cause === 'auth') expect((errors()[0] as { event: AgentEvent }).event.data).not.toHaveProperty('usageLimit', true);
        expect(first.stream.findIndex(item => item.t === 'state' && item.state.providerGroupSwitch === token))
          .toBeLessThan(first.stream.findIndex(item => item.t === 'event' && item.event.type === 'error'));

        record.emit(terminal);
        record.emit({ type: 'status', source: 'claude-code', data: { status: 'quota-tail-flushed' } });
        await waitFor(() => first.stream.some(item => item.t === 'event'
          && (item.event.data as { status?: string })?.status === 'quota-tail-flushed'));
        expect(errors()).toHaveLength(1);
        expect(first.stream.filter(item => item.t === 'state' && item.state.providerGroupSwitch)).toHaveLength(1);
        expect(env.relay.noteRunFailure).toHaveBeenCalledTimes(1);
        await first.client.close('close', 'navigation');

        const next = await openAsGuest(env, GUEST_A, openPayload(`${SESSION}-${eventFirst}`, {
          acceptsGroupSwitch: true, groupSwitchToken: token,
        }));
        try {
          await next.client.call('send', [{ type: 'user', content: 'finish the task' }, {}]);
          expect(env.memberStarted.studio[0].sends).toHaveLength(1);
          expect(record.sends).toHaveLength(1);
        } finally {
          await next.client.close('close', 'navigation');
        }
      } finally {
        await first.client.close('close', 'navigation');
        for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
      }
    }
  });

  it.each((['local', 'member'] as const).flatMap(placement =>
    (['below-reserve', 'quota-unreadable'] as const).map(status => ({ placement, status }))))(
    'tells a guest a message added to a running turn was not sent when the $placement computer reports $status', async ({ placement, status }) => {
      const onSteer = vi.fn();
      const checkHostedReserve = vi.fn(async (): Promise<'ok' | typeof status> => 'ok');
      const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI }],
        [placement === 'local' ? 'owner' : 'mini']: { checkHostedReserve, onSteer } });
      const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION));
      try {
        const steer = () => guest.client.call('steer', [{ content: 'one more thing', attachments: [] }, {}]);
        await steer();
        expect(onSteer).toHaveBeenCalledTimes(1);

        checkHostedReserve.mockResolvedValue(status);
        const failure = await steer().catch((error: unknown) => error);

        expect(onSteer).toHaveBeenCalledTimes(1);
        expect(classifySteerFailure(failure)).toBe('not-inserted-queue-allowed');
        if (placement === 'local') expect(String(failure)).toContain('owner quota reserve');
        expect(JSON.stringify((failure as { info?: unknown }).info)).not.toContain('MODEL_SELECTION_UNAVAILABLE');
      } finally {
        await guest.client.close('close', 'navigation');
        for (const host of [env.owner, ...Object.values(env.members)]) await host.dispose();
      }
    });

  describe('a message added to a running turn that fails', () => {
    type Placement = 'local' | 'member';
    const budgetPaused = () => { throw new Error('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] guest budget'); };

    async function runningTurn(placement: Placement) {
      const gate = { paused: false, current: true, allowed: (): boolean => true, check: async (): Promise<'ok'> => 'ok' };
      const lostSteers: Array<() => Promise<unknown>> = [];
      const onSteer = vi.fn<() => void>();
      const executor = { onSteer, checkHostedReserve: () => gate.check(), modelAccess: { isAllowed: () => gate.allowed() } };
      const env = setup({
        plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI }],
        isMemberAllowed: () => !gate.paused,
        owner: { isOwnerCurrent: () => gate.current, ...(placement === 'local' ? executor : {}) },
        mini: placement === 'member' ? executor : {},
        intercept: async (_device, request, forward) => {
          const value = await forward();
          if (request.op === 'call' && request.method === 'steer') await lostSteers.shift()?.();
          return value;
        },
      });
      const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION));
      const engine = (placement === 'local' ? env.ownerStarted : env.memberStarted.mini)[0];
      return { gate, lostSteers, onSteer, engine,
        steer: () => guest.client.call('steer', [{ content: 'one more thing', attachments: [] }, {}])
          .then(() => { throw new Error('was sent'); }, (error: unknown) => error as RemoteAgentRemoteError),
        async close() {
          await guest.client.close('close', 'navigation');
          for (const host of [env.owner, ...Object.values(env.members)]) await host.dispose();
        } };
    }
    type Turn = Awaited<ReturnType<typeof runningTurn>>;

    const refusals: Array<[string, Placement[], (turn: Turn) => void, RegExp]> = [
      ['the member is paused', ['local', 'member'], turn => { turn.gate.paused = true; }, /member is paused or no longer available/],
      ['the provider is no longer allowed', ['local'], turn => { turn.gate.allowed = () => false; }, /not allowed for remote use/],
      ['the provider is no longer allowed', ['member'], turn => { turn.gate.allowed = () => false; }, /^\[REMOTE_AGENT_UNAVAILABLE\] (?!.*not allowed)/],
      ['the budget is used up', ['local', 'member'], turn => { turn.gate.allowed = budgetPaused; }, /guest budget/],
      ['the agent cannot take it', ['local', 'member'], turn => { Reflect.deleteProperty(turn.engine.handle!, 'steer'); }, /steer is not supported/],
      ['the task has ended', ['local'], turn => { turn.gate.check = async () => {
        turn.gate.current = false;
        setImmediate(() => { turn.gate.current = true; });
        return 'ok';
      }; }, /task has ended/],
    ];
    it.each(refusals.flatMap(([reason, placements, refuse, message]) =>
      placements.map(placement => ({ reason, placement, refuse, message }))))(
      'was not sent if $reason ($placement)', async ({ placement, refuse, message }) => {
        const turn = await runningTurn(placement);
        try {
          refuse(turn);

          const failure = await turn.steer();

          expect(failure.message).toMatch(message);
          expect(classifySteerFailure(failure)).toBe('not-inserted-queue-allowed');
          expect(turn.onSteer).not.toHaveBeenCalled();
        } finally { await turn.close(); }
      });

    it.each(['local', 'member'] as const)('may have been sent if the agent fails after taking it (%s)', async placement => {
      const turn = await runningTurn(placement);
      try {
        turn.onSteer.mockImplementation(() => { throw new Error('connection to the engine was lost'); });

        expect(classifySteerFailure(await turn.steer())).toBe('uncertain');
        expect(turn.onSteer).toHaveBeenCalledTimes(1);
      } finally { await turn.close(); }
    });

    it('may have been sent if the connection to the member drops after forwarding it', async () => {
      const turn = await runningTurn('member');
      try {
        turn.lostSteers.push(async () => { throw new Error('[REMOTE_AGENT_UNAVAILABLE] connection lost'); });
        turn.onSteer.mockImplementation(() => { throw new Error('[REMOTE_AGENT_UNAVAILABLE] connection lost'); });

        expect(classifySteerFailure(await turn.steer())).toBe('uncertain');
        expect(turn.onSteer).toHaveBeenCalledTimes(1);
      } finally { await turn.close(); }
    });
  });

  it.each((['local', 'member'] as const).flatMap(placement =>
    (['permission-policy', 'plain-preflight'] as const).flatMap(mode =>
      (['eof', 'retry'] as const).flatMap(ending =>
        [false, true].map(priorLive => ({ placement, mode, ending, priorLive }))))))(
    'settles a native validation refusal before dispatch on $placement ($mode, $ending, prior=$priorLive)', async ({ placement, mode, ending, priorLive }) => {
      let reject = !priorLive;
      const refusal = mode === 'permission-policy'
        ? new TurnPermissionPolicyUnsupportedError('claude-code', 'bypassPermissions')
        : new Error('Host text-only turns require a local Claude runtime with execution hooks.');
      const validateSendOptions = () => { if (reject) throw refusal; };
      const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO }], owner: { validateSendOptions }, mini: { validateSendOptions },
        switchWorthy: failure => failure.reason === 'remote_agent_closed' });
      const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
      try {
        if (priorLive) {
          await guest.client.call('send', [{ content: 'prior live turn', attachments: [] }, {}]);
          record.emit({ type: 'text', source: 'claude-code', data: { text: 'prior progress' } } as AgentEvent);
          await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'text'));
          record.running = false;
          reject = true;
        }
        const error = await guest.client.call('send', [{ content: 'invalid', attachments: [] }, {}]).catch(error => error);
        expect(error).toMatchObject({ message: refusal.message });
        expect(record.sends).toHaveLength(priorLive ? 1 : 0);
        if (ending === 'retry') {
          reject = false;
          await guest.client.call('send', [{ content: 'valid retry', attachments: [] }, {}]);
          record.emit({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
          await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'done'));
        }
        record.end();
        await waitFor(() => guest.isClosed());
        expect(env.relay.noteRunFailure).toHaveBeenCalledTimes(priorLive ? 1 : 0);
        expect(switchTokenIn(guest.stream) !== undefined).toBe(priorLive);
        expect(record.sends).toHaveLength((priorLive ? 1 : 0) + (ending === 'retry' ? 1 : 0));
        expect(error).toMatchObject({ info: { code: 'TURN_DISPATCH_REJECTED' } });
      } finally { await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
    });

  it.each((['local', 'member'] as const).flatMap(placement =>
    (['old-done', 'old-done-progress', 'stop', 'new-send'] as const).map(mode => ({ placement, mode }))))(
    'uses the evolved old owner after a refused $placement send ($mode)', async ({ placement, mode }) => {
      let entered!: () => void;
      const enteredSend = new Promise<void>(resolve => { entered = resolve; });
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      const onSend = async (record: Started) => {
        if (record.sends.length === 2) {
          entered();
          await released;
          throw new TurnDispatchRejectedError('not dispatched');
        }
      };
      const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO }], owner: { onSend }, mini: { onSend },
        switchWorthy: failure => failure.reason === 'remote_agent_closed' });
      const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
      try {
        await guest.client.call('send', [{ content: 'first', attachments: [] }, {}]);
        record.emit({ type: 'text', source: 'claude-code', data: { text: 'first progress' } } as AgentEvent);
        await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'text'));
        const refused = guest.client.call('send', [{ content: 'refused', attachments: [] }, {}]).catch(error => error);
        await enteredSend;
        if (mode === 'old-done' || mode === 'old-done-progress') {
          record.emit({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
          await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'done'));
          if (mode === 'old-done-progress') {
            record.emit({ type: 'text', source: 'claude-code', data: { text: 'automatic progress' } } as AgentEvent);
            await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'text'
              && (item.event.data as { text?: string }).text === 'automatic progress'));
          }
        } else {
          await guest.client.call('abort', []);
          if (mode === 'new-send') await guest.client.call('send', [{ content: 'new owner', attachments: [] }, {}]);
        }
        release();
        expect(await refused).toBeInstanceOf(Error);
        record.end();
        await waitFor(() => guest.isClosed());
        const unfinished = mode === 'old-done-progress' || mode === 'new-send';
        expect(env.relay.noteRunFailure).toHaveBeenCalledTimes(unfinished ? 1 : 0);
        expect(switchTokenIn(guest.stream) !== undefined).toBe(unfinished);
        expect(record.sends).toHaveLength(mode === 'new-send' ? 3 : 2);
        expect(env.memberStarted.studio).toHaveLength(0);
      } finally { release(); await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
    });

  it.each((['local', 'member'] as const).flatMap(placement =>
    (['unconfirmed', 'timeout', 'terminal-before-reject', 'stop-before-reject', 'definite-rejected', 'preflight-rejected'] as const)
      .map(mode => ({ placement, mode }))))(
    'preserves dispatch uncertainty until a real ending on $placement ($mode)', async ({ placement, mode }) => {
      let allowed = true;
      let doneSeen = () => false;
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      const onSend = async (record: Started) => {
        if (mode === 'terminal-before-reject') {
          record.emit({ type: 'done', source: 'codex', data: {} } as AgentEvent);
          await waitFor(doneSeen);
        }
        if (mode === 'stop-before-reject') await released;
        if (mode === 'definite-rejected') {
          record.running = false;
          throw new TurnDispatchRejectedError('not dispatched');
        }
        if (mode === 'unconfirmed') throw new TurnDispatchUnconfirmedError('acceptance unknown');
        throw new Error('post-dispatch timeout');
      };
      const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO }], owner: { onSend, modelAccess: { isAllowed: () => allowed } }, mini: { onSend },
        switchWorthy: failure => failure.reason === 'remote_agent_closed' });
      const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      doneSeen = () => guest.stream.some(item => item.t === 'event' && item.event.type === 'done');
      const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
      try {
        if (mode === 'preflight-rejected') allowed = false;
        const sending = guest.client.call('send', [{ content: 'first', attachments: [] }, {}]).catch(error => error);
        if (mode === 'stop-before-reject') {
          await waitFor(() => record.sends.length === 1);
          await guest.client.call('abort', []);
          release();
        }
        expect(await sending).toBeInstanceOf(Error);
        expect(switchTokenIn(guest.stream)).toBeUndefined();
        expect(env.relay.noteRunFailure).not.toHaveBeenCalled();
        record.end();
        await waitFor(() => guest.isClosed());
        const unfinished = mode === 'unconfirmed' || mode === 'timeout';
        expect(env.relay.noteRunFailure).toHaveBeenCalledTimes(unfinished ? 1 : 0);
        if (unfinished) expect(env.relay.noteRunFailure.mock.calls[0][2]).toMatchObject({ reason: 'remote_agent_closed' });
        expect(switchTokenIn(guest.stream) !== undefined).toBe(unfinished);
        expect(record.sends).toHaveLength(mode === 'preflight-rejected' ? 0 : 1);
        expect(env.memberStarted.studio).toHaveLength(0);
      } finally { release(); await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
    });

  it.each(['request timed out', 'not authenticated'] as const)('does not turn an uncertain send rejection into an account event or switch offer: %s', async rejection => {
    const env = setup({ mini: { onSend: () => { throw new Error(rejection); } } });
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    try {
      await expect(first.client.call('send', [{ type: 'user', content: 'finish the task' }, {}]))
        .rejects.toThrow(rejection);
      expect(switchTokenIn(first.stream)).toBeUndefined();
      expect(first.stream.some(item => item.t === 'event' && item.event.type === 'error')).toBe(false);
      expect(env.relay.noteRunFailure).not.toHaveBeenCalled();
      expect(env.memberStarted.mini[0].sends).toHaveLength(1);
    } finally {
      await first.client.close('close', 'navigation');
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });

  it('ignores an obsolete quota rejection after the user stops and sends again', async () => {
    let entered!: () => void;
    const sending = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const response = new Promise<void>(resolve => { release = resolve; });
    const env = setup({ mini: { onSend: async record => {
      if (record.sends.length > 1) return;
      entered();
      await response;
      throw new Error('You have hit your usage limit');
    } } });
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    const obsolete = first.client.call('send', [{ type: 'user', content: 'old attempt' }, {}]).catch(error => error);
    try {
      await sending;
      await first.client.call('abort', []);
      await first.client.call('send', [{ type: 'user', content: 'new attempt' }, { groupNewRound: true }]);
      release();
      expect(await obsolete).toMatchObject({ message: expect.stringContaining('usage limit') });
      expect(env.memberStarted.mini[0].sends).toHaveLength(2);
      expect(switchTokenIn(first.stream)).toBeUndefined();
      expect(first.stream.some(item => item.t === 'event' && item.event.type === 'error')).toBe(false);
      expect(env.relay.noteRunFailure).not.toHaveBeenCalled();
    } finally {
      release();
      await first.client.close('close', 'navigation');
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });

  it('holds a quota rejection behind its switch decision without blocking another controller', async () => {
    const env = setup({
      plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_MINI }],
      mini: { onSend: record => {
        if (record !== failing) return;
        record.emit(USAGE_LIMIT_ERROR);
        throw new Error('You have hit your usage limit');
      } },
    });
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    const failing = env.memberStarted.mini[0];
    const other = await openAsGuest(env, GUEST_B, openPayload(SESSION, { acceptsGroupSwitch: true }));
    let release!: () => void;
    const decision = new Promise<void>(resolve => { release = resolve; });
    env.relay.plan.mockImplementationOnce(async () => {
      await decision;
      return { kind: 'member', ...MEMBER_STUDIO };
    });
    let rejected = false;
    const send = first.client.call('send', [{ type: 'user', content: 'finish the task' }, {}]).catch(error => {
      rejected = true;
      return error;
    });
    try {
      await waitFor(() => env.relay.plan.mock.calls.length === 3);
      await other.client.call('send', [{ type: 'user', content: 'unrelated task' }, {}]);
      expect(env.memberStarted.mini[1].sends).toHaveLength(1);
      expect(other.isClosed()).toBe(false);
      expect(switchTokenIn(other.stream)).toBeUndefined();
      expect(rejected).toBe(false);
      release();
      expect(await send).toMatchObject({ message: expect.stringContaining('usage limit') });
      expect(switchTokenIn(first.stream)).toBeDefined();
      expect(first.stream.filter(item => item.t === 'event' && item.event.type === 'error')).toHaveLength(1);
    } finally {
      release();
      await Promise.all([first.client.close('close', 'navigation'), other.client.close('close', 'navigation')]);
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });

  it.each([
    ['local', 'end'], ['local', 'error'], ['local', 'explicit'],
    ['member', 'end'], ['member', 'error'], ['member', 'explicit'],
  ] as const)('settles pending quota recovery on %s shutdown (%s)', async (placement, endKind) => {
    let rejectQuota = placement === 'member';
    const env = setup({
      plans: [
        placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_MINI },
      ],
      owner: { onSend: () => { throw new Error('You have hit your usage limit'); } },
      intercept: async (_device, request, forward) => {
        if (rejectQuota && request.op === 'call' && request.method === 'send') {
          rejectQuota = false;
          throw new Error('You have hit your usage limit');
        }
        return forward();
      },
    });
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
    const other = await openAsGuest(env, GUEST_B, openPayload(SESSION));
    const memberEnded = placement === 'member'
      ? vi.spyOn(env.relay.connect(MEMBER_MINI.agentDeviceId).poller, 'unregister')
      : null;
    let release!: () => void;
    const decision = new Promise<void>(resolve => { release = resolve; });
    env.relay.plan.mockImplementationOnce(async () => {
      await decision;
      return { kind: 'member', ...MEMBER_STUDIO };
    });
    const send = first.client.call('send', [{ content: 'finish the task' }, {}]).catch(error => error);
    try {
      await waitFor(() => env.relay.plan.mock.calls.length === 3);
      if (endKind === 'explicit') {
        await first.client.close('close', 'navigation');
        expect(first.isClosed()).toBe(true);
        release();
        await send;
        expect(switchTokenIn(first.stream)).toBeUndefined();
        expect(first.stream.some(item => item.t === 'event' && item.event.type === 'error')).toBe(false);
        return;
      }
      record.end(endKind === 'error' ? new Error('agent stream ended unexpectedly') : undefined);
      if (memberEnded) await waitFor(() => memberEnded.mock.calls.length > 0);
      await other.client.call('send', [{ content: 'unrelated task' }, {}]);
      expect(first.isClosed()).toBe(false);
      expect(other.isClosed()).toBe(false);
      release();
      expect(await send).toMatchObject({ message: expect.stringContaining('usage limit') });
      await waitFor(() => first.isClosed());
      expect(switchTokenIn(first.stream)).toBeDefined();
      expect(first.stream.filter(item => item.t === 'event' && item.event.type === 'error')).toHaveLength(1);
      expect(env.relay.noteRunFailure).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await Promise.all([first.client.close('close', 'navigation'), other.client.close('close', 'navigation')]);
      for (const host of [env.owner, ...Object.values(env.members)]) { await host.abortAll(); host.dispose(); }
    }
  });

  it('sends the switch token before the error, and the reopened task avoids the failed computer', async () => {
    const env = setup({
      plans: [
        { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO },
        { kind: 'member', ...MEMBER_STUDIO },
      ],
    });
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    env.memberStarted.mini[0].emit(USAGE_LIMIT_ERROR);
    await waitFor(() => first.stream.some((item) => item.t === 'event' && item.event.type === 'error'));
    const token = switchTokenIn(first.stream);
    expect(token).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    const tokenAt = first.stream.findIndex((item) => item.t === 'state' && item.state.providerGroupSwitch === token);
    const errorAt = first.stream.findIndex((item) => item.t === 'event' && item.event.type === 'error');
    expect(tokenAt).toBeLessThan(errorAt);
    expect(env.relay.noteRunFailure).toHaveBeenCalledWith(
      'shared-provider',
      MEMBER_MINI,
      expect.objectContaining({ usageLimit: true, message: 'You have hit your usage limit' }),
      'claude-opus',
    );
    expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({ exclude: new Set([MEMBER_MINI.memberKey]) }));
    await first.client.close('close', 'navigation');

    const reopened = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true, groupSwitchToken: token }));
    expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({ exclude: new Set([MEMBER_MINI.memberKey]) }));
    expect(env.memberStarted.studio).toHaveLength(1);
    await reopened.client.close('close', 'navigation');
  });

  it('records a stable switch decision without token or account details', async () => {
    const logs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const env = setup({
      plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }],
      owner: { log: {
        debug: () => undefined,
        info: (message, meta) => logs.push({ message, meta }),
        warn: (message, meta) => logs.push({ message, meta }),
      } },
    });
    const task = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    try {
      env.memberStarted.mini[0].emit({ type: 'error', data: { message: 'You have hit your usage limit', isTerminal: true,
        usageLimit: true, sdkError: 'upstream body quoting private-notes.md from the chat' } } as AgentEvent);
      await waitFor(() => switchTokenIn(task.stream) !== undefined);
      const decision = logs.find(item => item.message === 'remote agent group switch decision');
      expect(decision?.meta).toMatchObject({ cause: 'usage-limit', outcome: 'issued', reason: 'replacement-available' });
      const serialized = JSON.stringify(logs);
      expect(serialized).not.toContain('usage limit');
      expect(serialized).not.toContain('providerId');
      expect(serialized).not.toContain('token');
      expect(serialized).not.toContain('private-notes');
    } finally {
      await task.client.close('close', 'navigation');
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it.each([
    { code: 'REMOTE_AGENT_UNAVAILABLE', autoSwitch: true, offersSwitch: true },
    { code: 'INVALID_PARAMS', autoSwitch: true, offersSwitch: false },
    { code: 'SESSION_RUNNING', autoSwitch: true, offersSwitch: false },
    { code: 'REMOTE_AGENT_UNAVAILABLE', autoSwitch: false, offersSwitch: false },
  ])('续接的 $code 错误，autoSwitch=$autoSwitch，是否发换电脑凭证=$offersSwitch', async ({ code, autoSwitch, offersSwitch }) => {
    let failResume = false;
    const env = setup({
      intercept: async (_agentDeviceId, request, forward) => {
        if (failResume && request.op === 'open') throw new Error(`[${code}] cannot reopen`);
        return forward();
      },
      plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }],
    });
    env.relay.noteStartFailure.mockImplementation(startFailurePolicy(autoSwitch));
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    const nativeId = first.started.id as string;
    await first.client.close('close', 'navigation');
    await waitFor(() => env.members.mini.runCount() === 0);

    failResume = true;
    const poller = new RemoteAgentPoller(async (args) => jsonRoundTrip(await env.owner.handle(GUEST_A, jsonRoundTrip(args[0]))));
    const stream: Array<Record<string, unknown>> = [];
    const client = new RemoteAgentRunClient(runId(), poller, {
      onEvent: () => undefined,
      onState: (state) => { stream.push(state); },
      onRequest: async () => ({ type: 'callback', value: undefined }),
      onWs: () => undefined,
      onClosed: () => undefined,
    }, () => `33333333-3333-4333-8333-${String(runSeq).padStart(12, '0')}`);
    await expect(client.open('claude-code', openPayload(SESSION, { acceptsGroupSwitch: true, options: { resumeSessionId: nativeId } })))
      .rejects.toThrow();
    expect(stream.some((state) => typeof state.providerGroupSwitch === 'string')).toBe(offersSwitch);
    expect(env.relay.plan).toHaveBeenCalledTimes(offersSwitch ? 2 : 1);
    if (offersSwitch) {
      expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({ exclude: new Set([MEMBER_MINI.memberKey]) }));
    }
  });

  it.each([
    { code: 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED', autoSwitch: true, groupDeleted: false, offersSwitch: true },
    { code: 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED', autoSwitch: false, groupDeleted: false, offersSwitch: false },
    { code: 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED', autoSwitch: true, groupDeleted: true, offersSwitch: false },
    { code: 'INVALID_PARAMS', autoSwitch: true, groupDeleted: false, offersSwitch: false },
  ])('历史中转成员移出组后续接报 $code (autoSwitch=$autoSwitch, deleted=$groupDeleted)，发凭证=$offersSwitch', async ({ code, autoSwitch, groupDeleted, offersSwitch }) => {
    let failResume = false;
    const router = { markCooling: vi.fn() } as unknown as ProviderGroupRouter & { markCooling: ReturnType<typeof vi.fn> };
    const env = setup({
      intercept: async (_agentDeviceId, request, forward) => {
        if (failResume && request.op === 'open') throw new Error(`[${code}] provider disabled`);
        return forward();
      },
      plans: [
        { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO },
        { kind: 'member', ...MEMBER_STUDIO },
      ],
    });
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    const nativeId = first.started.id as string;
    await first.client.close('close', 'navigation');
    await waitFor(() => env.members.mini.runCount() === 0);

    env.relay.noteStartFailure.mockImplementation(startFailurePolicy(autoSwitch, {
      members: [MEMBER_STUDIO],
      groupDeleted,
      router,
    }));
    failResume = true;
    const poller = new RemoteAgentPoller(async (args) => jsonRoundTrip(await env.owner.handle(GUEST_A, jsonRoundTrip(args[0]))));
    const stream: Array<Record<string, unknown>> = [];
    const client = new RemoteAgentRunClient(runId(), poller, {
      onEvent: () => undefined,
      onState: (state) => { stream.push(state); },
      onRequest: async () => ({ type: 'callback', value: undefined }),
      onWs: () => undefined,
      onClosed: () => undefined,
    }, () => `33333333-3333-4333-8333-${String(runSeq).padStart(12, '0')}`);
    await expect(client.open('claude-code', openPayload(SESSION, { acceptsGroupSwitch: true, options: { resumeSessionId: nativeId } })))
      .rejects.toThrow();

    const token = stream.map((state) => state.providerGroupSwitch).find((v): v is string => typeof v === 'string');
    expect(!!token).toBe(offersSwitch);
    expect(router.markCooling).not.toHaveBeenCalled();
    if (offersSwitch) {
      failResume = false;
      const reopened = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true, groupSwitchToken: token }));
      expect(env.memberStarted.studio).toHaveLength(1);
      await reopened.client.close('close', 'navigation');
    }
  });

  it.each((['available', 'no-spare', 'revoked', 'unconfirmed'] as const)
    .flatMap(mode => [false, true].map(assigned => ({ mode, assigned }))))(
    'recovers an old shared task within its local account pool ($mode, assigned=$assigned)', async ({ mode, assigned }) => {
    const placement = assigned ? { groupAssigned: true as const } : {};
    let exhausted = false;
    let allowed = true;
    const probe = vi.fn(async () => {
      if (mode === 'revoked') allowed = false;
      return mode !== 'no-spare';
    });
    const env = setup({ owner: {
      canSwitchLocalAccount: probe,
      modelAccess: { isAllowed: () => allowed },
      beforeStart: async input => {
        if (exhausted && input.options.resumeSessionId) {
          const error = new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] quota exhausted');
          throw mode === 'unconfirmed' ? error : new AgentStartupStoppedError(error);
        }
      },
    } });
    env.relay.plan.mockResolvedValue(null);
    env.relay.noteStartFailure.mockReturnValue(false);
    try {
      const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { ...placement, acceptsGroupSwitch: true }));
      const nativeId = first.started.id as string;
      await first.client.close('close', 'navigation');
      exhausted = true;
      const states: Record<string, unknown>[] = [];
      await expect(openAsGuest(env, GUEST_A, openPayload(SESSION, {
        ...placement, acceptsGroupSwitch: true, options: { resumeSessionId: nativeId },
      }), { onState: state => { states.push(state); } })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
      const token = states.map(state => state.providerGroupSwitch).find(Boolean);
      expect(!!token).toBe(mode === 'available');
      if (mode === 'unconfirmed') expect(probe).not.toHaveBeenCalled();
      else expect(probe).toHaveBeenCalledWith({ providerId: 'shared-provider', ...(assigned ? { trust: 'guest' } : {}),
        hostSessionId: hostSessionIdFor(GUEST_A, SESSION), nativeSessionId: nativeId, model: 'claude-opus' });
      if (mode === 'available') {
        const fresh = await openAsGuest(env, GUEST_A, openPayload(SESSION, { ...placement, acceptsGroupSwitch: true, groupSwitchToken: token }));
        expect(env.ownerStarted.at(-1)!.input.options.resumeSessionId).toBeUndefined();
        await fresh.client.close('close', 'navigation');
        const again: Record<string, unknown>[] = [];
        await expect(openAsGuest(env, GUEST_A, openPayload(SESSION, {
          ...placement, acceptsGroupSwitch: true, options: { resumeSessionId: nativeId },
        }), { onState: state => { again.push(state); } })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
        expect(again.some(state => state.providerGroupSwitch)).toBe(false);
        expect(probe).toHaveBeenCalledTimes(1);
      }
      if (assigned) {
        expect(env.relay.plan).not.toHaveBeenCalled();
        expect(env.relay.noteStartFailure).not.toHaveBeenCalled();
      }
    } finally {
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it.each(['abort', 'new-send', 'model-change'] as const)('discards a stale local-pool probe after %s', async action => {
    let entered!: () => void;
    const probing = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const pendingProbe = new Promise<void>(resolve => { release = resolve; });
    const probe = vi.fn(async () => true).mockImplementationOnce(async () => {
      entered();
      await pendingProbe;
      return true;
    });
    const env = setup({ owner: {
      canSwitchLocalAccount: probe,
      onSend: record => { if (record.sends.length === 1) throw new Error('You have hit your usage limit'); },
    } });
    env.relay.plan.mockResolvedValue(null);
    env.relay.noteRunFailure.mockReturnValue(false);
    const task = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    const obsolete = task.client.call('send', [{ content: 'old input', attachments: [] }, {}]).catch(error => error);
    try {
      await probing;
      if (action === 'model-change') await task.client.call('setModel', ['another-model']);
      else await task.client.call('abort', []);
      if (action === 'new-send')
        await task.client.call('send', [{ content: 'replacement input', attachments: [] }, { groupNewRound: true }]);
      release();
      await obsolete;
      expect(switchTokenIn(task.stream)).toBeUndefined();
      if (action === 'new-send') {
        env.ownerStarted[0].emit({ type: 'text', source: 'claude-code', data: { text: 'replacement turn progress' } } as AgentEvent);
        env.ownerStarted[0].emit(USAGE_LIMIT_ERROR);
        await waitFor(() => task.stream.some(item => item.t === 'event' && item.event.type === 'error'));
        expect(switchTokenIn(task.stream)).toBeTruthy();
        expect(probe).toHaveBeenCalledTimes(2);
      }
    } finally {
      release();
      await task.client.close('close', 'navigation');
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it.each([true, false])('probes the assigned Claude pool on a live weekly limit before reconnect (spare=%s)', async spare => {
    const message = '[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=1798668000000';
    const probe = vi.fn(async () => spare);
    const env = setup({ owner: {
      canSwitchLocalAccount: probe,
      onSend: () => { throw new Error(message); },
      beforeStart: async input => {
        if (input.options.resumeSessionId) throw new AgentStartupStoppedError(new Error(message));
      },
    } });
    const placement = { groupAssigned: true, acceptsGroupSwitch: true };
    try {
      const task = await openAsGuest(env, GUEST_A, openPayload(SESSION, placement));
      const nativeId = task.started.id as string;
      await expect(task.client.call('send', [{ content: 'continue', attachments: [] }, {}])).rejects.toThrow(message);
      expect(probe).toHaveBeenCalledExactlyOnceWith({
        providerId: 'shared-provider', trust: 'guest', hostSessionId: hostSessionIdFor(GUEST_A, SESSION),
        nativeSessionId: nativeId, model: 'claude-opus',
      });
      const token = switchTokenIn(task.stream);
      expect(Boolean(token)).toBe(spare);
      expect(task.stream.some(item => item.t === 'event' && item.event.type === 'error')).toBe(false);
      await task.client.close('close', 'navigation');
      const states: Record<string, unknown>[] = [];
      await expect(openAsGuest(env, GUEST_A, openPayload(SESSION, {
        ...placement, options: { resumeSessionId: nativeId },
      }), { onState: state => { states.push(state); } })).rejects.toThrow(message);
      expect(states.map(state => state.providerGroupSwitch).find(Boolean)).toBe(token);
      expect(probe).toHaveBeenCalledTimes(2);
      if (token) {
        const next = await openAsGuest(env, GUEST_A, openPayload(SESSION, { ...placement, groupSwitchToken: token }));
        expect(env.ownerStarted.at(-1)!.input.options.resumeSessionId).toBeUndefined();
        await next.client.close('close', 'navigation');
      }
      expect(env.relay.plan).not.toHaveBeenCalled();
    } finally {
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it.each(['available', 'unconfirmed'] as const)(
    'offers a local replacement only after a confirmed assigned Claude startup failure (%s)', async mode => {
      const probe = vi.fn(async () => true);
      const env = setup({ owner: {
        canSwitchLocalAccount: probe,
        beforeStart: async () => {
          const error = new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] quota exhausted');
          throw mode === 'unconfirmed' ? error : new AgentStartupStoppedError(error);
        },
      } });
      const placement = { groupAssigned: true, acceptsGroupSwitch: true };
      const attempt = async (groupSwitchToken?: string) => {
        const states: Record<string, unknown>[] = [];
        await expect(openAsGuest(env, GUEST_A, openPayload(SESSION, { ...placement, groupSwitchToken }),
          { onState: state => { states.push(state); } })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
        return states.map(state => state.providerGroupSwitch).find((v): v is string => typeof v === 'string');
      };
      try {
        const token = await attempt();
        expect(Boolean(token)).toBe(mode === 'available');
        if (token) expect(await attempt(token)).toBeUndefined();
        expect(probe).toHaveBeenCalledTimes(mode === 'available' ? 1 : 0);
        expect(env.relay.plan).not.toHaveBeenCalled();
        expect(env.relay.noteStartFailure).not.toHaveBeenCalled();
      } finally {
        await env.owner.dispose();
        await Promise.all(Object.values(env.members).map(member => member.dispose()));
      }
    });

  it.each(['available', 'no-spare', 'revoked', 'old-controller'] as const)(
    'checks only the local Claude pool for a guest placed by another group (%s)', async mode => {
      let allowed = true;
      const probe = vi.fn(async () => {
        if (mode === 'revoked') allowed = false;
        return mode !== 'no-spare';
      });
      const env = setup({ owner: { canSwitchLocalAccount: probe, modelAccess: { isAllowed: () => allowed } } });
      const assigned = { groupAssigned: true, ...(mode === 'old-controller' ? {} : { acceptsGroupSwitch: true }) };
      try {
        const task = await openAsGuest(env, GUEST_A, openPayload(SESSION, assigned));
        await task.client.call('send', [{ content: 'continue', attachments: [] }, {}]);
        env.ownerStarted[0].emit(USAGE_LIMIT_ERROR);
        await waitFor(() => task.stream.some(item => item.t === 'event' && item.event.type === 'error'));
        const token = switchTokenIn(task.stream);
        expect(Boolean(token)).toBe(mode === 'available');
        expect(probe).toHaveBeenCalledTimes(mode === 'old-controller' ? 0 : 1);
        await task.client.close('close', 'navigation');
        if (token) {
          const next = await openAsGuest(env, GUEST_A, openPayload(SESSION, { ...assigned, groupSwitchToken: token }));
          expect(env.ownerStarted).toHaveLength(2);
          await next.client.close('close', 'navigation');
        }
        expect(env.relay.noteRunFailure).not.toHaveBeenCalled();
        expect(env.relay.plan).not.toHaveBeenCalled();
      } finally {
        await env.owner.dispose();
        await Promise.all(Object.values(env.members).map(member => member.dispose()));
      }
    });

  it('offers the same local-pool handoff after a shared turn reaches its usage limit', async () => {
    const env = setup({ owner: { canSwitchLocalAccount: async () => true } });
    env.relay.plan.mockResolvedValue(null);
    env.relay.noteRunFailure.mockReturnValue(false);
    try {
      const task = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      await task.client.call('send', [{ content: 'continue', attachments: [] }, {}]);
      env.ownerStarted[0].emit(USAGE_LIMIT_ERROR);
      await waitFor(() => task.stream.some(item => item.t === 'event' && item.event.type === 'error'));
      expect(switchTokenIn(task.stream)).toBeTruthy();
      expect(env.relay.noteRunFailure).not.toHaveBeenCalled();
      await task.client.close('close', 'navigation');
    } finally {
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it.each(['relayed replacement', 'local replacement', 'repeated open'] as const)(
    'keeps the account switch timeline accurate for a %s', async scenario => {
      const rows: Record<string, unknown>[] = [];
      const local = scenario === 'local replacement';
      const env = setup({
        owner: { relaySwitchLog: (_message, fields) => rows.push(fields) },
        plans: [
          { kind: 'member', ...MEMBER_MINI },
          { kind: 'member', ...MEMBER_STUDIO },
          local ? { kind: 'local' } : { kind: 'member', ...MEMBER_STUDIO },
          { kind: 'member', ...MEMBER_STUDIO },
        ],
      });
      try {
        const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
        env.memberStarted.mini[0].emit(USAGE_LIMIT_ERROR);
        await waitFor(() => switchTokenIn(first.stream) !== undefined);
        const token = switchTokenIn(first.stream)!;
        await first.client.close('close', 'navigation');
        const openReplacement = () => openAsGuest(env, GUEST_A, openPayload(SESSION, {
          acceptsGroupSwitch: true, groupSwitchToken: token,
        }));
        const opened = await openReplacement();
        try {
          const originalRef = first.client.runId.slice(0, 13);
          const runRef = opened.client.runId.slice(0, 13);
          if (scenario === 'repeated open') {
            await opened.client.close('close', 'navigation');
            const again = await openReplacement();
            try {
              expect(env.memberStarted.studio).toHaveLength(2);
              const retryRef = again.client.runId.slice(0, 13);
              const expected = [runRef, retryRef].map(ref => expect.objectContaining({ runRef: ref, previousRunRef: originalRef }));
              for (const stage of ['redemption', 'handoff', 'startup']) {
                expect(rows.filter(row => row.stage === stage)).toEqual(expected);
              }
              const startups = rows.filter(row => row.stage === 'startup');
              expect(startups.map(row => row.outcome)).toEqual(['started', 'started']);
              expect(new Set(startups.map(row => row.downstreamRunRef)).size).toBe(2);
            } finally { await again.client.close('close', 'navigation'); }
          } else {
            expect(rows).toContainEqual(expect.objectContaining({ stage: 'candidate', target: 'other-device' }));
            for (const stage of ['redemption', 'handoff', 'startup']) {
              expect(rows.filter(row => row.stage === stage)).toEqual([expect.objectContaining({
                runRef, previousRunRef: originalRef, target: local ? 'host-local' : 'other-device',
              })]);
            }
            const executor = local ? env.ownerStarted[0] : env.memberStarted.studio[0];
            await opened.client.call('send', [{ type: 'user', content: 'foreground test input' }]);
            executor.emit({ type: 'done', source: 'claude-code', turnScope: 'background', data: {} });
            executor.emit({ type: 'error', source: 'claude-code', data: { message: 'foreground test failure', isTerminal: true } });
            await waitFor(() => opened.stream.some(item => item.t === 'event' && item.event.type === 'error'));
            expect(rows.filter(row => row.stage === 'terminal')).toEqual([
              expect.objectContaining({ runRef, outcome: 'failed' }),
            ]);
          }
        } finally { await opened.client.close('close', 'navigation'); }
      } finally {
        await env.owner.dispose();
        await Promise.all(Object.values(env.members).map(member => member.dispose()));
      }
    },
  );

  it.each([
    { label: 'the visitor waits before uploading', wait: 10_000, transfer: 2_000, chunks: 2, locked: false },
    { label: 'the repeated upload is slow', wait: 1_000, transfer: 11_000, chunks: 2, locked: false },
    { label: 'the open is handled under the direct guest lock', wait: 1_000, transfer: 11_000, chunks: 2, locked: true },
    { label: 'the payload arrives as one chunk', wait: 12_000, transfer: 0, chunks: 1, locked: false },
    { label: 'nothing was uploaded separately', wait: 12_000, transfer: 0, chunks: 0, locked: false },
  ])('shows where the time before redemption went when $label', async ({ wait, transfer, chunks, locked }) => {
    const rows: Record<string, unknown>[] = [];
    const env = setup({
      owner: {
        relaySwitchLog: (_message, fields) => rows.push(fields),
        ...(locked ? { directGuestExecution: {
          ownerScope: () => 'owner', sessionDelegated: () => false, sessionAllowed: () => true, switched: async () => true,
        } as unknown as Parameters<typeof createRemoteAgentHost>[0]['directGuestExecution'] } : {}),
      },
      plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }, { kind: 'member', ...MEMBER_STUDIO }],
    });
    let clock = 50_000;
    const timer = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    try {
      const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      env.memberStarted.mini[0].emit(USAGE_LIMIT_ERROR);
      await waitFor(() => switchTokenIn(first.stream) !== undefined);
      await first.client.close('close', 'navigation');
      const payload = openPayload(SESSION, { acceptsGroupSwitch: true, groupSwitchToken: switchTokenIn(first.stream)! });
      const gz = gzipSync(JSON.stringify(payload));
      const chunkBytes = Math.ceil(gz.length / Math.max(1, chunks));
      const uploadId = runId();
      const upload = (index: number) => env.owner.handle(GUEST_A, {
        op: 'upload', uploadId, index, data: gz.subarray(index * chunkBytes, (index + 1) * chunkBytes).toString('base64'),
      });
      clock += wait;
      for (let index = 0; index < chunks; index += 1) {
        if (index > 0) clock += transfer;
        await upload(index);
      }
      const settle = chunks > 0 ? 500 : 0;
      clock += settle;
      if (chunks > 0) await upload(chunks - 1);
      env.relay.plan.mockImplementationOnce(async () => {
        clock += 600;
        return { kind: 'member', ...MEMBER_STUDIO };
      });
      const replacement = runId();
      await env.owner.handle(GUEST_A, {
        op: 'open', runId: replacement, agentKind: 'claude-code',
        payload: chunks === 0 ? { json: payload } : { uploadId, chunks, bytes: gz.length },
      });
      const redemption = rows.find(row => row.stage === 'redemption');
      expect(redemption).toMatchObject({
        outcome: 'accepted', runRef: replacement.slice(0, 13), openReceivedMs: wait + transfer + settle, elapsedMs: wait + transfer + settle + 600,
      });
      if (chunks === 0) expect(Object.keys(redemption!).filter(name => /^upload|Chunk/.test(name))).toEqual([]);
      else expect(redemption).toMatchObject({
        firstChunkReceivedMs: wait, lastChunkReceivedMs: wait + transfer, uploadBytes: gz.length, uploadChunks: chunks,
      });
      expect(rows.filter(row => row.stage !== 'redemption' && ('openReceivedMs' in row || 'firstChunkReceivedMs' in row))).toEqual([]);
    } finally {
      timer.mockRestore();
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it.each(['relay to host', 'host to relay'] as const)(
    'attributes the final startup and terminal logs when the first executor fails (%s)', async direction => {
      const rows: Record<string, unknown>[] = [];
      const relayOpens: string[] = [];
      const localFallback = direction === 'relay to host';
      const env = setup({
        owner: {
          relaySwitchLog: (_message, fields) => rows.push(fields),
          beforeStart: async () => { if (!localFallback) throw new Error('first local startup stopped'); },
        },
        plans: [
          { kind: 'member', ...MEMBER_MINI },
          { kind: 'member', ...MEMBER_STUDIO },
          localFallback ? { kind: 'member', ...MEMBER_STUDIO } : { kind: 'local' },
          localFallback ? { kind: 'local' } : { kind: 'member', ...MEMBER_STUDIO },
        ],
        intercept: async (device, request, forward) => {
          if (device === MEMBER_STUDIO.agentDeviceId && request.op === 'open') {
            relayOpens.push(String(request.runId));
            if (localFallback) throw new Error('first relay startup stopped');
          }
          return forward();
        },
      });
      try {
        const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
        env.memberStarted.mini[0].emit(USAGE_LIMIT_ERROR);
        await waitFor(() => switchTokenIn(first.stream) !== undefined);
        const token = switchTokenIn(first.stream)!;
        await first.client.close('close', 'navigation');
        const opened = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true, groupSwitchToken: token }));
        try {
          const runRef = opened.client.runId.slice(0, 13);
          const startingTarget = localFallback ? 'other-device' : 'host-local';
          const finalTarget = localFallback ? 'host-local' : 'other-device';
          expect(relayOpens).toHaveLength(1);
          expect(env.ownerStarted).toHaveLength(localFallback ? 1 : 0);
          expect(env.memberStarted.studio).toHaveLength(localFallback ? 0 : 1);
          expect(rows.filter(row => row.stage === 'redemption')).toEqual([
            expect.objectContaining({ runRef, target: startingTarget }),
          ]);
          const executor = localFallback ? env.ownerStarted[0] : env.memberStarted.studio[0];
          await opened.client.call('send', [{ type: 'user', content: 'finish on the fallback executor' }]);
          executor.emit({ type: 'done', source: 'claude-code', data: {} });
          await waitFor(() => opened.stream.some(item => item.t === 'event' && item.event.type === 'done'));
          for (const [stage, outcome] of [['startup', 'started'], ['terminal', 'completed']] as const) {
            const logged = rows.filter(row => row.stage === stage);
            expect(logged).toEqual([expect.objectContaining({ runRef, target: finalTarget, outcome })]);
            if (localFallback) expect(logged[0]).not.toHaveProperty('downstreamRunRef');
            else expect(logged[0].downstreamRunRef).toBe(relayOpens[0].slice(0, 13));
          }
        } finally { await opened.client.close('close', 'navigation'); }
      } finally {
        await env.owner.dispose();
        await Promise.all(Object.values(env.members).map(member => member.dispose()));
      }
    },
  );

  it.each([
    { signal: 'poll failure', outcome: 'unconfirmed', reason: 'read-failed' },
    { signal: 'bare EOF', outcome: 'unconfirmed', reason: 'ended' },
    { signal: 'executor error', outcome: 'failed', reason: 'error' },
    { signal: 'executor close', outcome: 'closed', reason: 'controller-disconnected' },
    { signal: 'poll failure after done', outcome: 'completed', reason: 'read-failed' },
  ])('records $outcome for a relayed replacement after $signal', async ({ signal, outcome, reason }) => {
    const rows: Record<string, unknown>[] = [];
    let stopPolling = false;
    const env = setup({
      owner: { relaySwitchLog: (_message, fields) => rows.push(fields) },
      plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }, { kind: 'member', ...MEMBER_STUDIO }],
      intercept: async (device, request, forward) => {
        if (!stopPolling || device !== MEMBER_STUDIO.agentDeviceId || request.op !== 'poll') return forward();
        if (signal !== 'bare EOF') throw new Error('the relay could not read the executor stream');
        const runs = request.runs as { runId: string; cursor: number }[];
        return { runs: runs.map(entry => ({ ...entry, done: true })) };
      },
    });
    try {
      const original = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      env.memberStarted.mini[0].emit(USAGE_LIMIT_ERROR);
      await waitFor(() => switchTokenIn(original.stream) !== undefined);
      const token = switchTokenIn(original.stream)!;
      await original.client.close('close', 'navigation');
      const opened = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true, groupSwitchToken: token }));
      try {
        const executor = env.memberStarted.studio[0];
        if (signal === 'executor error') executor.end(new Error('executor stream failed'));
        else if (signal === 'executor close') await env.members.studio.abortAll('navigation');
        else {
          if (signal === 'poll failure after done') {
            await opened.client.call('send', [{ type: 'user', content: 'finish before losing the link' }]);
            executor.emit({ type: 'done', source: 'claude-code', data: {} });
            await waitFor(() => opened.stream.some(item => item.t === 'event' && item.event.type === 'done'));
          }
          stopPolling = true;
          executor.emit({ type: 'status', source: 'claude-code', data: { status: 'wake-poll' } });
        }
        await waitFor(() => opened.isClosed());
        expect(opened.closedReason()).toBe(reason);
        expect(rows.filter(row => row.stage === 'terminal')).toEqual([expect.objectContaining({
          runRef: opened.client.runId.slice(0, 13), target: 'other-device', outcome,
        })]);
      } finally { await opened.client.close('close', 'navigation'); }
    } finally {
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it.each([
    { fallback: null, error: 'the agent could not start' },
    { fallback: { kind: 'unavailable', full: true } as const, error: 'REMOTE_AGENT_GROUP_FULL' },
    {
      fallback: { kind: 'unavailable', cooling: { model: 'claude-fable-5-2', resetAtMs: 1794978600000 } } as const,
      error: 'REMOTE_AGENT_GROUP_COOLING',
    },
  ])('records a failed Host replacement when the guest receives $error', async ({ fallback, error }) => {
    const rows: Record<string, unknown>[] = [];
    const env = setup({
      owner: { failStart: true, relaySwitchLog: (_message, fields) => rows.push(fields) },
      plans: [
        { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO },
        { kind: 'local' },
        fallback,
      ],
    });
    try {
      const original = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      env.memberStarted.mini[0].emit(USAGE_LIMIT_ERROR);
      await waitFor(() => switchTokenIn(original.stream) !== undefined);
      const token = switchTokenIn(original.stream)!;
      await original.client.close('close', 'navigation');

      await expect(openAsGuest(env, GUEST_A, openPayload(SESSION, {
        acceptsGroupSwitch: true, groupSwitchToken: token,
      }))).rejects.toThrow(error);
      expect(env.memberStarted.studio).toHaveLength(0);
      const handoff = rows.find(row => row.stage === 'handoff');
      expect(handoff?.runRef).toEqual(expect.any(String));
      expect(rows.filter(row => row.stage === 'startup' || row.stage === 'terminal')).toEqual(
        ['startup', 'terminal'].map(stage => expect.objectContaining({
          stage, runRef: handoff?.runRef, previousRunRef: original.client.runId.slice(0, 13),
          target: 'host-local', outcome: 'failed',
        })),
      );
    } finally {
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it('accepts a retried token only from the shared user and task it was sent to', async () => {
    const switched = vi.fn(async () => undefined);
    const env = setup({
      owner: { directGuestExecution: {
        ownerScope: () => 'owner', allocate: async () => null,
        status: () => undefined, release: async () => undefined, switch: async () => ({}),
        switched, sessionAllowed: () => true, sessionDelegated: () => false,
        usage: () => undefined, delegate: async () => false, forget: () => false,
      } },
      plans: [
        { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO },
        { kind: 'member', ...MEMBER_STUDIO },
        { kind: 'member', ...MEMBER_STUDIO },
        { kind: 'member', ...MEMBER_STUDIO },
      ],
    });
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    env.memberStarted.mini[0].emit(USAGE_LIMIT_ERROR);
    await waitFor(() => switchTokenIn(first.stream) !== undefined);
    const token = switchTokenIn(first.stream)!;
    await first.client.close('close', 'navigation');

    const otherGuest = await openAsGuest(env, GUEST_B, openPayload(SESSION, { groupSwitchToken: token }));
    expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({ exclude: new Set() }));
    await otherGuest.client.close('close', 'navigation');
    const otherTask = await openAsGuest(env, GUEST_A, openPayload('task-2', { groupSwitchToken: token }));
    expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({ exclude: new Set() }));
    await otherTask.client.close('close', 'navigation');
    expect(switched).not.toHaveBeenCalled();

    const used = await openAsGuest(env, GUEST_A, openPayload(SESSION, { groupSwitchToken: token }));
    expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({ exclude: new Set([MEMBER_MINI.memberKey]) }));
    expect(switched).toHaveBeenCalledWith(GUEST_A, SESSION, token);
    await used.client.close('close', 'navigation');
    const again = await openAsGuest(env, GUEST_A, openPayload(SESSION, { groupSwitchToken: token }));
    expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({ exclude: new Set([MEMBER_MINI.memberKey]) }));
    await again.client.close('close', 'navigation');
  });

  it('only forwards the original error to old shared users, or when the failure is not about the computer', async () => {
    const env = setup({
      plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_MINI }],
      switchWorthy: (failure) => failure.usageLimit === true,
    });
    const legacy = await openAsGuest(env, GUEST_A, openPayload(SESSION));
    env.memberStarted.mini[0].emit(USAGE_LIMIT_ERROR);
    await waitFor(() => legacy.stream.some((item) => item.t === 'event' && item.event.type === 'error'));
    expect(switchTokenIn(legacy.stream)).toBeUndefined();
    expect(env.relay.noteRunFailure).toHaveBeenCalledTimes(1);
    await legacy.client.close('close', 'navigation');

    const declared = await openAsGuest(env, GUEST_B, openPayload(SESSION, { acceptsGroupSwitch: true }));
    env.memberStarted.mini[1].emit({ type: 'error', data: { message: 'prompt is too long', isTerminal: true } } as AgentEvent);
    await waitFor(() => declared.stream.some((item) => item.t === 'event' && item.event.type === 'error'));
    expect(switchTokenIn(declared.stream)).toBeUndefined();
    expect(env.relay.plan).toHaveBeenCalledTimes(2);
    await declared.client.close('close', 'navigation');
  });

  it.each(['local', 'member'] as const)('forwards the Claude output limit from %s without offering another computer', async (kind) => {
    const env = setup({
      plans: [kind === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }],
      switchWorthy: (failure) => decideProviderGroupFailure(failure, 'run').action === 'switch',
    });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    const data = { sdkError: 'max_output_tokens', message: 'SDK request failed', isTerminal: true };
    const record = kind === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
    record.emit({ type: 'error', data } as AgentEvent);
    await waitFor(() => guest.stream.some((item) => item.t === 'event' && item.event.type === 'error'));
    expect(guest.stream).toContainEqual(expect.objectContaining({ t: 'event', event: expect.objectContaining({ type: 'error', data }) }));
    expect(env.relay.noteRunFailure).toHaveBeenCalledWith(
      'shared-provider', expect.anything(), expect.objectContaining({ sdkError: 'max_output_tokens' }),
      'claude-opus',
    );
    expect(switchTokenIn(guest.stream)).toBeUndefined();
    expect(env.relay.plan).toHaveBeenCalledTimes(1);
    expect(env.memberStarted.studio).toHaveLength(0);
    await guest.client.close('close', 'navigation');
  });

  it('also offers another computer when the group ran the task on the group computer itself', async () => {
    const env = setup({ plans: [{ kind: 'local' }, { kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_MINI }] });
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    expect(env.ownerStarted).toHaveLength(1);
    env.ownerStarted[0].emit(USAGE_LIMIT_ERROR);
    await waitFor(() => first.stream.some((item) => item.t === 'event' && item.event.type === 'error'));
    const token = switchTokenIn(first.stream);
    expect(token).toBeDefined();
    const tokenAt = first.stream.findIndex((item) => item.t === 'state' && item.state.providerGroupSwitch === token);
    const errorAt = first.stream.findIndex((item) => item.t === 'event' && item.event.type === 'error');
    expect(tokenAt).toBeLessThan(errorAt);
    expect(env.relay.noteRunFailure).toHaveBeenCalledWith(
      'shared-provider',
      expect.objectContaining({ memberKey: 'local' }),
      expect.objectContaining({ usageLimit: true }),
      'claude-opus',
    );
    await first.client.close('close', 'navigation');

    const reopened = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true, groupSwitchToken: token }));
    expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({ exclude: new Set(['local']) }));
    expect(env.memberStarted.mini).toHaveLength(1);
    await reopened.client.close('close', 'navigation');
  });

  it.each([false, true])('offers another computer when the local group agent ends mid-turn (idle snapshot=%s)', async idle => {
    const env = setup({ plans: [{ kind: 'local' }, { kind: 'member', ...MEMBER_MINI }] });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    const record = env.ownerStarted[0];
    record.running = true;
    record.emit({ type: 'text', data: { text: 'working' } } as AgentEvent);
    await waitFor(() => guest.stream.some((item) => item.t === 'state' && item.state.turnRunning === true));
    if (idle) {
      const beforeIdle = guest.stream.length;
      record.running = false;
      record.emit({ type: 'status', data: {} } as AgentEvent);
      await waitFor(() => guest.stream.slice(beforeIdle).some(item => item.t === 'state' && item.state.turnRunning === false));
    }
    record.end();
    await waitFor(() => guest.isClosed());
    expect(switchTokenIn(guest.stream)).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(guest.closedReason()).toBe('error');
    expect(env.relay.noteRunFailure).toHaveBeenCalledWith(
      'shared-provider',
      expect.objectContaining({ memberKey: 'local' }),
      expect.objectContaining({ reason: 'remote_agent_closed' }),
      'claude-opus',
    );
  });

  it('offers another computer when the computer’s task ends unexpectedly in the middle of a turn', async () => {
    const env = setup({ plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }] });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    const record = env.memberStarted.mini[0];
    record.running = true;
    record.emit({ type: 'text', data: { text: 'working' } } as AgentEvent);
    await waitFor(() => guest.stream.some((item) => item.t === 'state' && item.state.turnRunning === true));
    await env.members.mini.purgeControllers((controller) => controller === OWNER_DEVICE);
    await waitFor(() => guest.isClosed());
    expect(switchTokenIn(guest.stream)).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(env.relay.noteRunFailure).toHaveBeenCalledWith(
      'shared-provider',
      MEMBER_MINI,
      expect.objectContaining({ reason: 'remote_agent_closed' }),
      'claude-opus',
    );
  });

  it.each([
    { reason: 'ended', idle: false }, { reason: 'ended', idle: true },
    { reason: 'closed', idle: true }, { reason: 'detached', idle: true },
  ] as const)('offers recovery for an unfinished ended stream ($reason, idle snapshot=$idle)', async ({ reason, idle }) => {
    let memberRunId = '';
    const env = setup({ plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }],
      intercept: async (_device, request, forward) => {
        if (request.op === 'open' && !memberRunId) memberRunId = request.runId as string;
        return forward();
      },
    });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    const healthy = await openAsGuest(env, GUEST_B, openPayload('healthy-task'));
    try {
      await healthy.client.call('send', [{ content: 'healthy work', attachments: [] }, {}]);
      await guest.client.call('send', [{ content: 'work', attachments: [] }, {}]);
      const record = env.memberStarted.mini[0];
      record.running = true;
      record.emit({ type: 'text', data: { text: 'working' } } as AgentEvent);
      await waitFor(() => guest.stream.some(item => item.t === 'state' && item.state.turnRunning === true));
      if (idle) {
        const beforeIdle = guest.stream.length;
        record.running = false;
        record.emit({ type: 'status', data: {} } as AgentEvent);
        await waitFor(() => guest.stream.slice(beforeIdle).some(item => item.t === 'state' && item.state.turnRunning === false));
      }
      if (reason === 'ended') record.end();
      else await env.members.mini.handle(OWNER_DEVICE, { op: 'close', runId: memberRunId,
        mode: reason === 'detached' ? 'detach' : 'close', reason: 'navigation' });
      await waitFor(() => guest.isClosed());
      expect(guest.closedReason()).toBe(reason);
      expect(switchTokenIn(guest.stream)).toBeDefined();
      expect(env.relay.noteRunFailure).toHaveBeenCalledOnce();
      expect(env.relay.noteRunFailure).toHaveBeenCalledWith('shared-provider', MEMBER_MINI,
        expect.objectContaining({ reason: 'remote_agent_closed' }), 'claude-opus');
      expect(record.sends).toHaveLength(1);
      expect(env.memberStarted.studio).toHaveLength(0);
      expect(healthy.isClosed()).toBe(false);
      await healthy.client.call('send', [{ content: 'still usable', attachments: [] }, {}]);
      expect(env.memberStarted.mini[1].sends).toHaveLength(2);
    } finally { await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
  });

  it.each((['local', 'member'] as const).flatMap(placement =>
    (['text-tail', 'tool-tail', 'new-send', 'automatic-turn'] as const).map(mode => ({ placement, mode }))))(
    'preserves cancellation while draining $placement $mode', async ({ placement, mode }) => {
      const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO }] });
      const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      try {
        await guest.client.call('send', [{ content: 'first', attachments: [] }, {}]);
        const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
        await guest.client.call('abort', []);
        const tail = mode === 'tool-tail'
          ? { type: 'tool_use', source: 'claude-code', data: { id: 'late-tool', name: 'late-tool', input: {} } }
          : { type: 'text', source: 'claude-code', data: { text: 'late cancellation tail' } };
        record.emit(tail as AgentEvent);
        await waitFor(() => guest.stream.some(item => item.t === 'event'
          && (item.event.data as { text?: string; id?: string })?.[mode === 'tool-tail' ? 'id' : 'text']
            === (mode === 'tool-tail' ? 'late-tool' : 'late cancellation tail')));
        if (mode === 'new-send') await guest.client.call('send', [{ content: 'second', attachments: [] }, {}]);
        if (mode === 'automatic-turn') {
          record.emit({ type: 'done', source: 'claude-code', data: { status: 'cancelled' } } as AgentEvent);
          record.emit({ type: 'status', source: 'claude-code', data: { isRunning: true, providerInitiatedTurn: true } } as AgentEvent);
          await waitFor(() => guest.stream.some(item => item.t === 'event'
            && (item.event.data as { providerInitiatedTurn?: boolean })?.providerInitiatedTurn));
        }
        record.end();
        await waitFor(() => guest.isClosed());
        const unfinished = mode === 'new-send' || mode === 'automatic-turn';
        expect(env.relay.noteRunFailure).toHaveBeenCalledTimes(unfinished ? 1 : 0);
        expect(switchTokenIn(guest.stream) !== undefined).toBe(unfinished);
        expect(record.sends).toHaveLength(mode === 'new-send' ? 2 : 1);
      } finally { await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
    });

  it.each((['local', 'member'] as const).flatMap(placement =>
    (['codex', 'claude-code'] as const).flatMap(source =>
      (['eof', 'product-done', 'stop'] as const).map(ending => ({ placement, source, ending })))))(
    'keeps a claimed SDK boundary nonterminal on $placement ($source, $ending)', async ({ placement, source, ending }) => {
      const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO }], switchWorthy: failure => failure.reason === 'remote_agent_closed' });
      const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      try {
        await guest.client.call('send', [{ content: 'first', attachments: [] }, {}]);
        const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
        record.emit({ type: 'text', source, data: { text: 'foreground progress' } } as AgentEvent);
        await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'text'));
        if (ending === 'stop') await guest.client.call('abort', []);
        record.emit({ type: 'status', source, turnContinuationId: 7, data: { isRunning: false } } as AgentEvent);
        record.emit({ type: 'done', source, turnContinuationId: 7, data: {} } as AgentEvent);
        await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'done'));
        if (ending === 'product-done') {
          record.emit({ type: 'done', source, data: {} } as AgentEvent);
          await waitFor(() => guest.stream.filter(item => item.t === 'event' && item.event.type === 'done').length === 2);
        }
        record.end();
        await waitFor(() => guest.isClosed());
        expect(env.relay.noteRunFailure).toHaveBeenCalledTimes(ending === 'eof' ? 1 : 0);
        if (ending === 'eof') expect(env.relay.noteRunFailure.mock.calls[0][2]).toMatchObject({ reason: 'remote_agent_closed' });
        expect(switchTokenIn(guest.stream) !== undefined).toBe(ending === 'eof');
        expect(record.sends).toHaveLength(1);
      } finally { await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
    });

  it.each(['local', 'member'] as const)('keeps a prior done from settling a new %s send', async placement => {
    const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
      { kind: 'member', ...MEMBER_STUDIO }] });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    try {
      await guest.client.call('send', [{ content: 'first', attachments: [] }, {}]);
      const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
      record.emit({ type: 'text', source: 'claude-code', data: { text: 'first progress' } } as AgentEvent);
      await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'text'));
      await guest.client.call('send', [{ content: 'second', attachments: [] }, {}]);
      record.emit({ type: 'done', source: 'claude-code', data: { reason: 'prior tail' } } as AgentEvent);
      await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'done'));
      record.end();
      await waitFor(() => guest.isClosed());
      expect(env.relay.noteRunFailure).toHaveBeenCalledOnce();
      expect(switchTokenIn(guest.stream)).toBeDefined();
      expect(record.sends).toHaveLength(2);
    } finally { await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
  });

  it.each([
    ['local', 'none'], ['local', 'before-send'], ['local', 'during-dispatch'],
    ['member', 'none'], ['member', 'before-send'], ['member', 'during-dispatch'],
  ] as const)(
    'keeps a delayed prior error from hiding an interrupted new %s send (idle=%s)', async (placement, idlePhase) => {
    let failureSeen = () => false;
    const error = { type: 'error', source: 'claude-code', data: { isTerminal: true, message: 'prompt is too long' } } as AgentEvent;
    const onSend = async (record: Started) => {
      if (record.sends.length === 2 && idlePhase === 'during-dispatch') {
        record.emit({ type: 'status', source: 'claude-code', data: { isRunning: false } } as AgentEvent);
        record.emit(error);
        await waitFor(failureSeen);
      }
    };
    const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
      { kind: 'member', ...MEMBER_STUDIO }], owner: { onSend }, mini: { onSend },
      switchWorthy: failure => failure.reason === 'remote_agent_closed' });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    failureSeen = () => guest.stream.some(item => item.t === 'event' && item.event.type === 'error');
    try {
      await guest.client.call('send', [{ content: 'first', attachments: [] }, {}]);
      const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
      record.emit({ type: 'text', source: 'claude-code', data: { text: 'first progress' } } as AgentEvent);
      await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'text'));
      if (idlePhase === 'before-send') {
        record.emit({ type: 'status', source: 'claude-code', data: { isRunning: false } } as AgentEvent);
        await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'status'));
      }
      await guest.client.call('send', [{ content: 'second', attachments: [] }, {}]);
      if (idlePhase !== 'during-dispatch') record.emit(error);
      await waitFor(failureSeen);
      record.end();
      await waitFor(() => guest.isClosed());
      expect(env.relay.noteRunFailure).toHaveBeenCalledOnce();
      expect(env.relay.noteRunFailure.mock.calls[0][2]).toMatchObject({ reason: 'remote_agent_closed' });
      expect(switchTokenIn(guest.stream)).toBeDefined();
      expect(record.sends).toHaveLength(2);
    } finally { await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
  });

  it.each(['local', 'member'] as const)('keeps a third %s send active across two delayed prior errors', async placement => {
    let priorErrorsSeen = () => false;
    const error = { type: 'error', source: 'codex', data: { isTerminal: true, message: 'prior failed' } } as AgentEvent;
    const onSend = async (record: Started) => {
      if (record.sends.length === 3) {
        record.emit({ type: 'status', source: 'codex', data: { isRunning: false } } as AgentEvent);
        record.emit(error);
        await waitFor(priorErrorsSeen);
      }
    };
    const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
      { kind: 'member', ...MEMBER_STUDIO }], owner: { onSend }, mini: { onSend },
      switchWorthy: failure => failure.reason === 'remote_agent_closed' });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    priorErrorsSeen = () => guest.stream.filter(item => item.t === 'event' && item.event.type === 'error').length === 2;
    try {
      await guest.client.call('send', [{ content: 'first', attachments: [] }, {}]);
      const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
      record.emit({ type: 'text', source: 'codex', data: { text: 'first progress' } } as AgentEvent);
      await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'text'));
      await guest.client.call('send', [{ content: 'second', attachments: [] }, {}]);
      record.emit(error);
      await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'error'));
      await guest.client.call('send', [{ content: 'third', attachments: [] }, {}]);
      record.end();
      await waitFor(() => guest.isClosed());
      expect(env.relay.noteRunFailure).toHaveBeenCalledOnce();
      expect(env.relay.noteRunFailure.mock.calls[0][2]).toMatchObject({ reason: 'remote_agent_closed' });
      expect(switchTokenIn(guest.stream)).toBeDefined();
      expect(record.sends).toHaveLength(3);
    } finally { await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
  });

  it.each(['local', 'member'] as const)('settles result-only done after a queued prior idle/error on %s', async placement => {
    let failureSeen = () => false;
    const onSend = async (record: Started) => {
      if (record.sends.length === 2) {
        record.emit({ type: 'status', source: 'codex', data: { isRunning: false } } as AgentEvent);
        record.emit({ type: 'error', source: 'codex', data: { isTerminal: true, message: 'prior failed' } } as AgentEvent);
        await waitFor(failureSeen);
      }
    };
    const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
      { kind: 'member', ...MEMBER_STUDIO }], owner: { onSend }, mini: { onSend },
      switchWorthy: failure => failure.reason === 'remote_agent_closed' });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    failureSeen = () => guest.stream.some(item => item.t === 'event' && item.event.type === 'error');
    try {
      await guest.client.call('send', [{ content: 'first', attachments: [] }, {}]);
      const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
      record.emit({ type: 'status', source: 'codex', data: { isRunning: true } } as AgentEvent);
      record.emit({ type: 'text', source: 'codex', data: { text: 'first progress' } } as AgentEvent);
      await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'text'));
      await guest.client.call('send', [{ content: 'second', attachments: [] }, {}]);
      record.emit({ type: 'done', source: 'codex', data: {} } as AgentEvent);
      await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'done'));
      record.end();
      await waitFor(() => guest.isClosed());
      expect(env.relay.noteRunFailure).not.toHaveBeenCalled();
      expect(switchTokenIn(guest.stream)).toBeUndefined();
      expect(record.sends).toHaveLength(2);
    } finally { await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
  });

  it.each(['local', 'member'] as const)('preserves a genuine new %s request error during dispatch and after idle', async placement => {
    for (const phase of ['dispatch', 'dispatch-after-error', 'dispatch-after-stop-error', 'after-idle'] as const) {
      let failureSeen = () => false;
      const error = { type: 'error', source: 'claude-code', data: { isTerminal: true, message: 'current request failed' } } as AgentEvent;
      const onSend = async (record: Started) => {
        if (record.sends.length === 2 && phase !== 'after-idle') {
          if (phase === 'dispatch-after-error' || phase === 'dispatch-after-stop-error') {
            record.emit({ type: 'status', source: 'claude-code', data: { isRunning: false } } as AgentEvent);
          }
          record.emit(error);
          await waitFor(failureSeen);
        }
      };
      const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO }], owner: { onSend }, mini: { onSend }, switchWorthy: () => false });
      const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
      failureSeen = () => guest.stream.some(item => item.t === 'event' && item.event.type === 'error'
        && (item.event.data as { message?: string }).message === 'current request failed');
      try {
        await guest.client.call('send', [{ content: 'first', attachments: [] }, {}]);
        const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
        record.emit({ type: 'text', source: 'claude-code', data: { text: 'first progress' } } as AgentEvent);
        await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'text'));
        if (phase === 'dispatch-after-error' || phase === 'dispatch-after-stop-error') {
          if (phase === 'dispatch-after-stop-error') await guest.client.call('abort', []);
          record.emit({ type: 'error', source: 'claude-code', data: { isTerminal: true, message: 'prior failed' } } as AgentEvent);
          record.emit({ type: 'status', source: 'claude-code', data: { isRunning: false } } as AgentEvent);
          await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'status'));
        }
        await guest.client.call('send', [{ content: 'second', attachments: [] }, {}]);
        if (phase === 'after-idle') {
          record.emit({ type: 'status', source: 'claude-code', data: { isRunning: false } } as AgentEvent);
          await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'status'));
          record.emit(error);
        }
        await waitFor(failureSeen);
        record.end();
        await waitFor(() => guest.isClosed());
        expect(env.relay.noteRunFailure).toHaveBeenCalledTimes(phase === 'dispatch-after-error' || phase === 'dispatch-after-stop-error' ? 2 : 1);
        expect(env.relay.noteRunFailure.mock.calls.at(-1)![2]).toMatchObject({ message: 'current request failed' });
        expect(switchTokenIn(guest.stream)).toBeUndefined();
        expect(record.sends).toHaveLength(2);
      } finally { await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
    }
  });

  it.each(['local', 'member'] as const)('accepts result-only completion after a terminal error on %s', async placement => {
    const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
      { kind: 'member', ...MEMBER_STUDIO }], switchWorthy: failure => failure.usageLimit === true });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    try {
      await guest.client.call('send', [{ content: 'first', attachments: [] }, {}]);
      const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
      record.emit({ type: 'error', source: 'claude-code', data: { isTerminal: true, message: 'prompt is too long' } } as AgentEvent);
      await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'error'));
      expect(env.relay.noteRunFailure).toHaveBeenCalledOnce();
      expect(switchTokenIn(guest.stream)).toBeUndefined();
      const nextTurnStart = guest.stream.length;
      await guest.client.call('send', [{ content: 'second', attachments: [] }, {}]);
      record.emit({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
      await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'done'));
      record.end();
      await waitFor(() => guest.isClosed());
      expect(env.relay.noteRunFailure).toHaveBeenCalledOnce();
      expect(switchTokenIn(guest.stream.slice(nextTurnStart))).toBeUndefined();
      expect(record.sends).toHaveLength(2);
    } finally { await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
  });

  it.each(['local', 'member'] as const)('accepts running then zero-output completion after an unsettled %s turn', async placement => {
    const env = setup({ plans: [placement === 'local' ? { kind: 'local' } : { kind: 'member', ...MEMBER_MINI },
      { kind: 'member', ...MEMBER_STUDIO }] });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    try {
      await guest.client.call('send', [{ content: 'first', attachments: [] }, {}]);
      const record = placement === 'local' ? env.ownerStarted[0] : env.memberStarted.mini[0];
      record.emit({ type: 'text', source: 'claude-code', data: { text: 'first progress' } } as AgentEvent);
      await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'text'));
      await guest.client.call('send', [{ content: 'second', attachments: [] }, {}]);
      record.emit({ type: 'status', source: 'claude-code', data: { isRunning: true } } as AgentEvent);
      record.emit({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
      await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'done'));
      record.end();
      await waitFor(() => guest.isClosed());
      expect(env.relay.noteRunFailure).not.toHaveBeenCalled();
      expect(switchTokenIn(guest.stream)).toBeUndefined();
      expect(record.sends).toHaveLength(2);
    } finally { await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
  });

  it.each(['done', 'abort', 'new-send', 'provider-start'])('uses product terminals rather than late busy snapshots after %s', async mode => {
    const env = setup({ plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_STUDIO }] });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    try {
      await guest.client.call('send', [{ content: 'first', attachments: [] }, {}]);
      const record = env.memberStarted.mini[0];
      if (mode === 'abort') await guest.client.call('abort', []);
      else {
        record.emit({ type: 'done', data: { status: 'completed' } } as AgentEvent);
        await waitFor(() => guest.stream.some(item => item.t === 'event' && item.event.type === 'done'));
      }
      record.running = true;
      record.emit({ type: 'status', data: {} } as AgentEvent);
      await waitFor(() => guest.stream.some(item => item.t === 'state' && item.state.turnRunning === true));
      if (mode === 'new-send') await guest.client.call('send', [{ content: 'second', attachments: [] }, {}]);
      if (mode === 'provider-start') {
        record.emit({ type: 'status', source: 'claude-code', data: { isRunning: true, providerInitiatedTurn: true } } as AgentEvent);
        await waitFor(() => guest.stream.some(item => item.t === 'event'
          && (item.event.data as { providerInitiatedTurn?: boolean })?.providerInitiatedTurn));
      }
      record.end();
      await waitFor(() => guest.isClosed());
      const unfinished = mode === 'new-send' || mode === 'provider-start';
      expect(env.relay.noteRunFailure).toHaveBeenCalledTimes(unfinished ? 1 : 0);
      expect(switchTokenIn(guest.stream) !== undefined).toBe(unfinished);
      expect(record.sends).toHaveLength(mode === 'new-send' ? 2 : 1);
    } finally { await env.owner.dispose(); await env.members.mini.dispose(); await env.members.studio.dispose(); }
  });

  it('stops offering once every computer has been tried this round', async () => {
    const env = setup({
      plans: [
        { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO },
        { kind: 'member', ...MEMBER_STUDIO },
        { kind: 'unavailable' },
        { kind: 'member', ...MEMBER_MINI },
      ],
    });
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    env.memberStarted.mini[0].emit(USAGE_LIMIT_ERROR);
    await waitFor(() => switchTokenIn(first.stream) !== undefined);
    await first.client.close('close', 'navigation');
    const second = await openAsGuest(env, GUEST_A, openPayload(SESSION, {
      acceptsGroupSwitch: true,
      groupSwitchToken: switchTokenIn(first.stream),
    }));
    env.memberStarted.studio[0].emit(USAGE_LIMIT_ERROR);
    await waitFor(() => second.stream.some((item) => item.t === 'event' && item.event.type === 'error'));
    expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({
      exclude: new Set([MEMBER_MINI.memberKey, MEMBER_STUDIO.memberKey]),
    }));
    expect(switchTokenIn(second.stream)).toBeUndefined();

    await second.client.call('send', [{ content: 'try again', attachments: [] }, { groupNewRound: true }]);
    env.memberStarted.studio[0].emit(USAGE_LIMIT_ERROR);
    await waitFor(() => switchTokenIn(second.stream) !== undefined);
    expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({ exclude: new Set([MEMBER_STUDIO.memberKey]) }));
    await second.client.close('close', 'navigation');
  });
});

describe('provider group reshare consent', () => {
  const B_GROUP = providerShareGuestPeer('a-share', 'b-member', 'b-device');
  const C_AT_B = providerShareGuestPeer('b-share', 'c-member', 'c-device');
  const C_KEY = reshareKeyFor('b-share', 'c-member');

  function memberHost(approved: Set<string>, resolveProvider?: NonNullable<Parameters<typeof createRemoteAgentHost>[0]['providerAccess']>['resolve']) {
    const started: Started[] = [];
    const sync = vi.fn(async (_controller: string, entries: readonly { key: string }[], batch?: { id: string; index: number; count: number }) => ({
      entries: entries.map((entry) => ({ key: entry.key, state: approved.has(entry.key) ? 'approved' as const : 'pending' as const })),
      ...(batch ? { batch: { ...batch, complete: false } } : {}),
    }));
    const host = fakeAgentHost('a', started, {
      trust: (controller) => (isProviderSharePeer(controller) ? 'guest' : 'owner'),
      reshare: { sync, allows: (controller, key) => controller === B_GROUP && !!key && approved.has(key) },
      resolveProvider,
    });
    const open = (payload: Record<string, unknown>) => host.handle(B_GROUP, {
      op: 'open',
      runId: runId(),
      agentKind: 'claude-code',
      payload: { json: openPayload('relayed', payload) },
    });
    return { host, started, sync, open };
  }

  it('declares consent support only to shared users and records whom their group computer reports', async () => {
    const env = memberHost(new Set([C_KEY]));
    expect(await env.host.handle(B_GROUP, { op: 'caps' })).toMatchObject({ reshareConsent: true, reshareBatch: true });
    expect(await env.host.handle('same-account-mac', { op: 'caps' })).not.toHaveProperty('reshareConsent');
    expect(await env.host.handle(B_GROUP, { op: 'reshare', entries: [{ key: C_KEY, name: 'Carol' }] }))
      .toEqual({ entries: [{ key: C_KEY, state: 'approved' }] });
    expect(env.sync).toHaveBeenCalledWith(B_GROUP, [{ key: C_KEY, name: 'Carol' }], undefined);
    const batch = { id: 'batch-a1b2c3d4e5f6', index: 0, count: 2 };
    expect(await env.host.handle(B_GROUP, { op: 'reshare', entries: [{ key: C_KEY, name: 'Carol' }], batch }))
      .toEqual({ entries: [{ key: C_KEY, state: 'approved' }], batch: { ...batch, complete: false } });
    expect(env.sync).toHaveBeenCalledWith(B_GROUP, [{ key: C_KEY, name: 'Carol' }], batch);
    await expect(env.host.handle('same-account-mac', { op: 'reshare', entries: [] })).rejects.toThrow(/REMOTE_AGENT_INVALID/);
  });

  it('refuses a relayed task for someone the owner has not agreed to, and runs it once agreed', async () => {
    const approved = new Set<string>();
    const env = memberHost(approved);
    await expect(env.open({ relay: relayKeyFor(C_AT_B), groupAssigned: true, reshareKey: C_KEY }))
      .rejects.toThrow(/REMOTE_AGENT_RESHARE_NOT_ALLOWED/);
    await expect(env.open({ relay: relayKeyFor(C_AT_B), groupAssigned: true }))
      .rejects.toThrow(/REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
    expect(env.host.runCount()).toBe(0);
    await env.open({ groupAssigned: true });
    await waitFor(() => env.started.length === 1);
    approved.add(C_KEY);
    await env.open({ relay: relayKeyFor(C_AT_B), groupAssigned: true, reshareKey: C_KEY });
    await waitFor(() => env.started.length === 2);
    expect(env.started[1].input.guest).toBe(true);
    await env.host.abortAll();
  });

  it('stops the relayed tasks of a person right away when the owner withdraws agreement', async () => {
    const approved = new Set([C_KEY]);
    const env = memberHost(approved);
    await env.open({ relay: relayKeyFor(C_AT_B), groupAssigned: true, reshareKey: C_KEY });
    await env.open({ groupAssigned: true });
    expect(env.host.runCount()).toBe(2);
    approved.delete(C_KEY);
    await env.host.abortReshare((controller) => controller === B_GROUP, C_KEY);
    await waitFor(() => env.host.runCount() === 1);
    await env.host.abortAll();
  });

  it.each([false, true])('does not register a relayed task after consent is withdrawn during provider lookup (resume: %s)', async (resume) => {
    const approved = new Set([C_KEY]);
    const resolveProvider = vi.fn(async () => 'shared-provider');
    const env = memberHost(approved, resolveProvider);
    const payload = { relay: relayKeyFor(C_AT_B), groupAssigned: true, reshareKey: C_KEY };
    let resumeSessionId: string | undefined;
    if (resume) {
      await env.open(payload);
      await waitFor(() => env.started.length === 1);
      resumeSessionId = `sdk-a-${env.started[0].input.hostSessionId}`;
      await env.host.abortAll();
    }
    let release!: () => void;
    resolveProvider.mockImplementationOnce(() => new Promise<string>((resolve) => { release = () => resolve('shared-provider'); }));
    const opening = env.open({ ...payload, ...(resumeSessionId ? { options: { resumeSessionId } } : {}) });
    const rejected = expect(opening).rejects.toThrow(/REMOTE_AGENT_RESHARE_NOT_ALLOWED/);
    await waitFor(() => !!release);
    approved.delete(C_KEY);
    await env.host.abortReshare((controller) => controller === B_GROUP, C_KEY);
    release();
    await rejected;
    expect(env.host.runCount()).toBe(0);
    expect(env.started).toHaveLength(resume ? 1 : 0);
  });

  it('asks the group to pick only computers that agreed to this person, and tells a shared-in computer who it is', async () => {
    const SHARED_IN: GroupRelayMember = { memberKey: 'share:a-share:anthropic', agentDeviceId: 'studio', providerId: 'anthropic', sameAccount: false };
    const opens: Array<Record<string, unknown>> = [];
    const env = setup({
      plans: [{ kind: 'member', ...SHARED_IN }, { kind: 'member', ...MEMBER_MINI }],
      intercept: async (_agentDeviceId, request, forward) => {
        if (request.op === 'caps' && _agentDeviceId === 'studio') return { ...await forward() as object, reshareConsent: true };
        if (request.op === 'open') opens.push((request.payload as { json: Record<string, unknown> }).json);
        return forward();
      },
    });
    const first = await openAsGuest(env, C_AT_B, openPayload(SESSION, { reshareKey: 'f'.repeat(32) }));
    expect(env.relay.plan).toHaveBeenCalledWith(expect.objectContaining({ reshareKey: C_KEY }));
    expect(opens[0]).toMatchObject({ relay: relayKeyFor(C_AT_B), groupAssigned: true, reshareKey: C_KEY });
    await first.client.close('close', 'navigation');
    const second = await openAsGuest(env, C_AT_B, openPayload('task-2'));
    expect(opens[1]).not.toHaveProperty('reshareKey');
    await second.client.close('close', 'navigation');
  });

  it('fills in managed skills the chosen group computer does not have', async () => {
    const own = (name: string) => {
      const dir = path.join(root, 'own', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), name);
      return dir;
    };
    const pr = own('pr');
    const learn = own('learn');
    const secret = own('secret');
    const big = own('big');
    fs.writeFileSync(path.join(big, 'asset.bin'), Buffer.alloc(600 * 1024, 1));
    const opens: Array<{ personal: Record<string, unknown> }> = [];
    let oldMember = false;
    const env = setup({
      plans: [{ kind: 'member', ...MEMBER_MINI }, { kind: 'member', ...MEMBER_MINI }],
      owner: { managedSkills: async () => [
        { command: 'cindy:pr', dir: pr }, { command: 'cindy:learn', dir: learn }, { command: 'cindy-plugin-x:secret', dir: secret },
        { command: 'cindy:big', dir: big },
      ] },
      intercept: async (_agentDeviceId, request, forward) => {
        if (request.op === 'caps') {
          const caps = { ...await forward() as Record<string, unknown> };
          delete caps.managedSkills;
          return oldMember ? caps : { ...caps, managedSkills: { digests: { 'cindy:pr': await managedSkillDigest(pr) } } };
        }
        if (request.op === 'open') opens.push((request.payload as { json: { personal: Record<string, unknown> } }).json);
        return forward();
      },
    });
    const personal = { files: [], managedSkills: [
      { command: 'cindy:pr', dir: '.claude/skills/cindy-pr', digest: await managedSkillDigest(pr), reuse: true },
      { command: 'cindy:learn', dir: '.claude/skills/cindy-learn', digest: await managedSkillDigest(learn), reuse: true },
      { command: 'cindy:big', dir: '.claude/skills/cindy-big', digest: await managedSkillDigest(big), reuse: true },
      { command: 'cindy-plugin-x:secret', dir: '.claude/skills/cindy-plugin-x-secret-00000000', digest: await managedSkillDigest(secret), reuse: true },
    ] };
    const learnFile = { path: '.claude/skills/cindy-learn/SKILL.md', data: Buffer.from('learn').toString('base64') };
    const first = await openAsGuest(env, C_AT_B, openPayload('task-1', { personal }));
    expect(opens[0].personal).toMatchObject({
      files: [],
      managedSkills: [personal.managedSkills[0], { command: 'cindy:learn', dir: '.claude/skills/cindy-learn' }],
      managedFiles: [learnFile],
    });
    expect((opens[0].personal.managedSkills as Array<Record<string, unknown>>)[1]).not.toHaveProperty('reuse');
    await first.client.close('close', 'navigation');
    oldMember = true;
    const second = await openAsGuest(env, C_AT_B, openPayload('task-2', { personal }));
    expect(opens[1].personal.files).toEqual([
      { path: '.claude/skills/cindy-pr/SKILL.md', data: Buffer.from('pr').toString('base64') },
      learnFile,
    ]);
    expect(opens[1].personal).not.toHaveProperty('managedFiles');
    await second.client.close('close', 'navigation');
  });

  it.each([
    ['REMOTE_AGENT_MEMBER_BUDGET_PAUSED', 'This model has reached your shared-provider model limit.'],
    ['REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED', 'This shared provider has reached the 30-day token usage limit set by the owner.'],
  ])('keeps the admission refusal %s when the remaining computers are cooling', async (code, message) => {
    const shared: GroupRelayMember = {
      memberKey: 'share:a-share:anthropic', agentDeviceId: 'share:a-share', providerId: 'anthropic', sameAccount: false,
    };
    const started: Started[] = [];
    const refusal = new Error(`[${code}] ${message}`);
    const isAllowed = vi.fn(() => { throw refusal; });
    const remote = fakeAgentHost('a', started, {
      trust: (controller) => isProviderSharePeer(controller) ? 'guest' : 'owner',
      reshare: { sync: async () => ({ entries: [] }), allows: (controller, key) => controller === B_GROUP && key === C_KEY },
      modelAccess: { isAllowed },
    });
    const env = setup({
      plans: [
        { kind: 'member', ...shared },
        { kind: 'unavailable', cooling: { model: 'claude-opus', resetAtMs: 1_900_000_000_000 } },
      ],
      intercept: async (id, request, forward) => id === shared.agentDeviceId
        ? jsonRoundTrip(await remote.handle(B_GROUP, request))
        : forward(),
    });
    env.relay.noteStartFailure.mockImplementation(startFailurePolicy(true, { members: [shared, MEMBER_MINI] }));
    const result = await openAsGuest(env, C_AT_B, openPayload(SESSION)).catch((error: unknown) => error);
    expect(isAllowed).toHaveBeenCalledWith(shared.providerId, B_GROUP, 'claude-opus', expect.any(String));
    expect(env.relay.noteStartFailure).toHaveBeenCalledWith('shared-provider', shared, refusal, 'claude-opus');
    expect(env.relay.plan).toHaveBeenCalledTimes(2);
    expect(started).toHaveLength(0);
    expect(remote.runCount()).toBe(0);
    expect(result).toBeInstanceOf(RemoteAgentRemoteError);
    expect(result).toMatchObject({ info: { code, message: refusal.message } });
  });

  it('still tries a usable computer after a shared-in computer refuses admission', async () => {
    const shared: GroupRelayMember = {
      memberKey: 'share:a-share:anthropic', agentDeviceId: 'studio', providerId: 'anthropic', sameAccount: false,
    };
    const env = setup({
      plans: [{ kind: 'member', ...shared }, { kind: 'member', ...MEMBER_MINI }],
      intercept: async (id, request, forward) => {
        if (id === 'studio' && request.op === 'caps') return { ...await forward() as object, reshareConsent: true };
        if (id === 'studio' && request.op === 'open') throw new Error('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] Model limit');
        return forward();
      },
    });
    env.relay.noteStartFailure.mockImplementation(startFailurePolicy(true, { members: [shared, MEMBER_MINI] }));
    const { client } = await openAsGuest(env, C_AT_B, openPayload(SESSION));
    expect(env.relay.plan).toHaveBeenCalledTimes(2);
    expect(env.memberStarted.studio).toHaveLength(0);
    expect(env.memberStarted.mini).toHaveLength(1);
    await client.close('close', 'navigation');
  });

  it('marks consent for re-checking when the shared-in computer refuses the person, then tries the next computer', async () => {
    const SHARED_IN: GroupRelayMember = { memberKey: 'share:a-share:anthropic', agentDeviceId: 'studio', providerId: 'anthropic', sameAccount: false };
    const noteReshareDenied = vi.fn();
    const env = setup({
      plans: [{ kind: 'member', ...SHARED_IN }, { kind: 'member', ...MEMBER_MINI }],
      intercept: async (_agentDeviceId, request, forward) => {
        if (request.op === 'caps' && _agentDeviceId === 'studio') return { ...await forward() as object, reshareConsent: true };
        if (request.op === 'open' && _agentDeviceId === 'studio') {
          throw new Error('[REMOTE_AGENT_RESHARE_NOT_ALLOWED] the owner of this computer has not agreed to this user');
        }
        return forward();
      },
    });
    (env.relay as RemoteAgentGroupRelayDeps).noteReshareDenied = noteReshareDenied;
    const { client } = await openAsGuest(env, C_AT_B, openPayload(SESSION));
    expect(noteReshareDenied).toHaveBeenCalledWith('studio', C_KEY);
    expect(env.memberStarted.mini).toHaveLength(1);
    await client.close('close', 'navigation');
  });

  it('skips an old shared-in computer even when cached consent selected it', async () => {
    const shared: GroupRelayMember = { memberKey: 'share:a:anthropic', agentDeviceId: 'studio', providerId: 'anthropic', sameAccount: false };
    const opened: string[] = [];
    const env = setup({
      plans: [{ kind: 'member', ...shared }, { kind: 'member', ...MEMBER_MINI }],
      intercept: async (id, request, forward) => {
        if (request.op === 'open') opened.push(id);
        return forward();
      },
    });
    const { client } = await openAsGuest(env, C_AT_B, openPayload(SESSION));
    expect(opened).toEqual(['mini']);
    expect(env.memberStarted.studio).toHaveLength(0);
    expect(env.relay.noteStartFailure).toHaveBeenCalledWith('shared-provider', shared, expect.objectContaining({ message: expect.stringContaining('REMOTE_AGENT_PEER_TOO_OLD') }), 'claude-opus');
    await client.close('close', 'navigation');
  });

  it('checks consent capability again when resuming an existing relay binding after downgrade', async () => {
    const shared: GroupRelayMember = { memberKey: 'share:a:anthropic', agentDeviceId: 'studio', providerId: 'anthropic', sameAccount: false };
    let capable = true;
    let capsChecks = 0;
    let opens = 0;
    const env = setup({
      plans: [{ kind: 'member', ...shared }],
      intercept: async (id, request, forward) => {
        if (request.op === 'caps' && id === 'studio') {
          capsChecks += 1;
          return { ...await forward() as object, ...(capable ? { reshareConsent: true } : {}) };
        }
        if (request.op === 'open' && id === 'studio') opens += 1;
        return forward();
      },
    });
    const first = await openAsGuest(env, C_AT_B, openPayload(SESSION));
    const nativeId = first.started.id;
    await first.client.close('close', 'navigation');
    capable = false;
    await expect(openAsGuest(env, C_AT_B, openPayload(SESSION, { options: { resumeSessionId: nativeId } })))
      .rejects.toThrow(/REMOTE_AGENT_UNAVAILABLE/);
    expect(capsChecks).toBe(2);
    expect(opens).toBe(1);
    expect(env.memberStarted.studio).toHaveLength(1);
    expect(env.relay.plan).toHaveBeenCalledTimes(1);
    await env.owner.abortAll();
  });
});

describe('guest index failure recovery', () => {
  const peer = providerShareGuestPeer('share-index', 'member-index', 'guest-pc');
  const otherPeer = providerShareGuestPeer('share-other', 'member-other', 'other-pc');
  const digest = (controller: string) => createHash('sha256').update(controller).digest('hex').slice(0, 32);
  const forgetId = '22222222-2222-4222-8222-222222222222';
  function setupIndex() {
    const started: Started[] = [];
    const leases = new Set<string>();
    const host = fakeAgentHost('index-recovery', started, {
      trust: (controller) => isProviderSharePeer(controller) ? 'guest' : 'owner',
      directGuestExecution: {
        ownerScope: () => 'account-one', allocate: async () => null,
        status() {}, release: async () => {}, switch: async () => ({}), usage() {},
        sessionAllowed: (_controller, sessionId) => leases.has(sessionId),
        sessionDelegated: (_controller, sessionId) => leases.has(sessionId),
        delegate: async (_owner, request) => {
          if (request.action === 'grant') leases.add(request.sessionId);
          else leases.delete(request.sessionId);
          return true;
        },
        forget: () => true,
      },
    });
    const file = path.join(root, 'index-recovery', 'guest-sessions.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const record = { controller: peer, hostSessionIds: [hostSessionIdFor(peer, 'old')], nativeIds: ['native-old'],
      directOwnerDeviceId: OWNER_DEVICE, directOwnerScopeKey: 'account-one', cleanupEpoch: 9,
      lastDirectForgetId: forgetId, attachmentRunIds: [forgetId], forkWorkspaces: { 'native-old': [forgetId] } };
    const old = { [digest(peer)]: record, [digest(otherPeer)]: { controller: otherPeer, nativeIds: ['native-other'],
      members: { 'native-other': { memberKey: 'device:old:provider', agentDeviceId: 'old-device', providerId: 'provider' } } } };
    const grant = (owner = OWNER_DEVICE) => host.handle(owner, {
      op: 'delegate', action: 'grant', shareId: 'share-index', memberId: 'member-index', guestDeviceId: 'guest-pc',
      sessionId: 'old', cleanupEpoch: 9, providerId: 'shared-provider', model: 'claude-opus',
      generation: '11111111-1111-4111-8111-111111111111',
    });
    const fork = (controller = peer, nativeId = 'native-old') => host.handle(controller, {
      op: 'fork', agentKind: 'claude-code', sourceSessionId: 'old', sourceSdkSessionId: nativeId,
      newSessionId: 'forked', providerId: 'shared-provider', model: 'claude-opus',
    });
    return { host, file, record, old, grant, fork, leases };
  }
  it.each(['EBUSY', 'EIO'])('retries an initial %s in the same host without replacing old safety records', async (code) => {
    const env = setupIndex();
    const original = JSON.stringify(env.old, null, 2);
    fs.writeFileSync(env.file, original);
    const read = fs.promises.readFile.bind(fs.promises);
    let injected = false;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation((async (...args: Parameters<typeof read>) => {
      if (String(args[0]) === env.file && !injected) {
        injected = true;
        throw Object.assign(new Error(`injected ${code}`), { code });
      }
      return read(...args);
    }) as typeof read);
    try {
      await expect(env.grant()).rejects.toThrow(`injected ${code}`);
      expect(env.leases.size).toBe(0);
      expect(fs.readFileSync(env.file, 'utf8')).toBe(original);
      await env.grant();
      const saved = JSON.parse(fs.readFileSync(env.file, 'utf8'));
      expect(saved[digest(peer)]).toEqual(env.record);
      expect(saved[digest(otherPeer)].nativeIds).toEqual(['native-other']);
      expect(saved[digest(otherPeer)].members['native-other'].sameAccount).toBe(false);
      await expect(env.fork(otherPeer)).rejects.toThrow('REMOTE_AGENT_INVALID');
      await expect(env.fork()).resolves.toMatchObject({ newSdkSessionId: 'native-old-fork' });
      await expect(env.host.handle(OWNER_DEVICE, { op: 'caps' })).resolves.toMatchObject({ version: 1 });
    } finally { spy.mockRestore(); await env.host.dispose(); }
  });
  it.each([
    ['root', []], ['json', '{'], ['record', null], ['controller', 7], ['relay', []],
    ['nativeIds', ['native', 1]], ['hostSessionIds', ['../unsafe']], ['attachmentRunIds', ['unsafe-path']],
    ['forkWorkspaces', { native: ['unsafe-path'] }], ['members', { native: { memberKey: 'm', agentDeviceId: 'd' } }],
    ['relayDevices', ['ok', null]], ['forgetPending', {}], ['directOwnerDeviceId', ''],
    ['directOwnerScopeKey', false], ['cleanupEpoch', -1], ['lastDirectForgetId', 'bad'],
    ['identity', 'different-controller'],
  ])('rejects a corrupt %s without publishing a partial cache, then accepts a repaired file', async (field, value) => {
    const env = setupIndex();
    const tail = { ...env.record, controller: otherPeer };
    const invalid = field === 'root' ? JSON.stringify(value) : field === 'json' ? String(value)
      : JSON.stringify({ [digest(peer)]: env.record, [digest(otherPeer)]: field === 'record' ? value
        : { ...tail, [field === 'identity' ? 'controller' : String(field)]: value } });
    fs.writeFileSync(env.file, invalid);
    try {
      await expect(env.grant()).rejects.toThrow();
      await expect(env.grant()).rejects.toThrow();
      expect(env.leases.size).toBe(0);
      expect(fs.readFileSync(env.file, 'utf8')).toBe(invalid);
      fs.writeFileSync(env.file, JSON.stringify(env.old));
      await env.grant();
      expect(JSON.parse(fs.readFileSync(env.file, 'utf8'))[digest(peer)]).toEqual(env.record);
    } finally { await env.host.dispose(); }
  });
  it('retains omitted legacy fields and all native ownership entries during migration', async () => {
    const env = setupIndex();
    const nativeIds = Array.from({ length: 20_001 }, (_, i) => `native-${i}`);
    fs.writeFileSync(env.file, JSON.stringify({ [digest(peer)]: { controller: peer, nativeIds } }));
    try {
      await env.grant();
      expect(JSON.parse(fs.readFileSync(env.file, 'utf8'))[digest(peer)].nativeIds).toEqual(nativeIds);
      await expect(env.fork(peer, nativeIds.at(-1))).resolves.toMatchObject({ newSdkSessionId: 'native-20000-fork' });
    } finally { await env.host.dispose(); }
  });
  it('does not cache an owner whose grant failed to persist', async () => {
    const env = setupIndex();
    fs.writeFileSync(env.file, JSON.stringify({}));
    const rename = fs.promises.rename.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === env.file) throw new Error('injected rename failure');
      return rename(from, to);
    });
    try {
      await expect(env.grant()).rejects.toThrow('injected rename failure');
      expect(env.leases.size).toBe(0);
      expect(fs.readFileSync(env.file, 'utf8')).toBe('{}');
      spy.mockRestore();
      await expect(env.grant('replacement-owner')).resolves.toEqual({});
      expect(JSON.parse(fs.readFileSync(env.file, 'utf8'))[digest(peer)].directOwnerDeviceId).toBe('replacement-owner');
    } finally { spy.mockRestore(); await env.host.dispose(); }
  });
});

it('does not acknowledge a repeated direct fork whose native index write failed', async () => {
  const peer = providerShareGuestPeer('share-write', 'member-write', 'guest-pc');
  const host = fakeAgentHost('index-fork-write', [], {
    trust: (controller) => isProviderSharePeer(controller) ? 'guest' : 'owner',
    directGuestExecution: {
      ownerScope: () => 'account-one', allocate: async () => null,
      status() {}, release: async () => {}, switch: async () => ({}), usage() {},
      sessionAllowed: () => true, sessionDelegated: () => true,
      delegate: async () => true, forget: () => true,
    },
  });
  const file = path.join(root, 'index-fork-write', 'guest-sessions.json');
  const digest = createHash('sha256').update(peer).digest('hex').slice(0, 32);
  const record = { controller: peer, nativeIds: ['native-old'], hostSessionIds: [],
    directOwnerDeviceId: OWNER_DEVICE, directOwnerScopeKey: 'account-one', cleanupEpoch: 1 };
  const original = JSON.stringify({ [digest]: record });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, original);
  const rename = fs.promises.rename.bind(fs.promises);
  const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (String(to) === file) throw new Error('injected session index failure');
    return rename(from, to);
  });
  const fork = () => host.handle(peer, { op: 'fork', agentKind: 'claude-code', sourceSessionId: 'old',
    sourceSdkSessionId: 'native-old', newSessionId: 'forked', providerId: 'shared-provider', model: 'claude-opus' });
  try {
    await expect(fork()).rejects.toThrow('injected session index failure');
    await expect(fork()).rejects.toThrow('injected session index failure');
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    spy.mockRestore();
    await expect(fork()).resolves.toMatchObject({ newSdkSessionId: 'native-old-fork' });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))[digest].nativeIds).toEqual(['native-old', 'native-old-fork']);
  } finally { spy.mockRestore(); await host.dispose(); }
});

it('coalesces concurrent non-strict guest-sessions writes, preserves strict isolation, and sweeps stale tmps', async () => {
  const burstSize = 9;
  const nativeStartGate = Promise.withResolvers<void>();
  let nativeStartsReady = 0;
  const host = fakeAgentHost('index-coalesce', [], {
    beforeStart: async () => {
      if (++nativeStartsReady === burstSize) nativeStartGate.resolve();
      await nativeStartGate.promise;
    },
    trust: (controller) => isProviderSharePeer(controller) ? 'guest' : 'owner',
    directGuestExecution: {
      ownerScope: () => 'account-one', allocate: async () => null,
      status() {}, release: async () => {}, switch: async () => ({}), usage() {},
      sessionAllowed: () => true, sessionDelegated: () => true,
      delegate: async () => true, forget: () => true,
    },
  });
  const file = path.join(root, 'index-coalesce', 'guest-sessions.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadTmp = `${file}.999999.11111111-1111-4111-8111-111111111111.tmp`;
  const agedLegacyTmp = `${file}.22222222-2222-4222-8222-222222222222.tmp`;
  fs.writeFileSync(deadTmp, 'stale');
  fs.writeFileSync(agedLegacyTmp, 'stale');
  const oldTime = new Date(Date.now() - 15 * 60_000);
  fs.utimesSync(agedLegacyTmp, oldTime, oldTime);

  const realRename = fs.promises.rename.bind(fs.promises);
  let indexRenames = 0;
  const firstRenameReady = Promise.withResolvers<void>();
  const firstRenameGate = Promise.withResolvers<void>();
  let failStrictWrite = false;
  const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (String(to) === file) {
      indexRenames++;
      if (indexRenames === 1) {
        firstRenameReady.resolve();
        await firstRenameGate.promise;
      }
      if (failStrictWrite && fs.readFileSync(String(from), 'utf8').includes('share-strict')) {
        failStrictWrite = false;
        throw new Error('injected strict failure');
      }
    }
    return realRename(from, to);
  });

  const openGuest = async (index: number) => {
    const peer = providerShareGuestPeer('share-burst', `member-${index}`, `guest-pc-${index}`);
    const id = runId();
    await host.handle(peer, {
      op: 'open',
      runId: id,
      agentKind: 'claude-code',
      payload: { json: openPayload(`task-${index}`) },
    });
    return { peer, id };
  };

  try {
    const batch1 = Promise.all([0, 1, 2, 3, 4].map(openGuest));
    await firstRenameReady.promise;
    const batch2 = Promise.all([5, 6, 7, 8].map(openGuest));
    const guests = (await Promise.all([batch1, batch2])).flat();
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    firstRenameGate.resolve();
    await Promise.all(guests.map(({ peer, id }) => waitForStarted(host, peer, id)));

    expect(indexRenames).toBeLessThanOrEqual(6);
    const savedAfterBurst = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(Object.keys(savedAfterBurst)).toHaveLength(burstSize);
    for (const { peer } of guests) {
      const d = createHash('sha256').update(peer).digest('hex').slice(0, 32);
      expect(savedAfterBurst[d]).toMatchObject({ controller: peer });
      expect(savedAfterBurst[d].nativeIds.length).toBeGreaterThan(0);
    }

    const directPeer = providerShareGuestPeer('share-strict', 'member-strict', 'guest-strict');
    failStrictWrite = true;
    const strictOp = host.handle(OWNER_DEVICE, {
      op: 'delegate', action: 'grant', shareId: 'share-strict', memberId: 'member-strict', guestDeviceId: 'guest-strict',
      sessionId: 'strict-task', cleanupEpoch: 1, providerId: 'shared-provider', model: 'claude-opus',
      generation: '33333333-3333-4333-8333-333333333333',
    });
    const nonStrictOp = openGuest(9);
    await expect(strictOp).rejects.toThrow('injected strict failure');
    const { peer, id } = await nonStrictOp;
    await waitForStarted(host, peer, id);
    const dStrict = createHash('sha256').update(directPeer).digest('hex').slice(0, 32);
    const dGuest9 = createHash('sha256').update(peer).digest('hex').slice(0, 32);
    const savedFinal = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(savedFinal[dStrict]).toBeUndefined();
    expect(savedFinal[dGuest9]).toBeDefined();
    expect(savedFinal[dGuest9].nativeIds.length).toBeGreaterThan(0);
  } finally {
    firstRenameGate.resolve();
    nativeStartGate.resolve();
    renameSpy.mockRestore();
    await host.dispose();
  }

  expect(fs.existsSync(deadTmp)).toBe(false);
  expect(fs.existsSync(agedLegacyTmp)).toBe(false);
});

describe('immediate pause/remove enforcement on existing guest sessions', () => {
  it('blocks next send on a live relayed guest run after member pause and emits switch token', async () => {
    let miniAllowed = true;
    let miniSends = 0;
    const env = setup({
      plans: [
        { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO },
        { kind: 'member', ...MEMBER_STUDIO },
      ],
      isMemberAllowed: (_providerId, memberKey) => (memberKey === MEMBER_MINI.memberKey ? miniAllowed : true),
      mini: { onSend: () => { miniSends += 1; } },
    });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    await guest.client.call('send', [{ content: 'turn-1', attachments: [] }, {}]);
    expect(miniSends).toBe(1);

    miniAllowed = false;
    await expect(guest.client.call('send', [{ content: 'turn-2', attachments: [] }, {}])).rejects.toThrow(/SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
    expect(miniSends).toBe(1);
    await waitFor(() => switchTokenIn(guest.stream) !== undefined);
    const token = switchTokenIn(guest.stream)!;
    await guest.client.close('close', 'navigation');

    const moved = await openAsGuest(env, GUEST_A, openPayload(SESSION, {
      acceptsGroupSwitch: true,
      groupSwitchToken: token,
    }));
    expect(env.memberStarted.studio).toHaveLength(1);
    await moved.client.close('close', 'navigation');
  });

  it('blocks resuming a guest session on a paused/removed relayed member and issues switch token without opening it', async () => {
    let miniAllowed = true;
    const env = setup({
      plans: [
        { kind: 'member', ...MEMBER_MINI },
        { kind: 'member', ...MEMBER_STUDIO },
      ],
      isMemberAllowed: (_providerId, memberKey) => (memberKey === MEMBER_MINI.memberKey ? miniAllowed : true),
    });
    const first = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    const nativeId = String(first.started.id);
    await first.client.close('close', 'navigation');
    expect(env.memberStarted.mini).toHaveLength(1);

    miniAllowed = false;
    const stream: Array<{ t: 'state'; state: Record<string, unknown> }> = [];
    const poller = new RemoteAgentPoller(async (args) => jsonRoundTrip(await env.owner.handle(GUEST_A, jsonRoundTrip(args[0]))));
    const client = new RemoteAgentRunClient(runId(), poller, {
      onEvent: () => undefined,
      onState: (state) => { stream.push({ t: 'state', state }); },
      onRequest: async () => ({ type: 'callback', value: undefined }),
      onWs: () => undefined,
      onClosed: () => undefined,
    }, () => `22222222-2222-4222-8222-${String(++runSeq).padStart(12, '0')}`);
    await expect(client.open('claude-code', openPayload(SESSION, {
      acceptsGroupSwitch: true,
      options: { resumeSessionId: nativeId },
    }))).rejects.toThrow(/SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
    expect(env.memberStarted.mini).toHaveLength(1);
    await expect(env.owner.handle(GUEST_A, { op: 'worker-archive', sessionId: SESSION })).rejects.toThrow(/cannot be confirmed/);
    const memberSession = relaySessionIdFor(GUEST_A, SESSION);
    const successor = runId();
    await env.members.mini.handle(OWNER_DEVICE, { op: 'open', runId: successor, agentKind: 'claude-code',
      payload: { json: openPayload(memberSession) } });
    await waitForStarted(env.members.mini, OWNER_DEVICE, successor);
    await expect(env.members.mini.handle(OWNER_DEVICE, { op: 'worker-archive', sessionId: memberSession, runId: successor }))
      .resolves.toMatchObject({ runtimeClosed: true });
    expect(stream.some((item) => typeof item.state.providerGroupSwitch === 'string')).toBe(true);
  });

  it('blocks next send on a local-hosted guest run when O pauses local for external tasks, skipping local account swap', async () => {
    let localAllowed = true;
    let ownerSends = 0;
    const canSwitchLocalAccount = vi.fn(async () => true);
    const env = setup({
      plans: [
        { kind: 'local' },
        { kind: 'member', ...MEMBER_STUDIO },
      ],
      isMemberAllowed: (_providerId, memberKey) => (memberKey === 'local' ? localAllowed : true),
      owner: {
        onSend: () => { ownerSends += 1; },
        canSwitchLocalAccount,
      },
    });
    const guest = await openAsGuest(env, GUEST_A, openPayload(SESSION, { acceptsGroupSwitch: true }));
    await guest.client.call('send', [{ content: 'turn-1', attachments: [] }, {}]);
    expect(ownerSends).toBe(1);

    localAllowed = false;
    await expect(guest.client.call('send', [{ content: 'turn-2', attachments: [] }, {}])).rejects.toThrow(/SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
    expect(ownerSends).toBe(1);
    expect(canSwitchLocalAccount).not.toHaveBeenCalled();
    await waitFor(() => switchTokenIn(guest.stream) !== undefined);
    await guest.client.close('close', 'navigation');
  });
});

it('sends cooling as a model failure to older controllers and restores the diagnostic only on a matching envelope', () => {
  const cooling = { model: 'team/preview-x', resetAtMs: 1_900_000_000_000 };
  const error = providerGroupUnavailableError({ cooling });
  for (const serialize of [remoteAgentErrorInfo, relayErrorInfoFrom]) {
    const info = serialize(error);
    expect(info.code).toBe('REMOTE_AGENT_MODEL_UNAVAILABLE');
    expect(info.message).toBe('[REMOTE_AGENT_MODEL_UNAVAILABLE] provider group members for this model are cooling down');
    expect(info.message).not.toContain(cooling.model);
    expect(info.providerGroupCooling).toEqual(cooling);
    const decoded = new RemoteAgentRemoteError(info, 'start');
    expect(decoded.message).toBe(error.message);
    expect(decoded.info.code).toBe('REMOTE_AGENT_GROUP_COOLING');
    expect(serialize(decoded)).toEqual(info);
    expect(serialize(new Error(info.message)).message).toBe(info.message);
    const mismatched = { ...info, code: 'REMOTE_AGENT_UNAVAILABLE' };
    expect(new RemoteAgentRemoteError(mismatched, 'start').info).toEqual(mismatched);
    const plain = { code: info.code, message: '[REMOTE_AGENT_MODEL_UNAVAILABLE] example' };
    expect(new RemoteAgentRemoteError(plain).info).toEqual(plain);
  }
});

it.each(['quota exceeded', 'unauthorized', 'invalid request'])('keeps %s in the model label out of legacy error classification', model => {
  const cooling = { model, resetAtMs: 1_900_000_000_000 };
  const error = providerGroupUnavailableError({ cooling });
  const info = remoteAgentErrorInfo(new Error(error.message));
  expect(info.message).not.toContain(model);
  expect(info.providerGroupCooling).toEqual(cooling);
  expect(new RemoteAgentRemoteError(info, 'start').message).toBe(error.message);
  const legacy = { code: info.code, message: info.message, name: info.name };
  expect(new RemoteAgentRemoteError(legacy).info).toEqual(legacy);
  const invalid = { ...info, providerGroupCooling: { ...cooling, model: 'api_key=fixture-value' } };
  expect(new RemoteAgentRemoteError(invalid).message).toBe(info.message);
  const unrelated = { ...info, message: 'different error' };
  expect(new RemoteAgentRemoteError(unrelated).message).toBe(unrelated.message);
});

describe('OpenAI removed-account relay and local switch recovery', () => {
  const OPENAI_MEMBER_MINI: GroupRelayMember = {
    memberKey: 'device:mini:openai',
    agentDeviceId: 'mini',
    providerId: 'openai',
    sameAccount: true,
  };

  const OPENAI_MEMBER_STUDIO: GroupRelayMember = {
    memberKey: 'device:studio:openai',
    agentDeviceId: 'studio',
    providerId: 'openai',
    sameAccount: true,
  };

  it('resolves subscription provider kind for OpenAI, Anthropic, created pools, and skips non-subscription providers', async () => {
    expect(subscriptionProviderForMember('openai', 'codex')).toBe('openai');
    expect(subscriptionProviderForMember('openai-sub-deadbeef', 'codex')).toBe('openai');
    expect(subscriptionProviderForMember('openai', 'pi')).toBe('openai');
    expect(subscriptionProviderForMember('legacy-codex-1', 'codex')).toBe('openai');
    expect(subscriptionProviderForMember('anthropic', 'claude-code')).toBe('anthropic');
    expect(subscriptionProviderForMember('anthropic-sub-12345678', 'claude-code')).toBe('anthropic');
    expect(subscriptionProviderForMember('openrouter', 'pi')).toBeNull();

    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]) => {
      const query = args[0] as { providerId: string; routeProviderId: string };
      return {
        ok: true,
        result: {
          providerId: query.providerId,
          routeProviderId: query.routeProviderId,
          state: 'unavailable',
          replacementProviderId: query.routeProviderId,
        },
      };
    });

    await expect(canSwitchRelayMemberAccount(OWNER_DEVICE, invoke as never, {
      member: OPENAI_MEMBER_MINI,
      relay: 'relay-1',
      sessionId: 'sess-1',
      model: 'gpt-5.4',
      kind: 'codex',
    })).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('mini', 'maker:subscription-accounts', [{
      action: 'session',
      providerId: 'openai',
      routeProviderId: 'openai',
      sessionId: hostSessionIdFor(`${OWNER_DEVICE}\0relay:relay-1`, 'sess-1'),
      model: 'gpt-5.4',
    }]);

    invoke.mockClear();
    await expect(canSwitchRelayMemberAccount(OWNER_DEVICE, invoke as never, {
      member: { ...OPENAI_MEMBER_MINI, providerId: 'openrouter' },
      relay: 'relay-1',
      sessionId: 'sess-1',
      model: 'openrouter/auto',
      kind: 'pi',
    })).resolves.toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([true, false] as const)(
    'probes same-device OpenAI account switch on live relayed send failure (autoSwitch=%s)',
    async (autoSwitch) => {
      const canSwitchMemberAccount = vi.fn(async () => true);
      let firstSendRejected = false;
      const env = setup({
        plans: [
          { kind: 'member', ...OPENAI_MEMBER_MINI },
          ...(autoSwitch ? [{ kind: 'member', ...OPENAI_MEMBER_MINI } as const] : []),
        ],
        canSwitchMemberAccount,
        switchWorthy: () => autoSwitch,
        owner: {
          resolveProvider: async () => 'openai',
        },
        mini: {
          onSend: () => {
            if (!firstSendRejected) {
              firstSendRejected = true;
              throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts');
            }
          },
        },
      });
      if (!autoSwitch) {
        env.relay.isSwitchMemberCurrent = () => false;
      }
      const first = await openAsGuest(
        env,
        GUEST_A,
        openPayload(SESSION, { acceptsGroupSwitch: true, options: { model: 'gpt-5.4', providerId: 'openai' } }),
        undefined,
        undefined,
        'codex',
      );
      try {
        if (!autoSwitch) {
          await expect(first.client.call('send', [{ type: 'user', content: 'status check' }]))
            .rejects.toThrow('The task subscription account is disabled; retry to switch accounts');
          expect(canSwitchMemberAccount).not.toHaveBeenCalled();
          expect(switchTokenIn(first.stream)).toBeUndefined();
          return;
        }
        await expect(first.client.call('send', [{ type: 'user', content: 'status check' }]))
          .rejects.toThrow('The task subscription account is disabled; retry to switch accounts');
        const token = switchTokenIn(first.stream);
        expect(token).toEqual(expect.any(String));
        expect(canSwitchMemberAccount).toHaveBeenCalledTimes(1);
        expect(canSwitchMemberAccount).toHaveBeenCalledWith({
          member: OPENAI_MEMBER_MINI,
          relay: relayKeyFor(GUEST_A),
          sessionId: relaySessionIdFor(GUEST_A, SESSION),
          model: 'gpt-5.4',
          kind: 'codex',
        });
        expect(env.relay.noteRunFailure).not.toHaveBeenCalled();
        expect(first.stream.filter(item => item.t === 'event' && item.event.type === 'error')).toHaveLength(1);
        await first.client.close('close', 'navigation');

        const replacement = await openAsGuest(
          env,
          GUEST_A,
          openPayload(SESSION, {
            acceptsGroupSwitch: true,
            groupSwitchToken: token,
            options: { model: 'gpt-5.4', providerId: 'openai' },
          }),
          undefined,
          undefined,
          'codex',
        );
        try {
          await replacement.client.call('send', [{ type: 'user', content: 'status check' }]);
          expect(env.relay.plan).toHaveBeenLastCalledWith(expect.objectContaining({
            kind: 'codex',
            exclude: new Set(),
          }));
          expect(env.memberStarted.mini).toHaveLength(2);
          expect(env.memberStarted.mini[1]?.sends).toEqual([{ type: 'user', content: 'status check' }]);
        } finally {
          await replacement.client.close('close', 'navigation');
        }
      } finally {
        await first.client.close('close', 'navigation');
        await env.owner.dispose();
        await Promise.all(Object.values(env.members).map(member => member.dispose()));
      }
    },
  );

  it.each(['removed-default', 'removed-secondary', 'paused-at-offer', 'paused-at-redemption', 'paused-and-disabled'] as const)(
    'checks relayed Codex switch eligibility on cold resume failure (%s)',
    async (mode) => {
      let miniAllowed = true;
      let probes = 0;
      const canSwitchMemberAccount = vi.fn(async () => {
        probes++;
        if (mode === 'paused-at-offer' || mode === 'paused-and-disabled'
          || (mode === 'paused-at-redemption' && probes === 2)) miniAllowed = false;
        return true;
      });
      const candidate = { kind: 'member', ...OPENAI_MEMBER_MINI } as const;
      const env = setup({
        plans: [candidate],
        canSwitchMemberAccount,
        isMemberAllowed: (_id, key) => key !== OPENAI_MEMBER_MINI.memberKey || miniAllowed,
        owner: { resolveProvider: async () => 'openai' },
        mini: {
          beforeStart: async ({ options }) => {
            if (!options.resumeSessionId) return;
            throw new AgentStartupStoppedError(
              mode === 'removed-default'
                ? new AgentNotAuthenticatedError('codex', 'Subscription account was removed')
                : new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable'),
            );
          },
        },
      });
      if (mode === 'paused-and-disabled') env.relay.isSwitchMemberCurrent = () => miniAllowed;
      try {
        const first = await openAsGuest(
          env,
          GUEST_A,
          openPayload(SESSION, { acceptsGroupSwitch: true, options: { model: 'gpt-5.4', providerId: 'openai' } }),
          undefined,
          undefined,
          'codex',
        );
        await first.client.close('close', 'navigation');
        env.relay.plan.mockImplementation(async ({ exclude }) => exclude.has(OPENAI_MEMBER_MINI.memberKey)
          ? { kind: 'member' as const, ...OPENAI_MEMBER_STUDIO } : candidate);

        let token: string | undefined;
        await expect(openAsGuest(
          env,
          GUEST_A,
          openPayload(SESSION, {
            acceptsGroupSwitch: true,
            options: { model: 'gpt-5.4', providerId: 'openai', resumeSessionId: first.started.id },
          }),
          { onState: state => { if (typeof state.providerGroupSwitch === 'string') token = state.providerGroupSwitch; } },
          undefined,
          'codex',
        )).rejects.toThrow(mode === 'removed-default' ? 'Subscription account was removed' : 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE');

        if (mode === 'paused-and-disabled') {
          expect(canSwitchMemberAccount).toHaveBeenCalledOnce();
          expect(token).toBeUndefined();
          return;
        }
        expect(token).toEqual(expect.stringMatching(/^relay-resume_/));
        expect(canSwitchMemberAccount).toHaveBeenCalledWith({
          member: OPENAI_MEMBER_MINI,
          relay: relayKeyFor(GUEST_A),
          sessionId: relaySessionIdFor(GUEST_A, SESSION),
          model: 'gpt-5.4',
          kind: 'codex',
        });

        const replacement = await openAsGuest(
          env,
          GUEST_A,
          openPayload(SESSION, {
            acceptsGroupSwitch: true,
            groupSwitchToken: token,
            options: { model: 'gpt-5.4', providerId: 'openai' },
          }),
          undefined,
          undefined,
          'codex',
        );
        try {
          await replacement.client.call('send', [{ type: 'user', content: 'continue on account 2' }]);
          if (mode === 'paused-at-offer' || mode === 'paused-at-redemption') {
            expect(probes).toBe(mode === 'paused-at-offer' ? 1 : 2);
            expect(env.memberStarted.mini).toHaveLength(1);
            expect(env.memberStarted.studio[0]?.sends).toEqual([{ type: 'user', content: 'continue on account 2' }]);
            return;
          }
          expect(env.memberStarted.mini).toHaveLength(2);
          expect(env.memberStarted.mini[1]?.sends).toEqual([{ type: 'user', content: 'continue on account 2' }]);
        } finally {
          await replacement.client.close('close', 'navigation');
        }
      } finally {
        await env.owner.dispose();
        await Promise.all(Object.values(env.members).map(member => member.dispose()));
      }
    },
  );

  it('probes local account switch on host-local Codex resume when default OpenAI account was removed', async () => {
    const canSwitchLocalAccount = vi.fn(async () => true);
    const env = setup({
      plans: [{ kind: 'local' }, { kind: 'local' }],
      owner: {
        resolveProvider: async () => 'openai',
        canSwitchLocalAccount,
        beforeStart: async ({ options }) => {
          if (options.resumeSessionId) {
            throw new AgentStartupStoppedError(new AgentNotAuthenticatedError('codex', 'Subscription account was removed'));
          }
        },
      },
    });
    try {
      const first = await openAsGuest(
        env,
        GUEST_A,
        openPayload(SESSION, { acceptsGroupSwitch: true, options: { model: 'gpt-5.4', providerId: 'openai' } }),
        undefined,
        undefined,
        'codex',
      );
      await first.client.close('close', 'navigation');

      let token: string | undefined;
      await expect(openAsGuest(
        env,
        GUEST_A,
        openPayload(SESSION, {
          acceptsGroupSwitch: true,
          options: { model: 'gpt-5.4', providerId: 'openai', resumeSessionId: first.started.id },
        }),
        { onState: state => { if (typeof state.providerGroupSwitch === 'string') token = state.providerGroupSwitch; } },
        undefined,
        'codex',
      )).rejects.toThrow('Subscription account was removed');

      expect(canSwitchLocalAccount).toHaveBeenCalledTimes(1);
      expect(token).toEqual(expect.any(String));

      const replacement = await openAsGuest(
        env,
        GUEST_A,
        openPayload(SESSION, {
          acceptsGroupSwitch: true,
          groupSwitchToken: token,
          options: { model: 'gpt-5.4', providerId: 'openai' },
        }),
        undefined,
        undefined,
        'codex',
      );
      try {
        expect(env.ownerStarted).toHaveLength(2);
      } finally {
        await replacement.client.close('close', 'navigation');
      }
    } finally {
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });

  it('falls back to cross-member planning when the source member is paused while its account probe awaits', async () => {
    let miniAllowed = true;
    const canSwitchMemberAccount = vi.fn(async () => {
      miniAllowed = false;
      return true;
    });
    let firstSendRejected = false;
    const env = setup({
      plans: [
        { kind: 'member', ...OPENAI_MEMBER_MINI },
        { kind: 'member', ...OPENAI_MEMBER_STUDIO },
        { kind: 'member', ...OPENAI_MEMBER_STUDIO },
      ],
      canSwitchMemberAccount,
      isMemberAllowed: (_providerId, memberKey) => (memberKey === OPENAI_MEMBER_MINI.memberKey ? miniAllowed : true),
      switchWorthy: () => true,
      owner: { resolveProvider: async () => 'openai' },
      mini: {
        onSend: () => {
          if (!firstSendRejected) {
            firstSendRejected = true;
            throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts');
          }
        },
      },
    });
    const first = await openAsGuest(
      env,
      GUEST_A,
      openPayload(SESSION, { acceptsGroupSwitch: true, options: { model: 'gpt-5.4', providerId: 'openai' } }),
      undefined,
      undefined,
      'codex',
    );
    try {
      await expect(first.client.call('send', [{ type: 'user', content: 'status check' }]))
        .rejects.toThrow('The task subscription account is disabled; retry to switch accounts');
      const token = switchTokenIn(first.stream);
      expect(token).toEqual(expect.any(String));
      expect(canSwitchMemberAccount).toHaveBeenCalledTimes(1);
      expect(env.relay.noteRunFailure).toHaveBeenCalledTimes(1);
      expect(env.relay.plan).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'codex',
        providerId: 'openai',
        exclude: new Set([OPENAI_MEMBER_MINI.memberKey]),
      }));
      await first.client.close('close', 'navigation');

      const replacement = await openAsGuest(
        env,
        GUEST_A,
        openPayload(SESSION, {
          acceptsGroupSwitch: true,
          groupSwitchToken: token,
          options: { model: 'gpt-5.4', providerId: 'openai' },
        }),
        undefined,
        undefined,
        'codex',
      );
      try {
        await replacement.client.call('send', [{ type: 'user', content: 'status check' }]);
        expect(env.memberStarted.mini).toHaveLength(1);
        expect(env.memberStarted.studio).toHaveLength(1);
        expect(env.memberStarted.studio[0]?.sends).toEqual([{ type: 'user', content: 'status check' }]);
      } finally {
        await replacement.client.close('close', 'navigation');
      }
    } finally {
      await first.client.close('close', 'navigation');
      await env.owner.dispose();
      await Promise.all(Object.values(env.members).map(member => member.dispose()));
    }
  });
});
