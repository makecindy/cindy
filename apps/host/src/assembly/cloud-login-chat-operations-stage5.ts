import { createCloudLoginDocumentCore, type CloudLoginDocumentPorts, type LoginDocument } from '../../../desktop/src/main/cloud-settings-client/cloudLoginDocumentCore.js';
import type { CloudLoginAction } from '../../../desktop/src/shared/cloudInstanceLogin.js';
import type { CompanionAvatarRequest } from '../../../desktop/src/main/companion-cloud/avatarCache.js';
import {
  ChatOperationReceipts, createChatRoomOperations, createScopedAvatarResolver,
  type ChatRoomPorts, type RoomAuthority, type ScopedAvatarPorts,
} from '../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';
import { chatErrorDiagnostic, chatGroupFailure, missingGroupCode, rateLimitDeadline } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { z } from 'zod';
import type { BotGroupGetOptions } from '@cindy/maker-shared/botGroupChat';

export interface ChatLoginAssemblyPorts {
  login: CloudLoginDocumentPorts;
  capture(document: LoginDocument): {
    authority: RoomAuthority;
    rooms: ChatRoomPorts | null;
    avatars: ScopedAvatarPorts;
  };
}

function retryAt(error: unknown) {
  const retry = (error as { retryAt?: unknown } | null)?.retryAt;
  return typeof retry === 'number' && Number.isFinite(retry) ? retry : rateLimitDeadline(error, 15_000);
}

export function createCloudLoginChatOperations(ports: ChatLoginAssemblyPorts) {
  const login = createCloudLoginDocumentCore(ports.login);
  const receipts = new ChatOperationReceipts();
  const resolveAvatar = createScopedAvatarResolver();

  function forDocument(document: LoginDocument) {
    document.assertCurrent();
    const { authority, rooms, avatars } = ports.capture(document);
    const auth: RoomAuthority = {
      principal: authority.principal,
      requestId: authority.requestId,
      receiptLifetime: authority.receiptLifetime,
      assertReadable(room) { document.assertCurrent(); authority.assertReadable(room); },
      assertWritable(room) { document.assertCurrent(); authority.assertWritable(room); },
    };
    auth.assertReadable();
    const caller = { id: document.id, revision: document.revision, assertCurrent: () => auth.assertReadable() };
    const room = rooms && createChatRoomOperations(rooms, auth, receipts);
    function result<Args extends unknown[], R extends object>(method: ((...args: Args) => Promise<R>) | undefined) {
      return async (...args: Args) => {
        auth.assertReadable();
        if (!method) return { ok: false as const, errorCode: 'HOST_NOT_READY' };
        try {
          const value = await method(...args);
          auth.assertReadable();
          return { ok: true as const, ...value };
        } catch (error) {
          auth.assertReadable();
          const deadline = retryAt(error);
          return { ok: false as const, errorCode: error instanceof z.ZodError ? 'INVALID_INPUT'
            : deadline !== undefined ? 'RATE_LIMITED' : missingGroupCode(chatErrorDiagnostic(error).code),
          ...(deadline === undefined ? {} : { retryAt: deadline }) };
        }
      };
    }
    return {
      'cloud-login-window:open': (deviceId: string) => login.open(caller, deviceId),
      'cloud-login-window:ready': () => login.ready(caller),
      'cloud-login-window:close': (generation: number) => login.close(caller, generation),
      'cloud-login-window:start': (generation: number) => login.start(caller, generation),
      'cloud-login-window:poll': (generation: number, handle: string) => login.poll(caller, generation, handle),
      'cloud-login-window:dispatch': (generation: number, handle: string, action: CloudLoginAction) => login.dispatch(caller, generation, handle, action),
      'cloud-login-window:end': (generation: number, handle: string) => login.end(caller, generation, handle),
      'maker:bot-group:get': async (id: string, options?: BotGroupGetOptions) => {
        auth.assertReadable(id);
        if (!room) return { ok: false as const, errorCode: 'HOST_NOT_READY', message: '伙伴群聊服务尚未就绪' };
        try {
          const group = await room.getGroup(id, options);
          auth.assertReadable(id);
          return { ok: true as const, group };
        } catch (error) {
          auth.assertReadable(id);
          const deadline = retryAt(error);
          return { ...chatGroupFailure(error), ...(deadline === undefined ? {} : { retryAt: deadline }) };
        }
      },
      'maker:chat-server:mask': result(room?.mask),
      'maker:chat-server:mentions': result(room?.mentions),
      'maker:chat-server:status': () => { auth.assertReadable(); return room?.status() ?? { enabled: false, connected: false }; },
      'maker:chat-server:thread': result(room?.thread),
      'maker:chat-server:react': result(room?.react),
      'maker:chat-server:listThreads': result(room?.listThreads),
      'maker:chat-server:readers': result(room?.readers),
      'maker:chat-server:reactors': result(room?.reactors),
      'maker:chat-server:reactors-page': result(room?.reactorsPage),
      'maker:chat-server:createInvite': result(room?.createInvite),
      'maker:chat-server:previewInvite': result(room?.previewInvite),
      'maker:chat-server:revokeInvite': result(room?.revokeInvite),
      'maker:chat-server:acceptInvite': result(room?.acceptInvite),
      'maker:chat-server:manage': result(room?.manage),
      'maker:chat-server:ownedBots': result(room?.ownedBots),
      'maker:companion-avatar:resolve': (input: CompanionAvatarRequest) => resolveAvatar(auth, avatars, input),
    };
  }
  return { forDocument, invalidateLogin: login.invalidate };
}
