import type { MarketSource, MarketSourceSummary, PluginMarketDetail, PluginMarketInstallResult, PluginMarketItem, PluginMarketSnapshot,
  PluginMarketPage, PluginRemovalUserNotice, PluginReviewTarget, PluginMarketLocalIconResult } from '../../../desktop/src/shared/pluginMarket.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { PendingUpdate } from '../../../desktop/src/main/plugin-market/pendingUpdateCore.js';
import type { ShareContent } from '../../../desktop/src/shared/share.js';
import {
  MARKET_REMOVAL_NOTICE_PUSH_CHANNEL,
  MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL,
} from '../../../../packages/maker-shared/src/hostMarketInstallProtocol.js';
import { bindMarketReadSources, type MarketReadSources } from '../agent/m7/marketReadSources.js';
import type { LocalPluginShareSnapshot, MyPluginReviewResponse, PluginReviewsPage, PutMyPluginReviewResponse } from '@cindy/plugin-protocol';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureMarketOperation: (request: HostIpcHandlerContext, channel: MarketCommand) => (args: readonly unknown[]) => Promise<unknown>;
    readonly captureMarketRead: () => MarketReadSources;
  }
}

const commands = [
  'plugin-market:consume-removal-notice', 'plugin-market:install', 'plugin-market:install-local-share',
  'plugin-market:organization-previews', 'plugin-market:public-previews',
  'plugin-market:snapshot', 'plugin-market:query', 'plugin-market:lookup', 'plugin-market:recommendations',
  'plugin-market:pending-updates',
  'plugin-market:feedback', 'plugin-market:feedback-write',
  'plugin-market:detail', 'plugin-market:review-target', 'plugin-market:reviews', 'plugin-market:reviews:v2', 'plugin-market:reviews:v3', 'plugin-market:reviews:v4', 'plugin-market:my-review',
  'plugin-market:put-my-review', 'plugin-market:local-icons', 'plugin-market:local-share-detail',
  'plugin-market:public-share-preview', 'plugin-market:prepare-share', 'plugin-market:prepare-local-share', 'plugin-market:release-local-share',
] as const;
type MarketCommand = typeof commands[number];

const item = {
  ratingStatistics: 'optional', reviewSource: 'optional', usageStatistics: 'optional', downloadStatistics: 'optional',
  sortValue: 'optional', pluginId: 'required', ghostId: 'required', namespace: 'optional', name: 'required',
  description: 'required', whenToUse: 'optional', author: 'required', marketCategory: 'optional', publisherKind: 'optional', installedAuthor: 'optional',
  scope: 'required', organizationId: 'required', defaultInstall: 'required', organizationAdopted: 'optional',
  releaseId: 'required', version: 'required', sizeBytes: 'optional', publishedAt: 'required', icon: 'required',
  customIconKey: 'optional', installState: 'required', enabled: 'required', sourceType: 'required', sourceMarketName: 'required',
  sourceIdentity: 'optional', installedSourceId: 'optional', installedOperationId: 'optional',
  installedOperationAttribution: 'optional', updateRequiresConsent: 'optional', updateScheduled: 'optional',
} as const satisfies ResultFields<Omit<PluginMarketItem, 'pendingUpdateVersion'>>;

