import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureUserDataDir, configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import { configureHostOwner } from './claude-auth.mjs';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-draft-preferences-'));
configureUserDataDir(profile);
configureAppDataDir(profile);
configureHostOwner({ userDataDir: profile, ownerId: 'draft-preferences-test' });
import {
  applyHostNewMakerDraftPref,
  applyHostNewMakerWorktreePref,
  getHostNewMakerDefaults,
  getHostNewMakerDraftSnapshot,
  importHostNewMakerDefaultsFromWindow,
  resetHostDraftPreferencesForTest,
  resetHostDraftPreferencesReadCacheForTest,
} from './remote-draft-preferences.ts';
import { applyNewMakerWorktreeBranchPreference, getNewMakerWorktreeBranchPreference } from './worktree-branch-preferences.ts';
import { getRemoteNewMakerDefaults } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.ts';

test('draft preferences update the shared defaults reader and preserve later choices', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(async () => { await resetHostDraftPreferencesForTest(); fs.rmSync(profile, { recursive: true, force: true }); });

  assert.equal((await getHostNewMakerDefaults('pi')).worktreeMode, 'on-demand');
  await applyHostNewMakerWorktreePref({ worktreeEnabled: false });
  assert.equal((await getHostNewMakerDefaults('pi')).worktreeEnabled, false);
  assert.equal((await getHostNewMakerDefaults('pi')).worktreeMode, undefined);
  await applyHostNewMakerWorktreePref({ worktreeEnabled: true, worktreeMode: 'on-demand' });
  assert.equal((await getHostNewMakerDefaults('pi')).worktreeMode, 'on-demand');
  const selected = await applyHostNewMakerDraftPref({
    agent: 'pi', providerId: 'inferx', modelId: 'kimi-k3.1-pro', active: true,
    markModelChoice: true, selectDraftAgent: true, effort: 'max', fast: true, thinking: false,
  });
  assert.equal(selected.model, 'kimi-k3.1-pro');
  assert.equal(selected.providerId, 'inferx');
  assert.equal(selected.effort, 'max');
  assert.equal(selected.fastMode, true);
  assert.equal(selected.modelChosenByUser, true);
  assert.equal(selected.selectedAgentKind, 'pi');
  assert.equal(selected.providerModelMemory['pi:*'].effortByModel['kimi-k3.1-pro'], 'max');
  assert.equal(selected.providerModelMemory['pi:*'].thinkingByModel['kimi-k3.1-pro'], false);
  const persisted = JSON.parse(fs.readFileSync(ownerScopedPath('host-new-maker-defaults.json'), 'utf8'));
  assert.equal(persisted.lastByVendor.pi.model, 'kimi-k3.1-pro');
  assert.equal(persisted.providerModelMemory['pi:*'].effortByModel['kimi-k3.1-pro'], 'max');

  const worktree = await applyHostNewMakerWorktreePref({ worktreeEnabled: true });
  assert.equal(worktree.pi.worktreeEnabled, true);
  assert.equal(worktree.pi.worktreeMode, undefined);

  const later = await applyHostNewMakerDraftPref({
    agent: 'pi', providerId: 'inferx', modelId: 'deepseek-flash', active: false, effort: 'low',
  });
  assert.equal(later.model, 'kimi-k3.1-pro', 'a memory-only update must not replace the selection');
  assert.equal(later.providerModelMemory['pi:*'].effortByModel['deepseek-flash'], 'low');
  assert.equal(getRemoteNewMakerDefaults('pi').worktreeEnabled, true);
});

test('the first read after a restart reloads persisted model and worktree preferences', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());
  await applyHostNewMakerDraftPref({
    agent: 'pi', providerId: 'inferx', modelId: 'kimi-k3.1-pro', active: true,
    markModelChoice: true, selectDraftAgent: true, effort: 'max', fast: true, thinking: false,
  });
  await applyHostNewMakerWorktreePref({ worktreeEnabled: true });

  configureHostOwner({ userDataDir: profile, ownerId: 'second-owner' });
  try {
    const other = await getHostNewMakerDefaults('pi');
    assert.equal(other.model, undefined);
    assert.equal(other.providerModelMemory?.['pi:*'], undefined);
    await applyHostNewMakerWorktreePref({ worktreeEnabled: false });
  } finally {
    configureHostOwner({ userDataDir: profile, ownerId: 'draft-preferences-test' });
  }
  resetHostDraftPreferencesReadCacheForTest();
  const selected = await getHostNewMakerDefaults('pi');
  assert.equal(selected.model, 'kimi-k3.1-pro');
  assert.equal(selected.providerId, 'inferx');
  assert.equal(selected.effort, 'max');
  assert.equal(selected.fastMode, true);
  assert.equal(selected.worktreeEnabled, true);
  assert.equal(selected.selectedAgentKind, 'pi');
  assert.equal(selected.providerModelMemory['pi:*'].thinkingByModel['kimi-k3.1-pro'], false);
});

