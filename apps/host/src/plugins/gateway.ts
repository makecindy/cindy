import { dispatchPluginTaskOrigin, type NativeTaskOrigin } from './pluginTaskOriginCore.js';
import { createHostPluginPageViews } from './pluginPageTasksCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import type { Session, McpProvider } from '@cindy/maker-core';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import type { LiziMcpProvider, SessionPathAuthorizationRequest } from '@cindy/mcps';
import { createCindyGhostsMcpServer } from 'cindy-tools';
import {
  createGhostGateway,
  type CindyGhostsHostDeps,
  type RemoteGhostCallRequest,
  type RemoteGhostManualRequest,
} from '../../../desktop/src/main/mcp-integrations/ghost.js';
import type { RemoteGhostCallTracker } from '../../../desktop/src/main/cindy-brain/remoteGhostCallBase.js';
import type {
  RemotePluginCallerGuard,
  RemotePluginCallService,
} from '../../../desktop/src/main/device-link/remotePluginCallService.js';
import { createRemotePluginAgent } from '../../../desktop/src/main/mcp-integrations/remotePluginAgent.js';
import { createGhostAttachmentResolver } from '../../../desktop/src/main/mcp-integrations/ghostAttachmentResolveCore.js';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.js';
import { createMcpAppsRuntime } from '../../../desktop/src/main/mcp-apps/runtimeCore.js';
import { createPluginAppRegistry } from '../../../desktop/src/main/mcp-integrations/pluginAppRegistryCore.js';
import { createPluginAppPublisher, pluginAppResult, pluginModelResult } from '../../../desktop/src/main/mcp-apps/pluginCardsCore.js';
import { createMcpAppsService, type McpAppsServicePorts } from '../../../desktop/src/main/mcp-apps/service.js';
import { createNodeMcpAppInvoker } from '../../../desktop/src/main/mcp-apps/operations.js';
import { createHostPluginWindowApps, type HostPluginWindowAppsPorts } from './pluginWindowAppsCore.js';
import { createAppSettingsService } from '../../../desktop/src/main/app-settings/service.js';
import { createPluginSettingsSections, pluginSettingsEntries } from '../../../desktop/src/main/app-settings/plugins.js';
import { stagedAttachmentName } from '../../../desktop/src/main/cindy-media/attachmentFileName.js';
import { chatAttachmentOwnerCacheRoot } from '../../../desktop/src/main/cindy-media/profileCachePaths.js';
import { cleanupStagedAttachments, stagePinnedAttachment } from '../../../desktop/src/main/cindy-media/stagedAttachmentCore.js';
import { mcpAppRetentionV2Enabled } from '../../../desktop/src/main/mcp-apps/retentionV2Flag.js';
import { createAnswerPluginCall, type AnswerPluginCallPorts } from '../../../desktop/src/main/mcp-apps/answerPluginCall.js';
import { extractIpcError } from '../../../desktop/src/shared/ipcError.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { removeCustomMcpToken as removeCustomMcpTokenMutation, writeCustomMcpToken as writeCustomMcpTokenMutation } from './customMcpTokenMutation.js';
import { createMcpAppRevisionKeyStore } from '../../../desktop/src/main/secrets/mcpAppRevisionKeyCore.js';
import {
  MCP_APP_REVISION_KEY_STORAGE_KEY,
  customMcpPendingBackupStorageKey,
  customMcpPendingStorageKey,
  customMcpSecretStorageKey,
} from '../../../desktop/src/shared/providerSecrets.js';
import { createCustomMcpStore } from '../../../desktop/src/main/maker-host/custom-mcp-store.js';
import { createCustomMcpRegistry } from '../../../desktop/src/main/mcp-integrations/custom-mcp-registry.js';
import { appServerRevision } from '../../../desktop/src/main/mcp-apps/host.js';
import { createAppServerProxyFactory } from '../../../desktop/src/main/mcp-apps/serverProxy.js';
import {
  customMcpConnectionBinding,
  type CustomMcpConfig,
  type CustomMcpInitializeIssue,
} from '../../../desktop/src/shared/customMcp.js';
import { createHostCustomMcpOAuth } from './custom-mcp-oauth.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getSessionFsSnapshot } from '../../../desktop/src/main/localDb/sessionFsSnapshot.js';
import { getBotAuthorizationService } from '../../../desktop/src/main/maker-ipc/botAuthorizationService.js';
import { isBotAuthorizationSession } from '../../../desktop/src/main/maker-ipc/botAuthorizationIdentity.js';
import { resolveGhostFsSessionSnapshot } from '../../../desktop/src/main/maker-ipc/ghostFsSessionSnapshot.js';
import type { GhostGrantConfirmBridge } from '../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { hostBlobStore, hostChatAttachments, hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { readDeviceLinkModelSelectionOrigin } from '../../../desktop/src/main/device-link/invoke-context.js';
import type { MaintenanceDrain } from '../maintenance-drain.js';
import type { createHostPluginRuntime } from './runtime.js';
import type { ContributionSessionPublication } from '../agent/wave4/plugin43/contributionExecutionCore.js';
import { createContributionSessionGatewayPorts } from '../agent/wave4/plugin43/contributionSessionGatewayCore.js';
import { liveSessionContribution } from '../assembly/wave4-contribution-live.js';
import { callCindyMedia, readMediaInvocationBinding } from '../../../desktop/src/main/cindy-media/invocationServiceCore.js';
import { hostEnterpriseMedia } from '../agent/byok-media.js';
import { captureHostMediaWriter } from '../agent/media-invocation-runtime.js';
import { createHostEnterpriseMediaGate } from '../agent/wave4/hostEnterpriseMediaCore.js';
import { createHostImageImport } from '../agent/mediaImportCore.js';
import { unsupportedHostMediaNote, unsupportedHostMediaSource } from '../assembly/provider-media.js';
import { createMediaDownloadContextWith } from '../../../desktop/src/main/cindy-media/mediaDownloadApprovalCore.js';
import { isSharedGuestTurnActive } from '../../../desktop/src/main/maker-host/sharedGuestTurnRegistry.js';

