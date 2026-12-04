import { validGrowthPair } from '../account-growth-fields.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { concurrentRequestSpans } from './concurrent-observations.mjs';

const GOT = '已取数',
  GAP = '已触发但证据缺失',
  OFF = '未触发',
  NA = '不适用';
const numbers = {
  3: 'claude-concurrency-normal',
  4: 'claude-fork',
  5: 'claude-growth',
  6: 'claude-native-stdio',
  9: 'codex-concurrency-normal',
  10: 'codex-fork',
  11: 'codex-growth',
  12: 'codex-native-stdio',
  16: 'dev-reply-cadence',
  17: 'dev-reply-codex-success',
  19: 'host-stdio',
  27: 'mcp-cold-list',
  28: 'native-compaction',
  37: 'pi-concurrency-normal',
  38: 'pi-fork',
  39: 'pi-growth',
  40: 'pi-mcp-chain',
  44: 'renderer-final-layout',
  45: 'responses-body',
  47: 'sdk-next-turn',
  48: 'sdk-preparation',
  49: 'sdk-result-append',
  50: 'sdk-summary-http',
  54: 'sqlite-write',
  56: 'stdio-formal-list',
  61: 'tool-result-restore',
  63: 'package-reply',
  64: 'package-reply-pi',
  65: 'terminal-pi-cancel',
  66: 'terminal-pi-success',
  67: 'package-reply-claude',
  68: 'terminal-claude-code-cancel',
  69: 'terminal-claude-code-success',
  70: 'terminal-codex-cancel',
  71: 'terminal-codex-success',
};
const numberOf = Object.fromEntries(Object.entries(numbers).map(([n, id]) => [id, Number(n)]));
const groups = [
  [
    [3, 9, 37],
    'I4.wall I4.session I2.failed I2.timeout H2.driverCpu H2.cpu H3.main H3.renderer H3.gpu H3.utility H7.request',
  ],
  [[4, 10, 38], 'F3.readable F3.call F3.firstRead'],
  [[5, 11, 39], 'F4.nativeBytes F4.deltaBytes'],
  [[6, 12], 'D1.toolService D1.rpc D2.coldCall'],
  [
    [16, 17, 63],
    'B1.firstDom B2.cadence B3.terminal B3.turnTerminal B3.awaitAcceptance B3.queueResidence B3.beforeEnqueue B3.afterDequeue B4.union G2.latestAge G2.oldestAge',
  ],
  [[19], 'D1.rpc D1.toolService D2.coldCall D4.wall'],
  [[27], 'A3.initializeList D2.coldCall'],
  [[28], 'E1.compact E2.response E2.server E3.reconstruct'],
  [[40], 'D1.rpc D2.coldCall D1.toolService'],
  [[44], 'B3.layout'],
  [[45], 'H7.request H7.firstByte H7.body'],
  [[47, 61], 'D5.restore D5.resume'],
  [[48], 'C1.restore C1.projection C2.prepare C3.estimate C4.payload'],
  [[49], 'D3.encode'],
  [[50], 'E2.response E2.server'],
  [[54], 'F1.append F1.encode F4.databaseBytes F4.walBytes F4.shmBytes'],
  [[56], 'A3.list D1.rpc D2.coldCall'],
  [[64, 67], 'B1.firstDom'],
  [[65, 66, 68, 69, 70, 71], 'B3.terminal B3.turnTerminal'],
  [
    [63],
    'H3.heap H3.main H3.renderer H3.gpu H3.utility H3.other H4.heapGrowth H4.main H4.renderer H4.gpu H4.utility H4.other',
  ],
];
const present = (v) =>
  v != null &&
  (!Array.isArray(v) || v.length > 0) &&
  (!(typeof v === 'number') || Number.isFinite(v));
const get = (obj, p) =>
  p
    .split('/')
    .slice(1)
    .reduce((o, k) => o?.[k], obj);
const has = (n, arr) => arr.includes(n);

