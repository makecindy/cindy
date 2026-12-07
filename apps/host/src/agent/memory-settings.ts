import path from 'node:path';
import type { Maker, MakerMemoryManager } from '@cindy/maker-core';
import type { CodexAgent } from '@cindy/maker-core/agents/codex';
import {
  getMemorySettingsStore, inspectMemorySettingsForHost, LEGACY_MAKER_MIGRATION_KEY,
  MEMORY_SETTINGS_KEYS, memorySettingsPublicState, type MemorySettings,
} from '../../../desktop/src/main/maker-host/memory-settings-store.js';
import { OverrideSettingsError } from '../../../desktop/src/main/maker-host/override-settings-file.js';
import { createMakerLogger } from '../../../desktop/src/main/maker-host/logger-adapter.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

const logger = createMakerLogger('host-memory-settings');

type NativeAgent = 'claude-code' | 'codex' | 'pi';
type Change =
  | { kind: 'migrate'; legacyValue: boolean | null }
  | { kind: 'maker'; enabled: boolean }
  | { kind: 'native'; agent: NativeAgent; enabled: boolean }
  | { kind: 'reset' };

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
  // Local-only profiles never imported the old cloud renderer marker.
  return ownerId !== LOCAL_PROFILE_DATA_OWNER_ID && saved !== path.basename(ownerRoot);
}

export interface HostMemorySettingsValues {
  maker: boolean;
  claudeCode: boolean;
  codex: boolean;
  /** Retired wire field kept for cross-version Host IPC contract compatibility. */
  pi: boolean;
}

function withWireDefaults(defaults: MemorySettings): HostMemorySettingsValues {
  return { maker: defaults.maker, claudeCode: defaults.claudeCode, codex: defaults.codex, pi: false };
}

/** A persisted `maker` is already authoritative: migration only fills it when absent. */
function hasSavedMaker(raw: Record<string, unknown>): boolean {
  return Object.hasOwn(raw, 'maker');
}

/** The user-facing Maker value. An unresolved default stays off pending migration; an
 * explicit saved value (or a resolved migration) is read as saved. */
function effectiveMaker(pending: boolean, makerSaved: boolean, saved: boolean): boolean {
  return (makerSaved || !pending) && saved;
}

/** Internal read: the public snapshot plus whether `maker` was explicitly persisted. */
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
  // Enabling an *unresolved* default could silently reopen with an unknown legacy preference;
  // an explicit saved `maker` already supersedes that preference, so its enable is unambiguous.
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
}) {
  const { ownerRoot, ownerId, change, assertWritable, stillCurrent, canApplyRuntime, captureCodexRuntimeAdmission, getRuntime } = input;
  const canApplyAdmittedCodex = captureCodexRuntimeAdmission();
  assertWritable();
  if (!getRuntime() && change.kind !== 'migrate') {
    throwIpcError('PRECONDITION_FAILED', 'Memory runtime is not ready');
  }
  const before = requireHostMemorySettings(ownerRoot, ownerId);
  assertResolvedMigration(change, before.legacyMigrationPending, before.makerSaved);
  if (change.kind === 'migrate' && !before.legacyMigrationPending) {
    return { result: before, effective: 'next-session' as const, codexRestartDeferred: false, changed: false };
  }
  if (change.kind === 'native' && change.agent === 'pi') {
    // Pi native memory (compaction digest) is retired; keep the wire channel accepted without mutating state.
    return { result: before, effective: 'next-session' as const, codexRestartDeferred: false, changed: false };
  }
  let priorMaker = before.maker;
  let migrationStillPending = before.legacyMigrationPending;
  let migrationMakerSaved = before.makerSaved;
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
        // Explicit persisted intent already supersedes the old window preference.
        ...(!Object.hasOwn(raw, 'maker') && change.legacyValue !== null ? { maker: change.legacyValue } : {}),
      } };
    }
    if (change.kind === 'reset') return { clear: [...MEMORY_SETTINGS_KEYS] };
    if (change.kind === 'maker') return { set: { maker: change.enabled } };
    const key = change.agent === 'claude-code' ? 'claudeCode' : change.agent;
    return change.enabled === state.defaults[key] ? { clear: [key] } : { set: { [key]: change.enabled } };
  }, { assertWritable });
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

  // The durable choice is committed. Keep its reconciliation scoped to the same live runtime.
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
    } else if (change.kind === 'reset' || priorMaker !== maker) {
      // The manager flag is memory-only. Teach new starts the committed choice
      // even when a hold began while the settings lock was being released.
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
