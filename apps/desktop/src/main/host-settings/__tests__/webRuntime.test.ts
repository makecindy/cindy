import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const isolated = vi.hoisted(() => ({ root: '', generation: 1, accessToken: undefined as string | undefined }));
vi.mock('electron', () => ({ app: { getPath: () => isolated.root }, net: { fetch: vi.fn() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../appearance-settings-ipc.js', async () => {
  const store = await vi.importActual<typeof import('../../appearance-settings-store.js')>('../../appearance-settings-store.js');
  return {
    updateAppearanceFromSettings: async (patch: never) => { return store.writeAppearanceSettingsPatch(patch); },
    resetAppearanceFromSettings: async () => { return store.resetAppearanceSettings(); },
  };
});
const appWindow = vi.hoisted(() => ({ userPrompt: '' }));
vi.mock('../../app-settings/preferences.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../app-settings/preferences.js')>(),
  manageAppPreferences: async (operation: string, _patch?: unknown, _visibility?: unknown, { userPrompt }: { userPrompt?: string } = {}) => {
    if (operation !== 'user-prompt') throw new Error('PREFERENCE_WINDOW_NOT_READY');
    if (userPrompt !== undefined) appWindow.userPrompt = userPrompt;
    return { value: {}, userPrompt: appWindow.userPrompt };
  },
}));
vi.mock('../../instance-runtime/config.js', () => ({ getInstanceConfig: () => ({}) }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));
vi.mock('../../maker-host/logger-adapter.js', () => ({ desktopMakerLogger: { child: () => ({ info() {}, warn() {}, error() {}, debug() {} }) } }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => String(isolated.generation), peekCommittedAppSession: () => ({ mode: 'cloud', dataOwnerId: 'fixture-owner', generation: isolated.generation }), getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'fixture-owner', ownerGeneration: isolated.generation }), isAppSessionBoundaryPending: () => false, dataOwnerStorageKey: () => 'fixture-owner', onAppSessionPreInvalidation: () => () => {} }));
vi.mock('../snapshotRuntime.js', () => ({ getCloudSettingsSnapshotContext: () => isolated.accessToken ? { accessToken: isolated.accessToken } : null }));
vi.mock('../managementRuntime.js', () => ({
  executeCloudManagement: vi.fn(() => { throw new Error('Unexpected management request'); }),
  startCloudManagementMaintenance: vi.fn(() => () => {}),
}));
vi.mock('../../maker-host/model-visibility-mirror.js', () => ({ getModelVisibilityOverride: () => undefined }));
vi.mock('../catalog.js', () => ({ readSettingsModelCatalog: async () => ({ providers: [], agents: [], assertCurrent() {} }) }));
import { executeWebSettingsRequest, webAuthorizationDeadline } from '../webRuntime.js';

