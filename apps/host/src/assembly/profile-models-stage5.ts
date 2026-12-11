import { answerLocalAgentConfirmation, createLocalAgentSettingsCore, type LocalAgentSettingsPorts } from '../../../desktop/src/main/local-agent/settingsCore.js';
import { createCompanionLiveReadCore } from '../../../desktop/src/main/maker-ipc/companionLiveReadCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { WindowConfirmationBridge, type WindowConfirmationTarget } from '../../../desktop/src/main/windowConfirmationBridge.js';
import type { LocalAgentConfirmation } from '../../../desktop/src/shared/localAgent.js';

export interface ProfileModelsAdmissionLease {
  run<T>(operation: (assertCurrent: () => void) => Promise<T>): Promise<T>;
}

function admitted<T>(lease: ProfileModelsAdmissionLease | undefined, operation: (assertCurrent: () => void) => Promise<T>) {
  if (!lease) throwIpcError('PRECONDITION_FAILED', 'Host admission lease required');
  return lease.run(async assertCurrent => {
    assertCurrent();
    const result = await operation(assertCurrent);
    assertCurrent();
    return result;
  });
}

type Confirmation = Omit<LocalAgentConfirmation, 'requestId'>;

export function createHostLocalAgentSettings(ports: Omit<LocalAgentSettingsPorts, 'confirm'> & {
  target(): WindowConfirmationTarget<Confirmation> | null;
}, lease?: ProfileModelsAdmissionLease) {
  const bridge = new WindowConfirmationBridge<Confirmation>();
  const settings = createLocalAgentSettingsCore({
    ...ports,
    confirm: copy => {
      const target = ports.target();
      return target ? bridge.request(target, copy) : Promise.resolve(false);
    },
  });
  return {
    connections: () => admitted(lease, check => settings.localAgentConnections(check)),
    revoke: (id?: unknown) => admitted(lease, check => settings.revokeLocalAgentConnections(id, check)),
    setVisible: (id: unknown, enabled: unknown) => admitted(lease, check => settings.setLocalAgentCreateVisibleSessions(id, enabled, check)),
    answer: (sender: number, id: unknown, confirmed: unknown) =>
      answerLocalAgentConfirmation(id, confirmed, ports.boundaryPending, (key, value) => bridge.resolve(sender, key, value)),
    disconnect: (sender: number) => bridge.cancelRequester(sender),
    close: () => bridge.cancelAll(),
  };
}

export function createHostCompanionLiveReader<View extends object>(
  ports: Parameters<typeof createCompanionLiveReadCore<View>>[0],
  lease?: ProfileModelsAdmissionLease,
) {
  const read = createCompanionLiveReadCore(ports);
  return (input: unknown) => admitted(lease, check => read(input, check));
}
