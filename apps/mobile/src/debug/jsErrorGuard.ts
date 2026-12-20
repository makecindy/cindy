import {
  JS_ERROR_NAMES,
  type JS_ERROR_KINDS,
} from "./diagnosticEvents";
import { mobileDebugLog } from "./mobileDebugLog";
import { persistLaunchWindowJsCrash } from "./nativeCrashDiagnostics";
import { recordJsErrorDiagnostic } from "./structuredDiagnosticEvents";

export const LAUNCH_WINDOW_MS = 20_000;
const MAX_FRAMES = 3;
const FRAME_POSITION = /(?:^\s*at\s|@).*:(\d{1,9}):(\d{1,9})\)?\s*$/;

export type JsErrorKind = (typeof JS_ERROR_KINDS)[number];
type GlobalHandler = (error: unknown, isFatal?: boolean) => void;
export interface ErrorUtilsLike {
  getGlobalHandler(): GlobalHandler;
  setGlobalHandler(handler: GlobalHandler): void;
}

export function describeJsError(
  error: unknown,
): Record<string, number | string> {
  const fields: Record<string, number | string> = { name: "other" };
  if (!error || typeof error !== "object") return fields;
  const { name, stack } = error as { name?: unknown; stack?: unknown };
  const known = JS_ERROR_NAMES.find((value) => value === name);
  if (known) fields.name = known;
  if (typeof stack !== "string") return fields;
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

export function recordJsError(kind: JsErrorKind, error: unknown): void {
  const fields = describeJsError(error);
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
