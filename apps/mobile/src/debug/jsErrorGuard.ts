import {
  JS_ERROR_NAMES,
  type JS_ERROR_KINDS,
} from "./diagnosticEvents";
import {
  recordVolatileDiagnostic,
  runWithSuppressedDiagnosticProjection,
} from "./volatileDiagnostics";
import { mobileDebugLog } from "./mobileDebugLog";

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
  const fields = {
    kind,
    ...describeJsError(error),
  };
  recordVolatileDiagnostic("js error", fields);
  runWithSuppressedDiagnosticProjection(() => {
    mobileDebugLog("error", "lifecycle", "js error", fields);
  });
}

export function createJsErrorGuard(deps: {
  now(): number;
  record(kind: JsErrorKind, error: unknown): void;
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

export interface UnhandledRejectionTarget {
  addEventListener?: (type: string, listener: (event: { reason?: unknown }) => void) => void;
  removeEventListener?: (type: string, listener: (event: { reason?: unknown }) => void) => void;
  HermesInternal?: {
    hasPromise?: () => boolean;
    enablePromiseRejectionTracker?: (options: {
      allRejections: boolean;
      onUnhandled: (id: number, error: unknown) => void;
      onHandled?: (id: number) => void;
    }) => void;
  };
}

export function installUnhandledRejectionCapture(
  target: UnhandledRejectionTarget = globalThis as UnhandledRejectionTarget,
  record: (kind: JsErrorKind, error: unknown) => void = recordJsError,
  options?: { isDev?: boolean },
): () => void {
  let active = true;
  const disposers: Array<() => void> = [];
  const isDev = options?.isDev ?? (typeof __DEV__ === "boolean" ? __DEV__ : false);

  const hermesTracker = target.HermesInternal?.enablePromiseRejectionTracker;
  const hermesReady =
    !isDev &&
    typeof hermesTracker === "function" &&
    (typeof target.HermesInternal?.hasPromise !== "function" ||
      target.HermesInternal.hasPromise() === true);
  if (hermesReady) {
    hermesTracker({
      allRejections: true,
      onUnhandled: (_id, reason) => {
        if (!active) return;
        record("unhandled_rejection", reason);
      },
    });
    disposers.push(() => {
      active = false;
    });
  }

  if (typeof target.addEventListener === "function") {
    const listener = (event: { reason?: unknown }) => {
      if (!active) return;
      record("unhandled_rejection", event?.reason);
    };
    target.addEventListener("unhandledrejection", listener);
    disposers.push(() => {
      target.removeEventListener?.("unhandledrejection", listener);
    });
  }

  return () => {
    active = false;
    for (const dispose of disposers) dispose();
  };
}
