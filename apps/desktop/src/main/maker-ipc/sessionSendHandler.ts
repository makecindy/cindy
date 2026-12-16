import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import {
  attachMainOwnedInputBoundary,
  type MainOwnedInputBoundaryStamp,
} from './mobileClientPromptNote.js';

export interface MakerSessionSendHandlerDeps<TResult = unknown> {
  sendToAgentAccepted(
    sessionId: string,
    message: unknown,
    createOpts?: unknown,
    sendOpts?: unknown,
  ): TResult | Promise<TResult>;
  captureNewInput?: () => () => void;
  assertRemoteInputControlBoundary?(
    sessionId: string,
    opts: unknown,
  ): MainOwnedInputBoundaryStamp | void | Promise<MainOwnedInputBoundaryStamp | void>;
}

export function registerMakerSessionSendHandler<TResult>(
  registry: IpcHandlerRegistry,
  deps: MakerSessionSendHandlerDeps<TResult>,
): void {
  registry.handle(
    MAKER_INVOKE.SEND,
    async (
      _e,
      sessionId: unknown,
      message: unknown,
      createOpts?: unknown,
      sendOpts?: unknown,
    ): Promise<TResult> => {
      if (typeof sessionId !== 'string') {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      const check = deps.captureNewInput?.();
      const boundaryStamp = await deps.assertRemoteInputControlBoundary?.(sessionId, sendOpts);
      const mainOwnedBoundaryStamp =
        boundaryStamp && typeof boundaryStamp === 'object' ? boundaryStamp : undefined;
      check?.();
      return await deps.sendToAgentAccepted(
        sessionId,
        message,
        createOpts,
        attachMainOwnedInputBoundary(sendOpts, mainOwnedBoundaryStamp),
      );
    },
  );
}
