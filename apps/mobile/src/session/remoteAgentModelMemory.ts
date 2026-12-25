import { createModelMemoryStore } from './modelMemoryStore';

export const __STORAGE_KEY = 'xdtm:remoteAgentModelMemory:v1';

const store = createModelMemoryStore(__STORAGE_KEY);

export const useRemoteAgentModelMemoryVersion = store.useVersion;
export const hydrateRemoteAgentModelMemory = store.hydrate;
export const remoteAgentModelMemoryFor = store.forDevice;

export const __resetForTest = store.resetForTest;
export const __flushForTest = store.flushForTest;
export const __storageKeyFor = store.storageKeyFor;
