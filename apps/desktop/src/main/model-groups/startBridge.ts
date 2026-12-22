import type { ModelGroupResolveRequest, ModelGroupResolveResult } from '../../shared/modelGroups.js';
import type { ModelGroupSessionStart } from './sessionStart.js';

export interface ModelGroupStartBridge {
  resolve(request: ModelGroupResolveRequest): Promise<ModelGroupResolveResult>;
  commit?(decisionId: string): void;
  refresh?(): Promise<void>;
  prepare: ModelGroupSessionStart['prepare'];
  retrySharedAcp: ModelGroupSessionStart['retrySharedAcp'];
  retryNext?: ModelGroupSessionStart['retryNext'];
  isBound?: ModelGroupSessionStart['isBound'];
  discard: ModelGroupSessionStart['discard'];
  attach: ModelGroupSessionStart['attach'];
  dispatched: ModelGroupSessionStart['dispatched'];
}

let activeBridge: ModelGroupStartBridge | null = null;

export function registerModelGroupStartBridge(bridge: ModelGroupStartBridge | null): void {
  activeBridge = bridge;
}

export function getModelGroupStartBridge(): ModelGroupStartBridge | null {
  return activeBridge;
}
