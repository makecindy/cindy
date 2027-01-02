import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import { beginAppSessionBoundary } from '../../../desktop/src/main/appSessionState.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { configureHostOwner } from './claude-auth.mjs';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-win-prefs-'));
configureUserDataDir(profile);
configureAppDataDir(profile);
configureHostOwner({ userDataDir: profile, ownerId: 'owner-alpha' });

import {
  applyHostNewMakerDraftPref,
  applyHostNewMakerWorktreePref,
  getHostNewMakerDefaults,
  getHostNewMakerDraftSnapshot,
  importHostNewMakerDefaultsFromWindow,
  resetHostDraftPreferencesForTest,
  resetHostDraftPreferencesReadCacheForTest,
  syncHostNewMakerDefaultsFromWindow,
} from './remote-draft-preferences.ts';

function readJson(fileName: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(ownerScopedPath(fileName), 'utf8')) as Record<string, unknown>;
}

async function resetOwner(ownerId: string): Promise<void> {
  configureHostOwner({ userDataDir: profile, ownerId });
  await resetHostDraftPreferencesForTest();
}

test('empty Host adopts Window new-task defaults once and persists windowImported marker', async t => {
  t.after(async () => {
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  const draftImport = await importHostNewMakerDefaultsFromWindow({
    selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: false },
    permissionMode: 'bypassPermissions',
    lastByVendor: {
      cc: { model: 'claude-opus-4-8', effort: 'high', permissionMode: 'bypassPermissions', providerId: 'anthropic' },
      codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'bypassPermissions', providerId: 'openai' },
    },
    modelChosenByVendor: { cc: true, codex: true },
    fastModeByModel: { 'claude-opus-4-8': true },
    effortByModel: { 'gpt-5-4': 'high' },
    providerModelMemory: {
      'codex:openai': { effortByModel: { 'gpt-5-4': 'high' }, fastByModel: { 'gpt-5-4': false } },
    },
    worktreeEnabled: false,
  });
  assert.equal(draftImport.changed, true);
  assert.equal(draftImport.snapshot.permissionMode, 'bypassPermissions');
  assert.equal(draftImport.snapshot.worktreeEnabled, false);
  assert.equal(draftImport.snapshot.lastByVendor.codex?.model, 'gpt-5-4');
  assert.equal(readJson('host-new-maker-defaults.json').windowImported, true);
});

