import { checkedTransferStatus } from '../../../desktop/src/shared/pluginTransferStatusCore.js';
import type { ContributionTransferView } from '../../../desktop/src/shared/pluginContributions.js';
import type { PluginPublisherProgress } from '../../../desktop/src/main/plugin-publisher/types.js';
import { PluginProtocolError } from '@cindy/plugin-protocol';
import { z } from 'zod';

import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { PluginAuthorApi, type AuthorFetch } from '../../../desktop/src/main/plugin-author/api.js';
import {
  createPluginAuthorManagementHandlers,
  createPluginAuthorPickerHandlers,
  mapPluginAuthorError,
} from '../../../desktop/src/main/plugin-author/handlersCore.js';
import { RequestNotSentError } from '../../../desktop/src/main/serverApiClient.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { AuthorDepartment, AuthorMemberReference, AuthorVisibilityAudience, Colleague, PersonalPluginDetail, PersonalPluginPage, PersonalPluginSummary, PersonalReleasePage, PluginMaintainer } from '../../../desktop/src/shared/pluginAuthor.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

export interface PluginAuthorIpcDeps {
  pluginAuthor: {
    fetch: AuthorFetch;
    pluginBaseUrl(): string;
    authBaseUrl(): string;
    clientVersion(): string;
    readTransfer?(method: 'plugin.publisherStatus' | 'plugin.contributionStatus', transferId: string,
      request: HostIpcHandlerContext): Promise<{ result: unknown; isAvailable: () => boolean }> | undefined;
    ownerKey(): string | null;
    isOwnerCurrent(owner: HostIpcOwnerStamp): boolean;
    isOwnerBoundaryPending(): boolean;
  };
  assertWritable(): void;
  profileHoldGeneration(): number;
}

type Handlers = ReturnType<typeof createPluginAuthorManagementHandlers>
  & ReturnType<typeof createPluginAuthorPickerHandlers>;

type ReleaseReference = NonNullable<PersonalPluginSummary['currentRelease']>;
type PersonalRelease = PersonalReleasePage['releases'][number];

const memberFields = {
  membershipId: 'required', displayName: 'required', email: 'required', department: 'optional',
} as const satisfies ResultFields<AuthorMemberReference>;
const colleagueFields = { ...memberFields, active: 'required' } as const satisfies ResultFields<Colleague>;
const maintainerFields = {
  ...memberFields, id: 'required', authorizationRole: 'required', authorizedAt: 'optional',
} as const satisfies ResultFields<PluginMaintainer>;
const memberDepartmentFields = { id: 'required', name: 'required' } as const satisfies
  ResultFields<NonNullable<AuthorMemberReference['department']>> & ResultFields<NonNullable<Colleague['department']>>
  & ResultFields<NonNullable<PluginMaintainer['department']>>;
const pluginSummaryFields = {
  id: 'required', ghostId: 'required', namespace: 'optional', name: 'required', description: 'optional',
  myRole: 'required', status: 'required', disabledBy: 'optional', disabledByAdmin: 'optional',
  latestReviewEvent: 'optional', currentRelease: 'optional', latestRelease: 'optional', pendingRelease: 'optional',
  downloadStatistics: 'optional', usageStatistics: 'optional', createdAt: 'optional', updatedAt: 'optional',
} as const satisfies ResultFields<PersonalPluginSummary>;
const releaseReferenceFields = {
  id: 'required', version: 'required', reviewStatus: 'optional', sha256: 'optional', sizeBytes: 'optional',
  publishedAt: 'optional', displayUpdatedAt: 'optional', icon: 'optional',
} as const satisfies ResultFields<ReleaseReference>;
const releaseIconFields = { url: 'required' } as const satisfies ResultFields<NonNullable<ReleaseReference['icon']>>;

const summaryChildren = (path: string) => ({
  [path + '.latestReviewEvent']: {
    id: 'required', kind: 'required', at: 'required', releaseId: 'required', actorType: 'required',
  } satisfies ResultFields<NonNullable<PersonalPluginSummary['latestReviewEvent']>>,
  [path + '.downloadStatistics']: { requestCount: 'required', last7DaysRequestCount: 'optional' } satisfies
    ResultFields<NonNullable<PersonalPluginSummary['downloadStatistics']>>,
  [path + '.usageStatistics']: { usageCount: 'required', usageCountLast7Days: 'optional' } satisfies
    ResultFields<NonNullable<PersonalPluginSummary['usageStatistics']>>,
  ...Object.fromEntries(['currentRelease', 'latestRelease', 'pendingRelease'].flatMap(key => [
    [path + '.' + key, releaseReferenceFields], [path + '.' + key + '.icon', releaseIconFields],
  ])),
});

