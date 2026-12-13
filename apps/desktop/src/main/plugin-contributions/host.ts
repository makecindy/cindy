import { createContributionJournal, admitContributionSubmit, submissionView, executeContributionSubmit, type Submission } from './contributionSubmitCore.js';
import { prepareContributionWithPorts, type ContributionRequestScope } from './contributionPrepareCore.js';
import crypto from 'node:crypto';
import { app, net } from 'electron';
import * as auth from '../authManager.js';
import { getResolvedMainLocale } from '../i18n.desktop.js';
import { createLogger } from '../logger.js';
import { createContributionQueryCore } from './contributionQueryCore.js';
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
import {
  installedGhostStoragePart,
} from '../../shared/pluginIdentity.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { isPassiveSharedUserDataInstance, onAuthStateChange } from '../authManager.js';
import { getGhostManager } from '../cindy-brain/index.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { onQuit } from '../lifecycle.js';
import { putLocalFile } from '../plugin-publisher/putObject.js';
import { PluginMarketLedger } from '../plugin-market/ledger.js';
import { ServerApiError } from '../serverApiClient.desktop.js';
import { isIpcError, isIpcErrorCode } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { ContributionApi } from './api.js';
import {
  type PreparedEntry,
  assertContributionOwner,
  assertPreparedInstallation,
  assertPreparedContent,
  contributionAccountKey,
  getPreparedContribution,
  prepareInstalledContribution,
  releasePreparedContribution,
  readContributionInstallation,
} from './prepared.js';

const preparedDocuments = new WeakMap<PreparedEntry, ContributionRequestScope>();
const submissions = new Map<string, Submission>();
let hooked = false;

const { pendingCommits, writePendingCommits, clearPendingCommit } = createContributionJournal({
  file(owner) {
    assertContributionOwner(owner);
    const account = crypto.createHash('sha256').update(contributionAccountKey()).digest('hex');
    return ownerScopedUserDataPath('plugin-contributions', `pending-${account}.v1.json`);
  },
  writable: assertWritableInstance,
});

function currentSubmission(id: string): Submission {
  const value = submissions.get(id);
  if (!value) throwIpcError('NOT_FOUND', 'Current submission not found');
  assertContributionOwner(value.entry.owner);
  return value;
}
function safeCode(error: unknown): string {
  if (isIpcError(error)) return error.code;
  if (
    error instanceof ServerApiError &&
    (wire.CONTRIBUTION_ERROR_CODES as readonly string[]).includes(error.code)
  )
    return error.code;
  return 'INTERNAL';
}
export function mapContributionError(error: unknown): never {
  if (isIpcError(error)) throw error;
  const code = safeCode(error);
  throwIpcError(isIpcErrorCode(code) ? code : 'INTERNAL', 'Community contribution request failed');
}

function assertWritableInstance(): void {
  if (isPassiveSharedUserDataInstance())
    throwIpcError('PRECONDITION_FAILED', 'Use the active Cindy instance for publishing');
}

function assertClientPublishingTarget(plugin: Pick<wire.MyPluginSummary, 'publisherKind'>): void {
  if (plugin.publisherKind === 'official')
    throwIpcError('OFFICIAL_PLUGIN_GITHUB_REQUIRED', 'Submit official public plugins through GitHub to keep repository source complete and maintainable');
}

export async function prepareContribution(
  instanceId: string,
  source: 'manual' | 'ai',
  expected?: ContributionInstallationBinding,
  scope?: ContributionRequestScope,
) {
  assertWritableInstance();
  const api = new ContributionApi(undefined, scope);
  const result = await prepareContributionWithPorts({
    api, installation: readContributionInstallation, entry: getPreparedContribution,
    prepare: (id, kind, binding) => prepareInstalledContribution(id, kind, binding, scope?.assertCurrent),
    verify: assertPreparedInstallation, release: releasePreparedContribution,
    assertCurrent: () => { scope?.assertCurrent(); assertContributionOwner(api.owner); },
  }, instanceId, source, expected);
  if (scope) preparedDocuments.set(getPreparedContribution(result.preparedId), scope);
  return result;
}

export async function discardContribution(preparedId: string): Promise<void> {
  const entry = getPreparedContribution(preparedId);
  if (entry.pinned) return;
  await releasePreparedContribution(preparedId);
}

export async function submitContribution(
  preparedId: string,
  assertCaller?: () => Promise<void>,
  scope?: ContributionRequestScope,
): Promise<ContributionTransferView> {
  scope?.assertCurrent();
  const original = preparedDocuments.get(getPreparedContribution(preparedId));
  if (original) {
    const current = scope;
    scope = { ...current, assertCurrent() { original.assertCurrent(); current?.assertCurrent(); } };
  }
  return admitContributionSubmit(preparedId, {
    submissions, assertWritableInstance, getPreparedContribution, assertPreparedInstallation,
    assertPreparedContent, releasePreparedContribution, safeCode, track: trackSubmissions,
    execute: value => submit(value, assertCaller, scope),
  }, scope, assertCaller);
}

