import { archiveRequestSchema, executeArchiveRequest, type ArchiveCommandPorts } from '../../../desktop/src/main/commands/remoteTaskCommandsCore.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import { consumePeerBlock, writePeerBlock, type PeerSource } from '../../../desktop/src/main/device-link/filePeerIngressCore.js';
import type { createTransportIngress } from '../../../desktop/src/main/device-link/deviceTransportIngressCore.js';

interface Executor {
  assertCurrent(): void;
}

function bindExecutor<E extends Executor>(profileDir: string, lease: DomainAdmissionLease, current: () => E | null) {
  const checkLease = captureDomainAdmission(profileDir, lease);
  const original = current();
  if (!original) throw new Error('DEVICE_EXECUTOR_UNAVAILABLE');
  const check = () => {
    checkLease();
    if (current() !== original) throw new Error('DEVICE_EXECUTOR_CHANGED');
    original.assertCurrent();
  };
  check();
  return { original, check };
}

type ArchiveOwner = Executor & {
  ports: ArchiveCommandPorts;
  owner: { ownerId: string; ownerGeneration: number };
};

export function bindDeviceArchive(profileDir: string, current: () => ArchiveOwner | null, lease: DomainAdmissionLease) {
  const { original, check } = bindExecutor(profileDir, lease, current);
  return (raw: unknown) => {
    check();
    const request = archiveRequestSchema.parse(raw);
    const stamp = 'owner' in request ? request.owner : request.operation === 'protect' ? request.value : null;
    if (stamp && (stamp.ownerId !== original.owner.ownerId || stamp.ownerGeneration !== original.owner.ownerGeneration))
      throw new Error('DEVICE_EXECUTOR_CHANGED');
    return executeArchiveRequest(request, check, original.ports);
  };
}

export function bindDeviceTransfer(profileDir: string, current: () => (Executor & {
  source: PeerSource & {busy: boolean};
  consumed(eof: boolean): void | Promise<void>;
  written(): void;
  sink: NonNullable<Parameters<typeof writePeerBlock>[0]>;
}) | null, lease: DomainAdmissionLease) {
  const { original, check } = bindExecutor(profileDir, lease, current);
  const { source, sink } = original;
  return {
    read(offset: number, length: number) {
      return consumePeerBlock(source, offset, length, () => {
        check();
        if (source !== original.source) throw new Error('FILE_PEER_CLOSED');
      }, eof => original.consumed(eof), check);
    },
    async write(offset: number, data: unknown) {
      await writePeerBlock(sink, offset, data, () => {
        check();
        if (sink !== original.sink) throw new Error('FILE_PEER_CLOSED');
      });
      check();
      if (sink !== original.sink) throw new Error('FILE_PEER_CLOSED');
      original.written();
    },
  };
}

export function bindDeviceTraffic<Sender extends object>(
  profileDir: string, current: () => (Executor & {
    ingress: ReturnType<typeof createTransportIngress<Sender>>; sender: Sender;
  }) | null, lease: DomainAdmissionLease,
) {
  const { original, check } = bindExecutor(profileDir, lease, current);
  return (kind: 'agentNet' | 'deviceLink', sent: unknown, received: unknown) => {
    check();
    original.ingress.traffic(original.sender, kind, sent, received);
  };
}
