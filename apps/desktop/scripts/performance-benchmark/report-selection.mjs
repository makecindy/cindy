import { catalog } from './report-catalog.mjs';

const groupIds = new Set(catalog.map((g) => g.id));
const label = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(s);
function ids(value) {
  if (
    !Array.isArray(value) ||
    !value.every((id) => groupIds.has(id)) ||
    new Set(value).size !== value.length
  )
    throw Error('Invalid selection metric group IDs');
  return [...value];
}

const executionStatuses = ['measured', 'partial', 'failed', 'blocked', 'unmeasured', 'unselected'];

function readExecution(value, requested, scenarioIds) {
  if (
    !value ||
    !Array.isArray(value.executed) ||
    !Array.isArray(value.metrics) ||
    value.metrics.length !== groupIds.size ||
    new Set(value.executed).size !== value.executed.length ||
    !value.executed.every((id) => scenarioIds.has(id))
  )
    throw Error('Invalid selection execution ledger');
  ids(value.metrics.map((metric) => metric?.id));
  const metrics = value.metrics.map(({ id, status }) => {
    if (!executionStatuses.includes(status) || (status !== 'unselected') !== requested.includes(id))
      throw Error('Invalid selection execution metric status');
    return { id, status };
  });
  return { executed: [...value.executed], metrics };
}

export function readSelection(value) {
  if (!value || !label(value.runId) || !Array.isArray(value.scenarios))
    throw Error('Invalid run selection');
  const seen = new Set();
  const scenarios = value.scenarios.map((s) => {
    if (!s || !label(s.id) || !label(s.status) || seen.has(s.id))
      throw Error('Invalid selection scenario');
    seen.add(s.id);
    return { id: s.id, status: s.status, metrics: ids(s.metrics) };
  });
  const requested = ids(value.requested);
  if (value.physicalScope !== undefined && !['full-suite', 'physical-subset'].includes(value.physicalScope))
    throw Error('Invalid physical selection scope');
  const selection = { runId: value.runId, requested, scenarios };
  if (value.physicalScope !== undefined) selection.physicalScope = value.physicalScope;
  if (value.execution !== undefined)
    selection.execution = readExecution(value.execution, requested, seen);
  return selection;
}

export function selectedMetrics(selection) {
  if (!selection) return null;
  return new Set(
    catalog
      .filter((g) => selection.requested.includes(g.id))
      .flatMap((g) => [...g.metrics.map((m) => m.id), ...g.references]),
  );
}

// Selection is declared by the executor. Counts and outcomes come separately from observed evidence.
export function applySelection(report, selection, bySide) {
  if (bySide.baseline || bySide.candidate) report.selections = bySide;
  if (!selection) return;
  report.selection = selection;
  if (selection.execution) {
    const counts = Object.fromEntries(executionStatuses.map((status) => [status, 0]));
    for (const metric of selection.execution.metrics) counts[metric.status]++;
    report.executionSummary = {
      executedScenarios: selection.execution.executed.length,
      metricGroups: selection.execution.metrics.length,
      counts,
    };
  }
  report.unselected = catalog.filter((g) => !selection.requested.includes(g.id)).map((g) => g.id);
  report.catalog = report.catalog.filter((g) => selection.requested.includes(g.id));
  report.coverage = report.coverage.filter((g) => selection.requested.includes(g.id));
  const references = new Set(report.catalog.flatMap((g) => g.references));
  report.referenceDefinitions = catalog
    .filter((g) => !selection.requested.includes(g.id))
    .flatMap((g) => g.metrics.filter((m) => references.has(m.id)));
}
