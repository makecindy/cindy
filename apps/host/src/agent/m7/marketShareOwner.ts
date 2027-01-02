import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { GhostManager } from '../../../../desktop/src/main/cindy-brain/GhostManager.js';
import { createPluginInstanceRegistryStore, pluginInstanceRegistryPath } from '../../../../desktop/src/main/cindy-brain/pluginInstanceRegistry.js';
import { projectPluginPublishingSource } from '../../../../desktop/src/main/cindy-brain/pluginPublishingSource.js';
import { PluginMarketLedger, pluginMarketLedgerRevision } from '../../../../desktop/src/main/plugin-market/ledger.js';
import { marketOperation, refreshMarketCredential, runMarketOperation } from '../../../../desktop/src/main/plugin-market/stage5MarketCatalogCore.js';
import { createLocalMarketSharing, prepareMarketShare, readMarketSharePreview, type MarketSharePorts } from '../../../../desktop/src/main/plugin-market/stage5MarketShareCore.js';
import { ServerApiError, type ApiFetchOptions } from '../../../../desktop/src/main/serverApiClient.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { findInstalledGhostByInstanceId, installedGhostPhysicalRelId } from '../../../../desktop/src/shared/pluginIdentity.js';
import type { LocalPluginShareBinding, ShareOptions, SharePreparation } from '../../../../desktop/src/shared/share.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { hostOutbound } from '../../outbound.mjs';
import type { createHostServerApi } from '../../server-api.js';
import { captureSessionControlLease, type SessionControlAdmission } from '../session-control-admission.js';

interface ShareSources {
  admission: SessionControlAdmission;
  manager(): GhostManager;
  profileHoldGeneration(): number;
  assertWritable(): void;
  endpoints(): { plugin: string; share: string; realm: string; region: 'cn' | 'global'; membership: string };
  token(): string | null;
  refresh(check: () => void): Promise<boolean>;
  request: ReturnType<typeof createHostServerApi>;
  tempRoot: string;
  version: string;
  packaged: boolean;
}

interface Registration {
  document: string;
  caller: number;
  signal: AbortSignal;
  assertCurrent(): void;
}

type Call = Pick<HostIpcHandlerContext, 'owner' | 'callerDocument' | 'assertCallerAuthorized' | 'signal' | 'registerReplyCheck'>;

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'The original plugin sharing context changed');
}

function directoryId(dir: string) {
  const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || !stat.ino) changed();
  return [fs.realpathSync.native(dir), String(stat.dev), String(stat.ino)];
}

