import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { mergeDiscoveredRuntimeModels, storedCustomProviderId, type AgentKind } from '@cindy/model-providers';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext as Caller } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderFileSelection } from '../../../../desktop/src/main/host-window-adapters/m7ProviderImportPicker.js';
import { getCurrentDbClientSnapshot, onCurrentDbClientInstalled } from '../../../../desktop/src/main/localDb/client/current.js';
import { getActiveCatalog } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { getCustomProvider, validateCustomProviderConfig } from '../../../../desktop/src/main/maker-host/custom-provider-store.js';
import type { ProviderModelsFetchSpec, ProviderModelsFetchResult } from '../../../../desktop/src/main/maker-host/providerModelFetchCore.js';
import { VALID_AGENTS } from '../../../../desktop/src/main/maker-ipc/providerMutationCore.js';
import { assertProviderImportModels, beginProviderImportConfirm, cancelProviderImport, checkLocalProviderImportSource,
  equivalentLocalProvider, finishProviderImportConfirm, importKeysForCurrentConfig, isLocalProviderImport,
  localProviderImportDraft, needsLocalProviderDestinationConsent, pendingProviderDestination } from '../../../../desktop/src/main/provider-import/providerImport.js';
import { createProviderImportCommands } from '../../../../desktop/src/main/provider-import/providerImportCommandsCore.js';
import { builtinApiKeyPresentationId } from '../../../../desktop/src/main/secrets/builtinApiKeyBridge.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderImportConfirmResult, ProviderImportPreview } from '../../../../desktop/src/shared/providerImport.js';
import type { RequestDocumentScope, DocumentRegistration } from '../../assembly/request-document.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { createProviderDiscoveryImport } from '../m7/providerDiscoveryImport.js';
import { captureProviderDocument, type ProviderAuthority } from '../m7/providerDraftMemory.js';
import type { HostProviderAdmin } from '../provider-admin.js';
import type { createHostProviderConfig } from '../provider-config.js';

type Selection = ProviderFileSelection & { registration: DocumentRegistration };
type Approval = { registration: DocumentRegistration; document: string; importId: string; revision: string;
  providerId: string; interrupt: boolean; destination?: string };
type Settlement = { importId: string; providerId: string; action: ProviderImportPreview['action'];
  outcome: 'committed' | 'unchanged' | 'unknown' | 'not-written' | 'interrupted' };
export interface ProviderImportPorts extends Omit<ProviderAuthority, 'captureDocument'> {
  config: ReturnType<typeof createHostProviderConfig>;
  admin: Pick<HostProviderAdmin, 'run'>;
  retired: AbortSignal;
  scope(caller: Caller): RequestDocumentScope | null;
  pick(registration: DocumentRegistration, signal: AbortSignal, caller: Caller): Promise<Selection | null>;
  approve(request: Approval, signal: AbortSignal, caller: Caller): Promise<Approval & { accepted: boolean } | null>;
  fetchModels(spec: ProviderModelsFetchSpec, signal: AbortSignal, check: () => void): Promise<ProviderModelsFetchResult>;
  builtinChanged(id: string): Promise<void>;
  settle(result: Settlement): void;
}

function requireImport(value: unknown): asserts value {
  if (!value) throwIpcError('PRECONDITION_FAILED', 'Provider import expired or changed');
}
function pin(selection: Selection) {
  const { file, dev, ino, size, ctime } = selection;
  const readModified = () => {
    const s = lstatSync(file, { bigint: true });
    requireImport(s.isFile() && s.ino && realpathSync.native(file) === file && String(s.dev) === dev &&
      String(s.ino) === ino && String(s.size) === size && String(s.ctimeNs) === ctime);
    return s.mtimeNs;
  };
  const modified = readModified();
  return () => requireImport(modified === readModified());
}

