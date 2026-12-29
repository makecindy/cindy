import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../localDb/schema';
import { applyAgentSwitchToSessionRowWithPorts } from '../../localDb/agentSwitchRows';
import { createSessionModelChoiceStore, finalizeAppliedSessionModelChoice } from '../../localDb/sessionModelChoice';
import { modelGroupCandidateKey } from '../../../shared/modelGroups';
import {
  bindModelGroupSession,
  isModelGroupSessionDetached,
  persistAppliedModelGroupBinding,
  readModelGroupSessionBinding,
  unbindModelGroupSession,
} from '../../model-groups/sessionBindings';
import {
  applyPendingAgentSwitchIfIdle,
  createPendingAgentSwitchRegistry,
  isUserPendingAgentSwitchIntent,
  pendingModelGroupChoiceRevision,
  performSessionAgentSwitch,
  type AgentSwitchSessionRow,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../sessionAgentSwitchHandler';
import { createSessionControlRuntimeWriter } from '../sessionControlRuntimeWriter';
import { clearAllSessionRuntimeControlStates, type SessionRuntimeProfile } from '../sessionRuntimeControl';

const fixture = vi.hoisted(() => ({ file: '', client: (): unknown => null }));
vi.mock('../../ownerContext.js', () => ({
  configureOwnerContext: () => {},
  activeDataOwnerId: () => 'fixture',
  ownerScopedPath: () => fixture.file,
}));
vi.mock('../../localDb/client/current.js', async original => ({
  ...await original<typeof import('../../localDb/client/current.js')>(),
  getDbClient: () => fixture.client(),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const task = 'task';
const selection = { type: 'route' as const, id: 'coding' };
const target = { agentKind: 'cc' as const, providerId: 'target-source', model: 'target-model' };
const pickedKey = modelGroupCandidateKey(target);
const effective: SessionRuntimeProfile = {
  agentDeviceId: null, agentKind: 'codex', model: 'old-model', providerId: 'old-source', effort: 'high', fastMode: false,
};
const provider = {
  id: target.providerId, name: 'Target', source: 'builtin', connected: true, agents: ['claude-code'],
  auth: { method: 'none' }, routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
  models: { 'claude-code': [
    { id: target.model, name: 'Target', contextWindow: 200_000, efforts: ['low', 'high'], defaultEffort: 'high' },
  ] },
};

let dir = '';
let db: Database.Database;

function launch() {
  const client = { drizzle: drizzle(db, { schema }) };
  fixture.client = () => client;
  const store = createSessionModelChoiceStore(() => client);
  const pending = createPendingAgentSwitchRegistry({
    ...store, write: (...args) => store.write(...args), scopeKey: () => 'fixture',
  });
  const readRow = () => db.prepare(
    `SELECT id, agent_kind agentKind, model, provider_id providerId, status, NULL remoteHostId, NULL orcaRole,
      sdk_session_id sdkSessionId, agent_device_id agentDeviceId, effort FROM sessions WHERE id=?`,
  ).get(task) as AgentSwitchSessionRow & { effort: string | null };
  const landed = vi.fn();
  const deps = {
    onUserRouteSelectionLanded: landed,
    assertStoredLocalModelAvailable: vi.fn(async () => {}),
    getSessionRow: async () => readRow(),
    getLiveSession: () => null,
    closeSession: async () => {},
    listMessagesForHandoff: async () => [],
    applyAgentSwitchToDb: (id, patch, commit) => applyAgentSwitchToSessionRowWithPorts(id, patch, {
      captureOwnerScope: () => null, isOwnerScopeCurrent: () => true, broadcastSessionPatched: () => {},
    }, commit),
    setSessionProvider: () => {},
    insertBoundaryMessage: async () => 'boundary',
    applyResumeFallbackAtomically: async () => {},
    setPendingHandoff: () => {},
    bootstrapSwitchedSession: async () => {},
    withCloseSuppressed: (_id, run) => run(),
    pendingSwitches: pending,
    log: { info: vi.fn(), warn: vi.fn() },
  } as MakerSessionAgentSwitchHandlerDeps;
  const write = createSessionControlRuntimeWriter({
    agentSwitchPending: pending,
    agentSwitchDeps: deps,
    assertModelRouteUsable: async () => undefined,
    getDesktopProviderService: () => ({ listProviders: async () => [provider] as never }),
    keepSessionTaskChoice: async (id, choice) => {
      if (choice.changesRoute && !choice.preserveModelGroupBinding) unbindModelGroupSession(id);
    },
    readSessionRuntimeProfiles: async () => ({
      baseline: effective, effective, pendingMutation: null,
      control: { generation: 0, effectiveOverride: null, pending: null, fallbackHop: 0, visitedRoutes: [], coolingRoutes: [], lastRouteChange: null },
    }) as never,
    readUsableAgentDeviceProviders: async () => [] as never,
    shouldApplyExclusiveProviderRerouteLive: () => false,
    applySessionRuntimeSelection: async () => { throw new Error('unexpected immediate selection'); },
    runtimeSelectionRequiresModelWindowConfirmation: () => false,
  });
  return {
    store, pending, readRow, write, deps, landed,
    pickGroup: async (key = pickedKey) => {
      const result = await write({
        targetSessionId: task, expectedGeneration: 0, preserveModelGroupBinding: true, modelGroupPickedKey: key,
        patch: { harness: 'claude-code', model: target.model, providerId: target.providerId, effort: 'high' },
      });
      bindModelGroupSession(task, selection, key, Date.now(), {
        manualChoiceRevision: pendingModelGroupChoiceRevision(pending.get(task), key),
      });
      return result;
    },
    send: async () => {
      await applyPendingAgentSwitchIfIdle(deps, task);
      await finalizeAppliedSessionModelChoice(store, task, binding => persistAppliedModelGroupBinding(task, binding));
    },
  };
}

beforeEach(() => {
  clearAllSessionRuntimeControlStates();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'explicit-agent-switch-'));
  fixture.file = path.join(dir, 'bindings.json');
  db = new Database(':memory:');
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, pending_model_choice TEXT, model TEXT, provider_id TEXT,
    agent_kind TEXT, agent_device_id TEXT, orca_remote_lead TEXT, sdk_session_id TEXT, context_tokens INTEGER NOT NULL DEFAULT 0,
    context_window INTEGER, effort TEXT, fast_mode INTEGER, scheduled_model_baseline TEXT, permission_mode TEXT DEFAULT 'ask', updated_at INTEGER);
    INSERT INTO sessions(id,status,agent_kind,provider_id,model) VALUES('task','active','codex','old-source','old-model')`);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('model switches requested by a tool before restarting', () => {
  it.each(['user', 'agent', 'config'] as const)('keeps the origin of a cross-engine switch through landing and restart (%s)', async source => {
    const before = launch();
    if (source === 'agent') {
      expect(await before.pickGroup()).toMatchObject({ ok: true, status: 'deferred' });
    } else {
      await performSessionAgentSwitch(before.deps, {
        sessionId: task, targetAgentKind: 'claude-code', model: target.model, providerId: target.providerId,
        ...(source === 'config' ? { configStaged: true } : {}),
      });
    }
    const applying = source === 'config' ? before : launch();
    await applyPendingAgentSwitchIfIdle(applying.deps, task);
    expect(applying.readRow()).toMatchObject({ agentKind: 'cc', model: target.model, providerId: target.providerId });
    expect(applying.landed).toHaveBeenCalledTimes(source === 'user' ? 1 : 0);
    const after = launch();
    const receipt = await after.store.read(task);
    if (source === 'config') expect(receipt).toBeNull();
    else expect(receipt?.choice.kind).toBe('applied');
    const selected = vi.fn();
    await finalizeAppliedSessionModelChoice(after.store, task, binding => persistAppliedModelGroupBinding(task, binding),
      undefined, selected);
    expect(selected).toHaveBeenCalledTimes(source === 'user' ? 1 : 0);
    expect(await after.store.read(task)).toBeNull();
  });

  it.each([false, true])('lands the smart-routing pick on the next message and keeps the route (effort revised: %s)', async revised => {
    const before = launch();
    expect(await before.pickGroup()).toMatchObject({ ok: true, status: 'deferred', effectiveBoundary: 'next_send' });
    if (revised) {
      expect(await before.write({ targetSessionId: task, expectedGeneration: 0, patch: { effort: 'low' } }))
        .toMatchObject({ ok: true, status: 'deferred' });
    }
    expect(before.readRow()).toMatchObject({ agentKind: 'codex', model: 'old-model' });

    const after = launch();
    await after.pending.restore!(task);
    const restored = after.pending.get(task);
    expect(restored).toMatchObject({
      model: target.model, modelGroupPickedKey: pickedKey, runtimeSource: 'agent', effort: revised ? 'low' : 'high',
    });
    expect(isUserPendingAgentSwitchIntent(restored)).toBe(false);

    await after.send();
    expect(after.readRow()).toMatchObject({ agentKind: 'cc', model: target.model, providerId: target.providerId });
    expect(readModelGroupSessionBinding(task)).toMatchObject({ selection, pickedKey });
    expect(await after.store.read(task)).toBeNull();
  });

  it('lands a specific model after restarting without rejoining smart routing', async () => {
    bindModelGroupSession(task, selection, modelGroupCandidateKey({ agentKind: 'codex', providerId: 'old-source', model: 'old-model' }));
    await launch().write({
      targetSessionId: task, expectedGeneration: 0,
      patch: { harness: 'claude-code', model: target.model, providerId: target.providerId },
    });
    expect(isModelGroupSessionDetached(task)).toBe(true);

    const after = launch();
    await after.send();
    expect(after.readRow()).toMatchObject({ agentKind: 'cc', model: target.model, providerId: target.providerId });
    expect(isModelGroupSessionDetached(task)).toBe(true);
  });

  it('keeps a specific model switch saved when its effort is revised before restarting', async () => {
    const before = launch();
    await before.write({
      targetSessionId: task, expectedGeneration: 0,
      patch: { harness: 'claude-code', model: target.model, providerId: target.providerId, effort: 'high' },
    });
    expect(await before.write({ targetSessionId: task, expectedGeneration: 0, patch: { effort: 'low' } }))
      .toMatchObject({ ok: true, status: 'deferred' });
    expect((await before.store.read(task))?.choice).toMatchObject({ kind: 'manual' });

    const after = launch();
    await after.pending.restore!(task);
    expect(after.pending.get(task)).toMatchObject({ model: target.model, providerId: target.providerId, effort: 'low' });
    await after.send();
    expect(after.readRow()).toMatchObject({ agentKind: 'cc', model: target.model, providerId: target.providerId });
  });

  it('does not bring back a switch that was canceled before restarting', async () => {
    const before = launch();
    await before.pickGroup();
    await before.pending.clear(task);

    const after = launch();
    await after.send();
    expect(after.pending.get(task)).toBeUndefined();
    expect(after.readRow()).toMatchObject({ agentKind: 'codex', model: 'old-model' });
  });

  it('refuses the switch when a newer choice is saved first', async () => {
    const before = launch();
    const save = before.store.write;
    vi.spyOn(before.store, 'write').mockImplementationOnce(async (id, choice, expected) => {
      await save(id, { kind: 'route', selection: { type: 'route', id: 'newer' }, options: {} }, expected);
      return save(id, choice, expected);
    });
    expect(await before.write({
      targetSessionId: task, expectedGeneration: 0,
      patch: { harness: 'claude-code', model: target.model, providerId: target.providerId },
    })).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    expect(before.pending.get(task)).toBeUndefined();
    expect((await before.store.read(task))?.choice).toMatchObject({ kind: 'route', selection: { id: 'newer' } });
  });

  it('does not save a route pick that differs from the switch that was staged', async () => {
    const before = launch();
    const other = modelGroupCandidateKey({ ...target, providerId: 'another-source' });
    expect(await before.pickGroup(other)).toMatchObject({ ok: true, status: 'deferred' });
    expect(before.pending.get(task)?.modelGroupPickedKey).toBeUndefined();
    expect(await before.store.read(task)).toBeNull();
    expect(readModelGroupSessionBinding(task)).toMatchObject({ selection, pickedKey: other });
  });
});
