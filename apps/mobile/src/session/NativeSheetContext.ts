import { createContext } from "react";

export const NativeSheetContext = createContext<{
  expand(): void;
  height: number;
} | null>(null);
