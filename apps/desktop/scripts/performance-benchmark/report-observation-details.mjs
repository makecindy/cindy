import { distribution } from './metrics.mjs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { readBoundedJson } from './analyze.mjs';
import { resolveBound } from './report-submit-terminal-bound.mjs';
import { desktopOtherCoverage } from './desktop-other-coverage.mjs';
import { validReconstruction } from './real-usage/reconstruction.mjs';

const roles = new Map([
  ['Browser', 'main'],
  ['Tab', 'renderer'],
  ['GPU', 'gpu'],
  ['Utility', 'utility'],
  ...['Zygote', 'Sandbox helper', 'Pepper Plugin', 'Pepper Plugin Broker'].map((t) => [t, 'other']),
]);
const finite = Number.isFinite;
const nonnegative = (n) => finite(n) && n >= 0;
const digest = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const phases = {
  'H1.other': 'idle',
  'H2.other': 'active',
  'H3.other': 'active',
  'H4.other': 'active',
};
const units = {
  'H1.other': 'percent',
  'H2.other': 'percent',
  'H3.other': 'MiB',
  'H4.other': 'MiB',
};
function inventory(s, fixture, mainPid) {
  const list = fixture ? s.processes : s.processInventory;
  if (!Array.isArray(list) || !list.length || !nonnegative(s.atMs)) return;
  const pids = new Set(),
    types = new Set(),
    other = new Map();
  let owner = false;
  for (const p of list) {
    const type = fixture ? p?.nativeType : p?.type;
    if (
      !roles.has(type) ||
      (fixture && roles.get(type) !== p.role) ||
      !Number.isSafeInteger(p.pid) ||
      p.pid < 1 ||
      pids.has(p.pid) ||
      !finite(p.createdAt) ||
      p.createdAt <= 0
    )
      return;
    pids.add(p.pid);
    types.add(type);
    owner ||= type === 'Browser' && p.pid === mainPid;
    if (roles.get(type) === 'other') other.set(p.pid + '/' + p.createdAt, p);
  }
  return owner ? { at: s.atMs, types, other } : undefined;
}

