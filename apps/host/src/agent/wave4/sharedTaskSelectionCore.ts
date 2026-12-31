import fs from 'node:fs';
import WebSocket from 'ws';
import { verifyCertificate } from '@cindy/agent-net-relay';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
} from '../../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import {
  validSharingRoute,
  type SharingVaultCodec,
} from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import {
  activeSelfHostedRelay,
  isAgentNetOnlyRelay,
} from '../../../../desktop/src/main/device-link/selfHostedRelayRouting.js';
import {
  createDeviceLinkSettingsStore,
  type DeviceLinkSettings,
} from '../../../../desktop/src/main/device-link/settings-store.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import { hostPackageRegion } from '../../auth/region-policy.js';
import { createHostWebSocketAgent, hostOutbound } from '../../outbound.mjs';
import { readHostDeviceName } from '../../platform/machine-status.js';
import type { createHostServerApi } from '../../server-api.js';
import type { SharedTaskNetworkPorts } from '../shared-task-network.js';

const RELAY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_RELAY_FILE_BYTES = 1_048_576;

export interface SharedTaskEncryptedMemberPort {
  active(): boolean;
  current(): AgentNetClient | null;
  resolve(guard: () => void): Promise<AgentNetClient>;
  supportsPrivateSharing?(base: string, rootPublicKey: string): boolean;
}

export interface SharedTaskSettingsReader {
  readDeviceLinkSettings: ReturnType<typeof createDeviceLinkSettingsStore>['readDeviceLinkSettings'];
  inspectDeviceLinkSettings?: ReturnType<typeof createDeviceLinkSettingsStore>['inspectDeviceLinkSettings'];
}

export interface SharedTaskSelectionTransport {
  settings?: SharedTaskSettingsReader;
  deviceId(): string | null;
  encryptedMember?: SharedTaskEncryptedMemberPort;
}

export interface SharedTaskNetworkFactoryPorts {
  profileDir: string;
  current(): boolean;
  account(): { authenticated: boolean; realm: string | null };
  accountUser(): { id?: string | null; name?: string | null; email?: string | null } | null;
  runtimeOwner(): string | null;
  deviceId(): string | null;
  hasExplicitDeviceId(): boolean;
  endpointDir(): string | undefined;
  transport(): SharedTaskSelectionTransport | null;
  credentials(authorize: () => void): Pick<SharingVaultCodec, 'decrypt'> | null;
  serverApi: ReturnType<typeof createHostServerApi>;
}

type RelayPolicy =
  | { status: 'official' }
  | { status: 'unreadable' }
  | {
      status: 'self-hosted';
      relayId: string;
      baseUrl: string;
      ownerPublicKey: string;
      origin: string;
      agentNetOnly: boolean;
    };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function readRegularUtf8File(filePath: string): { status: 'missing' } | { status: 'unreadable' } | { status: 'ok'; content: string } {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  } catch {
    return { status: 'unreadable' };
  }
  if (!stat) return { status: 'missing' };
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_RELAY_FILE_BYTES) {
    return { status: 'unreadable' };
  }
  try {
    return { status: 'ok', content: fs.readFileSync(filePath, 'utf8') };
  } catch {
    return { status: 'unreadable' };
  }
}