it('bounds delegated web authorization by the instance token expiry', () => {
  const token = `header.${Buffer.from(JSON.stringify({ exp: 100 })).toString('base64url')}.signature`;
  expect(webAuthorizationDeadline(120_000, token)).toBe(100_000);
  expect(webAuthorizationDeadline(80_000, token)).toBe(80_000);
  expect(webAuthorizationDeadline(80_000, 'invalid')).toBe(0);
});
import { configureHostSettingsApplication } from '../index.js';
import { personalizationService } from '../personalization-ipc.js';
import { configureDelegatedPersonalization, type DelegatedPersonalization } from '../personalization.js';
import { configureUserDataDir } from '../../userDataPath.js';
import { settingsWebResultSchema, type SettingsWebCommand, type SettingsWebEnvelope } from '../../../shared/settingsWeb.js';
import { connectInstanceMaintenance, type InstanceMaintenanceGate } from '../../instance-runtime/maintenance.js';
function maintenanceGate() {
  const state = { preparing: false, inFlight: 0 };
  const gate: InstanceMaintenanceGate = {
    admit() { if (state.preparing) throw Object.assign(new Error('CLOUD_MAINTENANCE_RETRY'), { code: 'CLOUD_MAINTENANCE_RETRY' }); },
    run(kind, work) { gate.admit(kind); state.inFlight++; return work().finally(() => { state.inFlight--; }); },
  };
  connectInstanceMaintenance(gate);
  return state;
}
const noMaintenance: InstanceMaintenanceGate = { admit() {}, run: (_kind, work) => work() };
const input = (command: SettingsWebCommand, sessionKey = 'a'.repeat(64)): SettingsWebEnvelope => ({ requestId: randomUUID(), runtimeId: randomUUID(), sessionKey, expiresAtMs: Date.now() + 30_000, command });
beforeEach(() => {
  isolated.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-web-settings-')); isolated.generation += 1;
  configureUserDataDir(isolated.root);
  appWindow.userPrompt = '';
  configureHostSettingsApplication({ databaseWarning() {} });
});
afterEach(() => { isolated.accessToken = undefined; configureDelegatedPersonalization(null); fs.rmSync(isolated.root, { recursive: true, force: true }); connectInstanceMaintenance(noMaintenance); });
describe('web adapter uses actual Host settings files', () => {
  it('keeps an accepted save in flight until persisted and refuses new ones during maintenance', async () => {
    const gate = maintenanceGate();
    let inFlightWhenSaved = -1;
    configureHostSettingsApplication({ databaseWarning() { inFlightWhenSaved = gate.inFlight; } });
    const read = async () => {
      const result = await executeWebSettingsRequest(input({ kind: 'read', domain: 'databaseWarning' }), () => {});
      if (!result.ok || !('settings' in result) || result.settings.status !== 'ready') throw new Error('fixture read');
      return result.settings;
    };
    const save = (settings: Awaited<ReturnType<typeof read>>, thresholdGiB: number) => input({ kind: 'update',
      change: { domain: 'databaseWarning', operationId: settings.operationId, expectedRevision: settings.revision, set: { thresholdGiB } } });
    expect(await executeWebSettingsRequest(save(await read(), 6), () => {})).toMatchObject({ ok: true, receipt: { saved: true } });
    expect(inFlightWhenSaved).toBe(1);
    expect(gate.inFlight).toBe(0);
    const later = save(await read(), 7);
    gate.preparing = true;
    expect(await executeWebSettingsRequest(later, () => {})).toEqual({ ok: false, code: 'CLOUD_MAINTENANCE_RETRY' });
    expect(await read()).toMatchObject({ value: { thresholdGiB: 6 } });
    gate.preparing = false;
    expect(await executeWebSettingsRequest(later, () => {})).toMatchObject({ ok: true, receipt: { saved: true } });
  });
  it('initializes several domains in one request, without writes, and keeps session-bound CAS', async () => {
    const request = input({kind:'readBatch',domains:['databaseWarning','personalization','appearance']});
    const result = settingsWebResultSchema.parse(await executeWebSettingsRequest(request, () => {}));
    if (!result.ok || !('entries' in result)) throw new Error('expected batch');
    expect(result.remainingDomains).toEqual([]);
    expect(result.entries.map(entry => entry.domain)).toEqual(request.command.kind === 'readBatch' ? request.command.domains : []);
    expect(fs.readdirSync(isolated.root)).toEqual([]);
    const first = result.entries[0]!.result;
    if (!first.ok || first.settings.status !== 'ready') throw new Error('fixture read');
    const change = { domain: 'databaseWarning' as const, operationId: first.settings.operationId, expectedRevision: first.settings.revision, set: {thresholdGiB:7} };
    expect(await executeWebSettingsRequest(input({kind:'update',change}, 'b'.repeat(64)), () => {})).toMatchObject({ok:false,code:'OPERATION_MISMATCH'});
    expect(await executeWebSettingsRequest(input({kind:'update',change}), () => {})).toMatchObject({receipt:{saved:true}});
  });
  it('saves, reads back and clears through the same CAS writer', async () => {
    const before = await executeWebSettingsRequest(input({ kind: 'read', domain: 'databaseWarning' }), () => {});
    if (!before.ok || !('settings' in before) || before.settings.status !== 'ready') throw new Error('fixture read');
    const change = { domain: 'databaseWarning' as const, operationId: before.settings.operationId, expectedRevision: before.settings.revision, set: { thresholdGiB: 5 } };
    expect(await executeWebSettingsRequest(input({ kind: 'update', change }), () => {})).toMatchObject({ ok: true, receipt: { saved: true, application: 'applied' } });
    const after = await executeWebSettingsRequest(input({ kind: 'read', domain: 'databaseWarning' }), () => {});
    expect(after).toMatchObject({ settings: { value: { thresholdGiB: 5, disabled: false }, customizedKeys: ['thresholdGiB'] } });
    if (!after.ok || !('settings' in after) || after.settings.status !== 'ready') throw new Error('fixture read');
    expect(await executeWebSettingsRequest(input({ kind: 'update', change: { domain: 'databaseWarning', operationId: after.settings.operationId, expectedRevision: after.settings.revision, clear: ['thresholdGiB'] } }), () => {})).toMatchObject({ receipt: { saved: true } });
    expect(await executeWebSettingsRequest(input({ kind: 'read', domain: 'databaseWarning' }), () => {})).toMatchObject({ settings: { value: { thresholdGiB: 10, disabled: false }, customizedKeys: [] } });
  });
  it.each([
    ['personalization', { userPrompt: 'fixture custom prompt' }],
    ['appearance', { uiSize: 16 }],
  ] as const)('reads and writes %s with a response accepted by the actual wire schema', async (domain, set) => {
    const owner = { dataOwnerId: 'fixture-owner', ownerGeneration: isolated.generation };
    if (domain === 'personalization') await personalizationService.migrate(owner, appWindow.userPrompt, () => {});
    const before = settingsWebResultSchema.parse(await executeWebSettingsRequest(input({ kind: 'read', domain }), () => {}));
    if (!before.ok || !('settings' in before) || before.settings.status !== 'ready') throw new Error('fixture read');
    const receipt = await executeWebSettingsRequest(input({ kind: 'update', change: { domain, operationId: before.settings.operationId, expectedRevision: before.settings.revision, set } } as SettingsWebCommand), () => {});
    expect(settingsWebResultSchema.parse(receipt)).toMatchObject({ receipt: { saved: true } });
    const after = settingsWebResultSchema.parse(await executeWebSettingsRequest(input({ kind: 'read', domain }), () => {}));
    expect(after).toMatchObject({ settings: { customizedKeys: Object.keys(set), isCustomized: true } });
    if (domain === 'personalization') {
      expect(JSON.stringify(after)).not.toContain('fixture custom prompt');
      expect(personalizationService.inspect(owner, () => {})).toMatchObject({ status: 'ready', value: { userPrompt: 'fixture custom prompt' } });
      expect(appWindow.userPrompt).toBe('');
    }
  });
  it.each([15, 60])('passes delegated personalization the shorter web/token deadline (%is token)', async tokenSeconds => {
    const tokenExpiry = Math.floor(Date.now() / 1000) + tokenSeconds;
    isolated.accessToken = `header.${Buffer.from(JSON.stringify({ exp: tokenExpiry })).toString('base64url')}.signature`;
    const owner = { dataOwnerId: 'fixture-owner', ownerGeneration: isolated.generation };
    const initial = { initialized: true, userPrompt: 'before', revision: 'initial-revision', acceptsLegacy: false };
    const updated = { ...initial, userPrompt: 'after', revision: 'saved-revision' };
    const assertCurrent = vi.fn();
    const save = vi.fn<DelegatedPersonalization['save']>(async (_owner, _value, _revision, authority) => {
      expect(authority).toHaveProperty('assertCurrent', assertCurrent);
      if ('expiresAtMs' in authority) authority.assertCurrent();
      return updated;
    });
    configureDelegatedPersonalization({ inspect: async () => initial, migrate: async () => initial, save });
    const before = await executeWebSettingsRequest(input({ kind: 'read', domain: 'personalization' }), assertCurrent);
    if (!before.ok || !('settings' in before) || before.settings.status !== 'ready') throw new Error('fixture read');
    const request = input({ kind: 'update', change: { domain: 'personalization', operationId: before.settings.operationId,
      expectedRevision: before.settings.revision, set: { userPrompt: 'after' } } });
    const result = await executeWebSettingsRequest(request, assertCurrent);
    expect(result).toMatchObject({ ok: true, receipt: { saved: true, revision: updated.revision } });
    expect(save).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledWith(owner, 'after', initial.revision, {
      expiresAtMs: Math.min(request.expiresAtMs, tokenExpiry * 1000), assertCurrent,
    });
  });
  it('reports new-task defaults as kept by the app window, like any desktop', async () => {
    expect(settingsWebResultSchema.parse(await executeWebSettingsRequest(input({ kind: 'read', domain: 'newTaskDefaults' }), () => {})))
      .toMatchObject({ ok: true, settings: { status: 'unavailable', domain: 'newTaskDefaults' } });
  });
  it('rejects a revision from another browser session and never changes the file', async () => {
    const before = await executeWebSettingsRequest(input({ kind: 'read', domain: 'databaseWarning' }), () => {});
    if (!before.ok || !('settings' in before) || before.settings.status !== 'ready') throw new Error('fixture read');
    const result = await executeWebSettingsRequest(input({ kind: 'update', change: { domain: 'databaseWarning', operationId: before.settings.operationId, expectedRevision: before.settings.revision, set: { thresholdGiB: 8 } } }, 'b'.repeat(64)), () => {});
    expect(result).toMatchObject({ ok: false, code: 'OPERATION_MISMATCH' });
    expect(fs.readdirSync(isolated.root)).toEqual([]);
  });
});
