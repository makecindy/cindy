import { describe, expect, it } from "vitest";

import { attachmentFailureDiagnostic, attachmentFailureMessage, attachmentSendFailureCode, attachmentUploadFailureKey } from "@/session/attachmentUploadFailure";

describe("attachment send diagnostic", () => {
  it.each([
    ["ENOSPC", "UPLOAD_STORAGE_REJECTED"],
    ["EDQUOT", "UPLOAD_STORAGE_REJECTED"],
    ["EACCES", "UPLOAD_UNAUTHORIZED"],
    ["EPERM", "UPLOAD_UNAUTHORIZED"],
    ["unexpected", "UPLOAD_FAILED"],
  ])("classifies structured code %s", (code, expected) => {
    expect(attachmentSendFailureCode({ code, message: "private data" })).toBe(expected);
  });

  it("does not infer a reason from a message or a failing property", () => {
    expect(attachmentSendFailureCode(new Error("ENOSPC EACCES private data"))).toBe("UPLOAD_FAILED");
    expect(attachmentSendFailureCode({ get code() { throw new Error("private data"); } })).toBe("UPLOAD_FAILED");
    expect(attachmentSendFailureCode(null)).toBe("UPLOAD_FAILED");
  });
});

describe("attachment upload failure copy", () => {
  it.each([
    ["FILE_PEER_CANCELLED", "composer.upload.interrupted"],
    ["FILE_PEER_TIMEOUT", "composer.upload.timeout"],
    ["FILE_PEER_UNAVAILABLE", "composer.upload.peerUnavailable"],
    ["FILE_PEER_CLOSED", "composer.upload.interrupted"],
    ["FILE_PEER_CHANGED", "composer.upload.interrupted"],
    ["E_FILE_NOT_COPIED", "composer.upload.copyFailed"],
    ["OUTBOX_FILE_COPY_FAILED", "composer.upload.copyFailed"],
    ["OUTBOX_STORAGE_UNAVAILABLE", "composer.upload.copyFailed"],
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
    expect(attachmentUploadFailureKey(error)).toBe("composer.upload.copyFailed");
    expect(attachmentFailureDiagnostic(error, key => key)).toEqual({ report: true, error });
  });

  it("recognizes an iOS copy failure whose message contains sandbox paths", () => {
    const error = Object.assign(
      new Error("[E_FILE_NOT_COPIED] Could not copy file at file:///private/var/mobile/Containers/Data/Application/abc/tmp/report.xlsx to file:///cache/device-link-upload-1"),
      { code: "E_FILE_NOT_COPIED" },
    );
    expect(attachmentUploadFailureKey(error)).toBe("composer.upload.copyFailed");
  });

  it("leaves unrelated failures to the generic humanized copy", () => {
    expect(attachmentUploadFailureKey(new Error("NOT_CONNECTED not online within 1500ms"))).toBeNull();
    expect(attachmentUploadFailureKey(new Error(""))).toBeNull();
    expect(attachmentUploadFailureKey(undefined)).toBeNull();
  });

  it("uses mapped copy for local copy failures and keeps the generic formatter for others", () => {
    const translate = (key: string) => `t:${key}`;
    const copyFailure = Object.assign(
      new Error("[E_FILE_NOT_COPIED] Could not copy file at file:///private/var/mobile/report.xlsx"),
      { code: "E_FILE_NOT_COPIED" },
    );
    expect(attachmentFailureMessage(copyFailure, translate)).toBe("t:composer.upload.copyFailed");
    expect(attachmentFailureMessage(new Error("HTTP 503"), translate)).toContain("HTTP 503");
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

  it("keeps the raw copy failure for diagnostics", () => {
    const error = Object.assign(new Error("[E_FILE_NOT_COPIED] file:///private/var/mobile/report.xlsx"), { code: "E_FILE_NOT_COPIED" });
    expect(attachmentFailureDiagnostic(error, translate)).toEqual({ report: true, error });
  });
});