export function registerMarketShareOwner(ports: ShareSources, registration: Registration) {
  const { document, caller, signal } = registration;
  const { dataOwnerId, generation, mode } = getActiveAppSession();
  if (!dataOwnerId || !document || !Number.isSafeInteger(caller) || caller <= 0) changed();
  const checkLease = captureSessionControlLease(ports.admission);
  const profile = ports.admission.profile;
  const root = ownerScopedPath(profile, dataOwnerId);
  const manager = ports.manager();
  const tempRoot = ports.tempRoot;
  const roots = () => JSON.stringify([directoryId(profile), directoryId(root), directoryId(tempRoot)]);
  const directories = roots();
  const endpoints = { ...ports.endpoints() };
  const { share, plugin, realm, region, membership } = endpoints;
  const owner = JSON.stringify([dataOwnerId, generation, mode, realm, membership, plugin, share, region]);
  const ledger = new PluginMarketLedger(path.join(root, 'plugin-market', 'ledger.v1.json'));
  const registry = createPluginInstanceRegistryStore(pluginInstanceRegistryPath(path.join(root, 'ghost-install-state')));
  type Invocation = { signal: AbortSignal; ghost?: ReturnType<typeof selected>; issued?: string; verifyInstallation(): void };
  const calls = new AsyncLocalStorage<Invocation>();
  const current = () => calls.getStore() ?? changed();
  const lifetime = new AbortController();
  const retired = AbortSignal.any([signal, lifetime.signal]);
  const checkRegistration = () => {
    retired.throwIfAborted();
    registration.assertCurrent();
    checkLease();
    const session = getActiveAppSession();
    const next = ports.endpoints();
    if (fs.realpathSync.native(getUserDataDir()) !== profile || tempRoot !== ports.tempRoot || roots() !== directories
      || registration.document !== document || registration.caller !== caller || isAppSessionBoundaryPending()
      || session.dataOwnerId !== dataOwnerId || session.generation !== generation || session.mode !== mode
      || next.plugin !== plugin || next.share !== share || next.realm !== realm || next.region !== region
      || next.membership !== membership || manager !== ports.manager() || ports.admission.profile !== profile) changed();
  };
  checkRegistration();

  function selected(instance: string) {
    const roster = manager.readOnlyRoster();
    const ghost = findInstalledGhostByInstanceId(roster.ghosts, instance);
    if (!ghost?.instanceKey || ghost.approval.state !== 'approved') changed();
    const content = path.join(root, 'cindy-brain');
    if (fs.realpathSync.native(ghost.dir) !== fs.realpathSync.native(path.join(content, installedGhostPhysicalRelId(ghost)))) changed();
    const read = registry.read();
    const record = read.kind === 'ok' && read.registry.instances[ghost.instanceKey];
    if (!record || record.contentRelId !== installedGhostPhysicalRelId(ghost)) changed();
    const { instanceKey, approval } = ghost;
    const receipt = roster.readFacts(() => manager.readApprovedInstallReceipt(instanceKey, approval.revision));
    if (!receipt) changed();
    const market = ledger.installationForAuthorizationReadOnly({ ghostId: record.ghostId, namespace: record.namespace });
    const publishingSource = projectPluginPublishingSource(record, {
      ghostId: receipt.id, revision: receipt.revision, packageSha256: receipt.packageSha256 ?? null,
      hasNamespace: Object.hasOwn(receipt, 'namespace'), namespace: receipt.namespace ?? null,
    }, market ? { kind: 'found', record: market } : { kind: 'absent' });
    return { ...ghost, publishingSource };
  }

  const allowClipboard = (url: string) => {
    current().verifyInstallation();
    current().issued = url;
  };
  function request<T>(route: string, options: ApiFetchOptions) {
    const admit = options.beforeDispatch ?? changed();
    return ports.request<T>(route, { ...options, beforeDispatch() {
      current().verifyInstallation();
      admit();
    }, signal: current().signal, maxResponseBytes: 3 * 1024 * 1024,
      transientGatewayRetries: 0 });
  }
  const publicShare: MarketSharePorts = {
    serverError: ServerApiError, token: () => ports.token(), refresh: () => ports.refresh(marketOperation()!.check),
    baseUrl: () => share, realm: () => realm, region, request, allowClipboard,
    session: () => ({ mode, ownerGeneration: generation, user: mode === 'cloud' ? { id: dataOwnerId } : null,
      isAuthenticated: mode === 'cloud' }),
  };

  const local = createLocalMarketSharing({
    list: () => [current().ghost ?? changed()],
    inspect: (file, source) => manager.inspect(file, source),
    tempRoot: () => tempRoot, region: () => region, allowClipboard,
    objectUrls: () => ports.packaged ? undefined : { developmentObjectOrigin: new URL(plugin).origin },
    access(check) {
      if (mode !== 'cloud' || !plugin) throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in to access local shares');
      const identity = JSON.stringify([owner, marketOperation()!.original.revision]);
      const assertCurrent = check ?? changed();
      return {
        owner: identity, realm, shareBaseUrl: share, assertCurrent,
        async request(service, route, method = 'GET', body) {
          const send = () => {
            assertCurrent();
            const token = ports.token();
            if (!token) throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in to access local shares');
            return request(route, { baseUrl: endpoints[service], method, body, token, beforeHop: assertCurrent,
              beforeDispatch: assertCurrent, cache: 'no-store', timeoutMs: 20_000, skipAutoRefresh: true,
              skipSessionInvalidation: true, headers: { 'x-cindy-version': ports.version, 'X-Cindy-Auth-Realm': realm },
              redactErrorDetails: true, allowedRedactedErrorCodes: ['TOKEN_EXPIRED', 'LOCAL_SHARE_UPLOAD_INCOMPLETE'],
              logLabel: service === 'plugin' ? '/api/local-plugin-shares' : '/api/shares' });
          };
          try { return await send(); }
          catch (error) {
            if (!(error instanceof ServerApiError && error.statusCode === 401 && error.code === 'TOKEN_EXPIRED')) throw error;
            if (!await refreshMarketCredential(assertCurrent, publicShare.refresh))
              throwIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in again to access local shares');
            return send();
          }
        },
      };
    },
    async put(handle, upload, size, check) {
      if (!upload.putUrl || !upload.headers) changed();
      check();
      const stream = handle.createReadStream({ start: 0, end: size - 1, autoClose: false });
      try {
        const init = { method: 'PUT', redirect: 'error', credentials: 'omit', duplex: 'half',
          signal: AbortSignal.any([current().signal, AbortSignal.timeout(60_000)]),
          headers: { ...upload.headers, 'content-length': String(size) }, body: Readable.toWeb(stream) } as const;
        const response = await hostOutbound.outboundFetch(upload.putUrl, init as RequestInit, () => {
          current().verifyInstallation();
          check();
        });
        await response.body?.cancel();
        if (!response.ok && response.status !== 409 && response.status < 500) throwIpcError('SHARE_READ_FAILED', 'Local plugin upload failed');
      } finally { stream.destroy(); }
    },
  });

  let cleanup: Promise<void> | undefined;
  const retire = () => { cleanup ??= local.close().then(() => undefined); };
  retired.addEventListener('abort', retire, { once: true });

  async function run<T>(call: Call, action: () => Promise<T>, instance?: string): Promise<T> {
    const { callerDocument, assertCallerAuthorized } = call;
    if (callerDocument !== document || !assertCallerAuthorized) changed();
    const signal = AbortSignal.any([call.signal, retired]);
    const authorize = () => {
      signal.throwIfAborted();
      checkRegistration();
      if (call.owner.dataOwnerId !== dataOwnerId || call.owner.ownerGeneration !== generation
        || call.callerDocument !== callerDocument) changed();
      assertCallerAuthorized();
    };
    authorize();
    const ghost = instance ? selected(instance) : undefined;
    const revision = (item = ghost) => JSON.stringify([manager.installationRevision(), pluginMarketLedgerRevision(),
      item && [item.instanceKey, directoryId(item.dir), item.approval, item.publishingSource]]);
    const original = revision();
    const verifyInstallation = () => {
      authorize();
      if (revision(instance ? selected(instance) : undefined) !== original) changed();
    };
    const invocation: Invocation = { signal, ghost, verifyInstallation };
    call.registerReplyCheck?.(() => { try { verifyInstallation(); return true; } catch { return false; } });
    const result = await calls.run(invocation, () => runMarketOperation({
      scope: () => ({ owner, realm, serverRoot: plugin, document, revision: original, holdGeneration: ports.profileHoldGeneration() }),
      assertCurrent() { authorize(); if (revision() !== original) changed(); ports.assertWritable(); },
      assertReply: verifyInstallation, refresh: check => ports.refresh(check),
    }, action));
    verifyInstallation();
    return result;
  }

  async function prepare<T extends SharePreparation>(action: () => Promise<T>) {
    const result = await action();
    if ('url' in result && current().issued !== result.url) changed();
    return result;
  }

  return {
    async close() { lifetime.abort(); await cleanup; },
    'plugin-market:prepare-share': (call: Call, id: string, options?: ShareOptions) =>
      run(call, () => prepare(() => prepareMarketShare(publicShare, id, options && structuredClone(options)))),
    'plugin-market:public-share-preview': (call: Call, url: string) =>
      run(call, () => readMarketSharePreview(publicShare, requireString(url, 'url'))),
    'plugin-market:local-share-detail': (call: Call, snapshot: string) =>
      run(call, () => local.readLocalPluginShare(requireString(snapshot, 'snapshotId'))),
    'plugin-market:prepare-local-share': (call: Call, instance: string, id: string, options: ShareOptions,
      expected: LocalPluginShareBinding, confirmed: boolean) =>
      run(call, () => prepare(() => local.prepareLocalPluginShare(caller, instance, id, structuredClone(options),
        structuredClone(expected), confirmed)), requireString(instance, 'instanceId')),
    'plugin-market:release-local-share': (call: Call, id: string) => run(call, () => {
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(requireString(id, 'operationId'))) throwIpcError('INVALID_PARAMS', 'Invalid operation');
      return local.releaseLocalPluginShare(caller, id);
    }),
  };
}
