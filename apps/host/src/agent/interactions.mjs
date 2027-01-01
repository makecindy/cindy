import { installDesktopInteractionHandler, requestHostInteraction, allowHostPagePermission } from '../../../desktop/src/main/maker-ipc/interactionRouter.ts';
import { createSharedPermission, guardSharedPermissionAnswer } from '../../../desktop/src/main/maker-ipc/sharedPermission.ts';
import { redactToolInputForUntrustedBoundary } from '../../../desktop/src/main/toolInputRedaction.ts';
import { sanitizeAskUserDecisionForBroadcast } from '../../../desktop/src/main/maker-ipc/askUserQuestionAttachments.ts';
import { defaultDecisionForPending } from '../../../desktop/src/main/maker-ipc/sessionEventPreparationSteps.ts';

export function createInteractionBroker(deps) {
  const pending = new Map();
  const bindings = new Map();
  const isAsyncQuestion = request => request?.kind === 'ask_user_question' && request?.delivery === 'async';

  function isCurrent(entry) {
    return pending.get(entry.request.requestId) === entry
      && bindings.get(entry.binding.sessionId) === entry.binding && entry.binding.isCurrent();
  }

  function bindSharedPermission(entry, shared) {
    entry.sharedPermission = shared;
    guardSharedPermissionAnswer(shared, entry, () => isCurrent(entry), entry.binding.isPaused);
    void shared.result.then(decision => settle(entry, decision, 'resolved'));
  }

  function finalDecision(entry, decision) {
    entry.sharedPermission?.settle(decision);
    return entry.sharedPermission?.decision ?? decision;
  }

  function settle(entry, decision, reason, replyClientId) {
    if (pending.get(entry.request.requestId) !== entry) return false;
    pending.delete(entry.request.requestId);
    const { binding, request, persistId } = entry;
    decision = finalDecision(entry, decision);
    if (binding.isCurrent()) {
      if (request.kind === 'ask_user_question' || request.kind === 'plan_review') {
        binding.history?.onInteractionResolved(binding.sessionId, persistId, request.kind, request, decision, replyClientId);
      }
      const broadcastDecision = request.kind === 'ask_user_question'
        ? sanitizeAskUserDecisionForBroadcast(decision) : decision;
      deps.hub.publish({ type: 'interaction_dismissed', sessionId: binding.sessionId,
        requestId: request.requestId, reason, decision: broadcastDecision });
    }
    entry.resolve(decision);
    if (binding.isCurrent() && !isAsyncQuestion(request)) {
      deps.onBlockingInteractionResolved?.(binding.sessionId);
    }
    return true;
  }

  function detach(sessionId, reason = 'session_closed') {
    const binding = bindings.get(sessionId);
    if (!binding) return;
    bindings.delete(sessionId);
    for (const entry of pending.values()) {
      if (entry.binding === binding) settle(entry, defaultDecisionForPending(entry.request.kind, reason), reason);
    }
  }

  const api = {
    attach(session, sessionId, options = {}) {
      if (!session || typeof session.setInteractionListener !== 'function') return;
      if (bindings.get(sessionId)?.session === session) return;
      detach(sessionId, 'session_replaced');
      const binding = { session, sessionId, history: options.history,
        isCurrent: options.isCurrent ?? (() => true), isPaused: options.isPaused ?? (() => false) };
      bindings.set(sessionId, binding);
      installDesktopInteractionHandler(session, (request, shared) => {
        if (!binding.isCurrent() || bindings.get(sessionId) !== binding) {
          return Promise.resolve(defaultDecisionForPending(request.kind, 'owner_changed'));
        }
        if (!request.requestId || pending.has(request.requestId)) {
          return Promise.resolve(defaultDecisionForPending(request.kind, 'duplicate_request_id'));
        }
        return new Promise(resolve => {
          binding.history?.flushAssistantBlock(sessionId);
          const persistId = binding.history?.onInteractionMessage(sessionId, request);
          const boundaryRequest =
            request.kind === 'permission'
              ? {
                  ...request,
                  input: redactToolInputForUntrustedBoundary(
                    request.toolName,
                    request.input,
                  ),
                }
              : request;
          const entry = { binding, request, boundaryRequest, persistId, resolve };
          pending.set(request.requestId, entry);
          deps.onPendingInteraction?.(sessionId);
          if (shared) bindSharedPermission(entry, shared);
          deps.hub.publish({ type: 'interaction_request', sessionId,
            request: { ...boundaryRequest, ...(persistId ? { persistId } : {}) } });
        });
      }, (requestId, decision) => {
        const entry = pending.get(requestId);
        if (entry?.binding === binding) settle(entry, decision, 'aborted');
      }, (requestId, decision) => {
        const entry = pending.get(requestId);
        if (entry?.binding === binding) settle(entry, decision, 'resolved');
      });
    },

    requestHost(sessionId, request, signal, options) {
      signal.throwIfAborted();
      if (!options.isCurrent()) return Promise.resolve(defaultDecisionForPending(request.kind, 'owner_changed'));
      const session = options.session ?? bindings.get(sessionId)?.session
        ?? { id: sessionId, setInteractionListener() {} };
      api.attach(session, sessionId, { isCurrent: options.isCurrent });
      return requestHostInteraction(session, request, signal);
    },

    allowHostPage(sessionId, requestId) {
      const binding = bindings.get(sessionId);
      if (binding?.isCurrent()) allowHostPagePermission(binding.session, requestId);
    },

    pendingCount() {
      let count = 0;
      for (const entry of pending.values()) if (isCurrent(entry)) count++;
      return count;
    },

    blockingPendingCount() {
      let count = 0;
      for (const entry of pending.values()) if (isCurrent(entry) && !isAsyncQuestion(entry.request)) count++;
      return count;
    },

    hasPending(sessionId) {
      for (const { binding } of pending.values()) {
        if (binding.sessionId === sessionId && binding.isCurrent()) return true;
      }
      return false;
    },

    hasPendingBlocking(sessionId) {
      for (const entry of pending.values()) {
        if (entry.binding.sessionId === sessionId && isCurrent(entry) && !isAsyncQuestion(entry.request)) return true;
      }
      return false;
    },

    pending(sessionId) {
      return [...pending.values()].filter(entry => entry.binding.sessionId === sessionId && entry.binding.isCurrent())
        .map(({ request, boundaryRequest, persistId }) => ({ requestId: request.requestId,
          request: { ...boundaryRequest, ...(persistId ? { persistId } : {}) } }));
    },
    getPending(requestId) {
      const entry = pending.get(String(requestId ?? ''));
      if (!entry || !isCurrent(entry)) return undefined;
      return { sessionId: entry.binding.sessionId, request: entry.request };
    },
    findPending(requestId) {
      const entry = pending.get(String(requestId ?? ''));
      if (!entry || !isCurrent(entry)) return undefined;
      const { request } = entry;
      return {
        sessionId: entry.binding.sessionId,
        kind: request.kind,
        ...(typeof request.toolName === 'string' ? { toolName: request.toolName } : {}),
        ...(Array.isArray(request.suggestions) ? { suggestions: structuredClone(request.suggestions) } : {}),
        ...(request.hostOwnedConfirmation === true || Boolean(request.metadata?.hostOwnedConfirmation) ? { hostOwnedConfirmation: true } : {}),
      };
    },
    takeForChannel(sessionId) {
      const entries = [];
      for (const entry of pending.values()) {
        if (entry.binding.sessionId !== sessionId || !isCurrent(entry) || entry.sharedPermission || entry.migrated) continue;
        if (isAsyncQuestion(entry.request)) continue;
        const request = entry.boundaryRequest;
        if (request.kind === 'permission') {
          const sharedPermission = createSharedPermission();
          bindSharedPermission(entry, sharedPermission);
          entries.push({ requestId: request.requestId, request, sharedPermission, resolve: sharedPermission.decide });
        } else {
          entry.migrated = true;
          entries.push({ requestId: request.requestId, request, resolve: decision => {
            if (!isCurrent(entry) || entry.deferredDecision) return;
            if (entry.binding.isPaused()) entry.deferredDecision = decision;
            else api.respond(sessionId, request.requestId, decision);
          } });
        }
      }
      return entries;
    },

    resume(sessionId) {
      for (const entry of pending.values()) {
        if (entry.binding.sessionId === sessionId && entry.deferredDecision && isCurrent(entry)
          && !entry.binding.isPaused()) settle(entry, entry.deferredDecision, 'resolved');
      }
    },

    respond(sessionId, requestId, decision, options) {
      const replyClientId = typeof options === 'string' ? options : options?.replyClientId;
      const allowPersistedAttachments = typeof options === 'object' && options?.allowPersistedAttachments === true;
      const forceAsyncSettle = typeof options === 'object' && options?.force === true;
      const entry = pending.get(String(requestId ?? ''));
      if (!entry || (sessionId && entry.binding.sessionId !== sessionId)) return false;
      if (!isCurrent(entry)) {
        settle(entry, defaultDecisionForPending(entry.request.kind, 'owner_changed'), 'owner_changed');
        return false;
      }
      const kind = entry.request.kind;
      if (!decision || typeof decision !== 'object' || Array.isArray(decision)
        || (decision.kind !== undefined && decision.kind !== kind)) return false;
      if (entry.sharedPermission) {
        if (decision.behavior !== 'allow' && decision.behavior !== 'deny') return false;
        return entry.sharedPermission.decide({ ...decision, kind });
      }
      if ((!forceAsyncSettle || !isAsyncQuestion(entry.request)) && (entry.binding.isPaused() || entry.deferredDecision)) return false;
      if (kind === 'ask_user_question') {
        if (decision.inProgress === true) return entry.request.isBlocking === false;
        if (!decision.answers || typeof decision.answers !== 'object' || Array.isArray(decision.answers)
          || Object.values(decision.answers).some(answer => typeof answer !== 'string')) return false;
        if (decision.skippedKeys !== undefined && (!Array.isArray(decision.skippedKeys)
          || decision.skippedKeys.some(key => typeof key !== 'string'))) return false;
        const {
          answeredBy: _ignoredClientResponder,
          images: _ignoredImages,
          attachments: rawAttachments,
          skippedKeys: rawSkipped,
          ...sanitized
        } = decision;
        const attachments = allowPersistedAttachments && Array.isArray(rawAttachments) ? rawAttachments : undefined;
        const skippedKeys = Array.isArray(rawSkipped)
          ? [...new Set(rawSkipped.map(key => key.trim()).filter(Boolean))]
          : undefined;
        const emptyWithoutSkips = Object.keys(sanitized.answers).length === 0 && !skippedKeys?.length && !attachments?.length;
        return settle(entry, {
          ...sanitized,
          kind,
          ...(skippedKeys?.length ? { skippedKeys } : {}),
          ...(attachments?.length ? { attachments } : {}),
          ...(emptyWithoutSkips ? { dismissed: true } : {}),
        }, 'resolved', replyClientId);
      } else if (decision.behavior !== 'allow' && decision.behavior !== 'deny') return false;
      return settle(entry, { ...decision, kind }, 'resolved', replyClientId);
    },

    reconcilePendingAsyncQuestionNotPending(sessionId, requestId) {
      const entry = pending.get(String(requestId ?? ''));
      if (!entry || entry.binding.sessionId !== sessionId
        || entry.request.kind !== 'ask_user_question' || entry.request.delivery !== 'async') return false;
      return settle(entry, { kind: 'ask_user_question', answers: {}, dismissed: true }, 'withdrawn');
    },

    dismissAsyncQuestionsForSession(sessionId, reason = 'session_cleared') {
      for (const entry of [...pending.values()]) {
        if (entry.binding.sessionId !== sessionId || !isAsyncQuestion(entry.request)) continue;
        settle(entry, defaultDecisionForPending('ask_user_question', reason), reason);
      }
    },

    clearPending(requestId, sessionId) {
      const entry = pending.get(requestId);
      if (!entry || entry.binding.sessionId !== sessionId) return null;
      pending.delete(requestId);
      return { kind: entry.request.kind, request: entry.request, persistId: entry.persistId,
        resolve: decision => entry.resolve(finalDecision(entry, decision)) };
    },

    captureSessionBinding(sessionId) {
      return bindings.get(sessionId);
    },

    captureDetach(sessionId, reason = 'session_closed') {
      const binding = bindings.get(sessionId);
      return () => {
        if (bindings.get(sessionId) !== binding) return false;
        detach(sessionId, reason);
        return true;
      };
    },

    settlePendingForBinding(binding, reason) {
      for (const entry of [...pending.values()]) {
        if (entry.binding !== binding) continue;
        if ((reason === 'session_aborted' || reason === 'turn_idle_reconcile')
          && entry.request.kind === 'ask_user_question' && entry.request.delivery === 'async') continue;
        settle(entry, defaultDecisionForPending(entry.request.kind, reason), reason);
      }
    },
    detach,
    dispose() { for (const id of bindings.keys()) detach(id); },
  };
  return api;
}
