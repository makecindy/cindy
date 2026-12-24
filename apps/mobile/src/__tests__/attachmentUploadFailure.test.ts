import { describe, expect, it } from "vitest";

import { attachmentFailureDiagnostic, attachmentUploadFailureKey } from "@/session/attachmentUploadFailure";

describe("attachment upload failure copy", () => {
  it.each([
    ["E_FILE_NOT_COPIED", "composer.upload.snapshotFailed"],
    ["OUTBOX_FILE_COPY_FAILED", "composer.upload.snapshotFailed"],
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

  it("keeps local copy paths in the original diagnostic only", () => {
    const error = Object.assign(new Error("file:///cache/DocumentPicker/report.xlsx"), {
      code: "E_FILE_NOT_COPIED",
    });
    expect(attachmentUploadFailureKey(error)).toBe("composer.upload.snapshotFailed");
    expect(attachmentFailureDiagnostic(error, key => key)).toEqual({ report: true, error });
  });

  it("leaves unrelated failures to the generic humanized copy", () => {
    expect(attachmentUploadFailureKey(new Error("NOT_CONNECTED not online within 1500ms"))).toBeNull();
    expect(attachmentUploadFailureKey(new Error(""))).toBeNull();
    expect(attachmentUploadFailureKey(undefined)).toBeNull();
  });
});

describe("attachment failure diagnostics", () => {
  const translate = (key: string) => `t:${key}`;

  it.each([
    "composer.upload.cancelled",
    "composer.upload.sessionExpiredImage",
    "composer.upload.sessionExpiredFile",
    "composer.upload.emptyFile",
    "composer.upload.emptyImage",
  ])("skips the local or user-initiated failure %s", (key) => {
    expect(attachmentFailureDiagnostic(new Error(`t:${key}`), translate)).toEqual({ report: false });
  });

  it("skips aborts and peer cancellations", () => {
    expect(attachmentFailureDiagnostic(Object.assign(new Error("x"), { name: "AbortError" }), translate)).toEqual({ report: false });
    expect(attachmentFailureDiagnostic(new Error("FILE_PEER_CANCELLED"), translate)).toEqual({ report: false });
  });

  it("turns the localized timeout into a structured timeout", () => {
    expect(attachmentFailureDiagnostic(new Error("t:composer.upload.timeout"), translate)).toEqual({ report: true, error: { code: "TIMEOUT" } });
  });

  it("reports real upload failures unchanged", () => {
    const error = Object.assign(new Error("HTTP 503"), { status: 503 });
    expect(attachmentFailureDiagnostic(error, translate)).toEqual({ report: true, error });
  });
});
