import { relatedExperienceIds } from './experience-plan.mjs';
import { fieldRow } from './observation-fields.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readFile, realpath } from 'node:fs/promises';

const gaps = {
  'claude-native-stdio': '需要原生 call ID、stdio 服务执行与结果的映射',
  'codex-native-stdio': '需要原生 call ID、stdio 服务执行与结果的映射',
  'host-stdio': '需要同连接 RPC 请求及响应时钟',
  'mcp-cold-list': '需要冷连接 initialize 与匹配的 tools/list',
  'pi-mcp-chain': '需要同次原生、HTTP bridge、stdio 关联',
  'responses-body': '需要与真实回合绑定的 Responses 请求边界',
  'sdk-next-turn': '重开后答对与 SDK 新实例重新读取须分别证明',
  'sdk-preparation': '宿主准备与 SDK 内部准备的测点须分别证明',
  'sdk-summary-http': '需要独立摘要请求及配对传输时钟',
  'stdio-formal-list': '需要进程创建与同连接 tools/list 回执',
  'renderer-final-layout': '缺少消息行最终稳定布局回执',
};
const hex = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function evidence(root, ref, name = ref?.name) {
  assert(ref?.status === 'registered' && ref.sha256 === ref.expectedSha256, 'Missing or unverified registered evidence: ' + (name ?? '(no reference)'));
  const file = await realpath(path.resolve(root, ref.file)),
    rel = path.relative(root, file);
  assert(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  const bytes = await readFile(file);
  assert.equal(hex(bytes), ref.sha256, 'Changed registered evidence: ' + ref.file);
  return JSON.parse(bytes);
}
function attrs(span) {
  return Object.fromEntries(
    (span.attributes ?? []).map((a) => [
      a.key,
      a.value.doubleValue ?? a.value.intValue ?? a.value.stringValue,
    ]),
  );
}
function summarize(id, turns, detail, valid) {
  const facts = detail?.facts ?? {},
    t = turns[0],
    spans = turns.flatMap((t) => t.spans);
  const metric = (values, scope) => ({ values, scope });
  if (id === 'codex-native-stdio' && facts.mcpLookups?.length)
    return metric(facts.mcpLookups, '实包 Codex 原生 MCP，服务端与界面按调用关联');
  if (id === 'sdk-result-append' && facts.toolCalls?.length)
    return metric(
      facts.toolCalls.map((c) => c.result),
      '原生结果行 UTF-8 字节（不含换行），无 fsync 计时',
    );
  if (id === 'sqlite-write' && facts.sqliteWindow?.length)
    return metric(
      {
        window: facts.sqliteWindow,
        session: facts.sessionStorage ?? null,
        perTurn: facts.storageAfterEachTurn ?? null,
      },
      '专用 DB/WAL 整窗大小；会话级消息行数及内容字节单列',
    );
  if (id === 'responses-body') {
    const matches = spans.filter(
      (s) =>
        s.name === 'gen_ai.upstream.responses_request' &&
        Number(attrs(s)['gen_ai.upstream.task_link_known']) === 1,
    );
    const observed = matches
      .map((s) => ({
        spanId: s.spanId,
        bodyBytes: attrs(s)['gen_ai.upstream.request_body_bytes'],
        firstBodyMs: attrs(s)['gen_ai.upstream.dispatch_to_first_body_chunk_ms'],
      }))
      .filter((r) => r.bodyBytes != null && r.firstBodyMs != null);
    if (observed.length) return metric(observed, 'Responses 客户端请求和首段正文');
  }
  if (id === 'renderer-final-layout' && turns.some((t) => t.accepted.layoutWindow))
    return {
      partial: turns
        .filter((t) => t.accepted.layoutWindow)
        .map((t) => ({ attemptId: t.accepted.attemptId, ...t.accepted.layoutWindow })),
      scope: '终态后连续三帧几何不变；最终呈现时刻未证',
    };
  if (id === 'sdk-preparation') {
    const host = spans
      .filter((s) => s.name === 'task.prepare')
      .map((s) => ({
        spanId: s.spanId,
        hostPrepareMs: Number(BigInt(s.endTimeUnixNano) - BigInt(s.startTimeUnixNano)) / 1e6,
      }));
    if (host.length)
      return { partial: host, scope: '产品 task.prepare；SDK 内部准备/估算 token 缺证' };
  }
  if (
    ['host-stdio', 'pi-mcp-chain', 'claude-native-stdio', 'codex-native-stdio'].includes(id) &&
    facts.toolCalls?.length
  ) {
    return {
      related: facts.toolCalls.map((t) => ({
        callId: t.call.id,
        nativeTool: t.call.name,
        resultSha256: t.result.sha256,
      })),
      gap: gaps[id],
      scope: '原生调用/结果已绑定；未证实 stdio 传输',
    };
  }
  if (id === 'sdk-next-turn' && facts.reopenedSid)
    return {
      partial: { sid: facts.reopenedSid },
      scope: '重新打开原任务并正确追问；缺 SDK 新实例读取事件',
    };
  if (id === 'sdk-summary-http' && facts.compaction)
    return { partial: facts.compaction, scope: '已证压缩事件；摘要传输请求及配对时钟未知' };
  if (gaps[id]) return { gap: gaps[id] };
  if (!valid || !t) return { gap: '用户任务未完成验收' };
  if (id === 'tool-result-restore')
    return facts.reopenedSid && facts.toolCalls?.length
      ? metric(
          {
            calls: facts.toolCalls,
            sid: facts.reopenedSid,
            followupToolUse: facts.followupToolUse ?? 'unknown',
          },
          '读取、结果回传、续答、重开后正确追问；D5 请求投影未知',
        )
      : { gap: '未验收完整工具任务' };
  if (id.endsWith('-growth'))
    return metric(facts.transcriptEndpoints, '同会话三个实际回合的原生文件端点');
  if (id.endsWith('-fork')) return metric(facts.fork, '父子会话及继承边界');
  if (id.endsWith('-concurrency-normal')) return metric(facts.concurrent, '产品侧双会话重叠');
  if (id === 'native-compaction') return metric(facts.compaction, '手动触发、原生摘要记录及续答');
  if (id === 'package-reply') {
    const measures = {
      firstDomMs: t.accepted.firstDomMs,
      submitToTerminalMs: t.accepted.submitToTerminalMs,
      visibleDomHz: t.ui.result.streamCadence?.domIntervalsPerSecond ?? null,
      memory: t.accepted.memory ?? null,
    };
    return t.accepted.resourceSha256
      ? metric(measures, 'Pi 综合回合，资源为 Chromium 角色端点')
      : { partial: measures, scope: '真实单轮，无资源窗口' };
  }
  if (id === 'dev-reply-cadence') {
    const c = t.ui.result.streamCadence;
    return c?.domGapsMs?.length
      ? metric(c.domGapsMs, '同一前台消息行的 DOM 更新间隔 ms')
      : { gap: '缺少至少两个可见 DOM 更新' };
  }
  return metric(
    {
      firstDomMs: t.accepted.firstDomMs,
      submitToTerminalMs: t.accepted.submitToTerminalMs,
      stopToTerminalMs: t.ui.stopAt != null ? t.ui.result.terminalAt - t.ui.stopAt : null,
    },
    '同轮提交、视口首段及产品终态',
  );
}

// Re-read the registered copies, including sources of failed and partial tasks.
export async function accountExperience(root, run, plan, facts, scoped = [], units = new Map()) {
  root = await realpath(root);
  const rows = [],
    attempts = new Map(),
    sidecar = [],
    fieldRows = [],
    setup = [];
  for (const spec of plan.scenes.filter((s) => s.accountRun)) {
    const slot = run.scenarios.find((s) => s.id === spec.id);
    const record = facts.scenarios.find((s) => s.id === spec.id);
    const refs = new Map();
    for (const c of record.deliveries.filter((c) => c.kind === 'real-ui/turn')) {
      setup.push({
        scene: slot.id,
        engine: spec.accountVariant.engine,
        callId: c.callId,
        status: c.status,
        receipt: c.receipt,
      });
    }
    for (const c of record.deliveries)
      for (const a of c.artifacts) {
        if (
          !/^(?:t\d+-)?(?:accepted|intent|stream-(?:[\da-f]+|FORK-[a-f\d]{32})|cancel-[\da-f]+|native-receipt|native-observation|native-fork-owner|resources-[a-f\d-]+|task-otel)\.json$|^(?:mcp-discovery-otel|compact-boundary|lookup-service|native-outcome|outcome-mismatch|experience|login|pair-resources|pair-timeline|pair-otel|pair-task-trace-[A-Z0-9-]+|pair-ui-\d+|pair-native-\d+|pair-intent-\d+)\.json$/.test(
            a.name,
          )
        )
          continue;
        if (refs.has(a.name)) assert.equal(refs.get(a.name).sha256, a.sha256);
        refs.set(a.name, a);
      }
    const docs = new Map();
    for (const [name, ref] of refs) docs.set(name, { ref, data: await evidence(root, ref) });
    const linkedSpans = [];
    const joined = [],
      acceptedIds = [];
    for (const [name, ref] of refs) {
      if (!name.endsWith('intent.json') && !name.startsWith('pair-intent-')) continue;
      const i = await evidence(root, ref);
      assert(i.runId === run.runId && (!i.sceneId || i.sceneId === slot.id));
      const key = run.runId + '/' + i.attemptId;
      attempts.set(key, {
        runId: run.runId,
        scene: slot.id,
        attemptId: i.attemptId,
        sid: i.sid,
        intent: ref.file,
        engine: spec.accountVariant.engine,
        intended: i.intended ?? 'success',
        submitted: null,
        accepted: false,
      });
    }
    for (const [name, ref] of refs) {
      if (!name.endsWith('accepted.json')) continue;
      const a = await evidence(root, ref),
        prefix = name.slice(0, -'accepted.json'.length);
      const attempt = attempts.get(run.runId + '/' + a.attemptId);
      assert(
        a.kind === 'cindy-account-turn-v1' &&
          a.runId === run.runId &&
          a.sceneId === slot.id &&
          a.engine === spec.accountVariant.engine,
      );
      assert(attempt && attempt.sid === a.sid && a.provider === 'cindy');
      const ui = await evidence(root, refs.get(a.uiReceipt), a.uiReceipt),
        native = await evidence(root, refs.get(a.nativeReceipt), a.nativeReceipt);
      if (['codex-fork-recall','claude-fork-recall'].includes(docs.get(prefix + 'intent.json')?.data.workloadStage) ||
          a.uiReceipt.startsWith(prefix + 'stream-FORK-')) {
        const owner = docs.get(prefix + 'native-fork-owner.json');
        const fork = docs.get('experience.json')?.data.facts?.fork;
        const claude = a.engine === 'claude-code' && slot.id === 'claude-fork';
        assert(owner && fork && (claude || (a.engine === 'codex' && slot.id === 'codex-fork')) &&
          a.sid === fork.child && fork.parent !== fork.child, 'Missing registered fork child or owner evidence');
        const proof = owner.data;
        if (claude) {
          const parent = docs.get('t1-accepted.json')?.data;
          const parentUi = docs.get(parent?.uiReceipt)?.data;
          const parentNative = docs.get(parent?.nativeReceipt)?.data;
          assert(parent?.sid === fork.parent && parentUi?.sid === fork.parent &&
            ui.marker === 'FORK-' + parentUi.marker && proof.engine === a.engine &&
            proof.uniqueBinding && proof.exactFirstParagraph && parentNative?.source &&
            proof.request?.nativeParentIdHash === hex(path.posix.basename(parentNative.source.replaceAll('\\','/'),'.jsonl')) &&
            proof.terminal?.sha256 === native.sha256, 'Claude fork parent or exact native reply mismatch');
        }
        assert(proof.observed && proof.expectedMarkerMatched && proof.ownerSessionId === a.sid &&
          proof.request?.forkParentId === fork.parent && proof.promptSha256 === ui.promptSha256 &&
          proof.native?.line === native.line && proof.native.sha256 === native.sha256 &&
          proof.native.sourceId === hex(native.source) && /^FORK-[a-f0-9]{32}$/.test(ui.marker) &&
          a.uiReceipt === prefix + 'stream-' + ui.marker + '.json', 'Fork UI/native owner evidence mismatch');
        attempt.nativeForkOwner = { file: owner.ref.file, sha256: owner.ref.sha256 };
      }
      const login = await evidence(root, refs.get('login.json')),
        traceRef = refs.get(prefix + 'task-otel.json');
      assert(
        login.authenticated &&
          login.sceneId === slot.id &&
          ui.attemptId === a.attemptId &&
          ui.sid === a.sid,
      );
      assert.equal(traceRef.sha256, a.traceSha256);
      const trace = await evidence(root, traceRef),
        spans = trace.otel.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
      const task = spans.filter((s) => s.name === 'task.turn');
      assert(task.length === 1 && Number(attrs(task[0])['task.terminal_event_observed']) === 1);
      assert.deepEqual(ui.result.signals, [a.terminal]);
      const para = a.terminal === 'cancelled' ? ui.result.beforeStop : ui.result;
      assert(
        para?.visibleAtDom &&
          para.inViewport &&
          para.engine === a.engine &&
          Number.isFinite(ui.result.click),
      );
      assert(/^[a-f0-9]{64}$/.test(native.sha256) && native.line > 0);
      if (a.engine === 'pi')
        assert(
          native.provider === 'cindy' &&
            native.stop === (a.terminal === 'cancelled' ? 'aborted' : 'stop'),
        );
      else
        assert(
          a.selectedRoute?.provider === 'xd' &&
            a.selectedRoute.engine === a.engine &&
            native.engine === a.engine,
        );
      if (a.resourceReceipt) {
        const resource = refs.get(a.resourceReceipt);
        assert(resource?.sha256 === a.resourceSha256);
        const data = await evidence(root, resource);
        assert.equal(data.receipt, path.basename(a.uiReceipt, '.json'));
      }
      attempt.accepted = true;
      attempt.submitted = true;
      attempt.source = ref.file;
      attempt.trace = { file: traceRef.file, sha256: traceRef.sha256, reportId: a.reportId };
      attempt.engine = a.engine;
      attempt.model = a.model;
      attempt.providerSource = a.providerEvidence;
      attempt.modelSource = native.model
        ? 'native assistant record'
        : a.selectedRoute?.model
          ? 'selected menu option'
          : 'unknown';
      attempt.terminal = a.terminal;
      const linked = new Set([task[0].spanId]);
      const input = spans.filter(
        (s) =>
          s.spanId === task[0].parentSpanId &&
          s.traceId === task[0].traceId &&
          s.name === 'task.input.await_acceptance',
      );
      if (input.length === 1) linked.add(input[0].spanId);
      for (let previous = -1; previous !== linked.size;) {
        previous = linked.size;
        for (const s of spans)
          if (s.traceId === task[0].traceId && linked.has(s.parentSpanId)) linked.add(s.spanId);
      }
      const scoped = spans.filter((s) => linked.has(s.spanId) && s.traceId === task[0].traceId);
      const d = docs.get(prefix + 'task-otel.json');
      for (const [i, r] of d.data.otel.resourceSpans.entries())
        for (const [j, scope] of r.scopeSpans.entries())
          for (const [k, span] of scope.spans.entries())
            if (linked.has(span.spanId) && span.traceId === task[0].traceId)
              linkedSpans.push({
                d,
                span,
                attemptId: a.attemptId,
                p: '/otel/resourceSpans/' + i + '/scopeSpans/' + j + '/spans/' + k,
              });
      attempt.streamLatestAgeMs = scoped
        .filter((s) => s.name === 'reply.stream.dom_commit')
        .map((s) => attrs(s)['reply.stream.latest_age_ms'])
        .filter(Number.isFinite);
      attempt.observedCompactions = scoped
        .filter((s) => s.name === 'agent.compaction.receipt')
        .map((s) => ({ spanId: s.spanId, attributes: attrs(s) }));
      attempt.usage = scoped
        .filter((s) => s.name === 'gen_ai.usage.receipt')
        .map((s) => ({ spanId: s.spanId, attributes: attrs(s) }));
      acceptedIds.push(a.attemptId);
      joined.push({ accepted: a, ui, spans: scoped });
    }
    for (const [name] of refs) {
      if (!name.endsWith('native-observation.json')) continue;
      const observation = docs.get(name)?.data;
      const attempt = attempts.get(run.runId + '/' + observation?.attemptId);
      const prior = docs.get(observation?.priorAccepted)?.data;
      const priorAttempt = prior && attempts.get(run.runId + '/' + prior.attemptId);
      const ui = docs.get(observation?.ui)?.data;
      const prefix = name.slice(0, -'native-observation.json'.length);
      const d = docs.get(prefix + 'task-otel.json');
      if (
        !attempt ||
        attempt.sid !== observation.sid ||
        observation.engine !== 'pi' ||
        observation.kind !== 'cindy-native-observation-v1' ||
        !priorAttempt?.accepted ||
        prior.sid !== attempt.sid ||
        ui?.attemptId !== attempt.attemptId ||
        ui.sid !== attempt.sid ||
        !d ||
        d.ref.sha256 !== observation.traceSha256 ||
        !ui.result?.submitted ||
        observation.proof !== 'previous-accepted-file-subsequent-exact-request-and-assistant'
      )
        continue;
      const priorNative = docs.get(prior.nativeReceipt)?.data;
      if (
        !priorNative ||
        priorNative.source !== observation.previous.source ||
        priorNative.line !== observation.previous.line ||
        priorNative.sha256 !== observation.previous.sha256 ||
        observation.native.source !== priorNative.source ||
        observation.native.provider !== 'cindy' ||
        observation.native.line <= observation.request.line ||
        observation.request.line <= priorNative.line
      )
        continue;
      if (
        createHash('sha256').update(observation.request.jsonl).digest('hex') !==
          observation.request.sha256 ||
        createHash('sha256').update(observation.native.jsonl).digest('hex') !==
          observation.native.sha256
      )
        continue;
      const spans = d.data.otel.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
      const tasks = spans.filter((s) => s.name === 'task.turn');
      if (tasks.length !== 1 || Number(attrs(tasks[0])['task.terminal_event_observed']) !== 1)
        continue;
      const linked = new Set([tasks[0].spanId]);
      const input = spans.find(
        (s) =>
          s.spanId === tasks[0].parentSpanId &&
          s.traceId === tasks[0].traceId &&
          s.name === 'task.input.await_acceptance',
      );
      if (input) linked.add(input.spanId);
      for (let previous = -1; previous !== linked.size;) {
        previous = linked.size;
        for (const span of spans)
          if (span.traceId === tasks[0].traceId && linked.has(span.parentSpanId))
            linked.add(span.spanId);
      }
      for (const [i, r] of d.data.otel.resourceSpans.entries())
        for (const [j, scope] of r.scopeSpans.entries())
          for (const [k, span] of scope.spans.entries())
            if (span.traceId === tasks[0].traceId && linked.has(span.spanId))
              linkedSpans.push({
                d,
                span,
                attemptId: attempt.attemptId,
                p: '/otel/resourceSpans/' + i + '/scopeSpans/' + j + '/spans/' + k,
              });
      attempt.nativeObserved = true;
      attempt.expectedAnswerMatched = observation.expectedMarkerMatched;
    }
    for (const [name, ref] of refs)
      if (/(?:stream|cancel)-[a-f\d]+\.json$/.test(name)) {
        const ui = await evidence(root, ref),
          attempt = attempts.get(run.runId + '/' + ui.attemptId);
        if (attempt && Number.isFinite(ui.result?.click)) {
          attempt.submitted = true;
          attempt.productTerminals = ui.result.signals;
          attempt.stopIssued = Number.isFinite(ui.stopAt);
        }
      }
    if (refs.has('pair-timeline.json')) {
      const clock = await evidence(root, refs.get('pair-timeline.json'));
      for (const a of attempts.values())
        if (a.scene === slot.id && clock.rows[a.sid] && /pair-intent-/.test(a.intent)) {
          a.submitted = Number.isFinite(clock.rows[a.sid].click);
          a.productTerminals = clock.rows[a.sid].outcomes;
        }
    }
    const detail = refs.has('experience.json')
      ? await evidence(root, refs.get('experience.json'))
      : null;
    const valid =
      slot.status === 'collected' && slot.driverUnchanged && (!detail || detail.facts.completed);
    const requested = spec.experienceIds ?? [spec.id];
    const ids = [
      ...new Set([...requested, ...relatedExperienceIds(spec.id, spec.accountVariant.engine)]),
    ];
    if (
      joined.length &&
      !ids.includes('renderer-final-layout') &&
      joined.some((t) => t.accepted.layoutWindow)
    )
      ids.push('renderer-final-layout');
    // Project already recorded receipts from this same real turn without dispatching another task.
    for (const [name, id] of [
      ['agent.request.prepare_receipt', 'sdk-preparation'],
      ['gen_ai.upstream.responses_request', 'responses-body'],
      ['agent.ui.stream_commit', 'dev-reply-cadence'],
    ])
      if (linkedSpans.some((r) => r.span.name === name) && !ids.includes(id)) ids.push(id);
    for (const id of ids) {
      const data = summarize(id, joined, detail, valid);
      const observation = fieldRow({
        id,
        engine: spec.accountVariant.engine,
        runId: run.runId,
        owner: slot.id,
        root,
        docs,
        units,
        attempts: [...attempts.values()],
        linkedSpans,
        ledger: scoped.find((s) => s.id === slot.id)?.rows ?? [],
      });
      fieldRows.push(observation);
      const evidenceFields = observation.fields.filter((f) => f.n > 0);
      rows.push({
        id,
        requested: requested.includes(id),
        owner: slot.id,
        engine: spec.accountVariant.engine,
        runId: run.runId,
        source: '实包账户界面',
        attemptIds: [
          ...acceptedIds,
          ...(detail?.facts.concurrent?.pair ?? []).map((p) => p.attemptId),
        ],
        observed: observation.fields.every((f) => f.n > 0)
          ? 'observed'
          : observation.fields.some((f) => f.n > 0)
            ? 'partial'
            : 'missing',
        fieldStatusSummary: {
          withData: evidenceFields.length,
          total: observation.fields.length,
          trigger: observation.trigger,
        },
        ...data,
        reason: slot.reason ?? null,
        evidence: [...refs.values()]
          .filter((a) => a.name.endsWith('accepted.json') || a.name === 'experience.json')
          .map((a) => ({ file: a.file, sha256: a.sha256 })),
      });
    }
    if (detail?.facts.concurrent?.pair) {
      assert(refs.has('pair-otel.json'), 'Missing registered group trace');
      await evidence(root, refs.get('pair-otel.json'));
      for (const [i, p] of detail.facts.concurrent.pair.entries()) {
        const n = await evidence(root, refs.get('pair-native-' + i + '.json'));
        const v = refs.get('pair-ui-' + i + '.json');
        if (v) {
          const ui = await evidence(root, v);
          assert(
            ui.sid === p.sid && ui.attemptId === p.attemptId && ui.group === n.group && ui.clientId,
          );
        }
        assert(
          n.sid === p.sid &&
            n.attemptId === p.attemptId &&
            n.group === detail.facts.concurrent.group,
        );
      }
      for (const p of detail.facts.concurrent.pair) {
        const attempt = attempts.get(run.runId + '/' + p.attemptId);
        assert(attempt && attempt.sid === p.sid);
        attempt.submitted = true;
        attempt.accepted = Boolean(valid);
      }
    }
    if (detail)
      sidecar.push({
        owner: slot.id,
        task: detail.task,
        attempts: acceptedIds,
        evidence: refs.get('experience.json').file,
        facts: detail.facts,
      });
  }
  return {
    runId: run.runId,
    candidate: {
      sourceRevision: run.candidateBuild?.sourceRevision,
      asarSha256: run.candidateBuild?.asarSha256,
    },
    setup,
    planned: rows,
    attempts: [...attempts.values()],
    sidecar,
    fieldRows,
  };
}