interface GatewayOptions {
  maintenance?: Pick<MaintenanceDrain, 'closed' | 'assertAccepting'>;
  runtime: Awaited<ReturnType<typeof createHostPluginRuntime>>;
  profileDir: string;
  ownerId: string;
  version: string;
  credentials: {
    encrypt(value: string): string;
    decrypt(value: string): string;
    read(key: string): string | null;
    write?(key: string, value: string, assertCommit?: () => void): void;
    remove?(key: string, assertCommit?: () => void): void;
    readCiphertext?(key: string): string | null;
    writeCiphertext?(key: string, ciphertext: string, assertCommit?: () => void): void;
  };
  openExternal?(url: string): Promise<void>;
  onProfileHold?(listener: () => void): () => void;
  onCustomMcpChanged?(): void;
  getSession(id: string): Session | undefined;
  restoreSession(id: string, assertCurrent: () => Promise<void>): Promise<Session>;
  fileConfirmation: GhostGrantConfirmBridge;
  requestHostPermission: CindyGhostsHostDeps['requestHostPermission'];
  pluginDevices: NonNullable<CindyGhostsHostDeps['pluginDevices']>;
  cards: Pick<McpAppsServicePorts, 'writeMessage' | 'publishMessage' | 'request' | 'review' | 'send' | 'captureNewInput' | 'allowPendingPage'>;
  composerSnapshots?: HostPluginWindowAppsPorts['composerSnapshots'];
  remotePluginUi?: HostPluginWindowAppsPorts['remote'];
  isProfileHeld?(): boolean;
  profileHoldGeneration?(): number;
  assertWritable?(): void;
  contribution?(): ContributionSessionPublication | null;
  remotePlugins?: {
    getService(): RemotePluginCallService | null;
    captureCaller: RemotePluginCallerGuard;
    tracker?: RemoteGhostCallTracker;
  };
}

type AnswerSession = { remoteHostId?: string | null; workingDir?: string | null; clearedAt?: unknown };

type AnswerGuard = ((confirmed?: AnswerSession) => void) & {
  receipt?: {
    taskOrigin?: NativeTaskOrigin;
    committed: boolean;
    assertTarget(instance: string, revision: string): void;
    assertDeliveryCurrent?(session?: AnswerSession): void;
  };
  reserve?(request: Parameters<GatewayOptions['runtime']['dispatcher']['callGhostTool']>[0]): void;
};

function checkAnswerResult(guard?: AnswerGuard, session?: AnswerSession) {
  if (guard?.receipt?.committed && typeof guard.receipt.assertDeliveryCurrent === 'function')
    guard.receipt.assertDeliveryCurrent(session);
  else guard?.(session);
}

export function createHostAnswerRoute<S extends AnswerSession>(ports: AnswerPluginCallPorts<S>,
  scope = new AsyncLocalStorage<AnswerGuard>()) {
  const calls = createAnswerPluginCall({
    ...ports,
    async assertSession(id) {
      const result = await ports.assertSession(id);
      checkAnswerResult(scope.getStore(), result.session);
      return result;
    },
    authorize(input) {
      const guard = scope.getStore();
      if (!guard) return ports.authorize(input);
      guard();
      guard.receipt?.assertTarget(input.serverId.slice('answer:'.length), input.revision);
      return ports.authorize({ ...input, stillCurrent: () => {
        guard();
        return input.stillCurrent();
      } });
    },
    run(grant, args, signal) {
      const guard = scope.getStore();
      guard?.();
      const receipt = guard?.receipt;
      if (!guard || !receipt) return ports.run(grant, args, signal);
      const { instance, revision, tool, sessionId } = grant;
      receipt.assertTarget(instance, revision);
      let dispatched = false;
      const bound: AnswerGuard = Object.assign((session?: AnswerSession) => guard(session), {
        receipt,
        reserve(request: Parameters<GatewayOptions['runtime']['dispatcher']['callGhostTool']>[0]) {
          if (dispatched || request.sessionId !== sessionId || request.tool !== tool ||
              request.ghostId !== instance || request.signal !== signal) throw new Error('ANSWER_CALL_CHANGED');
          receipt.assertTarget(instance, revision);
          dispatched = true;
        },
      });
      return scope.run(bound, () => ports.run(grant, args, signal));
    },
  });
  return (caller: string, sessionId: string, raw: unknown, guard?: AnswerGuard) => {
    guard?.();
    return guard ? scope.run(guard, () => calls.call(caller, sessionId, raw)) : calls.call(caller, sessionId, raw);
  };
}

export function guardAnswerDispatcher(dispatcher: GatewayOptions['runtime']['dispatcher'], guard?: AnswerGuard) {
  if (!guard) return dispatcher;
  guard();
  return new Proxy(dispatcher, {
    get(target, property, receiver) {
      if (property !== 'callGhostTool') return Reflect.get(target, property, receiver);
      return (request: Parameters<typeof dispatcher.callGhostTool>[0]) => {
        guard();
        if (guard.receipt && !guard.reserve) throw new Error('ANSWER_CALL_CHANGED');
        guard.reserve?.(request);
        const receipt = guard.receipt;
        const send = (call: typeof request) => target.callGhostTool({ ...call, isCurrent: () => {
          guard();
          return request.isCurrent?.() ?? true;
        } });
        const pending = receipt?.taskOrigin
          ? dispatchPluginTaskOrigin(receipt.taskOrigin, target, request, send)
          : send(request);
        if (!receipt) return pending;
        return pending.then(result => {
          if (result.ok && typeof receipt.assertDeliveryCurrent === 'function') receipt.committed = true;
          return result;
        });
      };
    },
  });
}

