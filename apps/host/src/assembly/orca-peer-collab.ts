import { matchesHostIpcOwnerStamp, ORCA_PEER_BOARD_CHANGED } from '@cindy/maker-shared/host-ipc-registry';
import {
  getCachedOrcaPeerCollabSettingsService,
  type OrcaPeerCollabSettingsService,
} from '../../../desktop/src/main/maker-host/orcaPeerCollabSettingsCore.js';
import { createOrcaPeerCollabIpcCore } from '../../../desktop/src/main/maker-ipc/orcaPeerCollabIpcCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export function getHostOrcaPeerCollabSettingsService(profileDir: string): OrcaPeerCollabSettingsService {
  return getCachedOrcaPeerCollabSettingsService(profileDir);
}

const errorFields = { ok: 'required', errorCode: 'required', message: 'required' } as const;
const pageCursorFields = { createdAt: 'required', id: 'required' } as const;
const syncCursorFields = {
  accountScopeId: 'required',
  hostInstanceId: 'required',
  dbInstanceId: 'required',
  syncEpoch: 'required',
  teamId: 'required',
  teamCreatedAt: 'required',
  callerSessionId: 'required',
  callerRole: 'required',
  channelKind: 'required',
  boardEpoch: 'required',
  afterSeq: 'required',
} as const;
const reviewNoticeReceiptFields = {
  clientId: 'required',
  targetSessionId: 'required',
  state: 'required',
  errorCode: 'required',
  updatedAt: 'required',
} as const;
const reviewNoticePairFields = {
  lead: 'required',
  reporter: 'required',
} as const;
const linkViewFields = {
  id: 'required',
  teamId: 'required',
  memberASessionId: 'required',
  memberBSessionId: 'required',
  status: 'required',
  decisionSource: 'required',
  linkEpoch: 'required',
  createdAt: 'required',
  updatedAt: 'required',
} as const;
const disconnectPreviewFields = {
  pairKey: 'required',
  memberASessionId: 'required',
  memberBSessionId: 'required',
  voidableMessageIds: 'required',
  uncertainMessageIds: 'required',
  inFlightMessageIds: 'required',
  unavailableReason: 'optional',
} as const;
const actualLinkFields = {
  status: 'required',
  linkEpoch: 'required',
  decisionSource: 'required',
} as const;
const linkPreconditionConflictFields = {
  pairKey: 'required',
  memberASessionId: 'required',
  memberBSessionId: 'required',
  reason: 'required',
  actualLink: 'required',
  actualVoidableMessageIds: 'required',
  actualUncertainMessageIds: 'required',
  actualInFlightMessageIds: 'required',
} as const;
const setTeamLinksErrorFields = {
  ...errorFields,
  conflicts: 'optional',
} as const;
const messageSummaryFields = {
  id: 'required',
  teamId: 'required',
  senderSessionId: 'required',
  recipientSessionId: 'required',
  requestId: 'required',
  channelKind: 'required',
  linkEpoch: 'required',
  messageKind: 'required',
  expectsReply: 'required',
  replyToMessageIds: 'required',
  correctsMessageId: 'required',
  adoptedMessageIds: 'required',
  assignmentId: 'required',
  summary: 'required',
  bodyTruncated: 'required',
  deliveryMode: 'required',
  deliveryStatus: 'required',
  mergedIntoMessageId: 'required',
  errorCode: 'required',
  errorMessage: 'required',
  voidNotifiedAt: 'required',
  revision: 'required',
  changeSeq: 'required',
  createdAt: 'required',
  updatedAt: 'required',
  reviewNotices: 'required',
} as const;
const messageDetailFields = {
  ...messageSummaryFields,
  body: 'required',
} as const;
const liveQueueEntryFields = {
  messageId: 'required',
  recipientSessionId: 'required',
  senderSessionId: 'required',
  position: 'required',
  deliveryMode: 'required',
  mergedMessageIds: 'required',
  held: 'required',
  consuming: 'required',
  editable: 'required',
  cancellable: 'required',
  mergeable: 'required',
} as const;
const liveReviewNoticeEntryFields = {
  clientId: 'required',
  reportMessageId: 'required',
  correctionId: 'required',
  recipientRole: 'required',
  targetSessionId: 'required',
  position: 'required',
  deliveryMode: 'required',
  held: 'required',
  consuming: 'required',
} as const;
const liveQueueFields = {
  teamId: 'required',
  accountScopeId: 'required',
  hostInstanceId: 'required',
  syncEpoch: 'required',
  liveQueueSeq: 'required',
  recipientBusyBySession: 'required',
  queuePausedBySession: 'required',
  queueRestoredBySession: 'required',
  queuedByMessageId: 'required',
  queuedReviewNoticesByClientId: 'required',
  updatedAt: 'required',
} as const;
const settingsViewFields = {
  enabled: 'required',
  effectiveEnabled: 'required',
  envMode: 'required',
  isCustomized: 'required',
  defaults: 'required',
} as const;

