import type { ModelGroupSelection } from '../../shared/modelGroups.js';
import { readRecordedModelGroupSelection, type ModelGroupSessionTarget } from './sessionBindings.js';

export interface RecordedModelGroupBinding {
  selection: ModelGroupSelection;
  fromRecordedSelection: true;
}

export type RecoveryModelGroupTarget = ModelGroupSessionTarget & {
  source?: string | null;
  scheduledModelBaseline?: string | null;
};

export function createRecoveryModelGroupBindingReader<Active extends { selection: ModelGroupSelection }>(ports: {
  readActive(sessionId: string, target: RecoveryModelGroupTarget): Promise<Active | null>;
  hasPendingSelection(sessionId: string): boolean;
  isAutoSwitchEnabled(selection: ModelGroupSelection): Promise<boolean>;
}) {
  return async (sessionId: string, target: RecoveryModelGroupTarget): Promise<Active | RecordedModelGroupBinding | null> => {
    const active = await ports.readActive(sessionId, target);
    if (active || ports.hasPendingSelection(sessionId)) return active;
    if (target.source === 'bot') return null;
    const selection = await readRecordedModelGroupSelection(sessionId, target);
    return selection && await ports.isAutoSwitchEnabled(selection)
      ? { selection, fromRecordedSelection: true } : null;
  };
}
