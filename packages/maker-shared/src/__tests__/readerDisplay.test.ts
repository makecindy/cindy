import { describe, expect, it } from "vitest";
import {
  DEFAULT_READER_DISPLAY,
  isDefaultReaderDisplay,
  normalizeReaderDisplay,
  parseReaderDisplay,
  stepReaderFontScale,
} from "../readerDisplay.js";

describe("reader display options", () => {
  it("round-trips a saved choice", () => {
    const saved = { fontScale: 1.5, lineSpacing: "relaxed", palette: "sepia" } as const;
    expect(parseReaderDisplay(JSON.stringify(saved))).toEqual(saved);
    expect(isDefaultReaderDisplay(saved)).toBe(false);
  });

  it("falls back per field when a stored value is unknown", () => {
    expect(normalizeReaderDisplay({ fontScale: 9, lineSpacing: "loose", palette: "neon" })).toEqual({
      fontScale: 1,
      lineSpacing: "loose",
      palette: "theme",
    });
  });

  it.each([null, "", "{", "[]", "3"])("uses defaults for unreadable storage %j", (raw) => {
    expect(parseReaderDisplay(raw)).toEqual(DEFAULT_READER_DISPLAY);
    expect(isDefaultReaderDisplay(parseReaderDisplay(raw))).toBe(true);
  });

  it("stops at the smallest and largest sizes", () => {
    expect(stepReaderFontScale(1, 1)).toBe(1.15);
    expect(stepReaderFontScale(1, -1)).toBe(0.85);
    expect(stepReaderFontScale(0.85, -1)).toBe(0.85);
    expect(stepReaderFontScale(2, 1)).toBe(2);
  });
});
