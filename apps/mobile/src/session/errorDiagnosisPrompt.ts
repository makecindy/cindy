import type { TFunction } from "i18next";
import { redactSensitiveText } from "@cindy/maker-shared/error-redaction";

export interface ErrorDiagnosisSource {
  message: string;
  details: string;
  reason?: string | null;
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