// Documents are registered copies, already hash-checked by accountExperience.
export function fieldRow({
  id,
  engine,
  runId,
  owner,
  root,
  docs,
  ledger,
  units,
  attempts,
  linkedSpans = [],
}) {
  const n = numberOf[id],
    map = new Map(),
    detail = docs.get('experience.json'),
    facts = detail?.data.facts ?? {};
  const sceneKey = runId + '/' + owner,
    own = attempts.filter((a) => a.scene === owner && a.runId === runId);
  const ui = [...docs.values()].filter(
    (d) =>
      docs.get('login.json')?.data.authenticated &&
      d.data.result &&
      own.some((a) => a.attemptId === d.data.attemptId && a.sid === d.data.sid) &&
      d.data.result.engine === engine &&
      Number.isFinite(d.data.result.click),
  );
  const lookup = facts.mcpLookups ?? [],
    service = docs.get('lookup-service.json');
  const called = service?.data.events.some((e) => e.phase === 'lookup'),
    listed = service?.data.events.some((e) => e.method === 'tools/list' && e.phase === 'sent');
  const defaultState =
    has(n, [28, 50]) && !facts.compaction
      ? OFF
      : has(n, [6, 12, 19, 27, 40]) && !called
        ? OFF
        : n === 56 && !listed
          ? OFF
          : !ui.length && !facts.concurrent && !called
            ? OFF
            : GAP;
  const fields = (key, unit, missing = defaultState, reason = '缺少同范围、同回合可归属原件') => {
    if (!map.has(key)) map.set(key, { key, unit, status: missing, reason, samples: [] });
    return map.get(key);
  };
  function add(key, unit, d, p, identity, value = get(d?.data, p), inputs, formula) {
    const f = fields(key, unit);
    if (!d || !present(value)) return;
    const file = path.resolve(root, d.ref.file);
    f.samples.push({
      sample: identity ?? sceneKey,
      file,
      sha256: d.ref.sha256,
      pointer: p,
      value,
      ...(inputs ? { inputs, formula } : {}),
    });
    f.status = GOT;
    f.reason = null;
  }
  const is = (k) => map.has(k);
  for (const [ns, keys] of groups)
    if (ns.includes(n)) for (const k of keys.split(' ')) fields(k, units.get(k) ?? 'ms');
  const docByHash = new Map([...docs.values()].map((d) => [d.ref.sha256, d]));
  const accepted = [...docs].filter(([name]) => name.endsWith('accepted.json')).map(([, v]) => v);
  for (const l of ledger) {
    if (!is(l.field)) continue;
    const doc = docByHash.get(l.sha256);
    const a = accepted.find(
      (d) =>
        [d.data.traceSha256, d.data.resourceSha256, d.ref.sha256].includes(l.sha256) ||
        docs.get(d.data.uiReceipt)?.ref.sha256 === l.sha256,
    );
    const mismatch = docs.get('outcome-mismatch.json')?.data;
    const mismatchUi = ui.find(
      (d) => d.data.attemptId === mismatch?.attemptId && d.ref.name === mismatch.ui,
    );
    const who =
      a?.data.attemptId ??
      (mismatchUi && mismatch.traceSha256 === l.sha256 ? mismatch.attemptId : null);
    if (!doc || !who || !present(get(doc.data, l.pointer))) continue;
    add(
      l.field,
      l.unit,
      doc,
      l.pointer,
      who,
      l.data,
      [l.pointer],
      '已登记字段适配器，保留其单位与统计窗',
    );
  }
  const behavior = ui.map((d) => ({
    attemptId: d.data.attemptId,
    expected: d.data.intended === 'cancel' ? 'cancelled' : 'success',
    actual: d.data.result.signals,
    expectedAnswerMatched:
      [...docs.values()].find(
        (r) =>
          r.data.kind === 'cindy-native-observation-v1' && r.data.attemptId === d.data.attemptId,
      )?.data.expectedMarkerMatched ?? null,
    source: {
      file: path.resolve(root, d.ref.file),
      sha256: d.ref.sha256,
      pointer: '/result/signals',
    },
  }));
  const direct = (key, unit, d, p, who) => add(key, unit, d, p, who);
  for (const [name, d] of docs) {
    if (
      !name.endsWith('native-observation.json') ||
      !own.some((a) => a.attemptId === d.data.attemptId && a.sid === d.data.sid) ||
      !linkedSpans.some((r) => r.attemptId === d.data.attemptId)
    )
      continue;
    direct('按实际问题绑定的原生回复', 'SHA-256', d, '/native/sha256', d.data.attemptId);
    direct('回复正文预期字符串匹配', '布尔', d, '/expectedMarkerMatched', d.data.attemptId);
  }
  const fd = (key, unit, p) => direct(key, unit, detail, '/facts/' + p);
  function clock(key, d, left, right, who) {
    fields(key, 'ms');
    const x = get(d.data, left),
      y = get(d.data, right);
    if (Number.isFinite(x) && Number.isFinite(y) && y >= x)
      add(key, 'ms', d, right, who, y - x, [left, right], '后者减前者；同一时钟');
  }
  if (has(n, [16, 17, 63, 64, 65, 66, 67, 68, 69, 70, 71, 5, 11, 39])) {
    for (const d of ui) {
      const v = d.data,
        a = v.attemptId,
        r = v.result;
      direct('产品终态', '枚举', d, '/result/signals', a);
      const p = r.beforeStop ? '/result/beforeStop' : '/result';
      if (
        !r.ambiguous &&
        get(v, p + '/visibleAtDom') &&
        get(v, p + '/inViewport') &&
        get(v, p + '/engine') === engine
      )
        direct('提交至可见首段', 'ms', d, p + '/submitToMarkerDomMs', a);
      if (r.signals?.length === 1) {
        clock('提交至任一产品终态', d, '/result/click', '/result/terminalAt', a);
        if (is('B3.terminal') && !map.get('B3.terminal').samples.some((s) => s.sample === a))
          clock('B3.terminal', d, '/result/click', '/result/terminalAt', a);
      }
      if (has(n, [65, 68, 70])) {
        direct('点停时刻', 'ms · renderer', d, '/stopAt', a);
        if (r.signals?.length === 1) clock('点停至实际终态', d, '/stopAt', '/result/terminalAt', a);
        fields(
          '点停至 cancelled',
          'ms',
          r.signals?.[0] === 'failed' ? NA : GAP,
          '仅适用于产品 cancelled',
        );
        if (r.signals?.[0] === 'cancelled')
          clock('点停至 cancelled', d, '/stopAt', '/result/terminalAt', a);
      }
      if (has(n, [16, 17, 63])) {
        if (
          is('B2.cadence') &&
          r.streamCadence?.domGapsMs?.length &&
          Number.isFinite(r.streamCadence.domIntervalsPerSecond) &&
          !map.get('B2.cadence').samples.some((s) => s.sample === a)
        )
          direct('B2.cadence', 'Hz', d, '/result/streamCadence/domIntervalsPerSecond', a);
        direct('前台 DOM 更新间隔', 'ms[]', d, '/result/streamCadence/domGapsMs', a);
        direct('消息进入界面的间隔', 'ms[]', d, '/result/streamCadence/ingressGapsMs', a);
      }
    }
    for (const [key, unit] of [
      ['产品终态', '枚举'],
      ['提交至可见首段', 'ms'],
      ['提交至任一产品终态', 'ms'],
    ])
      fields(key, unit);
    if (has(n, [65, 68, 70]))
      for (const k of ['点停时刻', '点停至实际终态', '点停至 cancelled']) fields(k, 'ms');
    for (const a of accepted) {
      direct('原生停止原因', '枚举', docs.get(a.data.nativeReceipt), '/stop', a.data.attemptId);
      if (n === 63)
        for (const role of ['main', 'renderer', 'gpu', 'utility', 'heap'])
          for (const [i, endpoint] of ['前', '后'].entries())
            direct(
              role + (role === 'heap' ? ' JS 堆' : ' 工作集') + ' · ' + endpoint,
              'MiB',
              a,
              '/memory/' + role + '/' + i,
              a.data.attemptId,
            );
    }
    fields('原生停止原因', '枚举');
    const mismatch = docs.get('outcome-mismatch.json')?.data;
    if (mismatch && ui.some((d) => d.data.attemptId === mismatch.attemptId)) {
      direct('原生停止原因', '枚举', docs.get('native-outcome.json'), '/stop', mismatch.attemptId);
      const d = docs.get('task-otel.json');
      if (
        d?.ref.sha256 === mismatch.traceSha256 &&
        is('B3.turnTerminal') &&
        !map.get('B3.turnTerminal').samples.length
      ) {
        const roots = [];
        for (const [i, r] of d.data.otel.resourceSpans.entries())
          for (const [j, s] of r.scopeSpans.entries())
            for (const [k, span] of s.spans.entries())
              if (span.name === 'task.turn')
                roots.push({
                  span,
                  p: '/otel/resourceSpans/' + i + '/scopeSpans/' + j + '/spans/' + k,
                });
        if (
          roots.length === 1 &&
          roots[0].span.attributes.some(
            (a) =>
              a.key === 'task.terminal_event_observed' &&
              Number(a.value.doubleValue ?? a.value.intValue) === 1,
          )
        ) {
          const { span, p } = roots[0],
            delta = BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano);
          if (delta >= 0n)
            add(
              'B3.turnTerminal',
              'ms',
              d,
              p,
              mismatch.attemptId,
              Number(delta) / 1e6,
              [p + '/startTimeUnixNano', p + '/endTimeUnixNano'],
              '唯一 task.turn 的终态回执，结束减开始，ns 转 ms',
            );
        }
      }
    }
  }
  if (has(n, [16, 17, 63, 48]))
    for (const { d, p, span, attemptId } of linkedSpans) {
      if (n === 48 && span.name === 'task.prepare') {
        const value = Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e6;
        add(
          '宿主 task.prepare',
          'ms',
          d,
          p,
          attemptId,
          value,
          [p + '/startTimeUnixNano', p + '/endTimeUnixNano'],
          '结束减开始，ns 转 ms',
        );
      }
      for (const [i, a] of (span.attributes ?? []).entries()) {
        if (n === 48 && span.name === 'agent.request.prepare_receipt') {
          const field = {
            'agent.request.preparation_ms': ['Pi 请求钩子准备耗时', 'ms'],
            'agent.request.payload_bytes': ['Pi 请求投影字节数', 'B'],
            'agent.request.diagnostic_projection_ms': ['观测器 payload 投影', 'ms'],
            'agent.request.tool_count': ['准备请求的工具数', '个'],
            'agent.request.message_count': ['准备请求的消息数', '条'],
          }[a.key];
          if (field)
            direct(
              field[0],
              field[1],
              d,
              p + '/attributes/' + i + '/value/' + Object.keys(a.value)[0],
              attemptId,
            );
        }
        const k = a.key;
        if (
          (n === 48 &&
            k.startsWith('gen_ai.usage.') &&
            k.endsWith('_tokens') &&
            span.name === 'gen_ai.usage.receipt') ||
          (n !== 48 &&
            ['reply.stream.latest_age_ms', 'reply.stream.oldest_age_ms'].includes(k) &&
            span.name === 'agent.ui.stream_commit')
        ) {
          const type = Object.keys(a.value)[0];
          direct(
            n === 48 ? k : k === 'reply.stream.oldest_age_ms' ? 'G2.oldestAge' : 'G2.latestAge',
            n === 48 ? 'token' : 'ms',
            d,
            p + '/attributes/' + i + '/value/' + type,
            attemptId,
          );
        }
      }
    }
  if (n === 45 || has(n, [3, 9, 37, 19, 40, 56])) {
    const requestRows = has(n, [3, 9, 37])
      ? concurrentRequestSpans({ docs, facts, engine })
      : linkedSpans;
    for (const { d, p, span, attemptId, collectionScope } of requestRows) {
      const attributes = new Map((span.attributes ?? []).map((a, i) => [a.key, { a, i }]));
      const value = (k) => Object.values(attributes.get(k)?.a.value ?? {})[0];
      if (
        (n === 45 || has(n, [3, 9, 37])) &&
        span.name === 'gen_ai.upstream.responses_request' &&
        Number(value('gen_ai.upstream.task_link_known')) === 1
      ) {
        for (const [key, field] of Object.entries({
          'gen_ai.upstream.request_body_bytes': 'H7.request',
          'gen_ai.upstream.response_body_bytes': 'H7.body',
          'gen_ai.upstream.dispatch_to_first_body_chunk_ms': 'H7.firstByte',
        })) {
          const meta = attributes.get(key);
          if (
            meta &&
            (field !== 'H7.body' || Number(value('gen_ai.upstream.body_end_observed')) === 1)
          )
            add(
              field,
              units.get(field),
              d,
              p + '/attributes/' + meta.i + '/value/' + Object.keys(meta.a.value)[0],
              attemptId,
              undefined,
              collectionScope ? [p + '/attributes'] : undefined,
              collectionScope,
            );
        }
        const body = attributes.get('gen_ai.upstream.response_body_bytes');
        if (body)
          direct(
            '已观测响应正文',
            'B（不保证完整正文）',
            d,
            p + '/attributes/' + body.i + '/value/' + Object.keys(body.a.value)[0],
            attemptId,
          );
        const ended = attributes.get('gen_ai.upstream.body_end_observed');
        if (ended)
          direct(
            'HTTP 正文自然读完',
            '布尔数值',
            d,
            p + '/attributes/' + ended.i + '/value/' + Object.keys(ended.a.value)[0],
            attemptId,
          );
        if (body && Number(value('gen_ai.upstream.body_end_observed')) !== 1) {
          const field = fields('H7.body', 'B');
          field.status = GAP;
          field.reason =
            '已取得实际读取的正文字节与取消/失败边界；未自然读完，完整正文总字节数仍不可确定';
        }
        direct('已关联请求 ID', '本地 request span ID', d, p + '/spanId', attemptId);
        if (
          value('gen_ai.upstream.declared_stream') != null &&
          value('gen_ai.upstream.sse_response') != null
        )
          add(
            '流式或缓冲',
            '请求 stream 声明与响应 SSE 标志',
            d,
            p,
            attemptId,
            {
              declaredStream: Number(value('gen_ai.upstream.declared_stream')) === 1,
              sseResponse: Number(value('gen_ai.upstream.sse_response')) === 1,
            },
            [p + '/attributes'],
            '本次请求的声明与实际响应 Content-Type，按同一 span 关联',
          );
      }
      if (
        n !== 45 &&
        span.name === 'agent.mcp.stdio.call' &&
        Number(value('mcp.response_observed')) === 1 &&
        Number(value('mcp.pid')) > 0 &&
        Number.isSafeInteger(Number(value('mcp.rpc_id')))
      ) {
        const matches = lookup.filter(
          (t) =>
            t.attemptId === attemptId &&
            t.service.pid === Number(value('mcp.pid')) &&
            t.service.rpcId === Number(value('mcp.rpc_id')),
        );
        if (matches.length === 1) {
          const ms = Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e6;
          if (ms >= 0)
            add(
              'D1.rpc',
              'ms',
              d,
              p,
              attemptId,
              ms,
              [p + '/startTimeUnixNano', p + '/endTimeUnixNano'],
              '同任务、同子进程、同 RPC 的宿主发送至响应',
            );
        }
      }
    }
  }
  if (n === 54) {
    const byAttempt = new Map();
    for (const row of linkedSpans) {
      if (
        !['agent.persistence.json_encode', 'agent.persistence.json_encode_plan'].includes(
          row.span.name,
        )
      )
        continue;
      const list = byAttempt.get(row.attemptId) ?? [];
      list.push(row);
      byAttempt.set(row.attemptId, list);
    }
    let plans = 0,
      plannedCalls = 0;
    for (const [attemptId, rows] of byAttempt) {
      const encoded = rows.filter((r) => r.span.name === 'agent.persistence.json_encode');
      const plan = rows.filter((r) => r.span.name === 'agent.persistence.json_encode_plan');
      for (const r of plan) {
        const a = r.span.attributes?.find((a) => a.key === 'agent.persistence.encode_calls');
        if (a) {
          plans++;
          plannedCalls += Number(Object.values(a.value)[0]);
        }
      }
      if (encoded.length && encoded.every((r) => r.d.ref.sha256 === encoded[0].d.ref.sha256)) {
        const duration = encoded.reduce(
          (sum, r) => sum + BigInt(r.span.endTimeUnixNano) - BigInt(r.span.startTimeUnixNano),
          0n,
        );
        if (duration >= 0n)
          add(
            'F1.encode',
            'ms',
            encoded[0].d,
            encoded[0].p,
            attemptId,
            Number(duration) / 1e6,
            encoded.flatMap((r) => [r.p + '/startTimeUnixNano', r.p + '/endTimeUnixNano']),
            '同一输入持久化链内已归属的 JSON 编码操作区间求和；包含同步观测封装，不含队列、数据库等待或字符串透传；ns 转 ms',
          );
      }
      if (plan.length && plan.every((r) => r.d.ref.sha256 === plan[0].d.ref.sha256)) {
        const value = plan.reduce(
          (sum, r) =>
            sum +
            Number(
              Object.values(
                r.span.attributes.find((a) => a.key === 'agent.persistence.encode_calls')?.value ??
                  {},
              )[0] ?? 0,
            ),
          0,
        );
        add(
          '实际 JSON 编码操作数',
          '次',
          plan[0].d,
          plan[0].p,
          attemptId,
          value,
          plan.map((r) => r.p + '/attributes'),
          '同回合逐条写入的非字符串 content/agentMeta 编码计划数；已有字符串不重复编码',
        );
      }
    }
    if (plans && plannedCalls === 0 && !fields('F1.encode', 'ms').samples.length) {
      fields('F1.encode', 'ms').status = NA;
      fields('F1.encode', 'ms').reason =
        '已观测的写入仅透传已有字符串，没有执行 JSON 编码；不填造零耗时';
    }
  }
  if (n === 44) {
    const attempts = new Map();
    for (const row of linkedSpans) {
      const list = attempts.get(row.attemptId) ?? [];
      list.push(row);
      attempts.set(row.attemptId, list);
    }
    for (const [attemptId, list] of attempts) {
      const names = [
        'agent.ui.final_native_attempt_bound',
        'agent.ui.final_broadcast',
        'agent.ui.final_product_terminal',
        'agent.ui.final_settled_row',
        'agent.ui.final_layout_receipt',
        'agent.ui.final_layout_epoch',
      ];
      if (
        list.some((r) => r.span.name === 'agent.ui.final_ambiguous') ||
        names.some((name) => list.filter((r) => r.span.name === name).length !== 1)
      )
        continue;
      const start = list.find((r) => r.span.name === 'agent.ui.final_product_terminal');
      const end = list.find((r) => r.span.name === 'agent.ui.final_layout_epoch');
      const delta = BigInt(end.span.startTimeUnixNano) - BigInt(start.span.startTimeUnixNano);
      if (delta >= 0n)
        add(
          'B3.layout',
          'ms',
          end.d,
          end.p,
          attemptId,
          Number(delta) / 1e6,
          [start.p + '/startTimeUnixNano', end.p + '/startTimeUnixNano'],
          '同一原生尝试绑定的产品终态至最终消息行 React 布局回执；ns 转 ms',
        );
    }
    fields('终态至三帧行矩形稳定观测', 'ms');
    for (const d of accepted) {
      direct(
        '终态至三帧行矩形稳定观测',
        'ms',
        d,
        '/layoutWindow/terminalToObservationMs',
        d.data.attemptId,
      );
      direct('连续采样帧', '帧', d, '/layoutWindow/frames', d.data.attemptId);
    }
  }
  if (has(n, [5, 11, 39])) {
    fd('已验证轮数', '轮', 'observedTurns');
    for (const [i, e] of (facts.transcriptEndpoints ?? []).entries()) {
      const who = detail.data.attempts[i]?.attemptId,
        p = '/facts/transcriptEndpoints/' + i;
      direct('F4.nativeBytes', 'B', detail, p + '/bytes', who);
      const prev = facts.transcriptEndpoints[i - 1];
      if (e.write && validGrowthPair(e, prev) && e.write.attemptId === who && e.write.sid === detail.data.attempts[i]?.sid) {
        const before = p + '/write/before/bytes', after = p + '/write/after/bytes';
        add('F4.deltaBytes', 'B', detail, after, who, e.write.after.bytes - e.write.before.bytes,
          [before, after], '同一原生文件本轮发送前至原生完成后；前缀字节已验证');
      } else if (!e.write && prev && prev.file === e.file)
        add(
          'F4.deltaBytes',
          'B',
          detail,
          p + '/bytes',
          who,
          e.bytes - prev.bytes,
          ['/facts/transcriptEndpoints/' + (i - 1) + '/bytes', p + '/bytes'],
          '同文件相邻轮端点相减',
        );
    }
    for (const key of ['原生生成正文', '原生工具正文', '关闭前后增长']) fields(key, 'B');
    fields('连续50轮', '轮', OFF, '本窗未完成连续50轮');
    if (
      facts.observedTurns === 50 &&
      detail.data.attempts.length === 50 &&
      new Set(detail.data.attempts.map((a) => a.sid)).size === 1
    )
      fd('连续50轮', '轮', 'observedTurns');
    for (const [i, t] of (facts.nativeContents ?? []).entries()) {
      direct(
        '原生生成正文',
        'B',
        detail,
        '/facts/nativeContents/' + i + '/assistantTextBytes',
        t.attemptId,
      );
      direct(
        '原生工具正文',
        'B',
        detail,
        '/facts/nativeContents/' + i + '/toolResultTextBytes',
        t.attemptId,
      );
    }
    if (
      facts.nativeClose?.launchId &&
      facts.nativeClose.file === facts.transcriptEndpoints?.at(-1)?.file
    )
      add(
        '关闭前后增长',
        'B',
        detail,
        '/facts/nativeClose/afterBytes',
        facts.nativeClose.attemptId,
        facts.nativeClose.afterBytes - facts.nativeClose.beforeBytes,
        ['/facts/nativeClose/beforeBytes', '/facts/nativeClose/afterBytes'],
        '同一原生文件在独立候选进程已确认退出后的字节数减关闭前字节数',
      );
  }
  if (has(n, [4, 10, 38])) {
    for (const [k, u] of Object.entries({
      parent: 'sid',
      child: 'sid',
      target: '消息 ID',
      confirmToChildReadyMs: 'ms',
      childSubmitToFirstDomMs: 'ms',
      confirmToValidatedMs: 'ms',
    }))
      fd(k, u, 'fork/' + k);
    fd('确认至子首段', 'ms', 'fork/confirmToChildFirstDomMs');
    fd('父子继承与隔离检查通过', '布尔', 'completed');
  }
  if (has(n, [3, 9, 37])) {
    fd('双会话交集', 'ms', 'concurrent/overlapMs');
    fd('并发组', 'ID', 'concurrent/group');
    const d = docs.get('pair-timeline.json'),
      pair = facts.concurrent?.pair ?? [];
    for (const { sid, attemptId } of pair) {
      const p = '/rows/' + sid;
      if (d) {
        clock('I4.session', d, p + '/click', p + '/terminal', attemptId);
        direct('各会话终态', '枚举', d, p + '/outcomes', attemptId);
      }
    }
    for (const [i, t] of pair.entries()) {
      const rendered = docs.get('pair-ui-' + i + '.json'),
        native = docs.get('pair-native-' + i + '.json');
      if (rendered?.data.attemptId === t.attemptId)
        direct('会话可见消息行', '消息 ID', rendered, '/clientId', t.attemptId);
      if (native?.data.attemptId === t.attemptId)
        direct('会话原生回复', 'SHA-256', native, '/native/sha256', t.attemptId);
    }
    if (d && pair.length === 2) {
      const outcomes = pair.map((t) => d.data.rows?.[t.sid]?.outcomes);
      if (
        outcomes.every((o) => o?.length === 1 && ['success', 'cancelled', 'failed'].includes(o[0]))
      ) {
        const inputs = pair.map((t) => '/rows/' + t.sid + '/outcomes/0');
        add(
          'I2.failed',
          'percent',
          d,
          '/rows',
          sceneKey,
          (100 * outcomes.filter((o) => o[0] === 'failed').length) / 2,
          inputs,
          '本组两次已提交且终态唯一的会话；失败数 / 2',
        );
        add(
          'I2.timeout',
          'percent',
          d,
          '/rows',
          sceneKey,
          0,
          inputs,
          '本组两个会话均在采集器截止前收到终态；本组等待超时数 / 2',
        );
      }
      const paths = pair.flatMap((a) =>
        ['click', 'terminal'].map((k) => '/rows/' + a.sid + '/' + k),
      );
      const [s1, e1, s2, e2] = paths.map((p) => get(d.data, p));
      if ([s1, e1, s2, e2].every(Number.isFinite))
        add(
          'I4.wall',
          'ms',
          d,
          '/rows',
          sceneKey,
          Math.max(e1, e2) - Math.min(s1, s2),
          paths,
          '最后终态减最早提交',
        );
    }
    const resource = docs.get('pair-resources.json');
    if (
      resource &&
      facts.concurrent?.group &&
      resource.data.receipt === facts.concurrent.group &&
      resource.data.group === facts.concurrent.group &&
      d?.data.group === facts.concurrent.group
    ) {
      const { first, last } = resource.data;
      const dt = (last.before + last.after - first.before - first.after) / 2;
      const roleOf = (r) =>
        ({ browser: 'main', renderer: 'renderer', GPU: 'gpu', utility: 'utility' })[r.role] ??
        (r.role.includes('.mojom.') ? 'utility' : 'other');
      const times = ['/first/before', '/first/after', '/last/before', '/last/after'];
      if (dt > 0 && last.before > first.after) {
        if (
          first.probe &&
          last.probe &&
          first.probe.id === last.probe.id &&
          first.probe.started === last.probe.started
        ) {
          const elapsed = last.probe.sampledAtMs - first.probe.sampledAtMs;
          const cpu = last.probe.cpu - first.probe.cpu;
          if (Number.isFinite(elapsed) && elapsed > 0 && Number.isFinite(cpu) && cpu >= 0)
            add(
              'H2.probeCpu',
              'percent',
              resource,
              '/last/probe',
              sceneKey,
              (100000 * cpu) / elapsed,
              [
                '/first/probe/id',
                '/last/probe/id',
                '/first/probe/started',
                '/last/probe/started',
                '/first/probe/cpu',
                '/last/probe/cpu',
                '/first/probe/sampledAtMs',
                '/last/probe/sampledAtMs',
              ],
              '同一常驻采样进程的 CPU 秒增量 / 该进程 Stopwatch 端点间隔；单逻辑核为100%',
            );
        }
        const cpu = (role) => {
          const members = (snap) =>
            snap.rows
              .map((row, i) => ({ row, i }))
              .filter(({ row }) => !role || roleOf(row) === role);
          const a = members(first),
            b = members(last);
          if (!a.length || a.length !== b.length) return;
          let delta = 0;
          const inputs = [...times];
          for (const { row, i } of a) {
            const match = b.find(
              (v) =>
                v.row.id === row.id && v.row.started === row.started && v.row.role === row.role,
            );
            if (
              !match ||
              !Number.isFinite(row.cpu) ||
              !Number.isFinite(match.row.cpu) ||
              match.row.cpu < row.cpu
            )
              return;
            delta += match.row.cpu - row.cpu;
            inputs.push('/first/rows/' + i + '/cpu', '/last/rows/' + match.i + '/cpu');
          }
          add(
            'H2.' + (role ?? 'cpu'),
            'percent',
            resource,
            '/last/rows',
            sceneKey,
            (100000 * delta) / dt,
            inputs,
            '同 PID、启动标识和角色的 Chromium 进程；CPU 秒增量 / 端点中间时刻差；单逻辑核为 100%',
          );
        };
        cpu();
        for (const role of ['main', 'renderer', 'gpu', 'utility', 'other']) {
          cpu(role);
          for (const [endpoint, snapshot] of [
            ['first', first],
            ['last', last],
          ]) {
            const members = snapshot.rows
              .map((row, i) => ({ row, i }))
              .filter(({ row }) => roleOf(row) === role);
            if (!members.length || members.some(({ row }) => !Number.isFinite(row.rss))) continue;
            const paths = members.map(({ i }) => '/' + endpoint + '/rows/' + i + '/rss');
            const mib = members.reduce((sum, { row }) => sum + row.rss, 0) / 2 ** 20;
            add(
              endpoint === 'last' ? 'H3.' + role : role + ' 工作集 · 并发窗前',
              'MiB',
              resource,
              '/' + endpoint + '/rows',
              sceneKey,
              mib,
              paths,
              '同角色进程工作集求和，B 转 MiB',
            );
          }
        }
        if (Number.isFinite(last.heap))
          add(
            'H3.heap',
            'MiB',
            resource,
            '/last/heap',
            sceneKey,
            last.heap / 2 ** 20,
            ['/last/heap'],
            '前台 renderer JS 堆，B 转 MiB',
          );
        const driver = last.driverCpuSeconds - first.driverCpuSeconds;
        if (Number.isFinite(driver) && driver >= 0)
          add(
            'H2.driverCpu',
            's',
            resource,
            '/last/driverCpuSeconds',
            sceneKey,
            driver,
            ['/first/driverCpuSeconds', '/last/driverCpuSeconds'],
            '采样驱动 CPU 秒后值减前值',
          );
      }
    }
  }
  if (n === 28) {
    const boundary = docs.get('compact-boundary.json');
    if (
      boundary?.data.nativeEntry &&
      boundary.data.nativeEntry === facts.compaction?.native?.entry &&
      boundary.data.engine === engine &&
      detail?.data.attempts.some((a) => a.sid === boundary.data.sid)
    ) {
      const matches = boundary.data.events
        .map((e, i) => ({ e, i }))
        .filter(
          ({ e }) =>
            e.trigger === 'manual' &&
            (e.preTokens == null || facts.compaction.native.tokensBefore === e.preTokens),
        );
      if (matches.length === 1)
        direct('E1.compact', 'ms', boundary, '/events/' + matches[0].i + '/durationMs', sceneKey);
    }
    fd('压缩操作结果', '枚举', 'trigger');
    fd('已发送材料体量', 'B[]', 'contextInputBytes');
    for (const [k, u] of Object.entries({
      trigger: '枚举',
      clickToObservedUpperMs: 'ms 上界',
      'native/entry': 'ID',
      'native/tokensBefore': 'token',
      'native/summaryBytes': 'B',
      'native/summarySha256': 'SHA-256',
      'native/firstKeptEntryId': 'ID',
    }))
      fd('压缩/' + k, u, 'compaction/' + k);
    if (facts.compaction) fd('压缩后续答通过', '布尔', 'completed');
    else fields('压缩后续答通过', '布尔', OFF);
  }
  if (has(n, [47, 49, 61])) {
    const who = facts.toolAttemptId ?? detail?.data.attempts?.[0]?.attemptId;
    for (const [i, c] of (facts.toolCalls ?? []).entries()) {
      for (const [k, u] of Object.entries({
        'call/id': 'ID',
        'call/name': '名称',
        'result/line': '行',
        'result/bytes': 'B',
        'result/sha256': 'SHA-256',
      }))
        direct(k, u, detail, '/facts/toolCalls/' + i + '/' + k, who);
    }
    fields('result/bytes', 'B');
    if (n === 49) {
      fields('JSONL append 至写完', 'ms');
      fields('fsync', 'ms');
    }
    if (n !== 49) {
      fd('重开会话', 'sid', 'reopenedSid');
      fd('追问时工具行为', '枚举', 'followupToolUse');
      fields('新实例实际读取', '记录');
    }
    for (const [i] of (facts.toolDelivery ?? []).entries())
      direct(
        '界面同 ID 工具事件区间',
        'ms',
        detail,
        '/facts/toolDelivery/' + i + '/rendererReceiptIntervalMs',
        who,
      );
  }
  if (n === 54) {
    for (const { d, p, span, attemptId } of linkedSpans)
      if (span.name === 'task.input.acceptance.user_write' && span.status?.code === 1) {
        const duration = BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano);
        if (duration >= 0n)
          add(
            'F1.append',
            'ms',
            d,
            p,
            attemptId,
            Number(duration) / 1e6,
            [p + '/startTimeUnixNano', p + '/endTimeUnixNano'],
            '本次输入的用户消息持久化 API 等待至返回；含排队和工作线程，不分摊至单条 SQL',
          );
      }
    for (const side of ['before', 'after'])
      for (const [i] of (facts.sessionStorage?.[side] ?? []).entries()) {
        for (const [k, u] of [
          ['rows', '行'],
          ['contentBytes', 'B'],
        ])
          fd('会话 ' + side + ' ' + k, u, 'sessionStorage/' + side + '/' + i + '/' + k);
      }
    for (const [i, e] of (facts.sessionStorage?.before ?? []).entries()) {
      const j = facts.sessionStorage.after.findIndex((a) => a.file && a.file === e.file);
      if (j < 0) continue;
      for (const [k, u] of [
        ['rows', '行'],
        ['contentBytes', 'B'],
      ]) {
        const p = '/facts/sessionStorage/before/' + i + '/' + k,
          q = '/facts/sessionStorage/after/' + j + '/' + k;
        const before = get(detail.data, p),
          after = get(detail.data, q);
        if (Number.isFinite(before) && Number.isFinite(after))
          add(
            '同会话增量 ' + k,
            u,
            detail,
            q,
            sceneKey,
            after - before,
            [p, q],
            '同一会话与库文件的后端点减前端点',
          );
      }
    }
    for (const [i] of (facts.sqliteWindow ?? []).entries())
      for (const k of ['file', 'beforeBytes', 'afterBytes', 'deltaBytes'])
        fd('共享文件 ' + k, k === 'file' ? '文件名哈希' : 'B', 'sqliteWindow/' + i + '/' + k);
    for (const [i, f] of (facts.sqliteWindow ?? []).entries())
      if (['WAL', 'DB', 'SHM'].includes(f.kind))
        fd(
          f.kind === 'DB' ? 'F4.databaseBytes' : f.kind === 'WAL' ? 'F4.walBytes' : 'F4.shmBytes',
          'B',
          'sqliteWindow/' + i + '/afterBytes',
        );
    for (const [i, t] of (facts.storageAfterEachTurn ?? []).entries())
      for (const [j] of t.session.entries())
        for (const [k, u] of [
          ['rows', '行'],
          ['contentBytes', 'B'],
        ])
          direct(
            '逐轮会话 ' + k,
            u,
            detail,
            '/facts/storageAfterEachTurn/' + i + '/session/' + j + '/' + k,
            t.attemptId,
          );
  }
  if (has(n, [6, 12, 19, 27, 40, 56])) {
    for (const [key, unit] of Object.entries({
      'service/rpcId': 'ID',
      'service/pid': 'PID',
      'service/peer': '只读服务实例数值回执',
      'service/instance': 'ID',
      'service/condition': '枚举',
      'native/call/id': 'ID',
      'native/durationMs': 'ms',
      界面消息行: '消息 ID',
      界面答案校验码摘要: 'SHA-256',
    }))
      fields(key, unit);
    for (const [i, t] of lookup.entries()) {
      const p = '/facts/mcpLookups/' + i;
      for (const [k, u] of Object.entries({
        'service/rpcId': 'ID',
        'service/pid': 'PID',
        'service/peer': '只读服务实例数值回执',
        'service/instance': 'ID',
        'service/condition': '枚举',
        'service/serviceMs': 'ms',
        'native/call/id': 'ID',
        'native/durationMs': 'ms',
      }))
        direct(k, u, detail, p + '/' + k, t.attemptId);
      if (t.service.condition === 'first-lookup-in-process')
        for (const k of ['initializeToListedMs', 'runtimeReadyToListedMs'])
          direct('服务进程首次 ' + k, 'ms', detail, p + '/service/' + k, t.service.instance);
      if ([6, 12, 19, 40].includes(n))
        direct('D1.toolService', 'ms', detail, p + '/service/resultReadyMs', t.attemptId);
      if (n === 12) direct('D1.rpc', 'ms', detail, p + '/native/durationMs', t.attemptId);
      if (n === 12)
        direct('原生 MCP 调用全程', 'ms', detail, p + '/native/durationMs', t.attemptId);
      direct('界面消息行', '消息 ID', detail, p + '/uiAnswer/message', t.attemptId);
      direct('界面答案校验码摘要', 'SHA-256', detail, p + '/uiAnswer/codeSha256', t.attemptId);
      const a = t.host.filter((e) => e.id === t.native.call.id);
      if (a.some((e) => e.type === 'tool_use') && a.some((e) => e.type === 'tool_result_full'))
        direct('界面同 ID 成对事件', '事件[]', detail, p + '/host', t.attemptId);
    }
    fields('界面同 ID 成对事件', '事件[]');
    fields('服务端同 RPC 收到至写入响应', 'ms');
    const hostRows = [];
    for (const d of docs.values())
      for (const [i, r] of (d.data.otel?.resourceSpans ?? []).entries())
        for (const [j, scope] of r.scopeSpans.entries())
          for (const [k, span] of scope.spans.entries()) {
            if (!span.name.startsWith('agent.mcp.stdio.')) continue;
            const a = Object.fromEntries(
              (span.attributes ?? []).map((item) => [
                item.key,
                Number(Object.values(item.value)[0]),
              ]),
            );
            if (
              a['mcp.response_observed'] === 1 &&
              a['mcp.pid'] > 0 &&
              Number.isSafeInteger(a['mcp.rpc_id'])
            )
              hostRows.push({
                d,
                span,
                a,
                p: '/otel/resourceSpans/' + i + '/scopeSpans/' + j + '/spans/' + k,
              });
          }
    const matchesHost = (row, t, method, id) => {
      if (row.a['mcp.pid'] !== t.service.pid || row.a['mcp.rpc_id'] !== id) return false;
      const events = service?.data.events ?? [];
      const ready = events.filter(
        (e) => e.instance === t.service.instance && e.phase === 'runtime-ready',
      );
      const received = events.filter(
        (e) =>
          e.instance === t.service.instance &&
          e.phase === 'received' &&
          e.id === id &&
          e.method === method,
      );
      if (ready.length !== 1 || received.length !== 1 || !Number.isFinite(ready[0].epoch))
        return false;
      // This scalar comes from the same JSON-RPC response read by the host.
      // It identifies the service lifetime without comparing independently calibrated clocks.
      if (Number.isSafeInteger(t.service.peer) && t.service.peer > 0) {
        return (
          row.a['mcp.test_peer_instance'] === t.service.peer &&
          events.filter((e) => e.pid === t.service.pid && e.phase === 'runtime-ready').length === 1
        );
      }
      const at = ready[0].epoch + received[0].at;
      return (
        Number(BigInt(row.span.startTimeUnixNano)) / 1e6 <= at &&
        at <= Number(BigInt(row.span.endTimeUnixNano)) / 1e6
      );
    };
    const hostDuration = (key, row, identity, formula) => {
      const duration = BigInt(row.span.endTimeUnixNano) - BigInt(row.span.startTimeUnixNano);
      if (duration >= 0n)
        add(
          key,
          'ms',
          row.d,
          row.p,
          identity,
          Number(duration) / 1e6,
          [row.p + '/startTimeUnixNano', row.p + '/endTimeUnixNano'],
          formula,
        );
    };
    for (const [lookupIndex, t] of lookup.entries()) {
      const calls = hostRows.filter(
        (row) =>
          row.span.name === 'agent.mcp.stdio.call' &&
          matchesHost(row, t, 'tools/call', t.service.rpcId),
      );
      if (calls.length === 1) {
        const call = calls[0];
        if ([19, 40].includes(n))
          hostDuration(
            'D1.rpc',
            call,
            t.attemptId,
            '同服务进程、RPC ID 及服务实例响应回执（旧包使用可核对的接收窗）的宿主发送至响应',
          );
        hostDuration(
          '宿主发出至匹配响应',
          call,
          t.attemptId,
          '同服务进程、RPC ID 及服务实例响应回执（旧包使用可核对的接收窗）的宿主发送至响应',
        );
        const spans = call.d.data.otel.resourceSpans.flatMap((r) =>
          r.scopeSpans.flatMap((s) => s.spans),
        );
        const bridge = spans.filter(
          (span) =>
            span.spanId === call.span.parentSpanId &&
            span.traceId === call.span.traceId &&
            span.name === 'agent.mcp.http_to_stdio',
        );
        if (bridge.length === 1) {
          for (const [i, r] of call.d.data.otel.resourceSpans.entries())
            for (const [j, scope] of r.scopeSpans.entries())
              for (const [k, span] of scope.spans.entries())
                if (span === bridge[0]) {
                  const row = {
                    d: call.d,
                    span,
                    p: '/otel/resourceSpans/' + i + '/scopeSpans/' + j + '/spans/' + k,
                  };
                  if (n === 19)
                    hostDuration(
                      'D4.wall',
                      row,
                      t.attemptId,
                      '认证会话与原生工具 ID 绑定的桌面 HTTP 工具处理区间',
                    );
                  if (n === 40)
                    add(
                      'HTTP 桥与 stdio 同调用',
                      '桥接与 stdio span ID',
                      row.d,
                      row.p,
                      t.attemptId,
                      { bridge: span.spanId, stdio: call.span.spanId },
                      [row.p + '/spanId', call.p + '/spanId', call.p + '/parentSpanId'],
                      '原生工具 ID 在认证 HTTP 入口绑定，stdio span 是该处理区间的直接子节点',
                    );
                }
        }
      }
      const lists = hostRows.filter(
        (row) =>
          row.span.name === 'agent.mcp.stdio.list' &&
          matchesHost(row, t, 'tools/list', t.service.listRpcId),
      );
      const inits = hostRows.filter(
        (row) =>
          row.span.name === 'agent.mcp.stdio.initialize' &&
          matchesHost(row, t, 'initialize', t.service.initializeRpcId),
      );
      const startup = hostRows.filter(
        (row) =>
          row.span.name === 'agent.mcp.stdio.start_to_first_list' &&
          matchesHost(row, t, 'tools/list', t.service.listRpcId),
      );
      if (lists.length === 1)
        hostDuration(
          '宿主首次 list RPC',
          lists[0],
          t.service.instance,
          '宿主首次 tools/list 发送至响应，同进程 RPC 已核对',
        );
      if (startup.length === 1) {
        if (
          n === 56 &&
          t.service.condition === 'first-lookup-in-process' &&
          t.process?.observed &&
          t.process.pid === t.service.pid &&
          t.process.peer === t.service.peer
        ) {
          const row = startup[0],
            delta = BigInt(row.span.endTimeUnixNano) - BigInt(t.process.createdTimeUnixNano);
          if (delta >= 0n) {
            add(
              '宿主创建进程至 list 完成',
              'ms',
              row.d,
              row.p,
              t.service.instance,
              Number(delta) / 1e6,
              [row.p + '/endTimeUnixNano'],
              'Windows 进程创建 UTC 至宿主首次 list 响应 UTC；墙钟域差值，跨采集器时钟偏差未校准；创建端点见 externalInputs',
            );
            fields('宿主创建进程至 list 完成', 'ms').samples.at(-1).externalInputs = [
              {
                file: path.resolve(root, detail.ref.file),
                sha256: detail.ref.sha256,
                pointer: '/facts/mcpLookups/' + lookupIndex + '/process/createdTimeUnixNano',
              },
            ];
            direct(
              'Windows 进程创建回执',
              'UTC',
              detail,
              '/facts/mcpLookups/' + lookupIndex + '/process/createdUtc',
              t.service.instance,
            );
          }
        }
        hostDuration(
          '宿主 transport.start 至 list 完成',
          startup[0],
          t.service.instance,
          'SDK transport.start 入口至首个匹配 list 响应；包含发起子进程的操作',
        );
        if (n === 56)
          hostDuration(
            'A3.list',
            startup[0],
            t.service.instance,
            'SDK transport.start 入口至首个匹配 list 响应；包含发起子进程的操作',
          );
      }
      if (n === 27 && lists.length === 1 && inits.length === 1 && lists[0].d === inits[0].d) {
        const start = inits[0],
          end = lists[0],
          duration = BigInt(end.span.endTimeUnixNano) - BigInt(start.span.startTimeUnixNano);
        if (duration >= 0n)
          add(
            'A3.initializeList',
            'ms',
            end.d,
            end.p,
            t.service.instance,
            Number(duration) / 1e6,
            [start.p + '/startTimeUnixNano', end.p + '/endTimeUnixNano'],
            '同服务进程的 initialize 发送至首个 list 返回；宿主时钟',
          );
      }
    }
    if (service) {
      for (const [i, e] of service.data.events.entries()) {
        if (e.phase !== 'sent') continue;
        const events = service.data.events;
        const hits = events
          .map((r, j) => ({ r, j }))
          .filter(
            ({ r }) =>
              r.instance === e.instance &&
              r.id === e.id &&
              r.method === e.method &&
              r.phase === 'received',
          );
        if (hits.length !== 1) continue;
        const who =
          lookup.find((t) => t.service.instance === e.instance && t.service.rpcId === e.id)
            ?.attemptId ?? sceneKey + '/' + e.instance + '/' + e.id;
        clock(
          e.method === 'tools/call' ? '服务端同 RPC 收到至写入响应' : '服务进程 ' + e.method,
          service,
          '/events/' + hits[0].j + '/at',
          '/events/' + i + '/at',
          who,
        );
      }
    }
    fields('宿主发出至匹配响应', 'ms');
    if (n === 40) fields('HTTP 桥与 stdio 同调用', 'ID');
    if (n === 56) fields('宿主创建进程至 list 完成', 'ms');
  }
  if (n === 45) {
    fields('已关联请求 ID', 'ID');
    fields('流式或缓冲', '枚举');
  }
  if (n === 50) fields('摘要专属请求 ID', 'ID');
  if (n === 28) fields('原生压缩区间起止', 'ms');
  if (has(n, [3, 9, 37])) {
    for (const role of ['main', 'renderer', 'gpu', 'utility', 'other'])
      fields('H2.' + role, 'percent');
    for (const k of ['heap', 'other']) fields('H3.' + k, units.get('H3.' + k));
    fields('H2.probeCpu', 'percent');
    fields('H7.firstByte', 'ms');
    fields('H7.body', 'B');
  }
  for (const f of map.values()) {
    f.n = new Set(f.samples.map((s) => s.sample)).size;
    if (!f.n && f.status === OFF && f.reason === '缺少同范围、同回合可归属原件')
      f.reason = '本窗未取得该条件已触发的凭据';
    if (!f.n && f.status === GAP) {
      if (n === 45 && f.reason === '缺少同范围、同回合可归属原件')
        f.reason = '真实 Codex 提交已触发；缺少可归属到该任务的 Responses 请求 ID 与正文边界';
      if (n === 50) f.reason = '已发生原生压缩；摘要请求的独立 request ID 与 HTTP 边界缺证';
      if (n === 19)
        f.reason =
          engine === 'pi'
            ? '已证 Pi 生产 HTTP 桥路径；本候选缺同服务实例及 RPC 的宿主回执'
            : '该引擎原生 stdio 与桌面 imported-stdio 分属不同观测位置，不能互填宿主区间';
      if (n === 56) f.reason = '服务已有运行时钟；宿主创建进程至 list 回执尚缺同连接的两端时钟';
      if (n === 48)
        f.reason = '产品 task.prepare 与 usage 可绑定；SDK 内部恢复、投影、估算或请求边界缺证';
      if (n === 44) f.reason = '终态后的三帧几何采样仅给观测窗，缺最终稳定呈现回执';
      const boundary = {
        'C1.restore': '原生 SDK 未输出恢复的成对边界；需原生运行时埋点，宿主 task.prepare 不能替代',
        'C1.projection':
          '原生 SDK 未输出上下文投影的成对边界；需原生运行时埋点，观测器 JSON 投影不能替代',
        'C3.estimate': '原生 SDK 未输出 token 估算阶段边界；usage token 数不是估算耗时',
        'D3.encode': '原生 SDK 未输出工具结果 JSONL 编码边界；文件行字节不能替代编码耗时',
        'JSONL append 至写完':
          '原生 SDK 未输出该工具结果 append 的成对边界；文件端点不能拆出 append 耗时',
        fsync: '原生 SDK 未输出该工具结果 fsync 调用与完成回执；不能用关闭后的文件尺寸代替',
        'E2.response':
          '压缩已触发，但 stock Pi 未输出摘要独立请求 ID 与 HTTP 起止；需原生代理或运行时观测能力',
        'E2.server':
          '客户端没有模型服务端处理起止；需服务端提供同一请求的可核验时长，不能以客户端往返代替',
        'E3.reconstruct': '原生压缩已发生，但 stock Pi 未输出压缩后上下文重建的成对边界',
        'F1.encode': '持久化 API 等待区间已可测；其内部 JSON 编码尚无独立配对埋点，不能拆分估算',
        'F3.readable':
          '父子分支行为可验证；缺原生分支文件到可读完成的成对边界，需运行时或文件操作埋点',
        'F3.call': '父子分支行为可验证；缺原生复制或重写系统调用的配对边界',
        'F3.firstRead': '父子分支行为可验证；缺新实例第一次读取的原生回执，不能以子首段耗时替代',
        'D5.restore':
          '当前任务只重载 renderer；未证明新 SDK 实例实际恢复文件，需跨进程场景及原生读回执',
        'D5.resume': '当前任务只重载 renderer；未取得新 SDK 实例恢复完成到继续发送的配对边界',
        新实例实际读取:
          'renderer 重载不能证明新 SDK 实例读文件；此条件未完成触发，需正常退出重启后加原生读取观测',
        原生停止原因: '原生回执未输出 stop_reason；保留产品终态，不能反推原生停止原因',
        'native/durationMs':
          '该原生工具回执未提供 durationMs；已取得的服务端及界面事件区间独立列示',
      }[f.key];
      if (boundary) f.reason = boundary;
      if (
        f.key === 'F1.encode' &&
        [...docs.values()].some((d) =>
          (d.data.otel?.resourceSpans ?? []).some((r) =>
            r.scopeSpans.some((s) =>
              s.spans.some((s) => s.name === 'agent.persistence.json_encode'),
            ),
          ),
        )
      )
        f.reason =
          '有编码原件，但缺到该输入/回合的可核验父链；不能凭时间接近认领，需包含输入上下文修复的新候选包';
      if (f.key === '宿主创建进程至 list 完成')
        f.reason = '缺同服务实例的 OS 进程创建回执；transport.start 入口不是内核进程创建时刻';
      if (/^H[234]\.other$/.test(f.key))
        f.reason = 'CDP 进程端点未列出可归为 other 的进程；不推断全进程覆盖，不补零';
      if (f.key === 'H2.probeCpu')
        f.reason =
          '需同一个持久采样进程的 PID、出生标识及 CPU 累计秒两个端点；旧批次不足，不能跨进程相减';
      if (/^H7\./.test(f.key) && engine !== 'codex')
        f.reason =
          '该引擎的真实模型请求当前未经过已观测的 Codex Responses 转发点；需对应 SDK 请求观测接口';
      if (f.key === 'D2.coldCall') {
        f.status = OFF;
        f.reason =
          '未取得模型调用时连接处于冷态的触发凭据；首次 lookup 或进程复用不等于冷连接或缓存命中';
      }
      if (f.key === '新实例实际读取') f.status = OFF;
    }
  }
  const trigger = has(n, [28, 50])
    ? facts.compaction
      ? '已产生原生压缩'
      : (facts.trigger ?? '无压缩证据')
    : has(n, [6, 12, 19, 27, 40, 56])
      ? lookup.length
        ? '原生 MCP、服务端及界面回执已匹配'
        : called
          ? '服务执行已触发，完整回合关联待证'
          : listed
            ? '服务已发现，未证工具执行'
            : '本窗未证所需 MCP 路径'
      : n === 45
        ? '账户回合已提交，Responses 请求归属待证'
        : facts.completed
          ? '任务完成'
          : ui.length
            ? '界面已提交'
            : '未取得提交原件';
  return {
    number: n,
    id,
    engine,
    runId,
    owner,
    trigger,
    behavior,
    taskResult: facts.trigger ?? (facts.completed ? '任务验证通过' : null),
    evidence: [...docs].map(([name, d]) => ({
      name,
      file: path.resolve(root, d.ref.file),
      sha256: d.ref.sha256,
    })),
    fields: [...map.values()],
  };
}

