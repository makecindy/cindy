import nativeFs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isOrcaWorkerPermissionMode, resolveOrcaWorkerPermissionMode, type OrcaWorkerPermissionMode } from '../../shared/orca-worker-permission-mode.js';
import {
  ORCA_WORKER_ROLE_TASK_MAX_LENGTH, parseOrcaWorkerRoles, parseOrcaWorkerRolesMutation,
  type OrcaWorkerDefaults, type OrcaWorkerRoles, type OrcaWorkerRolesMutation, type OrcaWorkerRolePermission,
} from '@cindy/device-link';
import {
  DEFAULT_ORCA_WORKER_AGENT, DEFAULT_ORCA_WORKER_EFFORT, DEFAULT_ORCA_WORKER_MODELS, ORCA_PREDEFINED_WORKER_ROLES,
} from '@cindy/maker-shared/orca-team';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';

const reserved = new Set(['constructor', '__proto__', 'prototype']);
function invalid(): never { throw new Error('[INVALID_PARAMS] Invalid worker roles payload'); }

function validateTree(value: unknown, depth = 0): void {
  if (depth > 6) invalid();
  if (value === undefined || value === null || typeof value === 'boolean') return;
  if (typeof value === 'string' && value.length <= ORCA_WORKER_ROLE_TASK_MAX_LENGTH) return;
  if (typeof value !== 'object') invalid();
  if (Array.isArray(value)) {
    if (value.length > 32 || Reflect.ownKeys(value).length !== value.length + 1) invalid();
    for (let index = 0; index < value.length; index++) {
      const field = Object.getOwnPropertyDescriptor(value, index);
      if (!field || !('value' in field)) invalid();
      validateTree(field.value, depth + 1);
    }
    return;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.length > 16) invalid();
  for (const key of keys) {
    if (typeof key !== 'string' || reserved.has(key)) invalid();
    const field = Object.getOwnPropertyDescriptor(value, key)!;
    if (!('value' in field)) invalid();
    const item: unknown = field.value;
    if (key === 'task' && typeof item !== 'string' && item !== undefined) invalid();
    if (key === 'role' && (typeof item !== 'string' || reserved.has(item.trim()))) invalid();
    if (key === 'permission' && item !== undefined && item !== 'auto' && item !== 'bypassPermissions') invalid();
    if (key === 'fast' && item !== true && item !== false && item !== 'ultrafast') invalid();
    validateTree(item, depth + 1);
  }
}

export function checkedWorkerRoles(raw: OrcaWorkerRoles): OrcaWorkerRoles {
  validateTree(raw);
  const result = parseOrcaWorkerRoles(raw);
  if (raw.defaults !== undefined && !result.defaults) invalid();
  return result;
}

function defaultModels(agent: keyof typeof DEFAULT_ORCA_WORKER_MODELS) {
  return { model: DEFAULT_ORCA_WORKER_MODELS[agent], effort: DEFAULT_ORCA_WORKER_EFFORT, fast: false, providerId: null };
}

export function initialWorkerRoles(permission: OrcaWorkerRolePermission | null): OrcaWorkerRoles {
  return {
    roles: ORCA_PREDEFINED_WORKER_ROLES.map(role => ({ role })),
    defaults: { agent: DEFAULT_ORCA_WORKER_AGENT, permission: permission ?? 'bypassPermissions',
      agents: { codex: defaultModels('codex'), 'claude-code': defaultModels('claude-code'), pi: defaultModels('pi') } },
  };
}

