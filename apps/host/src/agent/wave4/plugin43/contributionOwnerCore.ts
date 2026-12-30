import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createContributionJournal } from '../../../../../desktop/src/main/plugin-contributions/contributionSubmitCore.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError, isIpcErrorCode } from '../../../../../desktop/src/shared/ipc-errors.js';
import type { ContributionTransferView } from '../../../../../desktop/src/shared/pluginContributions.js';
import { checkedTransferStatus } from '../../../../../desktop/src/shared/pluginTransferStatusCore.js';
import { getHostDocumentLifetime } from '../../../ipc/document-lifetime.js';
import type { HostTaskWriteAdmissionDeps } from '../../provisional-session-commit.js';
import type { HostPluginContribRuntime } from '../pluginContribRuntime.js';
import { captureContributionScope } from '../pluginContributionScopeCore.js';
import type { ContributionDeviceCaller, createContributionDeviceOrigins } from './contributionDeviceOriginCore.js';
import type { ContributionSessionCaller, ContributionSessionConfirmation, createContributionSessionOrigins } from './contributionSessionOriginCore.js';
import type { createPluginTransferRoutes } from './transfers.js';

const key = z.string().min(1).max(256);
const installed = z.object({ instanceId: key, expected: z.object({
  directory: z.string().min(1).max(4096), approvalToken: key,
}).strict().optional() }).strict();
const method = 'plugin.contributionStatus';
const terminal = (status: string) => ['succeeded', 'failed', 'expired'].includes(status);
type Routes = ReturnType<typeof createPluginTransferRoutes>;
interface Writer {
  readonly runtime: HostPluginContribRuntime;
  readonly signal: AbortSignal;
  assertDesktopDrained(): void;
  assertInstallationReadable(ghostId?: string): void;
  ownerDataDir(): string;
}
interface Draft {
  writer: Writer;
  ghostId: string;
  admit(): void;
  detach(): void;
  started: boolean;
  starting: boolean;
  expiresAt: number;
}

interface Origin {
  readonly scope: { readonly registration: { readonly connection: symbol; readonly signal: AbortSignal } };
  contribution(id: string, guard: { current(): void; status(): unknown; cancel(): void; dispatched?(): boolean }): unknown;
}
interface Grant {
  assertCurrent(): void;
  assertDeliveryCurrent(): void;
}
interface Request {
  readonly origin: Origin;
  readonly writer: Writer;
  readonly runtime: HostPluginContribRuntime;
  readonly table: Map<string, Draft>;
  readonly grant: Grant;
  current(): void;
}
type Capture = (publishing: boolean) => Request;
type Origins = ReturnType<typeof createContributionDeviceOrigins>;

interface Precheck {
  readonly draft: Draft;
  cancelled: boolean;
  cancel(): void;
}

interface Claim {
  settled: boolean;
  settledOperation?: Pick<NonNullable<ContributionTransferView['operation']>, 'status' | 'operationId'>;
  connection: symbol;
  registrationSignal: AbortSignal;
  owner: string;
  writer: Writer;
  prepareDispatched: boolean;
  commitDispatched: boolean;
}
const submissions = new WeakMap<HostPluginContribRuntime, Map<string, Claim>>();
const startingGhosts = new WeakMap<HostPluginContribRuntime, Set<string>>();

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original contribution executor unavailable');
}

