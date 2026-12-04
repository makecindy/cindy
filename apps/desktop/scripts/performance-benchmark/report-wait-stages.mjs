import { projectPiClient } from './report-pi-client.mjs';
import { readTurn } from './turn-reply-receipts.mjs';

const time = (x) => Number.isFinite(x) && x >= 0;
const ns = (x) => typeof x === 'string' && /^\d{1,22}$/.test(x);
function finished(s) {
  return (
    s.status?.code === 1 &&
    ns(s.startTimeUnixNano) &&
    ns(s.endTimeUnixNano) &&
    BigInt(s.endTimeUnixNano) >= BigInt(s.startTimeUnixNano) &&
    !s.attributes?.some(
      (a) =>
        ['task.unfinished', 'task.cancelled', 'cindy.recording_truncated'].includes(a.key) &&
        [true, 1, '1'].includes(a.value?.boolValue ?? a.value?.intValue ?? a.value?.doubleValue),
    )
  );
}

function queueStages(raw, sha, add, dist, hash, verifiedReply) {
  if (
    raw.version !== 1 ||
    raw.scope !== 'local-desktop' ||
    raw.mode !== 'task-chain' ||
    raw.partial !== false ||
    raw.droppedEvents !== 0 ||
    raw.otel?.incompleteSpans !== 0 ||
    raw.otel.droppedSpans !== 0 ||
    raw.coverage?.otel?.status !== 'complete'
  )
    return;
  const spans = [];
  for (const [i, r] of (raw.otel.resourceSpans ?? []).entries())
    for (const [j, sc] of (r.scopeSpans ?? []).entries())
      for (const [k, s] of (sc.spans ?? []).entries())
        spans.push({ s, ptr: '/otel/resourceSpans/' + i + '/scopeSpans/' + j + '/spans/' + k });
  const roots = spans.filter((e) => e.s.name === 'task.turn');
  if (roots.length === 1 && typeof raw.reportId === 'string') {
    const { s: root, ptr } = roots[0];
    const sdk = spans.filter(
      ({ s }) =>
        s.parentSpanId === root.spanId &&
        s.traceId === root.traceId &&
        ['agent.sdk_turn.pi', 'agent.sdk_turn.codex', 'agent.sdk_turn.claude-code'].includes(
          s.name,
        ),
    );
    const marker = root.attributes?.filter((a) => a.key === 'task.terminal_event_observed');
    if (
      sdk.length === 1 &&
      marker?.length === 1 &&
      Number(marker[0].value?.intValue ?? marker[0].value?.doubleValue) === 1
    ) {
      const engine = sdk[0].s.name.split('.').at(-1).replace('claude-code', 'claude');
      const turn = readTurn(
        { engine, reportId: raw.reportId, traceId: root.traceId, turnSpanId: root.spanId },
        raw,
      );
      if (
        ['success', 'failed', 'cancelled'].includes(turn.terminal) &&
        time(turn.turnToTerminalMs)
      ) {
        const meta = { engine, scenario: turn.terminal, scope: 'task-turn' };
        add('B3.turnTerminal', dist([turn.turnToTerminalMs]), ptr, meta, hash(raw.reportId), false);
        const parts = Object.values(turn.hostStages ?? {})
          .flat()
          .filter(
            (v) =>
              time(v?.startFromTurnMs) &&
              time(v?.endFromTurnMs) &&
              v.endFromTurnMs >= v.startFromTurnMs &&
              v.endFromTurnMs <= turn.turnToTerminalMs,
          )
          .sort((a, b) => a.startFromTurnMs - b.startFromTurnMs);
        let end = 0,
          union = 0;
        for (const p of parts) {
          union += Math.max(0, p.endFromTurnMs - Math.max(end, p.startFromTurnMs));
          end = Math.max(end, p.endFromTurnMs);
        }
        if (parts.length && !verifiedReply)
          add(
            'B4.union',
            dist([union]),
            '/otel/resourceSpans',
            { ...meta, scope: 'observed-host-stages' },
            hash(raw.reportId),
            false,
          );
      }
    }
  }
  for (const { s: wait, ptr } of spans.filter(
    (e) => e.s.name === 'task.input.await_acceptance' && finished(e.s),
  )) {
    if (!/^[0-9a-f]{32}$/.test(wait.traceId) || !/^[0-9a-f]{16}$/.test(wait.spanId)) continue;
    const trace = spans.filter((e) => e.s.traceId === wait.traceId);
    if (new Set(trace.map((e) => e.s.spanId)).size !== trace.length) continue;
    const children = trace.filter((e) => e.s.parentSpanId === wait.spanId);
    if (children.filter((e) => e.s.name === 'task.turn').length !== 1) continue;
    const run = hash([sha, wait.traceId, wait.spanId]);
    const record = (id, s, pointer, scenario, start = s.startTimeUnixNano, end = s.endTimeUnixNano) =>
      add(
        id,
        dist([Number(BigInt(end) - BigInt(start)) / 1e6]),
        pointer,
        {
          engine: 'shared',
          platform: raw.platform,
          arch: raw.arch,
          scope: 'local-input',
          scenario,
        },
        run,
        false,
      );
    record('B3.awaitAcceptance', wait, ptr, 'input-acceptance');
    const q = children.filter((e) => e.s.name === 'task.input.queue_residence');
    if (
      q.length === 1 &&
      finished(q[0].s) &&
      BigInt(q[0].s.startTimeUnixNano) >= BigInt(wait.startTimeUnixNano) &&
      BigInt(q[0].s.endTimeUnixNano) <= BigInt(wait.endTimeUnixNano)
    ) {
      const entry = q[0];
      record('B3.queueResidence', entry.s, entry.ptr, 'input-queue');
      record('B3.beforeEnqueue', wait, entry.ptr, 'input-queue', wait.startTimeUnixNano, entry.s.startTimeUnixNano);
      record('B3.afterDequeue', wait, entry.ptr, 'input-queue', entry.s.endTimeUnixNano, wait.endTimeUnixNano);
    }
  }
}