test('draft preference validation rejects unsupported agents and missing model IDs', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());
  await assert.rejects(applyHostNewMakerDraftPref({ agent: 'other', modelId: 'm' }), /INVALID_PARAMS/);
  await assert.rejects(applyHostNewMakerDraftPref({ agent: 'pi', modelId: '' }), /INVALID_PARAMS/);
  await assert.rejects(applyHostNewMakerWorktreePref({ worktreeEnabled: 'yes' }), /INVALID_PARAMS/);
  await assert.rejects(
    applyHostNewMakerDraftPref({
      agent: 'claude-code', providerId: 'anthropic-sub-1', modelId: 'claude-opus-5-5', active: true,
      markModelChoice: true, agentDeviceId: 'share:40e7a801',
    }),
    /INVALID_PARAMS/,
  );
  assert.equal(getRemoteNewMakerDefaults('claude-code').model, undefined);
  assert.equal(getRemoteNewMakerDefaults('claude-code').selectedAgentDevice, undefined);
});

test('a draft write that does not mark a choice keeps the model the user chose', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());
  await applyHostNewMakerDraftPref({
    agent: 'pi', providerId: 'inferx', modelId: 'kimi-k3.1-pro', active: true, markModelChoice: true, effort: 'max',
  });
  const sameModel = await applyHostNewMakerDraftPref({
    agent: 'pi', providerId: 'inferx', modelId: 'kimi-k3.1-pro', active: true, markModelChoice: false, effort: 'low',
  });
  assert.equal(sameModel.modelChosenByUser, true, 'the choice mark survives an effort change');
  assert.equal(sameModel.model, 'kimi-k3.1-pro');
  assert.equal(sameModel.effort, 'low', 'an effort change on the chosen model applies');
  const otherModel = await applyHostNewMakerDraftPref({
    agent: 'pi', providerId: 'llmhub', modelId: 'deepseek-flash', active: true, markModelChoice: false, effort: 'high',
  });
  assert.equal(otherModel.modelChosenByUser, true);
  assert.equal(otherModel.model, 'kimi-k3.1-pro', 'an unmarked write never replaces the chosen model');
  assert.equal(otherModel.providerId, 'inferx', 'or its source');
  assert.equal(otherModel.effort, 'low', 'and the other model effort does not land on the chosen one');
});

test('overlapping preference writes are all kept, in order', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());
  await Promise.all([
    applyHostNewMakerDraftPref({ agent: 'pi', providerId: 'inferx', modelId: 'a', active: false, effort: 'low' }),
    applyHostNewMakerDraftPref({ agent: 'pi', providerId: 'inferx', modelId: 'b', active: false, effort: 'max' }),
    applyHostNewMakerWorktreePref({ worktreeEnabled: true }),
  ]);
  const persisted = JSON.parse(fs.readFileSync(ownerScopedPath('host-new-maker-defaults.json'), 'utf8'));
  assert.deepEqual(persisted.effortByModel, { a: 'low', b: 'max' });
  assert.equal(persisted.worktreeEnabled, true);

  const repo = path.join(profile, 'branch-repo');
  const before = (await getNewMakerWorktreeBranchPreference(repo))?.revision ?? 0;
  const [first, second] = await Promise.all([
    applyNewMakerWorktreeBranchPreference({ baseRepo: repo, sourceBranch: 'main' }),
    applyNewMakerWorktreeBranchPreference({ baseRepo: repo, sourceBranch: 'dev' }),
  ]);
  assert.deepEqual([first.revision, second.revision], [before + 1, before + 2]);
  assert.equal((await getNewMakerWorktreeBranchPreference(repo)).sourceBranch, 'dev');
});

