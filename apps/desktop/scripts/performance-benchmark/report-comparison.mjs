import { catalog, definitions } from './report-catalog.mjs';
import { distribution } from './metrics.mjs';
import { ABSOLUTE_THRESHOLDS } from './comparison.mjs';

const absolute = { ...ABSOLUTE_THRESHOLDS, B: 4096, Hz: 1, s: 0.05 };
const median = (values) => distribution(values, '').median;
function aggregate(rows) {
  if (!rows.length) return null;
  const samples = rows.map((r) => r.data),
    first = samples[0];
  if ('points' in first) {
    const grid = first.points.map((p) => p[0]);
    if (
      new Set(grid).size !== grid.length ||
      samples.some((s) => JSON.stringify(s.points.map((p) => p[0])) !== JSON.stringify(grid))
    )
      return { samples: samples.length, gridMismatch: true };
    return {
      samples: samples.length,
      points: grid.map((x, i) => [x, median(samples.map((s) => s.points[i][1]))]),
    };
  }
  if ('denominator' in first) {
    const numerator = samples.reduce((a, s) => a + s.numerator, 0),
      denominator = samples.reduce((a, s) => a + s.denominator, 0);
    return {
      samples: samples.length,
      numerator,
      denominator,
      value: denominator ? (100 * numerator) / denominator : null,
    };
  }
  return {
    samples: samples.length,
    value: median(samples.map((s) => s.median)),
    p95: median(samples.map((s) => s.p95)),
    max: Math.max(...samples.map((s) => s.max)),
  };
}
const conditionKeys = [
  'platform',
  'arch',
  'hardware',
  'runtime',
  'workload',
  'scope',
  'cache',
  'mode',
  'engine',
  'scenario',
  'viewport',
  'buildType',
  'workloadProtocol',
];
const key = (r) => JSON.stringify([r.id, r.adapter, ...conditionKeys.map((k) => r.conditions[k])]);
export function compareReport(baseline, candidate, hasCandidate, targets = []) {
  const groups = new Map(),
    evidence = [];
  for (const [side, records] of [
    ['baseline', baseline],
    ['candidate', candidate],
  ]) {
    for (const row of records) {
      let group = groups.get(key(row));
      if (!group) {
        group = { id: row.id, adapter: row.adapter, baseline: [], candidate: [] };
        groups.set(key(row), group);
      }
      const prior = group[side].find((r) => r.run === row.run);
      if (prior) {
        if (
          JSON.stringify([
            prior.data,
            prior.conditions,
            prior.protocol,
            prior.definitionVersion,
            prior.eligible,
          ]) !==
          JSON.stringify([
            row.data,
            row.conditions,
            row.protocol,
            row.definitionVersion,
            row.eligible,
          ])
        )
          (group.conflicts ??= new Set()).add(side);
        continue;
      }
      group[side].push({ ...row, ref: evidence.length });
      evidence.push({ side, ...row });
    }
  }
  const series = [];
  for (const g of groups.values()) {
    const a = g.baseline,
      b = g.candidate,
      all = [...a, ...b],
      c = (b[0] ?? a[0]).conditions,
      definition = definitions.get(g.id);
    const reasons = new Set();
    if (g.conflicts?.size) reasons.add('conflicting-duplicate-recording');
    if (hasCandidate) {
      if (!a.length || !b.length) {
        reasons.add('missing-matched-series');
        const peers = (a.length ? candidate : baseline).filter(
          (r) => r.id === g.id && r.adapter === g.adapter,
        );
        for (const k of conditionKeys)
          if (peers.length && peers.every((r) => r.conditions[k] !== c[k]))
            reasons.add('mismatch-' + k);
      }
      for (const k of Object.keys(c)) {
        if (all.some((r) => r.conditions[k] == null)) reasons.add('unknown-' + k);
        if (!['build', 'revision'].includes(k) && all.some((r) => r.conditions[k] !== c[k]))
          reasons.add('mismatch-' + k);
      }
      const identity = (r) => JSON.stringify([r.conditions.revision, r.conditions.build]);
      if ([a, b].some((rs) => new Set(rs.map(identity)).size > 1)) reasons.add('mixed-build');
      if (a.length && b.length && a[0].conditions.revision && identity(a[0]) === identity(b[0]))
        reasons.add('same-build');
      if (a.some((x) => b.some((y) => x.run === y.run))) reasons.add('overlapping-recordings');
      if (
        all.some(
          (r) => r.protocol !== all[0].protocol || r.definitionVersion !== all[0].definitionVersion,
        )
      )
        reasons.add('definition-or-protocol-changed');
      if (a.length < 3 || b.length < 3) reasons.add('insufficient-recordings');
    }
    if (all.some((r) => r.protocol !== 1 || r.definitionVersion !== definition.definitionVersion))
      reasons.add('unsupported-definition-or-protocol');
    if (all.some((r) => !r.eligible)) reasons.add('descriptive-source-only');
    const left = aggregate(a),
      right = aggregate(b);
    if (
      left?.gridMismatch ||
      right?.gridMismatch ||
      (left?.points &&
        right?.points &&
        JSON.stringify(left.points.map((p) => p[0])) !==
          JSON.stringify(right.points.map((p) => p[0])))
    )
      reasons.add('curve-grid-mismatch');
    if ([left, right].some((v) => v?.denominator === 0)) reasons.add('empty-denominator');
    const result = {
      id: g.id,
      adapter: g.adapter,
      conditions: c,
      baseline: left,
      candidate: right,
      evidence: all.map((r) => r.ref),
      reasons: [...reasons],
      status: hasCandidate ? 'incomparable' : 'baseline-only',
      targetStatus: 'uncalibrated',
    };
    if (hasCandidate && !reasons.size) {
      if (left.points) {
        result.deltaPoints = right.points.map(([x, y], i) => [x, y - left.points[i][1]]);
        result.status = 'descriptive-curve';
      } else {
        result.delta = right.value - left.value;
        result.relative = left.value > 0 ? result.delta / left.value : null;
        const sign = definition.direction === 'higher' ? -1 : 1;
        const floor = definition.statistic === 'failures/attempted' ? 1 : absolute[definition.unit];
        if ('denominator' in left)
          result.counts = {
            baseline: [left.numerator, left.denominator],
            candidate: [right.numerator, right.denominator],
          };
        result.status = 'within-descriptive-thresholds';
        if (definition.direction === 'context' || result.relative === null)
          result.status = 'descriptive-difference';
        if (Number.isFinite(left.p95) && Number.isFinite(right.p95)) {
          result.p95Delta = right.p95 - left.p95;
          result.p95Relative = left.p95 > 0 ? result.p95Delta / left.p95 : null;
          if (
            result.p95Relative !== null &&
            definition.direction !== 'context' &&
            Math.abs(result.p95Relative) >= 0.2 &&
            Math.abs(result.p95Delta) >= absolute[definition.unit]
          )
            result.tailStatus =
              result.p95Delta * sign > 0 ? 'descriptive-regression' : 'descriptive-improvement';
        }
        if (
          definition.direction !== 'context' &&
          result.relative !== null &&
          Math.abs(result.delta) >= floor &&
          Math.abs(result.relative) >= 0.2
        )
          result.status =
            result.delta * sign > 0 ? 'descriptive-regression' : 'descriptive-improvement';
        if (result.relative === null) result.reasons.push('nonpositive-baseline-relative-unknown');
      }
    }
    // Calibration is deliberately scoped to the entire recorded condition tuple (except build identity).
    const scope = Object.keys(c).filter((k) => !['revision', 'build'].includes(k));
    const t = targets.find(
      (t) =>
        t.id === g.id &&
        t.adapter === g.adapter &&
        t.definitionVersion === definition.definitionVersion &&
        t.protocol === 1 &&
        /^[a-f0-9]{64}$/.test(t.calibrationSha256) &&
        Number.isFinite(t.value) &&
        ['max', 'min'].includes(t.bound) &&
        scope.every((k) => c[k] != null && t.conditions?.[k] === c[k]),
    );
    const side = hasCandidate ? 'candidate' : 'baseline';
    const rows = g[side],
      v = result[side];
    if (!rows.length) result.targetStatus = 'missing-current-data';
    if (t && rows.length) {
      result.target = { value: t.value, bound: t.bound, calibrationSha256: t.calibrationSha256 };
      result.targetStatus =
        rows.length >= 3 &&
        !g.conflicts?.has(side) &&
        new Set(rows.map((r) => JSON.stringify([r.conditions.revision, r.conditions.build])))
          .size === 1 &&
        rows.every(
          (r) =>
            r.eligible &&
            r.protocol === 1 &&
            r.definitionVersion === definition.definitionVersion &&
            r.conditions.revision &&
            r.conditions.build &&
            scope.every((k) => r.conditions[k] === c[k]),
        ) &&
        Number.isFinite(v?.value)
          ? (t.bound === 'max' ? v.value <= t.value : v.value >= t.value)
            ? 'met'
            : 'missed'
          : 'insufficient-evidence';
    }
    series.push(result);
  }
  const coverage = catalog.map((g) => {
    const ids = [...g.metrics.map((m) => m.id), ...g.references],
      observed = ids.filter((id) => series.some((s) => s.id === id));
    return {
      id: g.id,
      measured: !!observed.length,
      definitionCount: g.metrics.length,
      observed,
      missing: ids.filter((id) => !observed.includes(id)),
      reason: observed.length
        ? null
        : g.id === 'E3'
          ? 'native-reconstruction-boundaries-unavailable'
          : 'no-observation-in-input',
    };
  });
  const versions = (rs) => [
    ...new Set(
      rs.map((r) =>
        [r.conditions.revision ?? 'unknown', r.conditions.build ?? 'unknown'].join('/'),
      ),
    ),
  ];
  return {
    kind: 'cindy-unified-performance',
    schemaVersion: 1,
    protocolVersion: 1,
    versions: { baseline: versions(baseline), candidate: versions(candidate) },
    thresholds: {
      relative: 0.2,
      absolute,
      failureRatePercentagePoints: 1,
      minIndependentRecordings: 3,
    },
    catalog,
    coverage,
    series,
    evidence,
    findings: series
      .filter(
        (s) =>
          s.status.includes('regression') ||
          s.status.includes('improvement') ||
          s.tailStatus ||
          ['missed', 'insufficient-evidence'].includes(s.targetStatus) ||
          s.reasons.length ||
          s.deltaPoints?.some((p) => p[1] !== 0),
      )
      .map((s) => ({
        id: s.id,
        adapter: s.adapter,
        conditions: s.conditions,
        status: s.status,
        tailStatus: s.tailStatus,
        reasons: s.reasons,
        evidence: s.evidence,
        targetStatus: s.targetStatus,
        baselineSamples: s.baseline?.samples ?? 0,
        candidateSamples: s.candidate?.samples ?? 0,
        counts: s.counts,
        delta: s.delta,
        relative: s.relative,
        p95Delta: s.p95Delta,
        deltaPoints: s.deltaPoints,
      })),
  };
}
