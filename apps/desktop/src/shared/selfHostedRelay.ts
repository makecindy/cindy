import {
  parsePeerAppUpdateRequest,
  type AgentNetSwitchDisableBlock,
  type PeerAppUpdateRequest,
  type RelayJoinErrorCode,
} from '@cindy/device-link';
export type { PeerAppUpdateRequest };

export const SELF_HOSTED_RELAY_IPC = {
  COMMAND: 'self-hosted-relay:command',
  CHANGED: 'self-hosted-relay:changed',
} as const;

export const DEFAULT_RELAY_PORT = 47820;

export type SelfHostedRelayCommand =
  | { type: 'state' }
  | { type: 'set-agent-net'; enabled: boolean }
  | { type: 'set-agent-net-encryption'; enabled: boolean }
  | { type: 'reset-unreadable-agent-net-credentials' }
  | { type: 'peer-agent-net'; deviceId: string; request: PeerAgentNetRequest }
  | { type: 'peer-app-update'; deviceId: string; request: PeerAppUpdateRequest }
  | { type: 'self-app-update'; request: PeerAppUpdateRequest }
  | { type: 'enable-host'; port: number; listenAll: boolean; externalUrl: string | null }
  | { type: 'disable-host' }
  | { type: 'create-join-link'; fresh?: boolean }
  | { type: 'decide'; requestId: string; approve: boolean }
  | { type: 'join'; link: string }
  | { type: 'refresh-account-relays' }
  | { type: 'join-account-relay'; ownerDeviceId: string; relayId: string }
  | { type: 'revoke-tenant'; tenantId: string }
  | { type: 'cancel-join' }
  | { type: 'use-official' }
  | { type: 'deploy'; sshHostId: string; address: string; name: string; replaceExisting: boolean }
  | { type: 'claim-docker'; address: string; name: string; setupToken: string }
  | { type: 'upgrade-deployment'; relayId: string }
  | { type: 'uninstall-deployment'; relayId: string; removeData: boolean }
  | { type: 'forget-deployment'; relayId: string }
  | { type: 'use-deployment'; relayId: string }
  | { type: 'rename-deployment'; relayId: string; name: string }
  | { type: 'check-server'; sshHostId: string }
  | { type: 'dismiss-deploy-job' }
  | { type: 'deployment-status'; relayId: string };

export type RelayDeployStep =
  | 'connect'
  | 'check'
  | 'runtime'
  | 'upload'
  | 'configure'
  | 'certificate'
  | 'verify'
  | 'remove'
  | 'finish';

export const RELAY_DEPLOY_STEPS: readonly RelayDeployStep[] = [
  'check',
  'runtime',
  'upload',
  'configure',
  'certificate',
  'verify',
];

export const RELAY_UNINSTALL_STEPS: readonly RelayDeployStep[] = ['connect', 'remove'];

export type RelayDeployErrorCode =
  | 'SSH_FAILED'
  | 'SHELL_UNAVAILABLE'
  | 'NEEDS_ROOT'
  | 'UNSUPPORTED_SYSTEM'
  | 'PORT_BUSY'
  | 'PORT_BUSY_CONTAINER'
  | 'NGINX_FAILED'
  | 'DOWNLOAD_FAILED'
  | 'RELAY_MISMATCH'
  | 'CERTIFICATE_FAILED'
  | 'CA_UNREACHABLE'
  | 'NOT_REACHABLE'
  | 'AGENT_NET_START_FAILED'
  | 'AGENT_NET_VERIFY_FAILED'
  | 'SETUP_TOKEN_INVALID'
  | 'ALREADY_INITIALIZED'
  | 'RATE_LIMITED'
  | 'BUNDLE_MISSING'
  | 'DEPLOY_FAILED';

export type SelfHostedRelayErrorCode =
  | RelayJoinErrorCode
  | RelayDeployErrorCode
  | 'INVALID_LINK'
  | 'NOT_SIGNED_IN'
  | 'HOSTING'
  | 'SECURE_STORAGE_UNAVAILABLE'
  | 'PORT_IN_USE'
  | 'START_FAILED'
  | 'EXTERNAL_URL_REQUIRED'
  | 'PAIR_PROOF_INVALID'
  | 'NOT_OWNER'
  | 'BUSY'
  | 'INVALID_ADDRESS'
  | 'NO_DEPLOYMENT'
  | 'OWNER_UNAVAILABLE'
  | 'RELAY_UNAVAILABLE'
  | 'ACCOUNT_DIRECTORY_UNAVAILABLE'
  | 'SHARE_UNSUPPORTED';