test('persists and clears local custom modelGroup defaults across restarts and rejects invalid shapes', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());

  const setRoute = await applyHostNewMakerDraftPref({
    active: true,
    modelGroup: { type: 'route', id: 'route-fast' },
  });
  assert.deepEqual(setRoute.selectedModelGroup, { type: 'route', id: 'route-fast' });

  resetHostDraftPreferencesReadCacheForTest();
  const reloaded = await getHostNewMakerDefaults('pi');
  assert.deepEqual(reloaded.selectedModelGroup, { type: 'route', id: 'route-fast' });

  const builtIn = await applyHostNewMakerDraftPref({
    agent: 'codex',
    providerId: 'openai',
    modelId: 'gpt-5.4',
    active: true,
    markModelChoice: true,
    modelGroup: null,
  });
  assert.equal(builtIn.model, 'gpt-5.4');
  assert.equal(builtIn.selectedModelGroup, null);

  resetHostDraftPreferencesReadCacheForTest();
  assert.equal((await getHostNewMakerDefaults('claude-code')).selectedModelGroup, null);

  await assert.rejects(
    applyHostNewMakerDraftPref({ active: false, modelGroup: { type: 'route', id: 'route-fast' } }),
    /INVALID_PARAMS/,
  );
  await assert.rejects(
    applyHostNewMakerDraftPref({
      agent: 'pi', modelId: 'm1', active: true, taskProviderId: 'p1', modelGroup: null,
    }),
    /INVALID_PARAMS/,
  );
  const expandedAttached = await applyHostNewMakerDraftPref({
    active: true,
    modelGroup: { type: 'route', id: 'src:merged:opus' },
  });
  assert.deepEqual(expandedAttached.selectedModelGroup, { type: 'route', id: 'src:merged:opus' });
  resetHostDraftPreferencesReadCacheForTest();
  assert.deepEqual(
    (await getHostNewMakerDefaults('claude-code')).selectedModelGroup,
    { type: 'route', id: 'src:merged:opus' },
  );

  const acpWithExpanded = await applyHostNewMakerDraftPref({
    agent: 'acp',
    providerId: 'acp-plugin:agy-plugin:agy',
    modelId: 'gemini-4-neon',
    active: true,
    modelGroup: { type: 'route', id: 'src:merged:neon' },
  });
  assert.deepEqual(acpWithExpanded.selectedModelGroup, { type: 'route', id: 'src:merged:neon' });
  assert.equal(acpWithExpanded.selectedPluginEngine?.modelId, 'gemini-4-neon');

  await applyHostNewMakerDraftPref({
    active: true,
    modelGroup: { type: 'route', id: 'src:merged:neon' },
  });
  resetHostDraftPreferencesReadCacheForTest();
  const reloadedAcpWithExpanded = await getHostNewMakerDefaults('claude-code');
  assert.deepEqual(reloadedAcpWithExpanded.selectedModelGroup, { type: 'route', id: 'src:merged:neon' });
  assert.equal(reloadedAcpWithExpanded.selectedPluginEngine?.modelId, 'gemini-4-neon');

  await assert.rejects(
    applyHostNewMakerDraftPref({ active: true, modelGroup: { type: 'route', id: 'auto:openai' } }),
    /INVALID_PARAMS/,
  );
  await assert.rejects(
    applyHostNewMakerDraftPref({ active: true, modelGroup: { type: 'route', id: 'route-fast', deviceId: 'pc-2' } }),
    /INVALID_PARAMS/,
  );
});

