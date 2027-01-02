import { dispatchRelayCommand, runRelayCommand, createRelayActions, type RelayOperations, type RelayResult } from './relayCommandExecutorCore.js';
import { currentDeviceOperation, withoutDeviceOperation } from '../commands/remoteTaskCommandsCore.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { app, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import {
  acceptRelayDeviceCert,
  buildRelayJoinLink,
  createRelayJoinIdentity,
  createRelayPairSecret,
  createRelaySigningKey,
  fetchRelayInfo,
  isRelayLinkForOtherAccount,
  issueRelayDeviceCert,
  parseRelayAccountJoinBoard,
  parseRelayAccountOffers,
  parseRelayJoinLink,
  RELAY_ACCOUNT_ACK_WAIT_MS,
  RELAY_ACCOUNT_INVITE_WAIT_MS,
  RELAY_ACCOUNT_JOIN_TTL_MS,
  RELAY_JOIN_PREFERENCE,
  RELAY_OFFERS_PREFERENCE,
  relayAccountTag,
  relayPairingVerifyCode,
  relayPublicKeyOf,
  RelayJoinError,
  serializeRelayAccountJoinBoard,
  submitRelayPairRequest,
  verifyRelayPairProof,
  waitForRelayApproval,
  withRelayAccountOffer,
  type RelayAccountJoinBoard,
  type RelayAccountJoinInvite,
  type RelayAccountOffer,
  type RelayFetch,
  type RelayJoinLink,
  type RelaySigningKey,
} from '@cindy/device-link';
import { nodeRelayAuthCrypto as crypto } from '@cindy/device-link/node-relay-crypto';
import {
  createDeviceCredential,
  hashSecret,
  initializeRelay,
  startRelayServer,
  type RelayServerHandle,
} from '@cindy/device-link-relay';
import * as authManager from '../authManager.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { createLogger } from '../logger.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  parseSelfHostedRelayCommand,
  RELAY_DEPLOY_STEPS,
  RELAY_UNINSTALL_STEPS,
  relayBaseUrlForAddress,
  SELF_HOSTED_RELAY_IPC,
  type SelfHostedRelayAccountRelayView,
  type SelfHostedRelayCommand,
  type SelfHostedRelayDeployJobView,
  type SelfHostedRelayErrorCode,
  type SelfHostedRelayJoinView,
  type SelfHostedRelayPairRequestView,
  type SelfHostedRelayDeploymentStatus,
  type SelfHostedRelayServerCheck,
  type SelfHostedRelayState,
  type SelfHostedRelayTenantView,
  type RelayDeployProgressMessage,
  type PeerAgentNetReply,
  type PeerAgentNetRequest,
  type PeerAppUpdateReply,
  type PeerAppUpdateRequest,
  type RelayDeployStep,
  type AgentNetCredentialResetOutcome,
  type AgentNetSwitchRejoin,
} from '../../shared/selfHostedRelay.js';
import { deviceName } from './deviceName.js';
import { readAccountPreference, updateAccountPreference } from './relayAccountPreferences.js';
import {
  finishRelayOfferRead,
  handleRelayOfferFailure,
  RelayOperationExpired,
  rethrowExpiredRelayOperation,
} from './relayAccountPreferencesCore.js';
import {
  broadcast,
  getDeviceLinkConnectionIssue,
  getDeviceLinkPeerLinks,
  rejoinThisDevice,
  remoteBackgroundInvoke,
  restartDeviceLinkForRelayChange,
  setKeepAwakeEnabled,
} from './index.js';
import { AGENT_NET_SWITCH_CHANNEL, normalizeAgentNetReportedName, PEER_APP_UPDATE_CHANNEL } from '@cindy/device-link';
import { createAgentNetRemoteSwitch, type AgentNetRemoteSwitch } from './agentNetRemoteSwitch.js';
import { isAgentNetOnlyRelay } from './selfHostedRelayRouting.js';
import { projectSelfHostedRelayState } from './selfHostedRelayStateCore.js';
import { createRelayHostRunner, RELAY_HOST_LOCK_FILE } from './selfHostedRelayHostRunnerCore.js';
import {
  createDesktopRelayHandover,
  watchRelayHandoverReturn,
  RELAY_HANDOVER_FILE,
  RelayHandoverError,
  type DesktopRelayHandoverStatus,
  type DesktopRelayResumeResult,
  type RelayHandoverProof,
} from './selfHostedRelayHandoverCore.js';
import type { RelayHostFacts } from './selfHostedRelayHostRouteCore.js';
import { createSqliteExclusiveFileLock } from './ownership.js';
import type { AgentNetSwitchDisableBlock } from '@cindy/device-link';
import { getDeviceLinkInvokeContext } from './invoke-context.js';
import { providerShareLinkApp } from './providerShareApi.js';
import {
  agentNetSharingVaultUnreadable,
  backupUnreadableAgentNetSharingVaults,
  forgetAgentNetSharingRelay,
  onAgentNetSharingVaultUnreadableChange,
} from './agentNetSharing.js';
import { backupUnreadableOfficialAgentNetIdentity } from './agentNetOfficial.js';
import {
  activeRelayOrigin,
  activeSelfHostedRelay,
  deleteRelaySecrets,
  installSelfHostedRelayRouting,
  readRelayConfig,
  readHostNotificationBridgeConfig,
  readRelaySecrets,
  relayDataPath,
  secureStorageAvailable,
  writeRelayConfig,
  writeRelaySecrets,
  type RelayConfig,
  type RelayDeployment,
  type RelaySecrets,
} from './selfHostedRelayConfig.js';
import {
  bundledRelayVersion,
  checkRelayServer,
  deployRelayToServer,
  RelayDeployError,
  uninstallRelayFromServer,
} from './selfHostedRelayDeploy.js';
import { refreshRelayCertificatesSoon } from './selfHostedRelayFrameAuth.js';
import { createJoinRequest, startAgentNetRelay, tenantVerifyCode, verifyJoinPairingProof, verifyTenantPairingProof, type JoinRequest, type TenantJoinRequest } from '@cindy/agent-net-relay';
import { createNotificationBridge } from '@cindy/agent-net-relay/notification-bridge';
import { createAgentNetSharingAuth, type SharingAuthConfig } from '@cindy/agent-net-relay/sharing-auth';
import { getClientEndpoint, getClientEndpointForRealm, loadClientEndpointsForRealm } from '../clientEndpointsService.js';
import { hostJoinBaseUrl, suggestedRelayUrls as suggestedUrls } from './selfHostedRelayAddress.js';
import { AgentNetClientError, submitJoin, pollJoin, submitTenantJoin, pollTenantJoin, type AgentNetClient } from '@cindy/agent-net-relay/client';
import { startRelayGateway } from '@cindy/agent-net';
import {
  agentNetClientForRelay,
  agentNetIdentityRefusalReason,
  agentNetIdentityRefused,
  agentNetIdentityUnreadable,
  agentNetReenrollmentApprovalRequired,
  approveAgentNetMember,
  clearAgentNetLocalIdentityRefusal,
  createAgentNetTenantRequest,
  isAgentNetActive,
  ensureOwnerAgentNetBootstrap,
  memberAgentNetIdentity,
  memberAgentNetSecrets,
  noteAgentNetIdentityRefused,
  noteAgentNetReenrollmentApprovalRequired,
  officialAgentNetRemoved,
  onAgentNetIdentityRefusedChange,
  onAgentNetRemoved,
  rejoinOfficialAgentNet,
} from './agentNetRuntime.js';
import { readDeviceLinkSettings, updateDeviceLinkSetting, type DeviceLinkSettings } from './settings-store.desktop.js';
import {
  activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated, onAppSessionStable,
} from '../appSessionState.js';

async function sharingAuthConfig(): Promise<SharingAuthConfig> {
  const key = activeOwnerScopeKey(), region = authManager.getActiveAuthRealm(), issuer = getClientEndpoint('authApiBaseUrl');
  const other = region === 'cn' ? 'global' : 'cn';
  const result: SharingAuthConfig = { issuer, region, fetch: outboundFetch };
  try {
    await loadClientEndpointsForRealm(other);
    const peer = getClientEndpointForRealm(other, 'authApiBaseUrl');
    if (peer && peer !== issuer) result.peers = [{ issuer: peer, region: other }];
  } catch { log.warn('peer-region sharing issuer discovery unavailable'); }
  if (key !== activeOwnerScopeKey() || isAppSessionBoundaryPending() || authManager.getActiveAuthRealm() !== region) throw new Error('AGENT_NET_OWNER_CHANGED');
  return result;
}

const log = createLogger('self-hosted-relay');

const PENDING_POLL_MS = 2_000;
const JOIN_LINK_TTL_MS = 5 * 60 * 1000;
const JOIN_LINK_REUSE_MIN_MS = 60 * 1000;

const relayFetch: RelayFetch = (url, init) => fetch(url, init);

let host: RelayServerHandle | null = null;
let hostKey: string | null = null;
let hostError: SelfHostedRelayErrorCode | null = null;
let hostStarting: Promise<void> | null = null;
let hostRunnerEpoch = 0;
let localRelaySaveEpoch = 0;
let hostHandoverOwner: string | null = null;
let stopReturnWatch: (() => void) | null = null;
let pendingReturn: string | null = null;
export interface SelfHostedRelayHostRouteHooks {
  command(raw: unknown, event: IpcMainInvokeEvent, local: () => Promise<RelayResult>): Promise<RelayResult>;
  view(): RelayHostFacts | null;
  reclaim(): Promise<void>;
}
let hostRoute: SelfHostedRelayHostRouteHooks | null = null;
type RelayLife = { open: boolean };
let relayLife: RelayLife | null = null;
function relayAlive(life: RelayLife | null): life is RelayLife {
  return !!life && life.open && life === relayLife;
}
const hostRunner = createRelayHostRunner<RelayServerHandle>({
  lock() {
    const file = relayDataPath(RELAY_HOST_LOCK_FILE);
    fs.mkdirSync(relayDataPath(), { recursive: true, mode: 0o700 });
    return createSqliteExclusiveFileLock(file);
  },
  onCloseFailed: (error) => log.warn('relay host close failed', String(error)),
});
const relayHandover = createDesktopRelayHandover({
  file: () => relayDataPath(RELAY_HANDOVER_FILE),
  lockFile: () => relayDataPath(RELAY_HOST_LOCK_FILE),
  owner: () => getActiveAppSession().dataOwnerId ?? null,
  instance: randomUUID(),
});
let joinLink: { link: string; expiresAt: number; otherAccounts: boolean } | null = null;
let pairSecrets: Array<{ relayId: string; secret: string; expiresAt: number; agentNetCode?: string; tenantCode?: string }> = [];
let pendingRequests: SelfHostedRelayPairRequestView[] = [];
let pendingViews = new Map<string, SelfHostedRelayPairRequestView>();
let pendingRaw = new Map<string, { deviceId: string; publicKey: string }>();
let pendingAgentNet = new Map<string, JoinRequest>();
let pendingTenants = new Map<string, TenantJoinRequest>();
let pendingRefreshing = false;
let tenants: SelfHostedRelayTenantView[] | null = null;
let tenantsReading = false;
let tenantSupport: { base: string; supported: boolean; at: number } | null = null;
let pendingTimer: ReturnType<typeof setInterval> | null = null;
let join: SelfHostedRelayJoinView = { status: 'idle' };
let joinAbort: AbortController | null = null;
let deployJob: SelfHostedRelayDeployJobView | null = null;
let ownerEpoch = 0;

let accountOffers: RelayAccountOffer[] = [];
let accountOffersReadAt = 0;
let accountOffersReading: Promise<void> | null = null;
let publishedOffer: string | null = null;
let offerSyncing = false;
let offerSyncAgain = false;
let offerSyncFailedAt = 0;
let autoApprovals: Array<{ relayId: string; deviceId: string; publicKey: string; expiresAt: number }> = [];
let answeredAccountRequests = new Set<string>();
let accountRequestsReading = false;
let accountRequestsAgain = false;
const autoDeciding = new Set<string>();

function captureOwner(): () => void {
  const scope = activeOwnerScopeKey();
  const epoch = ownerEpoch;
  const check = currentDeviceOperation();
  return () => {
    check?.();
    if (epoch !== ownerEpoch || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
      throw new RelayOperationExpired();
    }
  };
}

function emitChanged(): void {
  broadcast(SELF_HOSTED_RELAY_IPC.CHANGED, getState());
  scheduleOfferSync();
}

function localBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

export function getState(): SelfHostedRelayState {
  const now = Date.now();
  if (joinLink && joinLink.expiresAt < now) joinLink = null;
  const relay = activeSelfHostedRelay();
  const authenticated = authManager.getAuthState().isAuthenticated;
  const config = readRelayConfig();
  const held = hostRoute?.view() ?? null;
  const projected = projectSelfHostedRelayState({
    config,
    relay,
    origin: activeRelayOrigin(),
    connectionIssue: relay ? getDeviceLinkConnectionIssue() : null,
    settings: readDeviceLinkSettings(),
    agentNet: {
      identityRefused: agentNetIdentityRefused,
      reenrollmentApprovalRequired: agentNetReenrollmentApprovalRequired,
      refusalReason: agentNetIdentityRefusalReason,
      identityUnreadable: agentNetIdentityUnreadable,
      sharingVaultUnreadable: agentNetSharingVaultUnreadable,
      active: isAgentNetActive,
    },
    authenticated,
    secureStorage: secureStorageAvailable(),
    bundledRelayVersion: bundledRelayVersion(),
    suggestedUrls: suggestedUrls(config),
    runtime: {
      hostRunning: held ? held.running : host !== null,
      hostError: held ? held.error : hostError,
      joinLink,
      pendingRequests,
      tenants,
      join,
      deployJob,
      accountRelays: accountRelayViews(),
    },
    now,
  });
  return hostClientMode ? { ...projected, unsupported: true } : projected;
}

function generateOwnerSecrets(): RelaySecrets {
  return { credential: createDeviceCredential().credential, seed: createRelaySigningKey(crypto).seed };
}

function createOwnerSecrets(relayId: string): RelaySecrets {
  const secrets = generateOwnerSecrets();
  writeRelaySecrets(relayId, secrets);
  return secrets;
}

