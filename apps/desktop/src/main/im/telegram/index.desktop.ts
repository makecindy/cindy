import { wireTelegramOrchestrator as wire, type WireTelegramOrchestratorOptions } from './index.js';
import { registerTelegramSessionAuthIpc } from './sessionAuth.js';
import { describeCompanionForAmbientJudge, getAmbientReplyJudge } from '../shared/ambientReplyJudgeRuntime.js';

type DesktopOptions = Pick<WireTelegramOrchestratorOptions, 'instanceKey' | 'companionBotId'> & {
  sessionAuthIpc?: boolean;
};

export function wireTelegramOrchestrator(
  telegram: Parameters<typeof wire>[0],
  config: Parameters<typeof wire>[1],
  options: DesktopOptions = {},
) {
  return wire(telegram, config, {
    instanceKey: options.instanceKey,
    companionBotId: options.companionBotId,
    registerSessionAuth: options.sessionAuthIpc === false ? undefined : registerTelegramSessionAuthIpc,
    ambientReplyJudge: getAmbientReplyJudge(),
    describeSelfForAmbientJudge: () => {
      const id = typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId;
      return id ? describeCompanionForAmbientJudge(id)() : Promise.resolve({ name: '', description: '' });
    },
  });
}