export function otherWindows(x, sha) {
  if (x?.schema === 'cindy-h1-owned-login-idle')
    return [
      {
        id: 'H1.other',
        kind: 'electron-other',
        source: 'login-subset',
        phase: 'idle',
        state: 'outside-scope',
        windows: Array.isArray(x.samples) ? x.samples.length : 0,
        validInventories: 0,
        presentInventories: 0,
        invalid: 0,
        nativeTypes: [],
        sampleIndexes: [],
        samplesWithValues: 0,
        data: null,
        reason: 'main-renderer-subset',
        evidence: { sha256: sha, pointer: '/samples' },
      },
    ];
  const fixture = x?.schema === 'cindy-resource-role-fixture-v1';
  if (!fixture && x?.schema !== 'cindy-resource-soak') return [];
  const complete = fixture
    ? x.status === 'completed' &&
      x.sourceStable === true &&
      digest(x.sourceBefore) &&
      x.sourceBefore === x.sourceAfter &&
      x.exit?.code === 0 &&
      x.cleanup?.mainExited === true &&
      x.cleanup?.allObservedExited === true &&
      x.externalRequests === 0
    : x.status === 'completed' &&
      x.closed === true &&
      x.runtimeInputsStable === true &&
      x.mainExited === true &&
      x.mainIdentity?.pid === x.mainPid &&
      x.exitIdentity?.mainPid === x.mainPid;
  const samples = Array.isArray(x.samples) ? x.samples : [];
  return Object.entries(phases).map(([id, phase]) => {
    const indexes = [];
    const rows = [];
    const types = new Set();
    let present = 0,
      read = 0;
    for (const [index, s] of samples.entries()) {
      if (
        !s ||
        !(s.phase === phase || (!fixture && [phase + '-start', phase + '-end'].includes(s.phase)))
      )
        continue;
      indexes.push(index);
      const item = complete ? inventory(s, fixture, x.mainPid) : undefined;
      rows.push(item);
      if (item) {
        read++;
        if (item.other.size) present++;
        for (const type of item.types) types.add(type);
      }
    }
    const values = [];
    let invalid = rows.length - read;
    const ordered = rows.every((r, i) => !r || !rows[i - 1] || r.at > rows[i - 1].at);
    if (!ordered) invalid++;
    if (ordered && fixture && id === 'H3.other') {
      for (const r of rows) {
        if (!r?.other.size) continue;
        const bytes = [...r.other.values()].map((p) => p.workingSetBytes);
        if (bytes.every(nonnegative)) values.push(bytes.reduce((a, b) => a + b, 0) / 1048576);
        else invalid++;
      }
    } else if (ordered && fixture && id === 'H4.other') {
      // Maintain a separate continuous history per incarnation. A gap ends that history.
      const history = new Map();
      const finish = (h) => {
        if (h.n >= 2) values.push((h.last - h.first) / 1048576);
        else invalid++;
      };
      for (const r of rows) {
        for (const [k, h] of history)
          if (!r?.other.has(k)) {
            finish(h);
            history.delete(k);
          }
        for (const [k, p] of r?.other ?? []) {
          if (!nonnegative(p.workingSetBytes)) {
            if (history.has(k)) {
              finish(history.get(k));
              history.delete(k);
            }
            invalid++;
            continue;
          }
          const h = history.get(k) ?? { first: p.workingSetBytes, n: 0 };
          h.last = p.workingSetBytes;
          h.n++;
          history.set(k, h);
        }
      }
      for (const h of history.values()) finish(h);
    } else if (ordered && fixture && (id === 'H1.other' || id === 'H2.other')) {
      for (let i = 1; i < rows.length; i++) {
        const a = rows[i - 1],
          b = rows[i];
        if (!a || !b || (!a.other.size && !b.other.size)) continue;
        const delta = [];
        for (const [k, p] of a.other) {
          const q = b.other.get(k);
          if (
            nonnegative(p.cpuSeconds) &&
            nonnegative(q?.cpuSeconds) &&
            q.cpuSeconds >= p.cpuSeconds
          )
            delta.push(q.cpuSeconds - p.cpuSeconds);
        }
        if (!delta.length || delta.length !== a.other.size || delta.length !== b.other.size)
          invalid++;
        else values.push((100000 * delta.reduce((m, n) => m + n, 0)) / (b.at - a.at));
      }
    }
    const state = values.length
      ? invalid
        ? 'partial'
        : 'measured'
      : complete && read && !present && !invalid
        ? 'absent-at-samples'
        : 'invalid';
    return {
      id,
      kind: 'electron-other',
      phase,
      state,
      source: fixture ? 'electron-component' : 'offscreen-soak',
      windows: rows.length,
      validInventories: read,
      presentInventories: present,
      invalid,
      nativeTypes: [...types].sort(),
      sampleIndexes: indexes,
      samplesWithValues: values.length,
      data: values.length ? distribution(values, units[id]) : null,
      reason:
        state !== 'invalid'
          ? null
          : !complete
            ? 'recording-rejected'
            : !rows.length
              ? 'no-inventory'
              : !ordered
                ? 'unordered-clock'
                : invalid && read !== rows.length
                  ? 'unclassified-inventory'
                  : present
                    ? 'missing-compatible-counters'
                    : 'unclassified-inventory',
      evidence: { sha256: sha, pointer: '/samples' },
    };
  });
}

