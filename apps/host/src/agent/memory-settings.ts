import path from 'node:path';
import type { Maker, MakerMemoryManager } from '@cindy/maker-core';
import type { CodexAgent } from '@cindy/maker-core/agents/codex';
import {
  getMemorySettingsStore, inspectMemorySettingsForHost, LEGACY_MAKER_MIGRATION_KEY,
  MEMORY_SETTINGS_KEYS, memorySettingsPublicState, type MemorySettings,
} from '../../../desktop/src/main/maker-host/memory-settings-store.js';
import { OverrideSettingsError, type LockedPublication } from '../../../desktop/src/main/maker-host/override-settings-file.js';
import { createMakerLogger } from '../../../desktop/src/main/maker-host/logger-adapter.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

const logger = createMakerLogger('host-memory-settings');

type NativeAgent = 'claude-code' | 'codex' | 'pi';
export const HOST_MEMORY_PATCH_KEYS = ['maker', 'claudeCode', 'codex'] as const;
export type HostMemoryPatchKey = typeof HOST_MEMORY_PATCH_KEYS[number];
type Change =
  | { kind: 'migrate'; legacyValue: boolean | null }
  | { kind: 'maker'; enabled: boolean }
  | { kind: 'native'; agent: NativeAgent; enabled: boolean }
  | { kind: 'patch'; values: Partial<Record<HostMemoryPatchKey, boolean>> }
  | { kind: 'reset' };

const writeQueues = new Map<string, Promise<void>>();

export function inHostMemorySettingsWriteOrder<T>(ownerRoot: string, task: () => T | Promise<T>): Promise<T> {
  const key = path.resolve(ownerRoot);
  const result = (writeQueues.get(key) ?? Promise.resolve()).then(task);
  const settled = result.then(() => {}, () => {});
  writeQueues.set(key, settled);
  void settled.then(() => {
    if (writeQueues.get(key) === settled) writeQueues.delete(key);
  });
  return result;
}

export interface MemorySettingsRuntime {
  maker: Pick<Maker, 'listAvailableAgents' | 'setAgentMemory'>;
  manager: Pick<MakerMemoryManager, 'enable' | 'disable'>;
  codex: {
    setMemory: CodexAgent['setMemory'];
    schedule(reason: string, applyRuntime: () => Promise<void>): void;
    flushBeforeLocalCodexSessionStart(): Promise<boolean>;
    isPending(): boolean;
  };
}

function migrationPending(ownerRoot: string, ownerId: string, saved: unknown): boolean {
  return ownerId !== LOCAL_PROFILE_DATA_OWNER_ID && saved !== path.basename(ownerRoot);
}

export interface HostMemorySettingsValues {
  maker: boolean;
  claudeCode: boolean;
  codex: boolean;
  pi: boolean;
}

function withWireDefaults(defaults: MemorySettings): HostMemorySettingsValues {
  return { maker: defaults.maker, claudeCode: defaults.claudeCode, codex: defaults.codex, pi: false };
}

function hasSavedMaker(raw: Record<string, unknown>): boolean {
  return Object.hasOwn(raw, 'maker');
}

function effectiveMaker(pending: boolean, makerSaved: boolean, saved: boolean): boolean {
  return (makerSaved || !pending) && saved;
}

function inspectHostMemorySettings(ownerRoot: string, ownerId: string) {
  const snapshot = inspectMemorySettingsForHost(ownerRoot);
  if (snapshot.status !== 'ready') return null;
  const legacyMigrationPending = migrationPending(ownerRoot, ownerId, snapshot.raw[LEGACY_MAKER_MIGRATION_KEY]);
  const { value, defaults, ...state } = snapshot.value;
  const makerSaved = hasSavedMaker(snapshot.raw);
  return {
    ...state,
    defaults: withWireDefaults(defaults),
    ...value,
    pi: false,
    maker: effectiveMaker(legacyMigrationPending, makerSaved, value.maker),
    legacyMigrationPending,
    makerSaved,
  };
}

