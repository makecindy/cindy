import assert from 'node:assert/strict';

// Owners are physical UI tasks. A requested metric may observe several engines.
const owners = new Map();
function bind(id, ...physical) {
  owners.set(id, physical);
}
for (const [short, engine, success, cancel, tool] of [
  ['pi', 'pi', 'package-reply', 'terminal-pi-cancel', 'tool-result-restore'],
  [
    'claude',
    'claude-code',
    'package-reply-claude',
    'terminal-claude-code-cancel',
    'claude-native-stdio',
  ],
  ['codex', 'codex', 'terminal-codex-success', 'terminal-codex-cancel', 'codex-native-stdio'],
]) {
  for (const [id, task] of [
    [success, 'success'],
    [cancel, 'cancel'],
    [tool, 'tool'],
    ...['growth', 'fork', 'concurrency-normal'].map((task) => [short + '-' + task, task]),
  ]) {
    bind(id, { id, engine, task });
  }
}
const pi = owners.get('package-reply')[0],
  cc = owners.get('package-reply-claude')[0];
const cx = owners.get('terminal-codex-success')[0];
const tools = ['tool-result-restore', 'claude-native-stdio', 'codex-native-stdio'].map(
  (k) => owners.get(k)[0],
);
for (const id of ['package-reply-pi', 'terminal-pi-success']) bind(id, pi);
bind('terminal-claude-code-success', cc);
bind('dev-reply-cadence', pi, cc, cx);
bind('dev-reply-codex-success', cx);
bind('native-compaction', { id: 'native-compaction', engine: 'pi', task: 'compaction' });
bind('native-reconstruction', owners.get('native-compaction')[0]);
for (const id of ['host-stdio', 'stdio-formal-list']) bind(id, ...tools);
for (const id of ['mcp-cold-list', 'pi-mcp-chain', 'sdk-next-turn', 'sdk-result-append'])
  bind(id, tools[0]);
bind('renderer-final-layout', pi, cc, cx);
bind('responses-body', cx);
bind('sdk-preparation', owners.get('pi-growth')[0]);
bind('sdk-summary-http', owners.get('native-compaction')[0]);
bind('sqlite-write', ...['pi', 'claude', 'codex'].map((e) => owners.get(e + '-growth')[0]));
export const experienceIds = [...owners.keys()].filter((id) => id !== 'native-reconstruction');
export const hasAccountTask = (id) => owners.has(id);
// Reuse observations even in a targeted run; report planned and incidental rows separately.
export function relatedExperienceIds(id, engine) {
  const owner = owners.get(id)?.find((t) => t.engine === engine);
  if (!owner) return [];
  return [...owners]
    .filter(
      ([logical, tasks]) =>
        logical !== 'native-reconstruction' && tasks.some((t) => t.id === owner.id),
    )
    .map(([logical]) => logical);
}
export function planExperience(selection, registry) {
  const chosen = new Map();
  for (const source of selection.scenes) {
    const matches = owners.get(source.id);
    assert(matches, 'No real-account task mapping for ' + source.id);
    for (const owner of matches) {
      if (!chosen.has(owner.id)) {
        const spec = registry.find((s) => s.id === owner.id);
        chosen.set(owner.id, {
          ...spec,
          receipts: [],
          contractCheck: false,
          reason: undefined,
          packaged: true,
          accountRun: true,
          designScope: spec.scope,
          scope: 'Cindy account UI / ' + owner.engine + ' / ' + owner.task,
          dependencies: ['win32', 'package-identity', 'candidate-build', 'package-driver'],
          accountVariant: {
            engine: owner.engine,
            outcome: owner.task === 'cancel' ? 'cancel' : 'success',
            resources: owner.id === 'package-reply',
            task: owner.task,
          },
          experienceIds: [],
          required: false,
          metrics: ['B1', 'B3'],
        });
      }
      const physical = chosen.get(owner.id);
      physical.required ||= source.required !== false;
      const logicalId = source.id;
      if (!physical.experienceIds.includes(logicalId)) physical.experienceIds.push(logicalId);
      physical.metrics = [...new Set([...physical.metrics, ...source.metrics])];
    }
  }
  const order = ['success', 'cancel', 'tool', 'growth', 'fork', 'compaction', 'concurrency-normal'];
  const physical = [...chosen.values()].sort(
    (a, b) => order.indexOf(a.accountVariant.task) - order.indexOf(b.accountVariant.task),
  );
  // Decide after merging aliases: optional E3 must not gate ordinary compaction,
  // and source traversal order must not drop its dedicated-candidate requirement.
  for (const task of physical) {
    if (!task.experienceIds.includes('native-reconstruction')) continue;
    // A separately requested ordinary compaction remains executable without
    // optional internal endpoints. Legacy locked designs keep their old gate.
    if (task.required && selection.acceptancePolicy === 'suite-required-v2')
      task.optionalDependencies = ['native-pi-reconstruction'];
    else
      task.dependencies.splice(
        task.dependencies.indexOf('candidate-build') + 1,
        0,
        'native-pi-reconstruction',
      );
  }
  const requested = [...new Set([...selection.requested, ...physical.flatMap((s) => s.metrics)])];
  return {
    ...selection,
    requested,
    unselected: selection.unselected.filter((id) => !requested.includes(id)),
    scenes: physical,
  };
}