function trackSubmissions() {
  if (!hooked) {
    hooked = true;
    onAuthStateChange(() => {
      for (const item of submissions.values()) {
        try { assertContributionOwner(item.entry.owner); }
        catch { item.controller.abort(); }
      }
    });
    onQuit('plugin-contributions', () => {
      for (const item of submissions.values()) item.controller.abort();
    }, 'sync');
  }
}

async function submit(value: Submission, assertCaller?: () => Promise<void>, scope?: ContributionRequestScope): Promise<void> {
  return executeContributionSubmit(value, {
    scope, assertCaller, api: new ContributionApi(undefined, scope), writer: check => new ContributionApi(check, scope),
    assertContributionOwner, assertPreparedInstallation, assertClientPublishingTarget, assertWritableInstance,
    pendingCommits, putLocalFile,
    writePendingCommits: (owner, rows) => writePendingCommits(owner, rows, scope?.assertCurrent),
    clearPendingCommit: (owner, id) => clearPendingCommit(owner, id, scope?.assertCurrent),
    endpoint: () => getClientEndpoint('pluginApiBaseUrl'), development: !app.isPackaged,
  });
}

export function contributionTransferStatus(id: string): ContributionTransferView {
  return submissionView(currentSubmission(id));
}
export function cancelContribution(id: string): void {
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
    const manager = getGhostManager();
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
  const ledger = new PluginMarketLedger(ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'));
  const lookup = ledger.lookupInstallationForAuthorization({ ghostId: ghost.manifest.id, namespace: ghost.namespace });
  if (lookup.kind !== 'found') return false;
  const record = lookup.record;
  const evidence = getGhostManager().approvedInstallEvidence(installedGhostStoragePart(ghost));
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
  const api = new ContributionApi(undefined, scope);
  return createContributionQueryCore({
    authorize: async renew => {
      await assertCaller?.();
      const authorization = await api.authorize(renew);
      await assertCaller?.();
      return authorization;
    },
    assertCurrent: api.assertCurrent,
    assertWritableInstance,
    intentDirectory: () => ownerScopedUserDataPath('plugin-contributions', 'cancel-review'),
    installation: localPluginInstallation,
    clientVersion: app.getVersion(),
    transport: {
      auth, locale: getResolvedMainLocale, log: createLogger('plugin-contributions'),
      async outboundFetch(url, init, beforeDispatch) {
        await assertCaller?.();
        beforeDispatch();
        return net.fetch(url instanceof URL ? url.href : url, init);
      },
    },
  });
}

export async function listMyPlugins(input: {
  query: string;
  filter: MyPluginFilter;
  cursor?: string;
}, scope?: ContributionRequestScope): Promise<MyPluginPageView> {
  return queries(scope).listMyPlugins(input);
}
export async function myPluginDetail(
  pluginId: string, cursor?: string, scope?: ContributionRequestScope,
): Promise<MyPluginDetailView> {
  return queries(scope).myPluginDetail(pluginId, cursor);
}

export async function setPluginAnonymity(pluginId: string, anonymous: boolean, scope?: ContributionRequestScope): Promise<MyPluginDetailView> {
  assertWritableInstance();
  const result = await new ContributionApi(undefined, { ...scope, assertCurrent() { scope?.assertCurrent(); assertWritableInstance(); } }).setAnonymity(pluginId, anonymous);
  return { plugin: pluginView(result.plugin, result.latestSubmissionContent), queriedAt: result.queriedAt,
    history: result.history.events, nextCursor: result.history.nextCursor };
}

export async function myPluginSubmission(
  pluginId: string, submissionId: string, scope?: ContributionRequestScope,
): Promise<ContributionReleaseView> {
  return queries(scope).myPluginSubmission(pluginId, submissionId);
}

export async function myPluginReleases(
  pluginId: string, cursor?: string, scope?: ContributionRequestScope,
): Promise<MyPluginReleasePageView> {
  return queries(scope).myPluginReleases(pluginId, cursor);
}

export async function cancelPluginReview(
  pluginId: string,
  release: { releaseId: string; sha256: string; revision: string },
  assertCaller?: () => Promise<void>,
  scope?: ContributionRequestScope,
): Promise<ContributionReleaseView> {
  return queries(scope, assertCaller).cancelPluginReview(pluginId, release);
}

export async function myPluginReviewTarget(pluginId: string, releaseId: string) {
  const api = new ContributionApi();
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