const pluginDetailFields = {
  result: {
    ...pluginSummaryFields, visibilityAudience: 'optional', visibilityAudienceMembers: 'optional', lastRejection: 'optional',
  } satisfies ResultFields<PersonalPluginDetail>,
  ...summaryChildren('result'),
  'result.visibilityAudience|0': { type: 'required' } satisfies ResultFields<Extract<AuthorVisibilityAudience, { type: 'all' }>>,
  'result.visibilityAudience|1': {
    type: 'required', membershipIds: 'optional', departmentIds: 'optional', emails: 'optional', roles: 'optional',
  } satisfies ResultFields<Extract<AuthorVisibilityAudience, { type: 'matchAny' }>>,
  'result.visibilityAudienceMembers[]': memberFields,
  'result.visibilityAudienceMembers[].department': memberDepartmentFields,
  'result.lastRejection': { createdAt: 'required', detail: 'optional' } satisfies ResultFields<NonNullable<PersonalPluginDetail['lastRejection']>>,
} as const;

const colleagueListFields = { 'result[]': colleagueFields, 'result[].department': memberDepartmentFields };

type Prepared = ContributionTransferView['prepared'];
type Preflight = NonNullable<Prepared['preflight']>;
type Operation = NonNullable<ContributionTransferView['operation']>;
type Receipt = NonNullable<Operation['receipt']>;
type Submission = NonNullable<Operation['submission']>;

export const CONTRIBUTION_TRANSFER_RESULT_FIELDS = {
  'result': { localId: 'required', stage: 'required', errorCode: 'required', prepared: 'required', operation: 'required' } satisfies ResultFields<NonNullable<ContributionTransferView>>,
  'result.prepared': { preparedId: 'required', instanceId: 'required', pluginId: 'required', ghostId: 'required', name: 'required', description: 'required', version: 'required', sha256: 'required', sizeBytes: 'required', releaseNotes: 'optional', permissionLabels: 'optional', preflight: 'optional', expiresAt: 'required' } satisfies ResultFields<NonNullable<Prepared>>,
  'result.prepared.preflight': { subject: 'required', queriedAt: 'required', policyVersion: 'required', target: 'required', pendingRelease: 'required', blockers: 'required', actions: 'required' } satisfies ResultFields<NonNullable<Preflight>>,
  'result.prepared.preflight.subject': { authority: 'required', membershipId: 'required' } satisfies ResultFields<NonNullable<Preflight['subject']>>,
  'result.prepared.preflight.target': { pluginId: 'required', ghostId: 'required', version: 'required', expectedRelease: 'required' } satisfies ResultFields<NonNullable<Preflight['target']>>,
  'result.prepared.preflight.target.expectedRelease': { releaseId: 'required', sha256: 'required', displayUpdatedAt: 'required' } satisfies ResultFields<NonNullable<Preflight['target']['expectedRelease']>>,
  'result.prepared.preflight.pendingRelease': { releaseId: 'required', version: 'required' } satisfies ResultFields<NonNullable<Preflight['pendingRelease']>>,
  'result.prepared.preflight.blockers[]': { code: 'required', message: 'required' } satisfies ResultFields<NonNullable<Preflight['blockers'][number]>>,
  'result.prepared.preflight.actions': { canSubmit: 'required' } satisfies ResultFields<NonNullable<Preflight['actions']>>,
  'result.operation': { subject: 'required', operationId: 'required', status: 'required', createdAt: 'required', updatedAt: 'required', expiresAt: 'required', receipt: 'required', submission: 'required', failure: 'required' } satisfies ResultFields<NonNullable<Operation>>,
  'result.operation.subject': { authority: 'required', membershipId: 'required' } satisfies ResultFields<NonNullable<Operation['subject']>>,
  'result.operation.receipt': { submissionId: 'required', operationId: 'required', pluginId: 'required', releaseId: 'required', ghostId: 'required', version: 'required', source: 'required', submittedAt: 'required', uploadedPackage: 'required', releaseRevision: 'required', outcome: 'required' } satisfies ResultFields<NonNullable<Receipt>>,
  'result.operation.receipt.uploadedPackage': { sha256: 'required', sizeBytes: 'required' } satisfies ResultFields<NonNullable<Receipt['uploadedPackage']>>,
  'result.operation.receipt.releaseRevision': { releaseId: 'required', sha256: 'required', displayUpdatedAt: 'required' } satisfies ResultFields<NonNullable<Receipt['releaseRevision']>>,
  'result.operation.submission': { submissionId: 'required', releaseId: 'required', version: 'required', submittedAt: 'required', approvedAt: 'optional', cancelledAt: 'optional', actions: 'optional', publishSource: 'required', source: 'required', revision: 'required', revisionState: 'required', reviewStatus: 'required', decidedAt: 'required', reason: 'required' } satisfies ResultFields<NonNullable<Submission>>,
  'result.operation.submission.actions': { canCancelReview: 'required' } satisfies ResultFields<NonNullable<Submission['actions']>>,
  'result.operation.submission.revision': { releaseId: 'required', sha256: 'required', displayUpdatedAt: 'required' } satisfies ResultFields<NonNullable<Submission['revision']>>,
  'result.operation.failure': { code: 'required', message: 'required' } satisfies ResultFields<NonNullable<Operation['failure']>>,
};

