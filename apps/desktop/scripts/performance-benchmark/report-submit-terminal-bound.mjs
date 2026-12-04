import { hasBoundActivation } from './b3-activation-proof.mjs';
const unknown = (reason) => ({ reason, submitToProductTerminalMs: null, intervalMs: null });
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export function resolveBound({
  report,
  reportId,
  attempt,
  events,
  anchor,
  mainBefore,
  mainAfter,
  mainPid,
  activation,
  sessionId,
}) {
  if (
    !uuid.test(attempt) ||
    !reportId ||
    report?.reportId !== reportId ||
    report?.mode !== 'task-chain' ||
    report.partial !== false ||
    report.droppedEvents !== 0 ||
    report.otel?.droppedSpans !== 0 ||
    report.otel?.incompleteSpans !== 0 ||
    report.coverage?.otel?.status !== 'complete'
  )
    return unknown('recording');
  if (
    !Number.isSafeInteger(mainPid) ||
    mainPid <= 0 ||
    mainBefore?.pid !== mainPid ||
    mainAfter?.pid !== mainPid ||
    !Number.isFinite(mainBefore.origin) ||
    mainBefore.origin !== mainAfter.origin ||
    !Number.isFinite(mainBefore.epoch) ||
    !Number.isFinite(mainAfter.epoch) ||
    mainBefore.epoch > mainAfter.epoch
  )
    return unknown('main-incarnation');
  // Verify the recording-scoped sidecar written by the instance that processed begin/save.
  if (
    ![mainBefore, mainAfter].every(
      (s) =>
        s.schema === 'b3-main-handle-v1' && s.reportId === reportId && s.sameGeneration === true,
    ) ||
    mainBefore.phase !== 'before' ||
    mainAfter.phase !== 'after' ||
    !['rendererPid', 'webContentsId', 'windowId'].every(
      (k) =>
        Number.isSafeInteger(mainBefore[k]) && mainBefore[k] > 0 && mainBefore[k] === mainAfter[k],
    )
  )
    return unknown('main-incarnation');
  if (!hasBoundActivation({ activation, sessionId, attempt, events, anchor }))
    return unknown('activation-or-anchor');
  const spans = report.otel.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
  const roots = spans.filter((s) => s.name === 'task.turn');
  const inputs = spans.filter((s) => s.name === 'task.input.await_acceptance');
  const [root] = roots,
    [input] = inputs;
  if (
    roots.length !== 1 ||
    inputs.length !== 1 ||
    !/^[a-f0-9]{32}$/.test(anchor.traceId) ||
    !/^[a-f0-9]{16}$/.test(anchor.spanId) ||
    input.traceId !== anchor.traceId ||
    input.spanId !== anchor.spanId ||
    root.traceId !== input.traceId ||
    root.parentSpanId !== input.spanId ||
    root.links?.length ||
    input.status?.code !== 1
  )
    return unknown('exclusive-parent');
  const attr = (key) => {
    const found = root.attributes.filter((a) => a.key === key);
    return found.length === 1 ? found[0].value?.doubleValue : undefined;
  };
  if (attr('task.terminal_event_observed') !== 1 || attr('task.remote') !== 0)
    return unknown('terminal-provenance');
  const flag = attr('task.cancelled'),
    code = root.status?.code;
  const outcome =
    flag === 0 && code === 1
      ? 'success'
      : flag === 0 && code === 2
        ? 'failed'
        : flag === 1 && code === 2
          ? 'cancelled'
          : null;
  if (!outcome) return unknown('terminal-status');
  if (
    ![input.startTimeUnixNano, root.startTimeUnixNano, root.endTimeUnixNano].every(
      (n) => typeof n === 'string' && /^\d{1,20}$/.test(n),
    )
  )
    return unknown('clock');
  const A = BigInt(input.startTimeUnixNano),
    T = BigInt(root.endTimeUnixNano),
    R = BigInt(root.startTimeUnixNano);
  const epochNs = (ms) =>
    BigInt(Math.floor(ms / 1000)) * 1000000000n + BigInt(Math.floor((ms % 1000) * 1e6));
  const C = epochNs(mainBefore.epoch),
    D = epochNs(mainAfter.epoch);
  if (!(C <= A && A <= R && R <= T && T <= D)) return unknown('causal-order');
  // Both clocks endpoints originate in Main. Round outward by one microsecond.
  return {
    outcome,
    submitToProductTerminalMs: null,
    intervalMs: [Math.max(0, Number(T - A) / 1e6 - 0.001), Number(T - C) / 1e6 + 0.001],
    traceId: root.traceId,
    spanId: root.spanId,
  };
}
