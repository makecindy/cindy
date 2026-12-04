/** Electron's native process can predate Node's monotonic uptime clock. */
export function readStartupClockAnchor(
  readCreated: () => number | null | undefined = () => process.getCreationTime?.(),
  wallNow = Date.now,
  uptimeNow = () => process.uptime() * 1000,
) {
  let created: number | null | undefined;
  try { created = readCreated(); } catch { created = null; }
  // Read again if the thread was descheduled between the two clock reads.
  for (let attempt = 1; ; attempt++) {
    const wallMs = wallNow();
    const uptimeMs = Math.round(uptimeNow());
    const afterMs = wallNow();
    if (afterMs - wallMs > 2 && attempt < 3) continue;
    const createdMs = typeof created === 'number' && Number.isFinite(created) && created > 0
      && created <= wallMs && wallMs - created + 2 >= uptimeMs
      && afterMs >= wallMs && afterMs - wallMs <= 2 ? Math.round(created) : null;
    return { createdMs, wallMs, uptimeMs };
  }
}

export function startupElapsedMs(anchor: ReturnType<typeof readStartupClockAnchor>, uptimeMs: number) {
  const offset = anchor.createdMs === null ? 0 : anchor.wallMs - anchor.createdMs - anchor.uptimeMs;
  return Math.round(uptimeMs + offset);
}