function readDiskSelfHostedRelayPolicy(
  profileDir: string,
  ownerId: string,
  current: () => boolean,
  credentials: (authorize: () => void) => Pick<SharingVaultCodec, 'decrypt'> | null,
): RelayPolicy {
  const configPath = ownerScopedPath(profileDir, ownerId, 'device-link-relay', 'config.json');
  const configFile = readRegularUtf8File(configPath);
  if (configFile.status === 'missing') return { status: 'official' };
  if (configFile.status === 'unreadable') return { status: 'unreadable' };
  let parsedConfig: unknown;
  try {
    parsedConfig = JSON.parse(configFile.content);
  } catch {
    return { status: 'unreadable' };
  }
  if (!parsedConfig || typeof parsedConfig !== 'object' || Array.isArray(parsedConfig)) {
    return { status: 'unreadable' };
  }
  const config = parsedConfig as Record<string, unknown>;
  if (config.version !== 2) return { status: 'official' };
  if (config.active === null || config.active === undefined) return { status: 'official' };
  if (typeof config.active !== 'object' || Array.isArray(config.active)) {
    return { status: 'unreadable' };
  }
  const active = config.active as Record<string, unknown>;
  if (
    !isNonEmptyString(active.relayId) ||
    !RELAY_ID_PATTERN.test(active.relayId) ||
    !isNonEmptyString(active.baseUrl) ||
    !isNonEmptyString(active.ownerPublicKey) ||
    !isNonEmptyString(active.deviceId) ||
    (active.role !== 'owner' && active.role !== 'member') ||
    (active.origin !== 'host' && active.origin !== 'server' && active.origin !== 'join')
  ) {
    return { status: 'unreadable' };
  }
  const secretsPath = ownerScopedPath(profileDir, ownerId, 'device-link-relay', 'secrets', `${active.relayId}.enc`);
  const secretsFile = readRegularUtf8File(secretsPath);
  if (secretsFile.status !== 'ok') return { status: 'unreadable' };
  const codec = credentials(() => {
    if (!current()) throwIpcError('PRECONDITION_FAILED', 'Shared task credentials retired');
  });
  if (!codec) return { status: 'unreadable' };
  try {
    const decrypted = JSON.parse(codec.decrypt(secretsFile.content)) as Record<string, unknown> | null;
    if (!decrypted || typeof decrypted !== 'object' || Array.isArray(decrypted)) {
      return { status: 'unreadable' };
    }
    if (typeof decrypted.credential !== 'string' || !isNonEmptyString(decrypted.seed)) {
      return { status: 'unreadable' };
    }
    const agentNetOnly = decrypted.credential === '';
    if (agentNetOnly && !decrypted.agentNet) {
      return { status: 'unreadable' };
    }
    return {
      status: 'self-hosted',
      relayId: active.relayId,
      baseUrl: active.baseUrl,
      ownerPublicKey: active.ownerPublicKey,
      origin: active.origin,
      agentNetOnly,
    };
  } catch {
    return { status: 'unreadable' };
  }
}

export function ownsPrivateSharingRelay(
  profileDir: string,
  ownerId: string,
  route: Readonly<Pick<AgentNetSharingRoute, 'networkId' | 'rootPublicKey'>>,
  credentials: () => Pick<SharingVaultCodec, 'decrypt'> | null,
): boolean {
  if (!route.networkId.startsWith('private:')) return false;
  const relayId = route.networkId.slice('private:'.length);
  if (!RELAY_ID_PATTERN.test(relayId)) return false;
  const secretsFile = readRegularUtf8File(ownerScopedPath(profileDir, ownerId, 'device-link-relay', 'secrets', `${relayId}.enc`));
  if (secretsFile.status !== 'ok') return false;
  const codec = credentials();
  if (!codec) return false;
  try {
    const agentNet = (JSON.parse(codec.decrypt(secretsFile.content)) as { agentNet?: {
      rootPublicKey?: unknown; certificate?: { networkId?: unknown; subject?: unknown } } } | null)?.agentNet;
    return agentNet?.rootPublicKey === route.rootPublicKey
      && agentNet.certificate?.networkId === route.networkId
      && agentNet.certificate.subject === ownerId;
  } catch {
    return false;
  }
}

function resolveRelayPolicy(
  profileDir: string,
  ownerId: string | null,
  current: () => boolean,
  credentials: (authorize: () => void) => Pick<SharingVaultCodec, 'decrypt'> | null,
): RelayPolicy {
  const routed = activeSelfHostedRelay();
  if (routed && (!routed.scopeKey || routed.scopeKey === activeOwnerScopeKey())) {
    return {
      status: 'self-hosted',
      relayId: routed.relayId,
      baseUrl: routed.baseUrl,
      ownerPublicKey: routed.ownerPublicKey,
      origin: 'routed',
      agentNetOnly: isAgentNetOnlyRelay(routed),
    };
  }
  if (!ownerId) return { status: 'official' };
  return readDiskSelfHostedRelayPolicy(profileDir, ownerId, current, credentials);
}

