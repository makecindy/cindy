import { realpathSync } from 'node:fs';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { BotCreationDraft } from '../../../desktop/src/shared/botCreation.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import {
  createHostBotCreationDraftGenerator,
  type HostBotCreationDraftPorts,
} from '../agent/wave4/botCreationDraftCore.js';
import {
  createCompanionProfileOnHost,
  type HostDraftCreateAuthority,
} from '../ipc-bindings/companion-profile.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { createHostBotCreationAvatarGenerator } from '../agent/wave4/botCreationAvatarCore.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export interface BotCreationDraftAssemblyPort {
  capture(): (HostBotCreationDraftPorts & {
    assertCurrent(): void;
    generateAvatar?: ReturnType<typeof createHostBotCreationAvatarGenerator>;
  }) | null;
}

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly botCreationDraft: BotCreationDraftAssemblyPort;
  }
}

function captureNativeDocumentScope(ctx: HostAssemblyContext, request: HostIpcHandlerContext) {
  if (isDeviceLinkInvoke()) {
    throwIpcError('PERMISSION_DENIED', 'Companion draft operation is local only');
  }
  const documentId = request.callerDocument;
  const nativeHostInstance = request.nativeHostInstance;
  const assertCallerAuthorized = request.assertCallerAuthorized;
  if (
    request.caller !== 'local' ||
    typeof documentId !== 'string' ||
    !documentId.trim() ||
    typeof nativeHostInstance !== 'string' ||
    !nativeHostInstance.trim() ||
    typeof assertCallerAuthorized !== 'function'
  ) {
    throwIpcError('PERMISSION_DENIED', 'Authenticated native window required');
  }
  const docSignal = getHostDocumentLifetime(request);
  request.signal.throwIfAborted();
  assertCallerAuthorized();
  assertHostTaskOwner(ctx.localDbAdmission, request.owner);
  const dbSnapshot = getCurrentDbClientSnapshot();
  if (!dbSnapshot || dbSnapshot.userId !== request.owner.dataOwnerId) {
    throwIpcError('PRECONDITION_FAILED', 'Companion database unavailable');
  }
  const lease: typeof ctx.admission & { assertDeliveryCurrent?(): void } = ctx.admission;
  const admit = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
  const owner = activeOwnerScopeKey();
  const ownerRoot = ownerScopedUserDataPath();
  const profilePath = realpathSync.native(ctx.profileDir);
  const assertDelivery = () => {
    if (isDeviceLinkInvoke()) {
      throwIpcError('PERMISSION_DENIED', 'Companion draft operation is local only');
    }
    request.signal.throwIfAborted();
    assertCallerAuthorized();
    if (getHostDocumentLifetime(request) !== docSignal || docSignal.aborted) {
      throwIpcError('PERMISSION_DENIED', 'Original native window document expired');
    }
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
    dbSnapshot,
    owner,
    ownerRoot,
    documentId,
    documentSignal: docSignal,
    nativeHostInstance,
    assertDelivery,
    assertWritable,
  };
}

function captureDraftRequest(ctx: HostAssemblyContext, request: HostIpcHandlerContext) {
  const nativeScope = captureNativeDocumentScope(ctx, request);
  const runtime = ctx.botCreationDraft.capture();
  if (!runtime) {
    throwIpcError('PRECONDITION_FAILED', 'Companion draft runtime unavailable');
  }
  const assertDelivery = () => {
    nativeScope.assertDelivery();
    runtime.assertCurrent();
  };
  const assertWritable = () => {
    nativeScope.assertWritable();
    runtime.assertCurrent();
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
      client: nativeScope.dbSnapshot.client,
      owner: nativeScope.owner,
      ownerGeneration: request.owner.ownerGeneration,
      clientEpoch: nativeScope.dbSnapshot.clientEpoch,
      ownerRoot: nativeScope.ownerRoot,
      documentId: nativeScope.documentId,
      documentSignal: nativeScope.documentSignal,
      nativeHostInstance: nativeScope.nativeHostInstance,
      signal: AbortSignal.any([request.signal, nativeScope.documentSignal]),
      assertWritable,
      assertDelivery,
    },
  };
}

export const botCreationDraftFamily = {
  family: 'bot-creation-draft',
  ports: { botCreationDraft: 'lazy' },
  replyChannels: ['local-db:bots:create:v2', 'local-db:bots:generate-avatar', 'local-db:bots:generate-draft'],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  resultFields: {
    'local-db:bots:generate-avatar': {
      result: { avatarImageBase64: 'required' } satisfies ResultFields<{ avatarImageBase64: string }>,
    },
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
        const windowLocale = request.uiLocale;
        const generate = createHostBotCreationDraftGenerator(
          windowLocale ? { ...captured.runtime, resolveLocale: () => windowLocale } : captured.runtime);
        return generate(raw, captured.scope);
      },
      async 'local-db:bots:generate-avatar'([token], request) {
        const captured = captureDraftRequest(ctx, request);
        const generate = captured.runtime.generateAvatar;
        if (!generate) {
          throwIpcError('UNSUPPORTED_CAPABILITY', 'AI companion portraits are not available in this Host');
        }
        try {
          return await generate(token, captured.scope);
        } catch (error) {
          if (isIpcError(error)) throw error;
          throwIpcError('INTERNAL', '头像生成失败，可以继续使用当前头像');
        }
      },
      async 'local-db:bots:create:v2'([raw], request) {
        const nativeScope = captureNativeDocumentScope(ctx, request);
        const draftAuthority: HostDraftCreateAuthority = {
          documentId: nativeScope.documentId,
          documentSignal: nativeScope.documentSignal,
          nativeHostInstance: nativeScope.nativeHostInstance,
          assertDelivery: nativeScope.assertDelivery,
          assertWritable: nativeScope.assertWritable,
        };
        return createCompanionProfileOnHost(ctx.profileDir, ctx.companionProfile, raw, request, draftAuthority);
      },
    };
  },
} satisfies HostFamilyAssembly;
