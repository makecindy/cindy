import {
  JS_ERROR_NAMES,
  MAX_JS_ERROR_FRAMES,
  safeJsErrorBundleSource,
  type JS_ERROR_KINDS,
} from "./diagnosticEvents";
import {
  registerNativeExceptionDecorator,
  type NativeExceptionData,
  type NativeExceptionDecorator,
  type NativeExceptionStackFrame,
} from "./exceptionsManagerHook";
import { mobileDebugLog } from "./mobileDebugLog";
import { persistLaunchWindowJsCrash } from "./nativeCrashDiagnostics";
import { consumeRenderErrorBoundary } from "./renderErrorBoundary";
import { recordJsErrorDiagnostic } from "./structuredDiagnosticEvents";

export const LAUNCH_WINDOW_MS = 20_000;
const DEFAULT_FRAMES = 3;
const NESTED_UPDATE_REASON = "react_error_185";
const FRAME_POSITION =
  /^(?:\s*at\s.*:|(?:\s*(?:(?:global|eval|module)\s+code|(?:get|set|bound|async)\s+[^\s@]+|[^\s@]*))@(?:.*:)?)(\d{1,9}):(\d{1,9})\)?\s*$/;
const MINIFIED_REACT_ERROR_RE = /\bMinified React error #([1-9]\d{0,3})\b/;
const UPDATE_UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const REASON_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\bMaximum update depth exceeded\b/i, NESTED_UPDATE_REASON],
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

const RUNTIME_NOT_READY_PREFIX_RE = /^\[runtime not ready\]:\s*/;