export function createHostSharedTaskNetworkPorts(ports: SharedTaskNetworkFactoryPorts): SharedTaskNetworkPorts {
  const fallbackSettings = createDeviceLinkSettingsStore({
    getUserDataDir: () => ports.profileDir,
    preserveUnreadable: true,
    withAvailabilityPolicyMutation: async (_scope, run) => run(),
  });

  function readPolicySettings(liveTransport: SharedTaskSelectionTransport | null): {
    unreadable: boolean;
    agentNetEnabled: boolean;
    agentNetOnlyEncrypted: boolean;
  } {
    const diskInspection = fallbackSettings.inspectDeviceLinkSettings();
    if (diskInspection.status !== 'ready') {
      return { unreadable: true, agentNetEnabled: true, agentNetOnlyEncrypted: true };
    }
    let settings: Pick<DeviceLinkSettings, 'agentNetEnabled' | 'agentNetOnlyEncrypted'>;
    if (liveTransport?.settings) {
      if (typeof liveTransport.settings.inspectDeviceLinkSettings === 'function') {
        const transportInspection = liveTransport.settings.inspectDeviceLinkSettings();
        if (transportInspection.status !== 'ready') {
          return { unreadable: true, agentNetEnabled: true, agentNetOnlyEncrypted: true };
        }
        settings = transportInspection.value;
      } else {
        settings = liveTransport.settings.readDeviceLinkSettings(true);
      }
    } else {
      settings = diskInspection.value;
    }
    return {
      unreadable: false,
      agentNetEnabled: settings.agentNetEnabled === true,
      agentNetOnlyEncrypted: settings.agentNetOnlyEncrypted === true,
    };
  }

  return {
    selection() {
      const account = ports.account();
      const accountUser = ports.accountUser();
      const runtimeOwner = ports.runtimeOwner();
      const activeRealm: 'cn' | 'global' = account.realm === 'cn' || account.realm === 'global'
        ? account.realm
        : hostPackageRegion();
      const app: 'cindy' | 'cindycn' = activeRealm === 'cn' ? 'cindycn' : 'cindy';

      let serverRoot = '';
      let authApiBaseUrl = '';
      let officialAgentNetBase: string | null = null;
      let endpointsOk = false;
      try {
        const endpoints = readAuthEndpoints(activeRealm, ports.endpointDir());
        serverRoot = endpoints.deviceLinkApiBaseUrl ?? '';
        authApiBaseUrl = endpoints.authApiBaseUrl ?? '';
        officialAgentNetBase = endpoints.agentNetApiBaseUrl ?? null;
        endpointsOk = Boolean(serverRoot && authApiBaseUrl);
      } catch {
        endpointsOk = false;
      }

      const boundaryPending = isAppSessionBoundaryPending();
      const appSession = getActiveAppSession();
      const live = ports.current() && account.authenticated && !boundaryPending;
      const liveTransport = live ? ports.transport() : null;
      const accountUserId = accountUser?.id ?? null;
      const ownerCandidate = accountUserId ?? runtimeOwner ?? null;
      const ownerConsistent = Boolean(ownerCandidate)
        && (!accountUserId || !runtimeOwner || accountUserId === runtimeOwner)
        && (!appSession.dataOwnerId || appSession.dataOwnerId === ownerCandidate);
      const activeDeviceId = live
        ? (ports.hasExplicitDeviceId() ? ports.deviceId() : (liveTransport?.deviceId() ?? null))
        : null;
      const subject = live && ownerConsistent && activeDeviceId ? ownerCandidate : null;

      const policySettings = readPolicySettings(liveTransport);
      const relayPolicy = resolveRelayPolicy(ports.profileDir, subject, ports.current, ports.credentials);
      const policyUnavailable = !subject || !endpointsOk || policySettings.unreadable || relayPolicy.status === 'unreadable';
      const onlyEncryptedByUser = policySettings.agentNetEnabled && policySettings.agentNetOnlyEncrypted;
      const relayRequiresEncryption = relayPolicy.status === 'self-hosted' && relayPolicy.agentNetOnly;
      const requiresEncryption = onlyEncryptedByUser || relayRequiresEncryption;
      const encryptedAllowed = !policyUnavailable && (policySettings.agentNetEnabled || relayRequiresEncryption);

      let service: AgentNetSharingRoute | null = null;
      if (encryptedAllowed && liveTransport?.encryptedMember?.active()) {
        const memberClient = liveTransport.encryptedMember.current();
        if (
          memberClient &&
          !memberClient.delegation &&
          memberClient.certificate.subject === subject &&
          memberClient.certificate.deviceId === activeDeviceId &&
          memberClient.identity.deviceId === activeDeviceId &&
          memberClient.certificate.expiresAt > Date.now() &&
          verifyCertificate(memberClient.rootPublicKey, memberClient.certificate)
        ) {
          const isPrivate = memberClient.certificate.networkId.startsWith('private:');
          const relayMatches = relayPolicy.status === 'self-hosted'
            ? isPrivate && memberClient.certificate.networkId === `private:${relayPolicy.relayId}`
            : !isPrivate && (!officialAgentNetBase || memberClient.base === officialAgentNetBase);
          if (relayMatches) {
            const privateV3 = isPrivate
              && liveTransport.encryptedMember.supportsPrivateSharing?.(memberClient.base, memberClient.rootPublicKey) === true;
            const candidate: AgentNetSharingRoute = {
              v: privateV3 ? 3 : 2,
              kind: 'shared-task',
              resourceId: 'pending-resource',
              server: memberClient.base,
              networkId: memberClient.certificate.networkId,
              rootPublicKey: memberClient.rootPublicKey,
              hostDeviceId: activeDeviceId!,
              region: activeRealm,
            };
            if (validSharingRoute(candidate, () => true)) {
              service = candidate;
            }
          }
        }
      }

      const encryptedActive = service !== null;
      const allowLegacy = !policyUnavailable && !requiresEncryption;
      const selectionKey = JSON.stringify([
        appSession.generation,
        activeDeviceId,
        officialAgentNetBase,
        policySettings.unreadable
          ? 'unreadable'
          : [policySettings.agentNetEnabled, policySettings.agentNetOnlyEncrypted],
        relayPolicy.status === 'self-hosted'
          ? [relayPolicy.relayId, relayPolicy.baseUrl, relayPolicy.ownerPublicKey, relayPolicy.origin, relayPolicy.agentNetOnly]
          : relayPolicy.status,
      ]);

      return {
        subject,
        realm: activeRealm,
        app,
        serverRoot,
        authApiBaseUrl,
        encryptedActive,
        allowLegacy,
        service,
        selectionKey,
      };
    },
    displayName() {
      const user = ports.accountUser();
      return user?.name ?? user?.email ?? readHostDeviceName() ?? null;
    },
    async member(route, guard) {
      guard();
      if (!ports.current() || !ports.account().authenticated || isAppSessionBoundaryPending()) {
        throwIpcError('PRECONDITION_FAILED', 'Shared task account unavailable');
      }
      const memberPort = ports.transport()?.encryptedMember;
      if (!memberPort?.active()) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Encrypted sharing member client unavailable');
      }
      const resolved = await memberPort.resolve(guard);
      guard();
      if (
        resolved.delegation ||
        resolved.base !== route.server ||
        resolved.rootPublicKey !== route.rootPublicKey ||
        resolved.certificate.networkId !== route.networkId
      ) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Encrypted sharing member client mismatch');
      }
      return resolved;
    },
    ownsPrivateRelay(route, subject, guard) {
      guard();
      return ownsPrivateSharingRelay(ports.profileDir, subject, route, () => ports.credentials(guard));
    },
    serverApi: ports.serverApi,
    outboundFetch: (input, init, beforeDispatch) => hostOutbound.outboundFetch(input, init, beforeDispatch),
    openSocket: async (url, options, guard) => {
      guard();
      const agent = await createHostWebSocketAgent(url);
      guard();
      return new WebSocket(url, { headers: options?.headers, agent } as WebSocket.ClientOptions) as never;
    },
  };
}
