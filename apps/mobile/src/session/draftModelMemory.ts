import { createModelMemoryStore } from './modelMemoryStore';

export type { MobileModelMemoryAccessors } from './modelMemoryStore';

export const __STORAGE_KEY = 'xdtm:draftModelMemory:v1';

const store = createModelMemoryStore(__STORAGE_KEY, { forgetOnAccountSwitch: true });

export const useDraftModelMemoryVersion = store.useVersion;
export const hydrateDraftModelMemory = store.hydrate;
export const draftModelMemoryFor = store.forDevice;

export const __resetForTest = store.resetForTest;
export const __flushForTest = store.flushForTest;
export const __storageKeyFor = store.storageKeyFor;
