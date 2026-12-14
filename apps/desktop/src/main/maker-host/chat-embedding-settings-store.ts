import { app } from 'electron';

import { hasExclusiveSharedLegacyUserDataAccess } from '../ownerNamespaceMigration.js';
import { createChatEmbeddingSettingsStore } from './chatEmbeddingSettingsCore.js';

export {
  inspectChatEmbeddingSettings,
  resolveChatEmbeddingDefault,
  type ChatEmbeddingDefaultContext,
  type ChatEmbeddingSettings,
} from './chatEmbeddingSettingsCore.js';

export const chatEmbeddingSettingsStore = createChatEmbeddingSettingsStore({
  userDataDir: () => app.getPath('userData'),
  hasExclusiveSharedLegacyUserDataAccess: () => hasExclusiveSharedLegacyUserDataAccess(),
});

export const {
  readChatEmbeddingSettings,
  readChatEmbeddingSettingsState,
  writeChatEmbeddingEnabled,
  resetChatEmbeddingSettings,
  inspectHostChatEmbeddingSettings,
  commitHostChatEmbeddingSettings,
} = chatEmbeddingSettingsStore;
