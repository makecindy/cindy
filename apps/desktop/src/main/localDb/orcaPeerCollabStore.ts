import { randomUUID } from 'node:crypto';
import { getDbClient } from './client/current.js';
import type {
  OrcaPeerCollabTxArgs,
  OrcaPeerCollabTxResult,
  OrcaTeamLinkDecisionSource,
  OrcaTeamLinkRecord,
  OrcaTeamMessageChannelKind,
  OrcaTeamMessageDeliveryMode,
  OrcaTeamMessageRecord,
} from './worker/opHandlers/orcaPeerCollabTx.js';

export type {
  OrcaPeerCollabTxArgs,
  OrcaPeerCollabTxResult,
  OrcaTeamLinkDecisionSource,
  OrcaTeamLinkRecord,
  OrcaTeamMessageChannelKind,
  OrcaTeamMessageDeliveryMode,
  OrcaTeamMessageRecord,
};

export type OrcaPeerCollabTxRunner = (args: OrcaPeerCollabTxArgs) => Promise<OrcaPeerCollabTxResult>;

export function createOrcaTeamLinkId(): string {
  return `otl_${randomUUID().replace(/-/g, '')}`;
}

export function createOrcaTeamMessageId(): string {
  return `otm_${randomUUID().replace(/-/g, '')}`;
}

function defaultRunTx(args: OrcaPeerCollabTxArgs): Promise<OrcaPeerCollabTxResult> {
  return getDbClient().tx('orcaPeerCollab.tx', args);
}