function reviewNoticePairSubfields(prefix: string) {
  return {
    [prefix]: reviewNoticePairFields,
    [`${prefix}.lead`]: reviewNoticeReceiptFields,
    [`${prefix}.reporter`]: reviewNoticeReceiptFields,
  };
}

function messageSummarySubfields(prefix: string, detail = false) {
  return {
    [prefix]: detail ? messageDetailFields : messageSummaryFields,
    ...reviewNoticePairSubfields(`${prefix}.reviewNotices[*]`),
  };
}

function liveQueueSubfields(prefix: string) {
  return {
    [prefix]: liveQueueFields,
    [`${prefix}.queuedByMessageId[*]`]: liveQueueEntryFields,
    [`${prefix}.queuedReviewNoticesByClientId[*]`]: liveReviewNoticeEntryFields,
  };
}

function ownerFor(ctx: HostAssemblyContext) {
  const stamp = ctx.localDbAdmission.readOwnerStamp();
  return ctx.localDbAdmission.isOwnerBoundaryPending() ? { ...stamp, dataOwnerId: null } : stamp;
}

export const orcaPeerCollabAssembly = {
  family: 'orca-peer-collab',
  nativeOwnerPushChannels: [{ channel: ORCA_PEER_BOARD_CHANGED, stampedOnly: true }],
  replyChannels: [
    'maker:orca-peer-collab:get-board-live-queue',
    'maker:orca-peer-collab:get-board-snapshot',
    'maker:orca-peer-collab:get-message-detail',
    'maker:orca-peer-collab:get-settings',
    'maker:orca-peer-collab:list-pending-reviews',
    'maker:orca-peer-collab:set-settings',
    'maker:orca-peer-collab:set-team-links',
    'maker:orca-peer-collab:sync-board-delta',
  ],
  replyScope: (ctx) => captureReplyIdentity(() => ctx.memberOrca?.()),
  resultFields: {
    'maker:orca-peer-collab:get-board-live-queue': {
      'result|0': { ok: 'required', liveQueue: 'required' },
      ...liveQueueSubfields('result|0.liveQueue'),
      'result|1': errorFields,
    },
    'maker:orca-peer-collab:get-board-snapshot': {
      'result|0': {
        ok: 'required',
        cursor: 'required',
        teamStatus: 'required',
        messages: 'required',
        links: 'required',
        requestedBeforeCursor: 'optional',
        nextBeforeCursor: 'required',
        hasMore: 'required',
        totalAuthorizedCount: 'required',
        liveQueue: 'optional',
        disconnectPreviewByPair: 'optional',
      },
      'result|0.cursor': syncCursorFields,
      ...messageSummarySubfields('result|0.messages[]'),
      'result|0.links[]': linkViewFields,
      'result|0.requestedBeforeCursor': pageCursorFields,
      'result|0.nextBeforeCursor': pageCursorFields,
      ...liveQueueSubfields('result|0.liveQueue'),
      'result|0.disconnectPreviewByPair[*]': disconnectPreviewFields,
      'result|1': errorFields,
    },
    'maker:orca-peer-collab:get-message-detail': {
      'result|0': {
        ok: 'required',
        message: 'required',
        adoptedMessages: 'required',
        corrections: 'required',
      },
      ...messageSummarySubfields('result|0.message', true),
      ...messageSummarySubfields('result|0.adoptedMessages[]'),
      ...messageSummarySubfields('result|0.corrections[]'),
      'result|1': errorFields,
    },
    'maker:orca-peer-collab:get-settings': {
      result: settingsViewFields,
      'result.defaults': { enabled: 'required' },
    },
    'maker:orca-peer-collab:list-pending-reviews': {
      'result|0': { ok: 'required', reviews: 'required' },
      'result|0.reviews[]': {
        report: 'required',
        pendingCorrections: 'required',
        resolvedByReportId: 'required',
        receiptsByCorrectionId: 'required',
      },
      ...messageSummarySubfields('result|0.reviews[].report'),
      ...messageSummarySubfields('result|0.reviews[].pendingCorrections[]'),
      ...reviewNoticePairSubfields('result|0.reviews[].receiptsByCorrectionId[*]'),
      'result|1': errorFields,
    },
    'maker:orca-peer-collab:set-settings': {
      result: settingsViewFields,
      'result.defaults': { enabled: 'required' },
    },
    'maker:orca-peer-collab:set-team-links': {
      'result|0': {
        ok: 'required',
        links: 'required',
        voidedMessageIds: 'required',
        preconditionsEnforced: 'optional',
      },
      'result|0.links[]': linkViewFields,
      'result|1': setTeamLinksErrorFields,
      'result|1.conflicts[]': linkPreconditionConflictFields,
      'result|1.conflicts[].actualLink': actualLinkFields,
    },
    'maker:orca-peer-collab:sync-board-delta': {
      'result|0': {
        ok: 'required',
        resetRequired: 'required',
        resetReason: 'optional',
        cursor: 'required',
        teamStatus: 'required',
        changes: 'required',
        links: 'required',
        hasMore: 'required',
        totalAuthorizedCount: 'required',
      },
      'result|0.cursor': syncCursorFields,
      ...messageSummarySubfields('result|0.changes[]'),
      'result|0.links[]': linkViewFields,
      'result|1': errorFields,
    },
  },
  bind(ctx) {
    const owner = () => ownerFor(ctx);
    const core = createOrcaPeerCollabIpcCore({
      getHub: () => ctx.memberOrca?.()?.peerCollabHub ?? null,
      getSettingsService: () => getHostOrcaPeerCollabSettingsService(ctx.profileDir),
    });
    const guardRead = (
      request: Parameters<HostIpcBinding>[1],
      requireActiveOwner: boolean,
    ) => {
      const capturedOrca = ctx.memberOrca?.();
      const current = () =>
        !request.signal.aborted
        && matchesHostIpcOwnerStamp(request.owner, owner())
        && ctx.memberOrca?.() === capturedOrca;
      request.assertCallerAuthorized?.();
      if (requireActiveOwner && !current()) {
        throwIpcError('OWNER_CHANGED', 'Team owner changed');
      }
      request.registerReplyCheck?.(current);
    };
    const guardWrite = (request: Parameters<HostIpcBinding>[1]) => {
      const capturedOrca = ctx.memberOrca?.();
      const assertAdmission = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
      const current = () =>
        !request.signal.aborted
        && matchesHostIpcOwnerStamp(request.owner, owner())
        && ctx.memberOrca?.() === capturedOrca;
      request.registerReplyCheck?.(current);
      return () => {
        request.assertCallerAuthorized?.();
        assertAdmission();
        if (!current()) throwIpcError('OWNER_CHANGED', 'Team owner changed');
      };
    };
    return {
      'maker:orca-peer-collab:get-settings': (_args, request) => {
        guardRead(request, false);
        return core.getSettings();
      },
      'maker:orca-peer-collab:set-settings': ([raw], request) => {
        const assertWrite = guardWrite(request);
        return core.setSettings(raw, assertWrite);
      },
      'maker:orca-peer-collab:get-board-snapshot': ([raw], request) => {
        guardRead(request, true);
        return core.getBoardSnapshot(raw);
      },
      'maker:orca-peer-collab:sync-board-delta': ([raw], request) => {
        guardRead(request, true);
        return core.syncBoardDelta(raw);
      },
      'maker:orca-peer-collab:get-board-live-queue': ([raw], request) => {
        guardRead(request, true);
        return core.getBoardLiveQueue(raw);
      },
      'maker:orca-peer-collab:get-message-detail': ([raw], request) => {
        guardRead(request, true);
        return core.getMessageDetail(raw);
      },
      'maker:orca-peer-collab:list-pending-reviews': ([raw], request) => {
        guardRead(request, true);
        return core.listPendingReviews(raw);
      },
      'maker:orca-peer-collab:set-team-links': ([raw], request) => {
        const assertWrite = guardWrite(request);
        return core.setTeamLinks(raw, assertWrite);
      },
    };
  },
} satisfies HostFamilyAssembly;