export const PLUGIN_AUTHOR_RESULT_FIELDS: HostIpcResultFields = {
  'plugin-publisher:status': {
    'result': { progress: 'required' } satisfies ResultFields<NonNullable<{ progress: PluginPublisherProgress | null }>>,
    'result.progress': { transferId: 'required', uploadId: 'required', stage: 'required', bytesHashed: 'optional', bytesSent: 'optional', totalBytes: 'optional', status: 'optional', reviewStatus: 'optional', ghostId: 'optional', version: 'optional', pluginName: 'optional', orgSlug: 'optional', failure: 'optional', errorCode: 'optional', message: 'optional' } satisfies ResultFields<NonNullable<PluginPublisherProgress>>,
    'result.progress.failure': { code: 'required', knownCode: 'required', message: 'required' } satisfies ResultFields<NonNullable<PluginPublisherProgress['failure']>>,
  },
  'plugin-contributions:status': CONTRIBUTION_TRANSFER_RESULT_FIELDS,
  'plugin-author:add-maintainer': { result: maintainerFields, 'result.department': memberDepartmentFields },
  'plugin-author:department-members': {
    result: { members: 'required', total: 'required' } satisfies ResultFields<Awaited<ReturnType<Handlers['departmentMembers']>>>,
    'result.members[]': colleagueFields,
    'result.members[].department': memberDepartmentFields,
  },
  'plugin-author:departments': {
    'result[]': { id: 'required', name: 'required', parentId: 'required', sortOrder: 'required' } satisfies ResultFields<AuthorDepartment>,
  },
  'plugin-author:list-plugins': {
    result: { plugins: 'required', nextCursor: 'required' } satisfies ResultFields<PersonalPluginPage>,
    'result.plugins[]': pluginSummaryFields,
    ...summaryChildren('result.plugins[]'),
  },
  'plugin-author:lookup-colleagues': colleagueListFields,
  'plugin-author:maintainers': { 'result[]': maintainerFields, 'result[].department': memberDepartmentFields },
  'plugin-author:plugin': pluginDetailFields,
  'plugin-author:releases': {
    result: { releases: 'required', nextCursor: 'required' } satisfies ResultFields<PersonalReleasePage>,
    'result.releases[]': {
      id: 'required', version: 'required', reviewStatus: 'optional', status: 'optional',
      publishedAt: 'optional', createdAt: 'optional', review: 'optional', uploadFailure: 'optional',
    } satisfies ResultFields<PersonalRelease>,
    'result.releases[].review': {
      outcome: 'required', decidedAt: 'required', reason: 'required', actorType: 'required',
    } satisfies ResultFields<NonNullable<PersonalRelease['review']>>,
    'result.releases[].uploadFailure': { code: 'required', message: 'required' } satisfies ResultFields<NonNullable<PersonalRelease['uploadFailure']>>,
  },
  'plugin-author:search-colleagues': colleagueListFields,
  'plugin-author:update-plugin': pluginDetailFields,
};

