import { realpathSync } from 'node:fs';
import type { LoginDocument } from '../../../../desktop/src/main/cloud-settings-client/cloudLoginDocumentCore.js';
import type { CloudClientIdentity } from '../../../../desktop/src/main/cloud-settings-client/transport.js';
import type { SshLocalDocument, SshPhysicalDirectory } from '../../../../desktop/src/main/remote-ssh/sshConnectedPathCore.js';
import { cloudInstanceTargetSchema } from '../../../../desktop/src/shared/cloudInstanceControl.js';
import { cloudLoginDispatchSchema, cloudLoginHandleSchema } from '../../../../desktop/src/shared/cloudInstanceLogin.js';
import { CLOUD_LOGIN_WINDOW } from '../../../../desktop/src/shared/cloudLoginWindow.js';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { assembleSshDirectoryOperations } from '../../assembly/ssh-directory-operations-stage5.js';
import type { createCredentialStore } from '../../credentials/store.mjs';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureLocalWindow, createLocalPreferencesOwner, type LocalPreferencesPorts, type LocalWindowAuthority } from '../m7/localPreferencesOwner.js';
import { createTaskRecoveryOwner, type TaskRecoveryOwnerPorts } from '../m7/taskRecoveryOwner.js';
import { createCloudLoginSessions } from '../m8/cloudLoginSessions.js';
import { cloudSettingsSessionChannels, createCloudSettingsSessionOwner, type CloudSettingsDocument } from '../presweep/cloudSettingsSessionOwner.js';

type SshOperationPorts = Parameters<typeof assembleSshDirectoryOperations>[0];
type CloudLoginPorts = Parameters<typeof createCloudLoginSessions>[0];
type CloudSettingsPorts = Parameters<typeof createCloudSettingsSessionOwner>[0];
type CredentialStore = Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'read' | 'write' | 'remove'>;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };

export interface SshDeviceAuthority {
  readonly accessTarget: ReturnType<SshOperationPorts['accessTarget']>;
  readonly accessController: ReturnType<SshOperationPorts['accessController']>;
}

export interface Wave4SshPorts extends Omit<SshOperationPorts, 'authorizedDirectory' | 'selectedRoot' | 'accessTarget' | 'accessController'> {
  authorizedDirectory(window: object, id: string, path: string): boolean;
  selectedRoot(window: object, id: string): SshPhysicalDirectory | null;
  device(): SshDeviceAuthority | null;
}

export interface Wave4CloudLoginPorts extends Omit<CloudLoginPorts, 'profileDir' | 'admission'> {
  document(window: object): LoginDocument | null;
}

export type Wave4CloudSettingsPorts = Omit<CloudSettingsPorts, 'profileDir' | 'lease'>;

export interface OwnerCredentialSource {
  readonly store: CredentialStore;
  readonly ownerId: string;
  readonly databaseEpoch: number;
}

export interface Wave4CredentialsSshPorts {
  window: Omit<LocalWindowAuthority, 'admission'> & { admission(): Lease | null };
  preferences?: Pick<LocalPreferencesPorts, 'settings'>;
  tasks?: Pick<TaskRecoveryOwnerPorts, 'runtime' | 'confirm'>;
  ssh?: Wave4SshPorts;
  cloudLogin?: Wave4CloudLoginPorts;
  cloudSettings?: Wave4CloudSettingsPorts;
  credentials?: { source(): OwnerCredentialSource | null };
}

export const WAVE4_CREDENTIALS_CHANNELS = Object.freeze([
  'analytics:legal-terms-accept', 'local-agent:developer-connection', 'maker:lsp-mode:set',
  'maker:get-plugin-write-access-recovery', 'maker:retry-plugin-write-access',
] as const);

export const WAVE4_SSH_CHANNELS = Object.freeze([
  'maker:remote-ssh:add', 'maker:remote-ssh:update', 'maker:remote-ssh:remove',
  'maker:remote-ssh:stat-remote-path', 'maker:remote-ssh:list-remote-dir', 'maker:remote-ssh:mkdir-p-remote',
  'ssh-access:request', 'ssh-device-hosts:request', 'git-context:get-for-ssh-draft', 'worktree:generate-name',
] as const);

export const WAVE4_CLOUD_WINDOW_CHANNELS = Object.freeze([
  CLOUD_LOGIN_WINDOW.open, CLOUD_LOGIN_WINDOW.ready, CLOUD_LOGIN_WINDOW.close, CLOUD_LOGIN_WINDOW.start,
  CLOUD_LOGIN_WINDOW.end, CLOUD_LOGIN_WINDOW.dispatch, CLOUD_LOGIN_WINDOW.poll,
  ...cloudSettingsSessionChannels,
] as const);

