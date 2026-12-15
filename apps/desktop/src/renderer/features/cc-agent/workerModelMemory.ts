import type { ModelMemoryAccessors } from '@/components/new-chat/ModelSelector';
import { agentDeviceModelMemoryAccessors } from '@/state/agentDeviceModelMemory';
import {
  getProviderModelEffort, getProviderModelFast, MODEL_PRESET_SLOT_ID,
  setProviderModelChoice, setProviderModelEffort, setProviderModelFast,
  type ProviderModelMemoryEdit,
} from '@/state/providerModelMemory';

const localWorkerModelMemory = {
  getEffort: getProviderModelEffort,
  setEffort: setProviderModelEffort,
  setChoice: setProviderModelChoice,
  getFast: getProviderModelFast,
  setFast: setProviderModelFast,
};

type ModelKey = Parameters<ModelMemoryAccessors['getEffort']>;
type ModelMemoryEdit =
  | { kind: 'choice' | 'effort'; args: Parameters<ModelMemoryAccessors['setEffort']> }
  | { kind: 'fast'; args: Parameters<ModelMemoryAccessors['setFast']> }
  | { kind: 'thinking'; args: Parameters<NonNullable<ModelMemoryAccessors['setThinking']>> }
  | { kind: 'clearEffort'; args: ModelKey }
  | { kind: 'clearFast'; args: ModelKey }
  | { kind: 'clearThinking'; args: ModelKey };

export type WorkerModelMemoryEdit = { deviceId: string | null } & (
  ModelMemoryEdit | { kind: 'batch'; ops: readonly ProviderModelMemoryEdit[] }
);

function unpackModelMemoryEdit(op: ProviderModelMemoryEdit): ModelMemoryEdit {
  const key: ModelKey = [op.agent, op.providerId, op.model];
  switch (op.kind) {
    case 'set-effort': return { kind: 'effort', args: [...key, op.effort] };
    case 'set-fast': return { kind: 'fast', args: [...key, op.enabled] };
    case 'clear-effort': return { kind: 'clearEffort', args: key };
    case 'clear-fast': return { kind: 'clearFast', args: key };
  }
}

export function workerModelMemoryFor(deviceId: string | null): ModelMemoryAccessors {
  return deviceId ? agentDeviceModelMemoryAccessors(deviceId) : localWorkerModelMemory;
}

export function deferWorkerModelMemory(
  deviceId: string | null,
  readEdits: () => readonly WorkerModelMemoryEdit[],
  record: (edit: WorkerModelMemoryEdit) => void,
): ModelMemoryAccessors {
  const memory = workerModelMemoryFor(deviceId);
  const matching = (args: ModelKey) => readEdits()
    .filter(edit => edit.deviceId === deviceId)
    .flatMap<ModelMemoryEdit>(edit => edit.kind === 'batch' ? edit.ops.map(unpackModelMemoryEdit) : [edit])
    .filter(edit => args.every((value, index) => value === edit.args[index]));
  const { getThinking, supportsAgent } = memory;
  const deferred: ModelMemoryAccessors = {
    getEffort: (...args) => {
      const edit = matching(args).findLast((item): item is Extract<ModelMemoryEdit, { kind: 'effort' | 'choice' | 'clearEffort' }> =>
        item.kind === 'effort' || item.kind === 'choice' || item.kind === 'clearEffort');
      return edit ? edit.args[3] : memory.getEffort(...args);
    },
    getFast: (...args) => {
      const edit = matching(args).findLast(item => item.kind === 'fast' || item.kind === 'clearFast');
      return edit ? edit.args[3] : memory.getFast(...args);
    },
    setEffort: (...args) => record({ deviceId, kind: 'effort', args }),
    setFast: (...args) => record({ deviceId, kind: 'fast', args }),
  };
  if (memory.setChoice) deferred.setChoice = (...args) => record({ deviceId, kind: 'choice', args });
  if (getThinking) {
    deferred.getThinking = (...args) => {
      const edit = matching(args).findLast(item => item.kind === 'thinking' || item.kind === 'clearThinking');
      return edit ? edit.args[3] : getThinking(...args);
    };
  }
  if (memory.setThinking) deferred.setThinking = (...args) => record({ deviceId, kind: 'thinking', args });
  if (memory.clearThinking) deferred.clearThinking = (...args) => record({ deviceId, kind: 'clearThinking', args });
  if (memory.clearEffort) deferred.clearEffort = (...args) => record({ deviceId, kind: 'clearEffort', args });
  if (memory.clearFast) deferred.clearFast = (...args) => record({ deviceId, kind: 'clearFast', args });
  if (supportsAgent) deferred.supportsAgent = supportsAgent;
  if (memory.editMany) {
    deferred.editMany = (ops) => {
      if (ops.some(op => !op.providerId || op.providerId === MODEL_PRESET_SLOT_ID || !op.model)) return false;
      record({ deviceId, kind: 'batch', ops: ops.map(op => ({ ...op })) });
      return true;
    };
  }
  return deferred;
}

export function writeWorkerModelMemoryEdits(edits: readonly WorkerModelMemoryEdit[]): void {
  for (const edit of edits) {
    const memory = workerModelMemoryFor(edit.deviceId);
    switch (edit.kind) {
      case 'choice': memory.setChoice?.(...edit.args); break;
      case 'effort': memory.setEffort(...edit.args); break;
      case 'fast': memory.setFast(...edit.args); break;
      case 'thinking': memory.setThinking?.(...edit.args); break;
      case 'clearThinking': memory.clearThinking?.(...edit.args); break;
      case 'clearEffort': memory.clearEffort?.(...edit.args); break;
      case 'clearFast': memory.clearFast?.(...edit.args); break;
      case 'batch': memory.editMany?.(edit.ops); break;
    }
  }
}
