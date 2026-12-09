import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import {
  createChatEmbeddingControl, createChatEmbeddingSettingsStore, projectChatEmbeddingWire, type ChatEmbeddingDefaultContext,
} from '../../../desktop/src/main/maker-host/chatEmbeddingSettingsCore.js';
import {
  CHAT_EMBEDDING_CHANGED, CHAT_EMBEDDING_GET, CHAT_EMBEDDING_RESET, CHAT_EMBEDDING_SET, MAKER_CHAT_EMBEDDING_RESULT_FIELDS, makerChatEmbeddingIpcBindings, type HostChatEmbeddingWire,
} from '../ipc-bindings/maker-chat-embedding.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export interface HostChatEmbeddingSources {
  readonly userDataDir: () => string;
  readonly context: () => ChatEmbeddingDefaultContext;
  readonly logPersistError: (message: string, error: unknown) => void;
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly chatEmbedding: HostChatEmbeddingSources; }
}

export function createHostChatEmbeddingControl(sources: HostChatEmbeddingSources) {
  return createChatEmbeddingControl({
    store: createChatEmbeddingSettingsStore({
      userDataDir: () => sources.userDataDir(),
      hasExclusiveSharedLegacyUserDataAccess: () => false,
    }),
    context: () => sources.context(),
    available: () => false,
    owner: getActiveDataOwnerPushStamp,
    boundaryPending: isAppSessionBoundaryPending,
    reconcile: async () => undefined,
    logPersistError: (message, error) => sources.logPersistError(message, error),
  }, (state, available): HostChatEmbeddingWire => ({
    ...projectChatEmbeddingWire(state, available),
    configuredEnabled: state.value.enabled,
    available,
  }));
}

export const makerChatEmbeddingAssembly = {
  ports: { chatEmbedding: 'eager' },
  family: 'maker-chat-embedding',
  resultFields: MAKER_CHAT_EMBEDDING_RESULT_FIELDS,
  nativeOwnerPushChannels: [CHAT_EMBEDDING_CHANGED],
  replyChannels: [CHAT_EMBEDDING_GET, CHAT_EMBEDDING_RESET, CHAT_EMBEDDING_SET],
  replyScope: () => captureReplyIdentity(),
  bind: ctx => makerChatEmbeddingIpcBindings({
    control: createHostChatEmbeddingControl(ctx.chatEmbedding),
    admission: ctx.localDbAdmission,
    changed: owner => ctx.publish({
      type: 'plugin_push', channel: CHAT_EMBEDDING_CHANGED, payload: null,
      ownerStamp: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration },
    }),
  }),
} satisfies HostFamilyAssembly;
