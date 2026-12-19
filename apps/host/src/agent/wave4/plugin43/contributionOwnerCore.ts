import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createContributionJournal } from '../../../../../desktop/src/main/plugin-contributions/contributionSubmitCore.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError, isIpcErrorCode } from '../../../../../desktop/src/shared/ipc-errors.js';
import { checkedTransferStatus } from '../../../../../desktop/src/shared/pluginTransferStatusCore.js';
import type { DocumentRegistration } from '../../../assembly/request-document.js';
import { getHostDocumentLifetime } from '../../../ipc/document-lifetime.js';
import type { HostTaskWriteAdmissionDeps } from '../../provisional-session-commit.js';
import type { HostPluginContribRuntime } from '../pluginContribRuntime.js';
import { captureContributionScope } from '../pluginContributionScopeCore.js';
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

interface Precheck {
  readonly draft: Draft;
  cancelled: boolean;
  cancel(): void;
}

interface Claim {
  id: string;
  connection: symbol;
  registrationSignal: AbortSignal;
  owner: string;
  writer: Writer;
  admitted: boolean;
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
  grant: ReturnType<typeof captureContributionScope>) {
  if (!previous) return;
  if (previous.writer !== writer) unavailable();
  const { contributions, prepared } = writer.runtime;
  const prior = contributions.contributionTransferStatus(previous.id);
  if (prior.stage !== 'complete') unavailable();
  if (!prior.operation) {
    if (previous.admitted && !previous.prepareDispatched) return;
    unavailable();
  }
  if (terminal(prior.operation.status)) return;
  if (previous.owner !== entry.owner) unavailable();
  const { operationId } = prior.operation;
  const account = createHash('sha256').update(prepared.contributionAccountKey()).digest('hex');
  const file = path.join(writer.ownerDataDir(), 'plugin-contributions', 'pending-' + account + '.v1.json');
  const journal = createContributionJournal({ file: () => file, writable: unavailable });
  const pending = () => journal.pendingCommits(entry.owner).filter(row => row.request.target.ghostId === entry.summary.ghostId);
  if (prior.operation.status === 'awaiting_upload' && !previous.commitDispatched && pending().length === 0) return;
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
}) {
  const drafts = new WeakMap<DocumentRegistration, Map<string, Draft>>();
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

  function track<T>(work: () => Promise<T>): Promise<T> {
    assertActive();
    const promise = work();
    inFlight.add(promise);
    void promise.then(() => undefined, () => undefined).finally(() => inFlight.delete(promise));
    return promise;
  }

  function capture(ctx: HostIpcHandlerContext, publishing: boolean) {
    assertActive();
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

  function owned(ctx: HostIpcHandlerContext, raw: unknown) {
    const id = key.parse(raw);
    const request = capture(ctx, false);
    const draft = request.table.get(id);
    if (!draft || draft.writer !== request.writer) unavailable();
    draft.admit();
    return { ...request, draft, id };
  }

  return {
    prepare(ctx: HostIpcHandlerContext, raw: unknown) {
      return track(async () => {
        const { instanceId, expected } = installed.parse(raw);
        const { origin, writer, runtime, grant, table } = capture(ctx, true);
        for (const [id, item] of table) {
          if (item.expiresAt <= Date.now()) {
            item.detach();
            table.delete(id);
            unstarted.delete(id);
          }
        }
        const result = await runtime.contributions.prepareContribution(instanceId, 'manual', expected, grant);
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
    },
    discard(ctx: HostIpcHandlerContext, raw: unknown) {
      return track(async () => {
        const { draft, id, runtime, grant, table } = owned(ctx, raw);
        if (draft.started || draft.starting || runtime.prepared.getPreparedContribution(id).pinned) unavailable();
        draft.detach();
        table.delete(id);
        unstarted.delete(id);
        await runtime.contributions.discardContribution(id, grant);
        grant.assertDeliveryCurrent();
      });
    },
    submit(ctx: HostIpcHandlerContext, raw: unknown) {
      return track(async () => {
        const { origin, current, draft, id, runtime, grant, writer, table } = owned(ctx, raw);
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
              id,
              connection,
              registrationSignal,
              owner: verified.owner,
              writer,
              admitted: false,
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
              status() {
                const view = api.contributionTransferStatus(id);
                if (view.stage === 'complete') active.delete(id);
                if (claims.get(draft.ghostId) === claim && view.stage === 'complete' &&
                    ((view.operation && terminal(view.operation.status)) ||
                      (!view.operation && claim.admitted && !claim.prepareDispatched))) {
                  claims.delete(draft.ghostId);
                }
                return view;
              },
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
            const started = await api.submitContribution(id, reconcile, {
              assertCurrent() { live(); grant.assertCurrent(); writer.assertInstallationReadable(draft.ghostId); },
              assertDeliveryCurrent() { live(); grant.assertDeliveryCurrent(); },
            }, {
              onAdmitted() { claim.admitted = true; },
              onPreAdmissionReject() { preAdmissionRejected = true; },
              onPrepareDispatch() { claim.prepareDispatched = true; },
              onCommitDispatch() { claim.commitDispatched = true; },
            });
            if (started.localId !== id) unavailable();
          } catch (error) {
            if (preAdmissionRejected && claims.get(draft.ghostId) === claim) {
              if (reconcile && previousClaim) claims.set(draft.ghostId, previousClaim);
              else if (!claim.prepareDispatched) claims.delete(draft.ghostId);
              active.delete(id);
            }
            throw error;
          }
        }
        grant.assertDeliveryCurrent();
        const status = api.contributionTransferStatus(id);
        checkedTransferStatus(method, id, status);
        return status;
      });
    },
    cancel(ctx: HostIpcHandlerContext, raw: unknown) {
      return track(async () => {
        const id = key.parse(raw);
        const precheck = prechecks.get(id);
        if (precheck) {
          const { draft, grant } = owned(ctx, id);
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