function ownerInitArgs(relayId: string, secrets: RelaySecrets, name: string) {
  const ownerPublicKey = relayPublicKeyOf(crypto, secrets.seed)!;
  const ownerDeviceId = authManager.getDeviceId();
  return {
    name,
    relayId,
    ownerUserId: authManager.getCurrentUserId() ?? '',
    ownerDeviceId,
    ownerDeviceName: normalizeAgentNetReportedName(deviceName(), 'Cindy'),
    ownerCredentialHash: hashSecret(secrets.credential),
    ownerPublicKey,
    ownerCert: issueRelayDeviceCert(crypto, secrets.seed, {
      relayId,
      deviceId: ownerDeviceId,
      publicKey: ownerPublicKey,
      role: 'owner',
      issuedAt: Date.now(),
    }),
  };
}

function stopPairing(): void {
  stopPendingPolling();
  joinLink = null;
  pairSecrets = [];
  pendingRequests = [];
  pendingViews = new Map();
  pendingRaw = new Map();
  pendingAgentNet = new Map();
  pendingTenants = new Map();
  autoApprovals = [];
  tenants = null;
}

async function stopHost(retire: boolean): Promise<void> {
  if (activeRelayOrigin() === 'host') stopPairing();
  host = null;
  hostKey = null;
  const stopped = await hostRunner.stop({ retire });
  if (stopped === 'unconfirmed') log.warn('relay host stop is unconfirmed; keeping its data locked');
}

function removeRelayIdentity(relayId: string): void {
  deleteRelaySecrets(relayId);
  try {
    forgetAgentNetSharingRelay(relayId);
  } catch (error) {
    log.warn('failed to forget sharing routes for removed relay', String(error));
  }
}

async function prepareHostData(dataDir: string, config: RelayConfig): Promise<string> {
  const assertOwner = captureOwner();
  const stateFile = `${dataDir}/relay-state.json`;
  const existingId = config.host.relayId;
  if (existingId && readRelaySecrets(existingId) && fs.existsSync(stateFile)) return existingId;
  if (!authManager.getCurrentUserId()) throw new Error('NOT_SIGNED_IN');
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (existingId) {
    const wasActive = readRelayConfig().active?.relayId === existingId;
    removeRelayIdentity(existingId);
    if (wasActive) restartDeviceLinkForRelayChange();
  }
  const relayId = randomUUID();
  const secrets = createOwnerSecrets(relayId);
  await initializeRelay({ dataDir, ...ownerInitArgs(relayId, secrets, normalizeAgentNetReportedName(deviceName(), 'Cindy')) });
  assertOwner();
  writeRelayConfig({ ...readRelayConfig(), host: { ...config.host, relayId } });
  return relayId;
}

function runnerStillOwns(generation: number, server: RelayServerHandle): boolean {
  const current = hostRunner.state();
  return current.status === 'running' && current.generation === generation && hostRunner.server() === server &&
    hostRunner.holdsLock();
}

async function startHost(config: RelayConfig): Promise<RelayServerHandle | null> {
  const life = relayLife;
  const assertOwner = captureOwner();
  const runnerEpoch = hostRunnerEpoch;
  const saveEpoch = localRelaySaveEpoch;
  const useAgentNet = readDeviceLinkSettings().agentNetEnabled === true || !!(config.host.relayId && readRelaySecrets(config.host.relayId)?.agentNet);
  const key = `${config.host.port}:${config.host.listenAll}:${config.host.externalUrl ?? ''}:${useAgentNet}`;
  if (host && hostKey === key) return host;
  await stopHost(false);
  assertOwner();
  if (!relayAlive(life) || saveEpoch !== localRelaySaveEpoch) return null;
  hostError = null;
  const dataDir = relayDataPath('host');
  try {
    const result = await hostRunner.start(key, async (check, _signal, adopt) => {
      if (!relayAlive(life)) throw new RelayOperationExpired();
      const consumeHandover = relayHandover.admitStart();
      await prepareHostData(dataDir, config);
      assertOwner();
      check();
      if (!relayAlive(life)) throw new RelayOperationExpired();
      const legacy = adopt(await startRelayServer({
        dataDir,
        host: useAgentNet ? '127.0.0.1' : config.host.listenAll ? '0.0.0.0' : '127.0.0.1',
        port: useAgentNet ? 0 : config.host.port,
        publicUrl: config.host.externalUrl ?? undefined,
        trustProxyHeaders: !config.host.listenAll,
        logger: {
          info: (message, fields) => log.info(message, fields ?? {}),
          warn: (message, fields) => log.warn(message, fields ?? {}),
          error: (message, fields) => log.error(message, fields ?? {}),
        },
      }));
      let started: RelayServerHandle = legacy;
      if (useAgentNet) {
        const bootstrap = ensureOwnerAgentNetBootstrap(readRelayConfig().host.relayId!, normalizeAgentNetReportedName(deviceName(), 'Cindy'));
        const agentNet = adopt(await startAgentNetRelay({ bootstrap, dataDir: relayDataPath('agent-net', 'host'),
          notify: await createNotificationBridge(readHostNotificationBridgeConfig(), { fetch: outboundFetch }),
          host: '127.0.0.1', port: 0, udpHost: config.host.listenAll ? '0.0.0.0' : '127.0.0.1', udpPort: config.host.port,
          sharing: createAgentNetSharingAuth(await sharingAuthConfig()) }));
        const gateway = adopt(await startRelayGateway({ host: config.host.listenAll ? '0.0.0.0' : '127.0.0.1',
          port: config.host.port, legacyUrl: legacy.localUrl, agentNetUrl: agentNet.url }));
        started = { relayId: legacy.relayId, localUrl: localBaseUrl(gateway.port), port: gateway.port,
          updateTls: (tls) => legacy.updateTls(tls),
          async close(options) {
            const gatewayClosed = await Promise.allSettled([gateway.close()]);
            const rest = await Promise.allSettled([legacy.close(options), agentNet.close()]);
            const failed = [...gatewayClosed, ...rest].find((outcome) => outcome.status === 'rejected');
            if (failed) throw failed.reason;
          },
        };
      }
      assertOwner();
      check();
      if (!relayAlive(life)) throw new RelayOperationExpired();
      consumeHandover();
      return started;
    });
    if (result.status === 'failed' && result.error instanceof RelayHandoverError) {
      assertOwner();
      awaitHostReturn();
      return null;
    }
    if (result.status === 'failed') throw result.error;
    assertOwner();
    if (result.status === 'superseded' || result.status === 'held') return null;
    if (result.status === 'busy' && awaitHostReturn()) return null;
    if (result.status !== 'running') {
      throw Object.assign(new Error('relay host is owned elsewhere'), { code: 'RELAY_HOST_BUSY' });
    }
    if (runnerEpoch !== hostRunnerEpoch || !runnerStillOwns(result.generation, result.server)) return null;
    stopWatchingReturn();
    host = result.server;
    hostKey = key;
    log.info('relay host started', { port: host.port, listenAll: config.host.listenAll });
    return host;
  } catch (error) {
    assertOwner();
    if (error instanceof RelayOperationExpired) throw error;
    const successor = hostRunner.state();
    if (host && successor.status === 'running' && runnerStillOwns(successor.generation, host)) return null;
    host = null;
    hostKey = null;
    hostError = (error as NodeJS.ErrnoException)?.code === 'EADDRINUSE' ? 'PORT_IN_USE' : 'START_FAILED';
    log.warn('relay host failed to start', { reason: hostError });
    return null;
  }
}

export type SelfHostedRelayHandOverResult =
  | RelayHandoverProof
  | { status: 'unconfirmed'; handoverId: string }
  | { status: 'refused' }
  | { status: 'busy' };

export async function handOverSelfHostedRelayHost(window: { owner: string }): Promise<SelfHostedRelayHandOverResult> {
  const assertOwner = captureOwner();
  const ownerId = getActiveAppSession().dataOwnerId ?? null;
  if (!ownerId || window.owner !== ownerId || isAppSessionBoundaryPending()) return { status: 'refused' };
  hostRunnerEpoch += 1;
  hostHandoverOwner = ownerId;
  hostStarting = null;
  if (activeRelayOrigin() === 'host') stopPairing();
  host = null;
  hostKey = null;
  const handover = relayHandover.begin();
  const result = await hostRunner.handOver(handover.steps);
  assertOwner();
  emitChanged();
  const proof = handover.proof();
  if (result.status === 'released' && proof) {
    watchReturn(proof.handoverId);
    return proof;
  }
  if (result.status === 'unconfirmed' || handover.written()) {
    log.warn('relay host handover is unconfirmed; keeping the relay stopped');
    return { status: 'unconfirmed', handoverId: handover.handoverId };
  }
  hostHandoverOwner = null;
  hostRunner.resume();
  void ensureHost();
  return result.status === 'busy' ? { status: 'busy' } : { status: 'refused' };
}

export function selfHostedRelayHandoverStatus(): DesktopRelayHandoverStatus {
  return relayHandover.status();
}

export function setSelfHostedRelayHostRoute(route: SelfHostedRelayHostRouteHooks): () => void {
  hostRoute = route;
  return () => {
    if (hostRoute === route) hostRoute = null;
  };
}

export function selfHostedRelayHandoverPort(): number | null {
  const config = readRelayConfig();
  if (!host || activeRelayOrigin() !== 'host' || hostKey !== `${config.host.port}:false::false`) return null;
  return host.port === config.host.port ? host.port : null;
}

export function selfHostedRelayIdle(): boolean {
  return !hostStarting && !joinLink && pendingTimer === null && pendingRequests.length === 0 && autoApprovals.length === 0 &&
    join.status === 'idle' && deployJob?.status !== 'running' && !accountRequestsReading && !isAppSessionBoundaryPending();
}

export function selfHostedRelayHostLockFree(): boolean {
  return relayLockFree(relayDataPath(RELAY_HOST_LOCK_FILE));
}

export function selfHostedRelayHostChanged(): void {
  emitChanged();
}

export async function reclaimSelfHostedRelayHost(handoverId: string): Promise<DesktopRelayResumeResult> {
  do {
    await hostStarting?.catch(() => undefined);
  } while (hostStarting);
  if (hostHandoverOwner === null && relayHandover.status().status === 'none') return 'resumed';
  return resumeSelfHostedRelayHost(handoverId);
}

function stopWatchingReturn(): void {
  stopReturnWatch?.();
  stopReturnWatch = null;
  pendingReturn = null;
}

function rearmReturn(): void {
  if (!relayAlive(relayLife) || !pendingReturn || stopReturnWatch || isAppSessionBoundaryPending()) return;
  if (!hostHandoverOwner || hostHandoverOwner !== getActiveAppSession().dataOwnerId) return;
  watchReturn(pendingReturn);
}

function relayLockFree(lockFile: string): boolean {
  const lock = createSqliteExclusiveFileLock(lockFile);
  try {
    if (!lock.tryAcquire()) return false;
    lock.release();
    return true;
  } catch {
    return false;
  }
}

function awaitHostReturn(): boolean {
  const ownerId = getActiveAppSession().dataOwnerId ?? null;
  const handoverId = ownerId && !isAppSessionBoundaryPending() ? relayHandover.awaitingReturn() : null;
  if (!ownerId || !handoverId) return false;
  hostHandoverOwner = ownerId;
  watchReturn(handoverId);
  return true;
}

function watchReturn(handoverId: string): void {
  stopWatchingReturn();
  const lockFile = relayDataPath(RELAY_HOST_LOCK_FILE);
  const owner = hostHandoverOwner;
  const life = relayLife;
  const resume = async () => {
    if (!relayAlive(life)) return;
    const epoch = ownerEpoch;
    await Promise.resolve();
    while (hostStarting) {
      try {
        await hostStarting;
      } catch (error) {
        if (!(error instanceof RelayOperationExpired)) {
          if (stopReturnWatch !== stop || !relayAlive(life)) return;
          if (!owner || owner !== getActiveAppSession().dataOwnerId || relayHandover.awaitingReturn() !== handoverId) {
            stopWatchingReturn();
            return;
          }
          stopReturnWatch = null;
          log.warn('relay start failed while Host returned the relay; waiting for the return again', { reason: (error as NodeJS.ErrnoException)?.code ?? 'START_FAILED' });
          rearmReturn();
          return;
        }
        break;
      }
    }
    if (stopReturnWatch !== stop || !relayAlive(life)) return;
    if (epoch !== ownerEpoch || isAppSessionBoundaryPending()) {
      stopReturnWatch = null;
      rearmReturn();
      return;
    }
    if (!owner || owner !== getActiveAppSession().dataOwnerId || relayHandover.awaitingReturn() !== handoverId) {
      stopWatchingReturn();
      return;
    }
    if (!relayAlive(life)) return;
    const result = await resumeSelfHostedRelayHost(handoverId);
    if (result !== 'resumed') log.warn('relay returned by Host could not be resumed', { result });
  };
  const stop = withoutDeviceOperation(() => watchRelayHandoverReturn(relayDataPath(RELAY_HANDOVER_FILE), handoverId, () => {
    void resume().catch((error: unknown) => {
      if (!(error instanceof RelayOperationExpired)) log.warn('relay returned by Host could not be resumed');
    });
  }, { lockFree: () => relayLockFree(lockFile) }));
  stopReturnWatch = stop;
  pendingReturn = handoverId;
}

export async function resumeSelfHostedRelayHost(handoverId: string): Promise<'resumed' | 'mismatch' | 'not-returned'> {
  const resumed = relayHandover.resume(handoverId);
  if (resumed !== 'resumed') return resumed;
  const watched = pendingReturn === handoverId && hostHandoverOwner ? { owner: hostHandoverOwner, handoverId } : null;
  const boundaryPending = isAppSessionBoundaryPending();
  stopWatchingReturn();
  hostRunnerEpoch += 1;
  hostHandoverOwner = null;
  hostRunner.resume();
  const restoreWatched = () => {
    if (watched && relayAlive(relayLife) && getActiveAppSession().dataOwnerId === watched.owner &&
        relayHandover.awaitingReturn() === handoverId) {
      hostHandoverOwner = watched.owner;
      pendingReturn = handoverId;
      rearmReturn();
    }
  };
  try {
    await ensureHost();
    if (boundaryPending || isAppSessionBoundaryPending()) restoreWatched();
  } catch (error) {
    if (error instanceof RelayOperationExpired) restoreWatched();
    throw error;
  }
  return resumed;
}

function ensureHost(): Promise<void> {
  if (hostClientMode || !relayAlive(relayLife) || requireReady()) return Promise.resolve();
  const config = readRelayConfig();
  if (!config.host.enabled) return Promise.resolve();
  if (!hostStarting) {
    const assertOwner = captureOwner();
    const starting = startHost(config).then(() => undefined).finally(() => {
      if (hostStarting === starting) hostStarting = null;
      assertOwner();
      emitChanged();
    });
    hostStarting = starting;
  }
  return hostStarting;
}

