import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const contract = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer' } as const;
const idString = { type: 'string', nonBlank: true, maxLength: 256 } as const;
const pairKeyString = { type: 'string', nonBlank: true, maxLength: 514 } as const;
const optionalIdString = { ...idString, optional: true } as const;
const nullableIdString = { type: 'string', maxLength: 256, nullable: true } as const;
const callerRoleSchema = { type: 'string', enum: ['lead', 'worker'] } as const;
const channelKindSchema = { type: 'string', enum: ['peer', 'lead_report'] } as const;
const deliveryModeSchema = { type: 'string', enum: ['queue', 'steer'] } as const;
const deliveryStatusSchema = {
  type: 'string',
  enum: [
    'pending',
    'queued',
    'accepted',
    'delivered',
    'uncertain',
    'rejected',
    'cancelled',
    'voided_disconnected',
    'merged',
    'recorded',
  ],
} as const;
const reviewStateSchema = {
  type: 'string',
  enum: ['not_sent', 'queued', 'active', 'accepted', 'skipped_inactive', 'rejected', 'unknown'],
} as const;
const resetReasonSchema = {
  type: 'string',
  enum: [
    'account_scope_changed',
    'host_instance_changed',
    'sync_epoch_changed',
    'db_instance_changed',
    'team_recreated',
    'board_epoch_changed',
    'channel_scope_changed',
    'cursor_out_of_range',
    'team_deleted',
    'feature_disabled',
    'unauthorized',
  ],
} as const;

const errorResultSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', literal: false },
    errorCode: { type: 'string', nonBlank: true, maxLength: 128 },
    message: { type: 'string', maxLength: 2048 },
  },
} as const satisfies HostIpcSchema;

const pageCursorSchema = {
  type: 'object',
  properties: {
    createdAt: { type: 'number', integer: true },
    id: idString,
  },
} as const satisfies HostIpcSchema;

const syncCursorSchema = {
  type: 'object',
  properties: {
    accountScopeId: { type: 'string', maxLength: 256 },
    hostInstanceId: idString,
    dbInstanceId: idString,
    syncEpoch: { type: 'number', integer: true },
    teamId: idString,
    teamCreatedAt: { type: 'number', integer: true },
    callerSessionId: idString,
    callerRole: callerRoleSchema,
    channelKind: { ...channelKindSchema, nullable: true },
    boardEpoch: { type: 'number', integer: true },
    afterSeq: { type: 'number', integer: true },
  },
} as const satisfies HostIpcSchema;

const reviewNoticeReceiptSchema = {
  type: 'object',
  nullable: true,
  properties: {
    clientId: { type: 'string', maxLength: 256 },
    targetSessionId: { type: 'string', maxLength: 256 },
    state: reviewStateSchema,
    errorCode: { type: 'string', maxLength: 128, nullable: true },
    updatedAt: { type: 'number', integer: true, nullable: true },
  },
} as const satisfies HostIpcSchema;

const reviewNoticePairSchema = {
  type: 'object',
  properties: {
    lead: reviewNoticeReceiptSchema,
    reporter: reviewNoticeReceiptSchema,
  },
} as const satisfies HostIpcSchema;

const linkViewSchema = {
  type: 'object',
  properties: {
    id: idString,
    teamId: idString,
    memberASessionId: idString,
    memberBSessionId: idString,
    status: { type: 'string', enum: ['active', 'disconnected'] },
    decisionSource: { type: 'string', enum: ['user', 'lead'] },
    linkEpoch: { type: 'number', integer: true },
    createdAt: { type: 'number', integer: true },
    updatedAt: { type: 'number', integer: true },
  },
} as const satisfies HostIpcSchema;

const disconnectPreviewPairSchema = {
  type: 'object',
  properties: {
    memberASessionId: idString,
    memberBSessionId: idString,
  },
} as const satisfies HostIpcSchema;

const disconnectPreviewSchema = {
  type: 'object',
  properties: {
    pairKey: pairKeyString,
    memberASessionId: idString,
    memberBSessionId: idString,
    voidableMessageIds: { type: 'array', items: idString },
    uncertainMessageIds: { type: 'array', items: idString },
    inFlightMessageIds: { type: 'array', items: idString },
    unavailableReason: { type: 'string', enum: ['QUEUE_EVIDENCE_UNAVAILABLE'], optional: true },
  },
} as const satisfies HostIpcSchema;

const linkExpectedStateSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['none', 'active', 'disconnected'] },
    linkEpoch: { type: 'number', integer: true },
    decisionSource: { type: 'string', enum: ['user', 'lead'], optional: true, nullable: true },
  },
} as const satisfies HostIpcSchema;

const actualLinkStateSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['none', 'active', 'disconnected'] },
    linkEpoch: { type: 'number', integer: true },
    decisionSource: { type: 'string', enum: ['user', 'lead'], nullable: true },
  },
} as const satisfies HostIpcSchema;

const linkPreconditionConflictSchema = {
  type: 'object',
  properties: {
    pairKey: pairKeyString,
    memberASessionId: idString,
    memberBSessionId: idString,
    reason: { type: 'string', enum: ['link_changed', 'disconnect_impact_changed'] },
    actualLink: actualLinkStateSchema,
    actualVoidableMessageIds: { type: 'array', items: idString },
    actualUncertainMessageIds: { type: 'array', items: idString },
    actualInFlightMessageIds: { type: 'array', items: idString },
  },
} as const satisfies HostIpcSchema;

const setTeamLinksErrorResultSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', literal: false },
    errorCode: { type: 'string', nonBlank: true, maxLength: 128 },
    message: { type: 'string', maxLength: 2048 },
    conflicts: { type: 'array', items: linkPreconditionConflictSchema, optional: true },
  },
} as const satisfies HostIpcSchema;

const messageSummaryProps = {
  id: idString,
  teamId: idString,
  senderSessionId: idString,
  recipientSessionId: idString,
  requestId: { type: 'string', maxLength: 256 },
  channelKind: channelKindSchema,
  linkEpoch: { type: 'number', integer: true, nullable: true },
  messageKind: { type: 'string', enum: ['request', 'notice', 'reply', 'correction', 'report'] },
  expectsReply: { type: 'boolean' },
  replyToMessageIds: { type: 'array', items: idString },
  correctsMessageId: nullableIdString,
  adoptedMessageIds: { type: 'array', items: idString },
  assignmentId: nullableIdString,
  summary: { type: 'string' },
  bodyTruncated: { type: 'boolean' },
  deliveryMode: deliveryModeSchema,
  deliveryStatus: deliveryStatusSchema,
  mergedIntoMessageId: nullableIdString,
  errorCode: { type: 'string', maxLength: 128, nullable: true },
  errorMessage: { type: 'string', maxLength: 2048, nullable: true },
  voidNotifiedAt: { type: 'number', integer: true, nullable: true },
  revision: { type: 'number', integer: true },
  changeSeq: { type: 'number', integer: true },
  createdAt: { type: 'number', integer: true },
  updatedAt: { type: 'number', integer: true },
  reviewNotices: { type: 'record', values: reviewNoticePairSchema, nullable: true },
} as const satisfies Record<string, HostIpcSchema>;

const messageSummarySchema = {
  type: 'object',
  properties: messageSummaryProps,
} as const satisfies HostIpcSchema;

const messageDetailSchema = {
  type: 'object',
  properties: {
    ...messageSummaryProps,
    body: { type: 'string' },
  },
} as const satisfies HostIpcSchema;

const liveQueueEntrySchema = {
  type: 'object',
  properties: {
    messageId: idString,
    recipientSessionId: idString,
    senderSessionId: idString,
    position: { type: 'number', integer: true },
    deliveryMode: deliveryModeSchema,
    mergedMessageIds: { type: 'array', items: idString },
    held: { type: 'boolean' },
    consuming: { type: 'boolean' },
    editable: { type: 'boolean' },
    cancellable: { type: 'boolean' },
    mergeable: { type: 'boolean' },
  },
} as const satisfies HostIpcSchema;

const liveReviewNoticeEntrySchema = {
  type: 'object',
  properties: {
    clientId: idString,
    reportMessageId: idString,
    correctionId: idString,
    recipientRole: { type: 'string', enum: ['lead', 'reporter'] },
    targetSessionId: idString,
    position: { type: 'number', integer: true },
    deliveryMode: deliveryModeSchema,
    held: { type: 'boolean' },
    consuming: { type: 'boolean' },
  },
} as const satisfies HostIpcSchema;

