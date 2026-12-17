import { realpathSync } from 'node:fs';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { BotCreationDraft } from '../../../desktop/src/shared/botCreation.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import {
  createHostBotCreationDraftGenerator,
  type HostBotCreationDraftPorts,
} from '../agent/wave4/botCreationDraftCore.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export interface BotCreationDraftAssemblyPort {
  capture(): (HostBotCreationDraftPorts & { assertCurrent(): void }) | null;
}

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly botCreationDraft: BotCreationDraftAssemblyPort;
  }
}

function captureDraftRequest(ctx: HostAssemblyContext, request: HostIpcHandlerContext) {
  if (isDeviceLinkInvoke()) {
    throwIpcError('PERMISSION_DENIED', 'Companion draft generation is local only');
  }
  const docSignal = getHostDocumentLifetime(request);
  request.signal.throwIfAborted();
  assertHostTaskOwner(ctx.localDbAdmission, request.owner);
  const dbSnapshot = getCurrentDbClientSnapshot();
  if (!dbSnapshot || dbSnapshot.userId !== request.owner.dataOwnerId) {
    throwIpcError('PRECONDITION_FAILED', 'Companion database unavailable');
  }
  const runtime = ctx.botCreationDraft.capture();
  if (!runtime) {
    throwIpcError('PRECONDITION_FAILED', 'Companion draft runtime unavailable');
  }
  const lease: typeof ctx.admission & { assertDeliveryCurrent?(): void } = ctx.admission;
  const admit = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
  const owner = activeOwnerScopeKey();
  const ownerRoot = ownerScopedUserDataPath();
  const profilePath = realpathSync.native(ctx.profileDir);
  const assertDelivery = () => {
    if (isDeviceLinkInvoke()) {
      throwIpcError('PERMISSION_DENIED', 'Companion draft generation is local only');
    }
    request.signal.throwIfAborted();
    getHostDocumentLifetime(request);
    assertHostTaskOwner(ctx.localDbAdmission, request.owner);
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) {
      throwIpcError('PRECONDITION_FAILED', 'Active account changed');
    }
    if (getCurrentDbClientSnapshot() !== dbSnapshot) {
      throwIpcError('PRECONDITION_FAILED', 'Original account database unavailable');
    }
    if (lease && realpathSync.native(ctx.profileDir) !== profilePath) {
      throwIpcError('PRECONDITION_FAILED', 'Profile root changed');
    }
    runtime.assertCurrent();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  };
  const assertWritable = () => {
    assertDelivery();
    admit();
    lease.assertCurrent();
  };
  assertWritable();
  request.registerReplyCheck?.(() => {
    try {
      assertDelivery();
      return true;
    } catch {
      return false;
    }
  });
  return {
    runtime,
    scope: {
      client: dbSnapshot.client,
      owner,
      ownerGeneration: request.owner.ownerGeneration,
      clientEpoch: dbSnapshot.clientEpoch,
      ownerRoot,
      documentId: request.callerDocument,
      signal: AbortSignal.any([request.signal, docSignal]),
      assertWritable,
      assertDelivery,
    },
  };
}

export const botCreationDraftFamily = {
  family: 'bot-creation-draft',
  ports: { botCreationDraft: 'lazy' },
  replyChannels: ['local-db:bots:generate-draft'],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  resultFields: {
    'local-db:bots:generate-draft': {
      result: {
        token: 'required',
        name: 'required',
        description: 'required',
        skills: 'required',
      } satisfies ResultFields<BotCreationDraft>,
    },
  },
  bind(ctx): Record<string, HostIpcBinding> {
    return {
      async 'local-db:bots:generate-draft'([raw], request) {
        const captured = captureDraftRequest(ctx, request);
        const generate = createHostBotCreationDraftGenerator(captured.runtime);
        return generate(raw, captured.scope);
      },
    };
  },
} satisfies HostFamilyAssembly;
