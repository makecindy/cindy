import { AsyncLocalStorage } from 'node:async_hooks';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { refreshBuiltinProviderModels } from '../../../../desktop/src/main/maker-host/provider-model-refresh.js';
import { createCustomProviderModelAutoRefresh } from '../../../../desktop/src/main/maker-host/custom-provider-model-auto-refresh.js';
import { getCustomProvider, updateCustomProviderIfUnchanged } from '../../../../desktop/src/main/maker-host/custom-provider-store.js';
import { codexCustomProviderConfigSignature } from '../../../../desktop/src/main/maker-host/codex-custom-provider-route.js';
import { getProviderRouteCredentialRevision, isProviderRouteMutationInProgress } from '../../../../desktop/src/main/maker-host/provider-route.js';
import { createProviderModelFetch } from '../../../../desktop/src/main/maker-host/providerModelFetchCore.js';
import { createGenericOAuthService } from '../../../../desktop/src/main/maker-host/generic-oauth.js';
import { hostOutbound } from '../../outbound.mjs';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { CredentialsRotationScope } from '../../../../desktop/src/main/model-access/credentialsSync.js';
import type { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import { captureProviderDocument, type ProviderAuthority } from '../m7/providerDraftMemory.js';
import type { createHostProviderConfig } from '../provider-config.js';
import { createOwnerRefreshBridge, type OwnerRefreshPorts } from './modelProvidersRefresh.js';

export interface ExecutionOwnerPorts extends Omit<ProviderAuthority, 'captureDocument'> {
  documents: Pick<ReturnType<typeof createRequestDocumentRegistry>, 'capture'>;
  realm(): string;
}

export function createExecutionOwner(ports: ExecutionOwnerPorts) {
  const lease = ports.admission();
  const owner = Object.freeze({ ...ports.authority.readOwnerStamp() });
  const realm = ports.realm();
  const snapshot = getCurrentDbClientSnapshot();
  if (!lease || !owner.dataOwnerId || !snapshot || snapshot.userId !== owner.dataOwnerId || !realm)
    throwIpcError('PRECONDITION_FAILED', 'Owner runtime unavailable');
  lease.assertCurrent();
  const lifetime = new AbortController();
  const check = () => {
    lifetime.signal.throwIfAborted();
    if (ports.admission() !== lease || ports.realm() !== realm || ports.authority.isOwnerBoundaryPending() ||
      !matchesHostIpcOwnerStamp(owner, ports.authority.readOwnerStamp()) || getCurrentDbClientSnapshot() !== snapshot)
      throwIpcError('OWNER_CHANGED', 'Owner runtime changed');
  };
  check();
  const delivery = () => {
    check();
    (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
  };
  function capture(request: HostIpcHandlerContext) {
    check();
    if (isDeviceLinkInvoke() || request.caller !== 'local') throwIpcError('PERMISSION_DENIED', 'Local document required');
    const doc = ports.documents.capture(request, () => ports.authority.readOwnerStamp(), { assertCurrent: delivery });
    if (!doc) throwIpcError('PERMISSION_DENIED', 'Authenticated document required');
    const signal = AbortSignal.any([doc.signal, lifetime.signal]);
    const caller = { ...request, owner, signal };
    const proof = captureProviderDocument({
      authority: ports.authority, admission: () => ports.admission(),
      captureDocument: () => ({ identity: doc.registration, assertCurrent: doc.assertCurrent }),
    }, caller, () => {
      check();
      if (request.callerDocument !== doc.registration.document) throwIpcError('PERMISSION_DENIED', 'Document changed');
    });
    return { caller, admit: proof.admit, reply: proof.reply };
  }
  return { lease, ownerId: owner.dataOwnerId, realm, snapshot, capture, dispose: () => lifetime.abort() };
}

type Publication<T> = (scope: CredentialsRotationScope) => Promise<() => T>;
type ModelExecutionPorts = ExecutionOwnerPorts &
  Pick<OwnerRefreshPorts, 'modelAccess' | 'modelGroups' | 'listProviders' | 'projection' | 'subscription' | 'prepareCodexRediscovery' | 'onClaudeModels'> & {
    config: Pick<ReturnType<typeof createHostProviderConfig>, 'builtinApiKeyWriter' | 'codexAccounts' | 'list' | 'readKey' | 'readHeaders'>;
    codexHostChange?: {
      prepare(assertWritable: () => void): Promise<{ finalize(): Promise<void>; cancel(): void } | undefined>;
      listBusyLocalSessionIds(): string[];
    } | null;
    publishProviderChanged?: () => void;
    agentGraph: Pick<OwnerRefreshPorts, 'maker'>;
    runtimeSelection: Pick<OwnerRefreshPorts, 'fallback'>;
    readRecovery: NonNullable<OwnerRefreshPorts['readRecovery']>;
    catalog: Publication<{ changed: boolean }>;
    discovery: Record<'anthropic' | 'openaiMedia' | 'xai' | 'xaiMedia', Publication<boolean>>;
    prepareCodexModels(...args: Parameters<OwnerRefreshPorts['onCodexModels']>): Promise<() => void>;
  };

export function createModelExecutionRuntime(ports: ModelExecutionPorts) {
  const owner = createExecutionOwner(ports);
  const operation = new AsyncLocalStorage<ReturnType<typeof owner.capture> & { active: boolean; published: boolean }>();
  const current = () => {
    const scope = operation.getStore();
    if (!scope?.active) throwIpcError('PRECONDITION_FAILED', 'Model request ended');
    return scope;
  };
  async function publish<T>(prepare: Publication<T>, scope: CredentialsRotationScope) {
    current().admit();
    scope.assertBeforeCommit();
    const commit = await prepare(scope);
    current().admit();
    scope.assertBeforeCommit();
    const result = commit();
    current().published = true;
    return result;
  }
  const maker = ports.agentGraph.maker;
  const prepareCodexRediscovery = ports.prepareCodexRediscovery;
  const execution: OwnerRefreshPorts = {
    modelAccess: ports.modelAccess, modelGroups: ports.modelGroups, projection: ports.projection,
    readRecovery: ports.readRecovery, maker,
    async fallback(...args) {
      const admission = args[8];
      if (!admission) throwIpcError('PRECONDITION_FAILED', 'Switch admission missing');
      let projected = false;
      args[8] = { ...admission, async publishProjection(...input) {
        await admission.publishProjection(...input);
        projected = true;
      } };
      const result = await ports.runtimeSelection.fallback(...args);
      if (result.outcome === 'switched' && !projected) {
        current().reply();
        await admission.publishProjection(args[0]);
      }
      return result;
    },
    async listProviders(options) {
      options.assertBeforeCommit();
      const list = await ports.listProviders(options);
      options.signal.throwIfAborted();
      if (!list.error) current().published = true;
      return list;
    },
    subscription(id) {
      const kind = ports.subscription(id);
      if (!kind) throwIpcError('INVALID_PARAMS', 'Unknown subscription provider');
      return kind;
    },
    prepareCodexRediscovery: prepareCodexRediscovery && ((id, admit) =>
      prepareCodexRediscovery(id, () => { current().admit(); admit(); })),
    onCodexModels: (id, models, scope) => publish(s => ports.prepareCodexModels(id, models, s), scope),
    onClaudeModels(id, models) { current().admit(); ports.onClaudeModels(id, models); },
    async refreshCustomProvider(id, scope) {
      const assertRefresh = () => {
        scope.assertBeforeCommit();
        current().admit();
      };
      assertRefresh();
      const hostChange = ports.codexHostChange;
      let prepared: { finalize(): Promise<void>; cancel(): void } | undefined;
      const outboundFetch: typeof fetch = (url, init) => {
        assertRefresh();
        const signal = init?.signal ? AbortSignal.any([scope.signal, init.signal]) : scope.signal;
        return hostOutbound.outboundFetch(url, { ...init, redirect: 'error', signal }, () => assertRefresh());
      };
      const oauth = createGenericOAuthService({ fetchImpl: outboundFetch });
      const { fetchProviderModels } = createProviderModelFetch({ ...oauth, outboundFetch });
      const refresh = createCustomProviderModelAutoRefresh({
        getCustomProvider: async (providerId) => {
          assertRefresh();
          const config = await getCustomProvider(providerId);
          assertRefresh();
          return config;
        },
        updateCustomProviderIfUnchanged: async (providerId, expected, next, options) => {
          assertRefresh();
          const applied = await updateCustomProviderIfUnchanged(providerId, expected, next, undefined, {
            ...options,
            assertWritable: () => {
              assertRefresh();
              options?.assertWritable?.();
            },
          });
          if (applied) current().published = true;
          return applied;
        },
        fetchProviderModels: async (spec) => {
          assertRefresh();
          const result = await fetchProviderModels({
            ...spec,
            isCurrent: () => {
              try { assertRefresh(); return true; } catch { return false; }
            },
          });
          assertRefresh();
          return result;
        },
        readCustomProviderKey: (providerId, agent) => {
          assertRefresh();
          return ports.config.readKey(providerId, agent);
        },
        readCustomProviderHeaders: (providerId, agent) => {
          assertRefresh();
          return ports.config.readHeaders(providerId, agent);
        },
        getProviderRouteCredentialRevision,
        isProviderRouteMutationInProgress,
        codexCustomProviderConfigSignature,
        listBusyLocalCodexSessionIds: () => hostChange?.listBusyLocalSessionIds() ?? [],
        prepareCodexCustomProviderHostChange: async () => {
          assertRefresh();
          prepared = await hostChange?.prepare(() => assertRefresh());
        },
        finalizeCodexCustomProviderHostChange: async () => {
          const currentPrepared = prepared;
          if (!currentPrepared) return;
          await currentPrepared.finalize();
          if (prepared === currentPrepared) prepared = undefined;
        },
        cancelCodexCustomProviderHostChange: () => {
          const currentPrepared = prepared;
          prepared = undefined;
          currentPrepared?.cancel();
        },
        refreshCatalog: async () => {
          assertRefresh();
          await ports.config.list({ migrate: false, assertWritable: () => assertRefresh() });
          current().published = true;
          ports.publishProviderChanged?.();
        },
      });
      return refresh(id, () => scope.assertBeforeCommit());
    },
    refreshCatalog: scope => publish(ports.catalog, scope),
    refreshProvider(id, scope) {
      const discover = (kind: keyof typeof ports.discovery) => publish(ports.discovery[kind], scope);
      return refreshBuiltinProviderModels(id, {
        refreshXd: () => execution.listProviders({ ...scope, ownerId: owner.ownerId, force: true,
          gateway: ports.modelAccess.gateway }).then(result => { if (result.error) throw new Error(result.error); }),
        refreshAnthropic: () => discover('anthropic'),
        refreshOpenAi() {
          scope.assertBeforeCommit();
          return maker.refreshAgentLocalModels('codex', {
            credentialMode: 'oauth-bearer', signal: scope.signal,
            assertCurrent: scope.assertBeforeCommit,
            assertDeliveryCurrent: () => { scope.signal.throwIfAborted(); current().reply(); },
          });
        },
        refreshOpenAiMedia: () => discover('openaiMedia'),
        refreshXai: () => discover('xai'),
        refreshXaiMedia: () => discover('xaiMedia'),
      });
    },
  };
  const bridge = createOwnerRefreshBridge({ admission: owner.lease, localDbAdmission: ports.authority },
    owner.ownerId, execution, ports.config.builtinApiKeyWriter(owner.ownerId));
  return {
    dispose: owner.dispose,
    forDocument(request: HostIpcHandlerContext) {
      const doc = owner.capture(request);
      return {
        async refresh(command: Parameters<typeof bridge.refresh>[0], input: unknown) {
          doc.admit();
          const generation = ports.authority.profileHoldGeneration();
          const scope = { ...doc, active: true, published: false };
          try { return await operation.run(scope, () => bridge.refresh(command, input, doc.caller, doc.reply)); }
          catch (error) {
            if (command !== 'maker:provider:models-auto-refresh' || !scope.published ||
              generation === ports.authority.profileHoldGeneration()) throw error;
            const code = (error as { code?: unknown })?.code;
            if (code !== 'WRITER_STILL_RUNNING' && code !== 'PRECONDITION_FAILED') throw error;
            return { ok: true as const };
          } finally {
            scope.active = false;
            doc.reply();
          }
        },
      };
    },
  };
}
