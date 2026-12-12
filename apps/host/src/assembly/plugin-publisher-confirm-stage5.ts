import { PluginPublisherConfirmBridge, type PluginPublisherConfirmRequest } from '../../../desktop/src/main/plugin-publisher/confirmBridge.js';
import type { PluginPublisherConfirmFacts } from '../../../desktop/src/main/plugin-publisher/types.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { visibilityAudienceSchema, type AuthorVisibilityAudience } from '../../../desktop/src/shared/pluginAuthor.js';
import type { PluginPublisherConfirmDecision, PublisherAudienceContext } from '../../../desktop/src/shared/pluginPublisher.js';
import { requireObject, requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface PublisherConfirmRequester {
  readonly document: object;
  readonly owner: DataOwnerPushStamp;
  readonly lease: object;
  assertCurrent(): void;
}

interface PendingRequest { readonly id: number; readonly requester: PublisherConfirmRequester }

export function createPluginPublisherConfirmStage5(ports: {
  send(document: object, request: PluginPublisherConfirmRequest): boolean;
}) {
  const bridge = new PluginPublisherConfirmBridge();
  const pending = new Map<string, PendingRequest>();
  let nextId = 0;
  const sameRequester = (a: PublisherConfirmRequester, b: PublisherConfirmRequester) =>
    a.document === b.document && a.lease === b.lease
    && a.owner.dataOwnerId === b.owner.dataOwnerId && a.owner.ownerGeneration === b.owner.ownerGeneration;
  const isCurrent = (requester: PublisherConfirmRequester) => {
    try { requester.assertCurrent(); return true; } catch { return false; }
  };

  function confirmer(requester: PublisherConfirmRequester) {
    return async (facts: PluginPublisherConfirmFacts, signal?: AbortSignal,
      audience?: PublisherAudienceContext): Promise<PluginPublisherConfirmDecision> => {
      requester.assertCurrent();
      const id = ++nextId;
      const requestIds: string[] = [];
      try {
        const decision = await bridge.request(id, facts, requester.owner, request => {
          requestIds.push(request.requestId);
          pending.set(request.requestId, { id, requester });
          return isCurrent(requester) && ports.send(requester.document, request);
        }, signal, audience);
        return isCurrent(requester) ? decision : { confirmed: false };
      } finally {
        for (const requestId of requestIds) pending.delete(requestId);
      }
    };
  }

  function resolveConfirm(caller: PublisherConfirmRequester, raw: unknown): { handled: boolean } {
    const payload = requireObject(raw);
    const requestId = requireString(payload.requestId, 'requestId');
    if (requestId.length > 128) throwIpcError('INVALID_PARAMS', 'requestId is too long');
    let visibilityAudience: AuthorVisibilityAudience | undefined;
    if (payload.visibilityAudience !== undefined) {
      const parsed = visibilityAudienceSchema.safeParse(payload.visibilityAudience);
      if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid visibility audience');
      visibilityAudience = parsed.data;
    }
    const request = pending.get(requestId);
    if (!request) return { handled: false };
    if (!isCurrent(request.requester)) {
      bridge.cancelRequester(request.id);
      return { handled: false };
    }
    if (!sameRequester(request.requester, caller) || !isCurrent(caller)) return { handled: false };
    return { handled: bridge.resolve(request.id, requestId, payload.confirmed, visibilityAudience) };
  }

  function cancelWhere(match: (requester: PublisherConfirmRequester) => boolean) {
    for (const { id, requester } of [...pending.values()]) if (match(requester)) bridge.cancelRequester(id);
  }

  return {
    confirmer,
    'plugin-publisher:resolve-confirm': resolveConfirm,
    closeDocument: (document: object) => cancelWhere(requester => requester.document === document),
    revokeStale: () => cancelWhere(requester => !isCurrent(requester)),
    cancelAll: () => bridge.cancelAll(),
  };
}
