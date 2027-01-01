import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, PROVIDER_SHARE_RELAY_CAPABILITY, REMOTE_AGENT_CHANNEL, providerShareHostPeer, resolveRemoteInvokeTimeoutMs } from '@cindy/device-link';
import { controlFileVersion } from '../../../desktop/src/main/device-link/controlCommitCore.js';
import { DEVICE_LINK_SETTINGS_FILE } from '../../../desktop/src/main/device-link/newProfileDefaults.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.ts';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createHostProviderPartyUsage } from '../agent/provider-party-usage.js';
import { createHostBuiltinRemoteHosting, type HostBuiltinRemoteHostingPorts } from '../agent/remote-agent-builtin-hosting.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { readHostBoundSubscriptionReserveHold } from '../device-link-usage-plugins.js';
import { createHostDeviceLink, type HostDeviceLinkPorts } from '../device-link.js';
import { shareActivationFixture, SWITCHED_ON } from './provider-share-activation-fixture.js';
import {
  createFakeMaker, GUEST_DEVICE, makeProviderView, MODEL_ALLOWED, pollUntil, startTwoPeerRelay,
} from './provider-share-device-link-owner.js';
import { OPEN_EXECUTION_GATE } from './providerGroupExecutionGate.js';
import { createShareClaudeAgents, type ClaudeAccountState } from './provider-share-claude-agents.js';
import { until } from './provider-share-relay.js';
import { codec, DEVICE, MEMBER, PROVIDER, SHARE } from './provider-share-world.js';
import { createHostProviderGroupCutover, type HostProviderGroupCutoverDeps } from '../assembly/provider-group/provider-group-cutover.js';
import type { HostProviderGroupHostServices } from '../assembly/provider-group/provider-group-host.js';
import { createHostProviderShareCutover, type HostProviderShareCutoverDeps } from '../assembly/provider-share-cutover.js';
import { createHostSharedModelSource } from '../assembly/shared-model-source.js';
import { createHostSharedModelGroupPort, createHostSharedModelTasks } from '../assembly/shared-model-tasks.js';
import { createHostSubscriptionAccounts, type HostSubscriptionAccountsDeps } from '../assembly/subscription-accounts.js';

type Link = ReturnType<typeof createHostDeviceLink>;

export interface CutoverHostOptions {
  readonly change?: Partial<HostProviderShareCutoverDeps>;
  readonly link?: Partial<HostDeviceLinkPorts>;
  readonly reserve?: { readonly percent: number; below?(...args: Parameters<HostBuiltinRemoteHostingPorts['readBoundSubscriptionBelowReserve']>): Awaited<ReturnType<HostBuiltinRemoteHostingPorts['readBoundSubscriptionBelowReserve']>> };
  readonly claude?: HostSubscriptionAccountsDeps['claude'];
  readonly server?: (path: string, body: unknown) => unknown;
  readonly plugins?: Partial<NonNullable<ReturnType<HostProviderShareCutoverDeps['pluginEngines']>>>;
  readonly group?: Partial<HostProviderGroupCutoverDeps>;
  readonly agents?: { readonly main: ClaudeAccountState; readonly second: ClaudeAccountState };
}

