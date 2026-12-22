import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { dismissSessionAlerts } from '../../../desktop/src/main/localDb/sessionAlertActions.js';
import { requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { RECENT_WORKDIRS_CHANGED_CHANNEL } from '../agent/session-move.js';
import { createHostTouchUserSend } from '../agent/touch-user-send.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import type { HostAssemblyEvent, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly waitForSessionError: (sid: string, cid: string) => Promise<void>; }
}

const dismiss = 'local-db:sessions:dismiss-pending-alerts';
const touch = 'local-db:sessions:touchUserSend';

export const sessionActionMessagePublisher = (ownerStamp: HostIpcHandlerContext['owner'], current: () => boolean, send: (event: HostAssemblyEvent) => void) =>
  (message: { id: string; sessionId: string }) => {
    if (current()) send({ type: 'message_created', sessionId: message.sessionId, messageId: message.id, message, ownerStamp, sessionAction: true });
  };

export const sessionActionsFamily = {
  family: 'session-actions',
  ports: { waitForSessionError: 'lazy' },
  replyChannels: [dismiss, touch],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  resultFields: { [dismiss]: { result: { dismissed: 'required', processed: 'required', failed: 'required' } } },
  bind(ctx) {
    function capture(request: HostIpcHandlerContext) {
      if (!request.callerDocument) throwIpcError('PERMISSION_DENIED', 'An active caller document is required');
      const admission = ctx.localDbAdmission;
      const assertAdmission = captureHostTaskWriteAdmission(admission, request);
      const snapshot = getCurrentDbClientSnapshot();
      if (!snapshot || snapshot.userId !== request.owner.dataOwnerId) throw new HostIpcOwnerScopeChangedError();
      const current = () => !admission.isOwnerBoundaryPending() && snapshot === getCurrentDbClientSnapshot()
        && matchesHostIpcOwnerStamp(request.owner, admission.readOwnerStamp());
      const assertCommit = () => {
        assertAdmission();
        if (!current()) throw new HostIpcOwnerScopeChangedError();
      };
      assertCommit();
      request.registerReplyCheck?.(current);
      const publish = (event: HostAssemblyEvent) => {
        if (current()) ctx.publish({ ...event, ...(event.type !== 'plugin_push' && { sessionAction: true }), ownerStamp: request.owner });
      };
      return { snapshot, assertCommit, publish, publishMessage: sessionActionMessagePublisher(request.owner, current, ctx.publish) };
    }
    return {
      async [dismiss]([ids], request) {
        const scope = capture(request);
        return dismissSessionAlerts(ids, { client: scope.snapshot.client, assertCommit: scope.assertCommit,
          waitForError: ctx.waitForSessionError,
          publishMessage: scope.publishMessage,
          publishTiming: (sessionId, patch) => scope.publish({ type: 'session_changed', sessionId, patch }),
        });
      },
      async [touch]([id, at], request) {
        const scope = capture(request);
        const apply = createHostTouchUserSend({ getOwner: () => scope.snapshot,
          publish: event => scope.publish({ ...event, type: 'session_changed' }),
          broadcastRecentWorkdirsChanged: path => scope.publish({ type: 'plugin_push', channel: RECENT_WORKDIRS_CHANGED_CHANNEL, payload: { path } }),
        });
        await apply(requireString(id, 'sessionId'), typeof at === 'number' ? at : undefined, scope.assertCommit);
      },
    };
  },
} satisfies HostFamilyAssembly;
