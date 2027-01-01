import type { Session } from '@cindy/maker-core';
import {
  evaluateCapabilityPolicy,
  resolveHostExecutionSubject,
  type ExecutionCapability,
} from '@cindy/maker-shared/execution-policy';
import type {
  LiziMcpSessionContext,
  SessionPathAuthorization,
  SessionPathAuthorizationRequest,
} from '@cindy/mcps';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import {
  readChannelToolScope,
  type ChannelToolScope,
} from '../../../desktop/src/main/im/shared/channelToolScope.js';
import {
  getCurrentDbClientSnapshot,
  type CurrentDbClientSnapshot,
} from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { ImOutboundCallerAuthorizerDeps } from '../../../desktop/src/main/mcp-integrations/imOutboundMcpServer.js';
import type { ProfileHold } from '../agent/profile-hold.js';

export type HostImCallerErrorCode =
  | 'CALLER_UNAVAILABLE'
  | 'CALLER_CHANGED'
  | 'PERMISSION_DENIED'
  | 'HOST_HOLD'
  | 'SCOPE_UNAVAILABLE';

export class HostImCallerError extends Error {
  constructor(
    readonly code: HostImCallerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'HostImCallerError';
  }
}

export interface HostImSessionRow {
  source: string;
  status: string;
  botId: string | null;
  botRole: string | null;
  botRouteKey: string | null;
  botArchivedAt: number | null;
  botStatus: string | null;
}

export interface HostImInputState {
  boundary: string;
  key: string;
  ownerInput: boolean;
  accountScoped?: boolean;
  groupInput: boolean;
}

export interface HostImCallerPorts {
  current(): boolean;
  profileHold(): ProfileHold | null;
  holdGeneration(): number;
  getSession(sessionId: string): Pick<Session, 'instanceId'> | undefined;
  getInputState(sessionId: string): HostImInputState;
  isActiveInputAccountScoped(sessionId: string): boolean;
  isSharedGuestTurnActive(sessionId: string): boolean;
  isSessionSharedTaskActive(sessionId: string): boolean;
  getDb?: () => CurrentDbClientSnapshot | null;
  getActiveOwnerScopeKey?: () => string;
  isBoundaryPending?: () => boolean;
  readChannelScope?: (context: {
    sessionId?: string;
    sessionInstanceId?: string;
  }) => ChannelToolScope | null;
  loadSessionRow?: (db: DbClient, sessionId: string) => Promise<HostImSessionRow | null>;
  authorizePath?: (request: SessionPathAuthorizationRequest) => Promise<SessionPathAuthorization>;
}

export const SELF_ZONE_IM_CHANNEL_SOURCES: ReadonlySet<string> = new Set([
  'desktop',
  'bot',
  'scheduler',
  'plugin',
  'plugin-page',
  'side-chat',
  'cindy-make',
  'learn',
  'telegram',
  'feishu',
  'discord',
  'discord-hook',
  'slack',
  'wecom',
  'wecom-hook',
  'dingtalk',
  'dingtalk-hook',
  'taptap-hook',
  'wechat',
  'imessage',
]);

const SESSION_ROW_SQL = `SELECT s.source, s.status, b.bot_id AS botId, b.role AS botRole,
  b.route_key AS botRouteKey, b.archived_at AS botArchivedAt, bp.status AS botStatus
FROM sessions s
LEFT JOIN bot_session_links b ON b.session_id = s.id
LEFT JOIN bot_profiles bp ON bp.id = b.bot_id
WHERE s.id = ? LIMIT 1`;

export interface HostImBoundaryGuard {
  readonly ownerScope: string;
  readonly holdGeneration: number;
  assertCurrent(): void;
}

export interface HostImActiveScopeAccess<S extends ChannelToolScope = ChannelToolScope> {
  readonly scope: S;
  readonly sessionId: string;
  readonly sessionInstanceId: string;
  assertCurrent(): void;
}

export interface HostImPersonalAccess {
  readonly sessionId: string;
  readonly sessionInstanceId: string;
  readonly row: HostImSessionRow;
  readonly initialScope: ChannelToolScope | null;
  readonly initialInput: HostImInputState;
  assertBoundary(): void;
  assertCurrent(): void;
}

