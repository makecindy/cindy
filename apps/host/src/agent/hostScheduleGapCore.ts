import type { CreateScheduleInput, Schedule } from '@cindy/maker-scheduler';
import { formatScheduleUnsupportedMessage } from '@cindy/maker-shared/schedule-errors';
import { hostRefusesScriptCapabilities } from './hostScriptCapabilitiesCore.js';

const LABELS = {
  'agent-location': 'logic.errors.scheduleRemoteAgentLocationUnsupported',
  'bound-model-selection': 'logic.errors.scheduleBoundModelSelectionUnsupported',
  'plugin-engine': 'logic.errors.schedulePluginEngineUnsupported',
  'script-capability': 'logic.errors.scheduleScriptCapabilityUnsupported',
  'plugin-account': 'logic.errors.schedulePluginAccountUnsupported',
  'legacy-routine': 'logic.errors.scheduleLegacyRoutineUnsupported',
} as const;

export type HostScheduleGap = keyof typeof LABELS;

export type HostScheduleShape = Pick<CreateScheduleInput, 'agentDeviceId' | 'modelAgentDeviceId' | 'agentKind'
  | 'modelAgentKind' | 'targetSessionId' | 'persistentSession' | 'scriptConfig' | 'primaryHostKey'> & Pick<Schedule, 'source'>;

export function hostScheduleGap(
  schedule: HostScheduleShape, supports: { agentLocation: boolean; primaryHost: boolean },
): HostScheduleGap | undefined {
  const personal = (schedule.source ?? 'user') === 'user';
  if (schedule.source === 'bot') return 'legacy-routine';
  if ((schedule.agentDeviceId || schedule.modelAgentDeviceId) && !(supports.agentLocation && personal)) return 'agent-location';
  if (schedule.agentKind === 'acp' || schedule.modelAgentKind === 'acp') return 'plugin-engine';
  if ((schedule.targetSessionId || schedule.persistentSession) && schedule.modelAgentKind) return 'bound-model-selection';
  if (hostRefusesScriptCapabilities(schedule.scriptConfig?.capabilities)) return 'script-capability';
  if (schedule.primaryHostKey && !(supports.primaryHost && personal)) return 'plugin-account';
}

export function hostScheduleGapText(gap: HostScheduleGap, translate: (key: string) => string): string {
  return translate(LABELS[gap]);
}

export function hostScheduleGapMessage(gap: HostScheduleGap, translate: (key: string) => string): string {
  return formatScheduleUnsupportedMessage(gap, hostScheduleGapText(gap, translate));
}