type Channel = typeof WAVE4_CREDENTIALS_CHANNELS[number] | typeof WAVE4_SSH_CHANNELS[number] | typeof WAVE4_CLOUD_WINDOW_CHANNELS[number];
export type Wave4BridgeHandler = (args: readonly unknown[], ctx: HostIpcHandlerContext) => Promise<unknown>;

function unavailable(): never {
  throw createIpcError('UNSUPPORTED_CAPABILITY', 'The original executor is unavailable');
}

function changed(): never {
  throw createIpcError('PRECONDITION_FAILED', 'The original window or account changed');
}

function invalid(): never {
  throw createIpcError('INVALID_PARAMS', 'Invalid request');
}

interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

function parse<T>(schema: Schema<T>, value: unknown): T {
  const result = schema.safeParse(value);
  return result.success ? result.data : invalid();
}

function epoch(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
  const { generation, ...rest } = input as Record<string, unknown>;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) invalid();
  return { generation, rest };
}

function bare(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) invalid();
}

function pathArgs(raw: unknown) {
  const value = raw as { id?: unknown; path?: unknown } | null;
  if (!value || typeof value !== 'object' || typeof value.id !== 'string' || typeof value.path !== 'string') invalid();
  return { id: value.id, path: value.path };
}

export function createWave4CredentialsSshBridge(ports: Wave4CredentialsSshPorts) {
  const { window } = ports;
  const deliveryViews = new WeakMap<Lease, DomainAdmissionLease>();
  function deliveryAdmission() {
    const lease = window.admission();
    if (!lease?.assertDeliveryCurrent) return lease;
    let view = deliveryViews.get(lease);
    if (!view) {
      view = Object.freeze({ profile: lease.profile, assertCurrent: () => lease.assertDeliveryCurrent!() });
      deliveryViews.set(lease, view);
    }
    return view;
  }
  function assertWritable() {
    (window.admission() ?? unavailable()).assertCurrent();
    window.assertWritable();
  }
  function leafPorts<T extends object>(extra: T): LocalWindowAuthority & T {
    return Object.defineProperties({
      ...extra,
      admission: deliveryAdmission,
      owner: () => window.owner(),
      profileHoldGeneration: () => window.profileHoldGeneration(),
      assertWritable,
      localWindow: (ctx: HostIpcHandlerContext) => window.localWindow(ctx),
    }, { profileDir: { get: () => window.profileDir, enumerable: true } }) as LocalWindowAuthority & T;
  }
  const authority = leafPorts({});
  const preferences = ports.preferences && createLocalPreferencesOwner(leafPorts({ settings: ports.preferences.settings }));
  const tasks = ports.tasks && createTaskRecoveryOwner(leafPorts({ runtime: ports.tasks.runtime, confirm: ports.tasks.confirm }));
  const deliveryLease = () => {
    const lease = window.admission();
    return lease?.assertDeliveryCurrent ? lease as Lease & { assertDeliveryCurrent(): void } : null;
  };
  const login = ports.cloudLogin && createCloudLoginSessions({ ...ports.cloudLogin, profileDir: window.profileDir, admission: deliveryLease });

  function originalWindow(ctx: HostIpcHandlerContext) {
    const scope = captureLocalWindow(authority, ctx);
    const live = window.localWindow(ctx);
    if (!live || live.document !== scope.document) changed();
    return { scope, retired: live.signal, assertOriginal: () => live.assertCurrent() };
  }

  function sshScope(ctx: HostIpcHandlerContext) {
    const ssh = ports.ssh ?? unavailable();
    const lease = deliveryAdmission() ?? unavailable();
    const { scope } = originalWindow(ctx);
    const device = ssh.device();
    const same = () => device !== null && ssh.device() === device;
    const directory: SshOperationPorts['directory'] = {
      ...ssh.directory,
      captureWriteAdmission() {
        const base = ssh.directory.captureWriteAdmission();
        const hold = window.profileHoldGeneration();
        return () => {
          base();
          assertWritable();
          if (window.profileHoldGeneration() !== hold) changed();
        };
      },
    };
    const capture = assembleSshDirectoryOperations({
      ...ssh,
      directory,
      authorizedDirectory: (_document, id, path) => ssh.authorizedDirectory(scope.document, id, path),
      selectedRoot: (_document, id) => ssh.selectedRoot(scope.document, id),
      accessTarget: () => same() ? device!.accessTarget : null,
      accessController: () => same() ? device!.accessController : null,
    }, lease);
    const document: SshLocalDocument = {
      source: 'local',
      current() {
        try { scope.assertDelivery(); return true; } catch { return false; }
      },
    };
    return { api: capture(document, scope.signal), authority: device };
  }

  type SshApi = ReturnType<typeof sshScope>['api'];
  function ssh(run: (api: SshApi, input: unknown) => Promise<unknown>, authority?: keyof SshDeviceAuthority): Wave4BridgeHandler {
    return async (args, ctx) => {
      const scope = sshScope(ctx);
      if (authority && !scope.authority?.[authority]) unavailable();
      return run(scope.api, args[0]);
    };
  }

  type LoginActions = ReturnType<NonNullable<typeof login>>;
  function cloudLogin(run: (actions: LoginActions, input: unknown) => Promise<unknown>): Wave4BridgeHandler {
    return async (args, ctx) => {
      if (!login || !ports.cloudLogin || !ports.cloudLogin.window() || !deliveryLease()) unavailable();
      const { scope } = originalWindow(ctx);
      const document = ports.cloudLogin.document(scope.document) ?? unavailable();
      const result = await run(login(document), args[0]);
      scope.assertDelivery();
      return result;
    };
  }

  let settings: { owner: ReturnType<typeof createCloudSettingsSessionOwner>; key: string; generation: number; lease: Lease } | null = null;
  const settingsDocuments = new WeakMap<object, { session: object; owner: string | null; ownerGeneration: number; document: CloudSettingsDocument }>();

  function settingsOwner() {
    const cloud = ports.cloudSettings ?? unavailable();
    const lease = window.admission();
    const identity = cloud.identity();
    if (!lease || !identity) unavailable();
    if (settings && (settings.key !== identity.key || settings.generation !== identity.generation || settings.lease !== lease)) {
      settings.owner.dispose();
      settings = null;
    }
    if (!settings) {
      const owner = createCloudSettingsSessionOwner({ ...cloud, profileDir: window.profileDir, get lease() { return window.admission(); } });
      settings = { owner, key: identity.key, generation: identity.generation, lease };
    }
    return settings;
  }

  function settingsDocument(current: NonNullable<typeof settings>, original: ReturnType<typeof originalWindow>) {
    const { scope, retired, assertOriginal } = original;
    const { dataOwnerId, ownerGeneration } = window.owner();
    const known = settingsDocuments.get(scope.document);
    if (known?.session === current && known.owner === dataOwnerId && known.ownerGeneration === ownerGeneration) return known.document;
    const profile = realpathSync.native(window.profileDir);
    const lease = current.lease;
    const document: CloudSettingsDocument = Object.freeze({
      ownerKey: current.key,
      ownerGeneration: current.generation,
      signal: retired,
      assertCurrent() {
        retired.throwIfAborted();
        assertOriginal();
        const owner = window.owner();
        if (owner.dataOwnerId !== dataOwnerId || owner.ownerGeneration !== ownerGeneration ||
            realpathSync.native(window.profileDir) !== profile || window.admission() !== lease) changed();
        (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
      },
    });
    settingsDocuments.set(scope.document, { session: current, owner: dataOwnerId, ownerGeneration, document });
    return document;
  }

  function cloudSettings(name: typeof cloudSettingsSessionChannels[number]): Wave4BridgeHandler {
    return async (args, ctx) => {
      if (!ports.cloudSettings) unavailable();
      const original = originalWindow(ctx);
      const current = settingsOwner();
      const document = settingsDocument(current, original);
      const result = await current.owner.invoke(document, name, args[0], ctx.signal);
      original.scope.assertDelivery();
      return result;
    };
  }

  function preference(channel: Parameters<NonNullable<typeof preferences>>[0]): Wave4BridgeHandler {
    return async (args, ctx) => (preferences ?? unavailable())(channel, args, ctx);
  }

  function task(channel: Parameters<NonNullable<typeof tasks>>[0]): Wave4BridgeHandler {
    return async (args, ctx) => (tasks ?? unavailable())(channel, args, ctx);
  }

  const settingsHandlers = Object.fromEntries(cloudSettingsSessionChannels.map(name => [name, cloudSettings(name)])) as
    Record<typeof cloudSettingsSessionChannels[number], Wave4BridgeHandler>;
  const handlers: Readonly<Record<Channel, Wave4BridgeHandler>> = Object.freeze({
    'analytics:legal-terms-accept': preference('analytics:legal-terms-accept'),
    'local-agent:developer-connection': preference('local-agent:developer-connection'),
    'maker:lsp-mode:set': preference('maker:lsp-mode:set'),
    'maker:get-plugin-write-access-recovery': task('maker:get-plugin-write-access-recovery'),
    'maker:retry-plugin-write-access': task('maker:retry-plugin-write-access'),
    'maker:remote-ssh:add': ssh((api, input) => api.add(input)),
    'maker:remote-ssh:update': ssh((api, input) => api.update(input)),
    'maker:remote-ssh:remove': ssh((api, input) => api.remove(input)),
    'maker:remote-ssh:stat-remote-path': ssh((api, input) => { const { id, path } = pathArgs(input); return api.pathRead('stat', id, path); }),
    'maker:remote-ssh:list-remote-dir': ssh((api, input) => { const { id, path } = pathArgs(input); return api.pathRead('list', id, path); }),
    'maker:remote-ssh:mkdir-p-remote': ssh((api, input) => { const { id, path } = pathArgs(input); return api.mkdir(id, path); }),
    'ssh-access:request': ssh((api, input) => api.access(input), 'accessTarget'),
    'ssh-device-hosts:request': ssh((api, input) => api.deviceHosts(input), 'accessController'),
    'git-context:get-for-ssh-draft': ssh((api, input) => api.draftGit(input)),
    'worktree:generate-name': ssh((api, input) => api.generateName(input)),
    [CLOUD_LOGIN_WINDOW.open]: cloudLogin((actions, input) => actions.open(parse(cloudInstanceTargetSchema, input).deviceId)),
    [CLOUD_LOGIN_WINDOW.ready]: cloudLogin(async (actions, input) => { bare(input); return actions.ready(); }),
    [CLOUD_LOGIN_WINDOW.close]: cloudLogin(async (actions, input) => {
      const { generation, rest } = epoch(input);
      bare(rest);
      return actions.close(generation);
    }),
    [CLOUD_LOGIN_WINDOW.start]: cloudLogin((actions, input) => {
      const { generation, rest } = epoch(input);
      bare(rest);
      return actions.start(generation);
    }),
    [CLOUD_LOGIN_WINDOW.end]: cloudLogin((actions, input) => {
      const { generation, rest } = epoch(input);
      return actions.end(generation, parse(cloudLoginHandleSchema, rest).handle);
    }),
    [CLOUD_LOGIN_WINDOW.dispatch]: cloudLogin((actions, input) => {
      const { generation, rest } = epoch(input);
      const { handle, action } = parse(cloudLoginDispatchSchema, rest);
      return actions.dispatch(generation, handle, action);
    }),
    [CLOUD_LOGIN_WINDOW.poll]: cloudLogin((actions, input) => {
      const { generation, rest } = epoch(input);
      return actions.poll(generation, parse(cloudLoginHandleSchema, rest).handle);
    }),
    ...settingsHandlers,
  });

  function captureOwnerCredentials(keys: { read?: readonly string[]; write?: readonly string[] }, assertCurrent: () => void) {
    const credentials = ports.credentials ?? unavailable();
    const lease = window.admission();
    const source = credentials.source();
    if (!lease || !source) unavailable();
    const admitted = captureDomainAdmission(window.profileDir, deliveryAdmission());
    const { ownerId, databaseEpoch, store } = source;
    const { dataOwnerId, ownerGeneration } = window.owner();
    if (dataOwnerId !== ownerId) changed();
    const readable = new Set([...(keys.read ?? []), ...(keys.write ?? [])]);
    const writable = new Set(keys.write ?? []);
    const current = () => {
      assertCurrent();
      admitted();
      const now = credentials.source();
      const owner = window.owner();
      if (window.admission() !== lease || now?.store !== store || now.ownerId !== ownerId || now.databaseEpoch !== databaseEpoch ||
          owner.dataOwnerId !== dataOwnerId || owner.ownerGeneration !== ownerGeneration) changed();
    };
    const commit = () => {
      current();
      assertWritable();
    };
    const allow = (set: Set<string>, key: string) => {
      if (!set.has(key)) throw createIpcError('PERMISSION_DENIED', 'Credential key not granted');
    };
    current();
    return Object.freeze({
      read(key: string) {
        allow(readable, key);
        current();
        const value = store.read(key);
        current();
        return value;
      },
      write(key: string, value: string) {
        allow(writable, key);
        commit();
        store.write(key, value, commit);
      },
      remove(key: string) {
        allow(writable, key);
        commit();
        store.remove(key, commit);
      },
    });
  }

  return {
    handlers,
    captureOwnerCredentials,
    dispose() {
      settings?.owner.dispose();
      settings = null;
    },
  };
}
