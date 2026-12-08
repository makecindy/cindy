import { isDiagnosticDomain } from "@cindy/maker-shared/diagnostic-errors";
import { isSyncErrorCode } from "./syncErrorCode";

export type DiagnosticEvent = {
  at: number;
  event: string;
  fields: Record<string, number | string>;
};
export const MAX_DIAGNOSTIC_EVENTS = 500;
const names = [
  "app started",
  "app active",
  "app background",
  "app inactive",
  "js stall",
  "ui thread stall",
  "js error",
  "client error",
  "recovery phase",
  "getToken failed",
  "createWebSocket failed",
  "relay connection error",
  "device-link inbound frame failed",
  "device-link reliable frame failed",
  "device-link control frame failed",
  "device-link legacy frame failed",
  "device-link online",
  "device-link disconnected",
  "device-link stopped by host",
  "discarding live socket for reconnect",
  "device-link request timeout",
  "network probe timed out",
  "auth request failed",
  "push registration failed",
  "agent-net session failed",
  "remote desktop error",
  "voice error",
  "ota update failed",
  "plugin error",
  "file transfer failed",
] as const;
const numericKeys = [
  "generation",
  "connection",
  "peer",
  "operation",
  "elapsedMs",
  "foregroundElapsedMs",
  "wallElapsedMs",
  "lifecycleElapsedMs",
  "lagMs",
  "count",
];
const phases = ["subscription", "history", "pending", "projection", "goal"];
export const JS_ERROR_KINDS = ["render", "uncaught", "unhandled_rejection"] as const;
const CLIENT_ERROR_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const CLIENT_ERROR_STAGE_RE = /^[a-z0-9_.-]{1,32}$/;
const STRUCTURED_ERROR_EVENTS = new Set<string>([
  "client error",
  "auth request failed",
  "push registration failed",
  "agent-net session failed",
  "remote desktop error",
  "voice error",
  "ota update failed",
  "plugin error",
  "file transfer failed",
]);
export const JS_ERROR_NAMES = [
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "EvalError",
  "URIError",
  "AggregateError",
  "Invariant Violation",
  "other",
] as const;
export const JS_ERROR_FRAME_KEYS = [
  "line1",
  "column1",
  "line2",
  "column2",
  "line3",
  "column3",
] as const;
const outcomes = ["applied", "superseded", "failed"];
function boundedNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1e12
  );
}

export function projectDiagnostic(
  args: readonly unknown[],
  at = Date.now(),
): DiagnosticEvent | null {
  const message = args[0];
  if (
    typeof message !== "string" ||
    message.length > 4096 ||
    !Number.isFinite(at)
  )
    return null;
  const event = names.find(
    (name) =>
      message === name ||
      message.startsWith(`${name} (`) ||
      (name === "device-link request timeout" &&
        message.startsWith(`${name} `)),
  );
  if (!event) return null;
  const fields: DiagnosticEvent["fields"] = {};
  if (event === "recovery phase" || event === "js stall" || event === "ui thread stall") {
    const data = args[1];
    if (data && typeof data === "object") {
      const record = data as Record<string, unknown>;
      for (const key of numericKeys)
        if (boundedNumber(record[key])) fields[key] = record[key];
      if (event === "recovery phase") {
        if (typeof record.phase === "string" && phases.includes(record.phase))
          fields.phase = record.phase;
        if (
          typeof record.outcome === "string" &&
          outcomes.includes(record.outcome)
        )
          fields.outcome = record.outcome;
        if (fields.outcome === "failed") {
          const code = record.errorCode;
          if (isSyncErrorCode(code)) fields.errorCode = code;
        }
      }
    }
  }
  if (STRUCTURED_ERROR_EVENTS.has(event)) {
    const data = args[1];
    if (data && typeof data === "object") {
      const record = data as Record<string, unknown>;
      if (isDiagnosticDomain(record.domain)) fields.domain = record.domain;
      if (typeof record.code === "string" && CLIENT_ERROR_CODE_RE.test(record.code))
        fields.code = record.code;
      if (typeof record.stage === "string" && CLIENT_ERROR_STAGE_RE.test(record.stage))
        fields.stage = record.stage;
      if (
        typeof record.status === "number" &&
        Number.isInteger(record.status) &&
        record.status >= 0 &&
        record.status <= 999
      ) {
        fields.status = record.status;
      }
      if (boundedNumber(record.elapsedMs)) fields.elapsedMs = record.elapsedMs;
    }
  }
  if (event === "js error") {
    const data = args[1];
    if (data && typeof data === "object") {
      const record = data as Record<string, unknown>;
      const kind = JS_ERROR_KINDS.find((value) => value === record.kind);
      if (kind) fields.kind = kind;
      const name = JS_ERROR_NAMES.find((value) => value === record.name);
      if (name) fields.name = name;
      for (const key of JS_ERROR_FRAME_KEYS)
        if (boundedNumber(record[key])) fields[key] = record[key];
    }
  }
  if (event === "device-link online" || event === "network probe timed out") {
    const match = /elapsedMs=(\d+(?:\.\d+)?)/.exec(message);
    if (match && boundedNumber(Number(match[1])))
      fields.elapsedMs = Number(match[1]);
  }
  return { at, event, fields };
}

export function restoreDiagnosticEvents(value: unknown): DiagnosticEvent[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-MAX_DIAGNOSTIC_EVENTS).flatMap((row: unknown) => {
    if (!row || typeof row !== "object") return [];
    const record = row as Record<string, unknown>;
    if (
      typeof record.at !== "number" ||
      !Number.isFinite(record.at) ||
      record.at < 0
    )
      return [];
    const projected = projectDiagnostic(
      [record.event, record.fields],
      record.at,
    );
    if (!projected) return [];
    if (
      (projected.event === "device-link online" ||
        projected.event === "network probe timed out") &&
      record.fields &&
      typeof record.fields === "object"
    ) {
      const elapsedMs = (record.fields as Record<string, unknown>).elapsedMs;
      if (boundedNumber(elapsedMs)) projected.fields.elapsedMs = elapsedMs;
    }
    return [projected];
  });
}
