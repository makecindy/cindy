/**
 * Keep platform responses out of CLI output while preserving actionable local
 * argument failures and typed Host error codes.
 */
export function formatImCliFailure(error, fallback) {
  const message = error instanceof Error ? error.message : String(error);
  const typed = message.match(/Host control request failed \(\d+\):\s*([A-Z][A-Z0-9_]+)/);
  if (typed) return typed[1];
  if (/^(Usage:|Invalid |Provide |Use an interactive |Start Cindy Host|This Host does not support|Feishu authorization expired|Discord authorization is invalid)/.test(message)) {
    return message;
  }
  return fallback;
}