export interface SelfHostedRelayPairRequestView {
  requestId: string;
  deviceName: string;
  platform: string | null;
  verifyCode: string;
  replacesExisting: boolean;
  verified: boolean;
  requestedAt?: string;
  accountName?: string;
}

export interface SelfHostedRelayTenantView {
  tenantId: string;
  accountName: string;
  devices: number;
  online: boolean;
  createdAt: string;
}

export type SelfHostedRelayJoinView =
  | { status: 'idle' }
  | { status: 'connecting'; accountRelayId?: string }
  | { status: 'waiting'; relayName: string; verifyCode: string; accountRelayId?: string }
  | { status: 'joined'; relayName: string }
  | { status: 'failed'; error: SelfHostedRelayErrorCode; accountRelayId?: string };

export interface SelfHostedRelayAccountRelayView {
  ownerDeviceId: string;
  ownerDeviceName: string;
  relayId: string;
  name: string;
  baseUrl: string;
  kind: 'server' | 'host' | 'shared';
  sharedBy?: string | null;
}

export type RelayDeployProgressMessage =
  | 'runtime-cached'
  | 'runtime-download'
  | 'runtime-fallback'
  | 'runtime-checksum'
  | 'runtime-extract'
  | 'nginx-prepare'
  | 'certificate-wait'
  | 'certificate-retry'
  | 'verify-retry'
  | 'nginx-rollback';

export interface RelayDeployLogEntry {
  at: number;
  step: RelayDeployStep;
  message?: RelayDeployProgressMessage;
}

export interface SelfHostedRelayDeployJobView {
  action: 'deploy' | 'upgrade' | 'uninstall';
  step: RelayDeployStep;
  status: 'running' | 'failed' | 'done';
  error?: SelfHostedRelayErrorCode;
  detail?: string;
  startedAt?: number;
  finishedAt?: number;
  logs?: RelayDeployLogEntry[];
  steps?: RelayDeployStep[];
  target?: { sshHostId: string; address: string; name: string; baseUrl: string };
  relayId?: string;
  serverChanged?: boolean;
}

export type SelfHostedRelayServerCheck =
  | {
      sshHostId: string;
      ok: true;
      system: string;
      plan: 'direct' | 'nginx';
      existing: 'none' | 'mine' | 'other';
    }
  | { sshHostId: string; ok: false; error: SelfHostedRelayErrorCode; detail?: string };

export interface SelfHostedRelayDeploymentView {
  relayId: string;
  sshHostId: string;
  kind?: 'ssh' | 'docker';
  address: string;
  baseUrl: string;
  name: string;
  relayVersion: string;
  deployedAt: string;
  active: boolean;
  upgradeAvailable: boolean;
}

export interface SelfHostedRelayState {
  agentNetEnabled?: boolean;
  agentNetOnlyEncrypted?: boolean;
  agentNetChangedBy?: { deviceId: string; deviceName: string; at: number; enabled: boolean } | null;
  agentNetRemoved?: boolean;
  agentNetIdentityRefused?: boolean;
  agentNetIdentityRefusedReason?: 'reenrollment-approval' | 'identity-unreadable' | 'refused';
  agentNetLocalCredentialsUnreadable?: { identity: boolean; sharingVault: boolean } | null;
  available: boolean;
  mode: 'official' | 'self-hosted';
  relay: {
    name: string;
    baseUrl: string;
    role: 'owner' | 'member';
    origin: 'host' | 'server' | 'join';
    relayId?: string;
    shared?: { ownerName: string | null };
  } | null;
  accountRelays?: SelfHostedRelayAccountRelayView[];
  connection?: 'agent-net' | 'device-link';
  tenants?: SelfHostedRelayTenantView[];
  issue: 'removed' | 'unauthorized' | null;
  host: {
    enabled: boolean;
    running: boolean;
    error: SelfHostedRelayErrorCode | null;
    port: number;
    listenAll: boolean;
    externalUrl: string | null;
    suggestedUrls: string[];
  };
  deployments: SelfHostedRelayDeploymentView[];
  deployJob: SelfHostedRelayDeployJobView | null;
  dockerClaiming?: boolean;
  bundledRelayVersion: string | null;
  joinLink: { link: string; expiresAt: string; otherAccounts?: boolean } | null;
  pendingRequests: SelfHostedRelayPairRequestView[];
  join: SelfHostedRelayJoinView;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const SSH_HOST_ID_PATTERN = /^[A-Za-z0-9._@:-]{1,128}$/;
const RELAY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const RELAY_NAME_MAX_LENGTH = 64;

function relayIdOf(raw: Record<string, unknown>): string | null {
  return typeof raw.relayId === 'string' && RELAY_ID_PATTERN.test(raw.relayId) ? raw.relayId : null;
}

export function normalizeRelayName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && name.length <= RELAY_NAME_MAX_LENGTH ? name : null;
}