export interface HostImChannelCaller {
  isHostCurrent(): boolean;
  captureHostBoundary(): HostImBoundaryGuard;
  readChannelScope(context: Pick<LiziMcpSessionContext, 'sessionId' | 'sessionInstanceId'>): ChannelToolScope | null;
  captureActiveChannelScope<C extends ChannelToolScope['channel']>(
    context: LiziMcpSessionContext,
    expectedChannel: C,
  ): HostImActiveScopeAccess<ChannelToolScope & { channel: C }> | null;
  captureActiveChannelScope(
    context: LiziMcpSessionContext,
  ): HostImActiveScopeAccess<ChannelToolScope> | null;
  captureActiveScopeGuard(
    context: LiziMcpSessionContext,
    expectedChannel?: ChannelToolScope['channel'],
  ): () => void;
  authorizePersonalCapability(
    context: LiziMcpSessionContext,
    capability: ExecutionCapability,
    options?: { allowedSources?: ReadonlySet<string> },
  ): Promise<HostImPersonalAccess>;
  authorizeSessionPath(
    context: LiziMcpSessionContext,
    filePath: string,
    toolName: string,
    operation?: 'read' | 'write',
  ): Promise<boolean>;
  createImOutboundAuthorizerDeps(
    overrides?: Pick<ImOutboundCallerAuthorizerDeps<DbClient>, 'resolveFeishuPlacement'>,
  ): ImOutboundCallerAuthorizerDeps<DbClient>;
}

async function defaultLoadSessionRow(db: DbClient, sessionId: string): Promise<HostImSessionRow | null> {
  return (await db.queryOne<HostImSessionRow>(SESSION_ROW_SQL, [sessionId])) ?? null;
}

