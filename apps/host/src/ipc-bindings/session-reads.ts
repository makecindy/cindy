import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { listInterruptedAwaitingAnswer } from '../../../desktop/src/main/localDb/interruptedResumeCandidates.js';
import { readMessagesAround } from '../../../desktop/src/main/localDb/messagesAroundRead.js';
import { parseNavIndexPageOptions, readSessionNavIndex } from '../../../desktop/src/main/localDb/messageNavIndex.js';
import { parseRecentOutputsOptions, readRecentOutputs } from '../../../desktop/src/main/localDb/recentOutputsCore.js';
import { projectSessionBatch, readSessionBatch, resolveSessionReferences } from '../../../desktop/src/main/localDb/sessionBatchReads.js';
import { readContextBreakdown, type ReadSessionContextBreakdownOptions } from '../../../desktop/src/main/maker-ipc/contextBreakdownReadCore.js';
import { requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { InterruptedAwaitingAnswer } from '../../../desktop/src/shared/interruptedTurn.js';
import type { NavIndexCursor, NavIndexPageResult, NavRailEntry } from '../../../desktop/src/shared/messageNavIndex.js';
import type { RecentOutputAnchor, RecentOutputItem, RecentOutputsCursor, RecentOutputsPage } from '../../../desktop/src/shared/recentOutputs.js';
import type { ContextWindowSession } from '../../../desktop/src/shared/sessionContextWindow.js';
import type { SessionReference } from '../../../desktop/src/shared/sessionReference.js';
import type { StartupResumeSummary } from '../agent/startupResumeCore.js';
import type { HostIpcBinding, ResultFields } from './index.js';

export interface HostSessionReadPorts {
  readonly startupResumeSummary: () => Promise<StartupResumeSummary>;
  readonly resolveContextWindow: (session: ContextWindowSession) => number | null;
}

export const SESSION_READ_CHANNELS = [
  'maker:get-context-breakdown',
  'local-db:sessions:get-many', 'local-db:sessions:resolve-references', 'local-db:sessions:startup-auto-resume-summary',
  'local-db:sessions:interrupted-awaiting-answer', 'local-db:messages:around', 'local-db:messages:nav-index',
  'local-db:messages:nav-index:v2',
  'local-db:messages:recent-outputs',
] as const;

export function ownerClientSnapshot(ctx: HostIpcHandlerContext) {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot || snapshot.userId !== ctx.owner.dataOwnerId) {
    throwIpcError('PRECONDITION_FAILED', 'The session database is not ready');
  }
  ctx.registerReplyCheck?.(() => getCurrentDbClientSnapshot() === snapshot);
  return snapshot;
}

export function ownerClient(ctx: HostIpcHandlerContext) {
  return ownerClientSnapshot(ctx).client;
}

const unique = (value: unknown) => [...new Set(value as string[])];

export function createSessionReadBindings(ports: HostSessionReadPorts) {
  const readNavIndex = ([sessionId, opts]: readonly unknown[], ctx: HostIpcHandlerContext) => {
    const snapshot = ownerClientSnapshot(ctx);
    return readSessionNavIndex(
      requireString(sessionId, 'sessionId'),
      parseNavIndexPageOptions(opts),
      snapshot.client,
      { isCurrent: () => !ctx.signal.aborted && getCurrentDbClientSnapshot() === snapshot },
    );
  };
  const stripAttachmentKind = (entry: NavRailEntry): NavRailEntry => {
    if (entry.attachmentKind === undefined) return entry;
    const stripped = { ...entry };
    delete stripped.attachmentKind;
    return stripped;
  };
  return {
    'maker:get-context-breakdown': ([id, opts], ctx) =>
      readContextBreakdown(ownerClient(ctx), id as string, opts as ReadSessionContextBreakdownOptions | undefined),
    async 'local-db:sessions:get-many'([value], ctx) {
      const ids = unique(value);
      if (!ids.length) return [];
      return projectSessionBatch(await readSessionBatch(ownerClient(ctx).drizzle, ids), ports.resolveContextWindow);
    },
    async 'local-db:sessions:resolve-references'([value], ctx) {
      const ids = unique(value);
      if (!ids.length) return [];
      return resolveSessionReferences(ownerClient(ctx).drizzle, ids);
    },
    'local-db:sessions:interrupted-awaiting-answer': (_, ctx) => listInterruptedAwaitingAnswer(ownerClient(ctx)),
    'local-db:messages:around': ([sessionId, messageId, opts], ctx) => readMessagesAround(ownerClient(ctx), sessionId, messageId, opts),
    async 'local-db:messages:nav-index'(args, ctx) {
      const page = await readNavIndex(args, ctx);
      return { ...page, entries: page.entries.map(stripAttachmentKind) };
    },
    'local-db:messages:nav-index:v2': readNavIndex,
    'local-db:messages:recent-outputs': ([opts], ctx) => {
      const options = parseRecentOutputsOptions(opts);
      const snapshot = ownerClientSnapshot(ctx);
      return readRecentOutputs(snapshot.client, options, {
        isCurrent: () => !ctx.signal.aborted && getCurrentDbClientSnapshot() === snapshot,
      });
    },
    'local-db:sessions:startup-auto-resume-summary': () => ports.startupResumeSummary(),
  } satisfies Record<(typeof SESSION_READ_CHANNELS)[number], HostIpcBinding>;
}