export function normalizeRelayAddress(value: string): string | null {
  const trimmed = value.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!trimmed || trimmed.length > 253) return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed)) {
    return trimmed.split('.').every((part) => Number(part) <= 255) ? trimmed : null;
  }
  if (trimmed.includes(':')) return /^[0-9a-f:]+$/.test(trimmed) && trimmed.split(':').length <= 8 ? trimmed : null;
  return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(trimmed) ? trimmed : null;
}

export function relayBaseUrlForAddress(address: string): string {
  return address.includes(':') ? `https://[${address}]` : `https://${address}`;
}

export function normalizeDockerRelayAddress(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || /^http:\/\//i.test(trimmed)) return null;
  const withoutScheme = trimmed.replace(/^https:\/\//i, '').replace(/\/+$/, '');
  return normalizeRelayAddress(withoutScheme);
}

export const DOCKER_SETUP_TOKEN_MIN_LENGTH = 16;
export const DOCKER_SETUP_TOKEN_MAX_LENGTH = 256;

export function buildDockerComposeSnippet(publicUrl: string, setupToken: string | null): string {
  const tokenLine = setupToken
    ? `      SETUP_TOKEN: ${JSON.stringify(setupToken).replace(/\$/g, '$$$$')}`
    : '      SETUP_TOKEN: "${SETUP_TOKEN:?set a random SETUP_TOKEN (>= 16 chars)}"';
  return `services:
  cindy-relay:
    image: ghcr.io/makecindy/cindy-relay:latest
    restart: unless-stopped
    environment:
      PUBLIC_URL: ${publicUrl}
${tokenLine}
      TRUSTED_PROXIES: "127.0.0.0/8,::1,172.16.0.0/12,192.168.0.0/16,10.0.0.0/8"
      UDP_PORT: "13479"
    volumes:
      - cindy-relay-data:/var/lib/cindy-relay
    ports:
      - "127.0.0.1:18080:8080"
      - "13479:13479/udp"

volumes:
  cindy-relay-data:`;
}
function parsePeerAgentNetRequest(raw: unknown): PeerAgentNetRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.action === 'status') return { action: 'status' };
  const switchId = typeof r.switchId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(r.switchId) ? r.switchId : null;
  if (!switchId) return null;
  if (r.action === 'set' && typeof r.enabled === 'boolean') return { action: 'set', enabled: r.enabled, switchId };
  if (r.action === 'confirm') return { action: 'confirm', switchId };
  return null;
}

