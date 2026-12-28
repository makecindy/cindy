import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { ActiveAppSession } from '../../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { checkedTransferStatus, type TransferStatusMethod } from '../../../../../desktop/src/shared/pluginTransferStatusCore.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../../assembly/request-document.js';
import type { createHostConfirmations } from '../../../host-confirmations.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../../provisional-session-commit.js';
import type { HostPluginContribRuntime } from '../pluginContribRuntime.js';

type Method = TransferStatusMethod;
type Lease = AdmissionLease & { assertDeliveryCurrent(): void };
type CancelResult = { cancelled: boolean } | void;

interface DesktopTransfer {
  readonly method: Method;
  readonly id: string;
  isAvailable(): boolean;
  status(signal: AbortSignal, assertCurrent: () => void): Promise<unknown>;
  cancel(assertCurrent: () => void): CancelResult | Promise<CancelResult>;
}

interface TransferPorts {
  authority: HostTaskWriteAdmissionDeps;
  admission(): Lease | null;
  runtime(): HostPluginContribRuntime | null;
  session(): ActiveAppSession;
  ownerScopeKey(): string | null;
  captureDocument: ReturnType<typeof createHostConfirmations>['captureDocument'];
  send(registration: DocumentRegistration, method: Method, status: unknown, current: () => boolean): boolean;
  methods?: readonly Method[];
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'The plugin transfer executor is unavailable');
}

function valid(check: () => void) {
  try { check(); return true; } catch { return false; }
}

function originatingExecutor(runtime: HostPluginContribRuntime, session: ActiveAppSession, method: Method, id: string) {
  const publisher = runtime.publisher;
  const contributions = runtime.contributions;
  if (method === 'plugin.publisherStatus') {
    const orchestrator = publisher.getPluginPublisherOrchestrator();
    return {
      status: () => ({ progress: publisher.readOwnedPublisherTransfer(id, session) }),
      cancel: () => orchestrator.cancelForOwner(id, session),
    };
  }
  return {
    status: () => contributions.contributionTransferStatus(id),
    cancel: () => contributions.cancelContribution(id),
  };
}

interface ContributionGuard {
  current(): void;
  status(): unknown;
  cancel(): void;
}

interface Route {
  method: Method;
  registration: DocumentRegistration;
  ownedContribution: boolean;
  retire(): void;
  delivery(): void;
  admit(): void;
  status(signal: AbortSignal, assertCurrent: () => void): unknown;
  cancel(assertCurrent: () => void): CancelResult | Promise<CancelResult>;
}

type CaptureDocument = TransferPorts['captureDocument'];

export interface PluginTransferReader {
  owns(method: Method): boolean;
  readTransfer(method: Method, id: string, ctx: HostIpcHandlerContext): Promise<{ result: unknown; isAvailable: () => boolean }>;
}

export function createRequestScopedDocumentCapture(
  base: (ctx: HostIpcHandlerContext, lease: { assertCurrent(): void }) => RequestDocumentScope | null,
) {
  const requestScopes = new WeakMap<HostIpcHandlerContext, RequestDocumentScope>();
  const captureDocument: CaptureDocument = (ctx, readOwner, check) => {
    const existing = requestScopes.get(ctx);
    if (existing) {
      if (!check || !ctx.registerReplyCheck) return null;
      const { dataOwnerId, ownerGeneration } = existing.registration.owner;
      const assertCurrent = () => {
        const owner = readOwner();
        if (!dataOwnerId || owner?.dataOwnerId !== dataOwnerId || owner.ownerGeneration !== ownerGeneration ||
            ctx.owner.dataOwnerId !== dataOwnerId || ctx.owner.ownerGeneration !== ownerGeneration) {
          throwIpcError('PRECONDITION_FAILED', 'Request document retired');
        }
        existing.assertCurrent();
        check.assertCurrent();
      };
      try { assertCurrent(); } catch { return null; }
      ctx.registerReplyCheck(() => valid(assertCurrent));
      return { registration: existing.registration, signal: existing.signal, assertCurrent };
    }
    if (!check) return null;
    const captured = base(ctx, {
      assertCurrent() {
        const owner = readOwner();
        if (!owner || owner.dataOwnerId !== ctx.owner.dataOwnerId || owner.ownerGeneration !== ctx.owner.ownerGeneration) {
          throwIpcError('PRECONDITION_FAILED', 'Request document retired');
        }
        check.assertCurrent();
      },
    });
    if (!captured) return null;
    const owner = readOwner();
    if (!owner || captured.registration.owner.dataOwnerId !== owner.dataOwnerId ||
        captured.registration.owner.ownerGeneration !== owner.ownerGeneration) return null;
    return captured;
  };
  return {
    captureDocument,
    withRequestScope<T>(req: HostIpcHandlerContext, scope: RequestDocumentScope, action: () => Promise<T>): Promise<T> {
      requestScopes.set(req, scope);
      return Promise.resolve().then(action).finally(() => {
        if (requestScopes.get(req) === scope) requestScopes.delete(req);
      });
    },
  };
}

