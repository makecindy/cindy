import { describe, expect, it } from "vitest";

import { attachmentUploadFailureKey } from "@/session/attachmentUploadFailure";

describe("attachment upload failure copy", () => {
  it.each([
    ["FILE_PEER_CANCELLED", "composer.upload.interrupted"],
    ["FILE_PEER_TIMEOUT", "composer.upload.timeout"],
    ["FILE_PEER_UNAVAILABLE", "composer.upload.peerUnavailable"],
    ["FILE_PEER_CLOSED", "composer.upload.interrupted"],
    ["FILE_PEER_CHANGED", "composer.upload.interrupted"],
  ])("maps %s to user-facing copy", (code, key) => {
    expect(attachmentUploadFailureKey(new Error(code))).toBe(key);
    expect(attachmentUploadFailureKey(new Error(`upload failed: ${code}`))).toBe(key);
    expect(attachmentUploadFailureKey(code)).toBe(key);
  });

  it("recognizes an Error carrying the code field", () => {
    const error = Object.assign(new Error("attachment upload stopped"), {
      code: "FILE_PEER_TIMEOUT",
    });
    expect(attachmentUploadFailureKey(error)).toBe("composer.upload.timeout");
  });

  it("leaves unrelated failures to the generic humanized copy", () => {
    expect(attachmentUploadFailureKey(new Error("NOT_CONNECTED not online within 1500ms"))).toBeNull();
    expect(attachmentUploadFailureKey(new Error(""))).toBeNull();
    expect(attachmentUploadFailureKey(undefined)).toBeNull();
  });
});
