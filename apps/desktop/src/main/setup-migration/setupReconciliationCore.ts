import fs from 'node:fs';
import path from 'node:path';

import {
  SETUP_MIGRATION_SECRETS_KEY,
  type SetupMigrationResult,
} from '../../shared/setupMigration.js';
import type { SetupApplyDeps, SetupApplyInput } from './apply.js';
import type { SetupReconcileDecision, SetupReconcileState, SetupRecordedWrites } from './setupExecutionCore.js';
import { splitSettingsValues } from './plan.js';

export function canonicalSkillPath(rawPath: string): string {
  try {
    return fs.realpathSync.native(rawPath);
  } catch {
    return path.resolve(rawPath);
  }
}

export function skillReceiptFacts(
  absolutePath: string,
  version: string | null | undefined,
  folderHash?: string | null,
): string[] {
  return [
    'path:' + canonicalSkillPath(absolutePath),
    'version:' + (version ?? ''),
    'hash:' + (folderHash ?? ''),
  ];
}

export interface ResumedSkillDisable {
  absolutePath: string;
  version: string | null;
  catalogScope: string | null;
  folderHash: string | null;
}

export interface ResumedPluginDisable {
  instanceKey: string;
  pluginId: string | undefined;
  version: string | undefined;
  approval: string;
}

export async function reconcileSetupSelection(input: SetupApplyInput, deps: SetupApplyDeps) {
  const { plan, snapshot } = input;
  const keys = new Set(input.keys);
  const results: SetupMigrationResult[] = [];
  const targets = new Map<string, string>();
  const resumed = new Set<string>();
  const resumedSkills = new Map<string, ResumedSkillDisable>();
  const resumedPlugins = new Map<string, ResumedPluginDisable>();
  const blockedKeys = new Set<string>();
  const execution = deps.execution;
  if (!execution) return { keys, results, targets, resumed, resumedSkills, resumedPlugins, blockedKeys };

  const handled = new Set<string>();
  async function reconcile(key: string, target: string,
    matches: (recorded: SetupRecordedWrites | null, state: SetupReconcileState) => SetupReconcileDecision | Promise<SetupReconcileDecision>) {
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
    if (confirmed && resumed.has(key)) {
      keys.add(key);
      return;
    }
    results.push(confirmed ? { key, outcome: 'skipped' }
      : { key, outcome: 'failed', code: 'PRECONDITION_FAILED' });
  }

  for (const item of plan.skills) {
    if (!keys.has(item.key) && item.state !== 'present') continue;
    const target = JSON.stringify([item.catalogScope, item.version, item.enabledOnSource]);
    await reconcile(item.key, target, async (recorded, state) => {
      const skill = await deps.findSkill(item.name);
      if (!skill || skill.catalogScope !== item.catalogScope) return false;
      const skillVersion = skill.version ?? null;
      const skillPath = canonicalSkillPath(skill.absolutePath);
      const skillHash = skill.folderHash ?? null;
      const identityMatches = recorded
        ? recorded.has('path:' + skillPath) &&
          recorded.has('version:' + (skillVersion ?? '')) &&
          recorded.has('hash:' + (skillHash ?? ''))
        : skillVersion === item.version;
      if (!identityMatches) return false;
      if (skill.enabled === item.enabledOnSource) return true;
      if (!item.enabledOnSource && skill.enabled && state.canResumeDisable && recorded !== null && input.keys.has(item.key)) {
        resumed.add(item.key);
        resumedSkills.set(item.key, {
          absolutePath: skillPath,
          version: skillVersion,
          catalogScope: skill.catalogScope ?? null,
          folderHash: skillHash,
        });
        return 'resume';
      }
      return false;
    });
  }
  for (const item of plan.plugins) {
    if (!keys.has(item.key) && item.state !== 'present') continue;
    const currentGhost = execution.pending(item.key) ? deps.findGhost(item.ghostId, item.namespace) : null;
    const targetVersion = currentGhost?.version ?? item.version;
    const target = JSON.stringify([item.namespace, item.pluginId, targetVersion, item.enabledOnSource]);
    await reconcile(item.key, target, (recorded, state) => {
      const ghost = deps.findGhost(item.ghostId, item.namespace);
      if (!ghost) return false;
      if (item.pluginId ? ghost.pluginId !== item.pluginId : !recorded) return false;
      if (ghost.version !== targetVersion) return false;
      if (!state.targetVerified && ghost.version !== item.version) return false;
      if (recorded && !recorded.has('plugin-install:' + ghost.instanceKey + ':' + ghost.approval)) return false;
      if (ghost.enabled === item.enabledOnSource) return true;
      if (!item.enabledOnSource && ghost.enabled && state.canResumeDisable && recorded !== null && input.keys.has(item.key)) {
        resumed.add(item.key);
        resumedPlugins.set(item.key, {
          instanceKey: ghost.instanceKey,
          pluginId: ghost.pluginId,
          version: ghost.version,
          approval: ghost.approval,
        });
        return 'resume';
      }
      return false;
    });
  }
  for (const item of plan.settings) {
    if (!keys.has(item.key) && item.state !== 'present') continue;
    const values = snapshot.settings.find(group => group.id === item.id)?.values;
    await reconcile(item.key, JSON.stringify(values ?? null), async recorded => {
      const group = deps.settingsGroup(item.id);
      if (!values || !Object.keys(values).length || !group) return false;
      let matchesLockedState = false;
      let remaining = false;
      const changed = await group.applyPatch(local => {
        deps.assertCurrent();
        const { apply, kept } = splitSettingsValues(values, local);
        if (recorded) {
          matchesLockedState = Object.keys(values).every(name => !recorded.has(name) ||
            (Object.prototype.hasOwnProperty.call(local, name) && !kept.includes(name)));
          remaining = Object.keys(apply).length > 0;
        } else {
          matchesLockedState = !Object.keys(apply).length && !kept.length;
        }
        return {};
      }, deps.assertCurrent);
      const confirmed = changed === false && matchesLockedState;
      if (confirmed && remaining) resumed.add(item.key);
      return confirmed;
    });
  }
  for (const key of [...keys]) {
    if (resumed.has(key)) continue;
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
  return { keys, results, targets, resumed, resumedSkills, resumedPlugins, blockedKeys };
}