const escape = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
export function observationReport(batches) {
  const rows = batches.flatMap((b) =>
    (b.fieldRows ?? []).map((r) => ({ ...r, candidate: b.candidate ?? null })),
  );
  const attempts = new Set(
    batches.flatMap((b) => b.attempts.map((a) => b.runId + '/' + a.attemptId)),
  );
  const scenes = Object.entries(numbers).map(([number, id]) => {
    const runs = rows.filter((r) => r.id === id),
      by = new Map();
    for (const r of runs)
      for (const f of r.fields) {
        const k = r.engine + '/' + f.key;
        if (!by.has(k))
          by.set(k, { engine: r.engine, key: f.key, unit: f.unit, samples: [], conditions: [] });
        const entry = by.get(k);
        entry.conditions.push({
          runId: r.runId,
          candidate: r.candidate,
          owner: r.owner,
          status: f.status,
          n: f.n,
          reason: f.reason,
        });
        entry.samples.push(
          ...f.samples.map((s) => ({ ...s, runId: r.runId, candidate: r.candidate })),
        );
      }
    const fields = [...by.values()];
    for (const f of fields) {
      f.samples = [
        ...new Map(
          f.samples.map((s) => [[s.runId, s.sample, s.sha256, s.pointer].join('/'), s]),
        ).values(),
      ];
      f.n = new Set(f.samples.map((s) => s.runId + '/' + s.sample)).size;
      f.status = f.n
        ? GOT
        : f.conditions.some((c) => c.status === GAP)
          ? GAP
          : f.conditions.some((c) => c.status === NA)
            ? NA
            : OFF;
    }
    const count = fields.filter((f) => f.n).length;
    return {
      number: Number(number),
      id,
      status: count
        ? count === fields.length
          ? GOT
          : '部分字段可取'
        : fields.some((f) => f.status === GAP)
          ? GAP
          : fields.length && fields.every((f) => f.status === NA)
            ? NA
            : OFF,
      fields,
      fieldCounts: {
        listed: fields.length,
        obtained: fields.filter((f) => f.status === GOT).length,
        triggeredMissing: fields.filter((f) => f.status === GAP).length,
        untriggered: fields.filter((f) => f.status === OFF).length,
        notApplicable: fields.filter((f) => f.status === NA).length,
      },
      behavior: runs.map(({ runId, engine, owner, behavior, trigger, taskResult, evidence }) => ({
        runId,
        engine,
        owner,
        trigger,
        behavior,
        taskResult,
        evidence,
      })),
    };
  });
  return {
    attempts: attempts.size,
    setup: batches.reduce((s, b) => s + b.setup.length, 0),
    scenes,
  };
}
export function observationHtml(report) {
  const val = (s) =>
    Array.isArray(s)
      ? s.map(val).join('，')
      : s && typeof s === 'object'
        ? JSON.stringify(s)
        : typeof s === 'number'
          ? Number(s.toFixed(3))
          : s;
  return (
    '<!doctype html><meta charset="utf-8"><title>35 项实包字段取数</title><style>body{font:16px/1.5 system-ui;max-width:95em;margin:2em auto}table{border-collapse:collapse}td,th{padding:.3em .6em;border-bottom:1px solid #ddd;text-align:left;vertical-align:top}code{overflow-wrap:anywhere}</style><h1>35 项实包字段取数</h1><p>所选批次共 ' +
    report.attempts +
    ' 个去重测量意图，另有 ' +
    report.setup +
    ' 次建立会话操作。字段 n 为有原件的独立回合、任务窗或服务实例/RPC 数。同窗多事件仅计一次。不同字段的 n 不相加。每个样本保留候选包版本和 ASAR 哈希。</p><p><a href="account-fields.json">完整数值、各批状态、派生算式、原件与 SHA-256</a></p>' +
    report.scenes
      .map(
        (s) =>
          '<h2>' +
          s.number +
          ' · ' +
          escape(s.id) +
          ' · ' +
          s.status +
          '</h2><p>本项列示字段 / 引擎组合 ' +
          s.fieldCounts.listed +
          '：已取数 ' +
          s.fieldCounts.obtained +
          '；已触发但缺证 ' +
          s.fieldCounts.triggeredMissing +
          '；未触发 ' +
          s.fieldCounts.untriggered +
          '；不适用 ' +
          s.fieldCounts.notApplicable +
          '。字段数含独立列示的辅助原件，不能作为用户体验成功率。</p><details><summary>行为预期与实际结果</summary>' +
          s.behavior
            .map((r) =>
              escape(
                r.runId +
                  ' ' +
                  r.engine +
                  ' ' +
                  r.trigger +
                  ' ' +
                  (r.taskResult ?? '') +
                  ' ' +
                  r.behavior
                    .map(
                      (b) =>
                        b.expected +
                        ' → ' +
                        (b.actual ?? []).join('/') +
                        (b.expectedAnswerMatched === null || b.expectedAnswerMatched === undefined
                          ? ''
                          : '；正文预期字符串匹配=' + b.expectedAnswerMatched),
                    )
                    .join('，'),
              ),
            )
            .join('<br>') +
          '</details><table><tr><th>引擎 / 字段</th><th>取数状态</th><th>n</th><th>样本值及单位</th><th>原件位置（首个样本）</th></tr>' +
          s.fields
            .map((f) => {
              const a = f.samples[0];
              return (
                '<tr><td>' +
                escape(f.engine + ' / ' + f.key) +
                '</td><td>' +
                f.status +
                '</td><td>' +
                f.n +
                '</td><td>' +
                escape(a ? val(a.value) : '—') +
                ' ' +
                escape(f.unit) +
                '</td><td>' +
                (a
                  ? '<a href="' +
                    escape(pathToFileURL(a.file).href) +
                    '">' +
                    escape(path.basename(a.file)) +
                    '</a> <code>' +
                    escape(a.pointer) +
                    '</code>'
                  : escape(f.conditions.at(-1)?.reason)) +
                '</td></tr>'
              );
            })
            .join('') +
          '</table>',
      )
      .join('')
  );
}
