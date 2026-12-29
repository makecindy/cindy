import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ChatEmbeddingWire, createChatEmbeddingControl } from '../../../desktop/src/main/maker-host/chatEmbeddingSettingsCore.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

export const CHAT_EMBEDDING_GET = 'maker:chat-embedding:get';
export const CHAT_EMBEDDING_SET = 'maker:chat-embedding:set';
export const CHAT_EMBEDDING_RESET = 'maker:chat-embedding:reset';
export const CHAT_EMBEDDING_CHANGED = 'maker:chat-embedding:changed';

export interface MakerChatEmbeddingDeps {
  readonly control: Pick<ReturnType<typeof createChatEmbeddingControl>, 'get' | 'set' | 'reset'>;
  readonly admission: HostTaskWriteAdmissionDeps;
  readonly changed: (owner: HostIpcOwnerStamp) => void;
}

export type HostChatEmbeddingWire = ChatEmbeddingWire & { configuredEnabled: boolean; available: boolean };
const WIRE = {
  enabled: 'required', isCustomized: 'required', defaultEnabled: 'required', configuredEnabled: 'required', available: 'required',
} as const satisfies ResultFields<HostChatEmbeddingWire>;

export const MAKER_CHAT_EMBEDDING_RESULT_FIELDS = {
  [CHAT_EMBEDDING_GET]: { result: WIRE },
  [CHAT_EMBEDDING_RESET]: { result: WIRE },
  [CHAT_EMBEDDING_SET]: { result: WIRE },
} as const satisfies HostIpcResultFields;

export function makerChatEmbeddingIpcBindings(deps: MakerChatEmbeddingDeps): Record<string, HostIpcBinding> {
  let previous: Promise<unknown> = Promise.resolve();
  function write(ctx: HostIpcHandlerContext, run: (admit: () => void) => Promise<ChatEmbeddingWire>): Promise<ChatEmbeddingWire> {
    const checkWrite = captureHostTaskWriteAdmission(deps.admission, ctx);
    const admit = () => {
      checkWrite();
      ctx.assertCallerAuthorized?.();
    };
    admit();
    const result = previous.then(async () => {
      admit();
      const wire = await run(admit);
      deps.changed(ctx.owner);
      return wire;
    });
    previous = result.then(() => undefined, () => undefined);
    return result;
  }
  return {
    [CHAT_EMBEDDING_GET]: (_args, ctx) => {
      ctx.signal.throwIfAborted();
      return deps.control.get();
    },
    [CHAT_EMBEDDING_SET]: ([enabled, owner], ctx) => write(ctx, admit => deps.control.set(enabled, owner, admit)),
    [CHAT_EMBEDDING_RESET]: ([owner], ctx) => write(ctx, admit => deps.control.reset(owner, admit)),
  };
}