type Identity = NonNullable<PluginMarketItem['sourceIdentity']>;
function itemFields(at: string) {
  return {
    [at + '.ratingStatistics']: { average: 'required', count: 'required' } satisfies ResultFields<NonNullable<PluginMarketItem['ratingStatistics']>>,
    [at + '.reviewSource']: { serverRoot: 'required', ownerKey: 'required' } satisfies ResultFields<NonNullable<PluginMarketItem['reviewSource']>>,
    [at + '.downloadStatistics']: { requestCount: 'required', last7DaysRequestCount: 'optional' } satisfies ResultFields<NonNullable<PluginMarketItem['downloadStatistics']>>,
    [at + '.usageStatistics']: { asOf: 'required', installationCount: 'optional', usageCount: 'optional', usageCountLast7Days: 'optional' } satisfies ResultFields<NonNullable<PluginMarketItem['usageStatistics']>>,
    [at + '.icon']: { mimeType: 'required', sha256: 'required', sizeBytes: 'required', url: 'required', thumbnailUrl: 'optional',
      expiresAt: 'required' } satisfies ResultFields<NonNullable<PluginMarketItem['icon']>>,
    [at + '.sourceIdentity|0']: { kind: 'required', repository: 'required', ref: 'optional', sourceId: 'required' } satisfies ResultFields<Extract<Identity, { kind: 'git' }>>,
    [at + '.sourceIdentity|1']: { kind: 'required', sourceId: 'required' } satisfies ResultFields<Extract<Identity, { kind: 'local' }>>,
  } as const;
}
const snapshot = {
  result: { items: 'required', unavailableReason: 'required', customSourceNames: 'required', unavailableCustomSourceNames: 'required',
    organizationAccessError: 'optional' } satisfies ResultFields<PluginMarketSnapshot>,
  'result.items[]': item, ...itemFields('result.items[]'),
};
type Sort = NonNullable<PluginMarketPage['sorts']>[number];
type Review = Omit<PluginReviewsPage['items'][number], 'isMine'>;
const author = { label: 'required', avatarUrl: 'required' } satisfies ResultFields<Review['author']>;
const review = {
  id: 'required', anonymous: 'required', stars: 'required', text: 'required', version: 'required', createdAt: 'required',
  updatedAt: 'required', author: 'required',
} satisfies ResultFields<Review>;
const own = {
  'result.review': { ...review, textModerationStatus: 'optional' } satisfies ResultFields<PutMyPluginReviewResponse['review']>,
  'result.review.author': author,
};
const summary = {
  'result.summary': { average: 'required', count: 'required', distribution: 'required' } satisfies ResultFields<PluginReviewsPage['summary']>,
  'result.summary.distribution': { '1': 'required', '2': 'required', '3': 'required', '4': 'required', '5': 'required' } satisfies ResultFields<PluginReviewsPage['summary']['distribution']>,
};
const shareContentFields = {
  title: 'required', url: 'required', imageSvg: 'required', attribution: 'optional',
} as const satisfies ResultFields<ShareContent>;
const shareAttributionFields = {
  displayName: 'required',
} as const satisfies ResultFields<NonNullable<ShareContent['attribution']>>;
const localShareSnapshotFields = {
  schemaVersion: 'required', snapshotId: 'required', ghostId: 'required', name: 'required',
  description: 'required', author: 'required', version: 'required', sha256: 'required',
  contentSha256: 'optional', sizeBytes: 'required', createdAt: 'required', icon: 'required',
} as const satisfies ResultFields<LocalPluginShareSnapshot>;
const approvalApprovedFields = {
  state: 'required', revision: 'required',
} as const satisfies ResultFields<Extract<InstalledGhost['approval'], { state: 'approved' }>>;
const approvalLegacyFields = {
  state: 'required',
} as const satisfies ResultFields<Extract<InstalledGhost['approval'], { state: 'legacy-unapproved' }>>;
const approvalInvalidFields = {
  state: 'required', fingerprint: 'optional',
} as const satisfies ResultFields<Extract<InstalledGhost['approval'], { state: 'invalid' }>>;
const installedGhostFields = {
  manifest: 'required', dir: 'required', namespace: 'optional', namespaceState: 'optional',
  instanceKey: 'optional', enabled: 'required', approval: 'required', installedPackageSha256: 'optional',
  approvedSkillRoot: 'optional', trust: 'optional', iconDataUrl: 'optional', builtin: 'optional',
  installedAt: 'optional', updatedAt: 'optional', oauthScopeStale: 'optional',
  oauthAuthorizationExpired: 'optional', navIconDataUrl: 'optional', navIconStaticDataUrl: 'optional',
  navIconPlaybackDurationMs: 'optional', byokManagedBy: 'optional', byokBindingRequired: 'optional',
  defaultSidebarPlacement: 'optional', organizationAdopted: 'optional', installationSource: 'optional',
  publishingSource: 'optional', retirement: 'optional', taskCapabilityApproved: 'optional',
  targetCapabilityApproved: 'optional', uiCapabilityApproved: 'optional', uiPromptSuppressed: 'optional',
  delegationCapabilityApproved: 'optional', approvedControlPoints: 'optional', approvedAutoTools: 'optional',
  observeCapabilityApproved: 'optional', companionsCapabilityApproved: 'optional',
  approvedCindyModelActions: 'optional', approvedHarnesses: 'optional', approvedByokModelRelay: 'optional',
  deferredDownloadHosts: 'optional', approvedRuntimeDefaultOn: 'optional', approvedComposerPet: 'optional',
  approvedFileOpenerExtensions: 'optional', checksCapabilityApproved: 'optional',
} as const satisfies ResultFields<Omit<InstalledGhost, 'approvedMessageActions' | 'approvedSelfUpdate' | 'oauthReauthorizationSuggested'>>;
const marketInstallResultFields = {
  'plugin-market:install': {
    result: { ghost: 'required', deferred: 'optional' } satisfies ResultFields<PluginMarketInstallResult>,
    'result.ghost': installedGhostFields,
    'result.ghost.approval|0': approvalApprovedFields,
    'result.ghost.approval|1': approvalLegacyFields,
    'result.ghost.approval|2': approvalInvalidFields,
  },
  'plugin-market:install-local-share': {
    result: { ghost: 'required' } satisfies ResultFields<{ ghost: InstalledGhost }>,
    'result.ghost': installedGhostFields,
    'result.ghost.approval|0': approvalApprovedFields,
    'result.ghost.approval|1': approvalLegacyFields,
    'result.ghost.approval|2': approvalInvalidFields,
  },
} as const;