export interface OrcaPeerCollabStore {
  setLinksBatch(params: {
    teamId: string;
    actor: OrcaTeamLinkDecisionSource;
    changes: Array<{
      memberASessionId: string;
      memberBSessionId: string;
      action: 'connect' | 'disconnect';
    }>;
    excludeMessageIds?: string[];
    confirmedQueuedMessageIds?: string[];
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  listLinks(params: {
    teamId: string;
    memberSessionId?: string;
    activeOnly?: boolean;
  }): Promise<OrcaTeamLinkRecord[]>;
  getLink(params: {
    teamId: string;
    memberASessionId: string;
    memberBSessionId: string;
  }): Promise<OrcaTeamLinkRecord | null>;
  reservePeerMessage(params: {
    id?: string;
    teamId: string;
    senderSessionId: string;
    recipientSessionId: string;
    requestId: string;
    messageKind: 'request' | 'notice' | 'reply' | 'correction';
    expectsReply: boolean;
    replyToMessageIds?: string[];
    correctsMessageId?: string;
    assignmentId?: string | null;
    body: string;
    deliveryMode: OrcaTeamMessageDeliveryMode;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  recordLeadReportAdoption(params: {
    id?: string;
    teamId: string;
    reporterSessionId: string;
    leadSessionId: string;
    reportId: string;
    adoptedMessageIds: string[];
    correctsMessageId?: string;
    summary?: string;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  finalizeDelivery(params: {
    id: string;
    nextStatus: 'queued' | 'accepted' | 'delivered' | 'uncertain' | 'rejected';
    allowFromVoidedOrUncertain?: boolean;
    mergedMessageIds?: string[];
    errorCode?: string | null;
    errorMessage?: string | null;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  claimForDequeue(params: {
    teamId?: string;
    messageId: string;
    mergedMessageIds?: string[];
    mergedBody?: string;
    expectedLinkEpoch?: number;
    markAccepted?: boolean;
    allowReclaimedSteer?: boolean;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  reclaimUnconsumedSteer(params: {
    messageId: string;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  inspectPeerQueueItems(params: {
    messageIds: string[];
    voidStale?: boolean;
    now?: number;
  }): Promise<
    Array<{
      id: string;
      state: 'actionable' | 'voided' | 'settled' | 'uncertain' | 'missing';
      message: OrcaTeamMessageRecord | null;
      activeLinkEpoch: number | null;
    }>
  >;
  editMessage(params: {
    teamId: string;
    messageId: string;
    callerSessionId: string;
    body: string;
    expectedRevision?: number;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  cancelMessage(params: {
    teamId: string;
    messageId: string;
    callerSessionId: string;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  mergeMessages(params: {
    teamId: string;
    survivorMessageId: string;
    absorbedMessageIds: string[];
    callerSessionId: string;
    mergedBody: string;
    allowAlreadyMerged?: boolean;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
  markVoidNotified(params: {
    messageIds: string[];
    now?: number;
  }): Promise<{ claimedIds: string[]; claimedMessages: OrcaTeamMessageRecord[] }>;
  listPendingVoidNotices(params?: {
    teamId?: string;
    limit?: number;
  }): Promise<OrcaTeamMessageRecord[]>;
  voidPendingForMember(params: {
    teamId: string;
    memberSessionId: string;
    reasonCode: string;
    reasonMessage: string;
    excludeMessageIds?: string[];
    confirmedQueuedMessageIds?: string[];
    now?: number;
  }): Promise<OrcaTeamMessageRecord[]>;
  voidIfLinkStale(params: {
    messageId: string;
    now?: number;
  }): Promise<OrcaTeamMessageRecord | null>;
  listMessages(params: {
    teamId: string;
    callerSessionId: string;
    callerRole: 'lead' | 'worker';
    channelKind?: OrcaTeamMessageChannelKind;
    limit?: number;
  }): Promise<OrcaTeamMessageRecord[]>;
  getMessageById(params: {
    teamId: string;
    messageId: string;
    callerSessionId: string;
    callerRole: 'lead' | 'worker';
  }): Promise<OrcaPeerCollabTxResult>;
  getLeadReportByReportId(params: {
    teamId: string;
    reportId: string;
    reporterSessionId?: string;
  }): Promise<{
    report: OrcaTeamMessageRecord | null;
    adoptedMessages: OrcaTeamMessageRecord[];
    correctionsByAdoptedId: Record<string, OrcaTeamMessageRecord[]>;
  }>;
  reconcilePendingPeerMessage(params: {
    messageId: string;
    coordinatorChecked?: boolean;
    coordinatorInQueue?: boolean;
    coordinatorRetryable?: boolean;
    coordinatorMergedIntoId?: string;
    coordinatorUncertain?: boolean;
    coordinatorRemoved?: boolean;
    now?: number;
  }): Promise<OrcaPeerCollabTxResult>;
}

export function createOrcaPeerCollabStore(
  runTx: OrcaPeerCollabTxRunner = defaultRunTx,
): OrcaPeerCollabStore {
  return {
    setLinksBatch: (params) =>
      runTx({
        action: 'setLinksBatch',
        teamId: params.teamId,
        actor: params.actor,
        now: params.now ?? Date.now(),
        changes: params.changes.map((c) => ({
          id: createOrcaTeamLinkId(),
          memberASessionId: c.memberASessionId,
          memberBSessionId: c.memberBSessionId,
          action: c.action,
        })),
        ...(params.excludeMessageIds?.length ? { excludeMessageIds: params.excludeMessageIds } : {}),
        ...(params.confirmedQueuedMessageIds?.length
          ? { confirmedQueuedMessageIds: params.confirmedQueuedMessageIds }
          : {}),
      }),
    listLinks: async (params) => {
      const res = await runTx({
        action: 'listLinks',
        teamId: params.teamId,
        ...(params.memberSessionId ? { memberSessionId: params.memberSessionId } : {}),
        ...(params.activeOnly ? { activeOnly: true } : {}),
      });
      return res.ok && res.links ? res.links : [];
    },
    getLink: async (params) => {
      const res = await runTx({
        action: 'getLink',
        teamId: params.teamId,
        memberASessionId: params.memberASessionId,
        memberBSessionId: params.memberBSessionId,
      });
      return res.ok ? (res.link ?? null) : null;
    },
    reservePeerMessage: (params) =>
      runTx({
        action: 'reservePeerMessage',
        id: params.id ?? createOrcaTeamMessageId(),
        teamId: params.teamId,
        senderSessionId: params.senderSessionId,
        recipientSessionId: params.recipientSessionId,
        requestId: params.requestId,
        messageKind: params.messageKind,
        expectsReply: params.expectsReply,
        ...(params.replyToMessageIds?.length ? { replyToMessageIds: params.replyToMessageIds } : {}),
        ...(params.correctsMessageId ? { correctsMessageId: params.correctsMessageId } : {}),
        ...(params.assignmentId !== undefined ? { assignmentId: params.assignmentId } : {}),
        body: params.body,
        deliveryMode: params.deliveryMode,
        now: params.now ?? Date.now(),
      }),
    recordLeadReportAdoption: (params) =>
      runTx({
        action: 'recordLeadReportAdoption',
        id: params.id ?? createOrcaTeamMessageId(),
        teamId: params.teamId,
        reporterSessionId: params.reporterSessionId,
        leadSessionId: params.leadSessionId,
        reportId: params.reportId,
        adoptedMessageIds: params.adoptedMessageIds,
        ...(params.correctsMessageId ? { correctsMessageId: params.correctsMessageId } : {}),
        ...(params.summary !== undefined ? { summary: params.summary } : {}),
        now: params.now ?? Date.now(),
      }),
    finalizeDelivery: (params) =>
      runTx({
        action: 'finalizeDelivery',
        id: params.id,
        nextStatus: params.nextStatus,
        ...(params.allowFromVoidedOrUncertain ? { allowFromVoidedOrUncertain: true } : {}),
        ...(params.mergedMessageIds?.length ? { mergedMessageIds: params.mergedMessageIds } : {}),
        ...(params.errorCode !== undefined ? { errorCode: params.errorCode } : {}),
        ...(params.errorMessage !== undefined ? { errorMessage: params.errorMessage } : {}),
        now: params.now ?? Date.now(),
      }),
    claimForDequeue: (params) =>
      runTx({
        action: 'claimForDequeue',
        ...(params.teamId ? { teamId: params.teamId } : {}),
        messageId: params.messageId,
        ...(params.mergedMessageIds?.length ? { mergedMessageIds: params.mergedMessageIds } : {}),
        ...(params.mergedBody !== undefined ? { mergedBody: params.mergedBody } : {}),
        ...(params.expectedLinkEpoch !== undefined ? { expectedLinkEpoch: params.expectedLinkEpoch } : {}),
        ...(params.markAccepted !== undefined ? { markAccepted: params.markAccepted } : {}),
        ...(params.allowReclaimedSteer ? { allowReclaimedSteer: true } : {}),
        now: params.now ?? Date.now(),
      }),
    reclaimUnconsumedSteer: (params) =>
      runTx({
        action: 'reclaimUnconsumedSteer',
        messageId: params.messageId,
        now: params.now ?? Date.now(),
      }),
    inspectPeerQueueItems: async (params) => {
      const res = await runTx({
        action: 'inspectPeerQueueItems',
        messageIds: params.messageIds,
        ...(params.voidStale ? { voidStale: true } : {}),
        now: params.now ?? Date.now(),
      });
      return res.ok && res.items ? res.items : [];
    },
    editMessage: (params) =>
      runTx({
        action: 'editMessage',
        teamId: params.teamId,
        messageId: params.messageId,
        callerSessionId: params.callerSessionId,
        body: params.body,
        ...(params.expectedRevision !== undefined ? { expectedRevision: params.expectedRevision } : {}),
        now: params.now ?? Date.now(),
      }),
    cancelMessage: (params) =>
      runTx({
        action: 'cancelMessage',
        teamId: params.teamId,
        messageId: params.messageId,
        callerSessionId: params.callerSessionId,
        now: params.now ?? Date.now(),
      }),
    mergeMessages: (params) =>
      runTx({
        action: 'mergeMessages',
        teamId: params.teamId,
        survivorMessageId: params.survivorMessageId,
        absorbedMessageIds: params.absorbedMessageIds,
        callerSessionId: params.callerSessionId,
        mergedBody: params.mergedBody,
        ...(params.allowAlreadyMerged ? { allowAlreadyMerged: true } : {}),
        now: params.now ?? Date.now(),
      }),
    markVoidNotified: async (params) => {
      const res = await runTx({
        action: 'markVoidNotified',
        messageIds: params.messageIds,
        now: params.now ?? Date.now(),
      });
      return res.ok
        ? { claimedIds: res.claimedIds ?? [], claimedMessages: res.claimedMessages ?? [] }
        : { claimedIds: [], claimedMessages: [] };
    },
    listPendingVoidNotices: async (params) => {
      const res = await runTx({
        action: 'listPendingVoidNotices',
        ...(params?.teamId ? { teamId: params.teamId } : {}),
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
      });
      return res.ok && res.messages ? res.messages : [];
    },
    voidPendingForMember: async (params) => {
      const res = await runTx({
        action: 'voidPendingForMember',
        teamId: params.teamId,
        memberSessionId: params.memberSessionId,
        reasonCode: params.reasonCode,
        reasonMessage: params.reasonMessage,
        ...(params.excludeMessageIds?.length ? { excludeMessageIds: params.excludeMessageIds } : {}),
        ...(params.confirmedQueuedMessageIds?.length
          ? { confirmedQueuedMessageIds: params.confirmedQueuedMessageIds }
          : {}),
        now: params.now ?? Date.now(),
      });
      return res.ok && res.voidedMessages ? res.voidedMessages : [];
    },
    voidIfLinkStale: async (params) => {
      const res = await runTx({
        action: 'voidIfLinkStale',
        messageId: params.messageId,
        now: params.now ?? Date.now(),
      });
      return res.ok ? (res.message ?? null) : null;
    },
    listMessages: async (params) => {
      const res = await runTx({
        action: 'listMessages',
        teamId: params.teamId,
        callerSessionId: params.callerSessionId,
        callerRole: params.callerRole,
        ...(params.channelKind ? { channelKind: params.channelKind } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      });
      return res.ok && res.messages ? res.messages : [];
    },
    getMessageById: (params) =>
      runTx({
        action: 'getMessageById',
        teamId: params.teamId,
        messageId: params.messageId,
        callerSessionId: params.callerSessionId,
        callerRole: params.callerRole,
      }),
    getLeadReportByReportId: async (params) => {
      const res = await runTx({
        action: 'getLeadReportByReportId',
        teamId: params.teamId,
        reportId: params.reportId,
        ...(params.reporterSessionId ? { reporterSessionId: params.reporterSessionId } : {}),
      });
      return res.ok
        ? {
            report: res.message ?? null,
            adoptedMessages: res.adoptedMessages ?? [],
            correctionsByAdoptedId: res.correctionsByAdoptedId ?? {},
          }
        : { report: null, adoptedMessages: [], correctionsByAdoptedId: {} };
    },
    reconcilePendingPeerMessage: (params) =>
      runTx({
        action: 'reconcilePendingPeerMessage',
        messageId: params.messageId,
        ...(params.coordinatorChecked ? { coordinatorChecked: true } : {}),
        ...(params.coordinatorInQueue ? { coordinatorInQueue: true } : {}),
        ...(params.coordinatorRetryable ? { coordinatorRetryable: true } : {}),
        ...(params.coordinatorMergedIntoId ? { coordinatorMergedIntoId: params.coordinatorMergedIntoId } : {}),
        ...(params.coordinatorUncertain ? { coordinatorUncertain: true } : {}),
        ...(params.coordinatorRemoved ? { coordinatorRemoved: true } : {}),
        now: params.now ?? Date.now(),
      }),
  };
}
