import { describe, expect, it, vi } from "vitest";
import {
  LAUNCH_WINDOW_MS,
  classifyJsErrorReason,
  createJsErrorGuard,
  describeExceptionData,
  describeJsError,
  formatJsBundleSource,
  type ErrorUtilsLike,
} from "./jsErrorGuard";
import type {
  NativeExceptionData,
  NativeExceptionDecorator,
} from "./exceptionsManagerHook";
import {
  consumeRenderErrorBoundary,
  tagRenderErrorBoundary,
} from "./renderErrorBoundary";

function setup(
  recordLaunchCrash = vi.fn(),
  readBundleSource: () => string | undefined = () => "ota:9a73f4be6e2a44a8a749e812c96a6770",
) {
  let clock = 1_000;
  const previous = vi.fn();
  const record = vi.fn();
  let handler: (error: unknown, isFatal?: boolean) => void = previous;
  const errorUtils: ErrorUtilsLike = {
    getGlobalHandler: () => handler,
    setGlobalHandler: (next) => {
      handler = next;
    },
  };
  let decorator: NativeExceptionDecorator | undefined;
  let listener: ((data: NativeExceptionData) => void) | undefined;
  const guard = createJsErrorGuard({
    now: () => clock,
    record,
    recordLaunchCrash,
    readBundleSource,
  });
  guard.install(errorUtils);
  guard.installNativeHooks({
    registerExceptionDecorator: (fn) => {
      decorator = fn;
      return true;
    },
    registerExceptionListener: (fn) => {
      listener = fn;
    },
  });
  return {
    guard,
    previous,
    record,
    recordLaunchCrash,
    report: (error: unknown, isFatal?: boolean) => handler(error, isFatal),
    decorateException: (data: NativeExceptionData) => decorator!(data),
    emitCppException: (data: NativeExceptionData) => listener!(data),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("JS error guard launch window", () => {
  it("keeps fatal errors fatal until the root has been committed for the whole window", () => {
    const { guard, previous, record, report, advance } = setup();
    const error = new TypeError("boom");
    advance(60_000);
    report(error, true);
    guard.noteRootCommitted();
    advance(LAUNCH_WINDOW_MS - 1);
    report(error, true);
    expect(previous.mock.calls).toEqual([
      [error, true],
      [error, true],
    ]);
    expect(guard.launchSettled()).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });

  it("downgrades and records a fatal error once the launch has settled", () => {
    const { guard, previous, record, report, advance } = setup();
    guard.noteRootCommitted();
    advance(LAUNCH_WINDOW_MS);
    guard.noteRootCommitted();
    const error = new TypeError("boom");
    report(error, true);
    expect(previous).toHaveBeenCalledExactlyOnceWith(error, false);
    expect(record).toHaveBeenCalledExactlyOnceWith("uncaught", error);
  });

  it("passes non-fatal reports through untouched", () => {
    const { guard, previous, record, recordLaunchCrash, report, advance } = setup();
    guard.noteRootCommitted();
    advance(LAUNCH_WINDOW_MS);
    const error = new Error("soft");
    report(error, false);
    expect(previous).toHaveBeenCalledExactlyOnceWith(error, false);
    expect(record).not.toHaveBeenCalled();
    expect(recordLaunchCrash).not.toHaveBeenCalled();
  });

  it("persists a launch-window fatal crash before rethrowing to previous handler", () => {
    const order: string[] = [];
    const recordLaunchCrash = vi.fn(() => {
      order.push("persist");
    });
    const { previous, record, report } = setup(recordLaunchCrash);
    previous.mockImplementation(() => {
      order.push("previous");
    });
    const error = new RangeError("startup failure");
    error.stack = "RangeError: startup failure\n    at boot (index.android.bundle:1:77)";
    report(error, true);
    expect(order).toEqual(["persist", "previous"]);
    expect(recordLaunchCrash).toHaveBeenCalledExactlyOnceWith("uncaught", {
      name: "RangeError",
      line1: 1,
      column1: 77,
      stage: "launch",
      source: "ota:9a73f4be6e2a44a8a749e812c96a6770",
    });
    expect(previous).toHaveBeenCalledExactlyOnceWith(error, true);
    expect(record).not.toHaveBeenCalled();
  });

  it("still propagates a launch-window fatal crash when launch persistence throws", () => {
    const { previous, report } = setup(
      vi.fn(() => {
        throw new Error("disk full");
      }),
    );
    const error = new TypeError("startup crash");
    report(error, true);
    expect(previous).toHaveBeenCalledExactlyOnceWith(error, true);
  });

  it("captures fatal ExceptionsManager render crashes that bypass ErrorUtils and distinguishes launch vs runtime stage", () => {
    const { guard, recordLaunchCrash, decorateException, advance } = setup();
    const launchData: NativeExceptionData = {
      name: "Error",
      message: "Error: Minified React error #310; visit https://react.dev/errors/310\n\nThis error is located at:\n    in RootLayout",
      originalMessage: "Minified React error #310; visit https://react.dev/errors/310",
      componentStack: "\n    in RootLayout",
      isFatal: true,
      stack: [{ file: "/data/user/0/app/index.android.bundle", methodName: "render", lineNumber: 1, column: 2048 }],
      extraData: {
        rawStack: "Error: Minified React error #310\n    at render (address at index.android.bundle:1:2048)\n    at mount (address at index.android.bundle:1:4096)",
      },
    };
    expect(decorateException(launchData)).toBe(launchData);
    expect(recordLaunchCrash).toHaveBeenCalledExactlyOnceWith("render", {
      name: "Error",
      reason: "react_error_310",
      line1: 1,
      column1: 2048,
      line2: 1,
      column2: 4096,
      stage: "launch",
      source: "ota:9a73f4be6e2a44a8a749e812c96a6770",
    });

    const softData: NativeExceptionData = { ...launchData, isFatal: false };
    expect(decorateException(softData)).toBe(softData);
    expect(recordLaunchCrash).toHaveBeenCalledTimes(1);

    guard.noteRootCommitted();
    advance(LAUNCH_WINDOW_MS);
    const runtimeData: NativeExceptionData = {
      name: "RangeError",
      message: "RangeError: Invalid time value",
      originalMessage: "Invalid time value",
      componentStack: "\n    in AuthProvider",
      isFatal: true,
      stack: [{ file: "private/path.js", methodName: "format", lineNumber: 42, column: 19 }],
      extraData: {},
    };
    expect(decorateException(runtimeData)).toBe(runtimeData);
    expect(recordLaunchCrash).toHaveBeenLastCalledWith("render", {
      name: "RangeError",
      reason: "invalid_time_value",
      line1: 42,
      column1: 19,
      stage: "runtime",
      source: "ota:9a73f4be6e2a44a8a749e812c96a6770",
    });
  });

  it("captures fatal C++ JsErrorHandler exceptions via RN$registerExceptionListener before runtime ready", () => {
    const { recordLaunchCrash, emitCppException } = setup();
    emitCppException({
      name: null,
      message: "[runtime not ready]: TypeError: Cannot read property 'secret' of undefined",
      originalMessage: "Cannot read property 'secret' of undefined",
      componentStack: null,
      isComponentError: false,
      isFatal: true,
      stack: [
        { file: "index.android.bundle", methodName: "boot", lineNumber: 1, column: 999 },
        { file: "native", methodName: "apply", lineNumber: null, column: null },
        { file: "index.android.bundle", methodName: "init", lineNumber: 1, column: 555 },
      ],
      extraData: {},
    });
    expect(recordLaunchCrash).toHaveBeenCalledExactlyOnceWith("uncaught", {
      name: "TypeError",
      line1: 1,
      column1: 999,
      line2: 1,
      column2: 555,
      stage: "launch",
      source: "ota:9a73f4be6e2a44a8a749e812c96a6770",
    });
    expect(JSON.stringify(recordLaunchCrash.mock.calls)).not.toContain("secret");
  });

  it("still returns ExceptionData untouched if native crash persistence throws", () => {
    const { decorateException } = setup(
      vi.fn(() => {
        throw new Error("disk full");
      }),
    );
    const data: NativeExceptionData = {
      name: "TypeError",
      message: "TypeError: boom",
      isFatal: true,
    };
    expect(decorateException(data)).toBe(data);
    expect(describeExceptionData(null)).toBeNull();
  });
});

describe("describeJsError", () => {
  it("projects a Hermes stack to the class name and top frame positions only", () => {
    const error = new TypeError("Cannot read property 'title' of private text");
    error.stack = [
      "TypeError: Cannot read property 'title' of private text at 9:9",
      "    at renderRow (address at index.android.bundle:1:2345678)",
      "    at apply (native)",
      "    at anonymous (/data/user/0/app/files/.expo-internal/bundle:1:4567)",
      "    at flush (address at index.android.bundle:1:89)",
      "    at tick (address at index.android.bundle:1:90)",
    ].join("\n");
    expect(describeJsError(error)).toEqual({
      name: "TypeError",
      line1: 1,
      column1: 2345678,
      line2: 1,
      column2: 4567,
      line3: 1,
      column3: 89,
    });
  });

  it.each([
    ["an unknown error class", Object.assign(new Error("x"), { name: "PrivateError", stack: "" })],
    ["a thrown string", "private text"],
    ["null", null],
  ])("records %s as other without positions", (_label, thrown) => {
    expect(describeJsError(thrown)).toEqual({ name: "other" });
  });

  it("parses Hermes/JSC @line:col frames, consumes tagged boundary, and ignores email addresses in error messages", () => {
    const error = new RangeError("Invalid time value for user@example.com:9:9");
    error.stack = [
      "RangeError: Invalid time value for user@example.com:9:9",
      "p@1:132161",
      "get foo@index.ios.bundle:13494:97",
      "global code@main.jsbundle:1:10",
    ].join("\n");
    tagRenderErrorBoundary(error, "session-messages");
    tagRenderErrorBoundary(error, "session-root");
    expect(describeJsError(error)).toEqual({
      name: "RangeError",
      component: "session-messages",
      reason: "invalid_time_value",
      line1: 1,
      column1: 132161,
      line2: 13494,
      column2: 97,
      line3: 1,
      column3: 10,
    });
    expect(consumeRenderErrorBoundary(error)).toBeUndefined();
  });

  it("keeps the callers behind a nested update loop as positions only", () => {
    const error = new Error("Minified React error #185; visit https://react.dev/errors/185");
    error.stack = [
      "Error: Minified React error #185",
      ...Array.from({ length: 20 }, (_, index) => `    at privateName${index} (address at main.jsbundle:${1000 + index}:${10 + index})`),
    ].join("\n");
    tagRenderErrorBoundary(error, "group-latest");
    const fields = describeJsError(error);
    expect(fields).toMatchObject({ component: "group-latest", reason: "react_error_185", line1: 1000, line4: 1003, line16: 1015, column16: 25 });
    expect(fields).not.toHaveProperty("line17");
    expect(JSON.stringify(fields)).not.toContain("privateName");
    const structured = describeExceptionData({
      message: "Maximum update depth exceeded.",
      stack: Array.from({ length: 20 }, (_, index) => ({ methodName: "privateName", lineNumber: 1000 + index, column: 10 + index })),
    });
    expect(structured?.fields).toMatchObject({ line16: 1015, column16: 25 });
    expect(structured?.fields).not.toHaveProperty("line17");
  });

  it("classifies React minified error codes and RangeError sub-kinds without copying free text", () => {
    expect(classifyJsErrorReason(new Error("Minified React error #310; visit https://react.dev/errors/310?args[]=secret"))).toBe("react_error_310");
    expect(classifyJsErrorReason(new Error("Maximum update depth exceeded."))).toBe("react_error_185");
    expect(classifyJsErrorReason(new Error("Too many re-renders. React limits the number of renders."))).toBe("react_error_301");
    expect(classifyJsErrorReason(new Error("Rendered more hooks than during the previous render."))).toBe("react_hooks_mismatch");
    expect(classifyJsErrorReason(new RangeError("Maximum call stack size exceeded"))).toBe("call_stack_exceeded");
    expect(classifyJsErrorReason(new RangeError("Invalid array length"))).toBe("invalid_array_length");
    expect(classifyJsErrorReason(new RangeError("Invalid count value: -1"))).toBe("invalid_repeat_count");
    expect(classifyJsErrorReason(new RangeError("Invalid language tag: bad_locale"))).toBe("invalid_locale");
    expect(classifyJsErrorReason(new RangeError("Invalid currency code: XYZ"))).toBe("invalid_currency");
    expect(classifyJsErrorReason(new RangeError("toFixed() digits argument must be between 0 and 100"))).toBe("invalid_number_digits");
    expect(classifyJsErrorReason(new RangeError("Invalid typed array length: -4"))).toBe("out_of_bounds");
    expect(classifyJsErrorReason(new Error("private user prompt text"))).toBeUndefined();
    const hostile = {
      get name() {
        throw new Error("boom");
      },
      get message() {
        throw new Error("boom");
      },
      get stack() {
        throw new Error("boom");
      },
    };
    expect(describeJsError(hostile)).toEqual({ name: "other" });
  });

  it("tags primitive throws safely with TTL and length bounds and formats safe bundle sources", () => {
    tagRenderErrorBoundary("private thrown string", "session-composer", 1_000);
    tagRenderErrorBoundary("private thrown string", "session-root", 1_001);
    expect(consumeRenderErrorBoundary("private thrown string", 10_000)).toBeUndefined();
    tagRenderErrorBoundary("x".repeat(300), "session-composer", 1_000);
    expect(consumeRenderErrorBoundary("x".repeat(300), 1_001)).toBeUndefined();
    tagRenderErrorBoundary("private thrown string", "session-composer");
    tagRenderErrorBoundary("private thrown string", "session-root");
    expect(describeJsError("private thrown string")).toEqual({
      name: "other",
      component: "session-composer",
    });
    expect(consumeRenderErrorBoundary("private thrown string")).toBeUndefined();
    expect(formatJsBundleSource({ isEmbeddedLaunch: true, updateId: "12345678-1234-1234-1234-123456789abc" })).toBe("embedded");
    expect(formatJsBundleSource({ isEmbeddedLaunch: false, updateId: "9A73F4BE-6E2A-44A8-A749-E812C96A6770" })).toBe("ota:9a73f4be6e2a44a8a749e812c96a6770");
    expect(formatJsBundleSource({ isEmbeddedLaunch: false, updateId: null })).toBeUndefined();
    expect(formatJsBundleSource({ isEmbeddedLaunch: false, updateId: "not-a-uuid" })).toBeUndefined();
  });
});