function ownerBase(): { baseUrl: string; credential: string; relayId: string; seed: string; ownerPublicKey: string } | null {
  const relay = activeSelfHostedRelay();
  const origin = activeRelayOrigin();
  if (!relay || relay.role !== 'owner') return null;
  if (origin === 'host') {
    if (!host) return null;
    return { baseUrl: localBaseUrl(host.port), credential: relay.credential, relayId: relay.relayId, seed: relay.signingSeed, ownerPublicKey: relay.ownerPublicKey };
  }
  return { baseUrl: relay.baseUrl, credential: relay.credential, relayId: relay.relayId, seed: relay.signingSeed, ownerPublicKey: relay.ownerPublicKey };
}
function ownerAgentNetApi() {
  const owner = ownerBase();
  return owner && readRelaySecrets(owner.relayId)?.agentNet ? agentNetClientForRelay(owner.relayId, owner.baseUrl) : null;
}

async function ownerFetch(path: string, init: { method: string; body?: unknown } = { method: 'GET' }): Promise<unknown> {
  const owner = ownerBase();
  if (!owner) throw new Error('NOT_OWNER');
  const res = await fetch(`${owner.baseUrl}/api/device-link${path}`, {
    method: init.method,
    headers: {
      authorization: `CindyRelay ${owner.credential}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) throw new Error(`relay admin request failed (${res.status})`);
  return body;
}

function proofMatches(relayId: string, request: { deviceId: string; publicKey: string; proof: unknown }): boolean {
  const now = Date.now();
  pairSecrets = pairSecrets.filter((entry) => entry.expiresAt + JOIN_LINK_TTL_MS > now);
  return pairSecrets.some(
    (entry) => entry.relayId === relayId && verifyRelayPairProof(crypto, entry.secret, { relayId, ...request }),
  );
}

function isAutoApproved(relayId: string, request: { deviceId: string; publicKey: string } | undefined): boolean {
  return !!request && autoApprovals.some(
    (entry) => entry.relayId === relayId && entry.deviceId === request.deviceId && entry.publicKey === request.publicKey,
  );
}

async function refreshPendingRequests(): Promise<void> {
  if (pendingRefreshing) return;
  const assertOwner = captureOwner();
  const owner = ownerBase();
  if (!owner) return;
  pendingRefreshing = true;
  try {
    const v2Only = !owner.credential;
    const body = v2Only ? { requests: [] } : (await ownerFetch('/relay/admin/pair-requests')) as { requests?: unknown[] };
    assertOwner();
    if (ownerBase()?.relayId !== owner.relayId) return;
    const raw = new Map<string, { deviceId: string; publicKey: string }>();
    const v2 = ownerAgentNetApi();
    const v2Requests = v2 && pairSecrets.some((s) => s.agentNetCode)
      ? (await v2.request<{ requests: JoinRequest[] }>('GET', '/join-requests')).requests : [];
    assertOwner();
    const tenantRequests = v2 && pairSecrets.some((s) => s.tenantCode)
      ? (await v2.request<{ requests: Array<{ request: TenantJoinRequest; requestedAt: number }> }>('GET', '/tenant-requests')).requests : [];
    assertOwner();
    const v2Matches = new Map<string, JoinRequest>();
    const tenantMatches = new Map<string, TenantJoinRequest>();
    const v2Verified = (v: JoinRequest) => pairSecrets.some((s) => s.relayId === owner.relayId && s.agentNetCode === v.joinCode && verifyJoinPairingProof(v, s.secret));
    const views = (body.requests ?? []).flatMap((item): SelfHostedRelayPairRequestView[] => {
      const r = item as Record<string, unknown>;
      if (
        typeof r.requestId !== 'string' ||
        typeof r.deviceId !== 'string' ||
        typeof r.deviceName !== 'string' ||
        typeof r.verifyCode !== 'string' ||
        typeof r.publicKey !== 'string'
      ) {
        return [];
      }
      raw.set(r.requestId, { deviceId: r.deviceId, publicKey: r.publicKey });
      const candidate = v2Requests.find((v) => v.deviceId === r.deviceId && v.signingKey === r.publicKey && v2Verified(v));
      if (candidate) v2Matches.set(r.requestId, candidate);
      return [{
        requestId: r.requestId,
        deviceName: r.deviceName,
        platform: typeof r.platform === 'string' ? r.platform : null,
        verifyCode: r.verifyCode,
        replacesExisting: r.replacesExisting === true,
        verified: proofMatches(owner.relayId, { deviceId: r.deviceId, publicKey: r.publicKey, proof: r.proof }),
        ...(typeof r.createdAt === 'string' && Number.isFinite(Date.parse(r.createdAt)) ? { requestedAt: r.createdAt } : {}),
      }];
    });
    if (v2Only) {
      for (const v of v2Requests) {
        const requestId = 'v2:' + v.requestId;
        raw.set(requestId, { deviceId: v.deviceId, publicKey: v.signingKey });
        v2Matches.set(requestId, v);
        views.push({ requestId, deviceName: v.name, platform: null, verifyCode: relayPairingVerifyCode(crypto, v.pairingProof),
          replacesExisting: false, verified: v2Verified(v) });
      }
    }
    for (const { request: t, requestedAt } of tenantRequests) {
      const requestId = 'tenant:' + t.requestId;
      tenantMatches.set(requestId, t);
      views.push({
        requestId, deviceName: t.deviceName, platform: null, verifyCode: tenantVerifyCode(t), replacesExisting: false,
        verified: pairSecrets.some((s) => s.relayId === owner.relayId && s.tenantCode === t.inviteCode && verifyTenantPairingProof(t, s.secret)),
        accountName: t.accountName,
        ...(Number.isFinite(requestedAt) ? { requestedAt: new Date(requestedAt).toISOString() } : {}),
      });
    }
    pendingRaw = raw;
    pendingAgentNet = v2Matches;
    pendingTenants = tenantMatches;
    pendingViews = new Map(views.map((view) => [view.requestId, view]));
    const now = Date.now();
    autoApprovals = autoApprovals.filter((entry) => entry.expiresAt > now);
    const auto = views.filter((view) => view.verified && isAutoApproved(owner.relayId, raw.get(view.requestId)));
    const next = views.filter((view) => !auto.includes(view));
    if (JSON.stringify(next) !== JSON.stringify(pendingRequests)) {
      pendingRequests = next;
      emitChanged();
    }
    for (const view of auto) {
      if (autoDeciding.has(view.requestId)) continue;
      autoDeciding.add(view.requestId);
      const request = raw.get(view.requestId)!;
      void decide(view.requestId, true)
        .then(({ error }) => {
          if (error) return;
          autoApprovals = autoApprovals.filter((entry) => entry.deviceId !== request.deviceId || entry.publicKey !== request.publicKey);
          log.info('approved a device of this account');
        })
        .catch(() => undefined)
        .finally(() => autoDeciding.delete(view.requestId));
    }
  } catch (error) {
    if (error instanceof RelayOperationExpired) return;
  } finally { pendingRefreshing = false; }
}

function startPendingPolling(): void {
  stopPendingPolling();
  pendingTimer = withoutDeviceOperation(() => setInterval(() => {
    if ((!joinLink || joinLink.expiresAt < Date.now()) && autoApprovals.every((entry) => entry.expiresAt < Date.now())) {
      if (pendingRequests.length === 0) stopPendingPolling();
    }
    void refreshPendingRequests();
  }, PENDING_POLL_MS));
  pendingTimer.unref?.();
}

function stopPendingPolling(): void {
  if (pendingTimer) clearInterval(pendingTimer);
  pendingTimer = null;
}

async function relaySupportsTenants(api: AgentNetClient): Promise<boolean> {
  if (tenantSupport?.base === api.base && Date.now() - tenantSupport.at < 60_000) return tenantSupport.supported;
  let supported = false;
  try {
    const response = await outboundFetch(api.base + '/api/agent-net/info', { signal: AbortSignal.timeout(5_000) });
    const info = (await response.json()) as { features?: unknown };
    supported = response.ok && Array.isArray(info.features) && info.features.includes('tenants-v1');
  } catch {
  }
  tenantSupport = { base: api.base, supported, at: Date.now() };
  return supported;
}

async function issueJoinLink(
  forOtherAccounts: boolean,
): Promise<{ link: string; expiresAt: number; otherAccounts: boolean } | SelfHostedRelayErrorCode> {
  const assertOwner = captureOwner();
  const owner = ownerBase();
  if (!owner) return activeRelayOrigin() === 'host' ? 'START_FAILED' : 'NOT_OWNER';
  const base = activeRelayOrigin() === 'host' ? hostJoinBaseUrl(readRelayConfig()) : activeSelfHostedRelay()!.baseUrl;
  if (!base) return 'EXTERNAL_URL_REQUIRED';
  try {
    const v2Only = !owner.credential;
    const body = v2Only ? null : ((await ownerFetch('/relay/admin/join-codes', { method: 'POST' })) as { code: string });
    assertOwner();
    if (ownerBase()?.relayId !== owner.relayId) return 'NOT_OWNER';
    const pairSecret = createRelayPairSecret(crypto);
    const v2 = ownerAgentNetApi();
    if (v2Only && !v2) return 'FAILED';
    const v2Code = v2 ? await v2.request<{ joinCode: string; expiresAt: number }>('POST', '/join-codes') : null;
    assertOwner();
    const userId = authManager.getCurrentUserId();
    const supportsTenants = forOtherAccounts && v2 && !v2Only && userId && await relaySupportsTenants(v2);
    const checkRelay = () => {
      assertOwner();
      const live = ownerBase();
      if (live?.relayId !== owner.relayId || live.baseUrl !== owner.baseUrl || live.ownerPublicKey !== owner.ownerPublicKey)
        throwIpcError('PRECONDITION_FAILED', 'Relay changed during invitation');
    };
    checkRelay();
    const tenant = supportsTenants && v2
      ? await v2.request<{ inviteCode: string; expiresAt: number }>('POST', '/tenant-invites') : null;
    checkRelay();
    const expiresAt = Math.min(Date.now() + JOIN_LINK_TTL_MS, v2Code?.expiresAt ?? Infinity, tenant?.expiresAt ?? Infinity);
    pairSecrets.push({ relayId: owner.relayId, secret: pairSecret, expiresAt, agentNetCode: v2Code?.joinCode, tenantCode: tenant?.inviteCode });
    const link = buildRelayJoinLink({
      baseUrl: base,
      ...(body ? { code: body.code } : { relayId: owner.relayId }),
      ownerPublicKey: owner.ownerPublicKey,
      pairSecret,
      app: providerShareLinkApp(),
      agentNetCode: v2Code?.joinCode,
      ...(tenant && userId
        ? { tenantCode: tenant.inviteCode, ownerAccountTag: relayAccountTag(crypto, userId), ownerName: authManager.getCurrentMembershipDisplayName() }
        : {}),
    });
    startPendingPolling();
    return { link, expiresAt, otherAccounts: Boolean(tenant) };
  } catch (error) {
    if (error instanceof RelayOperationExpired) throw error;
    return 'FAILED';
  }
}

async function createJoinLink(fresh: boolean): Promise<CommandResult> {
  if (!fresh && ownerBase() && joinLink && joinLink.expiresAt - Date.now() >= JOIN_LINK_REUSE_MIN_MS) return { state: getState() };
  const issued = await issueJoinLink(true);
  if (typeof issued === 'string') return { state: getState(), error: issued };
  joinLink = issued;
  return { state: getState() };
}

async function decide(requestId: string, approve: boolean): Promise<CommandResult> {
  const assertOwner = captureOwner();
  const owner = ownerBase();
  if (!owner) return { state: getState(), error: 'NOT_OWNER' };
  const view = pendingViews.get(requestId);
  const raw = pendingRaw.get(requestId);
  const tenantRequest = pendingTenants.get(requestId);
  const baseProof = () => JSON.stringify([pendingRaw.get(requestId), pendingTenants.get(requestId), pendingViews.get(requestId)?.verified]);
  const originalBase = baseProof();
  const originalV2 = JSON.stringify(pendingAgentNet.get(requestId));
  const checkDecision = (allowCompletedV2 = false) => {
    assertOwner();
    const live = ownerBase();
    const liveV2 = pendingAgentNet.get(requestId);
    const v2Changed = JSON.stringify(liveV2) !== originalV2 && !(allowCompletedV2 && liveV2 === undefined);
    if (live?.relayId !== owner.relayId || live.ownerPublicKey !== owner.ownerPublicKey ||
        live.baseUrl !== owner.baseUrl || originalBase !== baseProof() || v2Changed) {
      throwIpcError('PRECONDITION_FAILED', 'Relay invitation changed');
    }
  };
  let error: SelfHostedRelayErrorCode | undefined;
  try {
    checkDecision();
    if (tenantRequest) {
      const v2 = ownerAgentNetApi();
      if (!v2) throw new Error('NOT_OWNER');
      if (approve && !view?.verified) error = 'PAIR_PROOF_INVALID';
      else {
        await v2.request('POST', `/tenant-requests/${tenantRequest.requestId}/${approve ? 'approve' : 'reject'}`);
        assertOwner();
        if (approve) void refreshTenants();
      }
    } else if (!owner.credential) {
      const v2Request = pendingAgentNet.get(requestId), v2 = ownerAgentNetApi();
      if (!v2Request || !v2) throw new Error('NOT_FOUND');
      if (!approve) await v2.request('POST', '/join-requests/' + v2Request.requestId + '/reject');
      else if (!view?.verified) error = 'PAIR_PROOF_INVALID';
      else {
        const secret = pairSecrets.find((s) => s.relayId === owner.relayId && s.agentNetCode === v2Request.joinCode)?.secret;
        if (!secret) throw new Error('PAIRING_PROOF_INVALID');
        const certificate = approveAgentNetMember(owner.relayId, v2Request, secret);
        await v2.request('POST', '/join-requests/' + v2Request.requestId + '/approve', { certificate });
      }
      assertOwner();
    } else if (approve) {
      if (!view?.verified || !raw) {
        error = 'PAIR_PROOF_INVALID';
      } else {
        const v2Request = pendingAgentNet.get(requestId), v2 = ownerAgentNetApi();
        const completedV2 = Boolean(v2Request && v2);
        if (v2Request && v2) {
          const secret = pairSecrets.find((s) => s.relayId === owner.relayId && s.agentNetCode === v2Request.joinCode)?.secret;
          if (!secret) throw new Error('PAIRING_PROOF_INVALID');
          const certificate = approveAgentNetMember(owner.relayId, v2Request, secret);
          await v2.request('POST', '/join-requests/' + v2Request.requestId + '/approve', { certificate }); assertOwner();
        }
        checkDecision(completedV2);
        const cert = issueRelayDeviceCert(crypto, owner.seed, {
          relayId: owner.relayId,
          deviceId: raw.deviceId,
          publicKey: raw.publicKey,
          role: 'member',
          issuedAt: Date.now(),
        });
        await ownerFetch(`/relay/admin/pair-requests/${requestId}/approve`, { method: 'POST', body: { cert } });
        setTimeout(refreshRelayCertificatesSoon, 3_000).unref?.();
      }
    } else {
      const v2Request = pendingAgentNet.get(requestId), v2 = ownerAgentNetApi();
      const completedV2 = Boolean(v2Request && v2);
      if (v2Request && v2) { await v2.request('POST', '/join-requests/' + v2Request.requestId + '/reject'); assertOwner(); }
      checkDecision(completedV2);
      await ownerFetch(`/relay/admin/pair-requests/${requestId}/reject`, { method: 'POST' });
    }
  } catch (caught) {
    if (caught instanceof RelayOperationExpired) throw caught;
    error = 'FAILED';
  }
  await refreshPendingRequests();
  return { state: getState(), error };
}

function relayOwnerAgentNetApi(): AgentNetClient | null {
  return ownerBase()?.credential ? ownerAgentNetApi() : null;
}

async function refreshTenants(): Promise<void> {
  if (tenantsReading) return;
  const assertOwner = captureOwner();
  tenantsReading = true;
  try {
    const v2 = relayOwnerAgentNetApi();
    if (!v2 || !(await relaySupportsTenants(v2))) {
      assertOwner();
      if (tenants !== null) {
        tenants = null;
        emitChanged();
      }
      return;
    }
    const body = await v2.request<{ tenants?: unknown[] }>('GET', '/tenants');
    assertOwner();
    const next = (body.tenants ?? []).flatMap((item): SelfHostedRelayTenantView[] => {
      const t = item as Record<string, unknown>;
      const tenantId = typeof t.networkId === 'string' && t.networkId.startsWith('private:') ? t.networkId.slice(8) : '';
      if (!/^[0-9a-f-]{36}$/.test(tenantId) || typeof t.accountName !== 'string' || typeof t.createdAt !== 'number') return [];
      return [{
        tenantId, accountName: t.accountName, devices: typeof t.devices === 'number' ? t.devices : 0,
        online: t.online === true, createdAt: new Date(t.createdAt).toISOString(),
      }];
    });
    if (JSON.stringify(next) !== JSON.stringify(tenants)) {
      tenants = next;
      emitChanged();
    }
  } catch (error) {
    if (!(error instanceof RelayOperationExpired)) log.info('shared account list unavailable');
  } finally {
    tenantsReading = false;
  }
}

async function revokeTenant(tenantId: string): Promise<CommandResult> {
  const assertOwner = captureOwner();
  const v2 = relayOwnerAgentNetApi();
  if (!v2) return { state: getState(), error: 'NOT_OWNER' };
  let error: SelfHostedRelayErrorCode | undefined;
  try {
    await v2.request('DELETE', '/tenants/' + encodeURIComponent('private:' + tenantId));
    assertOwner();
    tenants = tenants?.filter((tenant) => tenant.tenantId !== tenantId) ?? null;
    log.info('stopped sharing the relay with an account');
  } catch (caught) {
    if (caught instanceof RelayOperationExpired) throw caught;
    error = 'FAILED';
  }
  await refreshTenants();
  return { state: getState(), error };
}

type CommandResult = {
  state: SelfHostedRelayState;
  error?: SelfHostedRelayErrorCode;
  peer?: PeerAgentNetReply;
  peerUpdate?: PeerAppUpdateReply;
  check?: SelfHostedRelayServerCheck;
  deploymentStatus?: SelfHostedRelayDeploymentStatus;
  rejoin?: AgentNetSwitchRejoin;
  credentialReset?: AgentNetCredentialResetOutcome;
};

function requireReady(): SelfHostedRelayErrorCode | null {
  if (isAppSessionBoundaryPending() || !authManager.getAuthState().isAuthenticated || !getActiveAppSession().dataOwnerId) return 'NOT_SIGNED_IN';
  if (!secureStorageAvailable()) return 'SECURE_STORAGE_UNAVAILABLE';
  return null;
}

async function leaveMemberRelay(): Promise<void> {
  const assertOwner = captureOwner();
  const relay = activeSelfHostedRelay();
  const sharedOwner = relay?.role === 'owner' && activeRelayOrigin() === 'join';
  if (!relay || (relay.role !== 'member' && !sharedOwner)) return;
  try {
    const legacy = relay.credential ? fetch(`${relay.baseUrl}/api/device-link/devices/${encodeURIComponent(relay.deviceId)}`, {
      method: 'DELETE',
      headers: { authorization: `CindyRelay ${relay.credential}` },
      signal: AbortSignal.timeout(5_000),
    }) : Promise.resolve();
    const resource = sharedOwner ? '/tenants/' + encodeURIComponent('private:' + relay.relayId) : '/devices/' + encodeURIComponent(relay.deviceId);
    const agentNet = readRelaySecrets(relay.relayId)?.agentNet
      ? Promise.resolve().then(() => agentNetClientForRelay(relay.relayId, relay.baseUrl).request('DELETE', resource, undefined, { signal: AbortSignal.timeout(5_000) })) : Promise.resolve();
    await Promise.allSettled([legacy, agentNet]);
  } catch {
    log.info('could not notify the relay before leaving; switching locally');
  }
  assertOwner();
  removeRelayIdentity(relay.relayId);
  restartDeviceLinkForRelayChange();
}

async function leaveCurrent(): Promise<void> {
  const assertOwner = captureOwner();
  cancelJoin();
  await leaveMemberRelay();
  assertOwner();
  stopPairing();
}

async function enableHost(command: Extract<SelfHostedRelayCommand, { type: 'enable-host' }>): Promise<CommandResult> {
  const assertOwner = captureOwner();
  const notReady = requireReady();
  if (notReady) return { state: getState(), error: notReady };
  if (command.externalUrl && !/^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/.test(command.externalUrl)) {
    return { state: getState(), error: 'INVALID_LINK' };
  }
  const saveEpoch = ++localRelaySaveEpoch;
  const assertSaving = () => {
    if (saveEpoch !== localRelaySaveEpoch) throwIpcError('PRECONDITION_FAILED', 'The local relay changed while saving');
  };
  await leaveCurrent();
  assertOwner();
  assertSaving();
  const previous = readRelayConfig();
  const stillPrevious = (current: RelayConfig) =>
    isDeepStrictEqual(current.host, previous.host) && isDeepStrictEqual(current.active, previous.active);
  const config: RelayConfig = {
    ...previous,
    active: null,
    host: { ...previous.host, enabled: true, port: command.port, listenAll: command.listenAll, externalUrl: command.externalUrl },
  };
  const editingHost = previous.active?.origin === 'host' && previous.active.relayId === previous.host.relayId;
  if (!editingHost) {
    writeRelayConfig(config);
    if (previous.active) restartDeviceLinkForRelayChange();
  }
  const startedHost = await startHost(config);
  assertOwner();
  const relayId = readRelayConfig().host.relayId;
  const secrets = relayId ? readRelaySecrets(relayId) : null;
  if (!startedHost || !relayId || !secrets) {
    const failure = hostError ?? 'START_FAILED';
    assertSaving();
    if (editingHost) {
      const current = readRelayConfig();
      if (stillPrevious(current) && relayAlive(relayLife)) {
        await startHost(previous);
        assertOwner();
        assertSaving();
      } else if (current.host.relayId !== previous.host.relayId && current.host.enabled) {
        writeRelayConfig({ ...current, host: { ...config.host, relayId, enabled: false }, active: null });
        restartDeviceLinkForRelayChange();
      }
      return { state: getState(), error: failure };
    }
    writeRelayConfig({ ...readRelayConfig(), host: { ...config.host, relayId, enabled: false }, active: null });
    restartDeviceLinkForRelayChange();
    return { state: getState(), error: failure };
  }
  const baseUrl = localBaseUrl(startedHost.port);
  const editingSameHost = editingHost && relayId === previous.host.relayId;
  const readUnchangedConfig = () => {
    assertOwner();
    if (saveEpoch !== localRelaySaveEpoch || host !== startedHost) return null;
    const current = readRelayConfig();
    if (editingSameHost && !stillPrevious(current)) return null;
    return current;
  };
  try {
    const relayInfo = (await fetch(`${baseUrl}/api/device-link/relay/info`).then((r) => r.json())) as { name: string };
    const current = readUnchangedConfig();
    if (!current) throwIpcError('PRECONDITION_FAILED', 'The local relay changed while saving');
    writeRelayConfig({
      ...current,
      host: { ...config.host, relayId },
      active: {
        relayId,
        name: relayInfo.name,
        baseUrl,
        role: 'owner',
        origin: 'host',
        deviceId: authManager.getDeviceId(),
        ownerPublicKey: relayPublicKeyOf(crypto, secrets.seed)!,
      },
    });
  } catch (error) {
    if (editingSameHost && readUnchangedConfig()) await startHost(previous);
    throw error;
  }
  restartDeviceLinkForRelayChange();
  if (!readDeviceLinkSettings().keepAwake) await setKeepAwakeEnabled(true).catch(() => undefined);
  assertOwner();
  return { state: getState() };
}

async function useOfficial(): Promise<CommandResult> {
  const assertOwner = captureOwner();
  localRelaySaveEpoch += 1;
  cancelJoin();
  const config = readRelayConfig();
  const origin = activeRelayOrigin();
  if (origin === 'host' || config.host.enabled) await stopHost(true);
  else await leaveMemberRelay();
  assertOwner();
  stopPairing();
  if (requireReady() !== 'NOT_SIGNED_IN') {
    writeRelayConfig({ ...readRelayConfig(), active: null, host: { ...readRelayConfig().host, enabled: false } });
  }
  restartDeviceLinkForRelayChange();
  return { state: getState() };
}

function cancelJoin(): void {
  joinAbort?.abort();
  joinAbort = null;
  if (join.status === 'connecting' || join.status === 'waiting') join = { status: 'idle' };
}

class AccountJoinError extends Error {
  constructor(readonly code: SelfHostedRelayErrorCode) {
    super(code);
  }
}

type JoinSource = { kind: 'link'; link: RelayJoinLink } | { kind: 'account'; offer: RelayAccountOffer };

function startJoin(source: JoinSource): CommandResult {
  const assertOwner = captureOwner();
  const notReady = requireReady();
  if (notReady) return { state: getState(), error: notReady };
  if (source.kind === 'link' && readRelayConfig().host.enabled) return { state: getState(), error: 'HOSTING' };
  cancelJoin();
  const abort = new AbortController();
  joinAbort = abort;
  const accountRelayId = source.kind === 'account' ? source.offer.relayId : undefined;
  const marker = accountRelayId ? { accountRelayId } : {};
  join = { status: 'connecting', ...marker };
  const accountUserId = authManager.getCurrentUserId();
  const deviceId = authManager.getDeviceId();
  void (async () => {
    try {
      let link: RelayJoinLink;
      let presetKey: RelaySigningKey | undefined;
      if (source.kind === 'account') {
        await fetchRelayInfo(relayFetch, source.offer.baseUrl, AbortSignal.any([abort.signal, AbortSignal.timeout(8_000)])).catch((error) => {
          if (abort.signal.aborted) throw error;
          const code = error instanceof RelayJoinError ? error.code : 'UNREACHABLE';
          throw code === 'UNREACHABLE' && source.offer.kind === 'host' ? new AccountJoinError('OWNER_UNAVAILABLE') : new RelayJoinError(code, 'relay probe failed');
        });
        assertOwner();
        if (abort.signal.aborted) return;
        if (readRelayConfig().host.enabled) {
          await retireHost();
          assertOwner();
          if (abort.signal.aborted) return;
        }
        presetKey = createRelaySigningKey(crypto);
        link = await requestAccountInvite(source.offer, presetKey, abort.signal, assertOwner);
      } else {
        link = source.link;
      }
      const info = await fetchRelayInfo(relayFetch, link.baseUrl, abort.signal);
      assertOwner();
      if (abort.signal.aborted) return;
      const sharedOffer = source.kind === 'account' && source.offer.kind === 'shared' ? source.offer : null;
      if (source.kind === 'account' && !sharedOffer && info.relayId !== source.offer.relayId) throw new AccountJoinError('RELAY_UNAVAILABLE');
      if (source.kind === 'link' && accountUserId && isRelayLinkForOtherAccount(crypto, link, accountUserId)) {
        await joinAsTenant(link, info.name, abort, assertOwner, accountUserId);
        return;
      }
      if (!link.code) {
        if (!accountUserId) throw new RelayJoinError('FAILED', 'not signed in');
        await joinAgentNetOnly({
          link, name: sharedOffer?.name ?? info.name, sharedBy: sharedOffer?.sharedBy ?? null, presetKey, abort, assertOwner, accountUserId, marker,
        });
        return;
      }
      const identity = createRelayJoinIdentity(crypto, link, info.relayId, deviceId, presetKey);
      const agentIdentity = link.agentNetCode ? memberAgentNetIdentity(info.relayId, identity.seed, deviceId) : null;
      const v2Request = agentIdentity ? createJoinRequest(agentIdentity, 'private:' + info.relayId, link.agentNetCode!, normalizeAgentNetReportedName(deviceName(), 'Cindy'), link.pairSecret) : null;
      const v2Poll = v2Request ? await submitJoin(link.baseUrl, v2Request, { ownerPinnedHttp: true, fetch: outboundFetch }) : null;
      assertOwner(); if (abort.signal.aborted) return;
      const request = await submitRelayPairRequest(
        relayFetch,
        link,
        {
          deviceId,
          deviceName: normalizeAgentNetReportedName(deviceName(), 'Cindy'),
          platform: process.platform,
          appVersion: app.getVersion(),
          accountUserId: accountUserId ?? '',
          publicKey: identity.publicKey,
          proof: identity.proof,
        },
        abort.signal,
      );
      assertOwner();
      if (abort.signal.aborted) return;
      join = { status: 'waiting', relayName: info.name, verifyCode: request.verifyCode, ...marker };
      emitChanged();
      const result = await waitForRelayApproval(relayFetch, link, request, { signal: abort.signal });
      assertOwner();
      if (abort.signal.aborted || authManager.getCurrentUserId() !== accountUserId) return;
      acceptRelayDeviceCert(crypto, link, { relayId: info.relayId, deviceId, publicKey: identity.publicKey, cert: result.cert });
      const v2Result = v2Request && v2Poll ? await pollJoin(link.baseUrl, link.ownerPublicKey, v2Request.networkId, v2Request.requestId, v2Poll.pollToken, { ownerPinnedHttp: true, fetch: outboundFetch }) : null;
      assertOwner(); if (abort.signal.aborted) return;
      if (v2Request && (!v2Result?.certificate || v2Result.status !== 'approved' || v2Result.certificate.subject !== accountUserId)) throw new RelayJoinError('FAILED', 'Agent-Net pairing did not complete');
      const agentNet = agentIdentity && v2Result?.certificate ? memberAgentNetSecrets(agentIdentity, v2Result.certificate, link.ownerPublicKey) : undefined;
      await leaveMemberRelay();
      assertOwner();
      if (abort.signal.aborted) return;
      stopPairing();
      writeRelaySecrets(info.relayId, { credential: result.credential, seed: identity.seed, ...(agentNet ? { agentNet } : {}) });
      writeRelayConfig({
        ...readRelayConfig(),
        active: {
          relayId: info.relayId,
          name: source.kind === 'account' ? source.offer.name : info.name,
          baseUrl: link.baseUrl,
          role: 'member',
          origin: 'join',
          deviceId,
          ownerPublicKey: link.ownerPublicKey,
        },
      });
      join = { status: 'joined', relayName: info.name };
      restartDeviceLinkForRelayChange();
    } catch (error) {
      if (abort.signal.aborted || error instanceof RelayOperationExpired) return;
      const code = error instanceof RelayJoinError || error instanceof AccountJoinError ? error.code : 'FAILED';
      const unsupported = code === 'ACCOUNT_MISMATCH' && source.kind === 'link' && !source.link.tenantCode;
      join = { status: 'failed', error: unsupported ? 'SHARE_UNSUPPORTED' : code, ...marker };
    } finally {
      if (joinAbort === abort) joinAbort = null;
      emitChanged();
    }
  })();
  return { state: getState() };
}

const JOIN_WAIT_MS = 10 * 60 * 1000;
const agentNetTransport = { ownerPinnedHttp: true, fetch: outboundFetch };

function agentNetSubmitError(error: unknown): never {
  if (error instanceof AgentNetClientError) {
    if (error.code === 'JOIN_CODE_INVALID' || error.code === 'TENANT_INVITE_INVALID') throw new RelayJoinError('CODE_INVALID', error.code);
    if (error.status === 429) throw new RelayJoinError('RATE_LIMITED', error.code);
    if (error.status === 404) throw new AccountJoinError('SHARE_UNSUPPORTED');
  }
  throw new RelayJoinError('UNREACHABLE', 'agent-net request failed');
}

function agentNetPollError(error: unknown): null {
  if (error instanceof AgentNetClientError && error.code === 'POLL_TOKEN_INVALID') throw new RelayJoinError('EXPIRED', 'request expired');
  if (error instanceof Error && error.message === 'UNTRUSTED_NETWORK_CERTIFICATE') throw new RelayJoinError('OWNER_MISMATCH', error.message);
  return null;
}

async function joinAsTenant(link: RelayJoinLink, relayName: string, abort: AbortController, assertOwner: () => void, accountUserId: string): Promise<void> {
  if (!link.tenantCode) throw new AccountJoinError('SHARE_UNSUPPORTED');
  const networkId = randomUUID();
  const seed = createRelaySigningKey(crypto).seed;
  const name = relayName.trim().slice(0, 64) || 'Cindy';
  let adopted = false;
  try {
    const request = createAgentNetTenantRequest(networkId, seed, {
      name,
      accountName: (authManager.getCurrentMembershipDisplayName() ?? normalizeAgentNetReportedName(deviceName(), 'Cindy')).trim().slice(0, 64) || 'Cindy',
      inviteCode: link.tenantCode,
      pairingSecret: link.pairSecret,
    });
    const submitted = await submitTenantJoin(link.baseUrl, request, agentNetTransport).catch(agentNetSubmitError);
    assertOwner();
    if (abort.signal.aborted) return;
    join = { status: 'waiting', relayName: name, verifyCode: tenantVerifyCode(request) };
    emitChanged();
    const deadline = Date.now() + JOIN_WAIT_MS;
    for (;;) {
      await delay(INVITE_POLL_MS, abort.signal);
      assertOwner();
      const result = await pollTenantJoin(link.baseUrl, request.requestId, submitted.pollToken, agentNetTransport).catch(agentNetPollError);
      if (result?.status === 'approved') break;
      if (result?.status === 'rejected') throw new RelayJoinError('REJECTED', 'owner rejected');
      if (Date.now() > deadline) throw new RelayJoinError('EXPIRED', 'owner did not respond');
    }
    await agentNetClientForRelay(networkId, link.baseUrl).directory();
    assertOwner();
    if (abort.signal.aborted || authManager.getCurrentUserId() !== accountUserId) return;
    await leaveMemberRelay();
    assertOwner();
    if (abort.signal.aborted) return;
    stopPairing();
    writeRelayConfig({
      ...readRelayConfig(),
      active: {
        relayId: networkId, name, baseUrl: link.baseUrl, role: 'owner', origin: 'join',
        deviceId: authManager.getDeviceId(), ownerPublicKey: relayPublicKeyOf(crypto, seed)!, shared: { ownerName: link.ownerName ?? null },
      },
    });
    adopted = true;
    join = { status: 'joined', relayName: name };
    log.info('joined a relay shared by another account');
    restartDeviceLinkForRelayChange();
  } finally {
    if (!adopted) removeRelayIdentity(networkId);
  }
}

async function joinAgentNetOnly(input: {
  link: RelayJoinLink; name: string; sharedBy: string | null; presetKey?: RelaySigningKey; abort: AbortController;
  assertOwner: () => void; accountUserId: string; marker: { accountRelayId?: string };
}): Promise<void> {
  const { link, abort, assertOwner, accountUserId, marker } = input;
  if (!link.relayId || !link.agentNetCode) throw new RelayJoinError('INCOMPATIBLE', 'not an agent-net link');
  const relayId = link.relayId;
  const deviceId = authManager.getDeviceId();
  const name = input.name.trim().slice(0, 64) || 'Cindy';
  const seed = input.presetKey?.seed ?? createRelaySigningKey(crypto).seed;
  const identity = memberAgentNetIdentity(relayId, seed, deviceId);
  const request = createJoinRequest(identity, 'private:' + relayId, link.agentNetCode, normalizeAgentNetReportedName(deviceName(), 'Cindy'), link.pairSecret);
  const submitted = await submitJoin(link.baseUrl, request, agentNetTransport).catch(agentNetSubmitError);
  assertOwner();
  if (abort.signal.aborted) return;
  join = { status: 'waiting', relayName: name, verifyCode: relayPairingVerifyCode(crypto, request.pairingProof), ...marker };
  emitChanged();
  const deadline = Date.now() + JOIN_WAIT_MS;
  let certificate: NonNullable<Awaited<ReturnType<typeof pollJoin>>['certificate']> | undefined;
  while (!certificate) {
    await delay(INVITE_POLL_MS, abort.signal);
    assertOwner();
    const result = await pollJoin(link.baseUrl, link.ownerPublicKey, request.networkId, request.requestId, submitted.pollToken, agentNetTransport)
      .catch(agentNetPollError);
    if (result?.status === 'approved' && result.certificate) certificate = result.certificate;
    else if (result?.status === 'rejected') throw new RelayJoinError('REJECTED', 'owner rejected');
    else if (Date.now() > deadline) throw new RelayJoinError('EXPIRED', 'owner did not respond');
  }
  if (certificate.subject !== accountUserId) throw new RelayJoinError('ACCOUNT_MISMATCH', 'certificate for another account');
  const agentNet = memberAgentNetSecrets(identity, certificate, link.ownerPublicKey);
  if (abort.signal.aborted || authManager.getCurrentUserId() !== accountUserId) return;
  await leaveMemberRelay();
  assertOwner();
  if (abort.signal.aborted) return;
  stopPairing();
  writeRelaySecrets(relayId, { credential: '', seed, agentNet });
  writeRelayConfig({
    ...readRelayConfig(),
    active: {
      relayId, name, baseUrl: link.baseUrl, role: 'member', origin: 'join', deviceId,
      ownerPublicKey: link.ownerPublicKey, shared: { ownerName: input.sharedBy },
    },
  });
  join = { status: 'joined', relayName: name };
  restartDeviceLinkForRelayChange();
}

async function retireHost(): Promise<void> {
  const assertOwner = captureOwner();
  localRelaySaveEpoch += 1;
  await stopHost(true);
  assertOwner();
  stopPairing();
  writeRelayConfig({ ...readRelayConfig(), active: null, host: { ...readRelayConfig().host, enabled: false } });
  restartDeviceLinkForRelayChange();
}

const ACCOUNT_REFRESH_MIN_MS = 30_000;
const OFFER_RETRY_MS = 60_000;
const INVITE_POLL_MS = 2_000;

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    }, { once: true });
  });
}

function hasRelayHistory(): boolean {
  const config = readRelayConfig();
  return config.deployments.length > 0 || Boolean(config.host.relayId) || config.active !== null;
}

function currentOffer(): Omit<RelayAccountOffer, 'ownerDeviceId' | 'updatedAt'> | null {
  const relay = activeSelfHostedRelay();
  const origin = activeRelayOrigin();
  if (!relay || relay.role !== 'owner') return null;
  if (origin === 'join') {
    const shared = readRelayConfig().active?.shared;
    return shared ? {
      ownerDeviceName: normalizeAgentNetReportedName(deviceName(), 'Cindy'), relayId: relay.relayId, name: relay.name, baseUrl: relay.baseUrl,
      ownerPublicKey: relay.ownerPublicKey, kind: 'shared', sharedBy: shared.ownerName,
    } : null;
  }
  if (origin !== 'server' && origin !== 'host') return null;
  const baseUrl = origin === 'host' ? (host || hostRoute?.view()?.running ? hostJoinBaseUrl(readRelayConfig()) : null) : relay.baseUrl;
  if (!baseUrl) return null;
  return {
    ownerDeviceName: normalizeAgentNetReportedName(deviceName(), 'Cindy'),
    relayId: relay.relayId,
    name: relay.name,
    baseUrl,
    ownerPublicKey: relay.ownerPublicKey,
    kind: origin,
  };
}

function scheduleOfferSync(): void {
  if (requireReady() || !hasRelayHistory()) return;
  const offer = currentOffer();
  const key = JSON.stringify(offer);
  if (key === publishedOffer) return;
  if (offerSyncing) {
    offerSyncAgain = true;
    return;
  }
  if (Date.now() - offerSyncFailedAt < OFFER_RETRY_MS) return;
  offerSyncing = true;
  const assertOwner = captureOwner();
  const myId = authManager.getDeviceId();
  void updateAccountPreference(RELAY_OFFERS_PREFERENCE, (value) => {
    const mine = parseRelayAccountOffers(value).find((item) => item.ownerDeviceId === myId);
    const same = !!mine && !!offer && mine.relayId === offer.relayId && mine.name === offer.name && mine.baseUrl === offer.baseUrl
      && mine.ownerPublicKey === offer.ownerPublicKey && mine.kind === offer.kind && mine.ownerDeviceName === offer.ownerDeviceName
      && (mine.sharedBy ?? null) === (offer.sharedBy ?? null);
    if ((!mine && !offer) || same) return undefined;
    return withRelayAccountOffer(value, myId, offer, Date.now());
  }, assertOwner)
    .then(() => {
      assertOwner();
      publishedOffer = key;
      if (offer) void answerAccountJoinRequests();
    })
    .catch((error) => handleRelayOfferFailure(error, assertOwner, () => {
      offerSyncFailedAt = Date.now();
      log.warn('could not publish this computer\'s relay to the account');
    }))
    .finally(() => {
      offerSyncing = false;
      if (offerSyncAgain) {
        offerSyncAgain = false;
        withoutDeviceOperation(scheduleOfferSync);
      }
    });
}

async function answerAccountJoinRequests(): Promise<void> {
  if (accountRequestsReading) {
    accountRequestsAgain = true;
    return;
  }
  if (requireReady() || !hasRelayHistory()) return;
  accountRequestsReading = true;
  const assertOwner = captureOwner();
  try {
    const myId = authManager.getDeviceId();
    const board = parseRelayAccountJoinBoard((await readAccountPreference(RELAY_JOIN_PREFERENCE, assertOwner)).value, Date.now());
    assertOwner();
    const mine = Object.values(board.requests).filter((request) => {
      const invite = board.invites[request.deviceId];
      return request.ownerDeviceId === myId && !answeredAccountRequests.has(request.requestId)
        && (invite?.requestId !== request.requestId || invite.pending === true);
    });
    if (mine.length === 0) return;
    await hostRoute?.reclaim();
    assertOwner();
    for (const request of mine) answeredAccountRequests.add(request.requestId);
    await updateAccountPreference(RELAY_JOIN_PREFERENCE, (value) => {
      const current = parseRelayAccountJoinBoard(value, Date.now());
      let changed = false;
      for (const request of mine) {
        if (current.requests[request.deviceId]?.requestId !== request.requestId || current.invites[request.deviceId]?.requestId === request.requestId) continue;
        current.invites[request.deviceId] = {
          requestId: request.requestId, relayId: request.relayId, pending: true, expiresAt: Date.now() + RELAY_ACCOUNT_JOIN_TTL_MS,
        };
        changed = true;
      }
      return changed ? serializeRelayAccountJoinBoard(current) : undefined;
    }, assertOwner).catch(() => log.info('could not acknowledge a join request; answering directly'));
    assertOwner();
    const answers: Array<[string, RelayAccountJoinInvite]> = [];
    for (const request of mine) {
      const offer = currentOffer();
      const unavailable: RelayAccountJoinInvite = {
        requestId: request.requestId, relayId: request.relayId, error: 'RELAY_UNAVAILABLE', expiresAt: Date.now() + RELAY_ACCOUNT_JOIN_TTL_MS,
      };
      if (!offer || offer.relayId !== request.relayId) {
        answers.push([request.deviceId, unavailable]);
        continue;
      }
      const issued = await issueJoinLink(false);
      assertOwner();
      if (typeof issued === 'string') {
        answers.push([request.deviceId, unavailable]);
        continue;
      }
      autoApprovals.push({ relayId: offer.relayId, deviceId: request.deviceId, publicKey: request.publicKey, expiresAt: issued.expiresAt + JOIN_LINK_TTL_MS });
      answers.push([request.deviceId, { requestId: request.requestId, relayId: request.relayId, link: issued.link, expiresAt: issued.expiresAt }]);
      log.info('answered a join request from a device of this account');
    }
    await updateAccountPreference(RELAY_JOIN_PREFERENCE, (value) => {
      const current = parseRelayAccountJoinBoard(value, Date.now());
      let changed = false;
      for (const [deviceId, invite] of answers) {
        if (current.requests[deviceId]?.requestId !== invite.requestId) continue;
        current.invites[deviceId] = invite;
        changed = true;
      }
      return changed ? serializeRelayAccountJoinBoard(current) : undefined;
    }, assertOwner);
  } catch (error) {
    if (!(error instanceof RelayOperationExpired)) log.warn('could not answer join requests from this account');
  } finally {
    accountRequestsReading = false;
    if (accountRequestsAgain) {
      accountRequestsAgain = false;
      void answerAccountJoinRequests();
    }
  }
}

async function requestAccountInvite(
  offer: RelayAccountOffer,
  key: RelaySigningKey,
  signal: AbortSignal,
  assertOwner: () => void,
): Promise<RelayJoinLink> {
  const deviceId = authManager.getDeviceId();
  const requestId = randomUUID();
  const edit = (change: (board: RelayAccountJoinBoard) => boolean) =>
    updateAccountPreference(RELAY_JOIN_PREFERENCE, (value) => {
      const board = parseRelayAccountJoinBoard(value, Date.now());
      return change(board) ? serializeRelayAccountJoinBoard(board) : undefined;
    }, assertOwner);
  try {
    await edit((board) => {
      board.requests[deviceId] = {
        requestId, deviceId, deviceName: normalizeAgentNetReportedName(deviceName(), 'Cindy'), platform: process.platform,
        relayId: offer.relayId, ownerDeviceId: offer.ownerDeviceId, publicKey: key.publicKey, createdAt: Date.now(),
      };
      delete board.invites[deviceId];
      return true;
    });
  } catch (error) {
    if (error instanceof RelayOperationExpired) throw error;
    throw new AccountJoinError('ACCOUNT_DIRECTORY_UNAVAILABLE');
  }
  assertOwner();
  let invite: RelayAccountJoinInvite | null = null;
  try {
    const started = Date.now();
    let acknowledged = false;
    while (!invite) {
      const waited = Date.now() - started;
      if (waited > RELAY_ACCOUNT_INVITE_WAIT_MS || (!acknowledged && waited > RELAY_ACCOUNT_ACK_WAIT_MS)) {
        throw new AccountJoinError('OWNER_UNAVAILABLE');
      }
      await delay(INVITE_POLL_MS, signal);
      assertOwner();
      try {
        const found = parseRelayAccountJoinBoard((await readAccountPreference(RELAY_JOIN_PREFERENCE, assertOwner)).value, Date.now()).invites[deviceId];
        if (found?.requestId === requestId) {
          if (found.pending) acknowledged = true;
          else invite = found;
        }
      } catch (error) {
        rethrowExpiredRelayOperation(error);
      }
    }
  } finally {
    void edit((board) => {
      let changed = false;
      if (board.requests[deviceId]?.requestId === requestId) { delete board.requests[deviceId]; changed = true; }
      if (board.invites[deviceId]?.requestId === requestId) { delete board.invites[deviceId]; changed = true; }
      return changed;
    }).catch(() => undefined);
  }
  if (!invite) throw new AccountJoinError('OWNER_UNAVAILABLE');
  const link = invite.link ? parseRelayJoinLink(invite.link) : null;
  if (invite.error || !link || link.ownerPublicKey !== offer.ownerPublicKey) throw new AccountJoinError('RELAY_UNAVAILABLE');
  return link;
}

async function refreshAccountRelays(force: boolean): Promise<void> {
  if (requireReady()) return;
  if (!force && Date.now() - accountOffersReadAt < ACCOUNT_REFRESH_MIN_MS) return;
  if (accountOffersReading) return accountOffersReading;
  const assertOwner = captureOwner();
  let run: Promise<void> | null = null;
  run = (async () => {
    try {
      const offers = parseRelayAccountOffers((await readAccountPreference(RELAY_OFFERS_PREFERENCE, assertOwner)).value);
      assertOwner();
      accountOffersReadAt = Date.now();
      if (JSON.stringify(offers) !== JSON.stringify(accountOffers)) {
        accountOffers = offers;
        emitChanged();
      }
    } catch (error) {
      if (!(error instanceof RelayOperationExpired)) log.info('account relay list unavailable');
    } finally {
      accountOffersReading = finishRelayOfferRead(accountOffersReading, run);
    }
  })();
  accountOffersReading = run;
  return run;
}

function accountRelayViews(): SelfHostedRelayAccountRelayView[] {
  const myId = authManager.getDeviceId();
  return accountOffers
    .filter((offer) => offer.ownerDeviceId !== myId)
    .map(({ ownerDeviceId, ownerDeviceName, relayId, name, baseUrl, kind, sharedBy }) => ({
      ownerDeviceId, ownerDeviceName, relayId, name, baseUrl, kind, ...(kind === 'shared' ? { sharedBy: sharedBy ?? null } : {}),
    }));
}

function resetAccountDirectory(): void {
  tenants = null;
  tenantSupport = null;
  accountOffers = [];
  accountOffersReadAt = 0;
  accountOffersReading = null;
  publishedOffer = null;
  offerSyncFailedAt = 0;
  autoApprovals = [];
  answeredAccountRequests = new Set();
}

export function notifyRelayAccountPreferenceChanged(key: string): void {
  if (key === RELAY_OFFERS_PREFERENCE) void refreshAccountRelays(true);
  else if (key === RELAY_JOIN_PREFERENCE) void answerAccountJoinRequests();
}

function deploymentActive(deployment: RelayDeployment): RelayConfig['active'] {
  return {
    relayId: deployment.relayId,
    name: deployment.name,
    baseUrl: deployment.baseUrl,
    role: 'owner',
    origin: 'server',
    deviceId: authManager.getDeviceId(),
    ownerPublicKey: deployment.ownerPublicKey,
  };
}

let deployGeneration = 0;

type DeployJobPlan = Pick<SelfHostedRelayDeployJobView, 'action' | 'target' | 'serverChanged' | 'relayId'> & { steps: RelayDeployStep[] };

function findDeployment(config: RelayConfig, relayId: string): RelayDeployment | null {
  return config.deployments.find((deployment) => deployment.relayId === relayId) ?? null;
}

function withDeployment(deployments: RelayDeployment[], record: RelayDeployment): RelayDeployment[] {
  const same = (deployment: RelayDeployment) => deployment.relayId === record.relayId || deployment.sshHostId === record.sshHostId;
  const index = deployments.findIndex(same);
  if (index < 0) return [...deployments, record];
  return deployments.flatMap((deployment, i) => (i === index ? [record] : same(deployment) ? [] : [deployment]));
}

function runDeployJob(plan: DeployJobPlan, work: (onStep: (step: SelfHostedRelayDeployJobView['step']) => void, assertOwner: () => void, onProgress: (message: RelayDeployProgressMessage) => void) => Promise<void>): void {
  const { action } = plan;
  const checkOwner = captureOwner();
  const generation = ++deployGeneration;
  const assertOwner = () => {
    checkOwner();
    if (generation !== deployGeneration) throw new RelayOperationExpired();
  };
  const isCurrent = () => {
    try { assertOwner(); return true; } catch { return false; }
  };
  const startedAt = Date.now();
  const first = plan.steps[0];
  deployJob = { ...plan, step: first, status: 'running', startedAt, logs: [{ at: startedAt, step: first }] };
  log.info('relay deployment started', { action });
  const appendProgress = (step: SelfHostedRelayDeployJobView['step'], message?: RelayDeployProgressMessage) => {
    if (!isCurrent() || deployJob?.status !== 'running') return;
    const logs = deployJob.logs ?? [];
    const last = logs.at(-1);
    if (last?.step === step && last.message === message) return;
    deployJob = { ...deployJob, step, logs: [...logs.slice(-99), { at: Date.now(), step, ...(message ? { message } : {}) }] };
    emitChanged();
  };
  const onStep = (step: SelfHostedRelayDeployJobView['step']) => {
    assertOwner();
    appendProgress(step);
    log.info('relay deployment step', { action, step });
  };
  const onProgress = (message: RelayDeployProgressMessage) => {
    if (deployJob) appendProgress(deployJob.step, message);
  };
  void work(onStep, assertOwner, onProgress)
    .then(() => {
      if (!isCurrent()) return;
      deployJob = { ...deployJob!, action, step: 'finish', status: 'done', finishedAt: Date.now() };
      log.info('relay deployment completed', { action });
    })
    .catch((error: unknown) => {
      if (!isCurrent()) return;
      const step = deployJob?.step ?? 'connect';
      if (error instanceof RelayDeployError) {
        log.warn('relay deployment failed', { action, step, code: error.code });
        deployJob = { ...deployJob!, action, step, status: 'failed', error: error.code, detail: error.detail, finishedAt: Date.now() };
      } else {
        log.warn('relay deployment failed', { action, step, code: 'DEPLOY_FAILED', reason: error instanceof Error ? error.name : 'unknown' });
        deployJob = { ...deployJob!, action, step, status: 'failed', error: 'DEPLOY_FAILED', detail: error instanceof Error ? error.message.slice(0, 300) : undefined, finishedAt: Date.now() };
      }
    })
    .finally(() => { if (isCurrent()) emitChanged(); });
}

const UPDATE_TOUCHED_STEPS = new Set<RelayDeployStep>(['configure', 'certificate', 'verify']);

function deploy(input: { sshHostId: string; address: string; name: string; replaceExisting: boolean }, action: 'deploy' | 'upgrade'): CommandResult {
  const notReady = requireReady();
  if (notReady) return { state: getState(), error: notReady };
  if (deployJob?.status === 'running') return { state: getState(), error: 'BUSY' };
  if (!bundledRelayVersion()) return { state: getState(), error: 'BUNDLE_MISSING' };
  const previous = readRelayConfig().deployments.find((deployment) => deployment.sshHostId === input.sshHostId) ?? null;
  const reuse = previous && !input.replaceExisting ? readRelaySecrets(previous.relayId) : null;
  const relayId = reuse && previous ? previous.relayId : randomUUID();
  const secrets = reuse ?? generateOwnerSecrets();
  const init = ownerInitArgs(relayId, secrets, input.name);
  const baseUrl = relayBaseUrlForAddress(input.address);
  const record: RelayDeployment = {
    sshHostId: input.sshHostId,
    address: input.address,
    baseUrl,
    relayId,
    name: input.name,
    ownerPublicKey: init.ownerPublicKey,
    relayVersion: previous?.relayId === relayId ? previous.relayVersion : '',
    deployedAt: new Date().toISOString(),
    complete: false,
  };
  const persist = () => {
    const config = readRelayConfig();
    const old = config.deployments.find((deployment) => deployment.sshHostId === input.sshHostId) ?? null;
    let replacedActive = false;
    if (old && old.relayId !== relayId) {
      replacedActive = config.active?.relayId === old.relayId;
      if (replacedActive) {
        stopPairing();
        config.active = null;
      }
      removeRelayIdentity(old.relayId);
    }
    if (!reuse) writeRelaySecrets(relayId, secrets);
    const preserveCompleted = Boolean(old && old.relayId === relayId && old.complete);
    if (!preserveCompleted) writeRelayConfig({ ...config, deployments: withDeployment(config.deployments, record) });
    if (deployJob) deployJob = { ...deployJob, serverChanged: true };
    if (replacedActive) restartDeviceLinkForRelayChange();
  };
  const markUpdateIncomplete = () => {
    const config = readRelayConfig();
    const old = findDeployment(config, relayId);
    if (!old?.complete || old.updateIncomplete) return;
    writeRelayConfig({
      ...config,
      deployments: withDeployment(config.deployments, { ...old, updateIncomplete: true }),
    });
  };
  const plan: DeployJobPlan = {
    action,
    steps: [...RELAY_DEPLOY_STEPS],
    target: { sshHostId: input.sshHostId, address: input.address, name: input.name, baseUrl },
    relayId,
    serverChanged: false,
  };
  runDeployJob(plan, async (onStep, assertOwner, onProgress) => {
    const sharingAuth = await sharingAuthConfig(); assertOwner();
    const { relayVersion } = await deployRelayToServer({
      sshHostId: input.sshHostId,
      address: input.address,
      baseUrl,
      replaceExisting: input.replaceExisting,
      init,
      agentNetBootstrap: () => {
        assertOwner(); return ensureOwnerAgentNetBootstrap(relayId, input.name);
      },
      agentNetAuthIssuer: sharingAuth.issuer, agentNetAuthRegion: sharingAuth.region, agentNetAuthPeer: sharingAuth.peers?.[0],
      verifyAgentNet: async (baseUrl) => { assertOwner(); await agentNetClientForRelay(relayId, baseUrl).directory(); assertOwner(); },
      preferMirror: providerShareLinkApp() === 'cindycn',
      onStep: (step) => {
        assertOwner();
        if (UPDATE_TOUCHED_STEPS.has(step)) markUpdateIncomplete();
        onStep(step);
      },
      onProgress,
      assertCurrent: assertOwner,
      onServerChange: () => {
        assertOwner();
        persist();
      },
    });
    onStep('finish');
    const config = readRelayConfig();
    const name = deployJob?.relayId === relayId && deployJob.target ? deployJob.target.name : record.name;
    const done: RelayDeployment = { ...record, name, relayVersion, deployedAt: new Date().toISOString(), complete: true };
    const inUse = config.active?.relayId === relayId;
    writeRelayConfig({
      ...config,
      deployments: withDeployment(config.deployments, done),
      ...(inUse ? { active: deploymentActive(done) } : {}),
    });
    if (inUse) restartDeviceLinkForRelayChange();
  });
  return { state: getState() };
}

function ownedDeployment(relayId: string): RelayDeployment | null {
  const deployment = findDeployment(readRelayConfig(), relayId);
  if (!deployment?.complete || !authManager.getCurrentUserId()) return null;
  const secrets = readRelaySecrets(relayId, { fresh: true });
  return secrets?.credential.trim() && relayPublicKeyOf(crypto, secrets.seed) === deployment.ownerPublicKey
    ? deployment : null;
}

async function exportAgentNetBootstrap(relayId: string): Promise<CommandResult> {
  const assertOwner = captureOwner();
  const notReady = requireReady();
  if (notReady) return { state: getState(), error: notReady };
  const original = ownedDeployment(relayId);
  if (!original) return { state: getState(), error: 'NOT_OWNER' };
  let destination;
  try {
    destination = await dialog.showSaveDialog({ defaultPath: 'agent-net-bootstrap.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
  } catch {
    return { state: getState(), error: 'BOOTSTRAP_SAVE_FAILED' };
  }
  assertOwner();
  if (destination.canceled || !destination.filePath) return { state: getState() };
  const deployment = ownedDeployment(relayId);
  if (!deployment || deployment.ownerPublicKey !== original.ownerPublicKey) return { state: getState(), error: 'NOT_OWNER' };
  let bootstrap;
  try {
    bootstrap = ensureOwnerAgentNetBootstrap(relayId, deployment.name);
  } catch {
    return { state: getState(), error: 'NOT_OWNER' };
  }
  const { networkId, name, rootPublicKey, ownerCertificate } = bootstrap;
  const { v, subject, deviceId, signingKey, transportKey, role, issuedAt, expiresAt, serial, signature } = ownerCertificate;
  if (networkId !== 'private:' + relayId || rootPublicKey !== deployment.ownerPublicKey || ownerCertificate.networkId !== networkId
    || role !== 'owner' || subject !== authManager.getCurrentUserId() || deviceId !== authManager.getDeviceId()) {
    return { state: getState(), error: 'NOT_OWNER' };
  }
  try {
    fs.writeFileSync(destination.filePath, JSON.stringify({ networkId, name, rootPublicKey,
      ownerCertificate: { v, networkId, subject, deviceId, signingKey, transportKey, role, issuedAt, expiresAt, serial, signature },
    }, null, 2), { mode: 0o600 });
  } catch {
    return { state: getState(), error: 'BOOTSTRAP_SAVE_FAILED' };
  }
  return { state: getState() };
}

function upgradeDeployment(relayId: string): CommandResult {
  const deployment = findDeployment(readRelayConfig(), relayId);
  if (!deployment) return { state: getState(), error: 'NO_DEPLOYMENT' };
  return deploy({ sshHostId: deployment.sshHostId, address: deployment.address, name: deployment.name, replaceExisting: false }, 'upgrade');
}

function uninstallDeployment(relayId: string, removeData: boolean): CommandResult {
  const notReady = requireReady();
  if (notReady) return { state: getState(), error: notReady };
  if (deployJob?.status === 'running') return { state: getState(), error: 'BUSY' };
  const deployment = findDeployment(readRelayConfig(), relayId);
  if (!deployment) return { state: getState(), error: 'NO_DEPLOYMENT' };
  const target = { sshHostId: deployment.sshHostId, address: deployment.address, name: deployment.name, baseUrl: deployment.baseUrl };
  runDeployJob({ action: 'uninstall', steps: [...RELAY_UNINSTALL_STEPS], target, relayId, serverChanged: true }, async (onStep, assertOwner) => {
    await uninstallRelayFromServer(deployment.sshHostId, deployment, removeData, onStep, assertOwner);
    onStep('finish');
    forgetDeploymentLocally(deployment, removeData);
  });
  return { state: getState() };
}

function forgetDeploymentLocally(deployment: RelayDeployment, removeIdentity: boolean): void {
  const config = readRelayConfig();
  const wasActive = config.active?.relayId === deployment.relayId;
  if (wasActive) stopPairing();
  if (removeIdentity) removeRelayIdentity(deployment.relayId);
  writeRelayConfig({
    ...config,
    active: wasActive ? null : config.active,
    deployments: removeIdentity
      ? config.deployments.filter((item) => item.relayId !== deployment.relayId)
      : config.deployments.map((item) => {
          if (item.relayId !== deployment.relayId) return item;
          const { updateIncomplete: _ignored, ...rest } = item;
          return { ...rest, complete: false };
        }),
  });
  if (wasActive) restartDeviceLinkForRelayChange();
}

function forgetDeployment(relayId: string): CommandResult {
  const deployment = findDeployment(readRelayConfig(), relayId);
  if (!deployment) return { state: getState(), error: 'NO_DEPLOYMENT' };
  if (deployJob?.status === 'running') return { state: getState(), error: 'BUSY' };
  forgetDeploymentLocally(deployment, true);
  if (deployJob?.relayId === relayId) deployJob = null;
  return { state: getState() };
}

async function useDeployment(relayId: string): Promise<CommandResult> {
  const assertOwner = captureOwner();
  const notReady = requireReady();
  if (notReady) return { state: getState(), error: notReady };
  const config = readRelayConfig();
  const deployment = findDeployment(config, relayId);
  if (!deployment?.complete || !readRelaySecrets(deployment.relayId)) return { state: getState(), error: 'NO_DEPLOYMENT' };
  if (config.active?.relayId === relayId) return { state: getState() };
  localRelaySaveEpoch += 1;
  if (config.host.enabled) await stopHost(false);
  assertOwner();
  await leaveCurrent();
  assertOwner();
  writeRelayConfig({ ...readRelayConfig(), active: deploymentActive(deployment), host: { ...readRelayConfig().host, enabled: false } });
  restartDeviceLinkForRelayChange();
  return { state: getState() };
}

function renameDeployment(relayId: string, name: string): CommandResult {
  const notReady = requireReady();
  if (notReady) return { state: getState(), error: notReady };
  const config = readRelayConfig();
  if (!findDeployment(config, relayId)) return { state: getState(), error: 'NO_DEPLOYMENT' };
  writeRelayConfig({
    ...config,
    active: config.active?.relayId === relayId ? { ...config.active, name } : config.active,
    deployments: config.deployments.map((deployment) => (deployment.relayId === relayId ? { ...deployment, name } : deployment)),
  });
  if (deployJob?.relayId === relayId && deployJob.target) deployJob = { ...deployJob, target: { ...deployJob.target, name } };
  return { state: getState() };
}

async function checkServer(sshHostId: string): Promise<CommandResult> {
  const notReady = requireReady();
  if (notReady) return { state: getState(), error: notReady };
  const assertOwner = captureOwner();
  const identity = readRelayConfig().deployments.find((deployment) => deployment.sshHostId === sshHostId) ?? null;
  let check: SelfHostedRelayServerCheck;
  try {
    check = { sshHostId, ok: true, ...(await checkRelayServer(sshHostId, identity, assertOwner)) };
  } catch (error) {
    if (error instanceof RelayOperationExpired) throw error;
    check = error instanceof RelayDeployError
      ? { sshHostId, ok: false, error: error.code, ...(error.detail ? { detail: error.detail } : {}) }
      : { sshHostId, ok: false, error: 'DEPLOY_FAILED', ...(error instanceof Error ? { detail: error.message.slice(0, 300) } : {}) };
  }
  assertOwner();
  log.info('relay server checked', check.ok ? { ok: true, plan: check.plan, existing: check.existing } : { ok: false, code: check.error });
  return { state: getState(), check };
}

const countOf = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined);

async function deploymentStatus(relayId: string): Promise<CommandResult> {
  const notReady = requireReady();
  if (notReady) return { state: getState(), error: notReady };
  const assertOwner = captureOwner();
  const deployment = findDeployment(readRelayConfig(), relayId);
  if (!deployment?.complete) return { state: getState(), error: 'NO_DEPLOYMENT' };
  const secrets = readRelaySecrets(deployment.relayId);
  if (!secrets) return { state: getState(), deploymentStatus: { online: false } };
  let status: SelfHostedRelayDeploymentStatus = { online: false };
  try {
    const res = await fetch(`${deployment.baseUrl}/api/device-link/relay/admin/status`, {
      headers: { authorization: `CindyRelay ${secrets.credential}` },
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok && body?.relayId === deployment.relayId) {
      status = {
        online: true,
        devices: countOf(body.devices),
        onlineDevices: countOf(body.online),
        certificateExpiresAt: typeof body.certificateExpiresAt === 'string' ? body.certificateExpiresAt : null,
      };
      try {
        const info = await fetch(`${deployment.baseUrl}/api/agent-net/info`, { signal: AbortSignal.timeout(5_000) });
        const features = info.ok ? ((await info.json()) as { features?: unknown }).features : null;
        status = { ...status, agentNet: info.ok && Array.isArray(features), tenants: Array.isArray(features) && features.includes('tenants-v1') };
        if (info.status === 404) status = { ...status, agentNet: false, tenants: false };
      } catch {
      }
    }
  } catch {
    status = { online: false };
  }
  assertOwner();
  return { state: getState(), deploymentStatus: status };
}

async function writeAgentNetSetting<K extends 'agentNetEnabled' | 'agentNetOnlyEncrypted' | 'agentNetChangedBy' | 'agentNetPendingSwitch' | 'agentNetRemoved'>(
  key: K, value: DeviceLinkSettings[K], assertOwner = captureOwner(),
): Promise<void> {
  await updateDeviceLinkSetting(key, () => { assertOwner(); return value; });
}

async function applyAgentNet(enabled: boolean): Promise<CommandResult> {
  const notReady = enabled ? requireReady() : null;
  if (notReady) return { state: getState(), error: notReady };
  const assertOwner = captureOwner();
  const previous = readDeviceLinkSettings().agentNetEnabled === true;
  if (previous === enabled) return { state: getState() };
  await hostRoute?.reclaim(); assertOwner();
  await writeAgentNetSetting('agentNetEnabled', enabled, assertOwner); assertOwner();
  if (readDeviceLinkSettings().agentNetRemoved) { await writeAgentNetSetting('agentNetRemoved', false, assertOwner); assertOwner(); }
  try {
    if (!hostClientMode && readRelayConfig().host.enabled) {
      await startHost(readRelayConfig()); assertOwner();
      if (!host) throw new Error('AGENT_NET_HOST_START_FAILED');
    }
  } catch (error) {
    if (error instanceof RelayOperationExpired) throw error;
    const reason = hostError ?? 'START_FAILED';
    await writeAgentNetSetting('agentNetEnabled', previous, assertOwner); assertOwner();
    if (!hostClientMode && readRelayConfig().host.enabled) { await startHost(readRelayConfig()); assertOwner(); }
    restartDeviceLinkForRelayChange();
    return { state: getState(), error: reason };
  }
  restartDeviceLinkForRelayChange();
  return { state: getState() };
}

async function rejoinRemovedDeviceBeforeEnable(assertOwner: () => void): Promise<AgentNetSwitchRejoin | null> {
  if (readDeviceLinkSettings().agentNetEnabled === true || requireReady() || !(await officialAgentNetRemoved())) return null;
  assertOwner();
  let outcome: AgentNetSwitchRejoin;
  try {
    const { agentNet } = await rejoinThisDevice({ agentNet: true });
    outcome = agentNet === 'rejoined' ? 'rejoined' : 'agent-net-unavailable';
    if (agentNet !== 'rejoined') log.warn(`agent-net rejoin before enabling: ${agentNet}`);
  } catch (error) {
    assertOwner();
    log.warn('agent-net rejoin before enabling failed; this device stays on Device Link', error);
    outcome = error instanceof Error && error.message === 'DEVICE_REJOIN_UNSUPPORTED' ? 'unsupported' : 'failed';
  }
  assertOwner();
  return outcome;
}

async function turnOffAgentNetAfterRemoval(): Promise<void> {
  const assertOwner = captureOwner();
  const change = async () => {
    assertOwner();
    if (readDeviceLinkSettings().agentNetEnabled !== true) return true;
    const result = await applyAgentNet(false); assertOwner();
    if (result.error) return false;
    await writeAgentNetSetting('agentNetRemoved', true, assertOwner); assertOwner();
    log.warn('agent-net turned off: this computer was removed from the account; turning it on again rejoins');
    return true;
  };
  if (readDeviceLinkSettings().agentNetEnabled !== true) return;
  if (remoteSwitch) await remoteSwitch.onLocalChange(change); else await change();
  emitChanged();
}

let remoteSwitch: AgentNetRemoteSwitch | null = null;

function agentNetSwitchDisableBlock(): AgentNetSwitchDisableBlock | null {
  if (isAgentNetOnlyRelay(activeSelfHostedRelay())) return 'V2_ONLY_RELAY';
  const settings = readDeviceLinkSettings();
  return settings.agentNetEnabled === true && settings.agentNetOnlyEncrypted === true ? 'ENCRYPTION_REQUIRED' : null;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function installAgentNetRemoteSwitch(): void {
  if (remoteSwitch) return;
  const switchLog = createLogger('agent-net:remote-switch');
  remoteSwitch = createAgentNetRemoteSwitch({
    captureScope: captureOwner,
    readSettings: readDeviceLinkSettings,
    disableBlock: agentNetSwitchDisableBlock,
    writeChangedBy: async (value) => {
      await writeAgentNetSetting('agentNetChangedBy', value);
      broadcast(SELF_HOSTED_RELAY_IPC.CHANGED, getState());
    },
    writePending: (value) => writeAgentNetSetting('agentNetPendingSwitch', value),
    readiness: () => {
      const notReady = requireReady();
      if (notReady) return notReady === 'NOT_SIGNED_IN' ? 'NOT_SIGNED_IN' : 'SECURE_STORAGE_UNAVAILABLE';
      const relay = activeSelfHostedRelay();
      const canBootstrapHere = relay?.role === 'owner' && activeRelayOrigin() === 'host' && readRelayConfig().host.enabled;
      return relay && !readRelaySecrets(relay.relayId)?.agentNet && !canBootstrapHere ? 'RELAY_IDENTITY_MISSING' : null;
    },
    apply: async (enabled) => {
      try {
        const result = await applyAgentNet(enabled);
        emitChanged();
        return result.error ?? null;
      } catch (error) {
        return error instanceof RelayOperationExpired ? 'NOT_SIGNED_IN' : 'START_FAILED';
      }
    },
    linkIsAgentNet: (deviceId) => getDeviceLinkPeerLinks().links.some((link) => link.deviceId === deviceId && link.open && link.encrypted === true),
    now: () => Date.now(),
    pid: process.pid,
    isProcessAlive,
    log: switchLog,
  });
  const service = remoteSwitch;
  const timer = setTimeout(() => {
    void service.recover().catch((error: unknown) => switchLog.warn('recovering an interrupted remote agent-net switch failed', { error: String(error) }));
  }, 3_000);
  timer.unref?.();
}

export function agentNetSwitchRemoteHandler(): { handle(raw: unknown, controllerDeviceId: string, controllerName: string): Promise<unknown> } | null {
  const service = remoteSwitch;
  return service ? { handle: (raw, controllerDeviceId, controllerName) => service.handle(raw, controllerDeviceId, controllerName) } : null;
}

let localPeerAppUpdateHandler: { handle(raw: unknown, controllerDeviceId: string, controllerName: string): Promise<unknown> } | null = null;

export function setLocalPeerAppUpdateHandler(
  handler: { handle(raw: unknown, controllerDeviceId: string, controllerName: string): Promise<unknown> } | null,
): void {
  localPeerAppUpdateHandler = handler;
}

async function askPeerAppUpdate(deviceId: string, request: PeerAppUpdateRequest): Promise<PeerAppUpdateReply> {
  try {
    const reply = await remoteBackgroundInvoke(deviceId, PEER_APP_UPDATE_CHANNEL, [request]);
    return reply.ok
      ? { ok: true, result: reply.result }
      : { ok: false, code: reply.error.code, message: reply.error.message };
  } catch (error) {
    const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'NOT_CONNECTED';
    return { ok: false, code, message: error instanceof Error ? error.message : 'unavailable' };
  }
}

async function askSelfAppUpdate(request: PeerAppUpdateRequest): Promise<PeerAppUpdateReply> {
  const handler = localPeerAppUpdateHandler;
  if (!handler) return { ok: false, code: 'IPC_ERROR', message: '[PEER_APP_UPDATE_UNAVAILABLE] not ready yet' };
  try {
    const result = await handler.handle(request, 'self', 'self');
    return { ok: true, result };
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const code = /\bPEER_APP_UPDATE_[A-Z_]+\b/.exec(message)?.[0] ?? 'PEER_APP_UPDATE_UNAVAILABLE';
    return { ok: false, code: 'IPC_ERROR', message: `[${code}] self app update failed` };
  }
}

async function askPeerAgentNet(deviceId: string, request: PeerAgentNetRequest): Promise<PeerAgentNetReply> {
  const controllerBlock = agentNetSwitchDisableBlock();
  if (request.action === 'set' && !request.enabled && controllerBlock) {
    const code = controllerBlock === 'V2_ONLY_RELAY' ? 'AGENT_NET_SWITCH_V2_ONLY_RELAY' : 'AGENT_NET_SWITCH_CONTROLLER_ENCRYPTION_REQUIRED';
    return { ok: false, code: 'IPC_ERROR', message: `[${code}] this computer cannot reconnect over Device Link` };
  }
  try {
    const reply = await remoteBackgroundInvoke(deviceId, AGENT_NET_SWITCH_CHANNEL, [request]);
    return reply.ok
      ? { ok: true, result: reply.result, ...(request.action === 'status' ? { controllerBlock: agentNetSwitchDisableBlock() } : {}) }
      : { ok: false, code: reply.error.code, message: reply.error.message };
  } catch (error) {
    const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'NOT_CONNECTED';
    return { ok: false, code, message: error instanceof Error ? error.message : 'unavailable' };
  }
}

function relayOperations(): RelayOperations {
  return {
    async resetCredentials() {
      const assertOwner = captureOwner();
      const blocked = requireReady();
      if (blocked === 'NOT_SIGNED_IN') throwIpcError('PRECONDITION_FAILED', 'Not signed in');
      if (blocked === 'SECURE_STORAGE_UNAVAILABLE') {
        throwIpcError('CREDENTIAL_STORAGE_UNAVAILABLE', 'Secure storage unavailable');
      }
      if (blocked) throwIpcError('PRECONDITION_FAILED', blocked);
      let identityBackedUp = false;
      let vaultsBackedUp = 0;
      try {
        identityBackedUp = await backupUnreadableOfficialAgentNetIdentity(assertOwner);
        assertOwner();
        vaultsBackedUp = backupUnreadableAgentNetSharingVaults();
        assertOwner();
      } catch (error) {
        if (error instanceof RelayOperationExpired || (error instanceof Error && error.message === 'AGENT_NET_OWNER_CHANGED')) {
          throwIpcError('OWNER_CHANGED', 'Account changed while resetting Agent-Net credentials');
        }
        log.warn('failed to back up unreadable local Agent-Net credential files', error);
        throwIpcError('INTERNAL', 'Failed to back up unreadable local Agent-Net credential files');
      }
      clearAgentNetLocalIdentityRefusal();
      let credentialReset: AgentNetCredentialResetOutcome = 'reconnecting';
      if (identityBackedUp && !activeSelfHostedRelay() && readDeviceLinkSettings().agentNetEnabled === true) {
        try {
          const outcome = await rejoinOfficialAgentNet({ force: true });
          assertOwner();
          if (outcome === 'rejoined') credentialReset = 'rejoined';
        } catch (error) {
          if (error instanceof RelayOperationExpired || (error instanceof Error && error.message === 'AGENT_NET_OWNER_CHANGED')) {
            throwIpcError('OWNER_CHANGED', 'Account changed while resetting Agent-Net credentials');
          }
          if ((error as { code?: unknown } | null)?.code === 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL') {
            noteAgentNetReenrollmentApprovalRequired();
            noteAgentNetIdentityRefused('DEVICE_REENROLLMENT_REQUIRES_APPROVAL');
            credentialReset = 'requires-approval';
          } else {
            log.warn('re-enrolling Agent-Net after backing up unreadable identity failed', error);
          }
        }
      }
      log.warn('backed up unreadable local Agent-Net credential files and restarting connection', {
        identityBackedUp,
        vaultsBackedUp,
        credentialReset,
      });
      restartDeviceLinkForRelayChange();
      return { state: getState(), credentialReset };
    },
    async setEncryption(enabled) {
      const assertOwner = captureOwner();
      const change = async () => {
        assertOwner();
        await writeAgentNetSetting('agentNetOnlyEncrypted', enabled, assertOwner); assertOwner();
        restartDeviceLinkForRelayChange();
        return true;
      };
      if (remoteSwitch) await remoteSwitch.onLocalChange(change); else await change();
      assertOwner();
      return { state: getState() };
    },
    async setAgentNet(enabled) {
      const assertOwner = captureOwner();
      let result!: CommandResult;
      let rejoin: AgentNetSwitchRejoin | null = null;
      const change = async () => {
        assertOwner();
        if (enabled) rejoin = await rejoinRemovedDeviceBeforeEnable(assertOwner);
        result = await applyAgentNet(enabled); assertOwner();
        return !result.error;
      };
      if (remoteSwitch) await remoteSwitch.onLocalChange(change); else await change();
      assertOwner();
      return { ...result, state: getState(), ...(rejoin ? { rejoin } : {}) };
    },
    state: getState, peerAgentNet: askPeerAgentNet, peerAppUpdate: askPeerAppUpdate, selfAppUpdate: askSelfAppUpdate,
    enableHost, useOfficial, createJoinLink, decide, revokeTenant,
    join(value) {
      const link = parseRelayJoinLink(value);
      if (!link) return { state: getState(), error: requireReady() ?? 'INVALID_LINK' };
      return startJoin({ kind: 'link', link });
    },
    async refresh() { await Promise.all([refreshAccountRelays(false), refreshTenants()]); },
    joinAccount(deviceId, relayId) {
      const offer = accountOffers.find(item => item.ownerDeviceId === deviceId && item.relayId === relayId);
      if (!offer) return { state: getState(), error: 'RELAY_UNAVAILABLE' };
      return startJoin({ kind: 'account', offer });
    },
    cancelJoin() { cancelJoin(); join = { status: 'idle' }; },
    deploy: command => deploy(command, 'deploy'),
    exportBootstrap: exportAgentNetBootstrap,
    upgrade: upgradeDeployment, uninstall: uninstallDeployment, forget: forgetDeployment,
    use: useDeployment, rename: renameDeployment, checkServer, status: deploymentStatus,
    dismiss() { if (deployJob && deployJob.status !== 'running') deployJob = null; },
  };
}

const relayActions = createRelayActions(relayOperations());
const HOST_CLIENT_ALLOWED_RELAY_COMMANDS: ReadonlySet<string> = new Set([
  'state', 'reset-unreadable-agent-net-credentials', 'set-agent-net-encryption', 'set-agent-net',
  'peer-agent-net', 'peer-app-update', 'self-app-update', 'refresh-account-relays',
]);
let hostClientMode = false;

export function registerSelfHostedRelayIpc(options: { hostClientMode?: boolean } = {}): () => Promise<void> {
  hostClientMode = options.hostClientMode === true;
  const life: RelayLife = { open: true };
  if (relayLife) relayLife.open = false;
  relayLife = life;
  installSelfHostedRelayRouting();
  installAgentNetRemoteSwitch();
  const stopRemovalWatch = onAgentNetRemoved(() => {
    if (!relayAlive(life)) return;
    void turnOffAgentNetAfterRemoval().catch((error: unknown) => {
      if (!(error instanceof RelayOperationExpired)) log.warn('agent-net: could not turn off after removal', error);
    });
  });
  const stopRefusalWatch = onAgentNetIdentityRefusedChange(() => {
    if (relayAlive(life)) emitChanged();
  });
  const stopVaultWatch = onAgentNetSharingVaultUnreadableChange(() => {
    if (relayAlive(life)) emitChanged();
  });
  const assertOpen = () => {
    if (!relayAlive(life)) throwIpcError('PRECONDITION_FAILED', 'Relay settings are closed');
  };
  ipcMain.handle(SELF_HOSTED_RELAY_IPC.COMMAND, async (event, raw: unknown) => {
    const scope = activeOwnerScopeKey(), epoch = ownerEpoch;
    const assertHostClientAllowed = (commandType: SelfHostedRelayCommand['type']) => {
      if (hostClientMode && !HOST_CLIENT_ALLOWED_RELAY_COMMANDS.has(commandType))
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Self-hosted relay is not supported in background service mode');
    };
    const local = () => runRelayCommand(raw, {
      remote: () => !!getDeviceLinkInvokeContext(),
      capture() {
        assertTrustedAppRendererEvent(event);
        const frame = event.senderFrame, runnerEpoch = hostRunnerEpoch;
        return () => {
          assertTrustedAppRendererEvent(event);
          if (frame !== event.senderFrame) throwIpcError('PERMISSION_DENIED', 'Relay settings window changed');
          assertOpen();
          if (runnerEpoch !== hostRunnerEpoch) throwIpcError('PRECONDITION_FAILED', 'The local relay was handed over');
          if (epoch !== ownerEpoch || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new RelayOperationExpired();
        };
      },
      execute: command => {
        assertHostClientAllowed(command.type);
        return dispatchRelayCommand(relayActions, command);
      },
      changed: emitChanged,
    });
    try {
      if (!hostRoute || getDeviceLinkInvokeContext()) return await local();
      assertTrustedAppRendererEvent(event);
      assertOpen();
      if (hostClientMode) {
        const parsed = parseSelfHostedRelayCommand(raw);
        if (!parsed) throwIpcError('INVALID_PARAMS', 'Invalid self-hosted relay command');
        assertHostClientAllowed(parsed.type);
      }
      const result = await hostRoute.command(raw, event, local);
      return hostClientMode ? { ...result, state: { ...result.state, unsupported: true } } : result;
    } catch (error) {
      if (error instanceof RelayOperationExpired) throwIpcError('OWNER_CHANGED', 'Relay settings account changed');
      throw error;
    }
  });

  let lastKey: string | null = null;
  let startDeferred = false;
  let stopping: Promise<void> = Promise.resolve();
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retries = 0;
  const retrySoon = () => {
    retryTimer = setTimeout(sync, 1_000);
    retryTimer.unref?.();
  };
  const reportFailure = (error: unknown) => {
    if (!(error instanceof RelayOperationExpired)) log.warn('relay owner synchronization failed');
  };
  const sync = () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    if (!relayAlive(life)) return;
    const authenticated = authManager.getAuthState().isAuthenticated;
    const ownerId = getActiveAppSession().dataOwnerId;
    if (authenticated && !ownerId && retries++ < 30) {
      retrySoon();
      return;
    }
    retries = 0;
    const key = authenticated && ownerId ? activeOwnerScopeKey() : null;
    if (key === lastKey) {
      if (!startDeferred) return;
      if (isAppSessionBoundaryPending()) {
        retrySoon();
        return;
      }
      startDeferred = false;
      const assertOwner = captureOwner();
      const starting = stopping.then(() => {
        assertOwner();
        return relayAlive(life) ? ensureHost() : undefined;
      });
      stopping = starting.then(() => undefined, () => undefined);
      void starting.finally(() => {
        assertOwner();
        if (relayAlive(life)) rearmReturn();
      }).then(() => { assertOwner(); emitChanged(); }).catch(reportFailure);
      return;
    }
    lastKey = key;
    ownerEpoch += 1;
    if (hostHandoverOwner !== null && hostHandoverOwner !== (getActiveAppSession().dataOwnerId ?? null)) {
      stopWatchingReturn();
      hostHandoverOwner = null;
      hostRunner.resume();
    }
    cancelJoin();
    join = { status: 'idle' };
    stopPairing();
    resetAccountDirectory();
    deployJob = null;
    hostStarting = null;
    startDeferred = key !== null && isAppSessionBoundaryPending();
    if (startDeferred) retrySoon();
    const deferred = startDeferred;
    const assertOwner = captureOwner();
    stopping = stopHost(false);
    const starting = stopping.then(() => {
      assertOwner();
      return key && !deferred && relayAlive(life) ? ensureHost() : undefined;
    });
    if (!deferred) stopping = starting.then(() => undefined, () => undefined);
    void starting.then(() => { assertOwner(); if (!deferred && relayAlive(life)) rearmReturn(); emitChanged(); }).catch(reportFailure);
  };
  sync();
  const stopAuthWatch = authManager.onAuthStateChange(sync);
  const stopInvalidationWatch = onAppSessionInvalidated(() => {
    if (!relayAlive(life)) return;
    ownerEpoch += 1;
    cancelJoin();
    stopPairing();
    resetAccountDirectory();
    deployJob = null;
    setTimeout(sync, 0);
  });
  const stopStableWatch = onAppSessionStable(() => {
    if (!relayAlive(life) || startDeferred) return;
    const assertOwner = captureOwner();
    void stopping.then(() => {
      assertOwner();
      if (!relayAlive(life) || startDeferred) return;
      rearmReturn();
      scheduleOfferSync();
    }).catch(reportFailure);
  });
  return () => {
    const current = relayAlive(life);
    life.open = false;
    if (relayLife === life) { relayLife = null; hostClientMode = false; }
    stopRemovalWatch();
    stopRefusalWatch();
    stopVaultWatch();
    if (!current) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      stopAuthWatch();
      stopInvalidationWatch();
      stopStableWatch();
      return Promise.resolve();
    }
    hostRunnerEpoch += 1;
    hostStarting = null;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    stopAuthWatch();
    stopInvalidationWatch();
    stopStableWatch();
    stopWatchingReturn();
    hostHandoverOwner = null;
    return stopHost(false);
  };
}
