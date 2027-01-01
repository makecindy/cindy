import { createGhostCardTaskAutoArchive, type GhostCardTaskAutoArchiveState } from '@cindy/maker-shared/ghost-card-task-archive';

export type { GhostCardTaskAutoArchiveState };

const store = createGhostCardTaskAutoArchive();

export const requestGhostCardTaskArchive = store.requestArchive;
export const onGhostCardTaskArchiveRequest = store.onArchiveRequest;
export const onGhostCardTaskAutoArchiveChange = store.onChange;
export const enableGhostCardTaskAutoArchive = store.enable;
export const setGhostCardTaskAutoArchiveArmed = store.setArmed;
export const getGhostCardTaskAutoArchiveState = store.getState;
export const isGhostCardTaskAutoArchivePending = store.isPending;
export const cancelGhostCardTaskAutoArchive = store.cancel;
export const resetGhostCardTaskAutoArchiveAfterRestore = store.resetAfterRestore;
export const cancelPendingGhostCardTaskAutoArchive = store.cancelPending;
export const noteGhostCardTaskUserMessage = store.noteUserMessage;
export const checkGhostTaskAfterLeave = store.checkAfterLeave;
