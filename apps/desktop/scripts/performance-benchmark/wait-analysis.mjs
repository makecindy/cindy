import { basename, dirname, resolve } from 'node:path';
import { realpath } from 'node:fs/promises';
import { readBoundedJson } from './analyze.mjs';
import { resolveBound } from './report-submit-terminal-bound.mjs';

const digest = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
function bounded(d) {
  const p = d.intervalMs;
  return (
    d.id === 'B3.terminal' &&
    d.kind === 'b3-bound' &&
    d.state === 'bounded' &&
    d.exactMs === null &&
    ['success', 'failed', 'cancelled'].includes(d.outcome) &&
    Array.isArray(p) &&
    p.length === 2 &&
    p.every(Number.isFinite) &&
    p[0] >= 0 &&
    p[1] >= p[0] &&
    digest(d.reportSha256) &&
    digest(d.evidence?.sha256) &&
    d.evidence.pointer === '/evidence' &&
    /^[a-f0-9]{32}$/.test(d.traceId) &&
    /^[a-f0-9]{16}$/.test(d.spanId)
  );
}
export async function readWaitBounds(raw, sha, file) {
  if (raw?.kind === 'cindy-unified-performance') {
    const side = raw.health?.side === 'candidate' ? 'candidate' : 'baseline';
    const details = raw.waitBounds ?? raw.observationDetails;
    if (raw.schemaVersion !== 1 || raw.protocolVersion !== 1 || !Array.isArray(details)) return [];
    return details
      .filter((d) => d?.side === side && bounded(d))
      .map((d) => ({
        id: d.id,
        kind: 'b3-bound',
        state: 'bounded',
        outcome: d.outcome,
        exactMs: null,
        intervalMs: d.intervalMs,
        traceId: d.traceId,
        spanId: d.spanId,
        reportSha256: d.reportSha256,
        evidence: { sha256: d.evidence.sha256, pointer: '/evidence' },
      }));
  }
  if (
    raw?.kind !== 'cindy-b3-submit-terminal-evidence' ||
    raw.version !== 1 ||
    !digest(raw.evidence?.reportSha256) ||
    typeof raw.reportFile !== 'string' ||
    basename(raw.reportFile) !== raw.reportFile ||
    !/^[-\w]+\.json$/.test(raw.reportFile)
  )
    return [];
  try {
    const dir = await realpath(dirname(file)),
      target = await realpath(resolve(dir, raw.reportFile));
    if (dirname(target) !== dir) return [];
    const report = await readBoundedJson(target);
    if (report.sha256 !== raw.evidence.reportSha256) return [];
    const b = resolveBound({ ...raw.evidence, report: report.value });
    if (!b.intervalMs) return [];
    return [
      {
        id: 'B3.terminal',
        kind: 'b3-bound',
        state: 'bounded',
        outcome: b.outcome,
        intervalMs: b.intervalMs,
        exactMs: null,
        traceId: b.traceId,
        spanId: b.spanId,
        reportSha256: report.sha256,
        evidence: { sha256: sha, pointer: '/evidence' },
      },
    ];
  } catch (e) {
    if (e.code === 'ENOENT' || e instanceof TypeError) return [];
    throw e;
  }
}

const mixed = '混合',
  cindy = 'Cindy 实现',
  policy = '接入策略可影响',
  external = '工具服务端',
  unknown = '未知';