const counts = [
  'windows',
  'validInventories',
  'presentInventories',
  'invalid',
  'samplesWithValues',
];
const states = ['absent-at-samples', 'invalid', 'partial', 'measured', 'outside-scope'];
const resourceReasons = [
  'recording-rejected',
  'no-inventory',
  'unordered-clock',
  'unclassified-inventory',
  'sample-quality-unverified',
  'recording-incomplete',
  'missing-compatible-counters',
  'main-renderer-subset',
];
const boundReasons = [
  'recording',
  'main-incarnation',
  'activation-or-anchor',
  'exclusive-parent',
  'terminal-provenance',
  'terminal-status',
  'clock',
  'causal-order',
  'missing-report',
  'report-hash',
  'manifest',
];
const nonnegativeInteger = (n) => Number.isSafeInteger(n) && n >= 0;
function reimport(d) {
  if (!d || !digest(d.evidence?.sha256)) return;
  if(d.kind==='native-observation-gap'&&d.id==='E3.reconstruct'&&d.state==='invalid'&&d.engine==='pi'&&typeof d.reason==='string'&&/^[a-z-]{1,64}$/.test(d.reason))return {
    id:d.id,kind:d.kind,state:d.state,reason:d.reason,engine:'pi',evidence:{sha256:d.evidence.sha256,pointer:'/status'}
  };
  const evidence = {
    sha256: d.evidence.sha256,
    pointer: d.kind === 'b3-bound' ? '/evidence' : '/samples',
  };
  if (d.kind === 'b3-bound' && d.id === 'B3.terminal') {
    const shared = { id: d.id, kind: d.kind, evidence, exactMs: null };
    if (d.state === 'invalid' && boundReasons.includes(d.reason))
      return { ...shared, state: 'invalid', reason: d.reason };
    const [lo, hi] = Array.isArray(d.intervalMs) ? d.intervalMs : [];
    if (
      d.state !== 'bounded' ||
      !nonnegative(lo) ||
      !finite(hi) ||
      hi < lo ||
      !['success', 'failed', 'cancelled'].includes(d.outcome) ||
      d.paddingMs !== 0.001 ||
      !digest(d.reportSha256) ||
      !/^[a-f0-9]{32}$/.test(d.traceId) ||
      !/^[a-f0-9]{16}$/.test(d.spanId)
    )
      return;
    return {
      ...shared,
      state: 'bounded',
      outcome: d.outcome,
      intervalMs: [lo, hi],
      widthMs: hi - lo,
      paddingMs: 0.001,
      reportSha256: d.reportSha256,
      traceId: d.traceId,
      spanId: d.spanId,
    };
  }
  const phase =
    d.source === 'desktop-recording' && ['H3.other', 'H4.other'].includes(d.id)
      ? 'recording'
      : phases[d.id];
  if (
    d.kind !== 'electron-other' ||
    !Object.hasOwn(phases, d.id) ||
    phase !== d.phase ||
    !states.includes(d.state) ||
    !['electron-component', 'offscreen-soak', 'login-subset', 'desktop-recording'].includes(
      d.source,
    ) ||
    counts.some((k) => !nonnegativeInteger(d[k])) ||
    d.presentInventories > d.validInventories ||
    d.validInventories > d.windows ||
    !Array.isArray(d.nativeTypes) ||
    !d.nativeTypes.every((t) => roles.has(t)) ||
    !Array.isArray(d.sampleIndexes) ||
    !d.sampleIndexes.every(nonnegativeInteger)
  )
    return;
  const observed = ['partial', 'measured'].includes(d.state);
  if (
    observed !== d.samplesWithValues > 0 ||
    (d.state === 'absent-at-samples' &&
      (d.windows === 0 || d.invalid || d.presentInventories || d.validInventories !== d.windows))
  )
    return;
  const result = {
    id: d.id,
    kind: d.kind,
    phase: d.phase,
    state: d.state,
    source: d.source,
    evidence,
    nativeTypes: [...new Set(d.nativeTypes)].sort(),
    sampleIndexes: [...d.sampleIndexes],
    reason: resourceReasons.includes(d.reason) ? d.reason : null,
    data: null,
  };
  for (const k of counts) result[k] = d[k];
  if (observed) {
    if (
      d.data?.count !== d.samplesWithValues ||
      ![d.data.median, d.data.p95, d.data.max].every(finite) ||
      d.data.median > d.data.p95 ||
      d.data.p95 > d.data.max
    )
      return;
    result.data = {
      count: d.data.count,
      median: d.data.median,
      p95: d.data.p95,
      max: d.data.max,
      unit: units[d.id],
    };
  }
  return result;
}
export async function detailsFor(x, sha, file, manifest = {}) {
  if(x?.kind==='cindy-native-reconstruction-v1' && (x.engine!=='pi'||!validReconstruction(x)))return [{
    id:'E3.reconstruct',kind:'native-observation-gap',state:'invalid',engine:'pi',
    reason:typeof x.status==='string'&&/^[a-z-]{1,64}$/.test(x.status)&&x.status!=='completed'?x.status:'invalid-endpoints',
    evidence:{sha256:sha,pointer:'/status'}
  }];
  if (!x || typeof x !== 'object') return [];
  if (
    x.version === 1 &&
    x.scope === 'local-desktop' &&
    Array.isArray(x.samples) &&
    Array.isArray(x.events) &&
    x.mode !== 'task-chain'
  ) {
    const c = desktopOtherCoverage(x);
    const ids = [
      ['H3.other', 'memory'],
      ['H4.other', 'growth'],
    ];
    if (/idle/i.test(manifest.scenario ?? '')) ids.push(['H1.other', 'cpu']);
    else if (
      manifest.activity === 'active' ||
      ['long-scroll', 'component-mount', 'stream-deltas', 'mount-cycles'].includes(
        manifest.scenario,
      )
    )
      ids.push(['H2.other', 'cpu']);
    return ids.map(([id, k]) => {
      const values = c[k],
        invalid = c.windows - c.valid + c.errors[k] + Number(c.incomplete);
      const state = values.length
        ? invalid
          ? 'partial'
          : 'measured'
        : c.valid && !c.present && !invalid
          ? 'absent-at-samples'
          : 'invalid';
      return {
        id,
        kind: 'electron-other',
        phase: k === 'cpu' ? phases[id] : 'recording',
        source: 'desktop-recording',
        state,
        windows: c.windows,
        validInventories: c.valid,
        presentInventories: c.present,
        invalid,
        nativeTypes: c.types,
        sampleIndexes: x.samples.map((_, i) => i),
        samplesWithValues: values.length,
        data: values.length ? distribution(values, units[id]) : null,
        reason:
          state !== 'invalid'
            ? null
            : c.incomplete
              ? 'recording-incomplete'
              : c.present
                ? 'missing-compatible-counters'
                : 'sample-quality-unverified',
        evidence: { sha256: sha, pointer: '/samples' },
      };
    });
  }
  if (x?.kind === 'cindy-unified-performance') {
    const side = x.health?.side === 'candidate' ? 'candidate' : 'baseline';
    return (Array.isArray(x.observationDetails) ? x.observationDetails : [])
      .filter((d) => d?.side === side)
      .map(reimport)
      .filter(Boolean);
  }
  if (x?.kind !== 'cindy-b3-submit-terminal-evidence') return otherWindows(x, sha);
  const fail = (reason) => [
    {
      id: 'B3.terminal',
      kind: 'b3-bound',
      state: 'invalid',
      exactMs: null,
      reason,
      evidence: { sha256: sha, pointer: '/evidence' },
    },
  ];
  if (
    x.version !== 1 ||
    !digest(x.evidence?.reportSha256) ||
    typeof x.reportFile !== 'string' ||
    basename(x.reportFile) !== x.reportFile ||
    !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.json$/.test(x.reportFile)
  )
    return fail('manifest');
  const parent = await realpath(dirname(file));
  let raw;
  try {
    const target = await realpath(join(parent, x.reportFile));
    if (dirname(target) !== parent) return fail('manifest');
    raw = await readBoundedJson(target);
  } catch {
    return fail('missing-report');
  }
  if (raw.sha256 !== x.evidence.reportSha256) return fail('report-hash');
  let b;
  try {
    b = resolveBound({ ...x.evidence, report: raw.value });
  } catch {
    return fail('recording');
  }
  if (!b.intervalMs) return fail(b.reason);
  const [lo, hi] = b.intervalMs;
  return [
    {
      id: 'B3.terminal',
      kind: 'b3-bound',
      state: 'bounded',
      outcome: b.outcome,
      intervalMs: [lo, hi],
      widthMs: hi - lo,
      paddingMs: 0.001,
      exactMs: null,
      reportSha256: raw.sha256,
      traceId: b.traceId,
      spanId: b.spanId,
      evidence: { sha256: sha, pointer: '/evidence' },
    },
  ];
}

