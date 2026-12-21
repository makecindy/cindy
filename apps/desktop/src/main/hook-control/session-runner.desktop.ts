import { ensureImWorktreeReady } from '../worktree/restore.js';
import { getResolvedMainLocale, t } from '../i18n.desktop.js';
import { ingestMedia, supportedMime } from '../cindy-media/ingest.js';
import { resolveSafe as resolveCindyMediaUrl } from '../cindy-media/blobStore.desktop.js';
import { materializeTaskImageTextResult } from '../cindy-media/taskImageDelivery.js';
import {
  readImRemoteAutomaticDefaults, readImRemotePermissionModes, readImRemoteProviderRoute,
} from '../im/remoteProviderRoute.js';
import { emitSessionCreated } from '../localDb/ipc/sessionCreatedBroadcast.js';
import { createMessage } from '../localDb/ipc/messages.js';
import {
  setSessionImChannelInDb, setSessionProviderIdInDb, setSessionSourceInDb, setWorktreePathInDb, touchUserSendInDb,
} from '../localDb/ipc/sessions.js';
import { desktopSessionStorage } from '../maker-host/session-storage.js';
import { prepareBotSessionForImSend, updateImQueuedWorkingDir } from '../maker-ipc/register.js';
import { beginHeadlessGhostSetupTurn } from '../mcp-integrations/ghostSetupInteractionSurface.js';
import { worktreeStore, WorktreeManager } from '../worktree/index.js';
import {
  createMakerHookSessionRunner, resolveSharedImProjectConfig as resolveProjectConfig,
  type HookSessionRunnerPorts,
} from './session-runner.js';

const desktopPorts = {
  ensureImWorktreeReady,
  updateQueuedWorkingDir: (id, directory) => updateImQueuedWorkingDir(id, directory),
  prepareBotSessionForImSend: (...args) => prepareBotSessionForImSend(...args),
  createDraft: (...args) => desktopSessionStorage.create(...args),
  createMessage: (...args) => createMessage(...args),
  emitSessionCreated: (...args) => emitSessionCreated(...args),
  touchUserSendInDb: (...args) => touchUserSendInDb(...args),
  setSessionProviderIdInDb: (...args) => setSessionProviderIdInDb(...args),
  setSessionSourceInDb: (...args) => setSessionSourceInDb(...args),
  setSessionImChannelInDb: (...args) => setSessionImChannelInDb(...args),
  setWorktreePathInDb: (...args) => setWorktreePathInDb(...args),
  getWorktree: (...args) => worktreeStore.get(...args),
  removeWorktree: (...args) => WorktreeManager.removeWorktreeForSession(...args),
  beginHeadlessGhostSetupTurn: (...args) => beginHeadlessGhostSetupTurn(...args),
  readImRemoteAutomaticDefaults: (...args) => readImRemoteAutomaticDefaults(...args),
  readImRemotePermissionModes: (...args) => readImRemotePermissionModes(...args),
  readImRemoteProviderRoute: (...args) => readImRemoteProviderRoute(...args),
  resolveCindyMediaUrl: (...args) => resolveCindyMediaUrl(...args),
  ingestMedia: (...args) => ingestMedia(...args),
  isCindyMediaMime: (...args) => supportedMime(...args),
  materializeTaskImageTextResult: (...args) => materializeTaskImageTextResult(...args),
  locale: () => getResolvedMainLocale(),
  translate: key => t(key, getResolvedMainLocale()),
} satisfies Omit<HookSessionRunnerPorts, 'attachmentRoot'>;

export { sharedImProjectFingerprint, sharedImProjectDefaultsFingerprint } from './session-runner.js';

export function createDesktopHookSessionRunner(deps: {
  log: { info(msg: string): void; warn(msg: string): void };
  attachmentRoot(): string;
}) {
  return createMakerHookSessionRunner({ ...desktopPorts, ...deps });
}

export function resolveSharedImProjectConfig(...args: Parameters<typeof resolveProjectConfig> extends
  [unknown, ...infer Args] ? Args : never) {
  return resolveProjectConfig(desktopPorts, ...args);
}