const navIndexResultFields = {
  result: {
    entries: 'required',
    hasMore: 'required',
    nextCursor: 'required',
    clearedAtMs: 'required',
  } satisfies ResultFields<NavIndexPageResult>,
  'result.entries[]': {
    id: 'required',
    sender: 'required',
    orcaSource: 'optional',
    isOwn: 'required',
    isAnswer: 'optional',
    answerRequestId: 'optional',
    responderName: 'optional',
    preview: 'required',
    attachmentsOnly: 'optional',
    answerExcerpt: 'optional',
  } satisfies ResultFields<Omit<NavRailEntry, 'attachmentKind'>>,
  'result.nextCursor': {
    createdAt: 'required',
    rowid: 'required',
  } satisfies ResultFields<NavIndexCursor>,
};

const navIndexV2ResultFields = {
  ...navIndexResultFields,
  'result.entries[]': {
    ...navIndexResultFields['result.entries[]'],
    attachmentKind: 'optional',
  } satisfies ResultFields<NavRailEntry>,
};

export const SESSION_READS_RESULT_FIELDS = {
  'local-db:messages:around': { 'result[]': {
    id: 'required', clientId: 'required', sessionId: 'required', role: 'required', content: 'required', toolUseId: 'required',
    agentMeta: 'required', agentKind: 'required', createdAt: 'required', rowid: 'required',
  } },
  'local-db:messages:nav-index': navIndexResultFields,
  'local-db:messages:nav-index:v2': navIndexV2ResultFields,
  'local-db:messages:recent-outputs': {
    result: {
      items: 'required',
      supersededKeys: 'required',
      nextCursor: 'required',
    } satisfies ResultFields<RecentOutputsPage>,
    'result.items[]': {
      key: 'required',
      path: 'required',
      name: 'required',
      createdAt: 'required',
      missing: 'required',
      delivered: 'required',
      sessionId: 'required',
      sessionTitle: 'required',
      anchor: 'required',
    } satisfies ResultFields<RecentOutputItem>,
    'result.items[].anchor': {
      messageId: 'required',
      messageClientId: 'required',
    } satisfies ResultFields<RecentOutputAnchor>,
    'result.nextCursor': {
      createdAt: 'required',
      id: 'required',
    } satisfies ResultFields<RecentOutputsCursor>,
  },
  'maker:get-context-breakdown': {
    result: { sessionId: 'required', reportedContextTokens: 'required', reportedContextWindow: 'required',
      estimatedVisibleTokens: 'required', totalBasisTokens: 'required', messageCount: 'required', categories: 'required',
      topItems: 'required', hasTruncatedToolResults: 'required', hasContextRebuild: 'required', computedAt: 'required' },
    'result.categories[]': { key: 'required', estimatedTokens: 'required', share: 'required', itemCount: 'required' },
    'result.topItems[]': { clientId: 'required', category: 'required', role: 'required', label: 'required',
      preview: 'required', estimatedTokens: 'required', share: 'required', createdAt: 'required',
      mediaCount: 'optional', truncated: 'optional' },
  },
  'local-db:sessions:interrupted-awaiting-answer': { 'result[]': {
    sessionId: 'required', askClientId: 'required',
  } satisfies ResultFields<InterruptedAwaitingAnswer> },
  'local-db:sessions:resolve-references': { 'result[]': {
    sessionId: 'required', state: 'required', status: 'optional', title: 'optional', agentKind: 'optional', agentDeviceId: 'optional',
  } satisfies ResultFields<SessionReference> },
  'local-db:sessions:startup-auto-resume-summary': {
    result: { mode: 'required', count: 'required' } satisfies ResultFields<StartupResumeSummary>,
  },
} as const;