test('both sides populated merges defaults field-by-field with Host precedence', async t => {
  t.after(async () => {
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  await applyHostNewMakerDraftPref({
    agent: 'pi',
    providerId: 'moonshot',
    modelId: 'kimi-k3',
    active: true,
    markModelChoice: true,
    selectDraftAgent: true,
    effort: 'max',
    fast: true,
  });
  await applyHostNewMakerWorktreePref({ worktreeEnabled: true });

  const mergedDraft = await importHostNewMakerDefaultsFromWindow({
    selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-opus-4-8', effort: 'low', fastMode: false },
    permissionMode: 'bypassPermissions',
    lastByVendor: {
      cc: { model: 'claude-opus-4-8', effort: 'low', permissionMode: 'bypassPermissions', providerId: 'anthropic' },
      pi: { model: 'different-pi-model', effort: 'low', permissionMode: 'auto', providerId: 'other' },
    },
    modelChosenByVendor: { cc: true },
    fastModeByModel: { 'claude-opus-4-8': true, 'kimi-k3': false },
    effortByModel: { 'claude-opus-4-8': 'low', 'kimi-k3': 'low' },
    providerModelMemory: {
      'claude-code:anthropic': { effortByModel: { 'claude-opus-4-8': 'low' }, fastByModel: { 'claude-opus-4-8': true } },
      'pi:moonshot': { effortByModel: { 'kimi-k3': 'low', 'kimi-mini': 'medium' }, fastByModel: { 'kimi-k3': false } },
    },
    worktreeEnabled: false,
  });
  assert.equal(mergedDraft.changed, true);
  assert.equal(mergedDraft.snapshot.selectedRoute?.harness, 'pi');
  assert.equal(mergedDraft.snapshot.lastByVendor.pi?.model, 'kimi-k3');
  assert.equal(mergedDraft.snapshot.lastByVendor.pi?.effort, 'max');
  assert.equal(mergedDraft.snapshot.lastByVendor.cc?.model, 'claude-opus-4-8');
  assert.equal(mergedDraft.snapshot.permissionMode, 'bypassPermissions');
  assert.equal(mergedDraft.snapshot.worktreeEnabled, true);
  assert.equal(mergedDraft.snapshot.worktreeMode, null);
  assert.equal(mergedDraft.snapshot.fastModeByModel['kimi-k3'], true);
  assert.equal(mergedDraft.snapshot.fastModeByModel['claude-opus-4-8'], true);
  assert.equal(mergedDraft.snapshot.providerModelMemory?.['pi:moonshot']?.effortByModel['kimi-k3'], 'max');
  assert.equal(mergedDraft.snapshot.providerModelMemory?.['pi:moonshot']?.effortByModel['kimi-mini'], 'medium');
  assert.equal(mergedDraft.snapshot.providerModelMemory?.['claude-code:anthropic']?.effortByModel['claude-opus-4-8'], 'low');
});

test('updating default after import survives restart without re-importing old Window data', async t => {
  t.after(async () => {
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  await importHostNewMakerDefaultsFromWindow({
    permissionMode: 'auto',
    lastByVendor: { cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' } },
    worktreeEnabled: false,
  });
  await syncHostNewMakerDefaultsFromWindow({
    permissionMode: 'bypassPermissions',
    lastByVendor: { cc: { model: 'claude-opus-4-8', effort: 'max', providerId: 'anthropic' } },
    worktreeEnabled: true,
  });
  resetHostDraftPreferencesReadCacheForTest();
  const afterRestart = await importHostNewMakerDefaultsFromWindow({
    permissionMode: 'auto',
    lastByVendor: { cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' } },
    worktreeEnabled: false,
  });
  assert.equal(afterRestart.changed, false);
  assert.equal(afterRestart.snapshot.permissionMode, 'bypassPermissions');
  assert.equal(afterRestart.snapshot.lastByVendor.cc?.model, 'claude-opus-4-8');
  assert.equal((await getHostNewMakerDefaults('claude-code')).model, 'claude-opus-4-8');
});

test('mid-import failure leaves no marker and retrying later yields identical merged output', async t => {
  t.after(async () => {
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  const draftPath = ownerScopedPath('host-new-maker-defaults.json');
  const realOpen = fsp.open;
  let failOnceDraft = true;
  t.mock.method(fsp, 'open', async (target: Parameters<typeof fsp.open>[0], ...rest: unknown[]) => {
    const fileStr = String(target);
    if (failOnceDraft && fileStr.includes('host-new-maker-defaults.json.') && fileStr.endsWith('.tmp')) {
      failOnceDraft = false;
      throw Object.assign(new Error('Simulated disk failure'), { code: 'EIO' });
    }
    return (realOpen as (...args: unknown[]) => ReturnType<typeof fsp.open>)(target, ...rest);
  });

  const windowDefaults = {
    permissionMode: 'bypassPermissions',
    lastByVendor: { cc: { model: 'claude-opus-4-8', effort: 'high', providerId: 'anthropic' } },
    worktreeEnabled: false,
  };
  await assert.rejects(importHostNewMakerDefaultsFromWindow(windowDefaults), /Simulated disk failure/);
  assert.equal(fs.existsSync(draftPath), false);

  const retryDraft = await importHostNewMakerDefaultsFromWindow(windowDefaults);
  assert.equal(retryDraft.changed, true);
  assert.equal(retryDraft.snapshot.permissionMode, 'bypassPermissions');
  assert.equal(retryDraft.snapshot.worktreeEnabled, false);
  assert.equal(readJson('host-new-maker-defaults.json').windowImported, true);
});

test('remote agent switch after desktop import updates selectedAppDefaultRoute so selectedAgentKind stays accurate', async t => {
  t.after(async () => {
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  await importHostNewMakerDefaultsFromWindow({
    selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-opus-4-8', effort: 'high', fastMode: false },
    selectedAppDefaultRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-opus-4-8', effort: 'high', fastMode: false },
    lastByVendor: {
      cc: { model: 'claude-opus-4-8', effort: 'high', providerId: 'anthropic' },
    },
    modelChosenByVendor: { cc: true },
    worktreeEnabled: true,
  });
  assert.equal((await getHostNewMakerDefaults('claude-code')).selectedAgentKind, 'claude-code');

  await applyHostNewMakerDraftPref({
    agent: 'codex',
    providerId: 'openai',
    modelId: 'gpt-5-4',
    active: true,
    markModelChoice: true,
    selectDraftAgent: true,
    effort: 'medium',
  });
  const afterSwitch = await getHostNewMakerDefaults('claude-code');
  assert.equal(afterSwitch.selectedAgentKind, 'codex');
  const snap = await getHostNewMakerDraftSnapshot();
  assert.equal(snap.selectedAppDefaultRoute?.harness, 'codex');
  assert.equal(snap.selectedAppDefaultRoute?.model, 'gpt-5-4');
});

test('non-expanded model group after ACP selection falls back to local built-in default route instead of clearing it', async t => {
  t.after(async () => {
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  await importHostNewMakerDefaultsFromWindow({
    selectedPluginEngine: { providerId: 'acp-plugin:cindy-codex-acp:codex', modelId: 'gpt-5-4' },
    selectedAppDefaultRoute: { harness: 'acp', providerId: 'acp-plugin:cindy-codex-acp:codex', model: 'gpt-5-4', fastMode: false },
    lastByVendor: {
      cc: { model: 'claude-opus-4-8', effort: 'high', providerId: 'anthropic' },
    },
    modelChosenByVendor: { cc: true },
    worktreeEnabled: true,
  });

  await applyHostNewMakerDraftPref({
    active: true,
    modelGroup: { type: 'route', id: 'group-local' },
  });
  const snap = await getHostNewMakerDraftSnapshot();
  assert.equal(snap.selectedPluginEngine, null);
  assert.equal(snap.selectedAppDefaultRoute?.harness, 'claude');
  assert.equal(snap.selectedAppDefaultRoute?.model, 'claude-opus-4-8');
  assert.equal(snap.selectedAppDefaultRoute?.modelGroup, 'group-local');
});

test('switching accounts isolates defaults with zero cross-account leakage', async t => {
  t.after(async () => {
    await resetOwner('owner-beta');
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');
  await resetOwner('owner-beta');

  configureHostOwner({ userDataDir: profile, ownerId: 'owner-alpha' });
  await importHostNewMakerDefaultsFromWindow({
    permissionMode: 'bypassPermissions',
    lastByVendor: { cc: { model: 'alpha-only-model', effort: 'max', providerId: 'anthropic' } },
    worktreeEnabled: false,
  });

  configureHostOwner({ userDataDir: profile, ownerId: 'owner-beta' });
  assert.equal((await getHostNewMakerDraftSnapshot()).lastByVendor.cc?.model, undefined);

  const betaDraft = await importHostNewMakerDefaultsFromWindow({
    permissionMode: 'auto',
    lastByVendor: { codex: { model: 'beta-only-model', effort: 'low', providerId: 'openai' } },
    worktreeEnabled: true,
  });
  assert.equal(betaDraft.snapshot.lastByVendor.cc, undefined);
  assert.equal(betaDraft.snapshot.lastByVendor.codex?.model, 'beta-only-model');

  configureHostOwner({ userDataDir: profile, ownerId: 'owner-alpha' });
  assert.equal((await getHostNewMakerDraftSnapshot()).lastByVendor.cc?.model, 'alpha-only-model');
  assert.equal((await getHostNewMakerDraftSnapshot()).lastByVendor.codex, undefined);
});

test('write hold and pending owner boundary refuse default import and sync without writing files or markers', async t => {
  let endBoundary: (() => void) | null = null;
  t.after(async () => {
    endBoundary?.();
    endBoundary = null;
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  const draftPath = ownerScopedPath('host-new-maker-defaults.json');
  const refuseWrite = () => throwIpcError('PRECONDITION_FAILED', 'Host writes are held');

  await assert.rejects(
    importHostNewMakerDefaultsFromWindow({ permissionMode: 'bypassPermissions' }, refuseWrite),
    /Host writes are held/,
  );
  assert.equal(fs.existsSync(draftPath), false);

  await assert.rejects(
    syncHostNewMakerDefaultsFromWindow({ permissionMode: 'bypassPermissions' }, refuseWrite),
    /Host writes are held/,
  );
  assert.equal(fs.existsSync(draftPath), false);

  endBoundary = beginAppSessionBoundary();
  await assert.rejects(
    importHostNewMakerDefaultsFromWindow({ permissionMode: 'bypassPermissions' }),
    /PRECONDITION_FAILED/,
  );
  assert.equal(fs.existsSync(draftPath), false);
  endBoundary();
  endBoundary = null;
});

test('complete Host draft snapshots always carry explicit empty values for every field', async t => {
  t.after(async () => {
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  const initial = await getHostNewMakerDraftSnapshot();
  assert.deepEqual(initial, {
    selectedRoute: null,
    selectedAppDefaultRoute: null,
    selectedOverlay: { modelGroupId: null, pluginModel: null },
    selectedModelGroup: null,
    permissionMode: null,
    selectedPluginEngine: null,
    lastByVendor: {},
    modelChosenByVendor: {},
    fastModeByModel: {},
    effortByModel: {},
    providerModelMemory: {},
    agentDeviceModelMemory: {},
    worktreeEnabled: true,
    worktreeMode: 'on-demand',
    worktreeCustomized: false,
    windowImported: false,
  });

  await importHostNewMakerDefaultsFromWindow({
    agentDeviceModelMemory: {
      'peer-mac-1': {
        'codex:openai': { effortByModel: { 'gpt-5-4': 'high' }, fastByModel: {}, thinkingByModel: {} },
      },
    },
  });
  const imported = await getHostNewMakerDraftSnapshot();
  assert.equal(imported.agentDeviceModelMemory['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4'], 'high');
  assert.equal(imported.selectedRoute, null);
  assert.equal(imported.selectedModelGroup, null);
  assert.equal(imported.selectedPluginEngine, null);

  const cleared = await syncHostNewMakerDefaultsFromWindow({
    lastByVendor: {},
    fastModeByModel: {},
    effortByModel: {},
    providerModelMemory: {},
    agentDeviceModelMemory: {},
    worktreeEnabled: true,
    worktreeMode: 'on-demand',
  });
  assert.deepEqual(cleared.agentDeviceModelMemory, {});
  assert.deepEqual(cleared.providerModelMemory, {});
  assert.equal(cleared.selectedModelGroup, null);
  assert.equal(cleared.selectedPluginEngine, null);
  resetHostDraftPreferencesReadCacheForTest();
  const reloaded = await getHostNewMakerDraftSnapshot();
  assert.deepEqual(reloaded.agentDeviceModelMemory, {});
  assert.deepEqual(reloaded.selectedOverlay, { modelGroupId: null, pluginModel: null });
});

test.after(() => {
  fs.rmSync(profile, { recursive: true, force: true });
});