function safeStringProp(error: object, key: "name" | "message" | "stack"): string | undefined {
  try {
    const value = (error as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

function classifyJsErrorMessage(rawMessage: string): string | undefined {
  if (!rawMessage) return undefined;
  const message = rawMessage.slice(0, 512);
  const reactMatch = MINIFIED_REACT_ERROR_RE.exec(message);
  if (reactMatch) return `react_error_${reactMatch[1]}`;
  for (const [pattern, reason] of REASON_PATTERNS) {
    if (pattern.test(message)) return reason;
  }
  return undefined;
}

export function classifyJsErrorReason(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const rawMessage = safeStringProp(error, "message");
  return rawMessage ? classifyJsErrorMessage(rawMessage) : undefined;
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

function frameLimit(reason: string | undefined): number {
  return reason === NESTED_UPDATE_REASON ? MAX_JS_ERROR_FRAMES : DEFAULT_FRAMES;
}

function extractStackFrames(
  stack: string,
  fields: Record<string, number | string>,
  limit: number,
): number {
  let frame = 0;
  for (const line of stack.split("\n", 64)) {
    const match = FRAME_POSITION.exec(line);
    if (!match) continue;
    frame += 1;
    fields[`line${frame}`] = Number(match[1]);
    fields[`column${frame}`] = Number(match[2]);
    if (frame === limit) break;
  }
  return frame;
}

function isFrameCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 999_999_999;
}

function extractStructuredFrames(
  frames: readonly unknown[],
  fields: Record<string, number | string>,
  limit: number,
): number {
  let frame = 0;
  for (let index = 0; index < frames.length && index < 64; index += 1) {
    const entry = frames[index];
    if (!entry || typeof entry !== "object") continue;
    const { lineNumber, column } = entry as NativeExceptionStackFrame;
    if (!isFrameCoordinate(lineNumber) || !isFrameCoordinate(column)) continue;
    frame += 1;
    fields[`line${frame}`] = Math.round(lineNumber);
    fields[`column${frame}`] = Math.round(column);
    if (frame === limit) break;
  }
  return frame;
}

function knownErrorNameFromMessage(rawMessage: string): string | undefined {
  const cleaned = rawMessage.replace(RUNTIME_NOT_READY_PREFIX_RE, "");
  for (const candidate of JS_ERROR_NAMES) {
    if (candidate === "other") continue;
    if (cleaned === candidate || cleaned.startsWith(`${candidate}:`)) {
      return candidate;
    }
  }
  return undefined;
}

export function describeExceptionData(
  data: unknown,
): { kind: JsErrorKind; fields: Record<string, number | string> } | null {
  if (!data || typeof data !== "object") return null;
  const row = data as NativeExceptionData;
  const fields: Record<string, number | string> = { name: "other" };
  const rawName = typeof row.name === "string" ? row.name : undefined;
  const rawMessage = typeof row.message === "string" ? row.message : undefined;
  const originalMessage = typeof row.originalMessage === "string" ? row.originalMessage : undefined;
  const known =
    JS_ERROR_NAMES.find((value) => value === rawName)
    ?? (rawMessage ? knownErrorNameFromMessage(rawMessage) : undefined);
  if (known) fields.name = known;
  const reason =
    (originalMessage ? classifyJsErrorMessage(originalMessage) : undefined)
    ?? (rawMessage ? classifyJsErrorMessage(rawMessage) : undefined);
  if (reason) fields.reason = reason;
  const extraData = row.extraData && typeof row.extraData === "object"
    ? (row.extraData as { rawStack?: unknown })
    : undefined;
  const rawStack = typeof extraData?.rawStack === "string" ? extraData.rawStack : undefined;
  const parsedRawFrames = rawStack ? extractStackFrames(rawStack, fields, frameLimit(reason)) : 0;
  if (parsedRawFrames === 0 && Array.isArray(row.stack)) {
    extractStructuredFrames(row.stack, fields, frameLimit(reason));
  }
  const hasComponentStack =
    typeof row.componentStack === "string" && row.componentStack.trim().length > 0;
  const kind: JsErrorKind = row.isComponentError === true || hasComponentStack
    ? "render"
    : "uncaught";
  return { kind, fields };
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
  extractStackFrames(stack, fields, frameLimit(reason));
  return fields;
}

export function recordLaunchJsError(
  kind: JsErrorKind,
  error: unknown,
): void {
  try {
    const fields = describeJsError(error);
    const source = readJsBundleSource();
    if (source) fields.source = source;
    fields.stage = launchSettled() ? "runtime" : "launch";
    persistLaunchWindowJsCrash(kind, fields);
  } catch {
  }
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
      persistLaunchWindowJsCrash(kind, { ...fields, stage: "launch" });
    } catch {
    }
  }
  mobileDebugLog("error", "lifecycle", "js error", {
    kind,
    ...fields,
  });
  recordJsErrorDiagnostic(kind, fields);
}

export interface NativeExceptionHooks {
  registerExceptionDecorator?: (decorator: NativeExceptionDecorator) => boolean;
  registerExceptionListener?: (listener: (data: NativeExceptionData) => void) => void;
}

export function createJsErrorGuard(deps: {
  now(): number;
  record(kind: JsErrorKind, error: unknown): void;
  recordLaunchCrash?: (
    kind: JsErrorKind,
    fields: Readonly<Record<string, number | string>>,
  ) => void;
  readBundleSource?: () => string | undefined;
}) {
  let committedAt: number | undefined;
  const launchSettled = (): boolean =>
    committedAt !== undefined && deps.now() - committedAt >= LAUNCH_WINDOW_MS;
  const withFatalContext = (
    fields: Record<string, number | string>,
    stage: "launch" | "runtime",
  ): Record<string, number | string> => {
    const next: Record<string, number | string> = { ...fields, stage };
    try {
      const source = deps.readBundleSource?.();
      if (source) next.source = source;
    } catch {
    }
    return next;
  };
  const recordNativeFatalException = (data: NativeExceptionData): void => {
    if (!data || typeof data !== "object" || data.isFatal !== true) return;
    try {
      const described = describeExceptionData(data);
      if (!described) return;
      deps.recordLaunchCrash?.(
        described.kind,
        withFatalContext(described.fields, launchSettled() ? "runtime" : "launch"),
      );
    } catch {
    }
  };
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
              deps.recordLaunchCrash?.(
                "uncaught",
                withFatalContext(describeJsError(error), "launch"),
              );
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
    installNativeHooks(hooks: NativeExceptionHooks): void {
      if (typeof hooks.registerExceptionDecorator === "function") {
        try {
          hooks.registerExceptionDecorator((data) => {
            recordNativeFatalException(data);
            return data;
          });
        } catch {
        }
      }
      if (typeof hooks.registerExceptionListener === "function") {
        try {
          hooks.registerExceptionListener((data) => {
            recordNativeFatalException(data);
          });
        } catch {
        }
      }
    },
  };
}

const guard = createJsErrorGuard({
  now: () => performance.now(),
  record: recordJsError,
  recordLaunchCrash: persistLaunchWindowJsCrash,
  readBundleSource: readJsBundleSource,
});
export const noteRootCommitted = guard.noteRootCommitted;
export const launchSettled = guard.launchSettled;

let installed = false;
export function installJsErrorGuard(): void {
  if (installed || __DEV__) return;
  const runtimeGlobal = globalThis as {
    ErrorUtils?: ErrorUtilsLike;
    RN$registerExceptionListener?: (listener: (data: NativeExceptionData) => void) => void;
  };
  installed = true;
  if (runtimeGlobal.ErrorUtils) {
    guard.install(runtimeGlobal.ErrorUtils);
  }
  guard.installNativeHooks({
    registerExceptionDecorator: registerNativeExceptionDecorator,
    registerExceptionListener:
      typeof runtimeGlobal.RN$registerExceptionListener === "function"
        ? runtimeGlobal.RN$registerExceptionListener
        : undefined,
  });
}
