import { isSyncErrorCode } from "./syncErrorCode";
import { crashEvidence, safeCrashClass, safeCrashId, safeCrashScene, safeCrashThread, safeProcessEvidence } from "./androidCrashEvidence";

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
  "js error",
  "native crash",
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
  "count",
];
const phases = ["subscription", "history", "pending", "projection", "goal"];
export const JS_ERROR_KINDS = ["render", "uncaught"] as const;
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
const nativeCrashSources = ["exit_info", "uncaught_java"];
const nativeCrashReasons = [
  "java_crash",
  "native_crash",
  "anr",
  "low_memory",
  "excessive_resource",
  "init_failure",
  "signaled",
];
const nativeMemoryBuckets = [
  "<128m",
  "128m-256m",
  "256m-512m",
  "512m-1g",
  "1g+",
];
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
  if (event === "recovery phase" || event === "js stall") {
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
  if (event === "js error") {
    const data = args[1];
    if (data && typeof data === "object") {
      const record = data as Record<string, unknown>;
      const kind = JS_ERROR_KINDS.find((value) => value === record.kind);
      if (kind) fields.kind = kind;
      const name = JS_ERROR_NAMES.find((value) => value === record.name);
      if (name) fields.name = name;
      if (record.stage === "launch") fields.stage = "launch";
      for (const key of JS_ERROR_FRAME_KEYS)
        if (boundedNumber(record[key])) fields[key] = record[key];
    }
  }
  if (event === "native crash") {
    const data = args[1];
    if (data && typeof data === "object") {
      const record = data as Record<string, unknown>;
      if (typeof record.source === "string" && nativeCrashSources.includes(record.source))
        fields.source = record.source;
      if (typeof record.reason === "string" && nativeCrashReasons.includes(record.reason))
        fields.reason = record.reason;
      if (boundedNumber(record.status)) fields.status = Math.round(record.status);
      if (record.foreground === "true" || record.foreground === "false")
        fields.foreground = record.foreground;
      else if (typeof record.foreground === "boolean")
        fields.foreground = record.foreground ? "true" : "false";
      const errorName = safeCrashClass(record.errorName);
      if (errorName) fields.errorName = errorName;
      if (typeof record.sizeBucket === "string" && nativeMemoryBuckets.includes(record.sizeBucket))
        fields.sizeBucket = record.sizeBucket;
      const thread = safeCrashThread(record.thread);
      if (thread) fields.thread = thread;
      const process = safeProcessEvidence(record);
      Object.assign(fields, process);
      const exitId = safeCrashId(record.exitId);
      if (exitId) fields.exitId = exitId;
      const scene = safeCrashScene(record.scene);
      if (scene) fields.scene = scene;
      const evidence = crashEvidence(fields.reason, record.trace, process.anr, fields.status);
      const trace = evidence.kind.startsWith("native_trace_")
        ? ["native-trace: " + evidence.kind.slice("native_trace_".length), evidence.stack].filter(Boolean).join("\n")
        : evidence.stack;
      if (trace) {
        const header = typeof record.trace === "string" && /^(?:Authorization:|\[redacted credential header\])/i.test(record.trace);
        fields.trace = header ? "[redacted credential header]\n" + trace : trace;
      }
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