export function parseSelfHostedRelayCommand(raw: unknown): SelfHostedRelayCommand | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null;
  switch (raw.type) {
    case 'set-agent-net':
    case 'set-agent-net-encryption':
      return typeof raw.enabled === 'boolean' ? { type: raw.type, enabled: raw.enabled } : null;
    case 'create-join-link':
      if (raw.fresh !== undefined && typeof raw.fresh !== 'boolean') return null;
      return { type: 'create-join-link', fresh: raw.fresh === true };
    case 'state':
    case 'reset-unreadable-agent-net-credentials':
    case 'disable-host':
    case 'cancel-join':
    case 'use-official':
    case 'dismiss-deploy-job':
    case 'refresh-account-relays':
      return { type: raw.type };
    case 'peer-agent-net': {
      const deviceId = typeof raw.deviceId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(raw.deviceId) ? raw.deviceId : null;
      const request = parsePeerAgentNetRequest(raw.request);
      return deviceId && request ? { type: 'peer-agent-net', deviceId, request } : null;
    }
    case 'peer-app-update': {
      const deviceId = typeof raw.deviceId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(raw.deviceId) ? raw.deviceId : null;
      const request = parsePeerAppUpdateRequest(raw.request);
      return deviceId && request ? { type: 'peer-app-update', deviceId, request } : null;
    }
    case 'self-app-update': {
      const request = parsePeerAppUpdateRequest(raw.request);
      return request ? { type: 'self-app-update', request } : null;
    }
    case 'join-account-relay': {
      const relayId = relayIdOf(raw);
      const ownerDeviceId = typeof raw.ownerDeviceId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(raw.ownerDeviceId) ? raw.ownerDeviceId : null;
      return relayId && ownerDeviceId ? { type: 'join-account-relay', ownerDeviceId, relayId } : null;
    }
    case 'revoke-tenant': {
      const tenantId = typeof raw.tenantId === 'string' && RELAY_ID_PATTERN.test(raw.tenantId) ? raw.tenantId : null;
      return tenantId ? { type: 'revoke-tenant', tenantId } : null;
    }
    case 'upgrade-deployment':
    case 'forget-deployment':
    case 'use-deployment':
    case 'deployment-status': {
      const relayId = relayIdOf(raw);
      return relayId ? { type: raw.type, relayId } : null;
    }
    case 'rename-deployment': {
      const relayId = relayIdOf(raw);
      const name = normalizeRelayName(raw.name);
      return relayId && name ? { type: 'rename-deployment', relayId, name } : null;
    }
    case 'check-server':
      if (typeof raw.sshHostId !== 'string' || !SSH_HOST_ID_PATTERN.test(raw.sshHostId)) return null;
      return { type: 'check-server', sshHostId: raw.sshHostId };
    case 'enable-host': {
      const port = raw.port;
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) return null;
      if (typeof raw.listenAll !== 'boolean') return null;
      const externalUrl = raw.externalUrl;
      if (externalUrl !== null && (typeof externalUrl !== 'string' || externalUrl.length > 512)) return null;
      return { type: 'enable-host', port, listenAll: raw.listenAll, externalUrl: externalUrl?.trim() || null };
    }
    case 'decide':
      if (typeof raw.requestId !== 'string' || !/^(?:tenant:|v2:)?[0-9a-f-]{36}$/.test(raw.requestId)) return null;
      if (typeof raw.approve !== 'boolean') return null;
      return { type: 'decide', requestId: raw.requestId, approve: raw.approve };
    case 'join':
      if (typeof raw.link !== 'string' || raw.link.length > 2048) return null;
      return { type: 'join', link: raw.link };
    case 'deploy': {
      if (typeof raw.sshHostId !== 'string' || !SSH_HOST_ID_PATTERN.test(raw.sshHostId)) return null;
      if (typeof raw.address !== 'string' || typeof raw.replaceExisting !== 'boolean') return null;
      const address = normalizeRelayAddress(raw.address);
      const name = normalizeRelayName(raw.name);
      if (!address || !name) return null;
      return { type: 'deploy', sshHostId: raw.sshHostId, address, name, replaceExisting: raw.replaceExisting };
    }
    case 'claim-docker': {
      if (typeof raw.address !== 'string' || typeof raw.setupToken !== 'string') return null;
      const address = normalizeDockerRelayAddress(raw.address);
      const name = normalizeRelayName(raw.name);
      const setupToken = raw.setupToken.trim();
      if (!address || !name || setupToken.length < DOCKER_SETUP_TOKEN_MIN_LENGTH || setupToken.length > DOCKER_SETUP_TOKEN_MAX_LENGTH) {
        return null;
      }
      return { type: 'claim-docker', address, name, setupToken };
    }
    case 'uninstall-deployment': {
      const relayId = relayIdOf(raw);
      if (!relayId || typeof raw.removeData !== 'boolean') return null;
      return { type: 'uninstall-deployment', relayId, removeData: raw.removeData };
    }
    default:
      return null;
  }
}

export type PeerAgentNetRequest =
  | { action: 'status' }
  | { action: 'set'; enabled: boolean; switchId: string }
  | { action: 'confirm'; switchId: string };

export type PeerAgentNetReply = { ok: true; result: unknown; controllerBlock?: AgentNetSwitchDisableBlock | null } | { ok: false; code: string; message: string };

export type PeerAppUpdateReply = { ok: true; result: unknown } | { ok: false; code: string; message: string };

export type AgentNetCredentialResetOutcome = 'rejoined' | 'requires-approval' | 'reconnecting';

export interface SelfHostedRelayCommandResult {
  state: SelfHostedRelayState;
  error?: SelfHostedRelayErrorCode;
  peer?: PeerAgentNetReply;
  peerUpdate?: PeerAppUpdateReply;
  check?: SelfHostedRelayServerCheck;
  deploymentStatus?: SelfHostedRelayDeploymentStatus;
  rejoin?: AgentNetSwitchRejoin;
  credentialReset?: AgentNetCredentialResetOutcome;
}

export type AgentNetSwitchRejoin = 'rejoined' | 'agent-net-unavailable' | 'unsupported' | 'failed';

export interface SelfHostedRelayDeploymentStatus {
  online: boolean;
  devices?: number;
  onlineDevices?: number;
  certificateExpiresAt?: string | null;
  agentNet?: boolean;
  tenants?: boolean;
}

export interface SelfHostedRelayApi {
  command(command: SelfHostedRelayCommand): Promise<SelfHostedRelayCommandResult>;
  onChanged(cb: (state: SelfHostedRelayState) => void): () => void;
}
