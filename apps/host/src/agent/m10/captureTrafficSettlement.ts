import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { captureBotResourceRoot } from '../../../../desktop/src/main/maker-ipc/botReadStateCore.js';
import { captureReporterKey, createTrafficHourStore, type CaptureReporter, type CaptureSample } from '../../../../desktop/src/main/device-link/linkTrafficHourStoreCore.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';

export function bindCaptureTrafficSettlement(
  profile: string,
  authenticatedReporter: () => CaptureReporter | null,
  lease: DomainAdmissionLease,
  log: { warn(message: string): void },
) {
  const admitted = captureDomainAdmission(profile, lease);
  const current = authenticatedReporter();
  if (!current || !current.owner || !current.reporter || !current.stream ||
    !['direct-link', 'agent-net-rtc', 'file-peer'].includes(current.transport) ||
    ![current.generation, current.ownerGeneration].every(n => Number.isSafeInteger(n) && n >= 0))
    throw new Error('Capture reporter unavailable');
  const identity = Object.freeze({ ...current });
  const key = captureReporterKey(identity);
  const directory = ownerScopedPath(profile, identity.owner, 'device-link', 'traffic-v1');
  const pathGuard = captureBotResourceRoot(profile);
  const checkDirectory = () => pathGuard(directory);
  checkDirectory();
  const store = createTrafficHourStore(directory, log, checkDirectory);
  const assertReporter = () => {
    const live = authenticatedReporter();
    if (!live || captureReporterKey(live) !== key) throw new Error('Capture reporter changed');
    checkDirectory();
  };
  return {
    identity,
    async report(frame: CaptureSample & { source: string }) {
      assertReporter();
      if (frame.source !== key) throw new Error('Wrong capture source');
      await store.settle(identity, frame, () => { assertReporter(); admitted(); });
      assertReporter();
    },
  };
}
