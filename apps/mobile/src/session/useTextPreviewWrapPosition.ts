import type { LegendListRef } from "@legendapp/list/react-native";
import { useState } from "react";
import { Platform } from "react-native";

type WrapPosition = {
  lines: readonly string[];
  initialLine?: number | null;
  target: number | { index: number; viewPosition: number };
};

export function useTextPreviewWrapPosition(lines: readonly string[], initialLine?: number | null) {
  const [position, setPosition] = useState<WrapPosition>();
  const remember = (list: LegendListRef | null, hit: number | undefined) => {
    if (Platform.OS !== "android" || !list) return;
    const { data, start, end } = list.getState();
    if (data !== lines || !Number.isInteger(start) || start < 0 || start >= lines.length) return;
    const target = hit !== undefined && hit >= start && hit <= end
      ? { index: hit, viewPosition: 0.3 }
      : start;
    setPosition({ lines, initialLine, target });
  };
  return {
    remember,
    initialScrollIndex: position?.lines === lines && position.initialLine === initialLine
      ? position.target
      : undefined,
  };
}
