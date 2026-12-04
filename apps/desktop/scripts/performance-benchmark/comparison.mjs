/** Offline descriptive comparisons. A recording, not an event, is one sample. */
export const ABSOLUTE_THRESHOLDS = Object.freeze({ ms: 5, MiB: 10, percent: 5, count: 1 });
const CONDITIONS = ['scenario', 'workloadId', 'scope', 'cacheState', 'platform', 'arch', 'runtimeVersion', 'hardwareId'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unknown = value => typeof value !== 'string' || !value.trim()
  || /^(unknown|unrecorded|unspecified|unavailable|n\/?a|null|none)$/i.test(value.trim());
const median = values => {
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : sorted[middle - 1] / 2 + sorted[middle] / 2;
};
function invalid(summary) {
  if (!object(summary) || summary.schemaVersion !== 1 || summary.kind !== 'cindy-performance-summary') return 'schema';
  const m = summary.manifest;
  if (!object(m) || [...CONDITIONS, 'revision'].some(key => unknown(m[key]))) return 'manifest';
  if (!object(m.viewport) || !['width', 'height'].every(key => Number.isSafeInteger(m.viewport[key]) && m.viewport[key] > 0)) return 'viewport';
  if (m.dirtyFingerprint !== undefined && (typeof m.dirtyFingerprint !== 'string' || !m.dirtyFingerprint)) return 'build';
  if (!object(summary.source) || !/^[a-f0-9]{64}$/i.test(summary.source.sha256 ?? '')
    || unknown(summary.source.mode)) return 'source';
  if (!object(summary.metrics) || !object(summary.quality) || typeof summary.quality.eligible !== 'boolean'
    || !Array.isArray(summary.quality.reasons)) return 'quality';
}
function build(summary) { return JSON.stringify([summary.manifest.revision, summary.manifest.dirtyFingerprint ?? null]); }
function select(runs) {
  const seen = new Set(), accepted = [], excluded = { ineligible: 0, duplicate: 0 };
  for (const run of runs) {
    if (!run.quality.eligible || run.quality.reasons.length) { excluded.ineligible++; continue; }
    const hash = run.source.sha256.toLowerCase();
    if (seen.has(hash)) { excluded.duplicate++; continue; }
    seen.add(hash); accepted.push(run);
  }
  return { accepted, seen, excluded };
}
function samples(runs, key) {
  return runs.flatMap(run => {
    const m = run.metrics[key];
    return object(m) && !m.unavailable && Object.hasOwn(ABSOLUTE_THRESHOLDS, m.unit)
      && Number.isSafeInteger(m.count) && m.count > 0
      && ['median', 'p95', 'max'].every(k => typeof m[k] === 'number' && Number.isFinite(m[k]))
      && m.median <= m.p95 && m.p95 <= m.max ? [m] : [];
  });
}

export function compareSummaries(baseline, candidate) {
  const result = { schemaVersion: 1, kind: 'cindy-performance-comparison', status: 'incomparable',
    reasons: [], thresholds: { relative: 0.2, absolute: ABSOLUTE_THRESHOLDS },
    interpretation: 'Descriptive thresholds only; not statistical significance or causal attribution.', metrics: [] };
  if (!Array.isArray(baseline) || !Array.isArray(candidate) || !baseline.length || !candidate.length) {
    result.reasons.push('empty-group'); return result;
  }
  const all = [...baseline, ...candidate];
  for (const run of all) { const reason = invalid(run); if (reason) result.reasons.push(`invalid-${reason}`); }
  if (result.reasons.length) { result.reasons = [...new Set(result.reasons)]; return result; }
  const reference = all[0];
  for (const key of CONDITIONS) if (all.some(run => run.manifest[key] !== reference.manifest[key])) result.reasons.push(`mismatch-${key}`);
  for (const key of ['width', 'height']) if (all.some(run => run.manifest.viewport[key] !== reference.manifest.viewport[key])) result.reasons.push(`mismatch-viewport-${key}`);
  if (all.some(run => run.source.mode !== reference.source.mode)) result.reasons.push('mismatch-mode');
  if ([baseline, candidate].some(group => new Set(group.map(build)).size !== 1)) result.reasons.push('mixed-build-within-group');
  if (result.reasons.length) return result;
  result.conditions = Object.fromEntries(CONDITIONS.map(key => [key, reference.manifest[key]]));
  result.conditions.viewport = { width: reference.manifest.viewport.width, height: reference.manifest.viewport.height };
  result.conditions.mode = reference.source.mode;
  result.builds = Object.fromEntries([['baseline', baseline[0]], ['candidate', candidate[0]]].map(([name, run]) =>
    [name, { revision: run.manifest.revision, ...(run.manifest.dirtyFingerprint === undefined ? {} : { dirtyFingerprint: run.manifest.dirtyFingerprint }) }]));
  const a = select(baseline), b = select(candidate);
  const sameBuild = build(baseline[0]) === build(candidate[0]);
  const overlap = [...a.seen].some(hash => b.seen.has(hash));
  result.samples = { baseline: a.accepted.length, candidate: b.accepted.length, excluded: { baseline: a.excluded, candidate: b.excluded } };
  result.status = sameBuild ? 'same-build' : 'descriptive';
  if (sameBuild) result.reasons.push('same-build-no-optimization-conclusion');
  if (overlap) result.reasons.push('source-overlap-no-independent-comparison');
  if (a.accepted.length < 3 || b.accepted.length < 3) result.reasons.push('insufficient-samples');
  for (const key of [...new Set(all.flatMap(run => Object.keys(run.metrics)))].sort()) {
    const left = samples(a.accepted, key), right = samples(b.accepted, key);
    const row = { key, baselineSamples: left.length, candidateSamples: right.length, status: 'unavailable' };
    if (!left.length || !right.length) { row.reason = 'missing-or-invalid-metric'; result.metrics.push(row); continue; }
    const units = new Set([...left, ...right].map(m => m.unit));
    if (units.size !== 1) { row.reason = 'unit-mismatch'; result.metrics.push(row); continue; }
    row.unit = left[0].unit; row.baseline = median(left.map(m => m.median)); row.candidate = median(right.map(m => m.median));
    row.delta = row.candidate - row.baseline;
    // Zero/negative growth baselines cannot support meaningful relative-change percentages.
    const relative = row.baseline > 0 ? row.delta / row.baseline : null;
    row.relativeChange = Number.isFinite(relative) ? relative : null;
    row.status = 'descriptive-difference';
    if (!Number.isFinite(row.delta)) { row.status = 'unavailable'; row.reason = 'numeric-overflow'; delete row.delta; }
    else if (sameBuild) row.reason = 'same-build';
    else if (overlap) row.reason = 'source-overlap';
    else if (left.length < 3 || right.length < 3) row.reason = 'insufficient-samples';
    else if (row.relativeChange === null) row.reason = 'nonpositive-baseline-relative-unknown';
    else if (row.relativeChange >= 0.2 && row.delta >= ABSOLUTE_THRESHOLDS[row.unit]) row.status = 'descriptive-regression';
    result.metrics.push(row);
  }
  return result;
}

const cell = value => String(value ?? 'unknown').replace(/[\r\n|`<>]/g, ' ').replace(/[\\[\]()_*~!#]/g, '\\$&');
const display = value => typeof value === 'number' ? Number(value.toFixed(3)) : value;
export function comparisonMarkdown(result) {
  return ['# Cindy 性能比较', '', `状态：${result.status}`, '',
    ...(result.conditions ? [
      `场景：${cell(result.conditions.scenario)}；范围：${cell(result.conditions.scope)}；工作量：${cell(result.conditions.workloadId)}。`,
      `运行时：${cell(result.conditions.runtimeVersion)}；缓存：${cell(result.conditions.cacheState)}；模式：${cell(result.conditions.mode)}。`,
      `环境：${cell(result.conditions.platform)}/${cell(result.conditions.arch)}；匿名硬件：${cell(result.conditions.hardwareId)}；视口：${result.conditions.viewport.width}×${result.conditions.viewport.height}。`,
      `基线构建：${cell(result.builds.baseline.revision)}；未提交指纹：${cell(result.builds.baseline.dirtyFingerprint ?? 'none')}。`,
      `候选构建：${cell(result.builds.candidate.revision)}；未提交指纹：${cell(result.builds.candidate.dirtyFingerprint ?? 'none')}。`, '',
    ] : []),
    `判据：相对增长 ≥20%，且绝对增长达到 ms=5、MiB=10、CPU百分点=5、count=1。仅描述性门槛，不代表统计显著性或原因。`, '',
    '每条录制先取指标中位数，再对组内这些中位数取中位数；事件数不是独立样本数。', '',
    ...(result.reasons.length ? [`限制：${result.reasons.map(cell).join('；')}`, ''] : []),
    '| 指标 | 单位 | 基线有效录制 | 候选有效录制 | 基线 | 候选 | 差值 | 相对变化 | 判断 |',
    '|---|---|---:|---:|---:|---:|---:|---:|---|',
    ...result.metrics.map(row => `| ${cell(row.key)} | ${cell(row.unit)} | ${row.baselineSamples} | ${row.candidateSamples} | ${cell(display(row.baseline))} | ${cell(display(row.candidate))} | ${cell(display(row.delta))} | ${row.relativeChange == null ? 'unknown' : `${display(row.relativeChange * 100)}%`} | ${cell(row.status)}${row.reason ? ` (${cell(row.reason)})` : ''} |`), ''].join('\n');
}