function explain(id, scenario) {
  switch (id) {
    case 'B1.firstDom':
      return [
        '用户等待至首段 DOM',
        mixed,
        '从来源所记提交到首段可见 DOM；早期夹具的起点精度须看提交收据。',
        '显示边界不含物理上屏；整段含引擎与调度。',
      ];
    case 'B2.cadence':
      return ['呈现频率', mixed, '流式 DOM 更新频率。', '不表示等待时长。'];
    case 'B3.terminal':
      return [
        '用户提交至产品终态',
        mixed,
        '同一输入的提交到成功、失败或取消。',
        '含排队、引擎及服务等待；终态不证明已上屏。',
      ];
    case 'B3.turnTerminal':
      return [
        '任务阶段',
        mixed,
        'task.turn 开始到产品终态。',
        '前置排队和编辑器提交可能不在此段。',
      ];
    case 'B3.layout':
      return [
        'Renderer 呈现阶段',
        cindy,
        '最终快照入站到对应行布局，Cindy 控制调度和渲染代码。',
        '包含浏览器调度；墙钟不能直接解释为 CPU 开销。',
      ];
    case 'B3.awaitAcceptance':
      return [
        '输入接纳等待',
        mixed,
        'Cindy 在本地登记输入，到同一输入接纳绑定。',
        '含可能的前轮等待、队列驻留和接纳处理；各方独占耗时未知。',
      ];
    case 'B3.beforeEnqueue':
      return ['登记到入队', cindy, '同一输入从 Main 登记到实际排入队列。', '该墙钟包含调度，不能视为独占 CPU。'];
    case 'B3.afterDequeue':
      return ['出队到接纳', mixed, '实际出队到同一输入接纳绑定。', '可能含准备、异步调度或引擎接纳，内部未拆分。'];
    case 'B3.queueResidence':
      return [
        '队列阶段',
        policy,
        'Cindy 队列入队到出队；串行化和并发策略可影响等待。',
        '前轮引擎或工具占用也可延迟出队；已包含于接纳等待。',
      ];
    case 'B4.union':
      return [
        '已观测宿主阶段并集',
        cindy,
        'Cindy 编排的宿主阶段，重叠只取一次。',
        '区间中可以有 I/O 或调度等待；未观测阶段未知。',
      ];
    case 'D2.coldCall':
      return [
        '冷启动总阶段',
        policy,
        '创建工具进程至首个客户端调用返回；连接复用策略可影响发生频次。',
        '含进程启动、握手、列工具和首调，不可整段归给 Cindy。',
      ];
    case 'D1.toolService':
      return [
        '工具内部阶段',
        external,
        '同一子进程、同 RPC，从记录收到调用到记录结果待写回。',
        '含夹具等待与记录成本；时钟仅在子进程内相减，不能推断引擎自身开销。',
      ];
    case 'D1.rpc':
      if (scenario?.startsWith('pi-stdio-transport-'))
        return [
          '传输往返阶段',
          mixed,
          '宿主 transport.send(tools/call) 到同连接同 ID 的 onmessage(result)。',
          '包含工具执行；两端调度与传输未拆开。',
        ];
      if (scenario?.startsWith('pi-bridge-client-'))
        return [
          'SDK 调用阶段',
          mixed,
          'client.callTool 入口到 Promise 返回。',
          '包住传输往返；SDK 和进程调度独占耗时未知。',
        ];
      return [
        '客户端调用阶段',
        mixed,
        '使用原适配器记录的工具请求到结果。',
        '该来源未证实更细传输边界。',
      ];
    default:
      return null;
  }
}

