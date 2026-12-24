import {
  JS_ERROR_NAMES,
  safeJsErrorBundleSource,
  type JS_ERROR_KINDS,
} from "./diagnosticEvents";
import { mobileDebugLog } from "./mobileDebugLog";
import { persistLaunchWindowJsCrash } from "./nativeCrashDiagnostics";
import { consumeRenderErrorBoundary } from "./renderErrorBoundary";
import { recordJsErrorDiagnostic } from "./structuredDiagnosticEvents";

export const LAUNCH_WINDOW_MS = 20_000;
const MAX_FRAMES = 3;
const FRAME_POSITION =
  /^(?:\s*at\s.*:|(?:\s*(?:(?:global|eval|module)\s+code|(?:get|set|bound|async)\s+[^\s@]+|[^\s@]*))@(?:.*:)?)(\d{1,9}):(\d{1,9})\)?\s*$/;
const MINIFIED_REACT_ERROR_RE = /\bMinified React error #([1-9]\d{0,3})\b/;
const UPDATE_UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const REASON_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\bMaximum update depth exceeded\b/i, "react_error_185"],
  [/\bToo many re-renders\b/i, "react_error_301"],
  [/\bRendered (?:more|fewer) hooks than\b|\border of Hooks\b/i, "react_hooks_mismatch"],
  [/\b(?:Maximum )?[Cc]all stack size exceeded\b/, "call_stack_exceeded"],
  [/\bInvalid time value\b|\bDate value out of bounds\b|\bTime value must be finite\b/i, "invalid_time_value"],
  [/\bInvalid array length\b/i, "invalid_array_length"],
  [/\bInvalid count value\b|\brepeat count\b/i, "invalid_repeat_count"],
  [/\bInvalid language tag\b|\bIncorrect locale information\b|\bStructurally invalid tag\b/i, "invalid_locale"],
  [/\bInvalid currency code\b/i, "invalid_currency"],
  [/\b(?:toFixed|toPrecision|toExponential)\(\) digits\b|\b(?:minimum|maximum)?[Ff]ractionDigits\b/i, "invalid_number_digits"],
  [/\bInvalid typed array length\b|\boffset is outside\b|\bout of (?:bounds|range)\b/i, "out_of_bounds"],
];

export type JsErrorKind = (typeof JS_ERROR_KINDS)[number];
type GlobalHandler = (error: unknown, isFatal?: boolean) => void;
export interface ErrorUtilsLike {
  getGlobalHandler(): GlobalHandler;
  setGlobalHandler(handler: GlobalHandler): void;
}

function safeStringProp(error: object, key: "name" | "message" | "stack"): string | undefined {
  try {
    const value = (error as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function classifyJsErrorReason(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const rawMessage = safeStringProp(error, "message");
  if (!rawMessage) return undefined;
  const message = rawMessage.slice(0, 512);
  const reactMatch = MINIFIED_REACT_ERROR_RE.exec(message);
  if (reactMatch) return `react_error_${reactMatch[1]}`;
  for (const [pattern, reason] of REASON_PATTERNS) {
    if (pattern.test(message)) return reason;
  }
  return undefined;
}

export function formatJsBundleSource(
  updates: { isEmbeddedLaunch?: unknown; updateId?: unknown } | null | undefined,
): string | undefined {
  if (!updates || typeof updates !== "object") return undefined;
  if (updates.isEmbeddedLaunch === true) return "embedded";
  if (typeof updates.updateId === "string" && UPDATE_UUID_RE.test(updates.updateId)) {
    return safeJsErrorBundleSource(`ota:${updates.updateId.replace(/-/g, "").toLowerCase()}`);
  }
  return undefined;
}

function readJsBundleSource(): string | undefined {
  try {
    const updates = require("expo-updates") as {
      isEmbeddedLaunch?: unknown;
      updateId?: unknown;
    };
    return formatJsBundleSource(updates);
  } catch {
    return undefined;
  }
}

export function describeJsError(
  error: unknown,
): Record<string, number | string> {
  const fields: Record<string, number | string> = { name: "other" };
  const component = consumeRenderErrorBoundary(error);
  if (component) fields.component = component;
  if (!error || typeof error !== "object") return fields;
  const name = safeStringProp(error, "name");
  const known = JS_ERROR_NAMES.find((value) => value === name);
  if (known) fields.name = known;
  const reason = classifyJsErrorReason(error);
  if (reason) fields.reason = reason;
  const stack = safeStringProp(error, "stack");
  if (!stack) return fields;
  let frame = 0;
  for (const line of stack.split("\n", 64)) {
    const match = FRAME_POSITION.exec(line);
    if (!match) continue;
    frame += 1;
    fields[`line${frame}`] = Number(match[1]);
    fields[`column${frame}`] = Number(match[2]);
    if (frame === MAX_FRAMES) break;
  }
  return fields;
}

export function recordJsError(
  kind: JsErrorKind,
  error: unknown,
): void {
  const fields = describeJsError(error);
  const source = readJsBundleSource();
  if (source) fields.source = source;
  if (!launchSettled()) {
    try {
      persistLaunchWindowJsCrash(kind, fields);
    } catch {
    }
  }
  mobileDebugLog("error", "lifecycle", "js error", {
    kind,
    ...fields,
  });
  recordJsErrorDiagnostic(kind, fields);
}

export function createJsErrorGuard(deps: {
  now(): number;
  record(kind: JsErrorKind, error: unknown): void;
  recordLaunchCrash?: (
    kind: JsErrorKind,
    fields: Readonly<Record<string, number | string>>,
  ) => void;
}) {
  let committedAt: number | undefined;
  const launchSettled = (): boolean =>
    committedAt !== undefined && deps.now() - committedAt >= LAUNCH_WINDOW_MS;
  return {
    noteRootCommitted(): void {
      committedAt ??= deps.now();
    },
    launchSettled,
    install(errorUtils: ErrorUtilsLike): void {
      const previous = errorUtils.getGlobalHandler();
      errorUtils.setGlobalHandler((error, isFatal) => {
        if (!isFatal || !launchSettled()) {
          if (isFatal && !launchSettled()) {
            try {
              deps.recordLaunchCrash?.("uncaught", describeJsError(error));
            } catch {
            }
          }
          previous(error, isFatal);
          return;
        }
        deps.record("uncaught", error);
        previous(error, false);
      });
    },
  };
}

const guard = createJsErrorGuard({
  now: () => performance.now(),
  record: recordJsError,
  recordLaunchCrash: persistLaunchWindowJsCrash,
});
export const noteRootCommitted = guard.noteRootCommitted;
export const launchSettled = guard.launchSettled;

let installed = false;
export function installJsErrorGuard(): void {
  if (installed || __DEV__) return;
  const errorUtils = (globalThis as { ErrorUtils?: ErrorUtilsLike }).ErrorUtils;
  if (!errorUtils) return;
  installed = true;
  guard.install(errorUtils);
}
