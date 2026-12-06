/**
 * What main.ts hands the family assembly modules (assembly/<family>.ts). A registry family whose
 * ports are all here registers by adding its module and one line in manifest.ts, without touching
 * main.ts or ipc-bindings/index.ts.
 *
 * Every port forwards to main.ts state when called. Building the context reads nothing: main.ts
 * builds it before an owner signs in and before late services exist, and a port never pins a value
 * or function captured at startup (architecture-invariants: ports are forwarding closures).
 */

import type { HostIpcBinding, HostIpcResultFields } from '../ipc-bindings/index.js';

export interface HostAssemblyEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface HostAssemblyContext {
  /** The profile directory this Host serves; fixed for the process. */
  readonly profileDir: string;
  /** The signed-in owner at call time; null before sign-in. */
  readonly ownerId: () => string | null;
  /** Refuses a write while the desktop holds the profile (main.ts assertHostIpcWritable). */
  readonly assertWritable: () => void;
  /** Publishes on the Host event stream (main.ts eventHub). */
  readonly publish: (event: HostAssemblyEvent) => void;
}

/** The main.ts state the context forwards to. */
export interface HostAssemblySources {
  readonly profileDir: string;
  readonly runtime: { readonly owner: string | null };
  readonly eventHub: { publish(event: HostAssemblyEvent): unknown };
  readonly assertWritable: () => void;
}

export function createHostAssemblyContext(sources: HostAssemblySources): HostAssemblyContext {
  return {
    profileDir: sources.profileDir,
    ownerId: () => sources.runtime.owner ?? null,
    assertWritable: () => sources.assertWritable(),
    publish: (event) => {
      sources.eventHub.publish(event);
    },
  };
}

/** One registry family served from the manifest. */
export interface HostFamilyAssembly {
  readonly family: string;
  readonly resultFields: HostIpcResultFields;
  readonly bind: (ctx: HostAssemblyContext) => Record<string, HostIpcBinding>;
}
