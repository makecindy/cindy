import path from 'node:path';

import { dataOwnerStorageKey } from './dataOwnerPath.js';
import { getUserDataDir } from './userDataPath.js';

export interface OwnerContextFacts {
  dataOwnerId: string | null;
  generation: number;
  boundaryPending: boolean;
}

export interface OwnerContextConfig {
  read(): OwnerContextFacts;
  fallbackBaseDir(): string;
}

let config: OwnerContextConfig | null = null;

export function configureOwnerContext(next: OwnerContextConfig): void {
  config = next;
}

function requireConfig(): OwnerContextConfig {
  if (!config) {
    throw new Error('owner context is not configured; call configureOwnerContext() during startup');
  }
  return config;
}

export function ownerScopedPath(...parts: string[]): string {
  const active = requireConfig();
  const ownerId = active.read().dataOwnerId;
  if (!ownerId) return path.join(active.fallbackBaseDir(), ...parts);
  return path.join(getUserDataDir(), 'owners', dataOwnerStorageKey(ownerId), ...parts);
}

export function activeDataOwnerId(): string | null {
  return requireConfig().read().dataOwnerId;
}

export function isOwnerBoundaryPending(): boolean {
  return requireConfig().read().boundaryPending;
}

export function ownerGeneration(): number {
  return requireConfig().read().generation;
}

export function hasCommittedOwner(): boolean {
  return requireConfig().read().dataOwnerId !== null;
}