test('persists selectedPluginEngine across restarts, clears on mutually exclusive choices, and validates ACP writes', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());

  await applyHostNewMakerDraftPref({
    active: true,
    modelGroup: { type: 'route', id: 'route-fast' },
  });

  const acpSelected = await applyHostNewMakerDraftPref({
    agent: 'acp',
    providerId: 'acp-plugin:agy-plugin:agy',
    modelId: 'gemini-3-pro',
    effort: 'high',
    deviceId: 'studio-mac',
    active: true,
  });
  assert.deepEqual(acpSelected.selectedPluginEngine, {
    providerId: 'acp-plugin:agy-plugin:agy',
    modelId: 'gemini-3-pro',
    effort: 'high',
    deviceId: 'studio-mac',
  });
  assert.equal(acpSelected.selectedModelGroup, null, 'selecting a plugin engine clears selectedModelGroup');

  resetHostDraftPreferencesReadCacheForTest();
  const reloadedCodex = await getHostNewMakerDefaults('codex');
  assert.deepEqual(reloadedCodex.selectedPluginEngine, {
    providerId: 'acp-plugin:agy-plugin:agy',
    modelId: 'gemini-3-pro',
    effort: 'high',
    deviceId: 'studio-mac',
  });

  const speedPref = { agent: 'acp', providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro', deviceId: 'studio-mac', active: true };
  await applyHostNewMakerDraftPref({ ...speedPref, fast: 'ultrafast' });
  await applyHostNewMakerDraftPref({ ...speedPref, effort: 'low' });
  await applyHostNewMakerDraftPref({ active: true, permissionMode: 'auto' });
  resetHostDraftPreferencesReadCacheForTest();
  const speedReloaded = await getHostNewMakerDefaults('codex');
  assert.deepEqual(speedReloaded.selectedPluginEngine, {
    providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro', permissionMode: 'auto', effort: 'low', fastMode: 'ultrafast', deviceId: 'studio-mac',
  });
  const speedReset = await applyHostNewMakerDraftPref({ ...speedPref, fast: false });
  assert.equal(speedReset.selectedPluginEngine.fastMode, undefined);
  await assert.rejects(applyHostNewMakerDraftPref({ ...speedPref, fast: 'turbo' }), /INVALID_PARAMS/);

  const builtIn = await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    providerId: 'anthropic',
    modelId: 'claude-opus-4-6',
    active: true,
    markModelChoice: true,
    selectDraftAgent: true,
    modelGroup: null,
  });
  assert.equal(builtIn.selectedPluginEngine, null);
  assert.equal(builtIn.model, 'claude-opus-4-6');

  await applyHostNewMakerDraftPref({
    agent: 'acp',
    providerId: 'acp-plugin:agy-plugin:agy',
    modelId: 'gemini-3-pro',
    active: true,
  });
  const routeSwitch = await applyHostNewMakerDraftPref({
    active: true,
    modelGroup: { type: 'route', id: 'route-fast' },
  });
  assert.deepEqual(routeSwitch.selectedModelGroup, { type: 'route', id: 'route-fast' });
  assert.equal(routeSwitch.selectedPluginEngine, null);

  await assert.rejects(
    applyHostNewMakerDraftPref({ agent: 'acp', providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro', active: false }),
    /INVALID_PARAMS/,
  );
  await assert.rejects(
    applyHostNewMakerDraftPref({ agent: 'acp', providerId: 'anthropic', modelId: 'gemini-3-pro', active: true }),
    /INVALID_PARAMS/,
  );
  await assert.rejects(
    applyHostNewMakerDraftPref({ agent: 'acp', providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro', effort: 'bogus', active: true }),
    /INVALID_PARAMS/,
  );
  await assert.rejects(
    applyHostNewMakerDraftPref({ agent: 'acp', providerId: 'acp-plugin:agy-plugin:agy', modelId: 'gemini-3-pro', taskProviderId: 'p1', active: true }),
    /INVALID_PARAMS/,
  );
});

test('persists standalone and combined permissionMode across restarts and applies vendor compatibility', async () => {
  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    providerId: 'anthropic',
    modelId: 'claude-opus-4-6',
    active: true,
    markModelChoice: true,
  });
  await applyHostNewMakerDraftPref({
    agent: 'codex',
    providerId: 'openai',
    modelId: 'gpt-5.4',
    active: true,
    markModelChoice: true,
  });
  await applyHostNewMakerDraftPref({
    agent: 'acp',
    providerId: 'acp-plugin:agy-plugin:agy',
    modelId: 'gemini-3-pro',
    active: true,
  });

  const bypass = await applyHostNewMakerDraftPref({
    active: true,
    permissionMode: 'bypassPermissions',
  });
  assert.equal(bypass.permissionMode, 'bypassPermissions');
  assert.equal(bypass.selectedPluginEngine?.permissionMode, 'bypassPermissions');

  resetHostDraftPreferencesReadCacheForTest();
  assert.equal((await getHostNewMakerDefaults('claude-code')).permissionMode, 'bypassPermissions');
  assert.equal((await getHostNewMakerDefaults('codex')).permissionMode, 'bypassPermissions');
  assert.equal((await getHostNewMakerDefaults('pi')).permissionMode, 'bypassPermissions');
  assert.equal((await getHostNewMakerDefaults('codex')).selectedPluginEngine?.permissionMode, 'bypassPermissions');

  await applyHostNewMakerDraftPref({
    agent: 'acp',
    providerId: 'acp-plugin:agy-plugin:agy',
    modelId: 'gemini-4-neon',
    active: true,
  });
  assert.equal((await getHostNewMakerDefaults('claude-code')).selectedPluginEngine?.permissionMode, 'bypassPermissions');

  await applyHostNewMakerDraftPref({
    active: true,
    permissionMode: 'acceptEdits',
  });
  resetHostDraftPreferencesReadCacheForTest();
  assert.equal((await getHostNewMakerDefaults('claude-code')).permissionMode, 'acceptEdits');
  assert.equal((await getHostNewMakerDefaults('codex')).permissionMode, 'ask');
  assert.equal((await getHostNewMakerDefaults('pi')).permissionMode, 'ask');
  assert.equal((await getHostNewMakerDefaults('claude-code')).selectedPluginEngine?.permissionMode, 'acceptEdits');

  await assert.rejects(
    applyHostNewMakerDraftPref({ active: false, permissionMode: 'bypassPermissions' }),
    /INVALID_PARAMS/,
  );
  await assert.rejects(
    applyHostNewMakerDraftPref({ active: true, permissionMode: 'plan' }),
    /INVALID_PARAMS/,
  );
  await assert.rejects(
    applyHostNewMakerDraftPref({ active: true, permissionMode: 'bogus' }),
    /INVALID_PARAMS/,
  );
  await assert.rejects(
    applyHostNewMakerDraftPref({
      agent: 'claude-code',
      providerId: 'anthropic',
      modelId: 'claude-opus-4-6',
      active: true,
      taskProviderId: 'p1',
      permissionMode: 'bypassPermissions',
    }),
    /INVALID_PARAMS/,
  );

  const diskPath = ownerScopedPath('host-new-maker-defaults.json');
  fs.mkdirSync(path.dirname(diskPath), { recursive: true });
  fs.writeFileSync(diskPath, JSON.stringify({
    permissionMode: 'plan',
    selectedPluginEngine: {
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-4-neon',
      permissionMode: 'plan',
    },
    lastByVendor: {
      cc: { model: 'claude-opus-4-6', permissionMode: 'plan' },
      codex: { model: 'gpt-5.4', permissionMode: 'acceptEdits' },
      pi: { model: 'kimi-k3.1-pro', permissionMode: 'bogus' },
    },
    fastModeByModel: {},
    effortByModel: {},
  }));
  resetHostDraftPreferencesReadCacheForTest();
  assert.equal((await getHostNewMakerDefaults('claude-code')).permissionMode, undefined);
  assert.equal((await getHostNewMakerDefaults('claude-code')).selectedPluginEngine?.permissionMode, undefined);
  assert.equal((await getHostNewMakerDefaults('codex')).permissionMode, 'ask');
  assert.equal((await getHostNewMakerDefaults('pi')).permissionMode, undefined);
});

