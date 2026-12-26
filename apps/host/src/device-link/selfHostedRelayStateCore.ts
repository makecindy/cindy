import fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { runRelayCommand, type RelayResult } from '../../../desktop/src/main/device-link/relayCommandExecutorCore.js';
import {
  parseRelayConfig,
  parseRelaySecrets,
  RELAY_CONFIG_DIR,
  RELAY_CONFIG_FILE,
  type RelayConfig,
} from '../../../desktop/src/main/device-link/selfHostedRelayConfigCore.js';
import {
  projectSelfHostedRelayState,
  type RelayStateAgentNetFacts,
  type RelayStateRuntimeFacts,
  type RelayStateSettingsFacts,
} from '../../../desktop/src/main/device-link/selfHostedRelayStateCore.js';
import { suggestedRelayUrls } from '../../../desktop/src/main/device-link/selfHostedRelayAddress.js';
import { SELF_HOSTED_RELAY_IPC, type SelfHostedRelayState } from '../../../desktop/src/shared/selfHostedRelay.js';
import type { RequestDocumentScope } from '../assembly/request-document.js';

export const SELF_HOSTED_RELAY_CHANGED = SELF_HOSTED_RELAY_IPC.CHANGED;

type Check = () => void;

export interface HostRelayRecord {
  read(): string;
}

export interface HostRelayCredentials {
  relayRecord(owner: string, relayId: string, assertCurrent: Check, expectedRoot: string): Promise<HostRelayRecord>;
}

export interface HostRelayRuntime {
  readonly owner: string;
  readonly generation: number;
  readonly signal: AbortSignal;
  facts(): RelayStateRuntimeFacts;
  agentNet: RelayStateAgentNetFacts;
  connectionIssue(): { kind: string } | null;
  bundledRelayVersion(): string | null;
  onChange(listener: () => void): () => void;
}

export interface HostRelayPush {
  type: 'plugin_push';
  channel: typeof SELF_HOSTED_RELAY_CHANGED;
  payload: SelfHostedRelayState;
  ownerStamp: HostIpcOwnerStamp;
}

export interface HostRelayStatePorts {
  profileDir: string;
  owner(): HostIpcOwnerStamp | null;
  ownerBoundaryPending(): boolean;
  holdGeneration(): unknown;
  isHeld(): boolean;
  remote(): boolean;
  captureDocument(ctx: HostIpcHandlerContext): RequestDocumentScope | null;
  authenticated(): boolean;
  credentials(): HostRelayCredentials | null;
  readSettings(): RelayStateSettingsFacts;
  runtime(owner: string): HostRelayRuntime | null;
  publish(event: HostRelayPush): void;
  now?(): number;
  watchFile?(file: string, onChange: () => void): () => void;
}

export interface RelayWindowSession {
  readonly document: string;
  readonly owner: HostIpcOwnerStamp;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  read(): Promise<SelfHostedRelayState>;
}

interface Lease {
  owner: HostIpcOwnerStamp;
  ownerId: string;
  hold: unknown;
  runtime: HostRelayRuntime;
  runtimeGeneration: number;
  credentials: HostRelayCredentials;
}

