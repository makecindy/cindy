// Main broadcast <= Renderer ingress <= Main ingress receipt. Translate the
// renderer-local elapsed interval to a bracket, then cap it at Main receipt.
export function finalLayoutBounds(children, terminal) {
  if (terminal !== 'success') return null;
  const matches = (name) => children.filter((s) => s.name === 'agent.ui.final_' + name);
  if (matches('ambiguous').length) return null;
  const marks = {};
  for (const key of [
    'broadcast',
    'ingress_receipt',
    'settled_row',
    'product_terminal',
    'layout_receipt',
  ]) {
    const found = matches(key);
    if (
      found.length !== 1 ||
      found[0].status?.code !== 1 ||
      !/^\d+$/.test(found[0].startTimeUnixNano)
    )
      return null;
    marks[key] = BigInt(found[0].startTimeUnixNano);
  }
  const lagValue = matches('layout_receipt')[0].attributes?.find(
    (a) => a.key === 'agent.ui.renderer_lag_ms',
  )?.value;
  const lag = Number(lagValue?.doubleValue ?? lagValue?.intValue ?? NaN);
  if (
    !Number.isFinite(lag) ||
    lag < 0 ||
    lag > 120000 ||
    marks.broadcast > marks.ingress_receipt ||
    marks.ingress_receipt > marks.layout_receipt
  )
    return null;
  const ms = (end, start) => Number(end - start) / 1e6;
  // Allow 1 ms for elapsed-time quantization in the supported local Chromium
  // renderer. No wall-clock offset is used to decide the causal interval.
  const precisionMs = 1;
  const lowerMs = ms(marks.broadcast, marks.product_terminal) + Math.max(0, lag - precisionMs);
  const upperMs = Math.min(
    ms(marks.ingress_receipt, marks.product_terminal) + lag + precisionMs,
    ms(marks.layout_receipt, marks.product_terminal),
  );
  if (lowerMs < 0 || upperMs < lowerMs || upperMs > 120000) return null;
  const stamps = matches('layout_epoch');
  const estimate =
    stamps.length === 1 && /^\d+$/.test(stamps[0].startTimeUnixNano)
      ? ms(BigInt(stamps[0].startTimeUnixNano), marks.product_terminal)
      : null;
  return {
    lowerMs,
    upperMs,
    epochEstimateMs:
      estimate !== null && estimate >= lowerMs && estimate <= upperMs ? estimate : null,
  };
}
