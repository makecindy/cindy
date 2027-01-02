import fs from 'node:fs';
import path from 'node:path';

import {
  SETUP_MIGRATION_SECRETS_KEY,
  type SetupMigrationResult,
} from '../../shared/setupMigration.js';
import { collaborationPortableOptions } from '../maker-host/collaborationSettingsStoreCore.js';
import type { SetupApplyDeps, SetupApplyInput } from './apply.js';
import type { SetupReadBack } from './setupExecutionCore.js';
import { completePortableSettingsValues, splitSettingsValues } from './plan.js';

export function canonicalSkillPath(rawPath: string): string {
  try {
    return fs.realpathSync.native(rawPath);
  } catch {
    return path.resolve(rawPath);
  }
}

export interface ResumedSkillDisable {
  absolutePath: string;
  version: string | null;
  catalogScope: string | null;
}

export interface ResumedPluginDisable {
  instanceKey: string;
  pluginId: string | undefined;
  version: string | undefined;
  approval: string;
}

export function settingsValuesForImport(id: string, values: Record<string, unknown>) {
  return id === 'collaboration' ? collaborationPortableOptions.filter(values) : completePortableSettingsValues(id, values);
}

export async function reconcileSetupSelection(input: SetupApplyInput, deps: SetupApplyDeps) {
  const { plan, snapshot } = input;
  const keys = new Set(input.keys);
  const results: SetupMigrationResult[] = [];
  const targets = new Map<string, string>();
  const execution = deps.execution;
  const resumedSettings = new Map<string, Record<string, unknown>>();
  const resumedSkills = new Map<string, ResumedSkillDisable>();
  const resumedPlugins = new Map<string, ResumedPluginDisable>();
  const blockedKeys = new Set<string>();
  if (!execution) return { keys, results, targets, resumedSettings, resumedSkills, resumedPlugins, blockedKeys };

  const handled = new Set<string>();
  async function reconcile(key: string, target: string, matches: SetupReadBack) {
    targets.set(key, target);
    targets.set('disable:' + key, target);
    if (!execution?.pending(key) || handled.has(key)) return;
    handled.add(key);
    keys.delete(key);
    let confirmed = false;
    try {
      confirmed = await execution.reconcile(key, target, matches);
    } catch {
      await execution.check();
    }
    if (!confirmed) blockedKeys.add(key);
    if (!input.keys.has(key)) return;
    if (confirmed && (resumedSettings.has(key) || resumedSkills.has(key) || resumedPlugins.has(key))) {
      keys.add(key);
      return;
    }
    results.push(confirmed ? { key, outcome: 'skipped' }
      : { key, outcome: 'failed', code: 'PRECONDITION_FAILED' });
  }

  for (const item of plan.skills) {
    if (!keys.has(item.key) && item.state !== 'present') continue;
    const target = JSON.stringify([item.catalogScope, item.version, item.enabledOnSource]);
    if (keys.has(item.key) && item.state === 'ready' && item.localTransfer && execution.pending(item.key)) {
      let resumed = false;
      try {
        resumed = await execution.resume(item.key, async () =>
          !await deps.findSkill(item.name, snapshot.skills.find((candidate) => candidate.name === item.name)));
      } catch {
        await execution.check();
      }
      if (resumed) {
        targets.set(item.key, target);
        targets.set('disable:' + item.key, target);
        continue;
      }
    }
    const canResumeDisable = !item.enabledOnSource && input.keys.has(item.key) && execution.importedAwaitingDisable(item.key);
    await reconcile(item.key, target, async () => {
      const skill = await deps.findSkill(item.name, snapshot.skills.find((candidate) => candidate.name === item.name));
      const unversionedLocal = item.catalogScope === null && item.version === null;
      if (!skill || skill.catalogScope !== item.catalogScope || !(skill.version === item.version || unversionedLocal)) return false;
      if (skill.enabled === item.enabledOnSource) return true;
      if (!canResumeDisable || !skill.enabled) return false;
      resumedSkills.set(item.key, {
        absolutePath: canonicalSkillPath(skill.absolutePath),
        version: skill.version ?? null,
        catalogScope: skill.catalogScope ?? null,
      });
      return 'resume';
    });
  }
  for (const item of plan.plugins) {
    if (!keys.has(item.key) && item.state !== 'present') continue;
    const currentGhost = execution.pending(item.key) ? deps.findGhost(item.ghostId, item.namespace) : null;
    const targetVersion = currentGhost?.version ?? item.version;
    const target = JSON.stringify([item.namespace, item.pluginId, targetVersion, item.enabledOnSource]);
    const canResumeDisable = !item.enabledOnSource && input.keys.has(item.key) && execution.importedAwaitingDisable(item.key);
    await reconcile(item.key, target, (_recorded, state) => {
      const ghost = deps.findGhost(item.ghostId, item.namespace);
      if (!ghost || !item.pluginId || ghost.pluginId !== item.pluginId) return false;
      if (ghost.version !== targetVersion) return false;
      if (!state?.targetVerified && ghost.version !== item.version) return false;
      if (ghost.enabled === item.enabledOnSource) return true;
      if (!canResumeDisable || !ghost.enabled) return false;
      resumedPlugins.set(item.key, {
        instanceKey: ghost.instanceKey,
        pluginId: ghost.pluginId,
        version: ghost.version,
        approval: ghost.approval,
      });
      return 'resume';
    });
  }
  for (const item of plan.settings) {
    if (!keys.has(item.key) && item.state !== 'present') continue;
    const source = snapshot.settings.find(group => group.id === item.id)?.values;
    const values = source && settingsValuesForImport(item.id, source);
    await reconcile(item.key, JSON.stringify(source ?? null), async recorded => {
      const group = deps.settingsGroup(item.id);
      if (!values || !Object.keys(values).length || !group) return false;
      let matchesLockedState = false;
      let previous: Record<string, unknown> | undefined;
      let edited = false;
      const changed = await group.applyPatch(local => {
        deps.assertCurrent();
        const { apply, kept } = splitSettingsValues(values, local);
        if (recorded) {
          const names = Object.keys(values).filter(name => recorded.has(name));
          edited = names.some(name => kept.includes(name));
          matchesLockedState = names.every(name => Object.hasOwn(local, name)) &&
            (!edited || (item.id === 'appShortcuts' && recorded.settled));
          if (matchesLockedState && Object.keys(apply).length) {
            previous = Object.fromEntries(names.map(name => [name, local[name]]));
          }
        } else {
          matchesLockedState = !Object.keys(apply).length && !kept.length;
        }
        return {};
      }, deps.assertCurrent);
      const confirmed = changed === false && matchesLockedState;
      if (confirmed && (previous || edited)) {
        if (previous) resumedSettings.set(item.key, previous);
        return 'resume';
      }
      return confirmed;
    });
  }
  for (const key of [...keys]) {
    if (resumedSettings.has(key) || resumedSkills.has(key) || resumedPlugins.has(key)) continue;
    if (execution.pending(key)) {
      keys.delete(key);
      blockedKeys.add(key);
      results.push({ key, outcome: 'failed', code: 'PRECONDITION_FAILED' });
    }
  }
  if (blockedKeys.has(SETUP_MIGRATION_SECRETS_KEY)) {
    for (const item of plan.providers) {
      if (!keys.has(item.key) || item.state !== 'ready') continue;
      if (item.provider.auth === 'oauth' || item.provider.auth === 'native') continue;
      if (item.provider.auth !== 'apiKey' && !item.provider.urlSecretsRemoved) continue;
      keys.delete(item.key);
      blockedKeys.add(item.key);
      results.push({ key: item.key, outcome: 'failed', code: 'PRECONDITION_FAILED' });
    }
    for (const item of plan.mcpServers) {
      if (!keys.has(item.key) || item.state !== 'ready' || !item.server.hasToken) continue;
      keys.delete(item.key);
      blockedKeys.add(item.key);
      results.push({ key: item.key, outcome: 'failed', code: 'PRECONDITION_FAILED' });
    }
  }
  return { keys, results, targets, resumedSettings, resumedSkills, resumedPlugins, blockedKeys };
}