export async function cutoverHost(t: TestContext, options: CutoverHostOptions = {}) {
  const groupCutover = createHostProviderGroupCutover(null, { entries: SWITCHED_ON.entries, executionGate: OPEN_EXECUTION_GATE });
  let assembled: ReturnType<typeof createHostProviderShareCutover> | null = null;
  let sharedModelTasks: ReturnType<typeof createHostSharedModelTasks> | null = null;
  t.after(async () => {
    await sharedModelTasks?.dispose();
    await assembled?.close();
    await groupCutover.close();
  });
  const f = await shareActivationFixture(t, { form: 'unattended' });
  const relay = await startTwoPeerRelay(t);
  const fake = createFakeMaker();
  const agents = options.agents ? await createShareClaudeAgents(t, {
    profile: f.profile, owner: f.state.owner, model: MODEL_ALLOWED, accounts: options.agents,
    held: () => f.state.held, holdGeneration: () => f.state.hold,
    graph: {
      isProviderGroupTask: groupCutover.isProviderGroupTask, ...groupCutover.graphPorts,
      readProviderGroupBinding: id => groupCutover.storage.bindings.readProviderGroupBinding(id),
    },
  }) : null;
  const maker = { ...fake, get maker() { return agents ? agents.maker as unknown as typeof fake.maker : fake.maker; } };
  const domain = f.domainSources(() => null);
  const writable = new Set<() => void>();
  const settingsWritten = new Set<(version: string | undefined) => void>();
  const links: Link[] = [];
  const usage = createHostProviderPartyUsage({
    isProfileHeld: () => f.state.held, holdGeneration: () => f.state.hold, selfDeviceId: () => DEVICE, bindingOf: () => null,
  });
  const builtinHosting = createHostBuiltinRemoteHosting({
    partyUsage: usage,
    getMaker: () => maker.maker as never,
    readProviders: async () => [makeProviderView(PROVIDER, [MODEL_ALLOWED])],
    isRemoteProviderInvocationAllowed: id => id === PROVIDER,
    modelAccess: () => domain.pluginEngines.remoteModelAccess as never,
    piAgentHome: () => path.join(f.profile, 'pi-agent-home'),
    readInheritedReserve: () => options.reserve?.percent ?? 0,
    readBoundSubscriptionBelowReserve: async (...args) => options.reserve?.below ? options.reserve.below(...args) : readHostBoundSubscriptionReserveHold(...args),
    readBoundPluginEngineBelowReserve: async () => undefined,
    purge: { claudeTranscripts: async () => {}, claudeArtifacts: async () => {}, piSubagentRuns: async () => {} },
    ...groupCutover.hostingPorts,
  });
  const attachedWhenServerIsAsked: Array<boolean | undefined> = [], fastChanged = { count: 0 };
  const fastPolicies = { async notifySubscriptionFastPolicyChanged() { fastChanged.count++; } };
  let link: Link | null = null;

  const policy = createAvailabilityPolicy(async () => {});
  const deps: HostProviderShareCutoverDeps = {
    ...domain,
    providerConfig: () => null, remoteProviderEpoch: () => 'v1',
    shareAccess: () => ({
      isProviderShareInvocationAllowed: id => deps.remoteInvocationAllowed(id), isProviderShareSourceBlocked: () => false,
      blockedProviderShareSources: () => [], confirmProviderShareSourcesWithdrawn: async () => {}, onRemoteProviderAccessChanged: () => () => {},
    }),
    profile: f.profile, userDataDir: f.profile,
    sessionControl: f.sources.directory.services.sessionControlAdmission,
    captureDocument: (...args) => f.confirmations.captureDocument(...args),
    directoryServices: f.sources.directory.services,
    boundaryServices: {
      profileDir: f.profile, account: { authenticated: true, realm: 'global' }, currentDeviceId: DEVICE, eventHub: f.hub,
      profileHolds: { subscribe: listener => { writable.add(listener); return () => writable.delete(listener); } },
      profileWritableListeners: writable,
      inputQueue: { isHeldForDesktop: () => f.state.held, profileHoldGeneration: () => f.state.hold },
    },
    onDesktopSettingsCommitted: listener => { settingsWritten.add(listener); return () => settingsWritten.delete(listener); },
    onWritable: listener => { writable.add(listener); return () => { writable.delete(listener); }; },
    publish: event => { f.seen.pushes.push(event.channel); },
    deviceLink: () => link,
    buildLink(directory) {
      const next = createHostDeviceLink({
        profileDir: f.profile, worktree: createHostWorktreeLifecycle(f.profile), version: 'test', sessionInTurn: () => false,
        getWsUrl: () => relay.wsUrl, getToken: async () => `synthetic-${DEVICE}`, canRegister: () => true,
        createWebSocket: (url: string, headers: Record<string, string>) => new WebSocket(url, { headers }),
        invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
        createRuntimeSession: async () => { throw new Error('unused'); }, closeRuntimeSession: async () => {},
        profileHold: () => null, profileHoldGeneration: () => f.state.hold, disableShareAvailability: async () => {},
        remoteAgentPluginEngines: { getMaker: () => maker.maker, isOffered: () => true, supportsHostToolsOnly: () => true, checkHostedReserve: builtinHosting.checkHostedReserve },
        remoteAgentBuiltinHosting: builtinHosting,
        ...options.link,
        ...cutover.deviceLinkOptions(directory, undefined),
      } as unknown as HostDeviceLinkPorts);
      links.push(next);
      link = next;
      cutover.notifyDeviceLinkReplaced();
      return {
        async stop() {
          if (link === next) link = null;
          await next.stop();
          cutover.notifyDeviceLinkReplaced();
        },
      };
    },
    groupOwner: groupCutover.owner, realm: () => 'global', selfDeviceId: () => DEVICE, userId: () => 'user-1', displayName: () => 'Desk', appVersion: () => 'test',
    endpoints: () => ({ ...domain.endpoints(), agentNetApiBaseUrl: null }),
    serverApi: ((...args: Parameters<typeof domain.serverApi>) => {
      attachedWhenServerIsAsked.push(cutover.activeAdapterState()?.attached);
      const [route, init] = args;
      const answered = options.server?.(route, init?.body);
      return answered === undefined ? domain.serverApi(...args) : Promise.resolve(answered);
    }) as typeof domain.serverApi,
    pluginEngines: () => ({ ...domain.pluginEngines, remoteUse: { ...domain.pluginEngines.remoteUse, isPluginEngineModelTurnedOff: () => false }, ...options.plugins }),
    enterpriseQuota: () => domain.enterpriseQuota,
    maker: () => maker.maker as never,
    listProviders: async () => [makeProviderView(PROVIDER, [MODEL_ALLOWED])],
    credentials: () => codec as never,
    availabilityPolicy: () => policy,
    readGroup: id => groupCutover.storage.groups.readProviderGroup(id), readProviderGroupBinding: () => null,
    fetch: async () => { throw new Error('unexpected fetch'); },
    createWebSocket: () => { throw new Error('unexpected socket'); },
    evidence: SWITCHED_ON,
    onSharingChanged: () => sharedModels.sharingChanged(),
    ...options.change,
  };
  const profileHolds = createProfileHoldNotifier();
  const sharedModelGroup = createHostSharedModelGroupPort(() => sharedModelTasks);
  const services = {
    profileDir: f.profile, serverApi: f.serverApi, sessionControlAdmission: f.sources.directory.services.sessionControlAdmission,
    taskWriteAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending, profileHoldGeneration: () => f.state.hold,
      assertWritable() { if (f.state.held) throw new Error('held'); },
    },
    profileHolds, profileWritableListeners: writable, hostLog: { warn() {}, info() {}, error() {} },
    inputQueue: { isHeldForDesktop: () => f.state.held, isTurnRunning: () => false, isTurnRecovering: () => false, orcaCoordinator: () => null },
    eventHub: f.hub, agentGraph: agents, account: { authenticated: true, realm: 'global' }, ownerConfirmations: f.confirmations,
    captureOwnerCredentials: () => null, listProviders: async () => ({ providers: [makeProviderView(PROVIDER, [MODEL_ALLOWED])] }),
    currentGateway: () => null, runtime: { owner: null }, layout: { version: '1' }, currentDeviceId: DEVICE, get providerConfig() { return agents?.config() ?? null; },
  } as unknown as HostProviderGroupHostServices;
  const remoteAccess = { isRemoteProviderInvocationAllowed: () => true, remoteProviderAccessEpoch: () => 'v1', onRemoteProviderAccessChanged: () => () => {} };
  groupCutover.start(services, {
    deviceLink: () => link as never, codexRuntime: () => null, remoteProviderAccess: () => remoteAccess,
    remoteModelAccess: () => ({ allows: () => true }), hostUsageService: () => null, runtimeSelection: () => null,
    fastPolicies: () => fastPolicies, withAvailabilityPolicyMutation: async (_providerId, work) => work(),
    partyUsage: () => cutover.partyUsage(), shareApprovals: () => cutover.approvals(), shareExecution: () => sharedModelGroup,
    ...options.group,
  });
  const accounts = agents ? null : createHostSubscriptionAccounts({
    remoteInvocationAllowed: () => remoteAccess.isRemoteProviderInvocationAllowed(),
    claude: options.claude ?? { runClaudeCliLogin: async () => assert.fail('no sign-in'), refreshClaudeCliLoginStatus: async () => ({ loggedIn: false }) as never, readClaudeCliPlanUsage: async () => null },
    codexHome: () => path.join(f.profile, 'codex-home'), legacyCodexProvider: () => ({ authenticated: false }), held: () => f.state.held, holdGeneration: () => f.state.hold,
    changed() {}, assertWritable() {}, outboundFetch: async () => assert.fail('no account request'),
    profileDir: f.profile, republish: async () => {}, codexAccounts: { loginCodexAccount: async () => assert.fail('no ChatGPT sign-in') }, codexBinary: () => null,
  });
  t.after(() => accounts?.close());
  const cutover = assembled = createHostProviderShareCutover(deps);
  const sharedModels = createHostSharedModelSource({
    serverApi: deps.serverApi, account: () => ({ authenticated: true, realm: deps.realm() ?? undefined }), deviceId: () => DEVICE,
    deviceLink: () => link, passportId: () => null, holdGeneration: () => f.state.hold, isProfileHeld: () => f.state.held,
    onProfileHold: listener => profileHolds.subscribe(listener), sharing: () => cutover.sharing(), warn() {},
  });
  sharedModelTasks = createHostSharedModelTasks({
    source: sharedModels, realm: deps.realm, writable: () => !f.state.held, held: () => f.state.held, holdGeneration: () => f.state.hold,
  }, {
    deviceStarter: async () => assert.fail('no task starts on another computer of this account'),
    readProviderGroupBinding: id => groupCutover.storage.bindings.readProviderGroupBinding(id),
    rgPath: () => path.join(f.profile, 'rg'), mcpProviders: [], prepareMcpBridge: async () => null, disabledSkillPaths: () => [],
  });
  assert.ok(groupCutover.owner()?.providerGroupCommand());

  function desktopCommits(change?: (settings: { revokedControllers?: string[]; remoteControlEnabled?: boolean }) => void) {
    const file = path.join(f.profile, DEVICE_LINK_SETTINGS_FILE);
    if (change) {
      const settings = JSON.parse(readFileSync(file, 'utf8'));
      change(settings);
      writeFileSync(`${file}.desktop`, JSON.stringify(settings), { mode: 0o600 });
      renameSync(`${file}.desktop`, file);
    }
    const version = controlFileVersion(file);
    for (const listener of [...settingsWritten]) listener(version);
  }

  async function begin() {
    await cutover.begin();
    const asked = attachedWhenServerIsAsked.length;
    await until(() => cutover.entry() !== null && link?.state().status === 'online', 'sharing to start');
    await until(() => attachedWhenServerIsAsked.length > asked, 'the share list to be read once online');
  }
  async function guest(device: string) {
    const client = relay.spawnClient(device, { shareId: SHARE, memberId: MEMBER });
    await until(() => client.getStatus() === 'online', 'the guest to connect');
    const target = providerShareHostPeer(SHARE, DEVICE);
    const open = () => client.openLink(target, {
      controllerName: device, protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
    }, 3_000).then(() => true, () => false);
    for (let tries = 0; !await open(); tries++) {
      assert.ok(tries < 400, 'the guest was never admitted');
      await delay(10);
    }
    const invoke = (payload: Parameters<typeof client.invoke>[1]) => client.invoke(target, payload, 3_000);
    const ask = (request: object) => client.invoke(target, { channel: REMOTE_AGENT_CHANNEL, args: [request] },
      resolveRemoteInvokeTimeoutMs(REMOTE_AGENT_CHANNEL, [request], 'desktop'));
    const talk = async (sessionId: string) => {
      const runId = randomUUID();
      const call = async (args: object) => {
        const reply = await invoke({ channel: REMOTE_AGENT_CHANNEL, args: [args] });
        assert.equal(reply.ok, true, JSON.stringify(reply));
      };
      await call({ op: 'open', runId, agentKind: 'claude-code', payload: { json: {
        sessionId, virtualWorkspace: true, workspace: { workingDir: f.profile, platform: process.platform, shell: 'zsh' },
        options: { providerId: PROVIDER, model: MODEL_ALLOWED },
      } } });
      if (agents) await pollUntil(invoke, runId, [/"t":"started"/]);
      else await until(() => maker.runs.some(run => run.sends.length === 0 && !run.closed), 'the task to start');
      return async (...shown: RegExp[]) => {
        await call({ op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'hi' }] } });
        return pollUntil(invoke, runId, shown);
      };
    };
    const converse = async (sessionId: string) => { await (await talk(sessionId))(/reply:1/, /"type":"done"/); };
    return Object.assign(converse, { ask, talk, refused: async (sessionId: string) => (await talk(sessionId))(/quota reserve/) });
  }
  const hold = () => { f.state.held = true; f.state.hold++; profileHolds.notify(); };
  const release = async () => {
    assert.equal(await profileHolds.mayRelease(), true);
    f.state.held = false;
    for (const listener of [...writable]) listener();
  };
  return { f, relay, maker, agents, usage, fastChanged, sharedModels, sharedModelGroup, get tasks() { return sharedModelTasks!; }, get accounts() { return accounts ?? assert.fail('the agents own the accounts'); }, cutover, groupCutover, links, attachedWhenServerIsAsked, begin, guest, hold, release, desktopCommits, link: () => link };
}