test('worktree branch preferences keep trailing-space POSIX repositories apart', async () => {
  const plain = '/srv/draft-preferences-space';
  const spaced = `${plain} `;
  await applyNewMakerWorktreeBranchPreference({ baseRepo: plain, sourceBranch: 'main' }, () => {});
  assert.equal(await getNewMakerWorktreeBranchPreference(spaced), null);
  const applied = await applyNewMakerWorktreeBranchPreference({ baseRepo: spaced, sourceBranch: 'release/space' }, () => {});
  assert.equal(applied.baseRepo, path.resolve(spaced));
  assert.equal((await getNewMakerWorktreeBranchPreference(plain)).sourceBranch, 'main');
  assert.equal((await getNewMakerWorktreeBranchPreference(spaced)).sourceBranch, 'release/space');
});

test('explicit built-in draft agent selection clears imported selectedOverlay.pluginModel', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());

  await importHostNewMakerDefaultsFromWindow({
    selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
    selectedOverlay: {
      modelGroupId: null,
      pluginModel: { pluginId: 'plugin-alpha', modelId: 'alpha-1' },
    },
    lastByVendor: {
      cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
    },
  });
  const imported = await getHostNewMakerDraftSnapshot();
  assert.deepEqual(imported.selectedOverlay?.pluginModel, { pluginId: 'plugin-alpha', modelId: 'alpha-1' });

  await applyHostNewMakerDraftPref({
    agent: 'codex',
    providerId: 'openai',
    modelId: 'gpt-5.4',
    active: true,
    markModelChoice: true,
    selectDraftAgent: true,
  });
  const updated = await getHostNewMakerDraftSnapshot();
  assert.equal(updated.selectedRoute?.harness, 'codex');
  assert.equal(updated.selectedRoute?.model, 'gpt-5.4');
  assert.equal(updated.selectedOverlay?.pluginModel, null);
});

test('explicit model change on the selected built-in harness updates both routes without selectDraftAgent', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());

  await importHostNewMakerDefaultsFromWindow({
    selectedRoute: {
      harness: 'claude',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
    },
    selectedAppDefaultRoute: {
      harness: 'claude',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
    },
    lastByVendor: {
      cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
    },
    modelChosenByVendor: { cc: true },
  });

  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    providerId: 'openrouter',
    modelId: 'claude-opus-4-6',
    active: true,
    markModelChoice: true,
    effort: 'high',
    fast: true,
    modelGroup: null,
  });

  const updated = await getHostNewMakerDraftSnapshot();
  assert.equal(updated.lastByVendor.cc?.model, 'claude-opus-4-6');
  assert.equal(updated.selectedRoute?.harness, 'claude');
  assert.equal(updated.selectedRoute?.model, 'claude-opus-4-6');
  assert.equal(updated.selectedRoute?.providerId, 'openrouter');
  assert.equal(updated.selectedRoute?.effort, 'high');
  assert.equal(updated.selectedRoute?.fastMode, true);
  assert.equal(updated.selectedAppDefaultRoute?.harness, 'claude');
  assert.equal(updated.selectedAppDefaultRoute?.model, 'claude-opus-4-6');
  assert.equal(updated.selectedAppDefaultRoute?.providerId, 'openrouter');
  assert.equal(updated.selectedAppDefaultRoute?.effort, 'high');
  assert.equal(updated.selectedAppDefaultRoute?.fastMode, true);

  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    modelId: 'claude-haiku-4-5',
    active: true,
    markModelChoice: true,
    effort: 'low',
    fast: false,
  });

  const official = await getHostNewMakerDraftSnapshot();
  assert.equal(official.selectedRoute?.model, 'claude-haiku-4-5');
  assert.equal(official.selectedRoute?.providerId ?? null, null);
  assert.equal(official.selectedRoute?.effort, 'low');
  assert.equal(official.selectedRoute?.fastMode ?? false, false);
  assert.equal(official.selectedAppDefaultRoute?.model, 'claude-haiku-4-5');
  assert.equal(official.selectedAppDefaultRoute?.providerId ?? null, null);
});

