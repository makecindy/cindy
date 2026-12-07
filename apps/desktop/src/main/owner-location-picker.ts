import {
  findHostIpcEntry, isOwnerLocationChooser, OWNER_LOCATION_CHOOSERS, type HostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from './utils/ipcValidate.js';

/** Only the native picker can supply the argument to the Host write. */
export async function runOwnerLocationPicker(
  channel: string, args: readonly unknown[],
  ports: {
    check(): void;
    pick(): Promise<string | null>;
    invoke(entry: HostIpcEntry, args: readonly unknown[]): Promise<unknown>;
  },
) {
  if (!isOwnerLocationChooser(channel) || args.length) throwIpcError('INVALID_PARAMS', 'Expected a directory picker request');
  ports.check();
  const selected = await ports.pick();
  ports.check();
  return selected === null
    ? ports.invoke(findHostIpcEntry(OWNER_LOCATION_CHOOSERS[channel])!, [])
    : ports.invoke(findHostIpcEntry(channel)!, [selected]);
}
