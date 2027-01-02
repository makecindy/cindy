import type {
  SelfHostedRelayAccountRelayView,
  SelfHostedRelayDeployJobView,
  SelfHostedRelayErrorCode,
  SelfHostedRelayJoinView,
  SelfHostedRelayPairRequestView,
  SelfHostedRelayState,
  SelfHostedRelayTenantView,
} from '../../shared/selfHostedRelay.js';
import type { RelayConfig, RelayOrigin } from './selfHostedRelayConfigCore.js';

export interface RelayStateSettingsFacts {
  agentNetEnabled?: boolean;
  agentNetOnlyEncrypted?: boolean;
  agentNetChangedBy?: SelfHostedRelayState['agentNetChangedBy'];
  agentNetRemoved?: boolean;
}

export interface RelayStateAgentNetFacts {
  identityRefused(): boolean;
  reenrollmentApprovalRequired(): boolean;
  refusalReason(): string | null;
  identityUnreadable(): boolean;
  sharingVaultUnreadable(): boolean;
  active(): boolean;
}

export interface RelayStateRuntimeFacts {
  hostRunning: boolean;
  hostError: SelfHostedRelayErrorCode | null;
  joinLink: { link: string; expiresAt: number; otherAccounts: boolean } | null;
  pendingRequests: SelfHostedRelayPairRequestView[];
  tenants: SelfHostedRelayTenantView[] | null;
  join: SelfHostedRelayJoinView;
  deployJob: SelfHostedRelayDeployJobView | null;
  accountRelays: SelfHostedRelayAccountRelayView[];
}

export interface RelayStateFacts {
  config: RelayConfig;
  relay: { name: string; baseUrl: string; role: 'owner' | 'member'; relayId: string } | null;
  origin: RelayOrigin | null;
  connectionIssue: { kind: string } | null;
  settings: RelayStateSettingsFacts;
  agentNet: RelayStateAgentNetFacts;
  authenticated: boolean;
  secureStorage: boolean;
  bundledRelayVersion: string | null;
  suggestedUrls: string[];
  runtime: RelayStateRuntimeFacts;
  now: number;
}

export function liveRelayJoinLink(joinLink: RelayStateRuntimeFacts['joinLink'], now: number) {
  return joinLink && joinLink.expiresAt >= now ? joinLink : null;
}

export function projectSelfHostedRelayState(facts: RelayStateFacts): SelfHostedRelayState {
  const { config, relay, origin, settings, agentNet, runtime } = facts;
  const issue = relay ? facts.connectionIssue : null;
  const joinLink = liveRelayJoinLink(runtime.joinLink, facts.now);
  const bundled = facts.bundledRelayVersion;
  const shared = relay ? config.active?.shared : undefined;
  const agentNetOn = settings.agentNetEnabled === true;
  const identityRefused = !relay && agentNetOn && agentNet.identityRefused();
  const reenrollmentApproval = !relay && agentNetOn && agentNet.reenrollmentApprovalRequired();
  const refusalCode = !relay && agentNetOn ? agentNet.refusalReason() : null;
  const untrustedEnrollment = refusalCode === 'UNTRUSTED_ENROLLMENT';
  const unreadableIdentity = !relay && agentNetOn && agentNet.identityUnreadable();
  const unreadableSharingVault = agentNet.sharingVaultUnreadable();
  const localCredentialsUnreadable = facts.authenticated && facts.secureStorage
    && (unreadableIdentity || unreadableSharingVault)
    ? { identity: unreadableIdentity, sharingVault: unreadableSharingVault }
    : null;
  return {
    agentNetEnabled: agentNetOn,
    agentNetOnlyEncrypted: settings.agentNetOnlyEncrypted === true,
    agentNetChangedBy: settings.agentNetChangedBy ?? null,
    agentNetRemoved: !relay && settings.agentNetRemoved === true && !agentNetOn,
    ...(identityRefused || reenrollmentApproval || untrustedEnrollment
      ? {
          agentNetIdentityRefused: true,
          agentNetIdentityRefusedReason: reenrollmentApproval || refusalCode === 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL'
            ? 'reenrollment-approval' as const
            : refusalCode === 'AGENT_NET_IDENTITY_UNREADABLE'
              ? 'identity-unreadable' as const
              : untrustedEnrollment ? 'enrollment-untrusted' as const : 'refused' as const,
        }
      : {}),
    ...(localCredentialsUnreadable ? { agentNetLocalCredentialsUnreadable: localCredentialsUnreadable } : {}),
    available: facts.authenticated && facts.secureStorage,
    mode: relay ? 'self-hosted' : 'official',
    relay: relay && origin
      ? { name: relay.name, baseUrl: relay.baseUrl, role: relay.role, origin, relayId: relay.relayId, ...(shared ? { shared } : {}) }
      : null,
    accountRelays: runtime.accountRelays,
    ...(relay ? { connection: agentNet.active() ? 'agent-net' as const : 'device-link' as const } : {}),
    ...(runtime.tenants ? { tenants: runtime.tenants } : {}),
    issue: issue?.kind === 'device-removed' ? 'removed' : issue?.kind === 'auth-failed' ? 'unauthorized' : null,
    host: {
      enabled: config.host.enabled,
      running: runtime.hostRunning,
      error: runtime.hostError,
      port: config.host.port,
      listenAll: config.host.listenAll,
      externalUrl: config.host.externalUrl,
      suggestedUrls: facts.suggestedUrls,
    },
    deployments: config.deployments.map((deployment) => ({
      relayId: deployment.relayId,
      sshHostId: deployment.sshHostId,
      address: deployment.address,
      baseUrl: deployment.baseUrl,
      name: deployment.name,
      relayVersion: deployment.complete ? deployment.relayVersion : '',
      deployedAt: deployment.deployedAt,
      active: relay?.relayId === deployment.relayId,
      upgradeAvailable: Boolean(bundled && deployment.complete && bundled !== deployment.relayVersion),
      ...(deployment.complete && deployment.updateIncomplete ? { updateIncomplete: true } : {}),
    })),
    deployJob: runtime.deployJob,
    bundledRelayVersion: bundled,
    joinLink: joinLink
      ? { link: joinLink.link, expiresAt: new Date(joinLink.expiresAt).toISOString(), otherAccounts: joinLink.otherAccounts }
      : null,
    pendingRequests: runtime.pendingRequests,
    join: runtime.join,
  };
}