test('model updates without selectDraftAgent leave routes untouched for other harness, remote device, taskProviderId, or plugin engine', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());

  await importHostNewMakerDefaultsFromWindow({
    selectedRoute: {
      harness: 'codex',
      providerId: 'openai',
      model: 'gpt-5.4',
      effort: 'medium',
      fastMode: false,
    },
    selectedAppDefaultRoute: {
      harness: 'codex',
      providerId: 'openai',
      model: 'gpt-5.4',
      effort: 'medium',
      fastMode: false,
    },
    lastByVendor: {
      cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
      codex: { model: 'gpt-5.4', effort: 'medium', providerId: 'openai' },
    },
    modelChosenByVendor: { cc: true, codex: true },
  });

  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    providerId: 'openrouter',
    modelId: 'claude-opus-4-6',
    active: true,
    markModelChoice: true,
    effort: 'high',
    fast: true,
  });
  const afterOtherHarness = await getHostNewMakerDraftSnapshot();
  assert.equal(afterOtherHarness.lastByVendor.cc?.model, 'claude-opus-4-6');
  assert.equal(afterOtherHarness.selectedRoute?.harness, 'codex');
  assert.equal(afterOtherHarness.selectedRoute?.model, 'gpt-5.4');
  assert.equal(afterOtherHarness.selectedAppDefaultRoute?.harness, 'codex');
  assert.equal(afterOtherHarness.selectedAppDefaultRoute?.model, 'gpt-5.4');

  await applyHostNewMakerDraftPref({
    agent: 'codex',
    providerId: 'openai-alt',
    modelId: 'gpt-5.4-mini',
    active: true,
    markModelChoice: true,
    taskProviderId: 'task-only-provider',
    effort: 'low',
  });
  const afterTaskProvider = await getHostNewMakerDraftSnapshot();
  assert.equal(afterTaskProvider.selectedRoute?.model, 'gpt-5.4');
  assert.equal(afterTaskProvider.selectedAppDefaultRoute?.model, 'gpt-5.4');

  await resetHostDraftPreferencesForTest();
  await importHostNewMakerDefaultsFromWindow({
    selectedRoute: {
      harness: 'claude',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
    },
    selectedAppDefaultRoute: {
      harness: 'claude',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      agentDeviceId: 'peer-mac-1',
      effort: 'medium',
      fastMode: false,
    },
    lastByVendor: {
      cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
    },
    modelChosenByVendor: { cc: true },
  });

  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    providerId: 'openrouter',
    modelId: 'claude-opus-4-6',
    active: true,
    markModelChoice: true,
    effort: 'high',
    fast: true,
  });
  const afterRemoteDevice = await getHostNewMakerDraftSnapshot();
  assert.equal(afterRemoteDevice.selectedRoute?.model, 'claude-sonnet-4-6');
  assert.equal(afterRemoteDevice.selectedAppDefaultRoute?.agentDeviceId, 'peer-mac-1');
  assert.equal(afterRemoteDevice.selectedAppDefaultRoute?.model, 'claude-sonnet-4-6');

  await resetHostDraftPreferencesForTest();
  await importHostNewMakerDefaultsFromWindow({
    selectedRoute: {
      harness: 'claude',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
    },
    selectedPluginEngine: {
      providerId: 'acp-plugin:agy-plugin:agy',
      modelId: 'gemini-3-pro',
    },
    selectedAppDefaultRoute: {
      harness: 'acp',
      providerId: 'acp-plugin:agy-plugin:agy',
      model: 'gemini-3-pro',
    },
    lastByVendor: {
      cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
    },
    modelChosenByVendor: { cc: true },
  });

  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    providerId: 'openrouter',
    modelId: 'claude-opus-4-6',
    active: true,
    markModelChoice: true,
    effort: 'high',
    fast: true,
  });
  const afterPluginEngine = await getHostNewMakerDraftSnapshot();
  assert.equal(afterPluginEngine.selectedPluginEngine?.modelId, 'gemini-3-pro');
  assert.equal(afterPluginEngine.selectedRoute?.model, 'claude-sonnet-4-6');
  assert.equal(afterPluginEngine.selectedAppDefaultRoute?.harness, 'acp');
  assert.equal(afterPluginEngine.selectedAppDefaultRoute?.model, 'gemini-3-pro');
});

