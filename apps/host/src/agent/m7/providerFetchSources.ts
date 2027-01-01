import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { runtimeCustomProviderId, storedCustomProviderId, type AgentKind } from '@cindy/model-providers';
import { getActiveCatalog } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { createGenericOAuthService, type GenericOAuthRefreshes, type GenericOAuthStorage } from '../../../../desktop/src/main/maker-host/generic-oauth.js';
import { bindModelSourceSnapshot } from '../../../../desktop/src/main/maker-host/model-source-snapshots.js';
import type { ProviderListing } from '../../../../desktop/src/main/maker-ipc/providerMutationCore.js';
import { isCompleteModelListing } from '../../../../desktop/src/shared/customProviderUpdate.js';
import { getProviderRouteCredentialRevision, isProviderRouteMutationInProgress } from '../../../../desktop/src/main/maker-host/provider-route.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { createProviderDiagnostics } from '../../../../desktop/src/main/maker-host/providerDiagnosticsCore.js';
import { createProviderModelFetch, type ProviderModelsFetchSpec } from '../../../../desktop/src/main/maker-host/providerModelFetchCore.js';
import {
  createProbeDiagnosticThrottle,
  mergeStoredProbeHeaders,
  probeSavedKeyReadDiagnosticCode,
  type ProviderConnectionTestRequest,
} from '../../../../desktop/src/shared/providerConnectionTest.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { detectProviderForDocument } from '../../assembly/provider-commands-stage5.js';
import { hostOutbound } from '../../outbound.mjs';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

type Lease = AdmissionLease & { assertDeliveryCurrent(): void };
type Spec = Omit<ProviderModelsFetchSpec, 'probeGlmFlash' | 'isCurrent'>;
interface Ports {
  authority: HostTaskWriteAdmissionDeps;
  admission(): Lease | null;
  document(caller: HostIpcHandlerContext): { identity: object; assertCurrent(): void } | null;
  readKey(id: string, agent: AgentKind): string | null;
  readHeaders(id: string, agent: AgentKind): Record<string, string> | null;
  oauthStorage: GenericOAuthStorage;
  sharedRefreshes?: GenericOAuthRefreshes;
  onOAuthWrite?(providerId: string, value: string, previous: string | null): void;
  outbound?: typeof hostOutbound.outboundFetch;
}

function refused(): never { return throwIpcError('PRECONDITION_FAILED', 'Provider request is no longer current'); }

function provider(id: string) {
  return getActiveCatalog().providers.find(p => p.id === runtimeCustomProviderId(id) && p.source === 'user');
}

function configurationSnapshot(id: string): string | null {
  const row = getCurrentDbClientSnapshot()?.client.withMemberDatabase?.(db =>
    db.prepare('SELECT rowid, * FROM custom_providers WHERE id = ?').get(storedCustomProviderId(id)));
  return row ? JSON.stringify([row, getProviderRouteCredentialRevision(id)]) : null;
}

function configuration(id: string) {
  const value = configurationSnapshot(id);
  if (!value || isProviderRouteMutationInProgress(id)) refused();
  return value;
}

function supportedApi(api: string | undefined) {
  if (api === 'google-vertex' || api === 'bedrock-converse-stream')
    throwIpcError('UNSUPPORTED_CAPABILITY', 'This native SDK does not support the Host request transport');
}

const listingLifetimes = new WeakMap<object, Map<string, AbortController>>();

function beginListing(id: string, agent: AgentKind) {
  const db = getCurrentDbClientSnapshot();
  if (!db) refused();
  let listings = listingLifetimes.get(db);
  if (!listings) listingLifetimes.set(db, listings = new Map());
  const key = JSON.stringify([storedCustomProviderId(id), agent]);
  listings.get(key)?.abort();
  const controller = new AbortController();
  listings.set(key, controller);
  return controller.signal;
}

const log = createLogger('host-provider-fetch');