function sameOwner(a: HostIpcOwnerStamp | null | undefined, b: HostIpcOwnerStamp | null | undefined) {
  return !!a && !!b && !!a.dataOwnerId && a.dataOwnerId === b.dataOwnerId && a.ownerGeneration === b.ownerGeneration;
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function relayConfigFile(profileDir: string, owner: string) {
  return ownerScopedPath(profileDir, owner, RELAY_CONFIG_DIR, RELAY_CONFIG_FILE);
}

export function readHostRelayConfig(profileDir: string, owner: string): RelayConfig {
  let text: string;
  try {
    text = fs.readFileSync(relayConfigFile(profileDir, owner), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return parseRelayConfig(null);
    throw error;
  }
  try {
    return parseRelayConfig(JSON.parse(text));
  } catch {
    return parseRelayConfig(null);
  }
}

function defaultWatchFile(file: string, onChange: () => void) {
  const listener = (current: fs.Stats, previous: fs.Stats) => {
    if (current.mtimeMs !== previous.mtimeMs || current.size !== previous.size || current.ino !== previous.ino) onChange();
  };
  fs.watchFile(file, { interval: 250, persistent: false }, listener);
  return () => fs.unwatchFile(file, listener);
}

export function createHostSelfHostedRelayState(ports: HostRelayStatePorts) {
  const now = ports.now ?? Date.now;

  function captureLease(): Lease {
    if (ports.remote()) throwIpcError('PERMISSION_DENIED', 'Self-hosted relay settings are local only');
    const owner = ports.owner();
    const ownerId = owner?.dataOwnerId;
    if (!owner || !ownerId || ports.ownerBoundaryPending()) throwIpcError('OWNER_CHANGED', 'Relay settings account changed');
    if (ports.isHeld()) unavailable('Relay settings are held for Desktop');
    const hold = ports.holdGeneration();
    const runtime = ports.runtime(ownerId);
    if (!runtime || runtime.owner !== ownerId || runtime.signal.aborted) {
      unavailable('Self-hosted relay runtime is not owned by this Host');
    }
    const credentials = ports.credentials();
    if (!credentials) throwIpcError('CREDENTIAL_STORAGE_UNAVAILABLE', 'The original relay credential store is unavailable');
    return { owner: { ...owner }, ownerId, hold, runtime, runtimeGeneration: runtime.generation, credentials };
  }

  function assertLease(lease: Lease) {
    if (ports.remote()) throwIpcError('PERMISSION_DENIED', 'Self-hosted relay settings are local only');
    if (!sameOwner(ports.owner(), lease.owner) || ports.ownerBoundaryPending()) {
      throwIpcError('OWNER_CHANGED', 'Relay settings account changed');
    }
    if (ports.isHeld() || ports.holdGeneration() !== lease.hold) unavailable('Relay settings were held for Desktop');
    const runtime = ports.runtime(lease.ownerId);
    if (runtime !== lease.runtime || runtime.generation !== lease.runtimeGeneration || runtime.signal.aborted) {
      unavailable('Self-hosted relay runtime was replaced');
    }
    if (ports.credentials() !== lease.credentials) {
      throwIpcError('CREDENTIAL_STORAGE_UNAVAILABLE', 'The original relay credential store changed');
    }
  }

  async function activeRelay(lease: Lease, config: RelayConfig, check: Check) {
    const active = config.active;
    if (!active) return null;
    let plaintext: string;
    try {
      const record = await lease.credentials.relayRecord(lease.ownerId, active.relayId, check, ports.profileDir);
      check();
      plaintext = record.read();
    } catch {
      check();
      return null;
    }
    check();
    let secrets;
    try { secrets = parseRelaySecrets(plaintext); } catch { secrets = null; }
    return secrets ? { name: active.name, baseUrl: active.baseUrl, role: active.role, relayId: active.relayId } : null;
  }

  async function project(lease: Lease, check: Check): Promise<SelfHostedRelayState> {
    check();
    const config = readHostRelayConfig(ports.profileDir, lease.ownerId);
    const relay = await activeRelay(lease, config, check);
    check();
    const { runtime } = lease;
    const state = projectSelfHostedRelayState({
      config,
      relay,
      origin: relay ? config.active!.origin : null,
      connectionIssue: relay ? runtime.connectionIssue() : null,
      settings: ports.readSettings(),
      agentNet: runtime.agentNet,
      authenticated: ports.authenticated(),
      secureStorage: lease.credentials === ports.credentials(),
      bundledRelayVersion: runtime.bundledRelayVersion(),
      suggestedUrls: suggestedRelayUrls(config),
      runtime: runtime.facts(),
      now: now(),
    });
    check();
    return state;
  }

  function openWindow(ctx: HostIpcHandlerContext): RelayWindowSession {
    if (ctx.caller !== 'local' || ports.remote()) throwIpcError('PERMISSION_DENIED', 'Self-hosted relay settings are local only');
    if (!ctx.callerDocument || !ctx.assertCallerAuthorized || !ctx.registerReplyCheck) {
      unavailable('Original relay settings window required');
    }
    const document = ports.captureDocument(ctx);
    if (!document || document.registration.document !== ctx.callerDocument ||
        !sameOwner(document.registration.owner, ctx.owner)) {
      unavailable('Original relay settings window required');
    }
    const lease = captureLease();
    if (!sameOwner(lease.owner, document.registration.owner)) throwIpcError('OWNER_CHANGED', 'Relay settings account changed');
    const signal = AbortSignal.any([document.signal, lease.runtime.signal]);
    const assertCurrent = () => {
      if (signal.aborted) unavailable('Relay settings window retired');
      document.assertCurrent();
      ctx.assertCallerAuthorized!();
      assertLease(lease);
    };
    assertCurrent();
    ctx.registerReplyCheck!(() => {
      try {
        assertCurrent();
        return true;
      } catch {
        return false;
      }
    });
    return {
      document: document.registration.document,
      owner: { ...lease.owner },
      signal,
      assertCurrent,
      read: () => project(lease, assertCurrent),
    };
  }

  function invoke(ctx: HostIpcHandlerContext, raw: unknown): Promise<RelayResult> {
    let session: RelayWindowSession | undefined;
    return runRelayCommand(raw, {
      remote: () => ctx.caller !== 'local' || ports.remote(),
      capture() {
        session = openWindow(ctx);
        return session.assertCurrent;
      },
      async execute(command, check) {
        check();
        if (command.type !== 'state') unavailable('This self-hosted relay command is still served by Desktop');
        return { state: await session!.read() };
      },
      changed: () => unavailable('Self-hosted relay changes are still served by Desktop'),
    });
  }

  function startChangeFeed() {
    let disposed = false;
    let watchedOwner: string | null = null;
    let stopWatching: Array<() => void> = [];
    let runtimeWatch: { runtime: HostRelayRuntime; stop: () => void } | null = null;
    let lastDigest: string | null = null;
    let running: Promise<void> | null = null;
    let again = false;
    const watchFile = ports.watchFile ?? defaultWatchFile;

    const unwatch = () => {
      for (const stop of stopWatching) stop();
      stopWatching = [];
      runtimeWatch?.stop();
      runtimeWatch = null;
      watchedOwner = null;
    };

    const arm = () => {
      const owner = ports.owner();
      const ownerId = owner?.dataOwnerId && !ports.ownerBoundaryPending() ? owner.dataOwnerId : null;
      if (ownerId !== watchedOwner) {
        unwatch();
        lastDigest = null;
        if (ownerId) {
          watchedOwner = ownerId;
          stopWatching = [watchFile(relayConfigFile(ports.profileDir, ownerId), schedule)];
        }
      }
      const runtime = ownerId ? ports.runtime(ownerId) : null;
      if (runtimeWatch?.runtime !== runtime) {
        runtimeWatch?.stop();
        runtimeWatch = runtime ? { runtime, stop: runtime.onChange(schedule) } : null;
      }
    };

    async function emit() {
      arm();
      let lease: Lease;
      try { lease = captureLease(); } catch { lastDigest = null; return; }
      const check = () => assertLease(lease);
      let state: SelfHostedRelayState;
      try { state = await project(lease, check); } catch { return; }
      if (disposed) return;
      try { check(); } catch { return; }
      const digest = createHash('sha256').update(JSON.stringify(state)).digest('hex');
      if (digest === lastDigest) return;
      lastDigest = digest;
      ports.publish({ type: 'plugin_push', channel: SELF_HOSTED_RELAY_CHANGED, payload: state, ownerStamp: { ...lease.owner } });
    }

    function schedule(): void {
      if (disposed) return;
      if (running) { again = true; return; }
      running = (async () => {
        do {
          again = false;
          await emit();
        } while (again && !disposed);
      })().finally(() => { running = null; });
    }

    arm();
    return {
      notify: schedule,
      settled: () => running ?? Promise.resolve(),
      dispose() {
        disposed = true;
        unwatch();
      },
    };
  }

  return { openWindow, invoke, startChangeFeed };
}
