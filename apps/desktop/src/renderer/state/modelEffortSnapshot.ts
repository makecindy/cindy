import { snapshotForSeed } from './providerModelMemory';

export function modelEffortSnapshot(): Record<string, Record<string, string>> {
  return Object.fromEntries(Object.entries(snapshotForSeed()).map(([slot, memory]) => [slot, { ...memory.effortByModel }]));
}
