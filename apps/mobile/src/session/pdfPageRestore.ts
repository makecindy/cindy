import { createContext } from "react";

export interface PdfPageMemory {
  restorePage(): number | undefined;
  onPageChange(page: number): void;
}

export const PdfPageMemoryContext = createContext<PdfPageMemory | null>(null);

export function shouldRestorePdfPage(
  saved: number | undefined,
  status: { page: number; pages: number },
): boolean {
  return typeof saved === "number" &&
    Number.isInteger(saved) &&
    saved > 1 &&
    saved <= status.pages &&
    status.page !== saved;
}
