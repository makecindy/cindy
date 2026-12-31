import type { TestContext } from 'node:test';
import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';
import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { PROVIDER_SHARE_HOST_COMMAND } from '@cindy/maker-shared/provider-share-host-contract';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import type { ProviderManagementRequest } from '../../../desktop/src/shared/providerManagement.js';
import { PROVIDER_SHARE_IPC as PUSH } from '../../../desktop/src/shared/providerShare.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { retireHostOwners, closeHostOwners } from '../assembly/provider-group/owner-lifecycle.js';
import {
  createHostProviderGroupHost, type HostProviderGroupHostDeps, type HostProviderGroupHostServices,
} from '../assembly/provider-group/provider-group-host.js';
import { createHostProviderShareGroupSources } from '../assembly/provider-share-group-sources.js';
import type { HostProviderShareActivationOwner } from '../assembly/provider-share-activation.js';
import { PROVIDER_GROUP_COMMAND_IPC } from '../ipc-bindings/provider-group.js';
import { lifoCleanup } from './cleanup.mjs';
import { shareActivationFixture } from './provider-share-activation-fixture.js';
import { startSharePeer } from './provider-share-relay.js';
import type { ShareWindow } from './provider-share-window.js';
import { DEVICE, LINK, PROVIDER, request, SAMPLE } from './provider-share-world.js';

export const DESK = 'managed-desk';
const GROUP: HostIpcEntry = { ...PROVIDER_GROUP_COMMAND_IPC, nativeOnly: true, documentScope: 'connection' };