function recoveryCheck(previous: Claim | undefined, connection: symbol, writer: Writer,
  entry: ReturnType<HostPluginContribRuntime['prepared']['getPreparedContribution']>,
  grant: Grant) {
  if (!previous) return;
  if (previous.writer !== writer) unavailable();
  const { prepared } = writer.runtime;
  prepared.assertContributionOwner(previous.owner);
  const operation = previous.settledOperation;
  if (!operation || previous.owner !== entry.owner) unavailable();
  const { operationId } = operation;
  const account = createHash('sha256').update(prepared.contributionAccountKey()).digest('hex');
  const file = path.join(writer.ownerDataDir(), 'plugin-contributions', 'pending-' + account + '.v1.json');
  const journal = createContributionJournal({ file: () => file, writable: unavailable });
  const pending = () => journal.pendingCommits(entry.owner).filter(row => row.request.target.ghostId === entry.summary.ghostId);
  if (operation.status === 'awaiting_upload' && !previous.commitDispatched && pending().length === 0) return;
  if (previous.connection !== connection && !previous.registrationSignal.aborted) unavailable();
  function checkPending() {
    grant.assertCurrent();
    prepared.assertContributionOwner(entry.owner);
    const rows = pending();
    const [row] = rows;
    if (rows.length !== 1 || row.operationId !== operationId || row.instanceId !== entry.summary.instanceId ||
        row.installationDir !== entry.installationDir || row.approvalToken !== entry.approvalToken ||
        row.contentSha256 !== entry.contentSha256) unavailable();
  }
  checkPending();
  return async () => checkPending();
}

