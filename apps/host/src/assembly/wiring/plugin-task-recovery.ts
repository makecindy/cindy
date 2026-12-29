import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { capturePluginTaskWriter } from '../../agent/m7/pluginTaskRetirementCore.js';
import type { Wave4PluginInteractionServices } from './wave4-plugin-interaction.js';

export type PluginTaskRecoveryServices = Pick<Wave4PluginInteractionServices,
  'admission' | 'plugins' | 'targetedConfirmations' | 'taskWriteAdmission'>;

type Recovery = NonNullable<PluginTaskRecoveryServices['plugins']>['recoverTaskWriteAccess'];

function unavailable(): never {
  return throwIpcError('PERMISSION_DENIED', 'Original plugin task writer unavailable');
}

export function wirePluginTaskRecovery(s: PluginTaskRecoveryServices) {
  const recoverTaskWriteAccess: Recovery = async (channel, args, request) => {
    if (request.caller !== 'local' || !request.nativeHostInstance || !request.callerDocument ||
        !request.registerReplyCheck || getDeviceLinkInvokeContext()) unavailable();
    const runtime = s.plugins;
    const broker = s.targetedConfirmations;
    const lease = s.admission;
    const admission = s.taskWriteAdmission;
    if (!runtime?.current() || !broker?.assertEndorsed || !lease || admission.isOwnerBoundaryPending()) unavailable();
    const check = capturePluginTaskWriter(lease, () => admission.readOwnerStamp());
    if (!check) unavailable();
    request.registerReplyCheck(() => {
      check();
      return s.plugins === runtime && runtime.current() && s.admission === lease &&
        s.targetedConfirmations === broker && !admission.isOwnerBoundaryPending();
    });
    return runtime.recoverTaskWriteAccess(channel, args, request);
  };
  return { recoverTaskWriteAccess };
}