test('same-model effort or fast tuning without providerId preserves providerId and pluginModel overlay across lastByVendor and both routes', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());

  await importHostNewMakerDefaultsFromWindow({
    selectedRoute: {
      harness: 'claude',
      providerId: 'openrouter',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
    },
    selectedAppDefaultRoute: {
      harness: 'claude',
      providerId: 'openrouter',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
    },
    selectedOverlay: {
      modelGroupId: null,
      pluginModel: { pluginId: 'plugin-alpha', modelId: 'alpha-1' },
    },
    lastByVendor: {
      cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'openrouter' },
    },
    modelChosenByVendor: { cc: true },
  });

  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    active: true,
    effort: 'high',
  });

  const afterEffort = await getHostNewMakerDraftSnapshot();
  assert.equal(afterEffort.lastByVendor.cc?.providerId, 'openrouter');
  assert.equal(afterEffort.selectedRoute?.providerId, 'openrouter');
  assert.equal(afterEffort.selectedRoute?.effort, 'high');
  assert.equal(afterEffort.selectedAppDefaultRoute?.providerId, 'openrouter');
  assert.equal(afterEffort.selectedAppDefaultRoute?.effort, 'high');
  assert.deepEqual(afterEffort.selectedOverlay?.pluginModel, { pluginId: 'plugin-alpha', modelId: 'alpha-1' });

  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    active: true,
    markModelChoice: true,
    fast: true,
  });

  const afterFast = await getHostNewMakerDraftSnapshot();
  assert.equal(afterFast.lastByVendor.cc?.providerId, 'openrouter');
  assert.equal(afterFast.selectedRoute?.providerId, 'openrouter');
  assert.equal(afterFast.selectedRoute?.effort, 'high');
  assert.equal(afterFast.selectedRoute?.fastMode, true);
  assert.equal(afterFast.selectedAppDefaultRoute?.providerId, 'openrouter');
  assert.equal(afterFast.selectedAppDefaultRoute?.fastMode, true);
  assert.deepEqual(afterFast.selectedOverlay?.pluginModel, { pluginId: 'plugin-alpha', modelId: 'alpha-1' });
});

test('explicit model change on selected built-in harness without selectDraftAgent clears imported selectedOverlay.pluginModel', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());

  await importHostNewMakerDefaultsFromWindow({
    selectedRoute: {
      harness: 'claude',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
    },
    selectedAppDefaultRoute: {
      harness: 'claude',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
    },
    selectedOverlay: {
      modelGroupId: null,
      pluginModel: { pluginId: 'plugin-alpha', modelId: 'alpha-1' },
    },
    lastByVendor: {
      cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
    },
    modelChosenByVendor: { cc: true },
  });

  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    providerId: 'openrouter',
    modelId: 'claude-opus-4-6',
    active: true,
    markModelChoice: true,
    effort: 'high',
  });

  const updated = await getHostNewMakerDraftSnapshot();
  assert.equal(updated.selectedRoute?.model, 'claude-opus-4-6');
  assert.equal(updated.selectedRoute?.providerId, 'openrouter');
  assert.equal(updated.selectedAppDefaultRoute?.model, 'claude-opus-4-6');
  assert.equal(updated.selectedOverlay?.pluginModel, null);
});

test('mobile official-provider selection with empty providerId updates model, switches same model back to official, and keeps third-party provider on effort-only tuning', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());

  await importHostNewMakerDefaultsFromWindow({
    selectedRoute: {
      harness: 'claude',
      providerId: 'openrouter',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
    },
    selectedAppDefaultRoute: {
      harness: 'claude',
      providerId: 'openrouter',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      fastMode: false,
    },
    selectedOverlay: {
      modelGroupId: null,
      pluginModel: { pluginId: 'plugin-alpha', modelId: 'alpha-1' },
    },
    lastByVendor: {
      cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'openrouter' },
    },
    modelChosenByVendor: { cc: true },
  });

  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    providerId: '',
    modelId: 'claude-sonnet-4-6',
    active: true,
    markModelChoice: false,
    effort: 'high',
    fast: true,
  });

  const afterTune = await getHostNewMakerDraftSnapshot();
  assert.equal(afterTune.lastByVendor.cc?.model, 'claude-sonnet-4-6');
  assert.equal(afterTune.lastByVendor.cc?.providerId, 'openrouter');
  assert.equal(afterTune.lastByVendor.cc?.effort, 'high');
  assert.equal(afterTune.selectedRoute?.providerId, 'openrouter');
  assert.equal(afterTune.selectedRoute?.effort, 'high');
  assert.equal(afterTune.selectedRoute?.fastMode, true);
  assert.equal(afterTune.selectedAppDefaultRoute?.providerId, 'openrouter');
  assert.equal(afterTune.selectedAppDefaultRoute?.effort, 'high');
  assert.equal(afterTune.selectedAppDefaultRoute?.fastMode, true);
  assert.deepEqual(afterTune.selectedOverlay?.pluginModel, { pluginId: 'plugin-alpha', modelId: 'alpha-1' });
  assert.equal(Object.prototype.hasOwnProperty.call(afterTune.providerModelMemory ?? {}, 'claude-code:'), false);

  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    providerId: '',
    modelId: 'claude-sonnet-4-6',
    active: true,
    markModelChoice: true,
    effort: 'medium',
    fast: false,
    modelGroup: null,
  });

  const afterSwitchToOfficial = await getHostNewMakerDraftSnapshot();
  assert.equal(afterSwitchToOfficial.lastByVendor.cc?.model, 'claude-sonnet-4-6');
  assert.equal(afterSwitchToOfficial.lastByVendor.cc?.providerId ?? null, null);
  assert.equal(afterSwitchToOfficial.selectedRoute?.model, 'claude-sonnet-4-6');
  assert.equal(afterSwitchToOfficial.selectedRoute?.providerId ?? null, null);
  assert.equal(afterSwitchToOfficial.selectedAppDefaultRoute?.model, 'claude-sonnet-4-6');
  assert.equal(afterSwitchToOfficial.selectedAppDefaultRoute?.providerId ?? null, null);
  assert.equal(afterSwitchToOfficial.selectedOverlay?.pluginModel, null);

  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    providerId: '',
    modelId: 'claude-opus-4-6',
    active: true,
    markModelChoice: true,
    effort: 'max',
    fast: true,
    modelGroup: null,
  });

  const afterAnotherOfficialModel = await getHostNewMakerDraftSnapshot();
  assert.equal(afterAnotherOfficialModel.lastByVendor.cc?.model, 'claude-opus-4-6');
  assert.equal(afterAnotherOfficialModel.lastByVendor.cc?.providerId ?? null, null);
  assert.equal(afterAnotherOfficialModel.selectedRoute?.model, 'claude-opus-4-6');
  assert.equal(afterAnotherOfficialModel.selectedRoute?.providerId ?? null, null);
  assert.equal(afterAnotherOfficialModel.selectedRoute?.effort, 'max');
  assert.equal(afterAnotherOfficialModel.selectedRoute?.fastMode, true);
  assert.equal(afterAnotherOfficialModel.selectedAppDefaultRoute?.model, 'claude-opus-4-6');
  assert.equal(afterAnotherOfficialModel.selectedAppDefaultRoute?.providerId ?? null, null);
  assert.equal(afterAnotherOfficialModel.selectedAppDefaultRoute?.effort, 'max');
  assert.equal(afterAnotherOfficialModel.selectedAppDefaultRoute?.fastMode, true);
});

