import crypto from 'node:crypto';
import { createContributionJournal, admitContributionSubmit, submissionView, executeContributionSubmit, type Submission } from './contributionSubmitCore.js';
import { prepareContributionWithPorts, type ContributionRequestScope } from './contributionPrepareCore.js';
import { createContributionQueryCore, type ContributionQueryPorts } from './contributionQueryCore.js';
import * as wire from '../../shared/pluginContributionContract.js';
import type {
  ContributionInstallationBinding,
  ContributionReleaseView,
  ContributionTransferView,
  MyPluginDetailView,
  MyPluginFilter,
  MyPluginLocalInstallation,
  MyPluginPageView,
  MyPluginReleasePageView,
  MyPluginView,
} from '../../shared/pluginContributions.js';
import {
  ghostPermissionItems,
  validateStoredGhostManifest,
  type InstalledGhost,
} from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type { GhostManager } from '../cindy-brain/GhostManager.js';
import type { createPutLocalFile } from '../plugin-publisher/putObjectCore.js';
import { PluginMarketLedger } from '../plugin-market/ledger.js';
import { isIpcError, isIpcErrorCode } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { AuthorReply, AuthorReplyApproval, ContributionApiCore, ReviewMarkReadInput, ReviewReadQuery } from './apiCore.js';
import type { PreparedContributionStore, PreparedEntry } from './preparedCore.js';
import type { ContributionWriterGate } from './contributionWriterHandoffCore.js';

export interface ContributionRuntimeScope extends ContributionRequestScope {
  assertDeliveryCurrent?(): void;
}

export interface ContributionsRuntimePorts {
  api(assertCaller?: () => Promise<void>, scope?: ContributionRequestScope): ContributionApiCore;
  prepared: Pick<PreparedContributionStore,
    | 'assertContributionOwner'
    | 'assertPreparedInstallation'
    | 'assertPreparedContent'
    | 'contributionAccountKey'
    | 'getPreparedContribution'
    | 'prepareInstalledContribution'
    | 'releasePreparedContribution'
    | 'readContributionInstallation'>;
  manager(): Pick<GhostManager, 'list' | 'assertContributionReadAvailable' | 'approvedInstallEvidence'>;
  contributionPath(name: string): string;
  ledgerPath(): string;
  passive(): boolean;
  endpoint(): string;
  development(): boolean;
  putLocalFile: ReturnType<typeof createPutLocalFile>;
  isServerApiError(error: unknown): error is { code: string; statusCode: number };
  clientVersion(): string;
  queryTransport: Omit<ContributionQueryPorts['transport'], 'outboundFetch'>;
  outboundFetch(url: Parameters<typeof fetch>[0], init: RequestInit | undefined): Promise<Response>;
  watch?(handlers: { authChanged(): void; quit(): void }): void;
  writers: ContributionWriterGate;
}

function combinedScope(original: ContributionRuntimeScope, current?: ContributionRuntimeScope): ContributionRuntimeScope {
  const scope: ContributionRuntimeScope = { ...current, assertCurrent() { original.assertCurrent(); current?.assertCurrent(); } };
  if (original.assertDeliveryCurrent || current?.assertDeliveryCurrent) {
    scope.assertDeliveryCurrent = () => {
      (original.assertDeliveryCurrent ?? original.assertCurrent).call(original);
      if (current) (current.assertDeliveryCurrent ?? current.assertCurrent).call(current);
    };
  }
  return scope;
}

