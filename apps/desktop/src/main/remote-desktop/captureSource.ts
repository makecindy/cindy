export function desktopDisplayList(
  displays: readonly { id: number; label?: string; size: { width: number; height: number } }[],
  primaryId: number | undefined,
) {
  const ordered = [...displays];
  const index = ordered.findIndex(display => display.id === primaryId);
  if (index > 0) ordered.unshift(...ordered.splice(index, 1));
  return ordered.map((display, i) => ({
    id: String(display.id),
    name: display.label?.trim() || `Display ${i + 1}`,
    width: display.size.width,
    height: display.size.height,
  }));
}

export async function enumerateDesktopSources<T>(
  enumerate: () => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      enumerate(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DESKTOP_VIDEO_TIMEOUT')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function desktopCaptureSource<T extends { display_id: string }>(
  sources: readonly T[],
  displayId: string,
  displays: readonly { id: number }[],
): T | null {
  if (!displays.some(display => String(display.id) === displayId))
    throw new Error('DESKTOP_DISPLAY_MISSING');
  return sources.find(source => source.display_id === displayId) ?? null;
}