const stateLabels = {
  'absent-at-samples': '采样有效，采样点未见该类型',
  invalid: '此字段采样无效或缺核验依据',
  measured: '有直接读数',
  partial: '有部分读数，覆盖不完整',
  'outside-scope': '采集范围未包含原生类型清单',
};
const sourceLabels = {
  'electron-component': '独立 Electron',
  'offscreen-soak': '离屏长稳',
  'login-subset': '登录页进程子集',
  'desktop-recording': 'Desktop 本地录制',
};
export function detailCells(d) {
  const role = d.side === 'baseline' ? '基线' : '候选';
  const reference = d.evidence.sha256 + '#' + d.evidence.pointer;
  if(d.kind==='native-observation-gap')return [role,d.id,'未知',d.reason,reference];
  if (d.kind === 'b3-bound') {
    if (d.state !== 'bounded') return [role, 'B3.terminal', '缺有效区间', d.reason, reference];
    const [lo, hi] = d.intervalMs;
    return [
      role,
      'B3.terminal',
      '实测区间 · ' + d.outcome,
      '[' +
        (Math.floor(lo * 1000) / 1000).toFixed(3) +
        ', ' +
        (Math.ceil(hi * 1000) / 1000).toFixed(3) +
        '] ms；宽度 ' +
        d.widthMs.toFixed(3) +
        ' ms；端点各外扩 0.001 ms，显示再向外取整。精确点值未知。',
      reference + '；report ' + d.reportSha256 + '；trace ' + d.traceId + '；span ' + d.spanId,
    ];
  }
  return [
    role,
    d.id,
    stateLabels[d.state],
    sourceLabels[d.source] +
      ' · ' +
      d.phase +
      '；有效清单 ' +
      d.validInventories +
      '/' +
      d.windows +
      '，见 other ' +
      d.presentInventories +
      ' 次，数值样本 ' +
      d.samplesWithValues +
      (d.data ? '，中位数 ' + d.data.median + ' ' + units[d.id] : '') +
      (d.nativeTypes.length ? '；类型 ' + d.nativeTypes.join(', ') : '') +
      (d.reason ? '；' + d.reason : ''),
    reference,
  ];
}