export function createContributionsRuntime(ports: ContributionsRuntimePorts) {
  const { prepared } = ports;
  const preparedDocuments = new WeakMap<PreparedEntry, ContributionRuntimeScope>();
  const submissions = new Map<string, Submission>();
  let hooked = false;

  function journalFile(): string {
    const account = crypto.createHash('sha256').update(prepared.contributionAccountKey()).digest('hex');
    return ports.contributionPath(`pending-${account}.v1.json`);
  }

  const journal = createContributionJournal({
    file(owner) {
      prepared.assertContributionOwner(owner);
      return journalFile();
    },
    writable: assertWritableInstance,
  });

  function enterWriter(): () => void {
    return ports.writers.enter();
  }

  function currentSubmission(id: string): Submission {
    const value = submissions.get(id);
    if (!value) throwIpcError('NOT_FOUND', 'Current submission not found');
    prepared.assertContributionOwner(value.entry.owner);
    return value;
  }
  function safeCode(error: unknown): string {
    if (isIpcError(error)) return error.code;
    if (
      ports.isServerApiError(error) &&
      (wire.CONTRIBUTION_ERROR_CODES as readonly string[]).includes(error.code)
    )
      return error.code;
    return 'INTERNAL';
  }
  function mapContributionError(error: unknown): never {
    if (isIpcError(error)) throw error;
    const code = safeCode(error);
    throwIpcError(isIpcErrorCode(code) ? code : 'INTERNAL', 'Community contribution request failed');
  }

  function assertWritableInstance(): void {
    if (ports.passive())
      throwIpcError('PRECONDITION_FAILED', 'Use the active Cindy instance for publishing');
  }

  function assertClientPublishingTarget(plugin: Pick<wire.MyPluginSummary, 'publisherKind'>): void {
    if (plugin.publisherKind === 'official')
      throwIpcError('OFFICIAL_PLUGIN_GITHUB_REQUIRED', 'Submit official public plugins through GitHub to keep repository source complete and maintainable');
  }

  async function prepareContribution(
    instanceId: string,
    source: 'manual' | 'ai',
    expected?: ContributionInstallationBinding,
    scope?: ContributionRuntimeScope,
  ) {
    assertWritableInstance();
    const leave = enterWriter();
    try {
      const api = ports.api(undefined, scope);
      const result = await prepareContributionWithPorts({
        api, installation: prepared.readContributionInstallation, entry: prepared.getPreparedContribution,
        prepare: (id, kind, binding) => prepared.prepareInstalledContribution(id, kind, binding, scope?.assertCurrent),
        verify: prepared.assertPreparedInstallation, release: prepared.releasePreparedContribution,
        assertCurrent: () => { scope?.assertCurrent(); prepared.assertContributionOwner(api.owner); },
      }, instanceId, source, expected);
      if (scope) preparedDocuments.set(prepared.getPreparedContribution(result.preparedId), scope);
      return result;
    } finally { leave(); }
  }

  async function discardContribution(preparedId: string, scope?: ContributionRuntimeScope): Promise<void> {
    const leave = enterWriter();
    try {
      const entry = prepared.getPreparedContribution(preparedId);
      if (entry.pinned) return;
      scope?.assertCurrent();
      await prepared.releasePreparedContribution(preparedId);
    } finally { leave(); }
  }

  async function submitContribution(
    preparedId: string,
    assertCaller?: () => Promise<void>,
    scope?: ContributionRuntimeScope,
    onSettled?: (operation: ContributionTransferView['operation']) => void,
  ): Promise<ContributionTransferView> {
    const leave = enterWriter();
    let background = false;
    try {
      scope?.assertCurrent();
      const original = preparedDocuments.get(prepared.getPreparedContribution(preparedId));
      if (original) scope = combinedScope(original, scope);
      return await admitContributionSubmit(preparedId, {
        submissions, assertWritableInstance,
        getPreparedContribution: prepared.getPreparedContribution,
        assertPreparedInstallation: prepared.assertPreparedInstallation,
        assertPreparedContent: prepared.assertPreparedContent,
        releasePreparedContribution(id) {
          const released = prepared.releasePreparedContribution(id);
          if (background) {
            void released.then(leave, leave);
            const submission = submissions.get(id);
            if (submission?.stage === 'complete') onSettled?.(submission.operation);
          }
          return released;
        },
        safeCode, track: trackSubmissions,
        execute(value) {
          background = true;
          return submit(value, assertCaller, scope);
        },
      }, scope, assertCaller);
    } finally {
      if (!background) leave();
    }
  }

  function abortForeignSubmissions(): void {
    for (const item of submissions.values()) {
      try { prepared.assertContributionOwner(item.entry.owner); }
      catch { item.controller.abort(); }
    }
  }
  function abortAllSubmissions(): void {
    for (const item of submissions.values()) item.controller.abort();
  }

  function trackSubmissions() {
    if (!hooked) {
      hooked = true;
      ports.watch?.({ authChanged: abortForeignSubmissions, quit: abortAllSubmissions });
    }
  }

  function deliveryPhase(scope?: ContributionRuntimeScope) {
    const deliver = scope?.assertDeliveryCurrent;
    if (!scope || !deliver) return { scope, committed: () => false, markCommitted() {} };
    let committed = false;
    return {
      scope: { ...scope, assertCurrent() { if (committed) deliver.call(scope); else scope.assertCurrent(); } },
      committed: () => committed,
      markCommitted() { committed = true; },
    };
  }

  async function submit(value: Submission, assertCaller?: () => Promise<void>, scope?: ContributionRuntimeScope): Promise<void> {
    const phase = deliveryPhase(scope);
    const writer = (check: () => Promise<void>) => {
      const api = ports.api(check, phase.scope);
      if (phase.scope === scope) return api;
      return {
        prepare: (...args: Parameters<ContributionApiCore['prepare']>) => api.prepare(...args),
        async commit(id: string) {
          const result = await api.commit(id);
          phase.markCommitted();
          return result;
        },
      };
    };
    return executeContributionSubmit(value, {
      scope: phase.scope, assertCaller, api: ports.api(undefined, phase.scope), writer,
      assertContributionOwner: prepared.assertContributionOwner,
      assertPreparedInstallation: prepared.assertPreparedInstallation,
      assertClientPublishingTarget, assertWritableInstance,
      pendingCommits: journal.pendingCommits, putLocalFile: ports.putLocalFile,
      writePendingCommits: (owner, rows) => journal.writePendingCommits(owner, rows, scope?.assertCurrent),
      clearPendingCommit(owner, id) {
        if (scope?.assertDeliveryCurrent && phase.committed()) {
          try { scope.assertCurrent(); }
          catch {
            scope.assertDeliveryCurrent();
            return;
          }
        }
        journal.clearPendingCommit(owner, id, scope?.assertCurrent);
      },
      endpoint: ports.endpoint, development: ports.development(),
    });
  }

  function contributionTransferStatus(id: string): ContributionTransferView {
    return submissionView(currentSubmission(id));
  }
  function cancelContribution(id: string): void {
    currentSubmission(id).controller.abort();
  }

  function releaseView(
    value: wire.SubmissionView,
    content: wire.SubmissionContent | null,
  ): ContributionReleaseView {
    const parsed = content ? validateStoredGhostManifest(content.manifest) : null;
    return {
      submissionId: value.submissionId,
      releaseId: value.releaseId,
      version: value.version,
      sha256: value.revision.sha256,
      revision: value.revision.displayUpdatedAt,
      revisionState: value.revisionState,
      reviewStatus: value.reviewStatus,
      submittedAt: value.submittedAt,
      approvedAt: value.approvedAt,
      cancelledAt: value.cancelledAt,
      canCancelReview: value.actions?.canCancelReview ?? false,
      reviewedAt: value.decidedAt,
      reason: value.reason,
      source: value.source ?? value.publishSource,
      content: content
        ? {
            name: content.manifest.name,
            description: content.manifest.description ?? '',
            iconUrl: content.icon?.url ?? null,
            permissions: parsed?.ok ? ghostPermissionItems(parsed.manifest) : [],
            manifestView: content.manifestView,
          }
        : null,
    };
  }
  function localPluginInstallation(value: wire.MyPluginSummary): MyPluginLocalInstallation {
    try {
      const manager = ports.manager();
      manager.assertContributionReadAvailable(value.ghostId);
      const related = manager.list().filter(ghost => ghost.manifest.id === value.ghostId &&
        (ghost.namespace === value.namespace || (ghost.namespace === 'local' && value.namespace === null && ghost.publishingSource?.kind === 'local') || ghost.namespaceState !== 'confirmed'));
      if (related.length === 0) return { state: 'missing' };
      const matches = related.filter(ghost => {
        if (ghost.namespaceState !== 'confirmed' || (ghost.namespace !== value.namespace && !(ghost.namespace === 'local' && value.namespace === null && ghost.publishingSource?.kind === 'local')) ||
          ghost.approval.state !== 'approved' || !ghost.publishingSource ||
          ghost.publishingSource.kind === 'unavailable') return false;
        if (ghost.publishingSource.kind === 'local') return true;
        return publicInstallationMatches(value, ghost);
      });
      const candidates = matches.map(ghost => ({
        instanceId: installedGhostStoragePart(ghost),
        version: ghost.manifest.version,
        enabled: ghost.enabled,
        origin: ghost.publishingSource?.kind === 'public-market' ? 'public' as const : 'local' as const,
      }));
      if (candidates.length === 1) return { state: 'installed', ...candidates[0] };
      return { state: 'unavailable', ...(candidates.length > 1 ? { candidates } : {}) };
    } catch {
      return { state: 'unavailable' };
    }
  }

  function publicInstallationMatches(value: wire.MyPluginSummary, ghost: InstalledGhost): boolean {
    const ledger = new PluginMarketLedger(ports.ledgerPath());
    const lookup = ledger.lookupInstallationForAuthorization({ ghostId: ghost.manifest.id, namespace: ghost.namespace });
    if (lookup.kind !== 'found') return false;
    const record = lookup.record;
    const evidence = ports.manager().approvedInstallEvidence(installedGhostStoragePart(ghost));
    return Boolean(record.scope === 'public' && record.organizationId === null &&
      (record.source === 'market' || record.source === 'legacy-adopted') &&
      ghost.publishingSource?.kind === 'public-market' && ghost.publishingSource.pluginId === value.pluginId &&
      record.installed && record.pluginId === value.pluginId &&
      record.version === ghost.manifest.version && evidence?.packageSha256 === record.sha256);
  }

  function pluginView(
    value: wire.MyPluginSummary,
    content: wire.SubmissionContent | null = null,
  ): MyPluginView {
    const local = localPluginInstallation(value);
    return {
      pluginId: value.pluginId,
      name: value.name,
      displayAuthor: value.displayAuthor ?? null,
      authorSettings: value.authorSettings ?? null,
      publisherKind: value.publisherKind ?? null,
      iconUrl: value.icon?.url ?? null,
      updatedAt: value.updatedAt,
      market: {
        state: value.market.available
          ? 'available'
          : (value.market.unavailableReason ?? 'release_unavailable'),
        version: value.market.currentRelease?.version ?? null,
        releaseId: value.market.currentRelease?.releaseId ?? null,
        reason: value.market.reason ?? null,
      },
      latestSubmission: value.latestSubmission ? releaseView(value.latestSubmission, content) : null,
      actions: { submitUpdate: value.publisherKind !== 'official' && value.actions.canSubmit, viewMarket: value.actions.canViewMarket },
      localInstallation: local,
      localInstanceId: local.state === 'installed' ? local.instanceId : null,
      localVersion: local.state === 'installed' ? local.version : null,
    };
  }

  function queries(scope?: ContributionRequestScope, assertCaller?: () => Promise<void>) {
    const api = ports.api(undefined, scope);
    return createContributionQueryCore({
      authorize: async renew => {
        await assertCaller?.();
        const authorization = await api.authorize(renew);
        await assertCaller?.();
        return authorization;
      },
      assertCurrent: api.assertCurrent,
      assertWritableInstance,
      intentDirectory: () => ports.contributionPath('cancel-review'),
      installation: localPluginInstallation,
      clientVersion: ports.clientVersion(),
      transport: {
        ...ports.queryTransport,
        async outboundFetch(url, init, beforeDispatch) {
          await assertCaller?.();
          beforeDispatch();
          return ports.outboundFetch(url, init);
        },
      },
    });
  }

  async function listMyPlugins(input: {
    query: string;
    filter: MyPluginFilter;
    cursor?: string;
  }, scope?: ContributionRequestScope): Promise<MyPluginPageView> {
    return queries(scope).listMyPlugins(input);
  }
  async function myPluginDetail(
    pluginId: string, cursor?: string, scope?: ContributionRequestScope,
  ): Promise<MyPluginDetailView> {
    return queries(scope).myPluginDetail(pluginId, cursor);
  }

  async function setPluginAnonymity(pluginId: string, anonymous: boolean, scope?: ContributionRequestScope): Promise<MyPluginDetailView> {
    assertWritableInstance();
    const result = await ports.api(undefined, { ...scope, assertCurrent() { scope?.assertCurrent(); assertWritableInstance(); } }).setAnonymity(pluginId, anonymous);
    return { plugin: pluginView(result.plugin, result.latestSubmissionContent), queriedAt: result.queriedAt,
      history: result.history.events, nextCursor: result.history.nextCursor };
  }

  async function myPluginSubmission(
    pluginId: string, submissionId: string, scope?: ContributionRequestScope,
  ): Promise<ContributionReleaseView> {
    return queries(scope).myPluginSubmission(pluginId, submissionId);
  }

  async function myPluginReleases(
    pluginId: string, cursor?: string, scope?: ContributionRequestScope,
  ): Promise<MyPluginReleasePageView> {
    return queries(scope).myPluginReleases(pluginId, cursor);
  }

  async function cancelPluginReview(
    pluginId: string,
    release: { releaseId: string; sha256: string; revision: string },
    assertCaller?: () => Promise<void>,
    scope?: ContributionRequestScope,
  ): Promise<ContributionReleaseView> {
    return queries(scope, assertCaller).cancelPluginReview(pluginId, release);
  }

  async function readReviews(query: ReviewReadQuery, assertCaller?: () => Promise<void>, scope?: ContributionRequestScope) {
    const api = ports.api(assertCaller, scope);
    return api.readReviews(query);
  }

  async function markReviewRead(input: ReviewMarkReadInput, assertCaller: () => Promise<void>, scope?: ContributionRequestScope) {
    const api = ports.api(assertCaller, {
      ...scope,
      assertCurrent() { scope?.assertCurrent(); assertWritableInstance(); },
    });
    return api.markReviewRead(input);
  }

  async function replyToReview(input: AuthorReply, approve: AuthorReplyApproval, assertCaller: () => Promise<void>, scope?: ContributionRequestScope) {
    const api = ports.api(assertCaller, {
      ...scope,
      assertCurrent() { scope?.assertCurrent(); assertWritableInstance(); },
    });
    return api.replyToReview(input, approve);
  }

  async function myPluginReviewTarget(pluginId: string, releaseId: string, scope?: ContributionRequestScope) {
    const api = ports.api(undefined, scope);
    const detail = await api.detail(pluginId);
    let cursor: string | undefined;
    do {
      const page = await api.releases(pluginId, undefined, cursor);
      const release = page.releases.find((entry) => entry.releaseId === releaseId);
      if (release) return { name: detail.plugin.name, release: releaseView(release, null) };
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    throwIpcError('NOT_FOUND', 'Plugin version not found');
  }

  return {
    mapContributionError,
    prepareContribution,
    discardContribution,
    journalFile,
    submitContribution,
    contributionTransferStatus,
    cancelContribution,
    abortForeignSubmissions,
    abortAllSubmissions,
    listMyPlugins,
    myPluginDetail,
    setPluginAnonymity,
    myPluginSubmission,
    myPluginReleases,
    readReviews,
    markReviewRead,
    replyToReview,
    cancelPluginReview,
    myPluginReviewTarget,
  };
}

export type ContributionsRuntime = ReturnType<typeof createContributionsRuntime>;