export function changeWorkerRoles(current: OrcaWorkerRoles, mutation: OrcaWorkerRolesMutation): OrcaWorkerRoles {
  const roles = current.roles.filter(entry => entry.role !== mutation.role);
  if (mutation.kind === 'forget') return { ...current, roles };
  const { kind: _kind, choice, ...entry } = mutation;
  const previous = current.roles.find(item => item.role === entry.role);
  const route = entry.model || entry.modelGroup || entry.pluginEngine ? entry : previous;
  roles.unshift({ ...entry, permission: entry.permission ?? previous?.permission,
    model: route?.model, pluginEngine: route?.pluginEngine, modelGroup: route?.modelGroup, routeTaskEffort: route?.routeTaskEffort });
  const builtin: readonly string[] = ORCA_PREDEFINED_WORKER_ROLES;
  let custom = 0;
  const retained = roles.filter(item => builtin.includes(item.role) || ++custom <= 12);
  let defaults = current.defaults;
  if (defaults && choice) {
    const selected: Partial<OrcaWorkerDefaults> = {};
    if (choice.route !== undefined || choice.pluginEngine !== undefined || choice.modelGroup !== undefined) {
      selected.model = choice.route ?? undefined;
      selected.pluginEngine = choice.pluginEngine ?? undefined;
      selected.modelGroup = choice.modelGroup ?? undefined;
      selected.routeTaskEffort = choice.routeTaskEffort;
    }
    if (!choice.pluginEngine && !choice.modelGroup) {
      selected.agent = choice.agent;
      if (choice.agentModel) selected.agents = { ...defaults.agents, [choice.agent]: choice.agentModel };
    }
    defaults = { ...defaults, ...selected, permission: mutation.permission ?? defaults.permission };
  }
  return checkedWorkerRoles({ roles: retained, defaults });
}

export interface WorkerRolesStorage {
  read(check: () => void): Promise<OrcaWorkerRoles>;
  apply(operation: OrcaWorkerRolesMutation, check: () => void): Promise<OrcaWorkerRoles>;
}

export interface WorkerRolesIdentity {
  kind: 'trusted-window' | 'paired-device';
  owner: DataOwnerPushStamp;
  connection: object;
  sharedTask: boolean;
  assertCurrent(): void;
}

export function workerRolesCommands<T>(ports: {
  captureCaller(source: T): WorkerRolesIdentity | null;
  owner(): DataOwnerPushStamp;
  boundaryPending(): boolean;
  held(): boolean;
  holdGeneration(): number;
  captureWrite(): () => void;
  storage(): WorkerRolesStorage;
  mirror?(snapshot: OrcaWorkerRoles, owner: DataOwnerPushStamp): void;
}) {
  function capture(source: T) {
    const caller = ports.captureCaller(source);
    if (!caller || caller.sharedTask || (caller.kind !== 'trusted-window' && caller.kind !== 'paired-device')) {
      throw new Error('[PERMISSION_DENIED] Untrusted worker roles caller');
    }
    const { connection, kind } = caller;
    const stamp = { ...caller.owner };
    const generation = ports.holdGeneration();
    const delivery = () => {
      const live = ports.captureCaller(source);
      if (!connection || !live || live.connection !== connection || live.kind !== kind || live.sharedTask ||
          live.owner.dataOwnerId !== stamp.dataOwnerId || live.owner.ownerGeneration !== stamp.ownerGeneration) {
        throw new Error('[PERMISSION_DENIED] Worker roles caller changed');
      }
      caller.assertCurrent();
      const current = ports.owner();
      if (!stamp.dataOwnerId || current.dataOwnerId !== stamp.dataOwnerId ||
          current.ownerGeneration !== stamp.ownerGeneration || ports.boundaryPending()) {
        throw new Error('[ACCESS_REVOKED] Worker roles owner changed');
      }
    };
    const access = () => {
      delivery();
      if (ports.held() || generation !== ports.holdGeneration()) throw new Error('[ACCESS_REVOKED] Profile held');
    };
    access();
    return { delivery, access, stamp };
  }
  return {
    async get(source: T, ...args: unknown[]) {
      const { access } = capture(source);
      if (args.length) invalid();
      const result = await ports.storage().read(access);
      access();
      return checkedWorkerRoles(result);
    },
    async apply(source: T, ...args: unknown[]) {
      const { access, delivery, stamp } = capture(source);
      if (args.length !== 1) invalid();
      validateTree(args[0]);
      let operation: OrcaWorkerRolesMutation;
      try { operation = parseOrcaWorkerRolesMutation(args[0]); } catch { return invalid(); }
      const lease = ports.captureWrite();
      const check = () => { access(); lease(); };
      check();
      const result = await ports.storage().apply(operation, check);
      delivery();
      ports.mirror?.(result, stamp);
      return { ok: true as const };
    },
  };
}

