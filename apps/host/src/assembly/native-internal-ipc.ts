import { HOST_IPC_NATIVE_INTERNAL_ENTRIES, HOST_IPC_ROUTE_ENTRIES } from '@cindy/maker-shared/host-ipc-native-internal';
import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';

type BindingTable = Record<string, HostIpcBinding>;

const nativeInternal = Symbol('host-native-internal-bindings');
const internalChannels = new Set(HOST_IPC_NATIVE_INTERNAL_ENTRIES.map(entry => entry.channel));

export function attachNativeInternalBindings(bindings: BindingTable, manifest: readonly HostFamilyAssembly[],
  ctx: HostAssemblyContext): BindingTable {
  const internal: BindingTable = {};
  for (const family of manifest) {
    for (const [channel, binding] of Object.entries(family.nativeInternal?.(ctx) ?? {})) {
      if (!internalChannels.has(channel)) {
        throw new Error(`Host IPC family ${family.family} binds ${channel}, which is not a native internal entry`);
      }
      if (Object.hasOwn(internal, channel) || Object.hasOwn(bindings, channel)) {
        throw new Error(`Host IPC channel ${channel} is bound twice`);
      }
      internal[channel] = binding;
    }
  }
  if (Object.keys(internal).length) Object.defineProperty(bindings, nativeInternal, { value: Object.freeze(internal) });
  return bindings;
}

export function nativeInternalRoute(deps: { entries?: readonly HostIpcEntry[]; bindings: BindingTable }): {
  entries?: readonly HostIpcEntry[];
  bindings: BindingTable;
} {
  const internal = (deps.bindings as BindingTable & { [nativeInternal]?: Readonly<BindingTable> })[nativeInternal];
  if (!internal || deps.entries) return { entries: deps.entries, bindings: { ...deps.bindings } };
  return { entries: HOST_IPC_ROUTE_ENTRIES, bindings: { ...deps.bindings, ...internal } };
}