export function createContributionOwnerCore(ports: {
  transfers: Routes;
  authority: HostTaskWriteAdmissionDeps;
  writer(): Writer | null;
  device?: Origins;
  session?: ReturnType<typeof createContributionSessionOrigins>;
  routeLimit?: number;
}) {
  const routeLimit = ports.routeLimit ?? 256;
  const drafts = new WeakMap<object, Map<string, Draft>>();
  const deviceRoutes = new Map<string, {
    peer: string; settled: boolean; dispatched(): boolean; owned(): void; status(): ContributionTransferView; cancel(): void;
  }>();
  const deviceDrafts = new Map<string, string>();
  const unstarted = new Map<string, { runtime: HostPluginContribRuntime; table: Map<string, Draft>; draft: Draft }>();
  const prechecks = new Map<string, Precheck>();
  const active = new Map<string, { runtime: HostPluginContribRuntime; cancel(): void }>();
  const runtimes = new Set<HostPluginContribRuntime>();
  const inFlight = new Set<Promise<unknown>>();
  const cleanups = new Set<Promise<void>>();
  let retired = false;
  let retiring: Promise<void> | undefined;

  function assertActive(): void {
    if (retired) unavailable();
  }

  function releaseArtifact(runtime: HostPluginContribRuntime, id: string): Promise<void> {
    const work = runtime.prepared.releasePreparedContribution(id).catch(() => undefined).finally(() => {
      cleanups.delete(work);
    });
    cleanups.add(work);
    return work;
  }

  function routeFinished(route: { settled: boolean; dispatched(): boolean; status(): ContributionTransferView }) {
    if (route.settled) return true;
    try {
      const view = route.status();
      route.settled = view.stage === 'complete' && (!view.operation || terminal(view.operation.status));
    } catch (error) {
      route.settled = route.dispatched() && isIpcError(error) && error.code === 'NOT_FOUND';
    }
    return route.settled;
  }

  function expireDrafts() {
    const now = Date.now();
    for (const [id, item] of [...unstarted]) {
      if (item.draft.expiresAt > now || item.draft.started || item.draft.starting) continue;
      item.draft.detach();
      if (item.table.get(id) === item.draft) item.table.delete(id);
      unstarted.delete(id);
      deviceDrafts.delete(id);
      void releaseArtifact(item.runtime, id);
    }
  }

  function track<T>(work: () => Promise<T>): Promise<T> {
    assertActive();
    const promise = work();
    inFlight.add(promise);
    void promise.then(() => undefined, () => undefined).finally(() => inFlight.delete(promise));
    return promise;
  }

  function capture(ctx: HostIpcHandlerContext, publishing: boolean): Request {
    assertActive();
    expireDrafts();
    ports.device?.sweep();
    ports.session?.sweep();
    if (getDeviceLinkInvokeContext() || ctx.caller !== 'local' || !ctx.callerDocument) unavailable();
    const origin = ports.transfers.capture(ctx);
    const { runtime, scope, admit, delivery } = origin;
    const { registration } = scope;
    const writer = ports.writer() ?? unavailable();
    const { prepared, contributions } = runtime;
    const owner = prepared.contributionOwnerKey();
    const root = writer.ownerDataDir();
    if (!path.isAbsolute(root)) unavailable();
    function current() {
      if (retired || getDeviceLinkInvokeContext() || writer.signal.aborted || writer.runtime !== runtime || ports.writer() !== writer)
        unavailable();
      if (runtime.prepared !== prepared || runtime.contributions !== contributions || writer.ownerDataDir() !== root) unavailable();
      prepared.assertContributionOwner(owner);
      writer.assertDesktopDrained();
    }
    current();
    ctx.registerReplyCheck!(() => { try { current(); return true; } catch { return false; } });
    function write() {
      admit();
      if (publishing) writer.assertInstallationReadable();
    }
    const grant = captureContributionScope(ctx, {
      assertCurrent: scope.assertCurrent,
      assertBeforeCommit: write,
      document: { assertCurrent() { current(); delivery(); } },
    }, getHostDocumentLifetime(ctx), ports.authority, { assertCurrent: write });
    grant.assertCurrent();
    const table = drafts.get(registration) ?? new Map<string, Draft>();
    drafts.set(registration, table);
    runtimes.add(runtime);
    return { origin, writer, current, grant, table, runtime };
  }

  function captureSource(origins: Origins | undefined, caller: ContributionDeviceCaller, publishing: boolean): Request {
    assertActive();
    expireDrafts();
    const origin = (origins ?? unavailable()).capture(caller);
    const { runtime, link, admit, delivery } = origin;
    const writer = ports.writer() ?? unavailable();
    if (writer.runtime !== runtime) unavailable();
    const { prepared, contributions } = runtime;
    const owner = prepared.contributionOwnerKey();
    const root = writer.ownerDataDir();
    if (!path.isAbsolute(root)) unavailable();
    function current() {
      if (retired || writer.signal.aborted || writer.runtime !== runtime || ports.writer() !== writer) unavailable();
      if (runtime.prepared !== prepared || runtime.contributions !== contributions || writer.ownerDataDir() !== root) unavailable();
      prepared.assertContributionOwner(owner);
      writer.assertDesktopDrained();
    }
    current();
    const grant: Grant = {
      assertDeliveryCurrent() { assertActive(); current(); delivery(); },
      assertCurrent() {
        grant.assertDeliveryCurrent();
        admit();
        if (publishing) writer.assertInstallationReadable();
      },
    };
    grant.assertCurrent();
    const table = drafts.get(link) ?? new Map<string, Draft>();
    drafts.set(link, table);
    runtimes.add(runtime);
    return {
      origin: {
        scope: { registration: link },
        contribution(id, guard) {
          if (deviceRoutes.has(id)) unavailable();
          if (deviceRoutes.size >= routeLimit) {
            const oldest = [...deviceRoutes].find(([, route]) => routeFinished(route));
            if (oldest) deviceRoutes.delete(oldest[0]);
          }
          deviceRoutes.set(id, {
            peer: link.peer, settled: false, dispatched: () => guard.dispatched?.() === true,
            owned() {
              if (retired || ports.writer() !== writer || writer.runtime !== runtime) unavailable();
              prepared.assertContributionOwner(owner);
            },
            status: () => guard.status() as ContributionTransferView,
            cancel() {
              guard.cancel();
              runtime.contributions.cancelContribution(id);
            },
          });
        },
      },
      writer, current, grant, table, runtime,
    };
  }

  function owned(capture: Capture, raw: unknown) {
    const id = key.parse(raw);
    const request = capture(false);
    const draft = request.table.get(id);
    if (!draft || draft.writer !== request.writer) unavailable();
    draft.admit();
    return { ...request, draft, id };
  }

  function prepare(request: Capture, raw: unknown, source: 'manual' | 'ai' = 'manual') {
      return track(async () => {
        const { instanceId, expected } = installed.parse(raw);
        const { origin, writer, runtime, grant, table } = request(true);
        for (const [id, item] of table) {
          if (item.expiresAt <= Date.now()) {
            item.detach();
            table.delete(id);
            unstarted.delete(id);
          }
        }
        const result = await runtime.contributions.prepareContribution(instanceId, source, expected, grant);
        try {
          assertActive();
          grant.assertDeliveryCurrent();
        } catch (error) {
          await releaseArtifact(runtime, result.preparedId);
          throw error;
        }
        const { signal } = origin.scope.registration;
        const onAbort = () => {
          if (draft.started || draft.starting) return;
          if (table.get(result.preparedId) === draft) table.delete(result.preparedId);
          unstarted.delete(result.preparedId);
          void releaseArtifact(runtime, result.preparedId);
        };
        const draft: Draft = {
          ghostId: result.ghostId,
          writer,
          admit: grant.assertCurrent,
          detach: () => signal.removeEventListener('abort', onAbort),
          started: false,
          starting: false,
          expiresAt: Date.parse(result.expiresAt),
        };
        table.set(result.preparedId, draft);
        unstarted.set(result.preparedId, { runtime, table, draft });
        signal.addEventListener('abort', onAbort, { once: true });
        return result;
      });
  }
  function discard(request: Capture, raw: unknown) {
      return track(async () => {
        const { draft, id, runtime, grant, table } = owned(request, raw);
        if (draft.started || draft.starting || runtime.prepared.getPreparedContribution(id).pinned) unavailable();
        draft.detach();
        table.delete(id);
        unstarted.delete(id);
        await runtime.contributions.discardContribution(id, grant);
        grant.assertDeliveryCurrent();
      });
  }
  function submit(request: Capture, raw: unknown, assertCaller?: () => Promise<void>) {
      return track(async () => {
        const { origin, current, draft, id, runtime, grant, writer, table } = owned(request, raw);
        const api = runtime.contributions;
        const claims = submissions.get(runtime) ?? new Map<string, Claim>();
        submissions.set(runtime, claims);
        if (draft.starting) throwIpcError('PRECONDITION_FAILED', 'This submission is already starting');
        if (!draft.started) {
          const { connection, signal: registrationSignal } = origin.scope.registration;
          const pendingGhosts = startingGhosts.get(runtime) ?? new Set<string>();
          startingGhosts.set(runtime, pendingGhosts);
          writer.assertInstallationReadable(draft.ghostId);
          const entry = runtime.prepared.getPreparedContribution(id);
          if (entry.pinned || entry.summary.ghostId !== draft.ghostId) unavailable();
          runtime.prepared.assertPreparedInstallation(entry);
          if (!entry.summary.preflight?.actions.canSubmit) {
            const blocker = entry.summary.preflight?.blockers[0];
            throwIpcError(
              blocker?.code && isIpcErrorCode(blocker.code) ? blocker.code : 'PRECONDITION_FAILED',
              blocker?.message ?? 'Refresh the publishing summary before submitting',
            );
          }
          if (!entry.request) {
            throwIpcError('PRECONDITION_FAILED', 'Prepare this submission before submitting');
          }
          if (pendingGhosts.has(draft.ghostId)) {
            throwIpcError('PRECONDITION_FAILED', 'A submission for this plugin is already starting');
          }
          recoveryCheck(claims.get(draft.ghostId), connection, writer, entry, grant);

          draft.starting = true;
          pendingGhosts.add(draft.ghostId);
          const precheck: Precheck = {
            draft,
            cancelled: false,
            cancel() { precheck.cancelled = true; },
          };
          prechecks.set(id, precheck);

          let reconcile: (() => Promise<void>) | undefined;
          let previousClaim: Claim | undefined;
          let crossedDispatch = false;
          let cancelled = false;
          let dispatchSettled = false;
          let stop = () => {};
          try {
            await runtime.prepared.assertPreparedContent(entry);
            assertActive();
            if (precheck.cancelled) throwIpcError('MUTATION_CANCELLED', 'Submission stopped');
            current();
            grant.assertCurrent();
            writer.assertInstallationReadable(draft.ghostId);
            const verified = runtime.prepared.getPreparedContribution(id);
            if (verified !== entry || verified.pinned || verified.summary.ghostId !== draft.ghostId) unavailable();
            runtime.prepared.assertPreparedInstallation(verified);
            previousClaim = claims.get(draft.ghostId);
            reconcile = recoveryCheck(previousClaim, connection, writer, verified, grant);

            const claim: Claim = {
              settled: false,
              connection,
              registrationSignal,
              owner: verified.owner,
              writer,
              prepareDispatched: Boolean(reconcile),
              commitDispatched: Boolean(reconcile),
            };
            stop = () => {
              if (cancelled) return;
              cancelled = true;
              active.delete(id);
            };
            origin.contribution(id, {
              current,
              dispatched: () => dispatchSettled,
              status: () => api.contributionTransferStatus(id),
              cancel() {
                if (cancelled) unavailable();
                let completed = false;
                try { completed = api.contributionTransferStatus(id).stage === 'complete'; }
                catch (error) {
                  if (!isIpcError(error) || error.code !== 'NOT_FOUND') throw error;
                }
                if (completed) unavailable();
                stop();
              },
            });
            draft.detach();
            unstarted.delete(id);
            draft.started = true;
            claims.set(draft.ghostId, claim);
            active.set(id, {
              runtime,
              cancel() {
                stop();
                try { api.cancelContribution(id); } catch {}
              },
            });
            crossedDispatch = true;
          } catch (error) {
            if (!crossedDispatch) {
              draft.detach();
              if (table.get(id) === draft) table.delete(id);
              unstarted.delete(id);
              await releaseArtifact(runtime, id);
            }
            throw error;
          } finally {
            draft.starting = false;
            if (prechecks.get(id) === precheck) prechecks.delete(id);
            pendingGhosts.delete(draft.ghostId);
          }

          function live() {
            if (retired || cancelled) throwIpcError('MUTATION_CANCELLED', 'Submission stopped');
          }
          const claim = claims.get(draft.ghostId)!;
          let preAdmissionRejected = false;
          try {
            const checks = [assertCaller, reconcile].filter(check => check !== undefined);
            const started = await api.submitContribution(id, checks.length ? async () => { for (const check of checks) await check(); } : undefined, {
              assertCurrent() { live(); grant.assertCurrent(); writer.assertInstallationReadable(draft.ghostId); },
              assertDeliveryCurrent() { live(); grant.assertDeliveryCurrent(); },
            }, {
              onPreAdmissionReject() { preAdmissionRejected = true; },
              onPrepareDispatch() { claim.prepareDispatched = true; },
              onPrepareRejected() {
                if (reconcile) return;
                claim.prepareDispatched = false;
                if (claim.settled && !claim.settledOperation && !claim.commitDispatched && claims.get(draft.ghostId) === claim) {
                  claims.delete(draft.ghostId);
                }
              },
              onCommitDispatch() { claim.commitDispatched = true; },
              onSettled(operation) {
                active.delete(id);
                claim.settled = true;
                if (claims.get(draft.ghostId) !== claim) return;
                if (operation ? terminal(operation.status) : !claim.prepareDispatched) {
                  claims.delete(draft.ghostId);
                  return;
                }
                if (operation) claim.settledOperation = { operationId: operation.operationId, status: operation.status };
              },
            });
            if (started.localId !== id) unavailable();
          } catch (error) {
            if (preAdmissionRejected && claims.get(draft.ghostId) === claim) {
              if (reconcile && previousClaim) claims.set(draft.ghostId, previousClaim);
              else if (!claim.prepareDispatched) claims.delete(draft.ghostId);
              active.delete(id);
            }
            throw error;
          } finally {
            dispatchSettled = true;
          }
        }
        grant.assertDeliveryCurrent();
        const status = api.contributionTransferStatus(id);
        checkedTransferStatus(method, id, status);
        return status;
      });
  }

  function sourceApi(origins: Origins | undefined, source: 'manual' | 'ai' = 'manual') {
    function release(peer: string, id: string) {
      const item = deviceDrafts.get(id) === peer ? unstarted.get(id) : undefined;
      if (!item || item.draft.started || item.draft.starting) return;
      item.draft.detach();
      if (item.table.get(id) === item.draft) item.table.delete(id);
      unstarted.delete(id);
      deviceDrafts.delete(id);
      return releaseArtifact(item.runtime, id);
    }
    return {
      async prepare(caller: ContributionDeviceCaller, raw: unknown) {
        const result = await prepare(publishing => captureSource(origins, caller, publishing), raw, source);
        for (const id of [...deviceDrafts.keys()]) if (!unstarted.has(id)) deviceDrafts.delete(id);
        deviceDrafts.set(result.preparedId, caller.peer);
        return result;
      },
      async submit(caller: ContributionDeviceCaller, raw: unknown,
        confirm?: (summary: ReturnType<HostPluginContribRuntime['prepared']['getPreparedContribution']>['summary']) => void,
        assertCaller?: () => Promise<void>) {
        (origins ?? unavailable()).assertSource(caller);
        const id = key.safeParse(raw);
        try {
          return await submit(publishing => {
            const request = captureSource(origins, caller, publishing);
            if (confirm && id.success) confirm(request.runtime.prepared.getPreparedContribution(id.data).summary);
            return request;
          }, raw, assertCaller);
        } catch (error) {
          if (id.success) await release(caller.peer, id.data);
          throw error;
        }
      },
      discard(caller: ContributionDeviceCaller, raw: unknown) {
        return track(async () => {
          const id = key.parse(raw);
          let request: Request;
          try { request = captureSource(origins, caller, false); }
          catch (error) {
            origins?.sweep();
            throw error;
          }
          const draft = request.table.get(id);
          if (!draft || draft.writer !== request.writer || draft.started || draft.starting) unavailable();
          await release(caller.peer, id);
        });
      },
      status(caller: ContributionDeviceCaller, raw: unknown) {
        assertActive();
        const id = key.parse(raw);
        (origins ?? unavailable()).assertSource(caller);
        const route = deviceRoutes.get(id);
        if (!route || route.peer !== caller.peer) unavailable();
        route.owned();
        const view = route.status();
        checkedTransferStatus(method, id, view);
        if (view.stage === 'complete' && (!view.operation || terminal(view.operation.status))) route.settled = true;
        return view;
      },
      cancel(caller: ContributionDeviceCaller, raw: unknown) {
        assertActive();
        const id = key.parse(raw);
        (origins ?? unavailable()).assertSource(caller);
        const precheck = prechecks.get(id);
        if (precheck && deviceDrafts.get(id) === caller.peer) {
          if (precheck.cancelled || !precheck.draft.starting || precheck.draft.started) unavailable();
          precheck.cancel();
          return;
        }
        const route = deviceRoutes.get(id);
        if (!route || route.peer !== caller.peer) unavailable();
        route.owned();
        route.cancel();
      },
    };
  }

  return {
    prepare: (ctx: HostIpcHandlerContext, raw: unknown) => prepare(publishing => capture(ctx, publishing), raw),
    discard: (ctx: HostIpcHandlerContext, raw: unknown) => discard(publishing => capture(ctx, publishing), raw),
    submit: (ctx: HostIpcHandlerContext, raw: unknown) => submit(publishing => capture(ctx, publishing), raw),
    device: sourceApi(ports.device),
    session: {
      async prepare(session: ContributionSessionCaller, instanceId: unknown) {
        const sessions = ports.session ?? unavailable();
        return sourceApi(sessions, 'ai').prepare(sessions.bind(session), { instanceId });
      },
      summary(session: ContributionSessionCaller, raw: unknown) {
        assertActive();
        const sessions = ports.session ?? unavailable();
        const caller = sessions.bind(session);
        const id = key.parse(raw);
        const request = captureSource(sessions, caller, false);
        const draft = request.table.get(id);
        if (!draft || draft.writer !== request.writer || deviceDrafts.get(id) !== caller.peer) unavailable();
        return request.runtime.prepared.getPreparedContribution(id).summary;
      },
      async submit(session: ContributionSessionCaller, raw: unknown, confirmed: ContributionSessionConfirmation) {
        const sessions = ports.session ?? unavailable();
        const caller = sessions.bind(session);
        sessions.assertSource(caller);
        const id = key.parse(raw);
        if (confirmed.preparedId !== id) unavailable();
        await session.assertAccepted();
        return sourceApi(sessions, 'ai').submit(caller, id, summary => {
          if (summary.ghostId !== confirmed.ghostId || summary.version !== confirmed.version || summary.sha256 !== confirmed.sha256)
            throwIpcError('CONTRIBUTION_REVISION_STALE', 'The confirmed contribution changed; prepare it again');
        }, session.assertAccepted);
      },
      status(session: ContributionSessionCaller, raw: unknown) {
        const sessions = ports.session ?? unavailable();
        return sourceApi(sessions, 'ai').status(sessions.bind(session), raw);
      },
      scoped<T>(session: ContributionSessionCaller, run: (runtime: HostPluginContribRuntime, scope: Grant) => Promise<T>,
        writes = false): Promise<T> {
        assertActive();
        const sessions = ports.session ?? unavailable();
        const caller = sessions.bind(session, !writes);
        sessions.assertSource(caller);
        const work = async () => {
          const { runtime, grant } = captureSource(sessions, caller, false);
          const result = await run(runtime, grant);
          grant.assertDeliveryCurrent();
          return result;
        };
        return writes ? track(work) : work();
      },
      cancel(session: ContributionSessionCaller, raw: unknown) {
        const sessions = ports.session ?? unavailable();
        return sourceApi(sessions, 'ai').cancel(sessions.bind(session), raw);
      },
    },
    cancel(ctx: HostIpcHandlerContext, raw: unknown) {
      return track(async () => {
        const id = key.parse(raw);
        const precheck = prechecks.get(id);
        if (precheck) {
          const { draft, grant } = owned(publishing => capture(ctx, publishing), id);
          if (draft !== precheck.draft || !draft.starting || draft.started || precheck.cancelled) unavailable();
          precheck.cancel();
          grant.assertDeliveryCurrent();
          return;
        }
        return ports.transfers.cancelOwnedContribution(id, ctx);
      });
    },
    retire(): Promise<void> {
      if (retiring) return retiring;
      retired = true;
      retiring = (async () => {
        for (const item of [...prechecks.values()]) item.cancel();
        for (const item of [...active.values()]) item.cancel();
        active.clear();
        deviceRoutes.clear();
        deviceDrafts.clear();
        ports.device?.dispose();
        ports.session?.dispose();
        for (const runtime of runtimes) runtime.contributions.abortAllSubmissions();
        const releases: Array<Promise<void>> = [];
        for (const [id, item] of [...unstarted]) {
          unstarted.delete(id);
          item.draft.detach();
          if (item.table.get(id) === item.draft) item.table.delete(id);
          if (!item.draft.started && !item.draft.starting) releases.push(releaseArtifact(item.runtime, id));
        }
        await Promise.allSettled([
          ...inFlight,
          ...releases,
          ...cleanups,
          ...[...runtimes].map(runtime => runtime.drainContributions()),
        ]);
        while (cleanups.size > 0) await Promise.allSettled([...cleanups]);
      })();
      return retiring;
    },
  };
}