type WorkerSettingsMode = OrcaWorkerPermissionMode | null;
const workerSettingsWrites = new Map<string, Promise<void>>();

function withWorkerPermission(roles: OrcaWorkerRoles, mode: WorkerSettingsMode): OrcaWorkerRoles {
  return roles.defaults ? { ...roles, defaults: { ...roles.defaults, permission: resolveOrcaWorkerPermissionMode(mode) } } : roles;
}

export function workerPermissionAfter(mode: WorkerSettingsMode, operation: OrcaWorkerRolesMutation): WorkerSettingsMode {
  return operation.kind === 'remember' && operation.choice && operation.permission ? operation.permission : mode;
}

function storedWorkerMode(raw: unknown): WorkerSettingsMode {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).permissionMode : raw;
  return isOrcaWorkerPermissionMode(value) ? value : null;
}

export function createOrcaWorkerSettings(profileDir: string, ownerDir: string) {
  const relative = path.relative(profileDir, ownerDir);
  if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')) throw new Error('Invalid Worker owner directory');
  const root = nativeFs.realpathSync.native(path.resolve(profileDir));
  const directory = path.join(root, relative);
  const file = path.join(directory, 'orca-worker-creation.json');
  const chain = [root];
  if (relative) {
    for (const segment of relative.split(path.sep)) chain.push(path.join(chain[chain.length - 1]!, segment));
  }
  const ids = new Map<string, string>();
  const inspect = (name: string) => nativeFs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
  const identity = (info: nativeFs.BigIntStats) => `${info.dev}:${info.ino}`;
  const unsafe = () => { throw new Error('Unsafe Worker preference path'); };
  function verifyDirectory(create?: () => void) {
    for (const segment of chain) {
      let info = inspect(segment);
      if (!info) {
        if (ids.has(segment)) unsafe();
        if (!create) return false;
        create();
        nativeFs.mkdirSync(segment, { mode: 0o700 });
        info = inspect(segment);
      }
      if (!info || !info.isDirectory()) throw new Error('Unsafe Worker preference directory');
      const id = identity(info);
      if (ids.has(segment) && ids.get(segment) !== id) unsafe();
      ids.set(segment, id);
    }
    return true;
  }
  verifyDirectory();
  function target() {
    const info = inspect(file);
    if (info && (!info.isFile() || info.nlink !== 1n)) unsafe();
    return info;
  }
  async function readOpened(before: nativeFs.BigIntStats): Promise<unknown> {
    const handle = await nativeFs.promises.open(file, nativeFs.constants.O_RDONLY | (nativeFs.constants.O_NOFOLLOW ?? 0) | (nativeFs.constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.size > 2_000_000n || identity(opened) !== identity(before)) unsafe();
      const text = await handle.readFile('utf8');
      try { return JSON.parse(text); } catch (error) { if (!(error instanceof SyntaxError)) throw error; return null; }
    } finally { await handle.close(); }
  }
  async function load() {
    verifyDirectory();
    const before = target();
    const raw = before ? await readOpened(before) : null;
    const object = raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined;
    const mode = storedWorkerMode(raw);
    const roles = object && Object.hasOwn(object, 'roles') ? checkedWorkerRoles({
      roles: object.roles as OrcaWorkerRoles['roles'], defaults: object.defaults as OrcaWorkerRoles['defaults'],
    }) : undefined;
    const assertTarget = () => {
      verifyDirectory();
      const now = target();
      if (now && before ? identity(now) !== identity(before) || now.ctimeNs !== before.ctimeNs : now !== before) unsafe();
    };
    return { mode, roles, before, assertTarget };
  }
  function ordered<T>(run: () => T | Promise<T>) {
    const result = (workerSettingsWrites.get(file) ?? Promise.resolve()).then(run);
    const tail = result.then(() => {}, () => {});
    workerSettingsWrites.set(file, tail);
    void tail.then(() => { if (workerSettingsWrites.get(file) === tail) workerSettingsWrites.delete(file); });
    return result;
  }
  async function save(state: Awaited<ReturnType<typeof load>>, mode: WorkerSettingsMode, roles: OrcaWorkerRoles | undefined,
    check: () => void, exclusive = false) {
    check();
    verifyDirectory(check);
    state.assertTarget();
    const temporary = path.join(directory, '.orca-worker-' + randomUUID() + '.tmp');
    const fd = nativeFs.openSync(temporary, 'wx', 0o600);
    const original = identity(nativeFs.fstatSync(fd, { bigint: true }));
    const tempMatches = () => {
      const info = inspect(temporary);
      return !!info && info.isFile() && identity(info) === original;
    };
    const assertStage = () => {
      state.assertTarget();
      if (!tempMatches() || inspect(temporary)?.nlink !== 1n) unsafe();
      check();
    };
    try {
      const data = roles ? { permissionMode: mode, ...withWorkerPermission(roles, mode) } : mode;
      const bytes = Buffer.from(JSON.stringify(data, null, 2) + '\n');
      assertStage();
      await new Promise<void>((resolve, reject) => nativeFs.writeFile(fd, bytes, error => error ? reject(error) : resolve()));
      for (let attempt = 0; ; attempt++) {
        assertStage();
        if (exclusive) { await nativeFs.promises.link(temporary, file); break; }
        try {
          nativeFs.renameSync(temporary, file);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? '';
          if (process.platform !== 'win32' || attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error;
          await delay(25 * 2 ** attempt);
        }
      }
    } finally {
      nativeFs.closeSync(fd);
      verifyDirectory();
      if (tempMatches()) nativeFs.unlinkSync(temporary);
    }
  }
  const workerRoles: WorkerRolesStorage = {
    read: check => ordered(async () => {
      check();
      const state = await load();
      return withWorkerPermission(state.roles ?? initialWorkerRoles(state.mode), state.mode);
    }),
    apply: (operation, check) => ordered(async () => {
      check();
      const state = await load();
      const result = changeWorkerRoles(withWorkerPermission(state.roles ?? initialWorkerRoles(state.mode), state.mode), operation);
      await save(state, workerPermissionAfter(state.mode, operation), result, check);
      return result;
    }),
  };
  return {
    workerRoles,
    read: () => ordered(async () => {
      verifyDirectory();
      const before = target();
      if (!before) return null;
      const raw = await readOpened(before);
      verifyDirectory();
      const after = target();
      if (!after || identity(after) !== identity(before)) unsafe();
      return storedWorkerMode(raw);
    }),
    update: (change: (mode: WorkerSettingsMode) => WorkerSettingsMode, check: () => void) => ordered(async () => {
      check();
      const state = await load();
      await save(state, change(state.mode), state.roles, check);
    }),
    reset: (check: () => void, validate?: (mode: WorkerSettingsMode) => void) => ordered(async () => {
      check();
      const state = await load();
      validate?.(state.mode);
      if (state.roles) await save(state, null, state.roles, check);
      else if (state.before) { state.assertTarget(); check(); nativeFs.unlinkSync(file); }
    }),
    createIfMissing: (mode: OrcaWorkerPermissionMode, check: () => void) => ordered(async () => {
      check();
      const state = await load();
      if (state.before && (!state.roles || state.mode !== null)) return false;
      try { await save(state, mode, state.roles, check, !state.before); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
      return true;
    }),
    async idle() {
      while (workerSettingsWrites.has(file)) await workerSettingsWrites.get(file);
    },
  };
}
