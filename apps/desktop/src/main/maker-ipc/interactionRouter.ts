import { withAsyncQuestionChannelReply, type AsyncQuestionChannelReply } from '@cindy/maker-core';
import type {
  InteractionDecision,
  InteractionRequest,
  InteractionResolver,
  TurnPermissionOrigin,
} from '@cindy/maker-core';
import { hasPluginInstallAlwaysAllowForge } from '@cindy/maker-shared/interaction';
import { GHOST_INSTALL_CONSENT_TOOL_NAME } from '../../shared/ghostInstallConsent.js';
import { FORGE_ALWAYS_ALLOW_RECHECK_ABORT_REASON } from '../cindy-brain/ghostInstallAutoConsent.js';
import { createSharedPermission, type SharedPermission } from './sharedPermission';

function isForgeRecheckPermissionAbort(request: InteractionRequest, signal?: AbortSignal): boolean {
  return request.kind === 'permission'
    && request.toolName === GHOST_INSTALL_CONSENT_TOOL_NAME
    && request.metadata?.hostOwnedConfirmation === 'plugin_install'
    && hasPluginInstallAlwaysAllowForge(request.suggestions)
    && signal?.reason === FORGE_ALWAYS_ALLOW_RECHECK_ABORT_REASON;
}
import {
  hasUnattendedPermissionBlock,
  isUnattendedTurn,
  noteUnattendedAsyncQuestionOpened,
  noteUnattendedPermissionBlocked,
  noteUnattendedPlanReviewDeclined,
} from '../mcp-integrations/unattendedTurn.js';
import {
  isSessionHiddenSync,
  onSessionHiddenChange,
} from '../localDb/sessionFlagRegistry.js';

export const HIDDEN_SESSION_INTERACTION_UNAVAILABLE_REASON = 'hidden_session_interaction_unavailable';

function isUnattendedPermissionBlockReason(reason: unknown): boolean {
  if (typeof reason !== 'string' || reason.length === 0) return false;
  return (
    reason === 'timeout'
    || reason.endsWith('_timeout')
    || reason === 'no_interaction_route'
    || reason === 'headless_interaction_unavailable'
    || reason === 'unattended_permission_blocked'
    || reason === HIDDEN_SESSION_INTERACTION_UNAVAILABLE_REASON
  );
}

export type TurnOrigin = TurnPermissionOrigin;

export type InteractionSurface = 'desktop' | 'channel-card' | 'headless';
export type InteractionRouteState = 'waiting' | 'resolved' | 'cancelled';

export interface QuestionControls {
  answer(decision: Extract<InteractionDecision, { kind: 'ask_user_question' }>, channelReply?: AsyncQuestionChannelReply): void;
  settled: Promise<InteractionDecision>;
}

export interface InteractionRoute {
  sessionId: string;
  turnId: string;
  origin: TurnOrigin;
  interactionSurface: InteractionSurface;
  timeoutMs?: number;
  questionTimeoutMs?: number;
  sourceDescription?: string;
  requesterAuthority?: 'owner' | 'guest' | 'unknown';
  onStateChange?(state: InteractionRouteState): void;
  presentQuestion?(request: Extract<InteractionRequest, { kind: 'ask_user_question' }>, controls: QuestionControls): Promise<void>;
}

export type InteractionHandler = (
  request: InteractionRequest,
  permission?: SharedPermission,
) => Promise<InteractionDecision>;

export interface InteractionLifecycleObserver {
  onStart(request: InteractionRequest, route?: InteractionRoute): void;
  onEnd(request: InteractionRequest, route?: InteractionRoute): void;
}

export interface InteractionSession {
  readonly id: string;
  setInteractionListener(listener: InteractionResolver | null): void;
}

