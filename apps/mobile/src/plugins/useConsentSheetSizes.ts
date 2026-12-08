import { useReducer, useRef } from "react";
import { emptyConsentSheetSizes, type ConsentSheetSizes } from "./pluginConsentPresentation";

type SizeKey = "identity" | "heading" | "actions";
export function useConsentSheetSizes(layoutKey: string | null) {
  const sizes = useRef<ConsentSheetSizes>(emptyConsentSheetSizes(layoutKey));
  if (sizes.current.for !== layoutKey) sizes.current = emptyConsentSheetSizes(layoutKey);
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const owned = () => sizes.current.for === layoutKey;
  return {
    sizes: sizes.current,
    report: (key: SizeKey, height: number) => {
      const value = Math.ceil(height);
      if (!owned() || sizes.current[key] === value) return;
      sizes.current = { ...sizes.current, [key]: value };
      rerender();
    },
    reportLine: (index: number, height: number) => {
      const value = Math.ceil(height);
      if (!owned() || sizes.current.lines[index] === value) return;
      sizes.current = { ...sizes.current, lines: Object.assign([...sizes.current.lines], { [index]: value }) };
      rerender();
    },
  };
}
