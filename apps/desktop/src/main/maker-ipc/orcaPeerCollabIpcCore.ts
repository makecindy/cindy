import type {
  OrcaBoardCallerRole,
  OrcaBoardChannelKind,
  OrcaBoardDeltaResponse,
  OrcaBoardErrorResponse,
  OrcaBoardLinkChangeInput,
  OrcaBoardLinkExpectedState,
  OrcaBoardLiveQueueResponse,
  OrcaBoardMessageDetailResponse,
  OrcaBoardPageCursor,
  OrcaBoardPairRef,
  OrcaBoardPendingReviewsResponse,
  OrcaBoardSetTeamLinksResponse,
  OrcaBoardSnapshotResponse,
  OrcaPeerCollabSettingsView,
} from '@cindy/maker-shared/orca-peer-board-sync';
import type { OrcaPeerCollabSettingsService } from '../maker-host/orcaPeerCollabSettingsCore.js';
import type { OrcaPeerCollabHub } from './orcaPeerCollabHub.js';

export interface OrcaPeerCollabIpcCoreDeps {
  getHub: () => OrcaPeerCollabHub | null;
  getSettingsService: () => OrcaPeerCollabSettingsService;
}

export interface OrcaPeerCollabBoardSnapshotRequest {
  teamId: string;
  callerSessionId: string;
  callerRole: OrcaBoardCallerRole;
  channelKind?: OrcaBoardChannelKind | null;
  limit?: number;
  beforeCursor?: OrcaBoardPageCursor;
  summaryMaxChars?: number;
  includeLinks?: boolean;
  includeLiveQueue?: boolean;
  includeDisconnectPreview?: boolean;
  disconnectPreviewPairs?: OrcaBoardPairRef[];
}

export interface OrcaPeerCollabBoardDeltaRequest {
  teamId: string;
  callerSessionId: string;
  callerRole: OrcaBoardCallerRole;
  afterSeq: number;
  accountScopeId?: string;
  hostInstanceId?: string;
  dbInstanceId?: string;
  syncEpoch?: number;
  teamCreatedAt?: number;
  boardEpoch?: number;
  channelKind?: OrcaBoardChannelKind | null;
  cursorChannelKind?: OrcaBoardChannelKind | null;
  limit?: number;
  summaryMaxChars?: number;
  includeLinks?: boolean;
}

export interface OrcaPeerCollabBoardScopeRequest {
  teamId: string;
  callerSessionId: string;
  callerRole: OrcaBoardCallerRole;
}

export interface OrcaPeerCollabMessageDetailRequest extends OrcaPeerCollabBoardScopeRequest {
  messageId: string;
}

export interface OrcaPeerCollabSetTeamLinksRequest {
  teamId: string;
  actor?: 'user' | 'lead';
  changes: OrcaBoardLinkChangeInput[];
}

export interface OrcaPeerCollabSetSettingsRequest {
  enabled: boolean;
}

function hubUnavailable(): OrcaBoardErrorResponse {
  return {
    ok: false,
    errorCode: 'PRECONDITION_FAILED',
    message: 'Orca peer collaboration hub is unavailable',
  };
}

function invalidParams(message: string): OrcaBoardErrorResponse {
  return {
    ok: false,
    errorCode: 'INVALID_PARAMS',
    message,
  };
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
}

function isCallerRole(value: unknown): value is OrcaBoardCallerRole {
  return value === 'lead' || value === 'worker';
}

function isChannelKind(value: unknown): value is OrcaBoardChannelKind {
  return value === 'peer' || value === 'lead_report';
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function parsePageCursor(raw: unknown): OrcaBoardPageCursor | undefined | null {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!isFiniteInteger(obj.createdAt) || !isNonBlankString(obj.id)) return null;
  return { createdAt: obj.createdAt, id: obj.id };
}

function parseExpectedLink(raw: unknown): OrcaBoardLinkExpectedState | undefined | null {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.status !== 'none' && obj.status !== 'active' && obj.status !== 'disconnected') {
    return null;
  }
  if (!isFiniteInteger(obj.linkEpoch) || obj.linkEpoch < 0) return null;
  if (
    obj.decisionSource !== undefined
    && obj.decisionSource !== null
    && obj.decisionSource !== 'user'
    && obj.decisionSource !== 'lead'
  ) {
    return null;
  }
  return {
    status: obj.status,
    linkEpoch: obj.linkEpoch,
    ...(obj.decisionSource !== undefined ? { decisionSource: obj.decisionSource } : {}),
  };
}

