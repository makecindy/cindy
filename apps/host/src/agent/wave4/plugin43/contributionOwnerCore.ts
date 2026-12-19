import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createContributionJournal } from '../../../../../desktop/src/main/plugin-contributions/contributionSubmitCore.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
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
  assertInstallationReadable(): void;
  ownerDataDir(): string;
}
interface Draft {
  writer: Writer;
  ghostId: string;
  admit(): void;
  started: boolean;
  expiresAt: number;
}

interface Claim { id: string; connection: symbol; writer: Writer }
const submissions = new WeakMap<HostPluginContribRuntime, Map<string, Claim>>();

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
  if (prior.stage !== 'complete' || !prior.operation) unavailable();
  if (terminal(prior.operation.status)) return;
  if (previous.connection !== connection) unavailable();
  const { operationId } = prior.operation;
  const account = createHash('sha256').update(prepared.contributionAccountKey()).digest('hex');
  const file = path.join(writer.ownerDataDir(), 'plugin-contributions', 'pending-' + account + '.v1.json');
  const journal = createContributionJournal({ file: () => file, writable: unavailable });
  function checkPending() {
    grant.assertCurrent();
    prepared.assertContributionOwner(entry.owner);
    const rows = journal.pendingCommits(entry.owner).filter(row => row.request.target.ghostId === entry.summary.ghostId);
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

  function capture(ctx: HostIpcHandlerContext, publishing: boolean) {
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
      if (getDeviceLinkInvokeContext() || writer.signal.aborted || writer.runtime !== runtime || ports.writer() !== writer)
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
    async prepare(ctx: HostIpcHandlerContext, raw: unknown) {
      const { instanceId, expected } = installed.parse(raw);
      const { writer, runtime, grant, table } = capture(ctx, true);
      for (const [id, draft] of table) if (draft.expiresAt <= Date.now()) table.delete(id);
      const result = await runtime.contributions.prepareContribution(instanceId, 'manual', expected, grant);
      grant.assertDeliveryCurrent();
      table.set(result.preparedId, { ghostId: result.ghostId, writer, admit: grant.assertCurrent,
        started: false, expiresAt: Date.parse(result.expiresAt) });
      return result;
    },
    async discard(ctx: HostIpcHandlerContext, raw: unknown) {
      const { draft, id, runtime, grant, table } = owned(ctx, raw);
      if (draft.started || runtime.prepared.getPreparedContribution(id).pinned) unavailable();
      table.delete(id);
      await runtime.contributions.discardContribution(id, grant);
      grant.assertDeliveryCurrent();
    },
    async submit(ctx: HostIpcHandlerContext, raw: unknown) {
      const { origin, current, draft, id, runtime, grant, writer } = owned(ctx, raw);
      const api = runtime.contributions;
      const claims = submissions.get(runtime) ?? new Map<string, Claim>();
      submissions.set(runtime, claims);
      if (!draft.started) {
        const { connection } = origin.scope.registration;
        const entry = runtime.prepared.getPreparedContribution(id);
        if (entry.pinned || entry.summary.ghostId !== draft.ghostId) unavailable();
        runtime.prepared.assertPreparedInstallation(entry);
        const reconcile = recoveryCheck(claims.get(draft.ghostId), connection, writer, entry, grant);
        const claim = { id, connection, writer };
        let cancelled = false;
        origin.contribution(id, {
          current,
          status() {
            const view = api.contributionTransferStatus(id);
            if (claims.get(draft.ghostId) === claim && view.stage === 'complete' && view.operation &&
                terminal(view.operation.status)) claims.delete(draft.ghostId);
            return view;
          },
          cancel() {
            if (cancelled || api.contributionTransferStatus(id).stage === 'complete') unavailable();
            cancelled = true;
          },
        });
        draft.started = true;
        claims.set(draft.ghostId, claim);
        function live() {
          if (cancelled) throwIpcError('MUTATION_CANCELLED', 'Submission stopped');
        }
        const started = await api.submitContribution(id, reconcile, {
          assertCurrent() { live(); grant.assertCurrent(); },
          assertDeliveryCurrent() { live(); grant.assertDeliveryCurrent(); },
        });
        if (started.localId !== id) unavailable();
      }
      grant.assertDeliveryCurrent();
      const status = api.contributionTransferStatus(id);
      checkedTransferStatus(method, id, status);
      return status;
    },
    cancel(ctx: HostIpcHandlerContext, raw: unknown) {
      return ports.transfers.cancelOwnedContribution(key.parse(raw), ctx);
    },
  };
}