type RouteRegistration =
  | {
      route: InteractionRoute & { interactionSurface: 'desktop' };
      handle?: never;
      onCancel?: (requestId: string, decision: InteractionDecision) => boolean | void;
    }
  | {
      route: InteractionRoute & { interactionSurface: 'channel-card' | 'headless' };
      handle: InteractionHandler;
      permissionGuard?: (request: Extract<InteractionRequest, { kind: 'permission' }>) => InteractionDecision | null;
      onCancel?: (requestId: string, decision: InteractionDecision) => boolean | void;
    };

type ActiveRoute = RouteRegistration & {
  token: symbol;
  steered?: boolean;
};

interface PendingRequest {
  shared?: SharedPermission;
  cancelOnDesktop: boolean;
  desktopOnly: boolean;
  routeToken: symbol | null;
  request: InteractionRequest;
  cancel(decision: InteractionDecision): void;
  allowPage(): void;
}

export interface InteractionRouteLease {
  readonly route: InteractionRoute;
  release(reason?: string): void;
}

function callSafely<T>(callback: () => T): T | undefined {
  try {
    return callback();
  } catch {
    return undefined;
  }
}

function safeDecision(
  request: InteractionRequest,
  reason: string,
): InteractionDecision {
  if (request.kind === 'ask_user_question') {
    return { kind: 'ask_user_question', answers: {}, dismissed: true };
  }
  if (request.kind === 'plan_review') {
    return {
      kind: 'plan_review',
      behavior: 'deny',
      reason,
      dismissed: true,
    };
  }
  return { kind: 'permission', behavior: 'deny', reason };
}

class SessionInteractionRouter {
  private desktopHandler: InteractionHandler | null = null;
  private desktopCancel: ((requestId: string, decision: InteractionDecision) => void) | undefined;
  private desktopDecide: ((requestId: string, decision: InteractionDecision) => void) | undefined;
  private lifecycleObserver: InteractionLifecycleObserver | null = null;
  private activeRoute: ActiveRoute | null = null;
  private readonly pending = new Map<string, PendingRequest>();

  constructor(private readonly session: InteractionSession) {
    session.setInteractionListener((request, signal) => this.dispatch(request, signal));
  }

  setDesktopHandler(handler: InteractionHandler, cancel?: (requestId: string, decision: InteractionDecision) => void, decide?: (requestId: string, decision: InteractionDecision) => void): void {
    this.desktopHandler = handler;
    this.desktopCancel = cancel;
    this.desktopDecide = decide;
  }

  setLifecycleObserver(observer: InteractionLifecycleObserver | null): void {
    this.lifecycleObserver = observer;
  }

  getActiveRoute(): InteractionRoute | null {
    const active = this.activeRoute;
    if (!active) return null;
    return active.steered && active.route.requesterAuthority !== undefined
      ? { ...active.route, requesterAuthority: 'unknown' }
      : active.route;
  }

  noteSteer(): void {
    if (this.activeRoute) this.activeRoute.steered = true;
  }

  private notifyState(route: InteractionRoute | undefined, state: InteractionRouteState): void {
    callSafely(() => route?.onStateChange?.(state));
  }

  private notifyLifecycle(
    phase: keyof InteractionLifecycleObserver,
    request: InteractionRequest,
    route?: InteractionRoute,
  ): void {
    callSafely(() => this.lifecycleObserver?.[phase](request, route));
  }

  begin(registration: RouteRegistration): InteractionRouteLease {
    if (registration.route.sessionId !== this.session.id) {
      throw new Error(
        `interaction route session mismatch: expected=${this.session.id} actual=${registration.route.sessionId}`,
      );
    }
    if (this.activeRoute) {
      throw new Error(
        `interaction route already active for session=${this.session.id} turn=${this.activeRoute.route.turnId}`,
      );
    }
    const active: ActiveRoute = {
      ...registration,
      token: Symbol(registration.route.turnId),
    };
    this.activeRoute = active;
    let released = false;
    return {
      route: registration.route,
      release: (reason = 'interaction_route_released') => {
        if (released) return;
        released = true;
        if (this.activeRoute?.token !== active.token) return;
        this.activeRoute = null;
        for (const [requestId, pending] of this.pending) {
          if (pending.routeToken !== active.token) continue;
          const decision = safeDecision(pending.request, reason);
          if (pending.cancelOnDesktop) {
            callSafely(() => this.desktopCancel?.(requestId, decision));
            pending.cancel(decision);
            continue;
          }
          if (pending.shared) pending.cancel(decision);
          const handledBySurface = callSafely(
            () => active.onCancel?.(requestId, decision) === true,
          ) === true;
          if (!pending.shared && !handledBySurface) pending.cancel(decision);
        }
      },
    };
  }

