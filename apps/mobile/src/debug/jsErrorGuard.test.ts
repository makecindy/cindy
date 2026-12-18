import { describe, expect, it, vi } from "vitest";
import {
  LAUNCH_WINDOW_MS,
  createJsErrorGuard,
  describeJsError,
  type ErrorUtilsLike,
} from "./jsErrorGuard";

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
});
