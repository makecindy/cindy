import { expect, it } from "vitest";
import {
  clipboardSyncFailure,
  clipboardSyncErrorCode,
} from "./clipboardSyncFailure";

it("backs off non-transient failures silently up to 5s", () => {
  expect(clipboardSyncFailure(new Error("INVOKE_TIMEOUT"), 0)).toMatchObject({
    delay: 1500,
    notice: null,
    transient: false,
  });
  expect(clipboardSyncFailure({ code: "INVOKE_TIMEOUT" }, 99)).toMatchObject({
    delay: 5000,
    notice: null,
    transient: false,
  });
});
it("waits for deliberate retry after permission denial", () => {
  expect(clipboardSyncFailure(new Error("PASTE_DENIED"), 0)).toMatchObject({
    notice: "clipboardSyncPermission",
    delay: null,
  });
});

it.each([
  "CLIPBOARD_NOT_ALLOWED",
  "CLIPBOARD_UNSUPPORTED",
  "CLIPBOARD_CHANGED",
])("prefers native %s inside a generic Expo error", (code) => {
  const error = Object.assign(new Error(`Native failure: ${code}`), {
    code: "ERR_UNEXPECTED",
  });
  expect(clipboardSyncErrorCode(error)).toBe(code);
});

it("retries Android focus loss at a fixed transient interval while preserving permanent permission failures", () => {
  const error = Object.assign(new Error("CLIPBOARD_NOT_ALLOWED"), {
    code: "ERR_UNEXPECTED",
  });
  expect(clipboardSyncFailure(error, 0)).toMatchObject({
    delay: 1500,
    notice: null,
    transient: true,
  });
  expect(clipboardSyncFailure(error, 99)).toMatchObject({
    delay: 1500,
    notice: null,
    transient: true,
  });
  expect(clipboardSyncFailure(new Error("PASTE_DENIED"), 0).delay).toBeNull();
});