test('remote desktop pushActiveDraftPref with empty providerId persists official provider and non-active empty providerId still fails', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());

  await importHostNewMakerDefaultsFromWindow({
    selectedRoute: {
      harness: 'codex',
      providerId: 'openai-custom',
      model: 'gpt-5.4',
      effort: 'medium',
      fastMode: false,
    },
    selectedAppDefaultRoute: {
      harness: 'codex',
      providerId: 'openai-custom',
      model: 'gpt-5.4',
      effort: 'medium',
      fastMode: false,
    },
    selectedOverlay: {
      modelGroupId: null,
      pluginModel: { pluginId: 'plugin-alpha', modelId: 'alpha-1' },
    },
    lastByVendor: {
      cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'openrouter' },
      codex: { model: 'gpt-5.4', effort: 'medium', providerId: 'openai-custom' },
    },
    modelChosenByVendor: { cc: true, codex: true },
  });

  await applyHostNewMakerDraftPref({
    agent: 'claude-code',
    providerId: '',
    modelId: 'claude-sonnet-4-6',
    active: true,
    markModelChoice: true,
    selectDraftAgent: true,
    modelGroup: null,
    effort: 'high',
    fast: true,
  });

  const updated = await getHostNewMakerDraftSnapshot();
  assert.equal(updated.lastByVendor.cc?.model, 'claude-sonnet-4-6');
  assert.equal(updated.lastByVendor.cc?.providerId ?? null, null);
  assert.equal(updated.selectedRoute?.harness, 'claude');
  assert.equal(updated.selectedRoute?.model, 'claude-sonnet-4-6');
  assert.equal(updated.selectedRoute?.providerId ?? null, null);
  assert.equal(updated.selectedRoute?.effort, 'high');
  assert.equal(updated.selectedRoute?.fastMode, true);
  assert.equal(updated.selectedAppDefaultRoute?.harness, 'claude');
  assert.equal(updated.selectedAppDefaultRoute?.model, 'claude-sonnet-4-6');
  assert.equal(updated.selectedAppDefaultRoute?.providerId ?? null, null);
  assert.equal(updated.selectedOverlay?.pluginModel, null);
  assert.equal(Object.prototype.hasOwnProperty.call(updated.providerModelMemory ?? {}, 'claude-code:'), false);

  await assert.rejects(
    applyHostNewMakerDraftPref({
      agent: 'claude-code',
      providerId: '',
      modelId: 'claude-sonnet-4-6',
      active: false,
      effort: 'low',
    }),
    /providerId required/,
  );
  await assert.rejects(
    applyHostNewMakerDraftPref({
      agent: 'claude-code',
      providerId: '   ',
      modelId: 'claude-sonnet-4-6',
      active: false,
      effort: 'low',
    }),
    /providerId required/,
  );
  await assert.rejects(
    applyHostNewMakerDraftPref({
      agent: 'claude-code',
      providerId: 123,
      modelId: 'claude-sonnet-4-6',
      active: true,
      markModelChoice: true,
    }),
    /providerId must be string/,
  );
});
