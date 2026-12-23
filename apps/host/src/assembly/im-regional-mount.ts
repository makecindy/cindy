import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { RegionalInputs } from '../agent/wave4/imRegionalRuntimeCore.js';
import {
  createImRegionalAssembly,
  type ImRegionalAssemblyPorts,
  type ImRegionalStartupInput,
} from './im-regional.js';

export interface ImRegionalMountPorts extends Omit<ImRegionalAssemblyPorts, 'register'> {
  registerDirect?: ImRegionalAssemblyPorts['register'];
  subscribeOwnerStop?: (listener: () => void) => () => void;
}

export interface ImRegionalOwnerAttachment {
  readonly regional: RegionalInputs | undefined;
  close(): Promise<void>;
}

export type ImRegionalMount = ReturnType<typeof createImRegionalMount>;

export function createImRegionalMount(ports: ImRegionalMountPorts) {
  let captureRegional: ((
    owner: Parameters<ImRegionalAssemblyPorts['register']>[0],
    lease: Parameters<ImRegionalAssemblyPorts['register']>[1],
    extra: { regional?: RegionalInputs },
  ) => void) | null = null;
  let ownerToken: symbol | null = null;
  let closed = false;

  const assembly = createImRegionalAssembly({
    instance: ports.instance,
    admission: ports.admission,
    realm: ports.realm,
    holdGeneration: ports.holdGeneration,
    assertWritable: ports.assertWritable,
    offer: ports.offer,
    warn: ports.warn,
    register(owner, lease, extra) {
      if (captureRegional) {
        captureRegional(owner, lease, extra);
        return;
      }
      if (!ports.registerDirect) throwIpcError('PRECONDITION_FAILED', 'Regional IM register unavailable');
      return ports.registerDirect(owner, lease, extra);
    },
  });

  const offOwnerStop = ports.subscribeOwnerStop?.(() => {
    assembly.retireInBackground();
  });

  return {
    endpoint: () => assembly.endpoint(),
    startForProductionOwner(input: ImRegionalStartupInput): ImRegionalOwnerAttachment {
      if (closed) throwIpcError('PRECONDITION_FAILED', 'Regional IM mount closed');
      const token = Symbol('regional-owner');
      let captured: RegionalInputs | undefined;
      captureRegional = (_owner, _lease, extra) => {
        captured = extra.regional;
      };
      try {
        assembly.start(input);
        ownerToken = captured ? token : null;
      } finally {
        captureRegional = null;
      }
      return {
        regional: captured,
        async close() {
          if (ownerToken !== token) return;
          await assembly.close();
          if (ownerToken === token) ownerToken = null;
        },
      };
    },
    startDirect(input: ImRegionalStartupInput): void {
      if (closed) throwIpcError('PRECONDITION_FAILED', 'Regional IM mount closed');
      ownerToken = Symbol('regional-direct');
      assembly.start(input);
    },
    hold: {
      afterHold(): void {
        assembly.pauseOnHold();
      },
      mayRelease(): Promise<boolean> {
        return assembly.mayReleaseHold();
      },
      afterRelease(): void {
        assembly.resumeAfterHold();
      },
    },
    retireInBackground(): void {
      assembly.retireInBackground();
    },
    drainCurrent(): Promise<void> {
      return assembly.close();
    },
    whenTeammatesReady: () => assembly.whenTeammatesReady(),
    capture: () => assembly.capture(),
    async close(): Promise<void> {
      closed = true;
      ownerToken = null;
      offOwnerStop?.();
      await assembly.close();
    },
  };
}