function marketInstallReply(value: unknown) {
  if (!value || typeof value !== 'object' || !('ghost' in value)) return value;
  const { ghost } = value;
  if (!ghost || typeof ghost !== 'object' || !('approvedMessageActions' in ghost || 'approvedSelfUpdate' in ghost)) return value;
  const { approvedMessageActions: _actions, approvedSelfUpdate: _selfUpdate, ...installed } = ghost as Partial<InstalledGhost>;
  return { ...value, ghost: installed };
}

export const wave4MarketFamily = {
  family: 'wave4-market',
  ports: { captureMarketRead: 'lazy', captureMarketOperation: 'lazy' },
  nativeOwnerPushChannels: [
    MARKET_REMOVAL_NOTICE_PUSH_CHANNEL,
    MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL,
  ],
  resultFields: {
    'plugin-market:consume-removal-notice': {
      result: { count: 'required', name: 'required' } satisfies ResultFields<PluginRemovalUserNotice>,
    },
    ...marketInstallResultFields,
    'plugin-market:snapshot': snapshot,
    'plugin-market:pending-updates': {
      'result[]': { pluginId: 'required', releaseId: 'required', version: 'required' } satisfies ResultFields<PendingUpdate>,
    },
    'plugin-market:lookup': snapshot,
    'plugin-market:recommendations': { 'result[]': item, ...itemFields('result[]') },
    'plugin-market:detail': {
      result: { ...item, manifest: 'required', readme: 'optional', updates: 'optional' } satisfies ResultFields<Omit<PluginMarketDetail, 'pendingUpdateVersion'>>,
      ...itemFields('result'),
      'result.updates[]': { version: 'required', publishedAt: 'required', releaseNotes: 'required' } satisfies ResultFields<NonNullable<PluginMarketDetail['updates']>[number]>,
      'result.readme': { path: 'required', markdown: 'required', images: 'required' } satisfies ResultFields<NonNullable<PluginMarketDetail['readme']>>,
    },
    'plugin-market:query': {
      ...snapshot,
      result: { ...snapshot.result, sort: 'optional', sorts: 'optional', customSourceCounts: 'optional', counts: 'required',
        nextCursor: 'required' } satisfies ResultFields<PluginMarketPage>,
      'result.sorts[]': { key: 'required', label: 'required', metric: 'optional' } satisfies ResultFields<Sort>,
      'result.sorts[].metric': { kind: 'required', label: 'required' } satisfies ResultFields<NonNullable<Sort['metric']>>,
      'result.customSourceCounts[]': { name: 'required', count: 'required' } satisfies ResultFields<NonNullable<PluginMarketPage['customSourceCounts']>[number]>,
      'result.counts': { all: 'required', public: 'required', organization: 'required', personal: 'required', custom: 'required',
        official: 'optional', community: 'optional', organizationAdopted: 'optional' } satisfies ResultFields<NonNullable<PluginMarketPage['counts']>>,
    },
    'plugin-market:feedback': {
      'result[]': { id: 'required', pluginId: 'required', revision: 'required', kind: 'required',
        name: 'optional', text: 'optional', version: 'optional', stars: 'optional', updatedAt: 'optional',
        stamp: 'optional', canReply: 'optional', thread: 'optional',
      } satisfies ResultFields<import('@cindy/plugin-protocol').ReviewFeedback>,
      'result[].thread': { revision: 'required', highlights: 'optional', items: 'required',
        before: 'optional', after: 'optional',
      } satisfies ResultFields<import('@cindy/plugin-protocol').ReviewThread>,
      'result[].thread.items[]': { id: 'required', cursor: 'required', role: 'required', status: 'required',
        text: 'required', time: 'required', anonymous: 'optional', author: 'optional', lead: 'optional',
      } satisfies ResultFields<import('@cindy/plugin-protocol').ReviewMessage>,
    },
    'plugin-market:review-target': {
      result: { pluginId: 'required', serverRoot: 'required', ownerKey: 'required', installedVersion: 'required',
        canReadOwnReview: 'optional' } satisfies ResultFields<PluginReviewTarget>,
    },
    'plugin-market:reviews': {
      result: { items: 'required', nextCursor: 'required', summary: 'required' } satisfies ResultFields<Omit<PluginReviewsPage, 'textCount' | 'unrepliedCount'>>,
      'result.items[]': review, 'result.items[].author': author, ...summary,
    },
    'plugin-market:reviews:v2': {
      result: { items: 'required', nextCursor: 'required', summary: 'required', textCount: 'optional' } satisfies ResultFields<Omit<PluginReviewsPage, 'unrepliedCount'>>,
      'result.items[]': review, 'result.items[].author': author, ...summary,
    },
    'plugin-market:reviews:v3': {
      result: { items: 'required', nextCursor: 'required', summary: 'required', textCount: 'optional' } satisfies ResultFields<Omit<PluginReviewsPage, 'unrepliedCount'>>,
      'result.items[]': { ...review, isMine: 'optional' } satisfies ResultFields<PluginReviewsPage['items'][number]>,
      'result.items[].author': author, ...summary,
    },
    'plugin-market:reviews:v4': {
      result: { items: 'required', nextCursor: 'required', summary: 'required', textCount: 'optional', unrepliedCount: 'optional' } satisfies ResultFields<PluginReviewsPage>,
      'result.items[]': { ...review, isMine: 'optional' } satisfies ResultFields<PluginReviewsPage['items'][number]>,
      'result.items[].author': author, ...summary,
    },
    'plugin-market:my-review': {
      result: { review: 'required', authorPreview: 'required' } satisfies ResultFields<MyPluginReviewResponse>,
      ...own, 'result.authorPreview': author,
    },
    'plugin-market:put-my-review': {
      result: { review: 'required', summary: 'required' } satisfies ResultFields<PutMyPluginReviewResponse>,
      ...own, ...summary,
    },
    'plugin-market:organization-previews': {
      'result[]': { pluginId: 'required', name: 'required', description: 'required', icon: 'optional' } satisfies ResultFields<Omit<import('@cindy/maker-shared/botGroupChat').GroupPluginPreview, 'marketId'>>,
    },
    'plugin-market:public-previews': {
      'result[]': { pluginId: 'required', marketId: 'optional', name: 'required', description: 'required', icon: 'optional' } satisfies ResultFields<import('@cindy/maker-shared/botGroupChat').GroupPluginPreview>,
    },
    'plugin-market:public-share-preview': {
      result: { pluginId: 'required', name: 'required', description: 'required', icon: 'optional' } satisfies ResultFields<Omit<import('@cindy/maker-shared/botGroupChat').GroupPluginPreview, 'marketId'>>,
    },
    'plugin-market:local-share-detail': {
      result: localShareSnapshotFields,
    },
    'plugin-market:prepare-share': {
      result: shareContentFields,
      'result.attribution': shareAttributionFields,
    },
    'plugin-market:prepare-local-share': {
      'result|0': shareContentFields,
      'result|0.attribution': shareAttributionFields,
      'result|1': { confirmationRequired: 'required' },
    },
    'plugin-market:local-icons': {
      'result[]|0': { pluginId: 'required', expectedIconKey: 'required', status: 'required', dataUrl: 'required' } satisfies ResultFields<Extract<PluginMarketLocalIconResult, { status: 'loaded' }>>,
      'result[]|1': { pluginId: 'required', expectedIconKey: 'required', status: 'required' } satisfies ResultFields<Exclude<PluginMarketLocalIconResult, { status: 'loaded' }>>,
    },
    'plugin-market:list-sources': {
      'result[]': {
        name: 'required', source: 'required', addedAt: 'required', lastSyncedAt: 'required', lastRevision: 'required',
        pluginCount: 'required', skippedCount: 'required', unreadableCount: 'required', status: 'required', errorCode: 'required',
      } satisfies ResultFields<MarketSourceSummary>,
      'result[].source|0': {
        type: 'required', url: 'required', ref: 'optional', sparsePaths: 'required',
      } satisfies ResultFields<Extract<MarketSource, { type: 'git' }>>,
      'result[].source|1': { type: 'required', path: 'required' } satisfies ResultFields<Extract<MarketSource, { type: 'local' }>>,
    },
  },
  bind(ctx) {
    const reads = bindMarketReadSources(() => ctx.captureMarketRead());
    const bind = (channel: MarketCommand): HostIpcBinding => (args, request) => {
      getHostDocumentLifetime(request);
      return ctx.captureMarketOperation(request, channel)(args);
    };
    return {
      ...Object.fromEntries(commands.map(channel => [channel, bind(channel)])),
      'plugin-market:consume-removal-notice': (args, request) => {
        if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Native window required');
        getHostDocumentLifetime(request);
        return ctx.captureMarketOperation(request, 'plugin-market:consume-removal-notice')(args);
      },
      'plugin-market:install': (args, request) => {
        if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Native window required');
        getHostDocumentLifetime(request);
        return ctx.captureMarketOperation(request, 'plugin-market:install')(args).then(marketInstallReply);
      },
      'plugin-market:install-local-share': (args, request) => {
        if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Native window required');
        getHostDocumentLifetime(request);
        return ctx.captureMarketOperation(request, 'plugin-market:install-local-share')(args).then(marketInstallReply);
      },
      'plugin-market:list-sources': (args, request) => {
        if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Native window required');
        getHostDocumentLifetime(request);
        return reads['plugin-market:list-sources'](args, request);
      },
    };
  },
} satisfies HostFamilyAssembly;
