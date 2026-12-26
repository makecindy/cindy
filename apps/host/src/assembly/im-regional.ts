import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  createImRegionalRuntime,
  type ImRegionalRuntime,
  type ImRegionalRuntimePorts,
  type RegionalOffer,
} from '../agent/wave4/imRegionalRuntimeCore.js';

export type ImRegionalAssemblyOffer = RegionalOffer & { close?(): void };

export interface ImRegionalAssemblyPorts {
  instance: ImRegionalRuntimePorts['instance'];
  admission: ImRegionalRuntimePorts['admission'];
  realm: ImRegionalRuntimePorts['realm'];
  holdGeneration: ImRegionalRuntimePorts['holdGeneration'];
  assertWritable: ImRegionalRuntimePorts['assertWritable'];
  register: ImRegionalRuntimePorts['register'];
  offer(): ImRegionalAssemblyOffer | undefined;
  warn(message: string): void;
}

export interface ImRegionalStartupInput {
  credentials: ImRegionalRuntimePorts['credentials'];
  current(): boolean;
  captureDocument: ImRegionalRuntimePorts['captureDocument'];
  sendToDocument: ImRegionalRuntimePorts['sendToDocument'];
  canSendToDocument?: ImRegionalRuntimePorts['canSendToDocument'];
  offer?: ImRegionalAssemblyOffer;
}

export type ImRegionalAssembly = ReturnType<typeof createImRegionalAssembly>;

export function createImRegionalAssembly(ports: ImRegionalAssemblyPorts) {
  let active: NonNullable<ImRegionalRuntime> | undefined;

  async function close(): Promise<void> {
    const original = active;
    if (!original) return;
    await original.close();
    if (active === original) active = undefined;
  }

  return {
    start(input: ImRegionalStartupInput): void {
      if (active) throwIpcError('PRECONDITION_FAILED', 'Regional IM still active');
      const offer = input.offer ?? ports.offer();
      let offerClosed = false;
      const closeOffer = () => {
        if (offerClosed) return;
        offerClosed = true;
        offer?.close?.();
      };
      try {
        const center = createImRegionalRuntime({
          credentials: input.credentials,
          instance: ports.instance,
          admission: ports.admission,
          realm: ports.realm,
          current: input.current,
          holdGeneration: ports.holdGeneration,
          assertWritable: ports.assertWritable,
          captureDocument: input.captureDocument,
          sendToDocument: input.sendToDocument,
          canSendToDocument: input.canSendToDocument,
          register: ports.register,
        }, offer);
        if (!center) {
          closeOffer();
          return;
        }
        let inFlightClose: Promise<void> | undefined;
        let runtimeRef: NonNullable<ImRegionalRuntime> | undefined;
        runtimeRef = {
          ...center,
          close() {
            if (inFlightClose) return inFlightClose;
            let settled = false;
            const closing = (async () => {
              try {
                let hasOfferError = false;
                let offerError: unknown;
                try {
                  closeOffer();
                } catch (error) {
                  hasOfferError = true;
                  offerError = error;
                }
                try {
                  await center.close();
                } catch (centerError) {
                  if (hasOfferError) {
                    throw new AggregateError([offerError, centerError], 'Regional IM close failed');
                  }
                  throw centerError;
                }
                if (active === runtimeRef) active = undefined;
                if (hasOfferError) throw offerError;
              } finally {
                settled = true;
                inFlightClose = undefined;
              }
            })();
            if (!settled) inFlightClose = closing;
            return closing;
          },
        };
        active = runtimeRef;
      } catch (error) {
        closeOffer();
        throw error;
      }
    },
    pauseOnHold(): void {
      void active?.pause().catch(() => ports.warn('Regional IM drain pending'));
    },
    async mayReleaseHold(): Promise<boolean> {
      if (!active) return true;
      try {
        await active.pause();
        return true;
      } catch {
        return false;
      }
    },
    resumeAfterHold(): void {
      if (!active) return;
      try {
        const result: unknown = active.resume();
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(result).catch(() => ports.warn('Regional IM resume skipped'));
        }
      } catch {
        ports.warn('Regional IM resume skipped');
      }
    },
    retireInBackground(): void {
      void close().catch(() => ports.warn('Regional IM retirement pending'));
    },
    close,
    capture() {
      return active?.capture() ?? throwIpcError('PRECONDITION_FAILED', 'Regional IM unavailable');
    },
    async whenTeammatesReady() {
      if (!active) throwIpcError('PRECONDITION_FAILED', 'Regional IM unavailable');
      return active.whenTeammatesReady();
    },
    endpoint() {
      return active?.endpoint;
    },
  };
}
