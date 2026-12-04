import { readFile } from 'node:fs/promises';
import { catalog } from './report-catalog.mjs';

const deferred = new Map([
  ['H6.physical', 'Attribution of physical device bytes to a process deferred'],
]);
export const isDeferredField = id => deferred.has(id);
const focus = {
  'A2.ready': 'plugin-discovery',
  'A3.list': 'stdio-formal-list',
  'A3.initializeList': 'mcp-cold-list',
  'A4.connect': 'provider-readiness',
  'B3.layout': 'renderer-final-layout',
  'D5.resume': 'tool-result-restore',
  'E2.response': 'sdk-summary-http',
  'H1.cpu': 'role-cpu',
  'H1.gpu': 'role-cpu',
  'H1.utility': 'role-cpu',
  'H2.probeCpu': 'process-probe-cpu',
  'H2.gpu': 'role-cpu',
  'H2.utility': 'role-cpu',
  'H7.firstByte': 'responses-body',
  'H7.body': 'responses-body',
  'I3.recover': 'ssh-recovery',
};
export const fieldFocus = id => focus[id];
function namedEngines(scope) {
  const names = new Set();
  if (scope.includes('共用')) names.add('shared');
  for (const [name, label] of [
    ['pi', 'Pi'],
    ['codex', 'Codex'],
    ['claude', 'Claude'],
  ])
    if (scope.includes(label)) names.add(name);
  return names;
}
export function fieldPage(ledger) {
  const labels = {
    numeric: '有数值',
    bounded: '有区间',
    'condition-absent': '条件未出现',
    blocked: '受阻',
    deferred: '暂缓',
    unselected: '未选',
  };
  const escape = (s) =>
    String(s)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');
  const rows = ledger.fields
    .map(
      (f) =>
        '<tr><th scope="row">' +
        escape(f.id) +
        '</th><td>' +
        escape(f.required ? '必填' : '非必填') +
        '</td><td>' +
        escape(labels[f.status]) +
        '</td><td>' +
        escape(f.indexedEngineScope) +
        '</td><td>' +
        escape(f.observedEngines.join('、') || '—') +
        '</td><td>' +
        f.rows.length +
        '</td><td>' +
        escape(f.reason ?? '') +
        '</td></tr>',
    )
    .join('');
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Cindy 本轮字段覆盖</title><style>body{font:16px system-ui,sans-serif;margin:2em auto;max-width:76em;padding:0 1em;color:#20242a}' +
    'table{width:100%;border-collapse:collapse}th,td{padding:.5em;text-align:left;border-bottom:1px solid #ccd1d8}thead{background:#edf2f7}' +
    'code{overflow-wrap:anywhere}a{color:#174875}</style><h1>Cindy 本轮字段覆盖</h1><p><code>' +
    escape(ledger.runId) +
    '</code></p>' +
    '<nav><a href="report/comparison.html">统一性能报告</a> · <a href="diagnosis/diagnosis.html">离线诊断</a> · <a href="diagnosis/diagnosis.json">AI 诊断包</a> · <a href="fields.json">字段与引擎证据</a> · <a href="run.json">运行清单</a></nav>' +
    '<p>' +
    Object.entries(ledger.counts)
      .map(([k, v]) => escape(labels[k]) + ' ' + v)
      .join(' · ') +
    '</p><p>验收口径：'+escape(ledger.acceptancePolicy)+'。非必填缺值不阻塞必填验收，实际失败及证据问题仍保留。</p><table><thead><tr><th>字段</th><th>验收要求</th><th>本轮状态</th>' +
    '<th>索引已核路径</th><th>本轮证据标记的引擎</th><th>证据条数</th><th>缺口</th></tr></thead><tbody>' +
    rows +
    '</tbody></table>' +
    (ledger.packageSampling?.length ? '<h2>包内独立采样</h2><table><thead><tr><th>场景</th><th>预热通过</th><th>有效测量窗口</th><th>重复获得的字段</th></tr></thead><tbody>' +
      ledger.packageSampling.map(s=>'<tr><td>'+escape(s.id)+'</td><td>'+Number(s.warmupPassed)+'</td><td>'+s.measuredWindows+' / 3</td><td>'+escape(s.repeatedFields.join(', '))+'</td></tr>').join('')+'</tbody></table>' : '')+'</html>'
  );
}
export async function fieldLedger(report, state) {
  const index = await readFile(
    new URL('../../../../docs/performance/metric-instrumentation-index.md', import.meta.url),
    'utf8',
  );
  const scopes = new Map();
  for (const line of index.split('\n')) {
    const [, first, , , scope] = line.split('|');
    const id = first?.match(/^\s*`([A-I]\d+\.[\w]+)`/u)?.[1];
    if (id) scopes.set(id, scope?.trim());
  }
  const fields = catalog.flatMap((g) =>
    g.metrics.map(({ id, unit }) => {
      const selected =
        state.requested.includes(g.id) ||
        catalog.some(
          (group) => state.requested.includes(group.id) && group.references.includes(id),
        );
      const routes = state.scenarios.filter((s) => s.metrics.includes(g.id) || s.id === focus[id]);
      const rows = report.evidence
        .filter((r) => r.id === id)
        .map((r) => ({
          status: 'numeric',
          conditions: r.conditions,
          eligible: r.eligible,
          data: r.data,
          evidence: r.evidence,
        }));
      for (const b of report.waitBounds ?? [])
        if (b.id === id)
          rows.push({
            status: 'bounded',
            outcome: b.outcome,
            intervalMs: b.intervalMs,
            evidence: b.evidence,
            engine:
            state.scenarios.find((s) => s.terminalOutcome === b.outcome &&
              s.artifacts?.some((a) => a.sha256 === b.evidence.sha256))?.terminalEngine ??
            report.evidence.find((r) => r.evidence.sha256 === b.reportSha256)?.conditions.engine ?? null,
          });
      for (const d of report.observationDetails ?? [])
        if (d.id === id && d.state !== 'bounded')
          rows.push({
            status: d.state === 'absent-at-samples' ? 'condition-absent' : 'observation',
            state: d.state,
            reason: d.reason,
            engine: d.engine ?? (d.kind === 'electron-other' ? 'shared' : null),
            evidence: d.evidence,
          });
      const status = !selected
        ? 'unselected'
        : deferred.has(id)
          ? 'deferred'
          : (['numeric', 'bounded', 'condition-absent'].find((k) =>
              rows.some((r) => r.status === k),
            ) ?? 'blocked');
      const indexedEngineScope = scopes.get(id) ?? '';
      const indexed = namedEngines(indexedEngineScope);
      const engineChecks = Object.fromEntries(
        ['shared', 'pi', 'codex', 'claude'].map((engine) => {
          const matching = rows.filter(
            (r) => (r.conditions?.engine ?? r.engine)?.replace('claude-code', 'claude') === engine,
          );
          const states = [...new Set(matching.map((r) => r.status))];
          const disposition = !selected
            ? 'unselected'
            : deferred.has(id)
              ? 'deferred'
              : states.length
                ? 'observed'
                : indexed.has(engine)
                  ? 'no-current-evidence'
                  : 'outside-indexed-paths';
          return [engine, { disposition, states, rows: matching.length }];
        }),
      );
      return {
        id,
        unit,
        required:state.acceptancePolicy==='suite-required-v2'?g.required!==false:true,
        currentPolicyRequired:g.required!==false,
        requirementReason:g.requirementReason,
        status,
        indexedEngineScope,
        engineChecks,
        observedEngines: [
          ...new Set(rows.map((r) => r.conditions?.engine ?? r.engine).filter(Boolean)),
        ],
        focusScene: focus[id] ?? null,
        scenes: routes.map((s) => ({ id: s.id, status: s.status, reason: s.reason ?? null })),
        reason:
          deferred.get(id) ??
          (status === 'blocked' ? 'No verified reading for this field in this selection' : null),
        rows,
      };
    }),
  );
  return {
    runId: state.runId,
    acceptancePolicy:state.acceptancePolicy??'legacy-all-selected-v1',
    acceptance:state.acceptance??null,
    collection: state.collection ?? {status:'unavailable',missingReason:'legacy run has no collection receipt'},
    packageSampling: state.scenarios.filter(s=>s.windows).map(s=>({id:s.id,
      warmupPassed:s.windows.some(w=>w.sampleName==='warmup' && w.status==='collected'),
      measuredWindows:s.windows.filter(w=>/^r\d+$/.test(w.sampleName) && w.status==='collected').length,
      repeatedFields:s.repeatedFields??[],qualification:s.quantitativeAcceptance??'incomplete-repetition'})),
    fields,
    counts: Object.fromEntries(
      [...new Set(fields.map((f) => f.status))].map((k) => [
        k,
        fields.filter((f) => f.status === k).length,
      ]),
    ),
  };
}