const liveQueueOverlaySchema = {
  type: 'object',
  properties: {
    teamId: idString,
    accountScopeId: { type: 'string', maxLength: 256 },
    hostInstanceId: idString,
    syncEpoch: { type: 'number', integer: true },
    liveQueueSeq: { type: 'number', integer: true },
    recipientBusyBySession: { type: 'record', values: { type: 'boolean' } },
    queuePausedBySession: { type: 'record', values: { type: 'boolean' } },
    queueRestoredBySession: { type: 'record', values: { type: 'boolean' } },
    queuedByMessageId: { type: 'record', values: liveQueueEntrySchema },
    queuedReviewNoticesByClientId: { type: 'record', values: liveReviewNoticeEntrySchema },
    updatedAt: { type: 'number', integer: true },
  },
} as const satisfies HostIpcSchema;

const settingsViewSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    effectiveEnabled: { type: 'boolean' },
    envMode: { type: 'string', enum: ['on', 'off', 'unset'] },
    isCustomized: { type: 'boolean' },
    defaults: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
      },
    },
  },
} as const satisfies HostIpcSchema;

export const ORCA_PEER_COLLAB_IPC: readonly HostIpcEntry[] = [
  {
    ...contract,
    channel: 'maker:orca-peer-collab:get-board-live-queue',
    access: 'read',
    params: [{
      type: 'object',
      properties: {
        teamId: idString,
        callerSessionId: idString,
        callerRole: callerRoleSchema,
      },
    }],
    result: {
      type: 'oneOf',
      variants: [
        {
          type: 'object',
          properties: {
            ok: { type: 'boolean', literal: true },
            liveQueue: liveQueueOverlaySchema,
          },
        },
        errorResultSchema,
      ],
    },
  },
  {
    ...contract,
    channel: 'maker:orca-peer-collab:get-board-snapshot',
    access: 'read',
    params: [{
      type: 'object',
      properties: {
        teamId: idString,
        callerSessionId: idString,
        callerRole: callerRoleSchema,
        channelKind: { ...channelKindSchema, optional: true, nullable: true },
        limit: { type: 'number', integer: true, optional: true },
        beforeCursor: { ...pageCursorSchema, optional: true },
        summaryMaxChars: { type: 'number', integer: true, optional: true },
        includeLinks: { type: 'boolean', optional: true },
        includeLiveQueue: { type: 'boolean', optional: true },
        includeDisconnectPreview: { type: 'boolean', optional: true },
        disconnectPreviewPairs: {
          type: 'array',
          items: disconnectPreviewPairSchema,
          maxItems: 500,
          optional: true,
        },
      },
    }],
    result: {
      type: 'oneOf',
      variants: [
        {
          type: 'object',
          properties: {
            ok: { type: 'boolean', literal: true },
            cursor: syncCursorSchema,
            teamStatus: { type: 'string', maxLength: 64 },
            messages: { type: 'array', items: messageSummarySchema },
            links: { type: 'array', items: linkViewSchema },
            requestedBeforeCursor: { ...pageCursorSchema, optional: true, nullable: true },
            nextBeforeCursor: { ...pageCursorSchema, nullable: true },
            hasMore: { type: 'boolean' },
            totalAuthorizedCount: { type: 'number', integer: true },
            liveQueue: { ...liveQueueOverlaySchema, optional: true },
            disconnectPreviewByPair: {
              type: 'record',
              values: disconnectPreviewSchema,
              optional: true,
            },
          },
        },
        errorResultSchema,
      ],
    },
  },
  {
    ...contract,
    channel: 'maker:orca-peer-collab:get-message-detail',
    access: 'read',
    params: [{
      type: 'object',
      properties: {
        teamId: idString,
        messageId: idString,
        callerSessionId: idString,
        callerRole: callerRoleSchema,
      },
    }],
    result: {
      type: 'oneOf',
      variants: [
        {
          type: 'object',
          properties: {
            ok: { type: 'boolean', literal: true },
            message: messageDetailSchema,
            adoptedMessages: { type: 'array', items: messageSummarySchema },
            corrections: { type: 'array', items: messageSummarySchema },
          },
        },
        errorResultSchema,
      ],
    },
  },
  {
    ...contract,
    channel: 'maker:orca-peer-collab:get-settings',
    access: 'read',
    params: [],
    result: settingsViewSchema,
  },
  {
    ...contract,
    channel: 'maker:orca-peer-collab:list-pending-reviews',
    access: 'read',
    params: [{
      type: 'object',
      properties: {
        teamId: idString,
        callerSessionId: idString,
        callerRole: callerRoleSchema,
      },
    }],
    result: {
      type: 'oneOf',
      variants: [
        {
          type: 'object',
          properties: {
            ok: { type: 'boolean', literal: true },
            reviews: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  report: messageSummarySchema,
                  pendingCorrections: { type: 'array', items: messageSummarySchema },
                  resolvedByReportId: nullableIdString,
                  receiptsByCorrectionId: { type: 'record', values: reviewNoticePairSchema },
                },
              },
            },
          },
        },
        errorResultSchema,
      ],
    },
  },
  {
    ...contract,
    channel: 'maker:orca-peer-collab:set-settings',
    access: 'write',
    params: [{
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
      },
    }],
    result: settingsViewSchema,
  },
  {
    ...contract,
    channel: 'maker:orca-peer-collab:set-team-links',
    access: 'write',
    params: [{
      type: 'object',
      properties: {
        teamId: idString,
        actor: { type: 'string', enum: ['user', 'lead'], optional: true },
        changes: {
          type: 'array',
          maxItems: 100,
          items: {
            type: 'object',
            properties: {
              memberASessionId: idString,
              memberBSessionId: idString,
              action: { type: 'string', enum: ['connect', 'disconnect'] },
              expectedLink: { ...linkExpectedStateSchema, optional: true },
              expectedVoidableMessageIds: { type: 'array', items: idString, optional: true },
              expectedUncertainMessageIds: { type: 'array', items: idString, optional: true },
            },
          },
        },
      },
    }],
    result: {
      type: 'oneOf',
      variants: [
        {
          type: 'object',
          properties: {
            ok: { type: 'boolean', literal: true },
            links: { type: 'array', items: linkViewSchema },
            voidedMessageIds: { type: 'array', items: idString },
            preconditionsEnforced: { type: 'boolean', optional: true },
          },
        },
        setTeamLinksErrorResultSchema,
      ],
    },
  },
  {
    ...contract,
    channel: 'maker:orca-peer-collab:sync-board-delta',
    access: 'read',
    params: [{
      type: 'object',
      properties: {
        teamId: idString,
        callerSessionId: idString,
        callerRole: callerRoleSchema,
        afterSeq: { type: 'number', integer: true },
        accountScopeId: { type: 'string', maxLength: 256, optional: true },
        hostInstanceId: optionalIdString,
        dbInstanceId: optionalIdString,
        syncEpoch: { type: 'number', integer: true, optional: true },
        teamCreatedAt: { type: 'number', integer: true, optional: true },
        boardEpoch: { type: 'number', integer: true, optional: true },
        channelKind: { ...channelKindSchema, optional: true, nullable: true },
        cursorChannelKind: { ...channelKindSchema, optional: true, nullable: true },
        limit: { type: 'number', integer: true, optional: true },
        summaryMaxChars: { type: 'number', integer: true, optional: true },
        includeLinks: { type: 'boolean', optional: true },
      },
    }],
    result: {
      type: 'oneOf',
      variants: [
        {
          type: 'object',
          properties: {
            ok: { type: 'boolean', literal: true },
            resetRequired: { type: 'boolean' },
            resetReason: { ...resetReasonSchema, optional: true },
            cursor: syncCursorSchema,
            teamStatus: { type: 'string', maxLength: 64 },
            changes: { type: 'array', items: messageSummarySchema },
            links: { type: 'array', items: linkViewSchema, nullable: true },
            hasMore: { type: 'boolean' },
            totalAuthorizedCount: { type: 'number', integer: true },
          },
        },
        errorResultSchema,
      ],
    },
  },
];

export const ORCA_PEER_BOARD_CHANGED = 'maker:orca-peer-collab:board-changed';
