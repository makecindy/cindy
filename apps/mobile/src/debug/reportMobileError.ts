import type { DiagnosticDomain } from "@cindy/maker-shared/diagnostic-errors";

import {
  recordVolatileDiagnostic,
  runWithSuppressedDiagnosticProjection,
} from "./volatileDiagnostics";
import { mobileDebugLog } from "./mobileDebugLog";

export interface MobileDiagnosticErrorInput {
  domain: DiagnosticDomain;
  code: string;
  stage?: string;
  status?: number;
  elapsedMs?: number;
}

export function reportMobileDiagnosticError(input: MobileDiagnosticErrorInput): void {
  const payload = {
    domain: input.domain,
    code: input.code,
    ...(input.stage !== undefined ? { stage: input.stage } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.elapsedMs !== undefined ? { elapsedMs: input.elapsedMs } : {}),
  };
  recordVolatileDiagnostic("client error", payload);
  runWithSuppressedDiagnosticProjection(() => {
    mobileDebugLog("error", "lifecycle", "client error", payload);
  });
}
