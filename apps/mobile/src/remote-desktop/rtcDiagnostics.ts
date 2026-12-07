/** The native bridge is not a license to persist arbitrary fields or remote text. */
export const RTC_DIAGNOSTIC_REVISION = "ice-diag-20260919-2";
const stages = new Set([
  "config-requested",
  "config-deadline",
  "config-received",
  "config-late-ignored",
  "config-applied",
  "answer-applied",
  "offer-sent",
  "exchange-error",
  "exchange-sent",
  "exchange-applied",
  "candidate-kind",
  "failed",
  "selected-pair",
  "gathering",
  "connection",
  "ice-state",
  "first-frame",
  "ice-error",
]);
const kinds = ["host", "srflx", "prflx", "relay", "unknown"];
const counts = [
  "serverCount",
  "turnUrlCount",
  "localAck",
  "remoteAfter",
  "exchangeId",
  "batchCount",
  "local_link_local",
  "local_capped",
  ...["local", "remote"].flatMap((side) =>
    kinds.map((kind) => `${side}_${kind}`),
  ),
];
const networkTypes = [
  "ethernet",
  "wifi",
  "cellular",
  "vpn",
  "bluetooth",
  "unknown",
];
const protocols = ["udp", "tcp", "tls"];

export function rtcDiagnosticSummary(message: Record<string, unknown>) {
  if (typeof message.stage !== "string" || !stages.has(message.stage))
    return null;
  const result: Record<string, string | number | boolean> = {
    revision: RTC_DIAGNOSTIC_REVISION,
    stage: message.stage,
  };
  if (typeof message.trickleEnabled === "boolean")
    result.trickleEnabled = message.trickleEnabled;
  if (
    typeof message.attemptId === "string" &&
    /^[a-z\d-]{1,80}$/i.test(message.attemptId)
  )
    result.attempt = message.attemptId.slice(0, 8);
  for (const key of [...counts, "elapsedMs", "stateCode", "errorCode"]) {
    const value = message[key];
    if (
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 0 &&
      value <= 86_400_000
    )
      result[key] = value;
  }
  for (const key of ["localKind", "remoteKind"]) {
    if (typeof message[key] === "string" && kinds.includes(message[key]))
      result[key] = message[key];
  }
  if (message.source === "bridge" || message.source === "native-deadline")
    result.source = message.source;
  if (message.transportPolicy === "all" || message.transportPolicy === "relay")
    result.transportPolicy = message.transportPolicy;
  if (
    typeof message.localNetwork === "string" &&
    networkTypes.includes(message.localNetwork)
  )
    result.localNetwork = message.localNetwork;
  for (const key of ["protocol", "relayProtocol"]) {
    if (typeof message[key] === "string" && protocols.includes(message[key]))
      result[key] = message[key];
  }
  if (
    typeof message.serverKind === "string" &&
    ["stun", "turn", "turns"].includes(message.serverKind)
  )
    result.serverKind = message.serverKind;
  if (
    typeof message.transportKind === "string" &&
    ["udp", "tcp", "tls"].includes(message.transportKind)
  )
    result.transportKind = message.transportKind;
  if (typeof message.reason === "string")
    result.reason = [
      "answer",
      "offer",
      "setup",
      "host",
      "transport",
      "disconnected",
      "candidates",
      "candidate-limit",
      "connect-timeout",
      "answer-timeout",
    ].includes(message.reason)
      ? message.reason
      : "other";
  return result;
}

const ICE_ERROR_THROTTLE_MS = 5_000;
const ICE_ERROR_MAX_TRACKED = 32;

/**
 * Deduplicates bursts of identical WebRTC `ice-error` diagnostics (e.g. cellular UDP STUN failures
 * firing dozens of callbacks per candidate pair) while preserving the first error immediately,
 * distinct error/server/transport combinations, and periodic summaries if errors persist.
 */
export function createRtcDiagnosticThrottle(
  options: { now?: () => number; windowMs?: number } = {},
) {
  const now = options.now ?? Date.now;
  const windowMs = options.windowMs ?? ICE_ERROR_THROTTLE_MS;
  const seen = new Map<string, { lastLoggedAt: number; suppressed: number }>();
  let lastAttempt: string | undefined;

  return (
    summary: Record<string, string | number | boolean> | null,
  ): Record<string, string | number | boolean> | null => {
    if (!summary) return null;
    if (summary.stage !== "ice-error") return summary;
    const attempt = typeof summary.attempt === "string" ? summary.attempt : undefined;
    if (attempt !== lastAttempt) {
      seen.clear();
      lastAttempt = attempt;
    }
    const key = `${attempt ?? ""}:${summary.errorCode ?? ""}:${summary.serverKind ?? ""}:${summary.transportKind ?? ""}`;
    const currentNow = now();
    const existing = seen.get(key);
    if (!existing) {
      if (seen.size >= ICE_ERROR_MAX_TRACKED) {
        const oldest = seen.keys().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      seen.set(key, { lastLoggedAt: currentNow, suppressed: 0 });
      return summary;
    }
    if (currentNow - existing.lastLoggedAt < windowMs) {
      existing.suppressed += 1;
      return null;
    }
    const suppressed = existing.suppressed;
    existing.lastLoggedAt = currentNow;
    existing.suppressed = 0;
    return suppressed > 0 ? { ...summary, suppressed } : summary;
  };
}
