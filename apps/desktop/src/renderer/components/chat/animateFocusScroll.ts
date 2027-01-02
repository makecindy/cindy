export function centeredScrollOffset(root: HTMLElement, target: HTMLElement): number {
  const rect = target.getBoundingClientRect();
  const container = root.getBoundingClientRect();
  const style = getComputedStyle(target);
  const rootStyle = getComputedStyle(root);
  const px = (value: string) => Number.parseFloat(value) || 0;
  const targetCenter = (rect.top + rect.bottom + px(style.scrollMarginBottom) - px(style.scrollMarginTop)) / 2;
  const paddingTop = Math.min(Math.max(0, px(rootStyle.scrollPaddingTop)), Math.max(0, root.clientHeight - 40));
  const paddingBottom = Math.min(
    Math.max(0, px(rootStyle.scrollPaddingBottom)),
    Math.max(0, root.clientHeight - paddingTop - 40),
  );
  const viewportCenter = container.top + root.clientTop +
    paddingTop + (root.clientHeight - paddingTop - paddingBottom) / 2;
  return targetCenter - viewportCenter;
}

export function animateFocusScroll({
  root, getTarget, reconcile, onFinish,
}: {
  root: HTMLElement;
  getTarget: () => HTMLElement | null;
  reconcile: () => void;
  onFinish: () => void;
}): () => void {
  const target = getTarget();
  const initialOffset = target ? centeredScrollOffset(root, target) : 0;
  const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 0 : Math.min(800, Math.max(200, Math.sqrt(Math.abs(initialOffset)) * 8));
  let frame = 0;
  let cancelled = false;
  const start = performance.now();
  root.scrollTo({ top: root.scrollTop, behavior: 'instant' });
  const tick = (now: number) => {
    if (cancelled) return;
    const progress = duration ? Math.max(0, Math.min(1, (now - start) / duration)) : 1;
    const remaining = initialOffset * (1 - progress) ** 3;
    for (let pass = 0; pass < 3; pass++) {
      const current = getTarget();
      if (!current) break;
      const delta = centeredScrollOffset(root, current) - remaining;
      if (Math.abs(delta) <= 0.5) break;
      const before = root.scrollTop;
      root.scrollTo({ top: before + delta, behavior: 'instant' });
      reconcile();
      if (cancelled) return;
      if (Math.abs(root.scrollTop - before) <= 0.5) break;
    }
    if (progress === 1 || !getTarget()) onFinish();
    else frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return () => { cancelled = true; cancelAnimationFrame(frame); };
}
