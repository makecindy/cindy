export const READER_FONT_SCALES = [0.85, 1, 1.15, 1.3, 1.5, 1.75, 2] as const;
export const READER_LINE_SPACINGS = ["compact", "standard", "relaxed", "loose"] as const;
export const READER_PALETTES = ["theme", "white", "sepia", "green", "night"] as const;

export type ReaderFontScale = (typeof READER_FONT_SCALES)[number];
export type ReaderLineSpacing = (typeof READER_LINE_SPACINGS)[number];
export type ReaderPalette = (typeof READER_PALETTES)[number];
export type ReaderFixedPalette = Exclude<ReaderPalette, "theme">;

export interface ReaderDisplay {
  fontScale: ReaderFontScale;
  lineSpacing: ReaderLineSpacing;
  palette: ReaderPalette;
}

export const DEFAULT_READER_DISPLAY: ReaderDisplay = {
  fontScale: 1,
  lineSpacing: "standard",
  palette: "theme",
};

export const READER_LINE_SPACING_FACTORS: Record<ReaderLineSpacing, number> = {
  compact: 0.88,
  standard: 1,
  relaxed: 1.15,
  loose: 1.3,
};

export const READER_PALETTE_MODES: Record<ReaderFixedPalette, "light" | "dark"> = {
  white: "light",
  sepia: "light",
  green: "light",
  night: "dark",
};

export function normalizeReaderDisplay(value: unknown): ReaderDisplay {
  const input = value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    fontScale: READER_FONT_SCALES.find((scale) => scale === input.fontScale) ?? DEFAULT_READER_DISPLAY.fontScale,
    lineSpacing:
      READER_LINE_SPACINGS.find((spacing) => spacing === input.lineSpacing) ?? DEFAULT_READER_DISPLAY.lineSpacing,
    palette: READER_PALETTES.find((palette) => palette === input.palette) ?? DEFAULT_READER_DISPLAY.palette,
  };
}

export function parseReaderDisplay(raw: string | null | undefined): ReaderDisplay {
  if (!raw) return DEFAULT_READER_DISPLAY;
  try {
    return normalizeReaderDisplay(JSON.parse(raw));
  } catch {
    return DEFAULT_READER_DISPLAY;
  }
}

export function isDefaultReaderDisplay(display: ReaderDisplay): boolean {
  return (
    display.fontScale === DEFAULT_READER_DISPLAY.fontScale &&
    display.lineSpacing === DEFAULT_READER_DISPLAY.lineSpacing &&
    display.palette === DEFAULT_READER_DISPLAY.palette
  );
}

export function stepReaderFontScale(current: ReaderFontScale, delta: 1 | -1): ReaderFontScale {
  const index = READER_FONT_SCALES.indexOf(current) + delta;
  return READER_FONT_SCALES[Math.min(READER_FONT_SCALES.length - 1, Math.max(0, index))]!;
}

export function createReaderStorageMonitor(report: (level: "warn" | "info", message: string) => void) {
  const failing = new Set<"read" | "write">();
  return {
    failed(stage: "read" | "write", error: unknown): void {
      if (failing.has(stage)) return;
      failing.add(stage);
      report("warn", `reader display ${stage} failed (${error instanceof Error ? error.name : "unknown"})`);
    },
    succeeded(stage: "read" | "write"): void {
      if (failing.delete(stage)) report("info", `reader display ${stage} recovered`);
    },
  };
}
