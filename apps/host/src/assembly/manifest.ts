/**
 * Registry families assembled from their own module (assembly/<family>.ts), one line each, sorted
 * by family name. ipc-bindings/index.ts merges them with the families still wired inline in
 * main.ts; every family of HOST_IPC_FAMILIES is in exactly one of the two (ipc-route.test.mjs).
 */

import type { HostIpcBinding, HostIpcResultFields } from '../ipc-bindings/index.js';
import { gitGithubFamily } from './git-github.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { imBindingsAssembly } from './im-bindings.js';
import { providerCustomFamily } from './provider-custom.js';

export const HOST_FAMILY_ASSEMBLY: readonly HostFamilyAssembly[] = [gitGithubFamily, imBindingsAssembly, providerCustomFamily];

/** Adds each manifest family's bindings to `into`; a family already there is a startup error. */
export function assembleHostFamilies(
  manifest: readonly HostFamilyAssembly[],
  ctx: HostAssemblyContext,
  into: Record<string, Record<string, HostIpcBinding>> = {},
): Record<string, Record<string, HostIpcBinding>> {
  for (const entry of manifest) {
    if (Object.prototype.hasOwnProperty.call(into, entry.family)) {
      throw new Error(`Host IPC family ${entry.family} is wired twice (again in the assembly manifest)`);
    }
    into[entry.family] = entry.bind(ctx);
  }
  return into;
}

export function assembledResultFields(manifest: readonly HostFamilyAssembly[]): HostIpcResultFields {
  return Object.assign({}, ...manifest.map((entry) => entry.resultFields));
}