export function makeWaitAnalysis(report) {
  const rows = [];
  function push(id, scenario, data, side, evidence, engine, group, outcome) {
    const info = explain(id, scenario);
    if (!info) return;
    const [scope, control, boundary, limit] = info;
    rows.push({
      id,
      scope,
      control,
      boundary,
      limit,
      scenario,
      engine,
      side,
      group,
      outcome,
      data,
      evidence,
      exclusiveMs: null,
    });
  }
  for (const e of report.evidence) {
    if (!explain(e.id, e.conditions.scenario)) continue;
    push(e.id, e.conditions.scenario, e.data, e.side, e.evidence, e.conditions.engine, e.run, null);
  }
  for (const d of report.waitBounds) {
    const recordingTurns = report.evidence.filter(e =>
      e.side === d.side && e.id === 'B3.turnTerminal' && e.conditions.scenario === d.outcome &&
      (e.evidence.recordingSha256 ?? e.evidence.sha256) === d.reportSha256);
    const conditions = recordingTurns.length === 1 ? recordingTurns[0].conditions : null;
    push(
      d.id,
      'editor-submit',
      { intervalMs: d.intervalMs, exactMs: null, unit: 'ms' },
      d.side,
      { ...d.evidence, reportSha256: d.reportSha256 },
      conditions?.engine ?? null,
      d.traceId,
      d.outcome,
    );
  }
  const cases = rows
    .filter((row) => row.id === 'B3.terminal' && row.data.intervalMs)
    .map((total) => {
      // The bound verifier requires exactly one owned task.turn in this recording.
      const phases = rows.filter(
        (r) =>
          r.side === total.side &&
          (r.evidence.recordingSha256 ?? r.evidence.sha256) === total.evidence.reportSha256 &&
          ['B3.awaitAcceptance', 'B3.queueResidence', 'B3.beforeEnqueue', 'B3.afterDequeue', 'B3.turnTerminal', 'B4.union'].includes(r.id),
      );
      return {
        side: total.side,
        outcome: total.outcome,
        engine: total.engine,
        intervalMs: total.data.intervalMs,
        reportSha256: total.evidence.reportSha256,
        evidence: total.evidence,
        phases: phases.map((p) => ({ id: p.id, ms: p.data.median, evidence: p.evidence })),
        exclusiveMs: null,
      };
    });
  const gaps = [];
  for (const e of report.evidence) {
    const source = e.evidence.recordingSha256 ?? e.evidence.sha256;
    if (
      e.id === 'D1.toolService' &&
      ['claude-native-stdio', 'codex-native-stdio'].includes(e.conditions.scope) &&
      !gaps.some((g) => g.side === e.side && g.source === source)
    ) {
      gaps.push({
        side: e.side,
        source,
        scope: e.conditions.scope,
        fields: ['D1.rpc', 'D2.coldCall'],
        reason: '工具子进程自身有收发回执，原件缺原生客户端发出与收到响应及创建到首调的同钟回执。',
      });
    }
  }
  return {
    version: 1,
    rows,
    cases,
    gaps,
    unassigned: unknown,
    rule: '按收据边界解释。接纳等待不能替代编辑器提交至终态。嵌套墙钟不相加；无独占归因，单次样本不判定产品缺陷。工具调用不能给出用户总等待；引擎独占、外部模型排队和网络各自耗时仍未知。原生 stdio 只有工具端收据时，客户端往返和冷启动仍未知。',
  };
}
export function caseText(c) {
  const ms = (id) => c.phases.find((p) => p.id === id)?.ms?.toFixed(3) ?? '未知';
  return (
    c.outcome +
    '：提交至产品终态 [' +
    Math.floor(c.intervalMs[0] * 1000) / 1000 +
    ', ' +
    Math.ceil(c.intervalMs[1] * 1000) / 1000 +
    '] ms。同录制的接纳等待 ' +
    ms('B3.awaitAcceptance') +
    ' ms、其中队列驻留 ' +
    ms('B3.queueResidence') +
    ' ms、任务根 ' +
    ms('B3.turnTerminal') +
    ' ms。'
  );
}
export function waitCells(row) {
  const d = row.data;
  const value = d.intervalMs
    ? '[' +
      Math.floor(d.intervalMs[0] * 1000) / 1000 +
      ', ' +
      Math.ceil(d.intervalMs[1] * 1000) / 1000 +
      '] ms'
    : Number.isFinite(d.median)
      ? d.median.toFixed(3) +
        ' ' +
        (d.unit ?? (row.id === 'B2.cadence' ? 'Hz' : 'ms')) +
        ' (n=' +
        d.count +
        ')'
      : '未知';
  return [
    row.side,
    row.id,
    row.scope,
    row.control,
    [row.engine, row.outcome ?? row.scenario].filter(Boolean).join(' / ') || '—',
    value,
    row.boundary + ' ' + row.limit,
    row.evidence.sha256 + '#' + row.evidence.pointer,
  ];
}
