import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { AuthorReply, AuthorReplyApproval, ReviewMarkReadInput, ReviewReadQuery } from '../../../../../desktop/src/main/plugin-contributions/apiCore.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { ZodError } from 'zod';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../../../desktop/src/shared/ipc-errors.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../../assembly/request-document.js';
import type { HostTaskWriteAdmissionDeps } from '../../provisional-session-commit.js';
import type { HostPluginContribPorts, HostPluginContribRuntime } from '../pluginContribRuntime.js';
import type { ContributionReleaseView } from '../../../../../desktop/src/shared/pluginContributions.js';
import type { RemotePluginManagementDeps } from '../../../../../desktop/src/main/cindy-brain/remotePluginManagement.js';
import { captureContributionAccount, type ContributionAccountCheck, type ContributionAccountPorts } from './contributionAccountCore.js';
import { createContributionDeviceOrigins } from './contributionDeviceOriginCore.js';
import { createContributionSessionOrigins, type ContributionSessionCaller, type ContributionSessionConfirmation } from './contributionSessionOriginCore.js';
import { createContributionOwnerCore } from './contributionOwnerCore.js';
import { createContributionSessionQueries } from './contributionSessionQueryCore.js';
import { createPluginTransferRoutes } from './transfers.js';

type TransferRoutes = ReturnType<typeof createPluginTransferRoutes>;
type ExecutionLease = AdmissionLease & { assertDeliveryCurrent(): void };
type TransferSend = Parameters<typeof createPluginTransferRoutes>[0]['send'];

export const CONTRIBUTION_EXECUTION_CHANNELS = [
  'plugin-contributions:prepare',
  'plugin-contributions:submit',
  'plugin-contributions:discard',
] as const;

const EXECUTION_CHANNEL_SET = new Set<string>([
  ...CONTRIBUTION_EXECUTION_CHANNELS,
  'plugin-contributions:cancel',
]);

export function isContributionExecutionChannel(name: string): boolean {
  return EXECUTION_CHANNEL_SET.has(name);
}

export interface ContributionExecutionSource {
  assertDesktopDrained(): void;
  send?: TransferSend;
  onTransfers?: (transfers: TransferRoutes | null) => void;
}

export interface ContributionExecutionPorts {
  source?: ContributionExecutionSource;
  authority: HostTaskWriteAdmissionDeps;
  admission(): ExecutionLease | null;
  captureDocument(req: HostIpcHandlerContext, lease: { assertCurrent(): void }): RequestDocumentScope | null;
  runtime(): HostPluginContribRuntime;
  pluginSource(): Pick<HostPluginContribPorts, 'session' | 'ownerScopeKey' | 'ownerDataDir' | 'manager'>;
  life: AbortSignal;
  sendWindow?: (registration: DocumentRegistration, channel: string, payload: unknown) => boolean;
  account?: ContributionAccountPorts;
  routeLimit?: number;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original contribution executor unavailable');
}

export type ContributionDevicePublication = NonNullable<RemotePluginManagementDeps['publication']> & { offered(): boolean };

export interface ContributionSessionPublication {
  ownerKey(): string;
  assertOwner(owner: string): void;
  accountAllowed(sessionId: string, sessionInstanceId: string): ContributionAccountCheck | undefined;
  prepare(session: ContributionSessionCaller, instanceId: string): Promise<unknown>;
  summary(session: ContributionSessionCaller, preparedId: string): unknown;
  submit(session: ContributionSessionCaller, preparedId: string, confirmed: ContributionSessionConfirmation): Promise<unknown>;
  status(session: ContributionSessionCaller, transferId: string): unknown;
  cancel(session: ContributionSessionCaller, transferId: string): void;
  list(session: ContributionSessionCaller, input: unknown): Promise<unknown>;
  detail(session: ContributionSessionCaller, pluginId: string, cursor?: string): Promise<unknown>;
  submission(session: ContributionSessionCaller, pluginId: string, submissionId: string): Promise<unknown>;
  readReviews(session: ContributionSessionCaller, query: ReviewReadQuery): Promise<Record<string, unknown>>;
  markReviewRead(session: ContributionSessionCaller, input: ReviewMarkReadInput): Promise<boolean>;
  replyToReview(session: ContributionSessionCaller, input: AuthorReply, approve: AuthorReplyApproval): Promise<boolean>;
  reviewTarget(session: ContributionSessionCaller, pluginId: string, releaseId: string): Promise<{ name: string; release: ContributionReleaseView }>;
  delist(session: ContributionSessionCaller, input: unknown): Promise<unknown>;
  cancelReview(session: ContributionSessionCaller, pluginId: string, release: unknown, confirmed: ContributionSessionConfirmation): Promise<unknown>;
  mapContributionError(error: unknown): never;
}