export function pluginAuthorIpcBindings(
  { pluginAuthor: deps, assertWritable, profileHoldGeneration }: PluginAuthorIpcDeps,
): Record<string, HostIpcBinding> {
  const assertCurrent = (ctx: HostIpcHandlerContext) => {
    if (deps.isOwnerBoundaryPending() || !deps.isOwnerCurrent(ctx.owner)) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
  };

  const transfer = (method: 'plugin.publisherStatus' | 'plugin.contributionStatus'): HostIpcBinding => async ([id], ctx) => {
    assertCurrent(ctx);
    ctx.signal.throwIfAborted();
    const reply = await deps.readTransfer?.(method, id as string, ctx)?.catch(() => undefined);
    ctx.signal.throwIfAborted();
    assertCurrent(ctx);
    const unavailable = () => throwIpcError('PRECONDITION_FAILED', 'The plugin transfer executor is unavailable');
    if (!reply?.result) return unavailable();
    const checkExecutor = () => { if (!reply.isAvailable()) unavailable(); };
    checkExecutor();
    let result;
    try { result = checkedTransferStatus(method, id as string, reply.result); }
    catch { throwIpcError('PRECONDITION_FAILED', 'Invalid status from the plugin transfer executor'); }
    ctx.checkBeforeReply?.(async () => checkExecutor);
    return result;
  };
  const handlersFor = (ctx: HostIpcHandlerContext): Handlers => {
    const holdGeneration = profileHoldGeneration();
    const admitRead = () => {
      ctx.signal.throwIfAborted();
      assertCurrent(ctx);
    };
    const admitWrite = () => {
      admitRead();
      if (profileHoldGeneration() !== holdGeneration) {
        throwIpcError('PRECONDITION_FAILED', 'Profile was handed over while this request waited');
      }
      assertWritable();
    };
    const fetch: AuthorFetch = (apiPath, options) => {
      const method = (options.method ?? 'GET').toUpperCase();
      const isRead = method === 'GET' || (method === 'POST' && apiPath === '/api/me/colleagues/lookup');
      return deps.fetch(apiPath, {
        ...options,
        signal: options.signal ? AbortSignal.any([options.signal, ctx.signal]) : ctx.signal,
        beforeDispatch: isRead ? admitRead : admitWrite,
      });
    };
    const api = new PluginAuthorApi({
      fetch,
      pluginBaseUrl: deps.pluginBaseUrl,
      authBaseUrl: deps.authBaseUrl,
      clientVersion: deps.clientVersion,
      ownerKey: () => (deps.isOwnerBoundaryPending() ? null : deps.ownerKey()),
    });
    return {
      ...createPluginAuthorManagementHandlers(() => api),
      ...createPluginAuthorPickerHandlers(() => api),
    };
  };

  const handler = (action: (handlers: Handlers, raw: unknown) => unknown): HostIpcBinding => async ([raw], ctx) => {
    assertCurrent(ctx);
    try {
      const result = await action(handlersFor(ctx), raw);
      assertCurrent(ctx);
      return result;
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof PluginProtocolError) {
        throwIpcError('INVALID_PARAMS', 'Invalid plugin author request');
      }
      if (error instanceof RequestNotSentError) {
        if (isIpcError(error.cause) || ctx.signal.aborted) throw error.cause;
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      }
      mapPluginAuthorError(error);
    }
  };

  return {
    'plugin-publisher:status': transfer('plugin.publisherStatus'),
    'plugin-contributions:status': transfer('plugin.contributionStatus'),
    'plugin-author:add-maintainer': handler((h, raw) => h.addMaintainer(raw)),
    'plugin-author:cancel-review': handler((h, raw) => h.cancelReview(raw)),
    'plugin-author:department-members': handler((h, raw) => h.departmentMembers(raw)),
    'plugin-author:departments': handler(h => h.departments()),
    'plugin-author:list-plugins': handler((h, raw) => h.listPlugins(raw)),
    'plugin-author:lookup-colleagues': handler((h, raw) => h.lookupColleagues(raw)),
    'plugin-author:maintainers': handler((h, raw) => h.maintainers(raw)),
    'plugin-author:plugin': handler((h, raw) => h.plugin(raw)),
    'plugin-author:releases': handler((h, raw) => h.releases(raw)),
    'plugin-author:remove-maintainer': handler((h, raw) => h.removeMaintainer(raw)),
    'plugin-author:search-colleagues': handler((h, raw) => h.searchColleagues(raw)),
    'plugin-author:update-plugin': handler((h, raw) => h.updatePlugin(raw)),
  };
}
