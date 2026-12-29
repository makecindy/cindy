import type { SetupMigrationResult } from '../../shared/setupMigration.js';
import type { SetupApplyDeps, SetupApplyInput } from './apply.js';
import type { SetupReadBack } from './setupExecutionCore.js';
import { splitSettingsValues } from './plan.js';

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code ? code : 'PRECONDITION_FAILED';
}

export async function reconcileSetupSelection(input: SetupApplyInput, deps: SetupApplyDeps) {
  const { plan, snapshot } = input;
  const keys = new Set(input.keys);
  const results: SetupMigrationResult[] = [];
  const targets = new Map<string, string>();
  const execution = deps.execution;
  const resumedSettings = new Map<string, Record<string, unknown>>();
  const superseded = new Set<string>();
  if (!execution) return { keys, results, targets, resumedSettings, superseded };

  const handled = new Set<string>();
  async function reconcile(key: string, target: string,
    matches: SetupReadBack, finish?: () => Promise<void> | undefined, supersededTarget?: string) {
    targets.set(key, target);
    targets.set('disable:' + key, target);
    if (!execution?.pending(key) || handled.has(key)) return 'handled';
    handled.add(key);
    keys.delete(key);
    let confirmed: boolean | 'superseded' = false;
    try {
      confirmed = await execution.reconcile(key, target, matches, supersededTarget);
    } catch {
      await execution.check();
    }
    if (!input.keys.has(key)) return 'handled';
    if (confirmed === 'superseded') return 'superseded';
    if (confirmed && resumedSettings.has(key)) {
      keys.add(key);
      return 'handled';
    }
    const completing = confirmed ? finish?.() : undefined;
    if (completing) {
      try {
        await completing;
        results.push({ key, outcome: 'done' });
      } catch (error) {
        results.push({ key, outcome: 'failed', code: codeOf(error) });
      }
      return 'handled';
    }
    results.push(confirmed ? { key, outcome: 'skipped' }
      : { key, outcome: 'failed', code: 'PRECONDITION_FAILED' });
    return 'handled';
  }

  for (const item of plan.skills) {
    if (!keys.has(item.key) && item.state !== 'present') continue;
    const target = JSON.stringify([item.catalogScope, item.version, item.enabledOnSource]);
    const flipped = JSON.stringify([item.catalogScope, item.version, !item.enabledOnSource]);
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
    let disable: string | null = null;
    const finishDisable = !item.enabledOnSource && input.keys.has(item.key) && execution.importedAwaitingDisable(item.key);
    const outcome = await reconcile(item.key, target, async (_recorded, superseded) => {
      const skill = await deps.findSkill(item.name, snapshot.skills.find((candidate) => candidate.name === item.name));
      const unversionedLocal = item.catalogScope === null && item.version === null;
      if (!skill || skill.catalogScope !== item.catalogScope || !(skill.version === item.version || unversionedLocal)) return false;
      if (skill.enabled === item.enabledOnSource) return true;
      if (superseded) return 'superseded';
      if (!finishDisable) return false;
      disable = skill.absolutePath;
      return true;
    }, () => {
      const absolutePath = disable;
      if (!absolutePath) return undefined;
      return execution.effect('disable:' + item.key,
        writer => deps.setSkillEnabled(absolutePath, false, writer), target);
    }, flipped);
    if (outcome === 'superseded') {
      if (item.state === 'ready') {
        keys.add(item.key);
        superseded.add(item.key);
      } else results.push({ key: item.key, outcome: 'skipped' });
    }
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
    await reconcile(item.key, JSON.stringify(values ?? null), async recorded => {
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
  for (const key of keys) {
    if (execution.pending(key) && !resumedSettings.has(key)) {
      keys.delete(key);
      results.push({ key, outcome: 'failed', code: 'PRECONDITION_FAILED' });
    }
  }
  return { keys, results, targets, resumedSettings, superseded };
}