export function createHostPluginGateway(options: GatewayOptions) {
  const { runtime } = options;
  const imageCache = createImageCacheStore(() => options.profileDir);
  let inFlight = 0;
  let closed = false;
  let closeSettled = false;
  async function trackGatewayOp<T>(work: () => Promise<T>): Promise<T> {
    inFlight += 1;
    try { return await work(); }
    finally { inFlight -= 1; }
  }
  const answerScope = new AsyncLocalStorage<AnswerGuard>();
  const checkAnswer = () => answerScope.getStore()?.();
  const apps = createMcpAppsRuntime();
  const database = getCurrentDbClientSnapshot();
  const customStore = createCustomMcpStore({
    getDbClient() {
      runtime.assertCurrent();
      if (!database || database !== getCurrentDbClientSnapshot()) throw new Error('MCP_APP_OWNER_CHANGED');
      return database.client;
    },
    credentials: { ...options.credentials, assertAvailable: runtime.assertCurrent },
    canUpgradeLegacyHeaders: () => options.isProfileHeld?.() !== true,
    assertWritable: options.assertWritable,
  });
  const customMcpOwnerPrefix = `owner_${dataOwnerStorageKey(options.ownerId)}_`;
  const customMcpTokenKey = (id: string) =>
    `${customMcpOwnerPrefix}${customMcpSecretStorageKey(id)}`;
  const customMcpTokenPendingKey = (id: string) =>
    `${customMcpOwnerPrefix}${customMcpPendingStorageKey(id)}`;
  const customMcpTokenBackupKey = (id: string) =>
    `${customMcpOwnerPrefix}${customMcpPendingBackupStorageKey(id)}`;
  const customMcpTokenReadOverrides = new Map<string, {
    value: string | null;
    committedValue: string | null;
    committed: boolean;
  }>();
  const releaseCommittedCustomMcpTokenOverrides = () => {
    for (const [key, override] of customMcpTokenReadOverrides) {
      if (override.committed) customMcpTokenReadOverrides.delete(key);
    }
  };
  const customMcpTokenLog = createLogger('host-custom-mcp-token');
  const customMcpTokenLogAt = new Map<string, number>();
  const logCustomMcpTokenFailure = (operation: 'write' | 'remove', stage: string, reason: string) => {
    const logKey = `${operation}:${stage}:${reason}`;
    const now = Date.now();
    if (now - (customMcpTokenLogAt.get(logKey) ?? 0) < 60_000) return;
    customMcpTokenLogAt.set(logKey, now);
    customMcpTokenLog.warn('custom mcp token mutation failed', { operation, stage, reason });
  };
  type PendingCustomMcpToken = {
    binding: string | null;
    action: 'write';
    token: string;
  } | {
    binding: string | null;
    action: 'remove';
  };
  const activeCustomMcpTokenMutations = new Set<string>();
  const readPendingRecord = (storageKey: string, strict = false): PendingCustomMcpToken | null => {
    let raw: string | null;
    try {
      raw = options.credentials.read(storageKey);
    } catch {
      if (strict) {
        logCustomMcpTokenFailure('remove', 'pending', 'read_failed');
        throw new Error('MCP_TOKEN_PROMOTION_FAILED');
      }
      return null;
    }
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<PendingCustomMcpToken> | null;
      if (!parsed || (parsed.binding !== null && typeof parsed.binding !== 'string')) {
        if (strict) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
        return null;
      }
      const binding = parsed.binding ?? null;
      if (parsed.action === 'remove') return { binding, action: 'remove' };
      if (parsed.action === 'write' && typeof parsed.token === 'string') {
        return { binding, action: 'write', token: parsed.token };
      }
      if (strict) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
      return null;
    } catch {
      if (strict) {
        logCustomMcpTokenFailure('remove', 'pending', 'parse_failed');
        throw new Error('MCP_TOKEN_PROMOTION_FAILED');
      }
      return null;
    }
  };
  const dropPendingRecord = (storageKey: string): boolean => {
    try {
      options.credentials.remove?.(storageKey);
      return true;
    } catch {
      logCustomMcpTokenFailure('remove', 'pending', 'remove_failed');
      return false;
    }
  };
  const readRawCredential = (storageKey: string): string | null => {
    if (options.credentials.readCiphertext) return options.credentials.readCiphertext(storageKey);
    const value = options.credentials.read(storageKey);
    return value === null ? null : options.credentials.encrypt(value);
  };
  const writeRawCredential = (storageKey: string, raw: string): void => {
    if (options.credentials.writeCiphertext) {
      options.credentials.writeCiphertext(storageKey, raw);
      return;
    }
    if (!options.credentials.write) throw new Error('credential write unavailable');
    options.credentials.write(storageKey, options.credentials.decrypt(raw));
  };
  const credentialExists = (storageKey: string): boolean => {
    try {
      return readRawCredential(storageKey) !== null;
    } catch {
      return true;
    }
  };
  const tokenMutationDeps = () => ({
    credentials: options.credentials,
    assertCurrent: () => runtime.assertCurrent(),
    assertWritable: options.assertWritable,
    onFailure: logCustomMcpTokenFailure,
  });
  const applyCustomMcpTokenPayload = (key: string, pending: PendingCustomMcpToken): boolean => {
    const rollback = pending.action === 'write'
      ? writeCustomMcpTokenMutation(tokenMutationDeps(), key, pending.token)
      : removeCustomMcpTokenMutation(tokenMutationDeps(), key);
    return Boolean(rollback);
  };
  const applyPendingCustomMcpToken = (id: string): boolean => {
    const pending = readPendingRecord(customMcpTokenPendingKey(id));
    if (!pending) return false;
    const key = customMcpTokenKey(id);
    if (!applyCustomMcpTokenPayload(key, pending)) return false;
    if (dropPendingRecord(customMcpTokenPendingKey(id))) {
      dropPendingRecord(customMcpTokenBackupKey(id));
    }
    return true;
  };
  const resolvePendingCustomMcpTokens = (configs: readonly CustomMcpConfig[]): void => {
    for (const config of configs) {
      const key = customMcpTokenKey(config.id);
      if (activeCustomMcpTokenMutations.has(key)) continue;
      const binding = customMcpConnectionBinding(config);
      const pending = readPendingRecord(customMcpTokenPendingKey(config.id), true);
      const backupExists = credentialExists(customMcpTokenBackupKey(config.id));
      if (!pending) {
        if (backupExists && !dropPendingRecord(customMcpTokenBackupKey(config.id))) {
          throw new Error('MCP_TOKEN_PROMOTION_FAILED');
        }
        continue;
      }
      const backup = backupExists ? readPendingRecord(customMcpTokenBackupKey(config.id), true) : null;
      if (backupExists && !backup) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
      const chosen = pending.binding === binding
        ? pending
        : backup && backup.binding === binding ? backup : null;
      if (!chosen) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
      if (!applyCustomMcpTokenPayload(key, chosen)) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
      if (!dropPendingRecord(customMcpTokenPendingKey(config.id))) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
      if (backupExists && !dropPendingRecord(customMcpTokenBackupKey(config.id))) {
        throw new Error('MCP_TOKEN_PROMOTION_FAILED');
      }
      const override = customMcpTokenReadOverrides.get(key);
      if (override) {
        override.committed = true;
        override.committedValue = chosen.action === 'write' ? chosen.token : null;
      }
    }
  };
  const readCustomMcpToken = (id: string) => {
    runtime.assertCurrent();
    const key = customMcpTokenKey(id);
    if (customMcpTokenReadOverrides.has(key)) return customMcpTokenReadOverrides.get(key)?.value ?? null;
    return options.credentials.read(key);
  };
  const readCustomMcpTokenCommitted = (id: string): string | null => {
    runtime.assertCurrent();
    const key = customMcpTokenKey(id);
    const override = customMcpTokenReadOverrides.get(key);
    if (override) {
      if (override.committed) return override.committedValue;
      if (!activeCustomMcpTokenMutations.has(key)) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
      return override.value;
    }
    if (credentialExists(customMcpTokenPendingKey(id)) || credentialExists(customMcpTokenBackupKey(id))) {
      throw new Error('MCP_TOKEN_PROMOTION_FAILED');
    }
    return readCustomMcpToken(id);
  };
  const assertWritable = () => {
    runtime.assertCurrent();
    options.assertWritable?.();
  };
  const assertOwnerDbCurrent = () => {
    runtime.assertCurrent();
    if (!database || database !== getCurrentDbClientSnapshot()) throw new Error('MCP_APP_OWNER_CHANGED');
  };
  const initializeIssues = new WeakMap<object, { owner: object; revision: string; issue: CustomMcpInitializeIssue }>();
  const readInitializeIssue = (id: string): CustomMcpInitializeIssue | undefined => {
    if (!runtime.current() || !database || database !== getCurrentDbClientSnapshot()) return undefined;
    const registration = apps.appServerRegistration(id);
    const entry = registration && initializeIssues.get(registration);
    if (!entry || entry.owner !== database) return undefined;
    const config = apps.readAppServer(id);
    if (config && appServerRevision(config) === entry.revision) return entry.issue;
    initializeIssues.delete(registration);
    return undefined;
  };
  const customOAuth = createHostCustomMcpOAuth({
    ownerId: options.ownerId,
    credentials: options.credentials,
    readCustomMcpToken,
    readCommittedToken: readCustomMcpTokenCommitted,
    getCustomMcpServer: (id) => customStore.getCustomMcpServer(id),
    openExternal: options.openExternal,
    isCurrent: () => runtime.current() && Boolean(database && database === getCurrentDbClientSnapshot()),
    assertCurrent: assertOwnerDbCurrent,
    isProfileHeld: () => options.isProfileHeld?.() === true,
    profileHoldGeneration: () => options.profileHoldGeneration?.() ?? 0,
    assertWritable,
    onProfileHold: options.onProfileHold,
    onRelogin: options.onCustomMcpChanged,
  });
  const custom = createCustomMcpRegistry({
    ...apps,
    listCustomMcpServers: async () => {
      const configs = await customStore.listCustomMcpServers(); runtime.assertCurrent(); return configs;
    },
    oauth: customOAuth.oauthFor,
    readCustomMcpToken,
    resolvePendingMcpTokens: resolvePendingCustomMcpTokens,
    onProvidersRefreshed: releaseCommittedCustomMcpTokenOverrides,
    createAppServerProxy: createAppServerProxyFactory({
      ...apps,
      reportInitialize(owner, registration, id, revision, issue) {
        if (!registration || apps.appServerRegistration(id) !== registration) return;
        const previous = initializeIssues.get(registration);
        if (issue) {
          if (previous?.owner === owner && previous.revision === revision
              && previous.issue.category === issue.category && previous.issue.httpStatus === issue.httpStatus) return;
          initializeIssues.set(registration, { owner, revision, issue });
        } else if (!initializeIssues.delete(registration)) return;
        if (runtime.current()) options.onCustomMcpChanged?.();
      },
    }),
  });
  const registry = createPluginAppRegistry(apps.replacePluginAppServers);
  const key = `owner_${dataOwnerStorageKey(options.ownerId)}_${MCP_APP_REVISION_KEY_STORAGE_KEY}`;
  const revisionKey = createMcpAppRevisionKeyStore({
    filePath: () => { runtime.assertCurrent(); return path.join(options.profileDir, 'safe-storage', `${key}.enc`); },
    available: runtime.current,
    read: () => { runtime.assertCurrent(); return options.credentials.read(key); },
    encrypt: value => { runtime.assertCurrent(); return options.credentials.encrypt(value); },
  });
  const onPluginInteraction = (id: string) => runtime.recordPluginCall(id, 'interaction');
  const currentOwner = () => runtime.current() ? getCurrentDbClientSnapshot() ?? undefined : undefined;
  const readHostUi: HostPluginWindowAppsPorts['readHostUi'] = id => registry.readPluginHostUi(id) ?? undefined;
  const windowApps = createHostPluginWindowApps({
    onPluginInteraction,
    service: () => service,
    currentOwner,
    readHostUi,
    remote: options.remotePluginUi,
    snapshot: (...args) => runtime.nativeUi.snapshot(...args),
    composerSnapshots: options.composerSnapshots,
    settings: (input, assertCurrent) => createAppSettingsService(createPluginSettingsSections(
      pluginSettingsEntries(registry.listPluginHostUi(), readHostUi), {
        readStrict: instance => runtime.kv.readStrict(instance),
        write(instance, value) {
          assertWritable();
          runtime.kv.write(instance, value);
          runtime.authorization.changes.emit(instance, { source: 'kv' });
        },
      }))(input, assertCurrent),
    attachments: {
      stage: (ownerId, name, bytes) => stagePinnedAttachment(options.profileDir, chatAttachmentOwnerCacheRoot(options.profileDir, ownerId),
        stagedAttachmentName(name), { expectedSize: BigInt(bytes.byteLength), copyTo: file => file.writeFile(bytes), assertWritable }),
      ingestImage: (owner, buffer, mimeType) => hostChatAttachments.ingestChatImageBuffer(
        { buffer, mimeType, assertStillValid: assertWritable }, owner.client.drizzle),
      cleanup: (ownerId, file) => cleanupStagedAttachments(options.profileDir, chatAttachmentOwnerCacheRoot(options.profileDir, ownerId),
        [file], () => { assertWritable(); return true; }),
    },
    openSession: id => pageViews.bind(id),
    assertCurrent: () => runtime.assertCurrent(),
    assertAccepting: () => { options.maintenance?.assertAccepting(); },
    hold: { held: () => options.isProfileHeld?.() === true, generation: () => options.profileHoldGeneration?.() ?? 0 },
    track: trackGatewayOp,
  });
  const service: ReturnType<typeof createMcpAppsService> = createMcpAppsService({
    onPluginInteraction,
    ...options.cards,
    localPluginEnvironment: windowApps.environment,
    downloadFile: windowApps.downloadFile,
    composerDrag: windowApps.composerDrag,
    composerCaller: windowApps.composerCaller,
    hasComposerAttachment: windowApps.hasComposerAttachment,
    sendComposerAttachment: windowApps.sendComposerAttachment,
    retentionV2: mcpAppRetentionV2Enabled,
    paused: () => options.isProfileHeld?.() === true,
    currentOwner,
    readAppServer: apps.readAppServer,
    getMcpAppRevisionKey: revisionKey.get,
    pluginFiles: runtime.files,
  });
  const { host, assertSession, authorizeCall } = service;
  apps.setMcpAppsHost(host);
  const { contributionSource, contributionOwnerKey, assertContributionOwner, contributionAccountAllowed } =
    createContributionSessionGatewayPorts(options.contribution ?? liveSessionContribution,
      (id, instanceId) => hostDeps.getLiveSessionGrantState?.(id, instanceId));
  const captureMediaWriter = (assertMediaWritable?: () => void) =>
    captureHostMediaWriter(() => options.profileHoldGeneration?.() ?? 0, assertMediaWritable);
  const enterpriseMedia = createHostEnterpriseMediaGate({
    invoke: (request, context, sessionId, resolveOptions) =>
      callCindyMedia(request, context, sessionId, undefined, undefined, resolveOptions),
    readBinding: (invocationId, context) => readMediaInvocationBinding(invocationId, context),
    enterprise: hostEnterpriseMedia,
    unsupportedSource: unsupportedHostMediaSource,
    unsupportedNote: unsupportedHostMediaNote,
    captureWriter: () => captureMediaWriter(),
    assertWritable,
  });
  const remoteGhostCallTracker = options.remotePlugins?.tracker;
  const gateway = createGhostGateway({
    publishPluginAppResult: createPluginAppPublisher(apps), pluginModelResult,
    getBotAuthorizationService, isBotAuthorizationSession, getSessionFsSnapshot,
    getGhostCardService: () => runtime.cards,
    getGhostManager: () => runtime.manager,
    prepareAgentPluginUninstall: (...args) => runtime.prepareAgentPluginUninstall(...args),
    createRemotePluginAgent,
    listInstalledGhostsAsync: runtime.list,
    onManualRead: onPluginInteraction,
    getGhostPipeDispatcher: () => guardAnswerDispatcher(runtime.dispatcher, answerScope.getStore()),
    getGhostSetupAssessment: runtime.authorization.assess,
    ...(remoteGhostCallTracker ? { getRemoteGhostCallTracker: () => remoteGhostCallTracker } : {}),
    getRemotePluginCallService: () => options.remotePlugins?.getService() ?? null,
    captureRemotePluginCaller: options.remotePlugins?.captureCaller,
    captureGhostMutationOwnerForMcp: runtime.captureMutationOwner,
    acquireGhostMutationLeaseForMcp: runtime.acquireMutationLease,
    createTaskInstallConsentPrompt: (...args) => runtime.forgeInstall.createTaskInstallConsentPrompt(...args),
    ghostForgeForbiddenRootDirs: () => runtime.forgeInstall.ghostForgeForbiddenRootDirs(),
    installOrUpdateLocalGhostPackageFromForge: (...args) => runtime.forgeInstall.installOrUpdateLocalGhostPackageFromForge(...args),
    isGhostAvailableForActiveSession: id => runtime.current() && runtime.getGhost(id) !== null,
    getGhostHandoffStore: () => runtime.handoff,
    blobStore: hostBlobStore,
    commitMessageMediaRefs: hostChatAttachments.commitMessageMediaRefs,
    resolveGhostAttachmentUrl: createGhostAttachmentResolver(hostBlobStore, imageCache),
    callCindyMedia: enterpriseMedia,
    publishImage: createHostImageImport({
      mimeForExt: hostBlobStore.mimeForExt,
      ingestMedia: hostMediaIngest.ingestMedia,
      captureMediaRefCompensationScope: hostMediaJournal.captureMediaRefCompensationScope,
      isGuestTurn: isSharedGuestTurnActive,
      captureWriter: () => captureMediaWriter(assertWritable),
    }),
    ...(runtime.evaluation ? {
      callEvaluate: runtime.evaluation.callEvaluate,
      readEvaluationImageFile: runtime.evaluation.readEvaluationImageFile,
      resolveEvaluationImage: (url: string) => imageCache.resolveSafe(url),
    } : {}),
    getGhostGrantConfirmBridge: () => options.fileConfirmation,
    getGhostSetupCoordinator: () => runtime.authorization.coordinator,
    readGithubConnection: (...args) => runtime.readGithubConnection(...args),
    startGithubDeviceFlow: (...args) => runtime.startGithubDeviceFlow(...args),
    setupFollowsToolCancellation: true,
    t: runtime.authorization.i18n.t,
    contributionSource, contributionOwnerKey, assertContributionOwner,
  });
  const hostDeps: CindyGhostsHostDeps = {
    getAppVersion: () => options.version,
    requestHostPermission: options.requestHostPermission,
    pluginDevices: options.pluginDevices,
    createMediaDownloadContext(id, instanceId) {
      const session = options.getSession(id);
      if (!session || session.instanceId !== instanceId) return undefined;
      return createMediaDownloadContextWith({
        t: runtime.authorization.i18n.t,
        requestHostInteraction: async (_session, request, signal) =>
          (request.kind === 'permission' && await options.requestHostPermission?.(id, instanceId, request, signal)) || { kind: 'permission', behavior: 'deny' },
      }, session, () => runtime.current() && options.getSession(id) === session);
    },
    getLiveSessionGrantState(id, instanceId) {
      const snapshot = resolveGhostFsSessionSnapshot(options.getSession, id, instanceId);
      if (!snapshot || !runtime.current()) return null;
      return { ...snapshot, permissionMode: permissionModeOrAsk(snapshot.permissionMode), isCurrent: () => runtime.current() && !snapshot.planModeEnabled
        && snapshot.permissionMode !== 'plan' && snapshot.isCurrent?.() === true,
      contributionAccountAllowed: contributionAccountAllowed(id, instanceId) };
    },
  };
  registry.setPluginPageToolRunner(async (grant, args, signal) => {
    const assertCurrent = async (interrupted = false) => {
      const guard = answerScope.getStore();
      const committed = guard?.receipt?.committed === true;
      const checkHost = interrupted || committed ? runtime.assertCurrent : runtime.assertPluginAvailable;
      const verify = committed ? () => checkAnswerResult(guard) : checkAnswer;
      verify(); signal.throwIfAborted(); checkHost(); await grant.assertCurrent();
      verify();
      checkHost(); signal.throwIfAborted();
    };
    await assertCurrent();
    const page = grant.sessionId !== null && (grant.pluginSession === true || Boolean(grant.deviceId));
    const session = grant.sessionId === null || page ? undefined : await options.restoreSession(grant.sessionId, assertCurrent);
    await assertCurrent();
    if (session?.remoteHostId) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
    const context = session ? { sessionId: session.id, sessionInstanceId: session.instanceId,
      agentKind: session.agentKind, workingDir: session.workDir }
      : page ? { sessionId: grant.sessionId!, ...(grant.deviceId ? { deviceId: grant.deviceId } : {}), agentKind: '', workingDir: '' } : undefined;
    const deps = gateway.getCindyGhostsMcpDeps(context, grant.deviceId ? {} : hostDeps, grant);
    const result = await deps.callGhostTool({ ghostId: grant.instance, tool: grant.tool, args, signal });
    await assertCurrent(!result.ok && result.errorCode === 'PLUGIN_DELIVERY_UNKNOWN');
    return result.ok ? pluginAppResult(result.result) : { isError: true,
      content: [{ type: 'text', text: JSON.stringify(result) }] };
  });
  gateway.setPageControlGhostProvider(() => runtime.browserExtensions.getPageControl()?.instanceId ?? null);
  const provider: LiziMcpProvider = {
    name: 'cindy',
    capability: { title: 'Plugins and media', description: 'Discover installed plugins, their tools, accounts and media capabilities.',
      source: 'builtin', discovery: { tool: 'ghost_list' } },
    isEnabled: runtime.current,
    toClaudeSdkConfig: context => {
      runtime.assertCurrent();
      const deps = gateway.getCindyGhostsMcpDeps(context, hostDeps);
      return { type: 'sdk', name: 'cindy', instance: createCindyGhostsMcpServer({
        ...deps,
        callGhostTool: async input => runtime.pluginPauseFailure() ?? deps.callGhostTool(input),
        progressiveDisclosure: context.agentKind === 'codex',
      }) };
    },
  };
  const answerLog = createLogger('host-answer-plugin-call');
  const answer = createHostAnswerRoute({
    assertSession,
    resolveTool: gateway.resolveAgentPluginTool,
    authorize: authorizeCall,
    run: registry.runPluginSurfaceTool,
    log: (message, fields) => answerLog.debug(message, fields),
  }, answerScope);
  const pageViews = createHostPluginPageViews({
    getGhost: id => runtime.getGhost(id),
    ledgerPath: runtime.root('plugin-market', 'ledger.v1.json'),
    readHostUi: id => registry.readPluginHostUi(id),
    currentOwner: () => (runtime.current() && database && database === getCurrentDbClientSnapshot() ? database : undefined),
    revision: config => host.serverRevision(config),
  });
  const unbindPageViews = runtime.bindPluginPageViews(pageViews.resolve, apps.hasActivePluginAppInstance);
  const invokeMcpApp = createNodeMcpAppInvoker(host, () => runtime.assertCurrent(),
    () => readDeviceLinkModelSelectionOrigin() === 'owner', pageViews.bind);
  return {
    provider, host, modelContext: apps.mcpAppModelContext, appServerIds: apps.appServerIds,
    authorizeSessionPath: (request: SessionPathAuthorizationRequest) =>
      gateway.authorizeDesktopSessionPath(request, hostDeps.getLiveSessionGrantState),
    remoteGhostCallTracker,
    listLocalReadyPluginSnapshots: () => gateway.listLocalReadyPluginSnapshots(),
    readRemoteGhostManual: (request: RemoteGhostManualRequest) => gateway.readRemoteGhostManual(request),
    executeRemoteGhostCall: (request: RemoteGhostCallRequest) => gateway.executeRemoteGhostCall(request),
    maintenanceActiveCount: () => (closed ? (closeSettled && inFlight === 0 ? 0 : null) : inFlight),
    rosterPrompt: (ctx: { workingDir?: string }) => (runtime.current() ? gateway.getGhostRosterPrompt(ctx) : ''),
    managedSkills: () => runtime.listManagedSkills(),
    installedPlugins: () => runtime.availableGhosts().map(ghost => ({ id: ghost.manifest.id, enabled: ghost.enabled })),
    customMcp: {
      getBuiltinMcpServerNames: () => custom.getBuiltinMcpServerNames(),
      listRegistrableCustomMcpServers: () => custom.listRegistrableCustomMcpServers(),
      listRuntimeGenerations: () => customStore.listCustomMcpRuntimeGenerations(),
      listCustomMcpServers: async () => {
        const configs = await customStore.listCustomMcpServers();
        runtime.assertCurrent();
        return configs;
      },
      customMcpServerExists: (id: string) => customStore.customMcpServerExists(id),
      createCustomMcpServer: (config: Parameters<typeof customStore.createCustomMcpServer>[0], admit?: () => void) => {
        options.maintenance?.assertAccepting();
        return trackGatewayOp(() => customStore.createCustomMcpServer(config, undefined, admit));
      },
      updateCustomMcpServer: (
        id: string,
        config: Parameters<typeof customStore.updateCustomMcpServer>[1],
        beforeCommit?: () => void | Promise<void>,
      ) => {
        options.maintenance?.assertAccepting();
        return trackGatewayOp(() => customStore.updateCustomMcpServer(id, config, undefined, beforeCommit));
      },
      deleteCustomMcpServer: (id: string) => {
        options.maintenance?.assertAccepting();
        return trackGatewayOp(() => customStore.deleteCustomMcpServer(id));
      },
      refreshCustomMcpProviders: () => trackGatewayOp(() => custom.refreshCustomMcpProviders()),
      readCustomMcpToken,
      hasPendingCustomMcpToken: (id: string) => credentialExists(customMcpTokenPendingKey(id)) || credentialExists(customMcpTokenBackupKey(id)),
      clearCustomMcpTokenState: (id: string) => {
        const key = customMcpTokenKey(id);
        const override = customMcpTokenReadOverrides.get(key);
        if (override) {
          customMcpTokenReadOverrides.set(key, {
            value: override.value,
            committedValue: override.value,
            committed: true,
          });
        }
        dropPendingRecord(customMcpTokenPendingKey(id));
        dropPendingRecord(customMcpTokenBackupKey(id));
      },
      writeCustomMcpToken: (id: string, token: string, binding?: string) => {
        const key = customMcpTokenKey(id);
        let previousReadable: string | null = null;
        try {
          previousReadable = readCustomMcpToken(id);
        } catch {
          previousReadable = null;
        }
        const previousOverride = customMcpTokenReadOverrides.get(key);
        const trimmed = token.trim();
        customMcpTokenReadOverrides.set(key, {
          value: previousReadable,
          committedValue: trimmed,
          committed: false,
        });
        try {
          if (credentialExists(customMcpTokenBackupKey(id))) throw new Error('pending backup exists');
          const previousRaw = readRawCredential(customMcpTokenPendingKey(id));
          if (previousRaw !== null) writeRawCredential(customMcpTokenBackupKey(id), previousRaw);
          else dropPendingRecord(customMcpTokenBackupKey(id));
        } catch {
          logCustomMcpTokenFailure('write', 'pending-backup', 'write_failed');
          if (previousOverride) customMcpTokenReadOverrides.set(key, previousOverride);
          else customMcpTokenReadOverrides.delete(key);
          return null;
        }
        const rollbackPending = writeCustomMcpTokenMutation(
          tokenMutationDeps(),
          customMcpTokenPendingKey(id),
          JSON.stringify({ binding: binding ?? null, action: 'write', token: trimmed }),
        );
        if (!rollbackPending) {
          dropPendingRecord(customMcpTokenBackupKey(id));
          if (previousOverride) customMcpTokenReadOverrides.set(key, previousOverride);
          else customMcpTokenReadOverrides.delete(key);
          return null;
        }
        activeCustomMcpTokenMutations.add(key);
        return {
          commit: () => {
            let applied = false;
            try {
              applied = applyPendingCustomMcpToken(id);
            } finally {
              activeCustomMcpTokenMutations.delete(key);
            }
            if (!applied) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
            const override = customMcpTokenReadOverrides.get(key);
            if (override) override.committed = true;
          },
          release: () => {
            activeCustomMcpTokenMutations.delete(key);
            const override = customMcpTokenReadOverrides.get(key);
            if (override?.committed) customMcpTokenReadOverrides.delete(key);
          },
          rollback: () => {
            activeCustomMcpTokenMutations.delete(key);
            if (!rollbackPending()) return;
            dropPendingRecord(customMcpTokenBackupKey(id));
            if (previousOverride) customMcpTokenReadOverrides.set(key, previousOverride);
            else customMcpTokenReadOverrides.delete(key);
          },
        };
      },
      removeCustomMcpToken: (id: string, binding?: string) => {
        const key = customMcpTokenKey(id);
        const previousOverride = customMcpTokenReadOverrides.get(key);
        customMcpTokenReadOverrides.set(key, { value: null, committedValue: null, committed: false });
        try {
          if (credentialExists(customMcpTokenBackupKey(id))) throw new Error('pending backup exists');
          const previousRaw = readRawCredential(customMcpTokenPendingKey(id));
          if (previousRaw !== null) writeRawCredential(customMcpTokenBackupKey(id), previousRaw);
          else dropPendingRecord(customMcpTokenBackupKey(id));
        } catch {
          logCustomMcpTokenFailure('remove', 'pending-backup', 'write_failed');
          if (previousOverride) customMcpTokenReadOverrides.set(key, previousOverride);
          else customMcpTokenReadOverrides.delete(key);
          return null;
        }
        const rollbackPending = writeCustomMcpTokenMutation(
          tokenMutationDeps(),
          customMcpTokenPendingKey(id),
          JSON.stringify({ binding: binding ?? null, action: 'remove' }),
        );
        if (!rollbackPending) {
          dropPendingRecord(customMcpTokenBackupKey(id));
          if (previousOverride) customMcpTokenReadOverrides.set(key, previousOverride);
          else customMcpTokenReadOverrides.delete(key);
          return null;
        }
        activeCustomMcpTokenMutations.add(key);
        return {
          commit: () => {
            let applied = false;
            try {
              applied = applyPendingCustomMcpToken(id);
            } finally {
              activeCustomMcpTokenMutations.delete(key);
            }
            if (!applied) throw new Error('MCP_TOKEN_PROMOTION_FAILED');
            const override = customMcpTokenReadOverrides.get(key);
            if (override) override.committed = true;
          },
          release: () => {
            activeCustomMcpTokenMutations.delete(key);
            const override = customMcpTokenReadOverrides.get(key);
            if (override?.committed) customMcpTokenReadOverrides.delete(key);
          },
          rollback: () => {
            activeCustomMcpTokenMutations.delete(key);
            if (!rollbackPending()) return;
            dropPendingRecord(customMcpTokenBackupKey(id));
            if (previousOverride) customMcpTokenReadOverrides.set(key, previousOverride);
            else customMcpTokenReadOverrides.delete(key);
          },
        };
      },
      oauthState: (config: CustomMcpConfig) => customOAuth.oauthState(config),
      readInitializeIssue,
      authorizeMcp: (request: Pick<CustomMcpConfig, 'id' | 'url' | 'transport'>, signal?: AbortSignal) => {
        options.maintenance?.assertAccepting();
        return trackGatewayOp(() => customOAuth.authorizeMcp(request, signal));
      },
      forgetMcpOAuth: (id: string, next?: CustomMcpConfig) => {
        options.maintenance?.assertAccepting();
        customOAuth.forgetMcpOAuth(id, next);
      },
    },
    async prepareMcpProviders(providers: McpProvider[]) {
      return trackGatewayOp(async () => {
        runtime.assertCurrent();
        custom.registerCustomMcpArrays(providers);
        await custom.refreshCustomMcpProviders();
        runtime.assertCurrent();
        return providers;
      });
    },
    async refresh(settled?: Awaited<ReturnType<typeof runtime.list>>) {
      return trackGatewayOp(async () => {
        const ghosts = settled ?? await runtime.list(); runtime.assertCurrent();
        registry.refreshPluginApps(ghosts, { find: runtime.getGhost, available: runtime.current,
          evidence: id => runtime.manager.approvedInstallEvidence(id),
          ...(runtime.verifyPluginApp ? { verify: runtime.verifyPluginApp } : {}) });
      });
    },
    invoke: (caller: string, sessionId: string, input: unknown) => {
      options.maintenance?.assertAccepting();
      return trackGatewayOp(() => invokeMcpApp(caller, sessionId, input));
    },
    async answerPluginCall(caller: string, sessionId: string, raw: unknown, guard?: AnswerGuard) {
      options.maintenance?.assertAccepting();
      return trackGatewayOp(async () => {
        guard?.();
        runtime.assertCurrent();
        try {
          return await answer(caller, sessionId, raw, guard);
        } catch (error) {
          const message = error instanceof Error ? (extractIpcError(new Error(error.message))?.message ?? error.message) : '';
          throwIpcError('PRECONDITION_FAILED', /^(?:ANSWER_CALL_[A-Z_]+|MCP_APP_SESSION_UNAVAILABLE)$/.test(message) ? message : 'ANSWER_CALL_FAILED');
        } finally {
          checkAnswerResult(guard);
          runtime.assertCurrent();
        }
      });
    },
    releaseCaller: (caller: string) => host.releaseCaller(caller),
    windowApps: { invoke: windowApps.invoke },
    async close() {
      closed = true;
      unbindPageViews();
      let ok = false;
      try {
        customOAuth.close();
        await host.reset();
        custom.resetCustomMcpRegistry();
        revisionKey.clear();
        ok = true;
      } finally {
        closeSettled = ok;
      }
    },
  };
}