export function createPluginTransferRoutes(ports: TransferPorts) {
  const routes = new Map<string, Route | null>();
  const owned = new Set<Method>(ports.methods ?? ['plugin.publisherStatus', 'plugin.contributionStatus']);
  const owns = (method: Method) => owned.has(method);
  let disposed = false;

  function request(ctx: HostIpcHandlerContext) {
    const lease = ports.admission();
    if (disposed || !lease || !ctx.registerReplyCheck) unavailable();
    const scope = ports.captureDocument(ctx, () => ports.authority.isOwnerBoundaryPending()
      ? null : ports.authority.readOwnerStamp(), { assertCurrent: () => lease.assertDeliveryCurrent() });
    if (!scope) unavailable();
    return { scope, lease, register: ctx.registerReplyCheck };
  }

  function capture(ctx: HostIpcHandlerContext) {
    const { scope, lease, register } = request(ctx);
    const { registration } = scope;
    const db = getCurrentDbClientSnapshot();
    const runtime = ports.runtime() ?? unavailable();
    const key = ports.ownerScopeKey();
    const session = { ...ports.session() };
    const owner = { ...registration.owner };
    if (!key || !db || db.userId !== owner.dataOwnerId ||
        session.dataOwnerId !== owner.dataOwnerId || session.generation !== owner.ownerGeneration) unavailable();
    const database = db.client.drizzle;
    const writable = captureHostTaskWriteAdmission(ports.authority, { owner });
    const delivery = () => {
      assertHostTaskOwner(ports.authority, owner);
      lease.assertDeliveryCurrent();
      const current = ports.session();
      if (disposed || registration.signal.aborted || current.dataOwnerId !== session.dataOwnerId ||
          current.generation !== session.generation || current.mode !== session.mode || ports.ownerScopeKey() !== key ||
          ports.runtime() !== runtime || ports.admission() !== lease ||
          getCurrentDbClientSnapshot() !== db || db.client.drizzle !== database) unavailable();
    };
    function admit() {
      delivery();
      writable();
      lease.assertCurrent();
    }
    admit();
    register(() => valid(delivery));

    function bind(method: Method, id: string, desktop?: DesktopTransfer, guard?: ContributionGuard) {
      scope.assertCurrent();
      admit();
      if (!owns(method) || !id || routes.has(id) || (desktop && (desktop.method !== method || desktop.id !== id))) unavailable();
      const executor = desktop ?? originatingExecutor(runtime, session, method, id);
      const check = () => {
        delivery();
        guard?.current();
        if (routes.get(id) !== route || (desktop && !desktop.isAvailable())) unavailable();
      };
      const route: Route = {
        method, registration, delivery: check, retire, ownedContribution: !!guard,
        admit() { check(); admit(); },
        status: (signal, before) => guard ? guard.status() : executor.status(signal, before),
        cancel: before => { guard?.cancel(); return executor.cancel(before); },
      };
      if (desktop && !desktop.isAvailable()) unavailable();
      scope.assertCurrent();
      admit();
      routes.set(id, route);
      function retire() {
        registration.signal.removeEventListener('abort', retire);
        if (routes.get(id) === route) routes.set(id, null);
      }
      registration.signal.addEventListener('abort', retire, { once: true });
      register(() => valid(check));
      return {
        retire,
        progress(status: unknown) {
          const current = () => valid(route.admit);
          if (!current()) return false;
          const value = structuredClone(checkedTransferStatus(method, id, status));
          return current() && ports.send(registration, method, value, current);
        },
      };
    }
    return {
      scope, runtime, admit, delivery,
      contribution: (id: string, guard: ContributionGuard) => bind('plugin.contributionStatus', id, undefined, guard),
      host: (method: Method, id: string) => bind(method, id),
      desktop: (method: Method, id: string, executor: DesktopTransfer) => bind(method, id, executor),
    };
  }

  function select(method: Method, id: string, ctx: HostIpcHandlerContext) {
    const { scope, register } = request(ctx);
    const route = routes.get(id);
    if (!route || route.method !== method || route.registration !== scope.registration) unavailable();
    const delivery = () => { scope.assertCurrent(); route.delivery(); };
    const admit = () => { scope.assertCurrent(); route.admit(); };
    const isAvailable = () => valid(delivery);
    register(isAvailable);
    return { route, admit, delivery, isAvailable };
  }

  async function cancel(method: Method, id: string, ctx: HostIpcHandlerContext, owned = false) {
    const { route, admit, delivery } = select(method, id, ctx);
    if (owned && !route.ownedContribution) unavailable();
    admit();
    const result = await route.cancel(admit);
    delivery();
    return result;
  }

  return {
    owns,
    capture,
    async readTransfer(method: Method, id: string, ctx: HostIpcHandlerContext) {
      const { route, admit, delivery, isAvailable } = select(method, id, ctx);
      admit();
      const result = await route.status(ctx.signal, admit);
      delivery();
      return { result: checkedTransferStatus(method, id, result), isAvailable };
    },
    cancel,
    cancelOwnedContribution: (id: string, ctx: HostIpcHandlerContext) => cancel('plugin.contributionStatus', id, ctx, true),
    dispose() {
      disposed = true;
      for (const route of routes.values()) route?.retire();
      routes.clear();
    },
  };
}