export function projectWaitStages(raw, sha, proof, add, dist, hash) {
  queueStages(raw, sha, add, dist, hash, proof?.verifiedReply);
  if (!['pi-mcp-chain', 'codex-native-stdio', 'claude-native-stdio'].includes(proof?.scene)) return;
  const scene = proof.scene;
  const write = (id, values, pointer, scenario, engine) =>
    add(id, dist(values), pointer, { engine, scenario, scope: scene, mode: 'fixture' }, sha, false);
  projectPiClient(raw, scene, write);
  const pi = scene === 'pi-mcp-chain';
  const calls = pi ? raw.calls : raw.samples;
  if (!Array.isArray(calls)) return;
  for (const [i, c] of calls.entries()) {
    const w = c.stdio;
    if (
      !['success', 'failure'].includes(c.scenario) ||
      typeof c.callId !== 'string' ||
      calls.filter((p) => p.callId === c.callId).length !== 1 ||
      !Array.isArray(w) ||
      w.length !== 2
    )
      continue;
    const [start, end] = w;
    const matched = calls.filter(
      (p) => p.stdio?.[0]?.pid === start?.pid && p.stdio?.[0]?.rpcId === start?.rpcId,
    );
    if (!start || !end || matched.length !== 1) continue;
    if (
      start.stage !== 'received' ||
      end.stage !== 'sent' ||
      !Number.isSafeInteger(start.pid) ||
      start.pid <= 0 ||
      start.pid !== end.pid ||
      !Number.isSafeInteger(start.rpcId) ||
      start.rpcId !== end.rpcId ||
      w.some((a) => a.callId !== c.callId || a.scenario !== c.scenario) ||
      end.isError !== (c.scenario === 'failure') ||
      !time(start.childMs) ||
      !time(end.childMs) ||
      end.childMs < start.childMs
    )
      continue;
    write(
      'D1.toolService',
      [end.childMs - start.childMs],
      (pi ? '/calls/' : '/samples/') + i + '/stdio',
      'tool-server-' + c.scenario,
      pi ? 'pi' : raw.engine,
    );
  }
}
