import type { LoginDocument } from '../../../../desktop/src/main/cloud-settings-client/cloudLoginDocumentCore.js';
import type { CloudLoginWindowSource } from '../../../../desktop/src/main/host-window-adapters/m8CloudLoginWindow.js';
import type { CloudLoginAction } from '../../../../desktop/src/shared/cloudInstanceLogin.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';

export function createCloudLoginSessions(ports: {
  profileDir: string;
  admission(): (DomainAdmissionLease & { assertDeliveryCurrent(): void }) | null;
  ownerKey(): string | null;
  ownerGeneration(): number;
  boundaryPending(): boolean;
  holdGeneration(): number;
  assertWritable(): void;
  window(): CloudLoginWindowSource | undefined;
}) {
  return function forDocument(document: LoginDocument) {
    type Actions = ReturnType<CloudLoginWindowSource['forDocument']>;
    async function invoke<T>(run: (actions: Actions) => T, write = true): Promise<Awaited<T>> {
      document.assertCurrent();
      const source = ports.window(), owner = ports.ownerKey(), generation = ports.ownerGeneration();
      const lease = ports.admission(), hold = ports.holdGeneration();
      if (!lease) throw new Error('HOST_ADMISSION_UNAVAILABLE');
      const delivery = captureDomainAdmission(ports.profileDir, { profile: lease.profile, assertCurrent: lease.assertDeliveryCurrent });
      const current = () => {
        delivery();
        document.assertCurrent();
        if (!owner || ports.boundaryPending() || ports.ownerKey() !== owner || ports.ownerGeneration() !== generation
          || ports.admission() !== lease || ports.window() !== source) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      };
      const writable = () => {
        current();
        lease.assertCurrent();
        ports.assertWritable();
        if (ports.holdGeneration() !== hold) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      };
      if (!source) throw new Error('CLOUD_SETTINGS_NOT_READY');
      if (write) writable(); else current();
      const result = await run(source.forDocument(document, { assertCurrent: current, assertWritable: writable }));
      current();
      return result;
    }
    return {
      open: (device: string) => invoke(a => a.open(device)),
      ready: () => invoke(a => a.ready()),
      close: (epoch: number) => invoke(a => a.close(epoch)),
      start: (epoch: number) => invoke(a => a.start(epoch)),
      end: (epoch: number, handle: string) => invoke(a => a.end(epoch, handle)),
      dispatch: (epoch: number, handle: string, action: CloudLoginAction) => invoke(a => a.dispatch(epoch, handle, action)),
      poll: (epoch: number, handle: string) => invoke(a => a.poll(epoch, handle), false),
    };
  };
}
