import { isDeepStrictEqual } from 'node:util';
import { open, mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { extract } from './diagnosis-observations.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const digest = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/i.test(s);
const label = (s) => (typeof s === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(s) ? s : null);
const rev = (s) => (typeof s === 'string' && /^[a-f0-9]{7,64}$/i.test(s) ? s : null);
async function read(file) {
  const h = await open(file, 'r');
  try {
    const stat = await h.stat();
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw Error('Invalid JSON source size');
    const bytes = Buffer.alloc(stat.size);
    let pos = 0;
    while (pos < bytes.length) {
      const { bytesRead } = await h.read(bytes, pos, bytes.length - pos, pos);
      if (!bytesRead) throw Error('Source truncated');
      pos += bytesRead;
    }
    const after = await h.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw Error('Source changed');
    return { value: JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')), sha256: sha(bytes) };
  } finally {
    await h.close();
  }
}
const escape = (v) =>
  String(v).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const fmt = (v) => (typeof v === 'number' ? Number(v.toFixed(2)) : '未知');
function synopsis(row) {
  const d = row.data;
  if (row.kind === 'startup-stages')
    return `${fmt(d.i18nToMainMs)} + ${fmt(d.preAppToLoadedMs)} ms，占 ${fmt(d.editableMs)} ms 的 ${fmt(d.combinedSharePct)}%`;
  if (row.kind === 'history-page')
    return `${d.scannedRows} 行 / ${d.returnedItems} 项；路由 ${fmt(d.routeToFirstDomMs)} ms，Reader ${fmt(d.readerMs)} ms`;
  return `会话 ${d.sessionIndex} · ${d.terminal} · ${d.httpAttempts} 次 HTTP（${Object.entries(
    d.statusCounts,
  )
    .map(([k, n]) => k + ' × ' + n)
    .join('，')}）· ${d.requestBytes} B`;
}
function investigations(rows) {
  const leads = [];
  const ids = (kind) => rows.flatMap((r, i) => (r.kind === kind ? [i] : []));
  const startup = ids('startup-stages');
  if (startup.length)
    leads.push({
      kind: 'startup-stages',
      observations: startup,
      recordings: startup.length,
      hypothesis: '优先细查两个开发版加载区间的模块装载和调度。',
      counterevidence:
        '相同区间包含等待；启动总时长和区间占比不能拆出编译、磁盘或 CPU 独占成本。不同开发场景各自只有本轮录制。',
      reproduce:
        '按同构建、profile 和缓存条件复查同一 metrics 对象的两个区间与 processToComposerEditableDomMs；分别求和再除总时长。',
    });
  for (const scene of new Set(rows.filter((r) => r.kind === 'history-page').map((r) => r.scene))) {
    const group = ids('history-page').filter((i) => rows[i].scene === scene);
    const timed = group.filter((i) =>
      numberPair(rows[i].data.readerMs, rows[i].data.routeToFirstDomMs),
    );
    const slowest = (key) =>
      timed.length
        ? timed.reduce((a, b) => (rows[a].data[key] >= rows[b].data[key] ? a : b))
        : null;
    const route = slowest('routeToFirstDomMs'),
      reader = slowest('readerMs');
    leads.push({
      kind: 'history-page',
      observations: group,
      recordings: new Set(group.map((i) => rows[i].data.rawSha256)).size,
      slowestRouteObservation: route,
      slowestReaderObservation: reader,
      hypothesis: '检查首段 Reader 的读取范围与后续路由阶段。',
      counterevidence:
        route !== null && reader !== route
          ? '同组最慢路由和最慢 Reader 出现在不同录制；扫描量不能单独解释路由尾部。'
          : '行与返回项语义不同；单次比值不足以归因。',
      reproduce:
        '逐个正式 attempt 读取同一 readerAttributes；按该轮关联 routeToFirstDomMs 和 readerMs，排除 warmup。',
    });
  }
  const calls = ids('session-http'),
    failed = calls.filter((i) => rows[i].data.terminal === 'failed');
  if (failed.length)
    leads.push({
      kind: 'session-http',
      observations: calls,
      failedObservations: failed,
      recordings: new Set(calls.map((i) => rows[i].source)).size,
      hypothesis: '对照失败会话在夹具和引擎边界的重复 HTTP 尝试，定位重试发起方。',
      counterevidence:
        '成功同伴与其他引擎单列；注入错误和假服务不能证明线上重试、账单或产品故障率。',
      reproduce:
        '在同一报告内按 sessions[i].id 匹配 requests[j].sessionId，逐尝试复核序号、状态和正文大小，再与 wireDenominator 和终态分母对账。',
    });
  return leads;
}
function numberPair(a, b) {
  return Number.isFinite(a) && Number.isFinite(b);
}
function html(pack, investigationsHtml) {
  const sections = [
    ['approvedTargetBreaches', '已审核目标超标'],
    ['comparableRegressions', '可比版本退化'],
    ['observations', '待复验线索与对照'],
    ['insufficient', '证据不足'],
  ];
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Cindy 离线诊断</title><style>:root{color-scheme:light dark;font:16px/1.55 system-ui}main{max-width:76rem;margin:auto;padding:2rem}article{border-top:1px solid GrayText;padding:.6rem 0}summary{cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style><main><h1>Cindy 离线诊断</h1><p>本侧 ' +
    pack.inputsVerified +
    ' 份输入已校验。每份并发录制可含多个会话，不能累加成独立录制。</p>' +
    sections
      .map(
        ([k, title]) =>
          '<section><h2>' +
          title +
          '（' +
          pack[k].length +
          '）</h2>' +
          pack[k]
            .map(
              (row, i) =>
                (k === 'observations' ? '<article id="observation-' + i + '">' : '<article>') +
                '<strong>' +
                escape(row.scene ?? row.metric) +
                '</strong> · ' +
                escape(row.data ? synopsis(row) : (row.reason ?? row.status)) +
                '<p>' +
                escape(row.boundary ?? '') +
                '</p><details><summary>条件、原件与字段</summary><pre>' +
                escape(
                  JSON.stringify({ ...row, sourceLocator: pack.sources[row.source] }, null, 2),
                ) +
                '</pre></details></article>',
            )
            .join('') +
          '</section>',
      )
      .join('') +
    investigationsHtml +
    '</main></html>'
  );
}
export async function generate({ inputs, comparison, out, approvedTargets, snapshot }) {
  const manifest = await read(inputs),
    report = await read(comparison),
    m = manifest.value,
    r = report.value;
  if (
    m.kind !== 'cindy-report-inputs' ||
    m.protocolVersion !== 1 ||
    !Array.isArray(m.sources) ||
    r.kind !== 'cindy-unified-performance' ||
    r.schemaVersion !== 1
  )
    throw Error('Unsupported manifest or report');
  const side = r.health?.side;
  if (!['baseline', 'candidate'].includes(side)) throw Error('Unknown report side');
  const snapshotFile = snapshot ? await read(snapshot) : null;
  const original = snapshotFile?.value ?? r;
  if (snapshotFile) {
    const currentInputs=r.inputs.filter(i=>i.side===side);
    if(currentInputs.length!==1 || currentInputs[0].adapter!=='unified-report' || currentInputs[0].sha256!==snapshotFile.sha256 ||
       original.kind!=='cindy-unified-performance'||original.schemaVersion!==1)throw Error('Comparison snapshot mismatch');
  }
  const actual = new Set(original.inputs.filter((i) => i.side === original.health.side).map((i) => i.sha256)),
    expected = new Set(m.sources.map((s) => s.sha256));
  if (actual.size !== expected.size || [...expected].some((h) => !actual.has(h)))
    throw Error('Report and input manifest do not match');
  if (!isDeepStrictEqual(m.selection ?? null, r.selection ?? null))
    throw Error('Selection mismatch');
  const requested = m.selection ? new Set(m.selection.requested) : null;
  const relevant = (k) =>
    !requested ||
    (
      { 'startup-stages': ['A1'], 'history-page': ['F2'], 'session-http': ['I4', 'H7'] }[k] ?? []
    ).some((g) => requested.has(g));
  const pack = {
    schemaVersion: 1,
    kind: 'cindy-offline-diagnosis',
    side,
    manifestSha256: manifest.sha256,
    comparisonSha256: report.sha256,
    inputsVerified: 0,
    ...(snapshotFile?{snapshotSha256:snapshotFile.sha256}:{}),
    approvalRegistrySha256: null,
    approvedTargetBreaches: [],
    comparableRegressions: [],
    observations: [],
    insufficient: [],
    sources: {},
    units: {
      duration: 'ms',
      share: 'percent of the same recording',
      scannedRows: 'SQL rows',
      returnedItems: 'page items',
      rowsPerItem: 'rows/item',
      httpAttempts: 'requests',
      requestBytes: 'UTF-8 body bytes',
      samples: 'independent recordings per observation',
    },
    limits: [
      '单次线索只用于复验。成功会话、不同引擎及独立 profile 保持分开。',
      '每条收据通过输入清单定位；对照侧和本侧的报告字段由 comparisonSha256 绑定。',
    ],
  };
  const seen = new Set(),
    seenScene = new Map();
  for (const [i, s] of m.sources.entries()) {
    if (!digest(s.sha256) || typeof s.file !== 'string')
      throw Error('Missing source digest or locator at ' + i);
    const raw = await read(resolve(dirname(inputs), s.file));
    if (s.sha256 !== raw.sha256) throw Error('Source digest mismatch at ' + i);
    const scene = label(s.sceneId),
      x = raw.value;
    if (seen.has(raw.sha256)) {
      if (seenScene.get(raw.sha256) !== scene)
        throw Error('Conflicting scene assignment for one digest');
      continue;
    }
    seen.add(raw.sha256);
    seenScene.set(raw.sha256, scene);
    pack.inputsVerified++;
    pack.sources[raw.sha256] = {
      manifestPointer: '/sources/' + i + '/file',
      sourceDigestPointer: '/sources/' + i + '/sha256',
    };
    const { rows, gaps } = extract(scene, x);
    if (!rows.some((o) => relevant(o.kind)) && !gaps.some((o) => relevant(o.kind))) continue;
    const common = {
      scene,
      runId: label(s.runId),
      source: raw.sha256,
      build: {
        revision: rev(s.manifest?.revision ?? x.revision ?? x.conditions?.revision),
        sourceFingerprint: rev(
          s.manifest?.dirtyFingerprint ?? x.sourceFingerprint?.beforeDigest ?? x.sourceBefore,
        ),
        binarySha256: digest(x.binaryBefore) ? x.binaryBefore : null,
        buildType:
          label(s.manifest?.buildType) ??
          (x.scope === 'full-desktop-isolated-mock-hidden' ? 'dev-hidden-mock' : null),
      },
      engine: label(x.engine),
      platform: label(s.manifest?.platform ?? x.conditions?.platform),
    };
    for (const row of rows.filter((o) => relevant(o.kind)))
      pack.observations.push({ ...common, ...row });
    for (const gap of gaps.filter((o) => relevant(o.kind)))
      pack.insufficient.push({ ...common, ...gap });
  }
  for (const kind of ['startup-stages', 'history-page', 'session-http']) {
    if (
      relevant(kind) &&
      ![...pack.observations, ...pack.insufficient].some((row) => row.kind === kind)
    )
      pack.insufficient.push({
        kind,
        scene: '本轮输入',
        reason: '清单中无支持该边界的原件。',
        manifestPointer: '/sources',
      });
  }
  for (const [i, s] of (m.selection?.scenarios ?? []).entries()) {
    const kind =
      {
        'package-history': 'history-page',
        'package-startup': 'startup-stages',
        'package-startup-prepared': 'startup-stages',
        'dev-history': 'history-page',
        'dev-startup': 'startup-stages',
        'dev-lazy': 'startup-stages',
      }[s.id] ??
      (/^(pi|claude|codex)-concurrency-(failure|normal)$/.test(s.id) ? 'session-http' : null);
    if (
      kind &&
      relevant(kind) &&
      ![...pack.observations, ...pack.insufficient].some((o) => o.scene === s.id)
    )
      pack.insufficient.push({
        kind,
        scene: s.id,
        reason: '场景执行状态 ' + label(s.status) + '，没有可归属该场景的直接诊断原件。',
        manifestPointer: '/selection/scenarios/' + i,
      });
  }
  pack.investigations = investigations(pack.observations);
  const approval = approvedTargets ? await read(approvedTargets) : null;
  if (approval && !Array.isArray(approval.value)) throw Error('Invalid approval registry');
  pack.approvalRegistrySha256 = approval?.sha256 ?? null;
  for (const [i, s] of r.series.entries()) {
    const current = s[side];
    if (!current) continue;
    const meta = {
      metric: s.id,
      adapter: s.adapter,
      conditions: s.conditions,
      samples: current.samples,
      current,
      comparisonPointer: '/series/' + i,
      evidence: s.evidence.map((j) => ({
        comparisonPointer: '/evidence/' + j,
        side: r.evidence[j].side,
        ...r.evidence[j].evidence,
      })),
    };
    if (
      side === 'candidate' &&
      s.baseline?.samples >= 3 &&
      s.candidate?.samples >= 3 &&
      (s.status === 'descriptive-regression' || s.tailStatus === 'descriptive-regression') &&
      s.status !== 'incomparable'
    ) {
      pack.comparableRegressions.push({
        ...meta,
        status: 'descriptive-regression',
        baseline: s.baseline,
        delta: s.delta,
        p95Delta: s.p95Delta,
        reason: '既有比较器判定同条件描述性退化；根因尚待复核。',
      });
    }
    if (s.targetStatus === 'missed') {
      const t = s.target;
      const ai = approval?.value.findIndex(
        (a) =>
          a.reviewStatus === 'approved' &&
          a.id === s.id &&
          a.adapter === s.adapter &&
          a.protocol === r.protocolVersion &&
          a.definitionVersion ===
            r.catalog.flatMap((g) => g.metrics).find((m) => m.id === s.id)?.definitionVersion &&
          digest(a.calibrationSha256) &&
          a.calibrationSha256 === t?.calibrationSha256 &&
          a.value === t.value &&
          a.bound === t.bound &&
          Object.keys(s.conditions)
            .filter((k) => !['revision', 'build'].includes(k))
            .every((k) => s.conditions[k] != null && a.conditions?.[k] === s.conditions[k]),
      );
      if (ai >= 0)
        pack.approvedTargetBreaches.push({
          ...meta,
          target: t,
          approvalPointer: '/' + ai,
          status: 'reviewed-target-missed',
        });
      else
        pack.insufficient.push({ ...meta, reason: '报告列出目标未达，但未匹配已审核预算收据。' });
    }
  }
  pack.comparisonCoverage = {
    series: r.series.length,
    uncalibrated: r.series.filter((s) => s[side] && s.targetStatus === 'uncalibrated').length,
    incomparable: r.series.filter((s) => s.status === 'incomparable').length,
    versionAssessment:
      r.health.versionComparison ?? (side === 'baseline' ? 'not-evaluated' : 'requested'),
  };
  const investigationsHtml =
    '<h2>定向复验</h2>' +
    pack.investigations
      .map(
        (lead) =>
          '<article><strong>' +
          escape(lead.kind) +
          '</strong> · ' +
          lead.recordings +
          ' 份录制<p>' +
          escape(lead.hypothesis) +
          '</p><p>' +
          escape(lead.counterevidence) +
          '</p><p>' +
          escape(lead.reproduce) +
          '</p>' +
          lead.observations
            .map((i) => '<a href="#observation-' + i + '">收据 ' + (i + 1) + '</a>')
            .join(' · ') +
          '</article>',
      )
      .join('');
  const page = html(pack, investigationsHtml);
  await mkdir(out);
  await writeFile(join(out, 'diagnosis.json'), JSON.stringify(pack, null, 2) + '\n', {
    flag: 'wx',
  });
  await writeFile(join(out, 'diagnosis.html'), page, { flag: 'wx' });
  return pack;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2),
    o = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = {
      '--inputs': 'inputs',
      '--comparison': 'comparison',
      '--out': 'out',
      '--approved-targets': 'approvedTargets',
      '--snapshot': 'snapshot',
    }[args[i]];
    if (!key || o[key] || !args[i + 1]) throw Error('Invalid arguments');
    o[key] = args[i + 1];
  }
  if (!o.inputs || !o.comparison || !o.out)
    throw Error('Expected --inputs FILE --comparison FILE --out NEW_DIR');
  generate(o)
    .then((p) =>
      console.log(
        JSON.stringify({
          sources: p.inputsVerified,
          observations: p.observations.length,
          insufficient: p.insufficient.length,
        }),
      ),
    )
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
}
