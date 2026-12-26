import { randomUUID } from 'node:crypto';
import type { HostIpcHandlerContext as Caller } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderFileSelection } from '../../../../desktop/src/main/host-window-adapters/m7ProviderImportPicker.js';
import { createProviderModelFetch } from '../../../../desktop/src/main/maker-host/providerModelFetchCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { getHostDocumentLifetime, requireHostWindowBinding } from '../../ipc/document-lifetime.js';
import { hostOutbound } from '../../outbound.mjs';
import { captureHostTaskWriteAdmission } from '../provisional-session-commit.js';
import { createProviderImportCommit, type ProviderImportPorts } from './providerImportCommit.js';

type Inputs = Omit<ProviderImportPorts, 'pick' | 'approve' | 'fetchModels'>;
type Request = { id: string; target?: string; interrupt?: true };
type Intent = ReturnType<ReturnType<typeof createProviderImportCommit>['intent']>;
type Permit = {
  registration: DocumentRegistration;
  check(): void;
  expires: number;
  confirmation?: Request & Intent;
};

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original provider import required');
}

export function createImportAccess(ports: Inputs) {
  const grants = new Map<string, Permit>();
  const selections = new WeakMap<Caller, ProviderFileSelection>();
  const approved = new WeakMap<Caller, Permit>();
  const access = createProviderImportCommit({
    ...ports,
    async pick(registration, signal, caller) {
      signal.throwIfAborted();
      const selection = selections.get(caller) ?? deny();
      selections.delete(caller);
      if (selection.document !== registration.document) deny();
      return { ...selection, registration };
    },
    async approve(request, signal, caller) {
      signal.throwIfAborted();
      const grant = approved.get(caller) ?? deny();
      const original = grant.confirmation ?? deny();
      grant.check();
      if (grant.registration !== request.registration || request.importId !== original.id ||
          request.revision !== original.revision || request.providerId !== original.providerId ||
          request.interrupt !== Boolean(original.interrupt) ||
          (request.destination !== undefined && request.destination !== original.destination)) deny();
      return { ...request, accepted: true };
    },
    async fetchModels(spec, signal, check) {
      const run = createProviderModelFetch({
        ...ports.config.oauth,
        outboundFetch(url, init) {
          check();
          return hostOutbound.outboundFetch(url, { ...init, signal: init?.signal
            ? AbortSignal.any([init.signal, signal]) : signal, redirect: 'error' }, check);
        },
      });
      return run.fetchProviderModels(spec);
    },
  });
  ports.retired.addEventListener('abort', () => grants.clear(), { once: true });

  function capture(caller: Caller) {
    requireHostWindowBinding(caller);
    const scope = ports.scope(caller) ?? deny();
    if (getHostDocumentLifetime(caller) !== ports.retired || scope.registration.document !== caller.callerDocument) deny();
    scope.assertCurrent();
    return scope.registration;
  }
  function issue(caller: Caller, request?: Request) {
    const registration = capture(caller);
    const check = captureHostTaskWriteAdmission(ports.authority, { owner: caller.owner, signal: registration.signal });
    check();
    const expires = Date.now() + 120_000;
    for (const [key, grant] of grants) {
      if (grant.expires <= Date.now() || grant.confirmation?.id === request?.id) grants.delete(key);
    }
    if (grants.size >= 64) deny();
    const ticket = randomUUID();
    const confirmation = request && { ...request, ...access.intent(caller, request.id, request.target, request.interrupt) };
    grants.set(ticket, { registration, expires, check, confirmation });
    return { ticket, confirmation };
  }
  function beginSelection(caller: Caller) {
    return { ticket: issue(caller).ticket };
  }
  function beginApproval(caller: Caller, input: Request) {
    const { ticket, confirmation } = issue(caller, input);
    const { action, destination, providerId } = confirmation ?? deny();
    return { ticket, action, providerId, ...(destination && { destination }) };
  }
  function take(caller: Caller, token: string) {
    const grant = grants.get(token) ?? deny();
    if (capture(caller) !== grant.registration) deny();
    grants.delete(token);
    if (Date.now() >= grant.expires) deny();
    grant.check();
    return grant;
  }
  return {
    scan: access.scan, edit: access.edit, preview: access.preview, cancel: access.cancel,
    async select(caller: Caller, input: { start: true } | { ticket: string; selected: ProviderFileSelection }) {
      if ('start' in input) return beginSelection(caller);
      if (take(caller, input.ticket).confirmation) deny();
      selections.set(caller, input.selected);
      const ids = await access.file(caller);
      if (!ids) deny();
      return { ids: Array.isArray(ids) ? ids : [ids] };
    },
    async commit(caller: Caller, input: Request | { ticket: string }) {
      if ('id' in input) return beginApproval(caller, input);
      const grant = take(caller, input.ticket);
      const { id, target, interrupt, revision } = grant.confirmation ?? deny();
      if (access.intent(caller, id, target, interrupt).revision !== revision) deny();
      approved.set(caller, grant);
      return access.confirm(caller, id, target, interrupt);
    },
  };
}
