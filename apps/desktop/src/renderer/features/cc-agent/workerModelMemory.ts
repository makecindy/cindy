import type { ModelMemoryAccessors } from '@/components/new-chat/ModelSelector';
import { agentDeviceModelMemoryAccessors } from '@/state/agentDeviceModelMemory';
import {
  getProviderModelEffort, getProviderModelFast,
  setProviderModelChoice, setProviderModelEffort, setProviderModelFast,
} from '@/state/providerModelMemory';

const localWorkerModelMemory = {
  getEffort: getProviderModelEffort,
  setEffort: setProviderModelEffort,
  setChoice: setProviderModelChoice,
  getFast: getProviderModelFast,
  setFast: setProviderModelFast,
};

export type WorkerModelMemoryEdit = { deviceId: string | null } & (
  { kind: 'choice' | 'effort'; args: Parameters<ModelMemoryAccessors['setEffort']> } |
  { kind: 'fast'; args: Parameters<ModelMemoryAccessors['setFast']> }
);

export function workerModelMemoryFor(deviceId: string | null): ModelMemoryAccessors {
  return deviceId ? agentDeviceModelMemoryAccessors(deviceId) : localWorkerModelMemory;
}

export function deferWorkerModelMemory(
  deviceId: string | null,
  readEdits: () => readonly WorkerModelMemoryEdit[],
  record: (edit: WorkerModelMemoryEdit) => void,
): ModelMemoryAccessors {
  const memory = workerModelMemoryFor(deviceId);
  const matching = (args: [WorkerModelMemoryEdit['args'][0], string, string]) =>
    readEdits().filter(edit => edit.deviceId === deviceId && args.every((value, index) => value === edit.args[index]));
  return {
    getEffort: (...args) => {
      const edit = matching(args).findLast(item => item.kind !== 'fast');
      return edit?.args[3] ?? memory.getEffort(...args);
    },
    getFast: (...args) => {
      const edit = matching(args).findLast(item => item.kind === 'fast');
      return edit?.args[3] ?? memory.getFast(...args);
    },
    setEffort: (...args) => record({ deviceId, kind: 'effort', args }),
    setChoice: (...args) => record({ deviceId, kind: 'choice', args }),
    setFast: (...args) => record({ deviceId, kind: 'fast', args }),
  };
}

export function writeWorkerModelMemoryEdits(edits: readonly WorkerModelMemoryEdit[]): void {
  for (const { deviceId, kind, args } of edits) {
    const memory = workerModelMemoryFor(deviceId);
    switch (kind) {
      case 'choice': memory.setChoice?.(...args); break;
      case 'effort': memory.setEffort(...args); break;
      case 'fast': memory.setFast(...args); break;
    }
  }
}
