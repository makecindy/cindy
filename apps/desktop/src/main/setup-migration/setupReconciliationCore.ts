import type { SetupMigrationResult } from '../../shared/setupMigration.js';
import type { SetupApplyDeps, SetupApplyInput } from './apply.js';
import { splitSettingsValues } from './plan.js';

export async function reconcileSetupSelection(input: SetupApplyInput, deps: SetupApplyDeps) {
  const { plan, snapshot } = input;
  const keys = new Set(input.keys);
  const results: SetupMigrationResult[] = [];
  const targets = new Map<string, string>();
  const execution = deps.execution;
  if (!execution) return { keys, results, targets };

  const handled = new Set<string>();
  async function reconcile(key: string, target: string, matches: () => boolean | Promise<boolean>) {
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
    if (!input.keys.has(key)) return;
    results.push(confirmed ? { key, outcome: 'skipped' }
      : { key, outcome: 'failed', code: 'PRECONDITION_FAILED' });
  }

  for (const item of plan.skills) {
    if (!keys.has(item.key) && item.state !== 'present') continue;
    const target = JSON.stringify([item.catalogScope, item.version, item.enabledOnSource]);
    await reconcile(item.key, target, async () => {
      const skill = await deps.findSkill(item.name);
      return !!skill && skill.enabled === item.enabledOnSource && skill.version === item.version &&
        skill.catalogScope === item.catalogScope;
    });
  }
  for (const item of plan.plugins) {
    if (!keys.has(item.key) && item.state !== 'present') continue;
    const target = JSON.stringify([item.namespace, item.pluginId, item.version, item.enabledOnSource]);
    await reconcile(item.key, target, () => {
      const ghost = deps.findGhost(item.ghostId, item.namespace);
      return !!ghost && !!item.pluginId && ghost.pluginId === item.pluginId && ghost.version === item.version &&
        ghost.enabled === item.enabledOnSource;
    });
  }
  for (const item of plan.settings) {
    if (!keys.has(item.key) && item.state !== 'present') continue;
    const values = snapshot.settings.find(group => group.id === item.id)?.values;
    await reconcile(item.key, JSON.stringify(values ?? null), async () => {
      const group = deps.settingsGroup(item.id);
      if (!values || !Object.keys(values).length || !group) return false;
      let matchesLockedState = false;
      const changed = await group.applyPatch(local => {
        deps.assertCurrent();
        const { apply, kept } = splitSettingsValues(values, local);
        matchesLockedState = !Object.keys(apply).length && !kept.length;
        return {};
      }, deps.assertCurrent);
      return changed === false && matchesLockedState;
    });
  }
  for (const key of keys) {
    if (execution.pending(key)) {
      keys.delete(key);
      results.push({ key, outcome: 'failed', code: 'PRECONDITION_FAILED' });
    }
  }
  return { keys, results, targets };
}
