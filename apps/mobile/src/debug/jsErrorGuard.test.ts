import { describe, expect, it, vi } from "vitest";
import {
  LAUNCH_WINDOW_MS,
  classifyJsErrorReason,
  createJsErrorGuard,
  describeJsError,
  formatJsBundleSource,
  type ErrorUtilsLike,
} from "./jsErrorGuard";
import {
  consumeRenderErrorBoundary,
  tagRenderErrorBoundary,
} from "./renderErrorBoundary";

function setup(recordLaunchCrash = vi.fn()) {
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
  const guard = createJsErrorGuard({ now: () => clock, record, recordLaunchCrash });
  guard.install(errorUtils);
  return {
    guard,
    previous,
    record,
    recordLaunchCrash,
    report: (error: unknown, isFatal?: boolean) => handler(error, isFatal),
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
      "renderRow@index.ios.bundle:13494:97",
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