export function readHostMemorySettings(ownerRoot: string, ownerId: string) {
  const read = inspectHostMemorySettings(ownerRoot, ownerId);
  if (!read) return null;
  const { makerSaved: _makerSaved, ...settings } = read;
  return settings;
}

export function requireHostMemorySettings(ownerRoot: string, ownerId: string) {
  const snapshot = inspectHostMemorySettings(ownerRoot, ownerId);
  if (!snapshot) throwIpcError('INTERNAL', 'Memory settings could not be read');
  return snapshot;
}

export function memoryValues({ maker, claudeCode, codex, pi }: MemorySettings): HostMemorySettingsValues {
  return { maker, claudeCode, codex, pi: pi ?? false };
}

function assertResolvedMigration(change: Change, pending: boolean, makerSaved: boolean): void {
  if (pending && (change.kind === 'reset' || (change.kind === 'maker' && change.enabled && !makerSaved))) {
    throwIpcError('PRECONDITION_FAILED', 'Complete legacy memory settings migration before enabling Maker Memory');
  }
}

export async function commitHostMemorySettings(input: {
  ownerRoot: string;
  ownerId: string;
  change: Change;
  assertWritable(): void;
  stillCurrent(): boolean;
  canApplyRuntime(): boolean;
  captureCodexRuntimeAdmission(): () => boolean;
  getRuntime(): MemorySettingsRuntime | null;
  publishLocked?: LockedPublication;
}) {
  const { ownerRoot, ownerId, change, assertWritable, stillCurrent, canApplyRuntime, captureCodexRuntimeAdmission, getRuntime, publishLocked } = input;
  const canApplyAdmittedCodex = captureCodexRuntimeAdmission();
  assertWritable();
  if (!getRuntime() && change.kind !== 'migrate' && change.kind !== 'patch') {
    throwIpcError('PRECONDITION_FAILED', 'Memory runtime is not ready');
  }
  const before = requireHostMemorySettings(ownerRoot, ownerId);
  assertResolvedMigration(change, before.legacyMigrationPending, before.makerSaved);
  if (change.kind === 'migrate' && !before.legacyMigrationPending) {
    return { result: before, effective: 'next-session' as const, codexRestartDeferred: false, changed: false };
  }
  if (change.kind === 'native' && change.agent === 'pi') {
    return { result: before, effective: 'next-session' as const, codexRestartDeferred: false, changed: false };
  }
  let priorMaker = before.maker;
  let migrationStillPending = before.legacyMigrationPending;
  let migrationMakerSaved = before.makerSaved;
  let patched = false;
  const store = getMemorySettingsStore(ownerRoot);
  const commit = () => store.commitAtomic((state, raw) => {
    const pending = migrationPending(ownerRoot, ownerId, raw[LEGACY_MAKER_MIGRATION_KEY]);
    const makerSaved = hasSavedMaker(raw);
    migrationMakerSaved = makerSaved;
    priorMaker = effectiveMaker(pending, makerSaved, state.value.maker);
    migrationStillPending = pending && change.kind !== 'migrate';
    assertResolvedMigration(change, pending, makerSaved);
    if (change.kind === 'migrate') {
      if (!pending) return {};
      return { set: {
        [LEGACY_MAKER_MIGRATION_KEY]: path.basename(ownerRoot),
        ...(!Object.hasOwn(raw, 'maker') && change.legacyValue !== null ? { maker: change.legacyValue } : {}),
      } };
    }
    if (change.kind === 'patch') {
      const set: Partial<Record<HostMemoryPatchKey, boolean>> = {};
      const clear: HostMemoryPatchKey[] = [];
      for (const key of HOST_MEMORY_PATCH_KEYS) {
        const value = change.values[key];
        if (typeof value !== 'boolean' || (key === 'maker' && pending && !makerSaved)) continue;
        if (value === state.defaults[key]) {
          if (Object.hasOwn(raw, key)) clear.push(key);
        } else if (raw[key] !== value) {
          set[key] = value;
        }
      }
      patched = clear.length > 0 || Object.keys(set).length > 0;
      return patched ? { set, clear } : {};
    }
    if (change.kind === 'reset') return { clear: [...MEMORY_SETTINGS_KEYS] };
    if (change.kind === 'maker') return { set: { maker: change.enabled } };
    const key = change.agent === 'claude-code' ? 'claudeCode' : change.agent;
    return change.enabled === state.defaults[key] ? { clear: [key] } : { set: { [key]: change.enabled } };
  }, { assertWritable, ...(publishLocked ? { coordinatePublish: async (publish: () => string) => publishLocked(() => { publish(); }) } : {}) });
  let receipt: Awaited<ReturnType<typeof commit>>;
  try {
    receipt = await commit();
  } catch (error) {
    if (error instanceof OverrideSettingsError) {
      if (error.code === 'UNREADABLE') throwIpcError('INTERNAL', 'Memory settings could not be read');
      throwIpcError('PRECONDITION_FAILED', 'Memory settings changed or are busy');
    }
    throw error;
  }
  const { value, defaults, ...state } = memorySettingsPublicState(receipt);
  const maker = effectiveMaker(migrationStillPending, migrationMakerSaved, value.maker);
  const { claudeCode } = value;
  const result = { ...state, defaults: withWireDefaults(defaults), ...value, pi: false, maker };
  let effective: 'immediate' | 'next-session' = 'next-session';
  let codexRestartDeferred = false;
  if (change.kind === 'patch' && !patched) return { result, effective, codexRestartDeferred, changed: false };

  const runtime = stillCurrent() ? getRuntime() : null;
  if (runtime) {
    const setAgent = async (agent: NativeAgent, enabled: boolean) => {
      if (!canApplyRuntime() || !runtime.maker.listAvailableAgents().includes(agent)) return;
      effective = (await runtime.maker.setAgentMemory(agent, enabled)).effective;
    };
    const setCodex = async (enabled: boolean, admitted: () => boolean) => {
      if (!admitted()) return;
      const skipped = new Error('Codex memory settings runtime admission expired');
      try {
        return await runtime.codex.setMemory(enabled, { beforeDispatch: () => {
          if (!admitted()) throw skipped;
        } });
      } catch (error) {
        if (error !== skipped) throw error;
      }
    };
    if (change.kind === 'native') {
      if (change.agent === 'codex') {
        if (runtime.maker.listAvailableAgents().includes('codex')) {
          try {
            effective = (await setCodex(change.enabled && !maker, canApplyAdmittedCodex))?.effective ?? 'next-session';
          } catch {
            logger.warn('Committed Codex memory setting will apply on the next session');
          }
        }
      } else {
        await setAgent(change.agent, change.enabled && (change.agent === 'pi' || !maker));
      }
    } else if (change.kind === 'reset' || change.kind === 'patch' || priorMaker !== maker) {
      if (maker) await runtime.manager.enable({ skipAgentSync: true });
      else await runtime.manager.disable();
      await setAgent('claude-code', !maker && claudeCode);
      if (stillCurrent() && runtime.maker.listAvailableAgents().includes('codex')) {
        runtime.codex.schedule('memory settings changed', async () => {
          const admitted = captureCodexRuntimeAdmission();
          if (!admitted()) return;
          const current = readHostMemorySettings(ownerRoot, ownerId);
          if (current) await setCodex(!current.maker && current.codex, admitted);
        });
        if (canApplyRuntime()) await runtime.codex.flushBeforeLocalCodexSessionStart();
        codexRestartDeferred = runtime.codex.isPending();
      }
    }
  }
  return { result, effective, codexRestartDeferred, changed: true };
}
