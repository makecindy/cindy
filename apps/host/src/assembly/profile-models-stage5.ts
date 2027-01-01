import type { createLocalAgentSettingsCore } from '../../../desktop/src/main/local-agent/settingsCore.js';
import { createCompanionLiveReadCore } from '../../../desktop/src/main/maker-ipc/companionLiveReadCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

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

export function createHostLocalAgentConnectionsReader(
  settings: Pick<ReturnType<typeof createLocalAgentSettingsCore>, 'localAgentConnections'>,
  lease?: ProfileModelsAdmissionLease,
) {
  return () => admitted(lease, check => settings.localAgentConnections(check));
}

export function createHostCompanionLiveReader<View extends object>(
  ports: Parameters<typeof createCompanionLiveReadCore<View>>[0],
  lease?: ProfileModelsAdmissionLease,
) {
  const read = createCompanionLiveReadCore(ports);
  return (input: unknown) => admitted(lease, check => read(input, check));
}