function parseExpectedIdList(raw: unknown): string[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 10000) return null;
  const parsed: string[] = [];
  for (const item of raw) {
    if (!isNonBlankString(item)) return null;
    parsed.push(item);
  }
  return parsed;
}

function parseDisconnectPreviewPairs(raw: unknown): OrcaBoardPairRef[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 500) return null;
  const parsed: OrcaBoardPairRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    if (!isNonBlankString(obj.memberASessionId) || !isNonBlankString(obj.memberBSessionId)) {
      return null;
    }
    const a = obj.memberASessionId.trim();
    const b = obj.memberBSessionId.trim();
    if (a === b) return null;
    parsed.push({ memberASessionId: a, memberBSessionId: b });
  }
  return parsed;
}

export function createOrcaPeerCollabIpcCore(deps: OrcaPeerCollabIpcCoreDeps) {
  return {
    getSettings(): OrcaPeerCollabSettingsView {
      return deps.getSettingsService().getView();
    },

    async setSettings(
      raw: unknown,
      assertWrite?: () => void,
    ): Promise<OrcaPeerCollabSettingsView> {
      assertWrite?.();
      const enabled =
        raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { enabled?: unknown }).enabled === 'boolean'
          ? (raw as { enabled: boolean }).enabled
          : false;
      const service = deps.getSettingsService();
      return service.runSerializedToggle(async () => {
        assertWrite?.();
        const hub = deps.getHub();
        if (enabled) {
          const epochState = service.getDisableEpochState();
          if (hub && epochState.envMode === 'on' && epochState.ok) {
            await hub.reconcileMissedDisableOnTakeover({
              strict: true,
              ...(assertWrite ? { assertWrite } : {}),
            });
          }
        }
        assertWrite?.();
        const previousEffective = service.isEffectiveEnabled();
        const nextView = service.setEnabled(enabled);
        if (hub && (nextView.effectiveEnabled !== previousEffective || (!nextView.effectiveEnabled && nextView.envMode === 'on'))) {
          await hub.notifyPeerCollabEnabledChanged(nextView.effectiveEnabled, assertWrite);
        }
        return nextView;
      });
    },

    async getBoardSnapshot(
      raw: unknown,
    ): Promise<OrcaBoardSnapshotResponse | OrcaBoardErrorResponse> {
      const hub = deps.getHub();
      if (!hub) return hubUnavailable();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return invalidParams('Invalid board snapshot request');
      }
      const obj = raw as Record<string, unknown>;
      if (!isNonBlankString(obj.teamId) || !isNonBlankString(obj.callerSessionId) || !isCallerRole(obj.callerRole)) {
        return invalidParams('teamId, callerSessionId, and callerRole are required');
      }
      if (obj.channelKind !== undefined && obj.channelKind !== null && !isChannelKind(obj.channelKind)) {
        return invalidParams('Invalid channelKind');
      }
      const beforeCursor = parsePageCursor(obj.beforeCursor);
      if (beforeCursor === null) return invalidParams('Invalid beforeCursor');
      const disconnectPreviewPairs = parseDisconnectPreviewPairs(obj.disconnectPreviewPairs);
      if (disconnectPreviewPairs === null) return invalidParams('Invalid disconnectPreviewPairs');
      return hub.getBoardSnapshot({
        teamId: obj.teamId,
        callerSessionId: obj.callerSessionId,
        callerRole: obj.callerRole,
        ...(isChannelKind(obj.channelKind) ? { channelKind: obj.channelKind } : {}),
        ...(isFiniteInteger(obj.limit) ? { limit: obj.limit } : {}),
        ...(beforeCursor ? { beforeCursor } : {}),
        ...(isFiniteInteger(obj.summaryMaxChars) ? { summaryMaxChars: obj.summaryMaxChars } : {}),
        ...(typeof obj.includeLinks === 'boolean' ? { includeLinks: obj.includeLinks } : {}),
        ...(typeof obj.includeLiveQueue === 'boolean' ? { includeLiveQueue: obj.includeLiveQueue } : {}),
        ...(typeof obj.includeDisconnectPreview === 'boolean'
          ? { includeDisconnectPreview: obj.includeDisconnectPreview }
          : {}),
        ...(disconnectPreviewPairs !== undefined ? { disconnectPreviewPairs } : {}),
      });
    },

    async syncBoardDelta(
      raw: unknown,
    ): Promise<OrcaBoardDeltaResponse | OrcaBoardErrorResponse> {
      const hub = deps.getHub();
      if (!hub) return hubUnavailable();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return invalidParams('Invalid board delta request');
      }
      const obj = raw as Record<string, unknown>;
      if (
        !isNonBlankString(obj.teamId)
        || !isNonBlankString(obj.callerSessionId)
        || !isCallerRole(obj.callerRole)
        || !isFiniteInteger(obj.afterSeq)
      ) {
        return invalidParams('teamId, callerSessionId, callerRole, and afterSeq are required');
      }
      if (obj.channelKind !== undefined && obj.channelKind !== null && !isChannelKind(obj.channelKind)) {
        return invalidParams('Invalid channelKind');
      }
      if (
        obj.cursorChannelKind !== undefined
        && obj.cursorChannelKind !== null
        && !isChannelKind(obj.cursorChannelKind)
      ) {
        return invalidParams('Invalid cursorChannelKind');
      }
      return hub.syncBoardDelta({
        teamId: obj.teamId,
        callerSessionId: obj.callerSessionId,
        callerRole: obj.callerRole,
        afterSeq: obj.afterSeq,
        ...(typeof obj.accountScopeId === 'string' ? { accountScopeId: obj.accountScopeId } : {}),
        ...(isNonBlankString(obj.hostInstanceId) ? { hostInstanceId: obj.hostInstanceId } : {}),
        ...(isNonBlankString(obj.dbInstanceId) ? { dbInstanceId: obj.dbInstanceId } : {}),
        ...(isFiniteInteger(obj.syncEpoch) ? { syncEpoch: obj.syncEpoch } : {}),
        ...(isFiniteInteger(obj.teamCreatedAt) ? { teamCreatedAt: obj.teamCreatedAt } : {}),
        ...(isFiniteInteger(obj.boardEpoch) ? { boardEpoch: obj.boardEpoch } : {}),
        ...(isChannelKind(obj.channelKind) ? { channelKind: obj.channelKind } : {}),
        ...(obj.cursorChannelKind !== undefined
          ? { cursorChannelKind: isChannelKind(obj.cursorChannelKind) ? obj.cursorChannelKind : null }
          : {}),
        ...(isFiniteInteger(obj.limit) ? { limit: obj.limit } : {}),
        ...(isFiniteInteger(obj.summaryMaxChars) ? { summaryMaxChars: obj.summaryMaxChars } : {}),
        ...(typeof obj.includeLinks === 'boolean' ? { includeLinks: obj.includeLinks } : {}),
      });
    },

    async getBoardLiveQueue(
      raw: unknown,
    ): Promise<OrcaBoardLiveQueueResponse | OrcaBoardErrorResponse> {
      const hub = deps.getHub();
      if (!hub) return hubUnavailable();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return invalidParams('Invalid live queue request');
      }
      const obj = raw as Record<string, unknown>;
      if (!isNonBlankString(obj.teamId) || !isNonBlankString(obj.callerSessionId) || !isCallerRole(obj.callerRole)) {
        return invalidParams('teamId, callerSessionId, and callerRole are required');
      }
      return hub.getBoardLiveQueueState({
        teamId: obj.teamId,
        callerSessionId: obj.callerSessionId,
        callerRole: obj.callerRole,
      });
    },

    async getMessageDetail(
      raw: unknown,
    ): Promise<OrcaBoardMessageDetailResponse | OrcaBoardErrorResponse> {
      const hub = deps.getHub();
      if (!hub) return hubUnavailable();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return invalidParams('Invalid message detail request');
      }
      const obj = raw as Record<string, unknown>;
      if (
        !isNonBlankString(obj.teamId)
        || !isNonBlankString(obj.messageId)
        || !isNonBlankString(obj.callerSessionId)
        || !isCallerRole(obj.callerRole)
      ) {
        return invalidParams('teamId, messageId, callerSessionId, and callerRole are required');
      }
      return hub.getBoardMessageDetail({
        teamId: obj.teamId,
        messageId: obj.messageId,
        callerSessionId: obj.callerSessionId,
        callerRole: obj.callerRole,
      });
    },

    async listPendingReviews(
      raw: unknown,
    ): Promise<OrcaBoardPendingReviewsResponse | OrcaBoardErrorResponse> {
      const hub = deps.getHub();
      if (!hub) return hubUnavailable();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return invalidParams('Invalid pending reviews request');
      }
      const obj = raw as Record<string, unknown>;
      if (!isNonBlankString(obj.teamId) || !isNonBlankString(obj.callerSessionId) || !isCallerRole(obj.callerRole)) {
        return invalidParams('teamId, callerSessionId, and callerRole are required');
      }
      return hub.listAuthorizedPendingReportReviews({
        teamId: obj.teamId,
        callerSessionId: obj.callerSessionId,
        callerRole: obj.callerRole,
      });
    },

    async setTeamLinks(
      raw: unknown,
      assertWrite?: () => void,
    ): Promise<OrcaBoardSetTeamLinksResponse | OrcaBoardErrorResponse> {
      assertWrite?.();
      const hub = deps.getHub();
      if (!hub) return hubUnavailable();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return invalidParams('Invalid team links request');
      }
      const obj = raw as Record<string, unknown>;
      if (!isNonBlankString(obj.teamId) || !Array.isArray(obj.changes) || obj.changes.length > 100) {
        return invalidParams('teamId and changes are required');
      }
      const actor = obj.actor === 'lead' || obj.actor === 'user' ? obj.actor : 'user';
      const changes: OrcaPeerCollabSetTeamLinksRequest['changes'] = [];
      for (const item of obj.changes) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return invalidParams('Invalid link change entry');
        }
        const change = item as Record<string, unknown>;
        if (
          !isNonBlankString(change.memberASessionId)
          || !isNonBlankString(change.memberBSessionId)
          || (change.action !== 'connect' && change.action !== 'disconnect')
        ) {
          return invalidParams('Invalid link change fields');
        }
        const expectedLink = parseExpectedLink(change.expectedLink);
        if (expectedLink === null) {
          return invalidParams('Invalid expectedLink precondition');
        }
        const expectedVoidableMessageIds = parseExpectedIdList(change.expectedVoidableMessageIds);
        if (expectedVoidableMessageIds === null) {
          return invalidParams('Invalid expectedVoidableMessageIds precondition');
        }
        const expectedUncertainMessageIds = parseExpectedIdList(change.expectedUncertainMessageIds);
        if (expectedUncertainMessageIds === null) {
          return invalidParams('Invalid expectedUncertainMessageIds precondition');
        }
        if (
          change.action === 'connect'
          && (expectedVoidableMessageIds !== undefined || expectedUncertainMessageIds !== undefined)
        ) {
          return invalidParams('Disconnect impact preconditions are only valid for disconnect actions');
        }
        changes.push({
          memberASessionId: change.memberASessionId,
          memberBSessionId: change.memberBSessionId,
          action: change.action,
          ...(expectedLink !== undefined ? { expectedLink } : {}),
          ...(expectedVoidableMessageIds !== undefined ? { expectedVoidableMessageIds } : {}),
          ...(expectedUncertainMessageIds !== undefined ? { expectedUncertainMessageIds } : {}),
        });
      }
      const result = await hub.setTeamLinks({
        teamId: obj.teamId,
        actor,
        changes,
        ...(assertWrite ? { assertWrite } : {}),
      });
      if (!result.ok) {
        return {
          ok: false,
          errorCode: result.errorCode,
          message: result.message,
          ...(result.conflicts ? { conflicts: result.conflicts } : {}),
        };
      }
      return {
        ok: true,
        links: result.links.map((link) => ({
          id: link.id,
          teamId: link.teamId,
          memberASessionId: link.memberASessionId,
          memberBSessionId: link.memberBSessionId,
          status: link.status,
          decisionSource: link.decisionSource,
          linkEpoch: link.linkEpoch,
          createdAt: link.createdAt,
          updatedAt: link.updatedAt,
        })),
        voidedMessageIds: result.voidedMessages.map((msg) => msg.id),
        ...(result.preconditionsEnforced ? { preconditionsEnforced: true } : {}),
      };
    },
  };
}