export function createContributionExecutionBridge(ports: ContributionExecutionPorts) {
  const { source } = ports;
  if (!source) {
    return {
      bind(name: string): ((payload: unknown) => Promise<unknown>) | null {
        if ((CONTRIBUTION_EXECUTION_CHANNELS as readonly string[]).includes(name)) {
          return async () => unavailable();
        }
        return null;
      },
      transfers: (): TransferRoutes | null => null,
      device: null as ContributionDevicePublication | null,
      session: null as ContributionSessionPublication | null,
      async retire(): Promise<void> {},
    };
  }

  const executionLife = new AbortController();
  const requestScopes = new WeakMap<HostIpcHandlerContext, RequestDocumentScope>();
  let retired = false;
  let retiring: Promise<void> | undefined;
  let activeWriter: {
    readonly runtime: HostPluginContribRuntime;
    readonly signal: AbortSignal;
    assertDesktopDrained(): void;
    assertInstallationReadable(ghostId?: string): void;
    ownerDataDir(): string;
  } | undefined;

  const onLifeAbort = () => executionLife.abort();
  if (ports.life.aborted) executionLife.abort();
  else ports.life.addEventListener('abort', onLifeAbort, { once: true });

  const captureDocument: Parameters<typeof createPluginTransferRoutes>[0]['captureDocument'] = (ctx, readOwner, check) => {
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
      ctx.registerReplyCheck(() => { try { assertCurrent(); return true; } catch { return false; } });
      return { registration: existing.registration, signal: existing.signal, assertCurrent };
    }
    if (!check) return null;
    const captured = ports.captureDocument(ctx, {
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

  const transfers = createPluginTransferRoutes({
    authority: ports.authority,
    admission: () => (retired || executionLife.signal.aborted ? null : ports.admission()),
    runtime: () => (retired || executionLife.signal.aborted ? null : ports.runtime()),
    session: () => ports.pluginSource().session(),
    ownerScopeKey: () => ports.pluginSource().ownerScopeKey(),
    captureDocument,
    send: source.send ?? ((registration, method, status, current) => {
      if (!current() || !ports.sendWindow) return false;
      return ports.sendWindow(registration, method, status);
    }),
  });
  source.onTransfers?.(transfers);

  const originPorts = {
    authority: ports.authority,
    admission: () => (retired || executionLife.signal.aborted ? null : ports.admission()),
    runtime: () => (retired || executionLife.signal.aborted ? null : ports.runtime()),
    session: () => ports.pluginSource().session(),
    ownerScopeKey: () => ports.pluginSource().ownerScopeKey(),
  };
  const owner = createContributionOwnerCore({
    transfers,
    routeLimit: ports.routeLimit,
    authority: ports.authority,
    device: createContributionDeviceOrigins(originPorts),
    session: createContributionSessionOrigins(originPorts),
    writer() {
      if (retired || executionLife.signal.aborted) return null;
      if (!activeWriter) {
        const runtime = ports.runtime();
        activeWriter = {
          runtime,
          signal: executionLife.signal,
          assertDesktopDrained: () => source.assertDesktopDrained(),
          assertInstallationReadable: ghostId => ports.pluginSource().manager().assertContributionReadAvailable(ghostId),
          ownerDataDir: () => ports.pluginSource().ownerDataDir(),
        };
      }
      return activeWriter;
    },
  });

  const queries = createContributionSessionQueries(owner.session.scoped);

  function mapError(error: unknown): never {
    if (error instanceof ZodError) throwIpcError('INVALID_PARAMS', 'Invalid contribution request');
    if (isIpcError(error)) throw error;
    return ports.runtime().contributions.mapContributionError(error);
  }

  function invoke(
    req: HostIpcHandlerContext,
    scope: RequestDocumentScope,
    action: () => Promise<unknown>,
  ): Promise<unknown> {
    requestScopes.set(req, scope);
    return Promise.resolve().then(action).catch(mapError).finally(() => {
      if (requestScopes.get(req) === scope) requestScopes.delete(req);
    });
  }

  return {
    bind(name: string, req: HostIpcHandlerContext, scope: RequestDocumentScope): ((payload: unknown) => Promise<unknown>) | null {
      switch (name) {
        case 'plugin-contributions:prepare':
          return payload => invoke(req, scope, () => owner.prepare(req, payload));
        case 'plugin-contributions:submit':
          return payload => invoke(req, scope, () => owner.submit(req, payload));
        case 'plugin-contributions:discard':
          return payload => invoke(req, scope, () => owner.discard(req, payload));
        case 'plugin-contributions:cancel':
          return payload => invoke(req, scope, () => owner.cancel(req, payload));
        default:
          return null;
      }
    },
    transfers: (): TransferRoutes | null => (retired ? null : transfers),
    device: {
      offered() {
        if (retired || executionLife.signal.aborted) return false;
        try { source.assertDesktopDrained(); return true; } catch { return false; }
      },
      prepare: (instanceId, expected, caller) => owner.device.prepare(caller, { instanceId, expected }),
      async submit(preparedId, assertCaller, caller) {
        await assertCaller();
        return owner.device.submit(caller, preparedId);
      },
      status: (transferId, caller) => owner.device.status(caller, transferId),
      discard: (preparedId, caller) => owner.device.discard(caller, preparedId),
    } satisfies ContributionDevicePublication,
    session: {
      ownerKey() {
        if (retired || executionLife.signal.aborted) unavailable();
        source.assertDesktopDrained();
        return ports.runtime().prepared.contributionOwnerKey();
      },
      assertOwner(key) {
        if (retired || executionLife.signal.aborted) unavailable();
        ports.runtime().prepared.assertContributionOwner(key);
      },
      accountAllowed(sessionId, sessionInstanceId) {
        const live = () => !retired && !executionLife.signal.aborted;
        const check = live() ? captureContributionAccount(ports.account, sessionId, sessionInstanceId) : undefined;
        return check && (async acceptedOperation => live() && await check(acceptedOperation) && live());
      },
      prepare: (session, instanceId) => owner.session.prepare(session, instanceId),
      summary: (session, preparedId) => owner.session.summary(session, preparedId),
      submit: (session, preparedId, confirmed) => owner.session.submit(session, preparedId, confirmed),
      status: (session, transferId) => owner.session.status(session, transferId),
      cancel: (session, transferId) => owner.session.cancel(session, transferId),
      list: (session, input) => queries.list(session, input),
      detail: (session, pluginId, cursor) => queries.detail(session, pluginId, cursor),
      submission: (session, pluginId, submissionId) => queries.submission(session, pluginId, submissionId),
      readReviews: (session, query) => queries.readReviews(session, query),
      markReviewRead: (session, input) => queries.markReviewRead(session, input),
      replyToReview: (session, input, approve) => queries.replyToReview(session, input, approve),
      reviewTarget: (session, pluginId, releaseId) => queries.reviewTarget(session, pluginId, releaseId),
      delist: (session, input) => queries.delist(session, input),
      cancelReview: (session, pluginId, release, confirmed) => queries.cancelReview(session, pluginId, release, confirmed),
      mapContributionError: error => ports.runtime().contributions.mapContributionError(error),
    } satisfies ContributionSessionPublication,
    retire(): Promise<void> {
      if (retiring) return retiring;
      retired = true;
      ports.life.removeEventListener('abort', onLifeAbort);
      executionLife.abort();
      retiring = (async () => {
        try { await owner.retire(); }
        finally {
          transfers.dispose();
          source.onTransfers?.(null);
        }
      })();
      return retiring;
    },
  };
}