export function createHostImChannelCaller(ports: HostImCallerPorts): HostImChannelCaller {
  const getDb = ports.getDb ?? getCurrentDbClientSnapshot;
  const getOwnerScope = ports.getActiveOwnerScopeKey ?? activeOwnerScopeKey;
  const isBoundaryPending = ports.isBoundaryPending ?? isAppSessionBoundaryPending;
  const readScope = ports.readChannelScope ?? readChannelToolScope;
  const loadSessionRow = ports.loadSessionRow ?? defaultLoadSessionRow;

  const isGuestSession = (sessionId: string): boolean =>
    ports.isSharedGuestTurnActive(sessionId) || ports.isSessionSharedTaskActive(sessionId);

  const isHostCurrent = (): boolean =>
    ports.current() && !isBoundaryPending() && ports.profileHold() === null;

  function captureHostBoundary(): HostImBoundaryGuard {
    const ownerScope = getOwnerScope();
    const dbSnapshot = getDb();
    const holdGeneration = ports.holdGeneration();
    const assertCurrent = (): void => {
      if (ports.profileHold() !== null) {
        throw new HostImCallerError('HOST_HOLD', 'Host profile is held for Desktop.');
      }
      if (ports.holdGeneration() !== holdGeneration) {
        throw new HostImCallerError('CALLER_CHANGED', 'Host profile hold generation changed.');
      }
      if (!ports.current() || isBoundaryPending() || getOwnerScope() !== ownerScope) {
        throw new HostImCallerError('CALLER_CHANGED', 'Host account or boundary changed.');
      }
      if (!dbSnapshot || getDb() !== dbSnapshot) {
        throw new HostImCallerError('CALLER_CHANGED', 'Host database snapshot changed.');
      }
    };
    assertCurrent();
    return { ownerScope, holdGeneration, assertCurrent };
  }

  function requireLiveSession(context: LiziMcpSessionContext): { sessionId: string; sessionInstanceId: string } {
    const sessionId = context.sessionId;
    const sessionInstanceId = context.sessionInstanceId;
    if (!sessionId || !sessionInstanceId) {
      throw new HostImCallerError('CALLER_UNAVAILABLE', 'Active task session is unavailable.');
    }
    if (ports.getSession(sessionId)?.instanceId !== sessionInstanceId) {
      throw new HostImCallerError('CALLER_CHANGED', 'Task session instance changed.');
    }
    return { sessionId, sessionInstanceId };
  }

  function captureActiveChannelScope(
    context: LiziMcpSessionContext,
    expectedChannel?: ChannelToolScope['channel'],
  ): HostImActiveScopeAccess | null {
    const { sessionId, sessionInstanceId } = requireLiveSession(context);
    const boundary = captureHostBoundary();
    if (isGuestSession(sessionId)) {
      throw new HostImCallerError('PERMISSION_DENIED', 'Guest turns cannot use IM channel tools.');
    }
    const scope = readScope({ sessionId, sessionInstanceId });
    if (!scope) return null;
    if (expectedChannel && scope.channel !== expectedChannel) return null;
    const assertCurrent = (): void => {
      boundary.assertCurrent();
      if (ports.getSession(sessionId)?.instanceId !== sessionInstanceId) {
        throw new HostImCallerError('CALLER_CHANGED', 'Task session instance changed.');
      }
      if (isGuestSession(sessionId)) {
        throw new HostImCallerError('PERMISSION_DENIED', 'Guest turns cannot use IM channel tools.');
      }
      if (readScope({ sessionId, sessionInstanceId }) !== scope) {
        throw new HostImCallerError('SCOPE_UNAVAILABLE', 'Active IM channel scope changed or expired.');
      }
      if (scope.assertCurrent) {
        try {
          scope.assertCurrent();
        } catch (error) {
          throw new HostImCallerError(
            'CALLER_CHANGED',
            error instanceof Error ? error.message : 'Channel scope is no longer current.',
          );
        }
      }
    };
    assertCurrent();
    return { scope, sessionId, sessionInstanceId, assertCurrent };
  }

  function captureActiveScopeGuard(
    context: LiziMcpSessionContext,
    expectedChannel?: ChannelToolScope['channel'],
  ): () => void {
    const { sessionId, sessionInstanceId } = requireLiveSession(context);
    const boundary = captureHostBoundary();
    const initialInput = ports.getInputState(sessionId);
    const assertCurrent = (): void => {
      boundary.assertCurrent();
      if (ports.getSession(sessionId)?.instanceId !== sessionInstanceId) {
        throw new HostImCallerError('CALLER_CHANGED', 'Task session instance changed.');
      }
      if (isGuestSession(sessionId)) {
        throw new HostImCallerError('PERMISSION_DENIED', 'Guest turns cannot use IM channel tools.');
      }
      const liveInput = ports.getInputState(sessionId);
      if (liveInput.boundary !== initialInput.boundary || liveInput.key !== initialInput.key) {
        throw new HostImCallerError('CALLER_CHANGED', 'Task input boundary changed.');
      }
      const scope = readScope({ sessionId, sessionInstanceId });
      if (scope && expectedChannel && scope.channel !== expectedChannel) {
        throw new HostImCallerError('SCOPE_UNAVAILABLE', `Active channel scope is ${scope.channel}, not ${expectedChannel}.`);
      }
    };
    assertCurrent();
    return assertCurrent;
  }

  async function authorizePersonalCapability(
    context: LiziMcpSessionContext,
    capability: ExecutionCapability,
    options?: { allowedSources?: ReadonlySet<string> },
  ): Promise<HostImPersonalAccess> {
    const { sessionId, sessionInstanceId } = requireLiveSession(context);
    const boundary = captureHostBoundary();
    const dbSnapshot = getDb();
    if (!dbSnapshot) {
      throw new HostImCallerError('CALLER_UNAVAILABLE', 'Host database is unavailable.');
    }
    const initialInput = ports.getInputState(sessionId);
    const initialScope = readScope({ sessionId, sessionInstanceId });
    const assertBoundary = (): void => {
      boundary.assertCurrent();
      if (ports.getSession(sessionId)?.instanceId !== sessionInstanceId) {
        throw new HostImCallerError('CALLER_CHANGED', 'Task session instance changed.');
      }
      const liveInput = ports.getInputState(sessionId);
      if (
        liveInput.boundary !== initialInput.boundary
        || liveInput.key !== initialInput.key
        || readScope({ sessionId, sessionInstanceId }) !== initialScope
      ) {
        throw new HostImCallerError('CALLER_CHANGED', 'Task input or channel boundary changed.');
      }
    };
    const assertCurrent = (): void => {
      assertBoundary();
      if (isGuestSession(sessionId)) {
        throw new HostImCallerError('CALLER_CHANGED', 'Guest turn is active.');
      }
      if (initialScope) {
        if (!initialScope.requesterIsOwner) {
          throw new HostImCallerError('PERMISSION_DENIED', 'Non-owner channel turn cannot access personal IM.');
        }
        if (initialScope.assertCurrent) {
          try {
            initialScope.assertCurrent();
          } catch {
            throw new HostImCallerError('CALLER_CHANGED', 'Channel scope is no longer current.');
          }
        }
      } else if (!ports.isActiveInputAccountScoped(sessionId)) {
        throw new HostImCallerError('PERMISSION_DENIED', 'Account-scoped owner input is required.');
      }
    };

    assertBoundary();
    const row = await loadSessionRow(dbSnapshot.client, sessionId);
    assertBoundary();
    if (!row) {
      throw new HostImCallerError('CALLER_UNAVAILABLE', 'Active task session could not be verified.');
    }
    const allowedSource = options?.allowedSources ? options.allowedSources.has(row.source) : true;
    const inactiveBotLink = Boolean(
      row.botId && (row.botArchivedAt != null || (row.botStatus != null && row.botStatus !== 'active')),
    );
    const subject = resolveHostExecutionSubject({
      accountScopeActive:
        allowedSource
        && !inactiveBotLink
        && (initialScope !== null ? initialScope.requesterIsOwner : ports.isActiveInputAccountScoped(sessionId)),
      outlet:
        row.botId || initialScope?.companion === true
          ? 'companion'
          : initialScope !== null
            ? 'im-owner'
            : row.source === 'scheduler'
              ? 'scheduler'
              : 'desktop',
      sessionId,
      botId: row.botId ?? null,
      botLinkRole: row.botRole ?? null,
      botRouteKey: row.botRouteKey ?? null,
      channelNonOwner: initialScope !== null && !initialScope.requesterIsOwner,
      channelGuest: row.source === 'x',
      sharedTaskGuest: row.source === 'shared' || isGuestSession(sessionId),
      fallbackExternalSurface: initialInput.groupInput ? 'cloud-group' : undefined,
    });
    const decision = evaluateCapabilityPolicy(subject, capability, { sessionStatus: row.status });
    if (!decision.allowed) {
      throw new HostImCallerError(
        'PERMISSION_DENIED',
        decision.reason ?? `Current turn is not authorized for "${capability}".`,
      );
    }
    assertCurrent();
    return { sessionId, sessionInstanceId, row, initialScope, initialInput, assertBoundary, assertCurrent };
  }

  async function authorizeSessionPath(
    context: LiziMcpSessionContext,
    filePath: string,
    toolName: string,
    operation: 'read' | 'write' = 'read',
  ): Promise<boolean> {
    if (context.remoteHostId) return false;
    let boundary: HostImBoundaryGuard;
    let sessionId: string;
    let sessionInstanceId: string;
    try {
      const live = requireLiveSession(context);
      sessionId = live.sessionId;
      sessionInstanceId = live.sessionInstanceId;
      boundary = captureHostBoundary();
    } catch {
      return false;
    }
    if (isGuestSession(sessionId)) return false;
    const initialInput = ports.getInputState(sessionId);
    const activeScope = readScope({ sessionId, sessionInstanceId });
    if (activeScope ? !activeScope.requesterIsOwner : !ports.isActiveInputAccountScoped(sessionId)) {
      return false;
    }

    const request: SessionPathAuthorizationRequest = {
      sessionId,
      sessionInstanceId,
      workingDir: context.workingDir ?? '',
      remoteHostId: context.remoteHostId,
      path: filePath,
      toolName,
      operation,
    };
    const decision = ports.authorizePath
      ? await ports.authorizePath(request)
      : { allowed: false, reason: 'Session path authorizer is unavailable.' };
    if (!decision.allowed) return false;
    try {
      boundary.assertCurrent();
      if (ports.getSession(sessionId)?.instanceId !== sessionInstanceId) return false;
      if (isGuestSession(sessionId)) return false;
      const liveInput = ports.getInputState(sessionId);
      if (liveInput.boundary !== initialInput.boundary || liveInput.key !== initialInput.key) return false;
      if (readScope({ sessionId, sessionInstanceId }) !== activeScope) return false;
      if (activeScope ? !activeScope.requesterIsOwner : !ports.isActiveInputAccountScoped(sessionId)) return false;
      if ('isCurrent' in decision && decision.isCurrent?.() === false) return false;
    } catch {
      return false;
    }
    return true;
  }

  function createImOutboundAuthorizerDeps(
    overrides?: Pick<ImOutboundCallerAuthorizerDeps<DbClient>, 'resolveFeishuPlacement'>,
  ): ImOutboundCallerAuthorizerDeps<DbClient> {
    return {
      getDb: () => (isHostCurrent() ? getDb()?.client ?? null : null),
      getActiveAccountScopeKey: () => `${getOwnerScope()}#hold:${ports.holdGeneration()}`,
      isAppSessionBoundaryPending: () => !isHostCurrent(),
      getSessionInstanceId: (sessionId) => ports.getSession(sessionId)?.instanceId,
      getInputState: (sessionId) => ports.getInputState(sessionId),
      readChannelScope: (context) => readScope({
        sessionId: context.sessionId,
        sessionInstanceId: context.sessionInstanceId,
      }),
      isSharedGuestTurnActive: (sessionId) => isGuestSession(sessionId),
      isActiveInputAccountScoped: (sessionId) => ports.isActiveInputAccountScoped(sessionId),
      loadSessionRow,
      ...(overrides?.resolveFeishuPlacement ? { resolveFeishuPlacement: overrides.resolveFeishuPlacement } : {}),
    };
  }

  return {
    isHostCurrent,
    captureHostBoundary,
    readChannelScope: readScope,
    captureActiveChannelScope: captureActiveChannelScope as HostImChannelCaller['captureActiveChannelScope'],
    captureActiveScopeGuard,
    authorizePersonalCapability,
    authorizeSessionPath,
    createImOutboundAuthorizerDeps,
  };
}
