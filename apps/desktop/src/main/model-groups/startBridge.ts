import type { ModelGroupResolveRequest, ModelGroupResolveResult, ModelGroupSelection } from '../../shared/modelGroups.js';
import type { ModelGroupSessionStart } from './sessionStart.js';

export interface InheritedModelGroupBinding {
  selection: ModelGroupSelection;
  taskEffort?: boolean;
  taskEffortLevel?: string;
}

export type ActiveModelGroupBindingReader = (
  sessionId: string,
  row: {
    source?: string | null;
    agentKind?: string | null;
    model?: string | null;
    providerId?: string | null;
    agentDeviceId?: string | null;
    scheduledModelBaseline?: string | null;
  },
) => Promise<InheritedModelGroupBinding | null>;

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
let activeBindingReader: ActiveModelGroupBindingReader | null = null;

export function registerModelGroupStartBridge(bridge: ModelGroupStartBridge | null): void {
  activeBridge = bridge;
}

export function getModelGroupStartBridge(): ModelGroupStartBridge | null {
  return activeBridge;
}

export function registerActiveModelGroupBindingReader(reader: ActiveModelGroupBindingReader | null): void {
  activeBindingReader = reader;
}

export function getActiveModelGroupBindingReader(): ActiveModelGroupBindingReader | null {
  return activeBindingReader;
}