export function createProviderFetchSources(ports: Ports) {
  type Operation = { id?: string; controller: AbortController };
  const operations = new WeakMap<object, Map<string, Operation>>();
  const receipts = new Map<string, { identity: object; id: string; agent: AgentKind; consumed: boolean; verify(): void; listing: ProviderListing }>();
  const shouldWarnProbeKeyRead = createProbeDiagnosticThrottle();
  const warnProbeKeyReadFailure = (agent: AgentKind, code: string) => {
    const decision = shouldWarnProbeKeyRead(`probe-saved-key-check:${agent}:${code}`);
    if (!decision.emit) return;
    log.warn('read saved custom provider key for connection probe failed', {
      operation: 'provider-connection-probe',
      stage: 'probe-saved-key-check',
      agent,
      code,
      ...(decision.suppressed ? { suppressed: decision.suppressed } : {}),
    });
  };

  function capture(caller: HostIpcHandlerContext) {
    const document = ports.document(caller);
    const lease = ports.admission();
    const db = getCurrentDbClientSnapshot();
    const owner = { ...caller.owner };
    const auth = caller.assertCallerAuthorized;
    if (!auth || !caller.callerDocument || !lease || !document || !db || db.userId !== owner.dataOwnerId)
      throwIpcError('PERMISSION_DENIED', 'Original provider document required');
    const original = () => {
      document.assertCurrent();
      assertHostTaskOwner(ports.authority, owner);
      if (getCurrentDbClientSnapshot() !== db || ports.admission() !== lease || lease.profile !== realpathSync.native(getUserDataDir())) refused();
      lease.assertDeliveryCurrent();
    };
    const reply = () => { caller.signal.throwIfAborted(); auth(); original(); };
    const write = captureHostTaskWriteAdmission(ports.authority, caller);
    const admit = () => { reply(); lease.assertCurrent(); write(); };
    admit();
    let slots = operations.get(document.identity);
    if (!slots) { slots = new Map(); operations.set(document.identity, slots); }
    return { original, identity: document.identity, slots, admit, reply };
  }

  function begin(caller: HostIpcHandlerContext, slot: string, id?: string, savedId?: string, discoverOpenRouterImages = true) {
    const doc = capture(caller);
    const previous = doc.slots.get(slot);
    if (previous && slot === 'connection') throwIpcError('PRECONDITION_FAILED', 'Connection test already running');
    previous?.controller.abort();
    const op = { id, controller: new AbortController() };
    const signature = savedId ? configuration(savedId) : null;
    const verifyConfig = () => { if (savedId && signature !== configuration(savedId)) refused(); };
    const configCurrentForSnapshot = () => !!savedId && signature !== null && configurationSnapshot(savedId) === signature;
    doc.slots.set(slot, op);
    const signal = AbortSignal.any([caller.signal, op.controller.signal]);
    const originals = new Map<string, string | null>();
    const reply = () => {
      signal.throwIfAborted();
      doc.reply();
      verifyConfig();
      for (const [key, raw] of originals) if (ports.oauthStorage.readStrict(key) !== raw) refused();
    };
    caller.registerReplyCheck?.(() => { try { reply(); return true; } catch { return false; } });
    const admit = () => {
      try { reply(); doc.admit(); }
      catch (error) { op.controller.abort(error); throw error; }
    };
    const outbound: typeof fetch = (url, init) => {
      admit();
      return (ports.outbound ?? hostOutbound.outboundFetch)(url, { ...init, redirect: 'error',
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }, admit);
    };
    const oauth = createGenericOAuthService({
      fetchImpl: outbound,
      sharedRefreshes: ports.sharedRefreshes,
      acceptSharedWrite(key, value) {
        originals.set(key, value);
        admit();
      },
    });
    const read = (key: string) => {
      admit();
      const value = ports.oauthStorage.readStrict(key);
      originals.set(key, value);
      return value;
    };
    oauth.configureGenericOAuth({ storage: { read, readStrict: read, write(key, value) {
      admit();
      if (!originals.has(key) || ports.oauthStorage.readStrict(key) !== originals.get(key)) refused();
      const previous = originals.get(key) ?? null;
      if (!ports.oauthStorage.write(key, value)) refused();
      originals.set(key, value);
      ports.onOAuthWrite?.(key, value, previous);
      return true;
    }, remove: refused } });
    const models = createProviderModelFetch({ ...oauth, outboundFetch: outbound }, discoverOpenRouterImages);
    const release = () => { if (doc.slots.get(slot) === op) doc.slots.delete(slot); };
    caller.onReplyFinished?.(release);
    const finish = () => { if (!caller.onReplyFinished) release(); };
    return { doc, signal, admit, reply, verifyConfig, configCurrentForSnapshot, outbound, oauth, models, finish };
  }

  return {
    async detect(caller: HostIpcHandlerContext, input: (Spec & { requestId: string }) | { requestId: string; cancel: true }, discoverOpenRouterImages = true) {
      if ('cancel' in input) {
        const previous = capture(caller).slots.get('detect');
        if (previous?.id === input.requestId) previous.controller.abort();
        return { candidates: [], reason: 'insufficient_evidence' as const };
      }
      if (input.savedProviderId || input.authMethod === 'oauth') throwIpcError('INVALID_PARAMS', 'Expected an unsaved provider endpoint');
      const request = begin(caller, 'detect', input.requestId, undefined, discoverOpenRouterImages);
      try {
        return await detectProviderForDocument(input, request.signal, { outbound: request.outbound, catalog: request.models.fetchProviderModels }, request.admit, request.reply);
      } finally { request.finish(); }
    },
    async modelsFetch(caller: HostIpcHandlerContext, input: Spec, discoverOpenRouterImages = true) {
      const id = input.savedProviderId;
      const request = begin(caller, JSON.stringify(['models', id ?? input.baseUrl, input.agent]), undefined, id, discoverOpenRouterImages);
      try {
        const saved = id ? provider(id) : undefined;
        const route = saved?.routing[input.agent];
        if (id && (!route || route.disabled)) refused();
        if (input.authMethod === 'oauth' && saved?.auth.method !== 'oauth')
          throwIpcError('INVALID_PARAMS', 'A saved OAuth provider is required');
        const headers = id ? { ...ports.readHeaders(id, input.agent), ...input.headers } : input.headers;
        const spec = route ? { ...input, baseUrl: route.upstream, modelsUrl: route.modelsUrl ?? null,
          catalogPresetId: route.catalogPresetId, wireProtocol: input.wireProtocol ?? route.wireProtocol,
          apiKey: input.apiKey ?? (saved?.auth.method === 'apiKey' ? ports.readKey(id!, input.agent) : null),
          headers, redirect: 'error' as const } : input;
        const superseded = id ? beginListing(id, input.agent) : undefined;
        const result = saved && id && saved.auth.method === 'oauth'
          ? await request.models.fetchSavedOAuthProviderModels(saved, input.agent, storedCustomProviderId(id),
            () => { request.reply(); return true; }, request.outbound, headers)
          : await request.models.fetchProviderModels(spec);
        request.reply();
        if (!result.ok || !id) return result;
        const verify = () => { request.doc.original(); request.verifyConfig(); };
        bindModelSourceSnapshot(result.models, storedCustomProviderId(id), () => {
          try {
            request.doc.original();
            return request.configCurrentForSnapshot();
          } catch { return false; }
        });
        const receipt = randomUUID();
        for (const [key, ticket] of receipts) {
          if (ticket.identity === request.doc.identity && ticket.id === id && ticket.agent === input.agent) receipts.delete(key);
        }
        const listing = { complete: isCompleteModelListing(result), ids: new Set(result.models?.map(model => model.id)), superseded };
        receipts.set(receipt, { identity: request.doc.identity, id, agent: input.agent, consumed: false, verify, listing });
        if (receipts.size > 64) receipts.delete(receipts.keys().next().value!);
        return { ...result, listingReceipt: receipt };
      } finally { request.finish(); }
    },
    consumeListingReceipt(caller: HostIpcHandlerContext, receipt: string, id: string, agent: AgentKind) {
      const doc = capture(caller);
      const ticket = receipts.get(receipt);
      if (!ticket || ticket.consumed || ticket.listing.superseded?.aborted
        || ticket.identity !== doc.identity || ticket.id !== id || ticket.agent !== agent) refused();
      ticket.verify();
      ticket.consumed = true;
      return { listing: ticket.listing, restore: () => { ticket.consumed = false; } };
    },
    async testConnection(caller: HostIpcHandlerContext, input: ProviderConnectionTestRequest) {
      if (input.kind === 'cancel') {
        const previous = capture(caller).slots.get('connection');
        if (previous?.id === input.requestId) previous.controller.abort();
        return { ok: false, latencyMs: 0, decision: 'cancelled' as const };
      }
      if (input.kind === 'adhoc' && input.savedProviderId !== undefined
        && (typeof input.savedProviderId !== 'string' || !/^[a-z0-9_-]+$/.test(input.savedProviderId)))
        throwIpcError('INVALID_PARAMS', 'Invalid saved provider id');
      const savedId = input.kind === 'saved' ? input.providerId : input.savedProviderId;
      const request = begin(caller, 'connection', input.requestId, savedId);
      try {
        const diagnostics = createProviderDiagnostics({
          outboundFetch: request.outbound, keyReader: (id, agent) => { request.admit(); return ports.readKey(id, agent); },
          oauthProbeTokenReader: id => {
            request.admit();
            return request.oauth.readGenericOAuthAccessToken(storedCustomProviderId(id), provider(id)?.auth.oauth);
          },
          assertProbeApi: supportedApi,
        });
        let probeInput = input;
        const saved = input.kind === 'adhoc' && input.savedProviderId ? provider(input.savedProviderId) : undefined;
        const route = input.kind === 'adhoc' ? saved?.routing[input.spec.agent] : undefined;
        if (input.kind === 'adhoc' && input.savedProviderId && input.spec.authMethod === 'apiKey'
            && saved?.auth.method === 'apiKey' && route && !route.disabled
            && route.upstream.trim() === input.spec.baseUrl.trim()
            && (route.modelsUrl?.trim() || '') === (input.savedModelsUrl ?? '')) {
          let storedHeaders: Record<string, string> | null = null;
          try {
            const snapshot = ports.readHeaders(input.savedProviderId, input.spec.agent);
            storedHeaders = snapshot && typeof snapshot === 'object' ? snapshot : null;
          } catch {
            storedHeaders = null;
          }
          if (storedHeaders && Object.keys(storedHeaders).length > 0) {
            let retainCredentialHeaders = false;
            if (!input.spec.apiKey?.trim()) {
              try {
                const savedKey: unknown = ports.readKey(input.savedProviderId, input.spec.agent);
                if (typeof savedKey === 'symbol') {
                  warnProbeKeyReadFailure(input.spec.agent, 'CREDENTIAL_UNRECOVERABLE');
                } else {
                  retainCredentialHeaders =
                    savedKey === null || (typeof savedKey === 'string' && !savedKey.trim());
                }
              } catch (error) {
                warnProbeKeyReadFailure(input.spec.agent, probeSavedKeyReadDiagnosticCode(error));
                retainCredentialHeaders = false;
              }
            }
            const headers = mergeStoredProbeHeaders(storedHeaders, input.spec.headers, {
              retainCredentialHeaders,
            });
            probeInput = { ...input, spec: { ...input.spec, ...(headers ? { headers } : {}) } };
          }
        }
        const result = await diagnostics.testProviderConnection(probeInput, request.outbound, request.signal);
        request.reply();
        return result;
      } finally { request.finish(); }
    },
  };
}
