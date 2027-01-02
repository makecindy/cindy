import type { TFunction } from "i18next";
import type { InputProjection } from "./types";
import { redactSensitiveText } from "@cindy/maker-shared/error-redaction";

export interface ErrorDiagnosisSource {
  message: string;
  details: string;
  reason?: string | null;
}

export interface MobileTerminalError {
  clientId: string | null;
  message: string;
  errorInstanceId?: string;
  errorDetails?: string;
}

export function matchMobileTerminalError(
  projection: Pick<InputProjection, "error" | "errorInstanceId" | "errorPersistId">,
  terminal: MobileTerminalError | null | undefined,
) {
  if (!terminal || terminal.message !== projection.error) return null;
  if (projection.errorPersistId && terminal.clientId && projection.errorPersistId !== terminal.clientId) return null;
  if (projection.errorInstanceId && terminal.errorInstanceId) {
    return projection.errorInstanceId === terminal.errorInstanceId ? terminal : null;
  }
  if (projection.errorInstanceId && !projection.errorPersistId) return null;
  return terminal.clientId ? terminal : null;
}

export function readProviderErrorDetails(sdkError: unknown): string | undefined {
  if (typeof sdkError !== "string" || !/^\s*400\s+\{/.test(sdkError)) return undefined;
  return redactSensitiveText(sdkError);
}

export function buildErrorDiagnosisPrompt(
  t: TFunction,
  sessionUrl: string,
  source: ErrorDiagnosisSource,
): string {
  const details = redactSensitiveText(source.details).trim();
  return t("session.tail.diagnosePrompt", {
    sessionUrl,
    message: redactSensitiveText(source.message).trim(),
    details: source.reason
      ? `${details}\nreason: ${redactSensitiveText(source.reason).trim()}`
      : details,
  });
}
