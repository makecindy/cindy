/**
 * What main.ts hands the family assembly modules (assembly/<family>.ts). A registry family whose
 * ports are all here registers by adding its module and one line in manifest.ts, without touching
 * main.ts or ipc-bindings/index.ts.
 *
 * Every port forwards to main.ts state when called. Building the context reads nothing: main.ts
 * builds it before an owner signs in and before late services exist, and a port never pins a value
 * or function captured at startup (architecture-invariants: ports are forwarding closures).
 */

import type { HostGithubAssemblyPorts } from './git-github.js';
import type { HostIpcBinding, HostIpcResultFields } from '../ipc-bindings/index.js';
import type { HostProviderCustomAssemblyPorts } from './provider-custom.js';
import type { HostImBindingAssemblyPorts } from './im-bindings.js';
import type { MakerGoalDeps } from '../ipc-bindings/maker-goal.js';
import type { RemoteSshDeps } from '../ipc-bindings/remote-ssh.js';
import type { HostAuxiliaryModelsAssemblyPorts } from './maker-auxiliary-models.js';
import type { HostClaudeOAuthAssemblyPorts } from './maker-provider-auth.js';

export interface HostAssemblyEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

/**
 * Boundaries for families moving here:
 * - `ownerId()` and `assertWritable()` report the moment they are called. After A→B→A the owner is A
 *   again, and after a full hold cycle a write is admitted again, so neither proves that a request
 *   accepted earlier is still valid. An async write keeps the admission it captured per call, as the
 *   main.ts write admission does with the owner stamp, the boundary check and the hold generation.
 * - `publish` reaches the Host event stream only. A family whose handler today also broadcasts to
 *   windows with the owner stamp (e.g. model favorites) keeps both deliveries when it moves.
 */
export interface HostAssemblyContext {
  /** The profile directory this Host serves; fixed for the process. */
  readonly profileDir: string;
  readonly github: HostGithubAssemblyPorts;
  /** The Host Goal runtime main.ts builds once; the input queue hooks share it. */
  readonly goal: MakerGoalDeps['goal'];
  /** Absent only in a test that serves no IM binding read; the family then answers "not ready". */
  readonly imBindings: HostImBindingAssemblyPorts | undefined;
  readonly remoteSsh: RemoteSshDeps;
  readonly canPublishSkillhub: () => boolean;
  /** The signed-in owner at call time; null before sign-in. */
  readonly ownerId: () => string | null;
  /** Refuses a write while the desktop holds the profile (main.ts assertHostIpcWritable). */
  readonly assertWritable: () => void;
  /** Publishes on the Host event stream (main.ts eventHub). */
  readonly publish: (event: HostAssemblyEvent) => void;
  /** The custom provider family's ports (assembly/provider-custom.ts). */
  readonly providerCustom: HostProviderCustomAssemblyPorts;
  /** The auxiliary-model settings and health handlers (assembly/maker-auxiliary-models.ts). */
  readonly auxiliaryModels: HostAuxiliaryModelsAssemblyPorts;
  /** The Claude subscription sign-in ports (assembly/maker-provider-auth.ts). */
  readonly claudeOAuth: HostClaudeOAuthAssemblyPorts;
}

/** The main.ts state the context forwards to. */
export interface HostAssemblySources {
  readonly profileDir: string;
  readonly github: HostGithubAssemblyPorts;
  readonly goal: MakerGoalDeps['goal'];
  readonly imBindings?: HostImBindingAssemblyPorts;
  readonly remoteSsh?: RemoteSshDeps;
  readonly canPublishSkillhub?: () => boolean;
  readonly runtime: { readonly owner: string | null };
  readonly eventHub: { publish(event: HostAssemblyEvent): unknown };
  readonly assertWritable: () => void;
  readonly providerCustom: HostProviderCustomAssemblyPorts;
  readonly auxiliaryModels: HostAuxiliaryModelsAssemblyPorts;
  readonly claudeOAuth: HostClaudeOAuthAssemblyPorts;
}

export function createHostAssemblyContext(sources: HostAssemblySources): HostAssemblyContext {
  return {
    profileDir: sources.profileDir,
    github: sources.github,
    goal: sources.goal,
    imBindings: sources.imBindings,
    remoteSsh: { getSshRuntime: () => sources.remoteSsh?.getSshRuntime() ?? null },
    canPublishSkillhub: () => sources.canPublishSkillhub?.() ?? false,
    ownerId: () => sources.runtime.owner ?? null,
    assertWritable: () => sources.assertWritable(),
    publish: (event) => {
      sources.eventHub.publish(event);
    },
    // Family port groups: read from the sources when a family binds, not while the context is built.
    get providerCustom() {
      return sources.providerCustom;
    },
    get auxiliaryModels() {
      return sources.auxiliaryModels;
    },
    get claudeOAuth() {
      return sources.claudeOAuth;
    },
  };
}

/**
 * The channels of one family whose reply is checked again right before it is written, registered
 * in assembly/manifest.ts. A channel claimed twice, or outside its family, is a startup error.
 */
export interface HostReplyScopeClaim {
  readonly family: string;
  /** Never empty: a scope without channels would be dropped silently. */
  readonly replyChannels: readonly [string, ...string[]];
  /** Captured when the call is admitted; build it with captureReplyIdentity (assembly/reply-scope.ts). */
  readonly replyScope: (ctx: HostAssemblyContext, channel: string) => () => boolean;
}

/** A family declares both the scope and its channels, or neither (no reply check of its own). */
type HostFamilyReplyScope =
  | Omit<HostReplyScopeClaim, 'family'>
  | { readonly replyChannels?: undefined; readonly replyScope?: undefined };

/**
 * One registry family served from the manifest; it may claim the reply scope of its channels and
 * the Host push channels only the current owner's native client may read.
 */
export type HostFamilyAssembly = HostFamilyReplyScope & {
  readonly family: string;
  /**
   * `plugin_push` channels whose events carry this owner's private state: the event stream hides
   * them from web clients and from a native client of another owner (server.mjs
   * requiresNativeOwnerEvent). Composed by createHostNativeOwnerEvents; a channel claimed by two
   * families is a startup error. Never empty when present.
   */
  readonly nativeOwnerPushChannels?: readonly [string, ...string[]];
  readonly resultFields: HostIpcResultFields;
  readonly bind: (ctx: HostAssemblyContext) => Record<string, HostIpcBinding>;
};