  allowPage(requestId: string): void {
    const pending = this.pending.get(requestId);
    if (pending?.request.kind === 'permission' && pending.request.metadata?.mcpApp) pending.allowPage();
  }

  cancelDesktopOnlyPending(reason: string): void {
    for (const [requestId, pending] of this.pending) {
      if (!pending.desktopOnly) continue;
      const decision = safeDecision(pending.request, reason);
      callSafely(() => this.desktopCancel?.(requestId, decision));
      pending.cancel(decision);
    }
  }

  get sessionId(): string {
    return this.session.id;
  }

  async dispatch(request: InteractionRequest, signal?: AbortSignal): Promise<InteractionDecision> {
    if (signal?.aborted) return safeDecision(request, 'session_aborted');
    if (this.pending.has(request.requestId)) {
      return safeDecision(request, 'duplicate_request_id');
    }
    const unattended = isUnattendedTurn(this.session.id);
    if (unattended) {
      if (request.kind === 'ask_user_question' && request.delivery !== 'async') {
        return { kind: 'ask_user_question', answers: {}, dismissed: true };
      }
      if (request.kind === 'plan_review') {
        noteUnattendedPlanReviewDeclined(this.session.id);
        return { kind: 'plan_review', behavior: 'deny', dismissed: true, reason: 'unattended_scheduled_run' };
      }
      if (request.kind === 'permission' && hasUnattendedPermissionBlock(this.session.id)) {
        noteUnattendedPermissionBlocked(this.session.id, request.toolName);
        return { kind: 'permission', behavior: 'deny', reason: 'unattended_permission_blocked' };
      }
    }

    const channelRoute = this.activeRoute;
    const questionPresentation = request.kind === 'ask_user_question'
      && this.desktopHandler && channelRoute?.route.presentQuestion;
    if (questionPresentation && request.kind === 'ask_user_question' && request.questions.length === 0) {
      return { kind: 'ask_user_question', answers: {} };
    }
    const active = questionPresentation && request.kind === 'ask_user_question' && request.delivery === 'async'
      ? null : channelRoute;
    const hiddenSession = isSessionHiddenSync(this.session.id);
    const desktopOnlySurface = !questionPresentation && (!active || active.route.interactionSurface === 'desktop');
    if (hiddenSession && desktopOnlySurface) {
      if (unattended && request.kind === 'permission') {
        noteUnattendedPermissionBlocked(this.session.id, request.toolName);
      }
      return safeDecision(request, HIDDEN_SESSION_INTERACTION_UNAVAILABLE_REASON);
    }
    if (request.kind === 'permission' && active?.route.sourceDescription) {
      request = { ...request,
        metadata: {
          ...request.metadata,
          imSourceDescription: [active.route.sourceDescription, request.metadata?.imSourceDescription].filter(Boolean).join('\n\n'),
        },
        description: [active.route.sourceDescription, request.description].filter(Boolean).join('\n\n'),
      };
    }
    const handler = questionPresentation ? this.desktopHandler :
      active?.route.interactionSurface === 'desktop'
        ? this.desktopHandler
        : active?.handle ?? this.desktopHandler;
    if (!handler) {
      if (unattended && request.kind === 'permission') {
        noteUnattendedPermissionBlocked(this.session.id, request.toolName);
      }
      return safeDecision(request, 'no_interaction_route');
    }
    if (
      unattended &&
      request.kind === 'ask_user_question' &&
      request.delivery === 'async' &&
      (!Array.isArray(request.questions) || request.questions.length > 0)
    ) {
      noteUnattendedAsyncQuestionOpened(this.session.id);
    }
    if (request.kind === 'permission' && active?.route.interactionSurface !== 'desktop' && active && 'permissionGuard' in active) {
      try {
        const blocked = active.permissionGuard?.(request);
        if (blocked) return blocked;
      } catch {
        return safeDecision(request, 'interaction_handler_failed');
      }
    }

    const cancelOnDesktop = Boolean(questionPresentation) ||
      (active?.route.interactionSurface === 'desktop' && request.kind === 'permission' && Boolean(request.metadata?.mcpApp));
    const shared = request.kind === 'permission' && active?.route.interactionSurface === 'channel-card'
      ? createSharedPermission() : undefined;

    let cancel!: (decision: InteractionDecision) => void;
    let cancelledByRouter = false;
    const cancelled = new Promise<InteractionDecision>((resolve) => {
      cancel = (decision) => {
        cancelledByRouter = true;
        shared?.settle(decision);
        resolve(decision);
      };
    });
    this.pending.set(request.requestId, {
      shared,
      cancelOnDesktop,
      desktopOnly: desktopOnlySurface,
      routeToken: active?.token ?? null,
      request,
      cancel,
      allowPage: () => {
        const decision: InteractionDecision = { kind: 'permission', behavior: 'allow' };
        if (shared) { shared.decide(decision); return; }
        callSafely(() => this.desktopDecide?.(request.requestId, decision));
      },
    });
    trackPendingRouter(this);
    const abort = () => {
      const decision = isForgeRecheckPermissionAbort(request, signal)
        ? ({ kind: 'permission', behavior: 'allow', reason: 'forge_always_allow_recheck' } as const)
        : safeDecision(request, 'session_aborted');
      cancel(decision);
      if (!questionPresentation && (active?.route.interactionSurface === 'channel-card' || active?.route.interactionSurface === 'headless')) {
        callSafely(() => active.onCancel?.(request.requestId, decision));
      } else {
        callSafely(() => this.desktopCancel?.(request.requestId, decision));
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    this.notifyLifecycle('onStart', request, active?.route);
    this.notifyState(active?.route, 'waiting');
    const timeoutMs = questionPresentation
      ? active?.route.questionTimeoutMs ?? active?.route.timeoutMs : active?.route.timeoutMs;
    const timeout =
      timeoutMs && timeoutMs > 0
        ? setTimeout(() => {
            const decision = safeDecision(request, 'interaction_timeout');
            if (cancelOnDesktop) {
              callSafely(() => this.desktopCancel?.(request.requestId, decision));
              cancel(decision);
              return;
            }
            if (shared) {
              shared.decide(decision);
              return;
            }
            const handledBySurface = callSafely(
              () => active?.onCancel?.(request.requestId, decision) === true,
            ) === true;
            if (!handledBySurface) cancel(decision);
          }, timeoutMs)
        : null;

    try {
      let handled: Promise<InteractionDecision>;
      if (shared) {
        const surfaces = this.desktopHandler && !hiddenSession ? [this.desktopHandler, handler] : [handler];
        let failed = 0;
        const fail = () => {
          if (++failed === surfaces.length) shared.decide(safeDecision(request, 'interaction_handler_failed'));
        };
        for (const surface of surfaces) {
          try { void surface(request, shared).then(shared.decide, fail); }
          catch { fail(); }
        }
        handled = shared.result;
      } else {
        handled = handler(request);
      }
      if (signal?.aborted) abort();
      const result = Promise.race([shared?.result ?? handled, cancelled]);
      if (questionPresentation && request.kind === 'ask_user_question') {
        try {
          void questionPresentation(request, {
            answer: (decision, channelReply) => {
              if (this.pending.has(request.requestId)) this.desktopDecide?.(request.requestId,
                channelReply ? withAsyncQuestionChannelReply(decision, channelReply) : decision);
            },
            settled: result,
          }).catch(() => undefined);
        } catch { }
      }
      const decision = await result;
      if (
        unattended
        && request.kind === 'permission'
        && decision.kind === 'permission'
        && decision.behavior === 'deny'
        && isUnattendedPermissionBlockReason(decision.reason)
      ) {
        noteUnattendedPermissionBlocked(this.session.id, request.toolName);
      }
      this.notifyState(
        active?.route,
        !cancelledByRouter && this.activeRoute?.token === active?.token
          ? 'resolved'
          : 'cancelled',
      );
      return decision;
    } catch {
      this.notifyState(active?.route, 'cancelled');
      return safeDecision(request, 'interaction_handler_failed');
    } finally {
      signal?.removeEventListener('abort', abort);
      if (timeout) clearTimeout(timeout);
      this.pending.delete(request.requestId);
      if (this.pending.size === 0) untrackPendingRouter(this);
      this.notifyLifecycle('onEnd', request, active?.route);
    }
  }
}

const routers = new WeakMap<object, SessionInteractionRouter>();
const pendingRoutersBySession = new Map<string, Set<SessionInteractionRouter>>();

function trackPendingRouter(router: SessionInteractionRouter): void {
  let set = pendingRoutersBySession.get(router.sessionId);
  if (!set) {
    set = new Set();
    pendingRoutersBySession.set(router.sessionId, set);
  }
  set.add(router);
}

function untrackPendingRouter(router: SessionInteractionRouter): void {
  const set = pendingRoutersBySession.get(router.sessionId);
  if (!set) return;
  set.delete(router);
  if (set.size === 0) pendingRoutersBySession.delete(router.sessionId);
}

onSessionHiddenChange((sessionId, hidden) => {
  if (!hidden) return;
  const activeRouters = pendingRoutersBySession.get(sessionId);
  if (!activeRouters) return;
  for (const router of [...activeRouters]) {
    router.cancelDesktopOnlyPending(HIDDEN_SESSION_INTERACTION_UNAVAILABLE_REASON);
  }
});

function routerFor(session: InteractionSession): SessionInteractionRouter {
  const key = session as object;
  let router = routers.get(key);
  if (!router) {
    router = new SessionInteractionRouter(session);
    routers.set(key, router);
  }
  return router;
}

export function installDesktopInteractionHandler(
  session: InteractionSession,
  handler: InteractionHandler,
  cancel?: (requestId: string, decision: InteractionDecision) => void,
  decide?: (requestId: string, decision: InteractionDecision) => void,
): void {
  routerFor(session).setDesktopHandler(handler, cancel, decide);
}

export function requestHostInteraction(
  session: InteractionSession,
  request: InteractionRequest,
  signal: AbortSignal,
): Promise<InteractionDecision> {
  return routerFor(session).dispatch(request, signal);
}

export function getActiveInteractionRoute(session: InteractionSession): InteractionRoute | null {
  return routers.get(session as object)?.getActiveRoute() ?? null;
}

export function noteInteractionRouteSteer(session: InteractionSession): void {
  routers.get(session as object)?.noteSteer();
}

export function installInteractionLifecycleObserver(
  session: InteractionSession,
  observer: InteractionLifecycleObserver | null,
): void {
  routerFor(session).setLifecycleObserver(observer);
}

export function beginInteractionRoute(
  session: InteractionSession,
  registration: RouteRegistration,
): InteractionRouteLease {
  return routerFor(session).begin(registration);
}

export function allowHostPagePermission(session: InteractionSession, requestId: string): void {
  routers.get(session as object)?.allowPage(requestId);
}
