import { pinnedDiagnosticInput } from './pinned-diagnostic-input.mjs';
import { devSpecialistProof } from './dev-specialist-proof.mjs';
import { pinnedToolInput } from './pinned-tool-input.mjs';
import { startupRepeatProof } from './startup-repeat-proof.mjs';
import { accountFieldProof } from './account-field-proof.mjs';
import { supplementalProof } from './supplemental-proof.mjs';
import { readWaitBounds, makeWaitAnalysis, waitCells, caseText } from './wait-analysis.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyHistoryTrace } from './packaged-history-chromium.mjs';
import { readBoundedJson } from './analyze.mjs';
import { adapt } from './report-adapters.mjs';
import { compareReport } from './report-comparison.mjs';
import { applySelection, readSelection, selectedMetrics } from './report-selection.mjs';
import { definitions } from './report-catalog.mjs';
import { detailsFor, detailCells } from './report-observation-details.mjs';

const json = (x) => JSON.stringify(x, null, 2) + '\n';
const escape = (x) =>
  String(x).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const fmt = (x) => (typeof x === 'number' ? Number(x.toFixed(3)).toLocaleString('en-US') : '—');
function value(v) {
  if (!v) return '—';
  if (v.gridMismatch) return '不一致的采样点';
  if (v.points)
    return v.points.length + ' 点 · ' + fmt(v.points[0][1]) + ' → ' + fmt(v.points.at(-1)[1]);
  if ('denominator' in v) return v.numerator + ' / ' + v.denominator + ' (' + fmt(v.value) + '%)';
  return fmt(v.value) + ' / ' + fmt(v.p95) + ' / ' + fmt(v.max);
}
const healthLabels = {
  missed: '超标',
  met: '达标',
  uncalibrated: '未校准',
  'insufficient-evidence': '证据不足',
};
const focus = {
  'F2.routeToFirstDomMs': '长历史路由到首段 DOM',
  'G4.input': '输入事件到编辑器 DOM',
  'H5.peak': '工具输出工作集峰值',
  'H5.recovery': '清除后工作集（回落窗口）',
};
function currentHealth(report, hasCandidate) {
  const side = hasCandidate ? 'candidate' : 'baseline';
  const counts = { missed: 0, met: 0, uncalibrated: 0, 'insufficient-evidence': 0 };
  const observed = new Set();
  const priorityRows = [];
  for (const [index, series] of report.series.entries()) {
    const sample = series[side];
    if (!sample) continue;
    observed.add(series.id);
    counts[series.targetStatus]++;
    if (
      series.targetStatus === 'missed' ||
      series.targetStatus === 'insufficient-evidence' ||
      Object.hasOwn(focus, series.id)
    )
      priorityRows.push(index);
  }
  priorityRows.sort((a, b) => {
    const order = Object.keys(healthLabels);
    return (
      order.indexOf(report.series[a].targetStatus) - order.indexOf(report.series[b].targetStatus)
    );
  });
  const missing = [
    ...new Set(
      report.catalog.flatMap((group) => [...group.metrics.map((m) => m.id), ...group.references]),
    ),
  ].filter((id) => !observed.has(id));
  const baselineOnly = report.series.flatMap((s, index) => (!s[side] ? [index] : []));
  const missingRecovery = priorityRows.filter((i) => {
    const peak = report.series[i];
    return (
      peak.id === 'H5.peak' &&
      !report.series.some(
        (s) =>
          s.id === 'H5.recovery' &&
          s[side] &&
          s.adapter === peak.adapter &&
          Object.keys(peak.conditions).every((k) => s.conditions[k] === peak.conditions[k]),
      )
    );
  });
  return {
    side,
    counts,
    missing,
    baselineOnly,
    missingRecovery,
    priorityRows,
    versionComparison: hasCandidate ? 'requested' : 'not-evaluated',
  };
}
function healthOverview(r) {
  return (
    Object.entries(r.health.counts)
      .map(([k, n]) => healthLabels[k] + ' ' + n)
      .join(' · ') +
    '（按有读数的序列）；无当前读数 ' +
    r.health.missing.length +
    ' 个子指标。'
  );
}
function healthReading(r, index) {
  const s = r.series[index];
  const unit = definitions.get(s.id).unit;
  const sample = s[r.health.side];
  const limit = s.target
    ? (s.target.bound === 'max' ? '≤ ' : '≥ ') + fmt(s.target.value) + ' ' + unit
    : '—';
  return [
    (focus[s.id] ? focus[s.id] + ' · ' : '') + s.id,
    [s.conditions.scenario, s.conditions.workload, s.conditions.platform, s.conditions.engine]
      .filter(Boolean)
      .join(' / '),
    (sample.points || 'denominator' in sample ? value(sample) : fmt(sample.value)) + ' ' + unit,
    sample.samples,
    limit,
    healthLabels[s.targetStatus],
    '收据 ' + s.evidence.filter((i) => r.evidence[i].side === r.health.side).join(', '),
  ];
}
function healthPanel(r) {
  const rows = r.health.priorityRows.map(
    (index) =>
      '<tr>' +
      healthReading(r, index)
        .map((cell) => '<td>' + escape(cell) + '</td>')
        .join('') +
      '<td><a href="#series-' +
      index +
      '">查看原始证据</a></td></tr>',
  );
  return (
    '<section><h2>当前版本健康状况</h2><p>' +
    escape(healthOverview(r)) +
    '</p><p>评估对象：' +
    (r.health.side === 'baseline' ? '本次基线集合' : '候选版本') +
    '。当前值按各指标口径汇总。未校准的场景保留读数，等待确认预算。</p>' +
    (r.health.missing.some((id) => Object.hasOwn(focus, id))
      ? '<p>重点场景缺数据：' +
        r.health.missing
          .filter((id) => Object.hasOwn(focus, id))
          .map((id) => focus[id] + '（' + id + '）')
          .join('、') +
        '；当前无法判定。</p>'
      : '') +
    r.health.missingRecovery
      .map(
        (i) =>
          '<p>回落窗口缺少同条件读数：' + escape(healthReading(r, i)[1]) + '；无法判定回落。</p>',
      )
      .join('') +
    '<details><summary>当前侧缺数明细</summary><p>' +
    escape(r.health.missing.join('、') || '无缺失子指标') +
    '</p><p>仅基线有数据的序列 ' +
    r.health.baselineOnly.length +
    ' 条。</p></details>' +
    (rows.length
      ? '<div class="matrix"><table><thead><tr><th>重点指标</th><th>场景 / 负载 / 平台 / 引擎</th><th>当前值</th><th>录制数</th><th>目标</th><th>健康判定</th><th>当前侧证据编号</th><th>追溯</th></tr></thead><tbody>' +
        rows.join('') +
        '</tbody></table></div>'
      : '') +
    '</section>'
  );
}
function selectionLines(r) {
  if (!r.selection) return [];
  const { runId, requested, scenarios } = r.selection;
  const currentMeasured = r.currentCoverage.filter((g) => g.observed.length).length;
  const execution = r.executionSummary;
  const statusNames = {
    measured: '已测',
    partial: '部分',
    failed: '失败',
    blocked: '受阻',
    unmeasured: '执行无读数',
    unselected: '未选',
  };
  return [
    '运行 ' +
      runId +
      ' · 请求 ' +
      (requested.join('、') || '无') +
      ' · 当前侧有读数 ' +
      currentMeasured +
      '/' +
      requested.length +
      ' 项。',
    ...(execution
      ? [
          '实际执行 ' +
            execution.executedScenarios +
            ' 个场景：' +
            (r.selection.execution.executed.join('、') || '无') +
            '。',
          '执行账（' +
            execution.metricGroups +
            ' 个大项）：' +
            Object.entries(execution.counts)
              .map(([status, n]) => statusNames[status] + ' ' + n)
              .join(' · ') +
            '。',
        ]
      : []),
    '场景状态 ' + (scenarios.map((s) => s.id + ' [' + s.status + ']').join('，') || '无') + '。',
    '未选大项（' + r.unselected.length + '） ' + (r.unselected.join('、') || '无') + '。',
  ];
}
export function markdown(r) {
  const measured = r.coverage.filter((c) => c.measured).length,
    reg = r.series.filter(
      (s) => s.status === 'descriptive-regression' || s.tailStatus === 'descriptive-regression',
    );
  return [
    '# Cindy 性能报告',
    '',
    ...(r.observationDetails?.length ? [
      '## 区间与采样覆盖', '',
      'B3 下界从已绑定输入锚点算到产品终态，上界从同一 Main 在提交前取时算到终态。区间不参与标量阈值和版本比较。资源类型缺席仅覆盖列出的采样点。','',
      '| 版本侧 | 字段 | 结果 | 范围与精度 | 原件 SHA-256 与位置 |',
      '| --- | --- | --- | --- | --- |',
      ...r.observationDetails.map(d => '| ' + detailCells(d).join(' | ') + ' |'), '',
    ] : []),
    r.health.side === 'baseline'
      ? '仅有基线，未评估版本退化。'
      : '候选与基线可比 ' +
        r.series.filter((s) => s.status !== 'incomparable').length +
        ' 条；不可比 ' +
        r.series.filter((s) => s.status === 'incomparable').length +
        ' 条；可比序列中的描述性退化 ' +
        reg.length +
        ' 条。',
    ...selectionLines(r),
    ...(r.waitAnalysis?.rows.length ? ['','## 用户等待与控制归属','',r.waitAnalysis.rule,'',...r.waitAnalysis.cases.map(caseText),'',
      '| 版本侧 | 字段 | 范围 | 控制归属 | 场景或终态 | 实测 | 边界与限制 | 证据 |','|---|---|---|---|---|---|---|---|',
      ...r.waitAnalysis.rows.map(row=>'| '+waitCells(row).join(' | ')+' |'),''] : []),
    '当前版本健康状况：' + healthOverview(r),
    (r.health.side === 'candidate' ? '两侧输入合计有读数的大项 ' : '基线有读数的大项 ') +
      measured +
      '/' +
      r.coverage.length +
      '；未适配输入 ' +
      r.inputs.filter((i) => !i.rows && !i.boundedRows && !i.details && !i.excludedBySelection).length +
      ' 份。',
    ...r.health.priorityRows
      .filter((i) => r.series[i].targetStatus === 'missed')
      .slice(0, 8)
      .map((i) => '- 超标 ' + healthReading(r, i).join(' · ')),
    ...(r.health.counts.missed > 8
      ? ['另有 ' + (r.health.counts.missed - 8) + ' 条超标，详见完整报告。']
      : []),
    ...r.health.missing
      .filter((id) => Object.hasOwn(focus, id))
      .map((id) => '- 重点场景缺数据 ' + focus[id] + ' · ' + id),
    ...r.health.priorityRows
      .filter((i) => Object.hasOwn(focus, r.series[i].id) && r.series[i].targetStatus !== 'missed')
      .slice(0, 12)
      .map((i) => '- ' + healthReading(r, i).join(' · ')),
    ...r.health.missingRecovery.map((i) => '- 同条件回落读数缺失 · ' + healthReading(r, i)[1]),
    ...reg
      .slice(0, 8)
      .map((s) => '- ' + s.id + ' · 中位变化 ' + fmt(s.delta) + ' · p95 变化 ' + fmt(s.p95Delta)),
    '',
  ].join('\n');
}
function wireEvidence() {
  const links = new Map();
  document.getElementById('sources').onchange = async (event) => {
    for (const url of links.values()) URL.revokeObjectURL(url);
    links.clear();
    const status = document.getElementById('verified');
    try {
      for (const file of event.target.files) {
        const bytes = await file.arrayBuffer();
        const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
          .map((n) => n.toString(16).padStart(2, '0'))
          .join('');
        if (document.querySelector('[data-sha="' + sha + '"]'))
          links.set(
            sha,
            URL.createObjectURL(new Blob([bytes], { type: 'text/plain;charset=utf-8' })),
          );
      }
      status.textContent = '已匹配 ' + links.size + ' 份原件';
    } catch {
      status.textContent = '本浏览器无法校验本地文件';
    }
    for (const a of document.querySelectorAll('a[data-sha]')) {
      const url = links.get(a.dataset.sha);
      a.hidden = !url;
      if (url) a.href = url;
      else a.removeAttribute('href');
    }
  };
}
export function html(r) {
  const filters = ['platform', 'engine']
    .map(
      (k, i) =>
        '<label>' +
        ['平台', '引擎'][i] +
        ' <select id="' +
        k +
        '"><option value="">全部</option>' +
        [...new Set(r.series.map((s) => s.conditions[k] ?? 'unknown'))]
          .sort()
          .map((v) => '<option>' + escape(v) + '</option>')
          .join('') +
        '</select></label>',
    )
    .join(' ');
  const rows = r.catalog
    .map((g) => {
      const ss = r.series.filter((s) => s.id.startsWith(g.id + '.') || g.references.includes(s.id));
      const title = '<th>' + g.id + ' ' + g.title + '</th>';
      if (!ss.length)
        return (
          '<tr>' +
          title +
          '<td colspan="5">' +
          (g.id === 'E3' ? '缺少原生压缩后重建的成对起止收据' : '本批无观测') +
          '</td></tr>'
        );
      return ss
        .map((s) => {
          const refs = s.evidence
            .map((i) => {
              const e = r.evidence[i];
              return (
                '<details><summary>' +
                e.side +
                ' · ' +
                e.evidence.sha256.slice(0, 12) +
                ' · ' +
                escape(e.evidence.pointer) +
                '</summary><a hidden target="_blank" rel="noopener" data-sha="' +
                e.evidence.sha256 +
                '">打开已核对的本地原件</a><pre>' +
                escape(json(e)) +
                '</pre></details>'
              );
            })
            .join('');
          const unit = definitions.get(s.id).unit;
          return (
            '<tr ' +
            (s.id.startsWith(g.id + '.') ||
            (!r.catalog.some((owner) => s.id.startsWith(owner.id + '.')) &&
              g === r.catalog.find((owner) => owner.references.includes(s.id)))
              ? 'id="series-' + r.series.indexOf(s) + '" '
              : '') +
            'data-platform="' +
            escape(s.conditions.platform ?? 'unknown') +
            '" data-engine="' +
            escape(s.conditions.engine ?? 'unknown') +
            '">' +
            title +
            '<td>' +
            s.id +
            ' · ' +
            unit +
            '<small>' +
            [
              s.adapter,
              s.conditions.platform,
              s.conditions.engine,
              s.conditions.scenario,
              s.conditions.workload,
            ]
              .map((x) => escape(x ?? 'unknown'))
              .join(' · ') +
            '</small></td><td>' +
            value(s.baseline) +
            '</td><td>' +
            value(s.candidate) +
            '</td><td>' +
            s.status +
            (s.tailStatus ? '<small>p95 ' + s.tailStatus + '</small>' : '') +
            (s.delta != null
              ? '<small>Δ ' +
                fmt(s.delta) +
                ' · ' +
                (s.relative == null ? '相对变化未知' : fmt(s.relative * 100) + '%') +
                '</small>'
              : '') +
            '<small>目标 ' +
            (healthLabels[s.targetStatus] ?? '当前缺数据') +
            '</small></td><td><details><summary>' +
            s.evidence.length +
            ' 份收据</summary>' +
            escape(s.reasons.join(', ')) +
            refs +
            '</details></td></tr>'
          );
        })
        .join('');
    })
    .join('');
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cindy 性能报告</title><style>:root{color-scheme:light dark;font:15px/1.55 system-ui}body{max-width:1400px;margin:auto;padding:3vw}small{display:block;opacity:.74}table{width:100%;border-collapse:collapse}th,td{text-align:left;vertical-align:top;padding:.65rem;border-bottom:1px solid GrayText}select{font:inherit}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:22rem;overflow:auto}.matrix{overflow:auto}label{margin-right:1rem}summary{cursor:pointer}</style><main><h1>Cindy 性能报告</h1><p>' +
    escape(markdown(r).split('\n')[2]) +
    '</p>' +
    selectionLines(r)
      .map((line) => '<p>' + escape(line) + '</p>')
      .join('') +
    healthPanel(r) +
    (r.waitAnalysis?.rows.length ? '<h2>用户等待与控制归属</h2><p>'+escape(r.waitAnalysis.rule)+'</p>'+
      r.waitAnalysis.cases.map(c=>'<p>'+escape(caseText(c))+'</p>').join('')+'<table><thead><tr>'+
      ['版本侧','字段','范围','控制归属','场景或终态','实测','边界与限制','证据'].map(c=>'<th>'+c+'</th>').join('')+
      '</tr></thead><tbody>'+r.waitAnalysis.rows.map(row=>'<tr>'+waitCells(row).map(c=>'<td style="overflow-wrap:anywhere">'+escape(c)+'</td>').join('')+'</tr>').join('')+'</tbody></table>' : '') +
    '<details open><summary>版本概览</summary><p>基线 ' +
    escape(r.versions.baseline.join(', ') || '无') +
    '<br>候选 ' +
    escape(r.versions.candidate.join(', ') || '无') +
    '</p></details>' +
    (r.observationDetails?.length ? '<h2>区间与采样覆盖</h2><p>B3 下界从已绑定输入锚点算到产品终态，上界从同一 Main 在提交前取时算到终态。区间不参与标量阈值和版本比较。资源类型缺席仅覆盖列出的采样点。</p><table><thead><tr><th>版本侧</th><th>字段</th><th>结果</th><th>范围与精度</th><th>原件 SHA-256 与位置</th></tr></thead><tbody>' +
      r.observationDetails.map(d => '<tr>'+detailCells(d).map(c=>'<td style="overflow-wrap:anywhere">'+escape(c)+'</td>').join('')+'</tr>').join('') + '</tbody></table>' : '') +
    '<h2>指标矩阵</h2><p>下方筛选只作用于指标矩阵；上方健康面板展示当前侧全部场景。</p><p>分布依次显示每份录制中位数的中位数、p95 的中位数、全组最大值。曲线显示首末点，可展开收据查看完整序列。B2 引用 G2 的同一批延迟收据。</p>' +
    filters +
    '<details><summary>核对原始 JSON</summary><p>选择本机原件，SHA-256 匹配后可从收据打开原件。文件仅在当前浏览器标签内读取。</p><input type="file" id="sources" multiple accept=".json"><output id="verified"></output></details><div class="matrix" id="metric-matrix"><table><thead><tr><th>指标</th><th>测量与单位</th><th>基线</th><th>候选</th><th>版本 / 目标</th><th>证据</th></tr></thead><tbody>' +
    rows +
    '</tbody></table></div></main><script>(' +
    wireEvidence.toString() +
    ')();const filters=[...document.querySelectorAll("select")];function filter(){for(const row of document.querySelectorAll("#metric-matrix tbody tr"))row.hidden=filters.some(f=>f.value && row.dataset[f.id]!==f.value)}filters.forEach(f=>f.onchange=filter);document.querySelectorAll("a[href^=\\"#series-\\"]").forEach(a=>a.onclick=()=>{filters.forEach(f=>f.value="");filter();const receipt=document.getElementById(a.hash.slice(1))?.querySelector("details");if(receipt)receipt.open=true;})</script></html>'
  );
}
export async function main(args, evidenceMetadata = new Map(), expectedSourceHashes = new Map()) {
  const files = { baseline: [], candidate: [] },
    inputs = [],
    groups = { baseline: [], candidate: [] };
  let out, md, calibration;
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i],
      v = args[i + 1];
    if (!v || v.startsWith('--')) throw Error('Missing argument');
    if (key === '--baseline' || key === '--candidate') files[key.slice(2)].push(v);
    else if (key === '--out' && !out) out = v;
    else if (key === '--markdown-only' && !md) md = v;
    else if (key === '--targets' && !calibration) calibration = v;
    else throw Error('Unknown or repeated option');
  }
  if (!files.baseline.length || Boolean(out) === Boolean(md))
    throw Error(
      'Use --baseline FILE [--candidate FILE] and either --out NEW_DIR or --markdown-only NEW_FILE',
    );
  const selections = { baseline: null, candidate: null };
  const topLevelSeen = new Set();
  const contributions = [];
  async function collect(file, side, meta = {}, spec = null, allowBundle = true, allowed = null) {
    const { value: x, sha256 } = await readBoundedJson(file);
    const expectedHash = expectedSourceHashes.get(resolve(file));
    if (expectedHash !== undefined && sha256 !== expectedHash) throw Error('Source SHA-256 mismatch');
    if (allowBundle) {
      const selection =
        ['cindy-report-inputs', 'cindy-unified-performance'].includes(x?.kind) &&
        x.selection !== undefined
          ? readSelection(x.selection)
          : null;
      if (topLevelSeen.has(side) && JSON.stringify(selection) !== JSON.stringify(selections[side]))
        throw Error('Mixed run selections within comparison side');
      topLevelSeen.add(side);
      selections[side] = selection;
      allowed = selectedMetrics(selection);
    }
    if (x?.kind === 'cindy-report-inputs' && allowBundle) {
      if (x.protocolVersion !== 1 || !Array.isArray(x.sources))
        throw Error('Unsupported input manifest');
      for (const s of x.sources)
        await collect(resolve(dirname(file), s.file), side, s.manifest ?? {}, s, false, allowed);
      return;
    }
    if (spec?.sha256 && spec.sha256 !== sha256) throw Error('Source SHA-256 mismatch');
    const proof = await supplementalProof(file,sha256,spec) ?? await accountFieldProof(x,file,spec) ?? await startupRepeatProof(x,file,sha256,spec) ?? await pinnedToolInput(file, sha256, spec?.sceneId) ??
      await pinnedDiagnosticInput(file, sha256, spec?.sceneId) ??
      await devSpecialistProof(file, sha256, spec?.sceneId, spec?.runId);
    const bounds=await readWaitBounds(x,sha256,file);
    let projection;
    try {
      projection = adapt(x, sha256, Object.fromEntries(Object.entries({...evidenceMetadata.get(sha256),...meta}).filter(([,v])=>v!=null)),proof);
    } catch (err) {
      if (
        !(err instanceof TypeError) &&
        !/^Invalid manifest|^Unsupported .*report/.test(err.message)
      )
        throw err;
      projection = { adapter: 'invalid-or-incomplete-format', rows: [] };
    }
    const adapter = x?.kind === 'cindy-b3-submit-terminal-evidence' ? 'submit-terminal-bound' : projection.adapter;
    const rows = allowed ? projection.rows.filter((row) => allowed.has(row.id)) : projection.rows;
    if (adapter === 'history-route') {
      // Only consult fixed sibling names and only trust the bytes bound by the index.
      for (const a of x.attempts.filter((a) => a && /^run\d+$/.test(a.name))) {
        const linked = rows.filter((r) => r.run === a.rawSha256);
        if (!linked.length) continue;
        try {
          const raw = await readBoundedJson(join(dirname(file), a.name + '-report.json'));
          const otel = await readBoundedJson(join(dirname(file), a.name + '-otel.json'));
          if (raw.sha256 !== a.rawSha256 || otel.sha256 !== a.otelSha256)
            throw Error('Source SHA-256 mismatch');
          if (raw.value.reportId !== a.reportId) throw Error('Source identity mismatch');
          const chromium = x.sceneId === 'package-history' && (a.chromiumArtifact || raw.value.chromium?.exportStatus)
            ? await verifyHistoryTrace(dirname(file), a, raw.value) : undefined;
          for (const r of linked) {
            for (const [k, allowed] of [
              ['platform', ['win32', 'darwin', 'linux']],
              ['arch', ['x64', 'arm64', 'ia32']],
            ])
              if (allowed.includes(raw.value[k])) r.conditions[k] = raw.value[k];
            r.evidence.related = { desktop: raw.sha256, otel: otel.sha256, ...(chromium ? { chromium } : {}) };
            r.eligible &&=
              raw.value.partial === false &&
              raw.value.droppedEvents === 0 &&
              raw.value.otel?.droppedSpans === 0 &&
              raw.value.otel?.incompleteSpans === 0;
          }
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
          for (const r of linked) r.eligible = false;
        }
      }
    }
    if (adapter === 'package-reply' && rows.length) {
      try {
        const raw = await readBoundedJson(join(dirname(file), 'run1-report.json'));
        const otel = await readBoundedJson(join(dirname(file), 'run1-otel.json'));
        if (raw.sha256 !== x.rawSha256 || otel.sha256 !== x.otelSha256 ||
            raw.value.reportId !== x.turn?.reportId ||
            raw.value.partial !== false || raw.value.droppedEvents !== 0 ||
            raw.value.otel?.droppedSpans !== 0 || raw.value.otel?.incompleteSpans !== 0)
          throw Error('Source identity mismatch');
        for (const row of rows) row.evidence.related = { desktop: raw.sha256, otel: otel.sha256 };
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        for (const row of rows) row.eligible = false;
      }
    }
    for (const r of rows) {
      if (spec?.protocolVersion != null) r.protocol = Number(spec.protocolVersion);
      if (spec?.definitionVersion != null) r.definitionVersion = Number(spec.definitionVersion);
    }
    const observations = (await detailsFor(x, sha256, file, { ...evidenceMetadata.get(sha256), ...meta }))
      .filter(d => !allowed || allowed.has(d.id));
    contributions.push({ side, sha256, adapter, rows, observations, bounds: allowed && !allowed.has('B3.terminal') ? [] : bounds, totalRows: projection.rows.length });
  }
  for (const side of Object.keys(files)) for (const f of files[side]) await collect(f, side);
  const selection = selections[files.candidate.length ? 'candidate' : 'baseline'];
  const allowed = selectedMetrics(selection);
  const detailMap = new Map();
  for (const c of contributions) {
    const rows = allowed ? c.rows.filter((row) => allowed.has(row.id)) : c.rows;
    const details = c.observations.filter(d => !allowed || allowed.has(d.id));
    for (const d of details) {
      const key = JSON.stringify([c.side, d.id, d.evidence.sha256]);
      const previous = detailMap.get(key);
      if (previous) {
        const signature = item => JSON.stringify([item.state, item.reason, item.reportSha256,
          item.outcome, item.intervalMs, item.traceId, item.spanId, item.phase, item.windows,
          item.validInventories, item.presentInventories, item.sampleIndexes, item.nativeTypes,
          item.samplesWithValues, item.invalid, item.data?.count, item.data?.median, item.data?.p95, item.data?.max]);
        if (signature(previous) !== signature(d)) throw Error('Conflicting observation evidence');
      } else detailMap.set(key, { ...d, side:c.side });
    }
    inputs.push({
      side: c.side,
      sha256: c.sha256,
      adapter: c.adapter,
      rows: rows.length,
      ...(c.bounds.length && (!allowed||allowed.has('B3.terminal')) ? {boundedRows:c.bounds.length} : {}),
      ...(details.length ? { details:details.length } : {}),
      ...(c.totalRows > rows.length ? { excludedBySelection: c.totalRows - rows.length } : {}),
    });
    groups[c.side].push(...rows);
  }
  const targets = calibration ? (await readBoundedJson(calibration)).value : [];
  const r = compareReport(groups.baseline, groups.candidate, files.candidate.length > 0, targets);
  applySelection(r, selection, selections);
  r.inputs = inputs;
  const bounds=new Map();
  for(const c of contributions) for(const d of c.bounds){
    if(allowed&&!allowed.has(d.id))continue;
    const key=c.side+'/'+d.evidence.sha256;
    const item={...d,side:c.side};
    if(bounds.has(key) && JSON.stringify(bounds.get(key))!==JSON.stringify(item))throw Error('Conflicting bound evidence');
    bounds.set(key,item);
  }
  r.waitBounds=[...bounds.values()];
  r.waitAnalysis=makeWaitAnalysis(r);
  if (detailMap.size) r.observationDetails = [...detailMap.values()];
  r.health = currentHealth(r, files.candidate.length > 0);
  if (selection) {
    const observed = new Set(r.series.filter((s) => s[r.health.side]).map((s) => s.id));
    r.currentCoverage = r.catalog.map((g) => {
      const ids = [...g.metrics.map((m) => m.id), ...g.references];
      return {
        id: g.id,
        observed: ids.filter((id) => observed.has(id)),
        missing: ids.filter((id) => !observed.has(id)),
      };
    });
  }
  if (md) {
    await writeFile(md, markdown(r), { flag: 'wx' });
    return r;
  }
  await mkdir(out);
  for (const [file, content] of [
    ['comparison.json', json(r)],
    ['comparison.html', html(r)],
    ['comparison.md', markdown(r)],
    [
      'anomalies.json',
      json({
        schemaVersion: 1,
        health: {
          side: r.health.side,
          versionComparison: r.health.versionComparison,
          counts: r.health.counts,
          missing: r.health.missing,
          missingRecovery: r.health.missingRecovery.map((i) => ({
            id: 'H5.recovery',
            conditions: r.series[i].conditions,
          })),
          baselineOnly: r.health.baselineOnly.map((i) => ({
            id: r.series[i].id,
            conditions: r.series[i].conditions,
          })),
          exceptions: r.health.priorityRows
            .filter((i) => ['missed', 'insufficient-evidence'].includes(r.series[i].targetStatus))
            .map((i) => {
              const s = r.series[i];
              return {
                id: s.id,
                conditions: s.conditions,
                status: s.targetStatus,
                current: s[r.health.side],
                target: s.target,
                evidence: s.evidence.filter((k) => r.evidence[k].side === r.health.side),
              };
            }),
        },
        ...(r.selection ? { selection: r.selection, unselected: r.unselected } : {}),
        findings: r.findings,
        missing: r.coverage.filter((c) => !c.measured).map((c) => c.id),
        unidentified: inputs.filter((i) => !i.rows && !i.boundedRows && !i.excludedBySelection),
        baselineOnly: r.series.filter((s) => s.status === 'baseline-only').length,
        missingReasons: r.coverage
          .filter((c) => !c.measured)
          .map(({ id, reason }) => ({ id, reason })),
        evidence: Object.fromEntries(
          [...new Set(r.findings.flatMap((f) => f.evidence))].map((i) => [
            i,
            r.evidence[i].evidence,
          ]),
        ),
      }),
    ],
  ])
    await writeFile(join(out, file), content, { flag: 'wx' });
  return r;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv.slice(2))
    .then((r) => console.log(markdown(r)))
    .catch((e) => {
      console.error(
        'Report failed:',
        e.code ??
          (e.message?.includes('SHA-256') ? 'source hash mismatch' : 'invalid input or output'),
      );
      process.exitCode = 1;
    });