export function createProviderImportCommit(ports: ProviderImportPorts) {
  const { config, admin, retired, authority } = ports;
  const lease = ports.admission(), db = getCurrentDbClientSnapshot(), owner = authority.readOwnerStamp();
  requireImport(lease && db && db.userId === owner.dataOwnerId && db.client.withMemberDatabase);
  const sql = db.client.withMemberDatabase.bind(db.client);
  const closed = new AbortController();
  const scopes = new WeakMap<Caller, RequestDocumentScope>();
  const sources = new WeakMap<Caller, () => void>();
  const commands = createProviderImportCommands();
  type Ticket = { registration: DocumentRegistration; verify?: () => void; busy?: boolean; dispose(): void;
    preview?: ProviderImportPreview; target?: string; revision?: string; interrupted?: boolean };
  const tickets = new Map<string, Ticket>();
  const current = () => {
    try { lease.assertDeliveryCurrent?.(); } catch (error) { close(); throw error; }
    if (retired.aborted || ports.admission() !== lease || getCurrentDbClientSnapshot() !== db ||
        !matchesHostIpcOwnerStamp(owner, authority.readOwnerStamp()) || authority.isOwnerBoundaryPending()) close();
    requireImport(!closed.signal.aborted && ports.config === config && ports.admin === admin);
  };
  const scoped = {
    ...ports,
    captureDocument(caller: Caller) {
      current();
      const scope = scopes.get(caller) ?? ports.scope(caller);
      requireImport(scope && caller.caller === 'local' && caller.registerReplyCheck &&
        scope.registration.document === caller.callerDocument && matchesHostIpcOwnerStamp(owner, scope.registration.owner));
      scopes.set(caller, scope);
      return { identity: scope.registration, assertCurrent() {
        current();
        scope.assertCurrent();
        scope.registration.signal.throwIfAborted();
        getHostDocumentLifetime(caller).throwIfAborted();
      } };
    },
  };
  const discovery = createProviderDiscoveryImport({ ...scoped, async pick(caller) {
    const registration = scopes.get(caller)!.registration;
    const result = await ports.pick(registration, AbortSignal.any([caller.signal, registration.signal, getHostDocumentLifetime(caller), closed.signal]), caller);
    if (result === null) return null;
    requireImport(result.registration === registration && result.document === registration.document);
    const selected = Object.freeze({ ...result });
    sources.set(caller, pin(selected));
    return selected;
  } });
  const unsubscribe = onCurrentDbClientInstalled(close);
  function close() {
    if (closed.signal.aborted) return;
    closed.abort();
    unsubscribe();
    retired.removeEventListener('abort', close);
    for (const ticket of tickets.values()) ticket.dispose();
    discovery.close();
  }
  retired.addEventListener('abort', close, { once: true });
  current();

  function remember(caller: Caller, ids: string[]) {
    const registration = scopes.get(caller)!.registration;
    const signal = AbortSignal.any([registration.signal, getHostDocumentLifetime(caller)]);
    const verify = sources.get(caller);
    for (const id of ids) {
      const dispose = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', dispose);
        tickets.delete(id);
        cancelProviderImport(id);
      };
      const timer = setTimeout(dispose, 600000);
      timer.unref();
      tickets.set(id, { registration, verify, dispose });
      signal.addEventListener('abort', dispose, { once: true });
    }
    try { current(); signal.throwIfAborted(); verify?.(); }
    catch (error) { for (const id of ids) tickets.get(id)?.dispose(); throw error; }
  }
  function own(caller: Caller, id: string) {
    const doc = captureProviderDocument(scoped, caller), ticket = tickets.get(id);
    requireImport(ticket && doc.identity === ticket.registration && !ticket.busy);
    return { doc, ticket };
  }
  async function confirm(caller: Caller, id: string, target?: string, interrupt?: true): Promise<ProviderImportConfirmResult> {
    const { doc, ticket } = own(caller, id);
    const { registration, preview, revision } = ticket;
    requireImport(preview && revision && ticket.target === target && (interrupt === undefined || interrupt === true && ticket.interrupted));
    const { providerId, action } = preview;
    const local = isLocalProviderImport(id);
    const signal = AbortSignal.any([closed.signal, caller.signal, registration.signal, getHostDocumentLifetime(caller)]);
    const check = () => {
      doc.admit();
      signal.throwIfAborted();
      requireImport(tickets.get(id) === ticket && ticket.revision === revision);
      ticket.verify?.();
    };
    const consent = async (destination?: string) => {
      check();
      const request = Object.freeze({ registration, document: doc.document, importId: id, providerId, revision,
        interrupt: interrupt === true, destination });
      const result = await ports.approve(request, signal, caller);
      check();
      requireImport(result?.accepted === true && result.registration === registration && result.document === doc.document &&
        result.importId === id && result.revision === revision && result.providerId === providerId &&
        result.interrupt === request.interrupt && result.destination === destination);
      return true;
    };
    ticket.busy = true;
    let started = false, consumed = false, published = false;
    let outcome: Settlement['outcome'] = 'not-written';
    const publish = () => { published = true; outcome = 'committed'; };
    try {
      return await commands.confirm(local, local && needsLocalProviderDestinationConsent(id), check, async () => {
        if (local) {
          requireImport(target === undefined);
          await checkLocalProviderImportSource(id, doc.scope);
          const draft = localProviderImportDraft(id, doc.scope);
          requireImport(draft.kind === 'custom');
          const configs = await config.list({ migrate: false });
          check();
          for (const row of configs) {
            const keys: typeof draft.keys = {};
            for (const agent of VALID_AGENTS as readonly AgentKind[]) {
              if (!row.runtimes[agent]) continue;
              const key = config.mutationSecrets.readKey(row.id, agent);
              if (typeof key === 'string') keys[agent] = key;
            }
            if (equivalentLocalProvider(draft, row, keys)) {
              consumed = true;
              doc.reply();
              return { ok: true, providerId: row.id, authMethod: 'apiKey' };
            }
          }
        }
        if (action !== 'create' || interrupt) await consent();
        const snapshot = () => createHash('sha256').update(JSON.stringify([
          sql(handle => handle.prepare('SELECT * FROM custom_providers ORDER BY id').all()), getActiveCatalog().presets,
        ])).digest('hex');
        const original = snapshot();
        const write = () => { check(); requireImport(original === snapshot()); };
        requireImport(isDeepStrictEqual(preview, await discovery.preview(caller, id, target)));
        const views = await config.publicViewsReadOnly();
        write();
        const { draft, destinationToConfirm, resolution } = beginProviderImportConfirm(id, doc.scope, views, target);
        started = true;
        requireImport(resolution.providerId === providerId && resolution.action === action);
        if (destinationToConfirm) await commands.confirmDestination(id, doc.scope, () => consent(destinationToConfirm), write);
        const recheck = async () => {
          if (local) await checkLocalProviderImportSource(id, doc.scope, true);
          requireImport(isDeepStrictEqual(views, await config.publicViewsReadOnly()));
          write();
        };
        if (draft.kind === 'builtin') {
          const writer = config.builtinApiKeyWriter(doc.scope.dataOwnerId);
          const guard = () => { write(); writer.assertCurrent(); };
          const previous = config.builtinStore.get(draft.provider);
          guard();
          consumed = true;
          outcome = 'unknown';
          try { writer.store(draft.provider, draft.apiKey, guard); publish(); }
          catch (error) {
            const actual = config.builtinStore.get(draft.provider);
            if (actual !== previous && actual === draft.apiKey) outcome = 'committed';
            else if (actual === previous) outcome = 'unchanged';
            throw error;
          }
          const visible = builtinApiKeyPresentationId(draft.provider);
          doc.reply();
          await ports.builtinChanged(visible);
          doc.reply();
          return { ok: true, providerId: visible, authMethod: 'apiKey' };
        }
        const options = { source: 'manual-settings', ...(interrupt ? { codexImageGenerationRestartPolicy: 'interrupt' as const } : {}) } as const;
        const next = { ...draft.config, id: providerId, runtimes: { ...draft.config.runtimes } };
        let pending = false;
        if (action === 'create') {
          requireImport(validateCustomProviderConfig(next).ok);
          for (const agent of VALID_AGENTS as readonly AgentKind[]) {
            const runtime = next.runtimes[agent];
            if (!runtime || runtime.models.length || preview.authMethod === 'oauth') continue;
            await recheck();
            try {
              const fetched = await ports.fetchModels({ agent, baseUrl: runtime.baseUrl, authMethod: preview.authMethod,
                wireProtocol: runtime.wireProtocol, modelsUrl: runtime.modelsUrl ?? null, apiKey: draft.keys[agent] ?? null,
                headers: runtime.headers, redirect: 'error', responseByteLimit: 1048576 }, signal, write);
              if (!fetched.ok || !fetched.models?.length) pending = true;
              else {
                assertProviderImportModels(fetched.models);
                next.runtimes[agent] = { ...runtime, models: mergeDiscoveredRuntimeModels([], fetched.models) };
              }
            } catch { pending = true; }
            write();
          }
        }
        const existing = action === 'update' ? await getCustomProvider(storedCustomProviderId(providerId)) : null;
        if (action === 'update') { requireImport(existing); importKeysForCurrentConfig(draft, existing); }
        await recheck();
        consumed = true;
        outcome = 'unknown';
        const state = () => VALID_AGENTS.map(agent => {
          const key = storedCustomProviderId(providerId);
          return [config.mutationSecrets.readKey(key, agent), config.mutationSecrets.readHeaders(key, agent)];
        });
        const before = state();
        const result = await admin.run({ config, admitWrite: existing ? check : write }, core => existing
          ? core.updateCustomProvider(existing, draft.keys, options, latest => {
            write(); importKeysForCurrentConfig(draft, latest); return latest;
          }, recheck)
          : core.createCustomProvider(next, draft.keys, options, recheck)).catch(error => {
            doc.reply();
            if (snapshot() === original && isDeepStrictEqual(state(), before)) outcome = 'unchanged';
            throw error;
          });
        if (!result.ok) {
          outcome = 'interrupted';
          consumed = false; ticket.interrupted = true;
          doc.reply();
          return result;
        }
        publish();
        doc.reply();
        return { ok: true, providerId, authMethod: preview.authMethod, ...(pending ? { modelsPending: true } : {}) };
      });
    } catch {
      return throwIpcError('PRECONDITION_FAILED', 'Provider import did not complete');
    } finally {
      if (started) finishProviderImportConfirm(id, published);
      if (consumed || !tickets.has(id)) ticket.dispose();
      ticket.busy = false; ticket.revision = randomUUID();
      if (started) ports.settle({ importId: id, providerId, action, outcome });
    }
  }
  return {
    async file(caller: Caller, ...args: unknown[]) {
      requireImport(!args.length);
      const result = await discovery.file(caller);
      if (result) remember(caller, Array.isArray(result) ? result : [result]);
      return result;
    },
    async scan(caller: Caller) {
      const result = await discovery.scan(caller);
      remember(caller, result.items.map(item => item.importId));
      return result;
    },
    async edit(caller: Caller, id: string, input: unknown) {
      const { ticket } = own(caller, id);
      ticket.preview = undefined;
      ticket.revision = undefined;
      return discovery.edit(caller, id, input);
    },
    async preview(caller: Caller, id: string, target?: unknown) {
      const { ticket } = own(caller, id);
      requireImport(target === undefined || typeof target === 'string');
      ticket.verify?.();
      const result = await discovery.preview(caller, id, target);
      requireImport(!ticket.busy && tickets.get(id) === ticket);
      Object.assign(ticket, { preview: structuredClone(result), target, revision: randomUUID(), interrupted: false });
      return result;
    },
    cancel(caller: Caller, id: string) {
      const { ticket } = own(caller, id);
      discovery.cancel(caller, id);
      ticket.dispose();
    },
    intent(caller: Caller, id: string, target?: string, interrupt?: true) {
      const { doc, ticket } = own(caller, id);
      const { preview, revision } = ticket;
      requireImport(preview && revision && ticket.target === target && (!interrupt || ticket.interrupted));
      ticket.verify?.();
      const { providerId, action } = preview;
      return { revision, providerId, action, destination: pendingProviderDestination(id, doc.scope) };
    },
    confirm, close,
  };
}