export async function shareGroupFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const group: { host: ReturnType<ReturnType<typeof createHostProviderGroupHost>['wire']> | null } = { host: null };
  const f = await shareActivationFixture(context, { settingsAuthority: 'host', window: { entries: [GROUP], bindings: {
    [GROUP.channel]: async ([raw], context) => {
      const command = group.host?.owner.providerGroupCommand();
      if (!command) throw new Error('[PRECONDITION_FAILED] Provider group command owner unavailable');
      return command.command(context, raw);
    },
  } } });

  const desk = {
    asked: [] as string[], requests: [{ ...request('request-managed'), linkId: LINK }], linkId: LINK,
    async beforeReply(_action: string) {},
  };
  const deskPeer = await startSharePeer(t, f.relay.url, DEVICE, DESK, async ({ channel, args }) => {
    const asked = args[0] as ProviderManagementRequest;
    const action = `${asked.action}:${asked.command.action}`;
    desk.asked.push(channel === PROVIDER_GROUP_REMOTE_CHANNEL ? action : channel);
    const requests = structuredClone(desk.requests);
    await desk.beforeReply(action);
    const respondedAt = Date.now();
    if (action === 'manage-share:owned') {
      return { result: { ready: true, shares: [{ shareId: 'share-managed', providerId: PROVIDER, providerLabel: 'Anthropic', requests, members: [] }] }, respondedAt };
    }
    if (action === 'manage-share:create-link') {
      return { result: { link: 'https://share.invalid/join', linkId: desk.linkId, expiresAt: new Date(respondedAt + 600_000).toISOString() }, respondedAt };
    }
    const decided = asked.command as { requestId?: string };
    desk.requests = desk.requests.filter(item => item.requestId !== decided.requestId);
    return { result: {}, respondedAt };
  });

  const told: string[] = [];
  const codex = (name: string) => ({
    fastPolicies: { async notifySubscriptionFastPolicyChanged() { told.push(name); } }, codexHistory: {},
  }) as unknown as NonNullable<ReturnType<HostProviderGroupHostDeps['codexRuntime']>> & { fastPolicies: ReturnType<HostProviderGroupHostDeps['fastPolicies']> };
  const profileHolds = createProfileHoldNotifier();
  const state = { codex: codex('codex-1'), warnings: [] as string[] };
  const services = {
    profileDir: f.profile, serverApi: f.serverApi, sessionControlAdmission: { profile: f.profile, current: () => f.delivery },
    taskWriteAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending, profileHoldGeneration: () => f.state.hold,
      assertWritable() { if (f.state.held) throw new Error('[PRECONDITION_FAILED] Profile held'); },
    },
    profileHolds, hostLog: { warn(_message: string, data?: { code?: string }) { state.warnings.push(String(data?.code)); }, info() {}, error() {} },
    inputQueue: { isHeldForDesktop: () => f.state.held, isTurnRunning: () => false, isTurnRecovering: () => false, orcaCoordinator: () => null },
    eventHub: f.hub, agentGraph: null, get account() { return { authenticated: true, realm: f.state.realm }; },
    ownerConfirmations: f.confirmations, captureOwnerCredentials: () => null, listProviders: async () => ({ providers: [] }), currentGateway: () => null,
    runtime: { owner: null }, layout: { version: 'fixture' }, currentDeviceId: DEVICE, providerConfig: null,
  } as unknown as HostProviderGroupHostServices;

  const sources = createHostProviderShareGroupSources({ group: () => group.host?.owner ?? null, deviceLink: () => f.link.current });
  function wireGroup() {
    group.host = createHostProviderGroupHost().wire(services, {
      deviceLink: () => f.link.current as never, codexRuntime: () => state.codex, fastPolicies: () => state.codex.fastPolicies, remoteProviderAccess: () => null, remoteModelAccess: () => null,
      hostUsageService: () => null, runtimeSelection: () => null, withAvailabilityPolicyMutation: async (_providerId, work) => await work(),
      shareApprovals: sources.approvals,
    });
  }
  const closeGroup = () => closeHostOwners(services, error => { throw error; });
  t.after(closeGroup);

  function groupOwner(change: Partial<HostProviderShareActivationOwner> = {}) {
    const owner = f.ownerSources();
    return { ...owner, domain: { ...owner.domain, ...sources.domain }, ...change };
  }
  async function start(change: Partial<HostProviderShareActivationOwner> = {}) {
    const opened = await f.start(groupOwner(change));
    return { ...opened, disconnect: sources.connect(f.activation, opened) };
  }

  const events: Array<{ channel?: string; payload?: unknown; ownerStamp?: { dataOwnerId: string | null } }> = [];
  f.hub.subscribe((event: (typeof events)[number]) => { events.push(event); });
  const manage = (window: ShareWindow, command: Record<string, unknown>) =>
    window.send(GROUP.channel, [{ action: 'remote-manage', deviceId: DESK, request: { action: 'manage-share', command } }]);

  return {
    ...f, group, desk, deskPeer, told, codex, services: Object.assign(services, { groupState: state }), sources, wireGroup, groupOwner, start, events, manage,
    createLink: (window: ShareWindow) => manage(window, { action: 'create-link', providerId: PROVIDER }),
    saveFast: (window: ShareWindow, allowFast: boolean) => window.send(PROVIDER_SHARE_HOST_COMMAND, [{ action: 'set-fast-policy', providerId: PROVIDER, allowFast }]),
    async watched(window: ShareWindow) {
      const reply = await window.send(PROVIDER_SHARE_HOST_COMMAND, [{ action: 'owned', ...SAMPLE.owned }]);
      return (reply.result as { watchedRequests?: Array<{ request: { requestId: string } }> } | undefined)?.watchedRequests?.map(row => row.request.requestId) ?? null;
    },
    reminders: (requestId: string) => events.filter(event => event.channel === PUSH.REQUESTED && JSON.stringify(event).includes(requestId)).length,
    hold() { f.hold(); profileHolds.notify(); },
    async release() { f.release(); return profileHolds.mayRelease(); },
    retireGroup: () => retireHostOwners(services), closeGroup,
  };
}

export type ShareGroupFixture = Awaited<ReturnType<typeof shareGroupFixture>>;
