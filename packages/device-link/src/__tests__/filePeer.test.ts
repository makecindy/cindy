import { describe, expect, it } from "vitest";
import {
  FILE_PEER_CHANNEL,
  FILE_PEER_PREVIEW_DEFAULT_WIDTH,
  FILE_PEER_PREVIEW_MAX_WIDTH,
  FILE_PEER_PREVIEW_MIN_WIDTH,
  parseFilePeerFile,
  parseFilePeerPreview,
  parseFilePeerRequest,
  parseFilePeerVideoCompat,
} from "../filePeer";
import { REMOTE_INVOKE_ALLOWLIST } from "../allowlist";

const connection = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
describe("file transfer signaling", () => {
  it("uses an allowed aggregate channel without accepting caller-supplied paths as read commands", () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(FILE_PEER_CHANNEL)).toBe(true);
    expect(parseFilePeerRequest({ action: "caps" })).toEqual({
      action: "caps",
    });
    expect(() =>
      parseFilePeerRequest({ action: "read", path: "/etc/passwd" }),
    ).toThrow();
    expect(
      parseFilePeerRequest({
        action: "open",
        connection,
        url: "xdt-file://local/?path=/tmp/a",
      }).action,
    ).toBe("open");
  });
  it.each([
    null,
    {},
    { action: "offer", sdp: "" },
    { action: "offer", sdp: "a".repeat(131073) },
    { action: "close", connection: "../other" },
    { action: "open", connection, url: 1 },
    { action: "stream-read", connection, ticket: "t", offset: 0, maxBytes: 1 },
    { action: "stream-read", connection, ticket: connection, offset: -1, maxBytes: 1 },
    { action: "stream-read", connection, ticket: connection, offset: 0, maxBytes: 0 },
    { action: "stream-read", connection, ticket: connection, offset: 0, maxBytes: 256 * 1024 + 1 },
    { action: "stream-rpc", connection, payload: "" },
    { action: "stream-rpc", connection, payload: "{}", body: "a".repeat(Math.ceil(1024 * 1024 / 3) * 4 + 1) },
    { action: "stream-rpc", connection: "../other", payload: "{}" },
  ])("rejects malformed requests %#", (value) => {
    expect(() => parseFilePeerRequest(value)).toThrow();
  });
  it("parses the session transport requests and bounds the RPC wait to an hour", () => {
    expect(parseFilePeerRequest({ action: "stream-open", sessionBound: true })).toEqual({ action: "stream-open", sessionBound: true });
    expect(parseFilePeerRequest({ action: "stream-read", connection, ticket: connection, offset: 5, maxBytes: 256 * 1024 }))
      .toEqual({ action: "stream-read", connection, ticket: connection, offset: 5, maxBytes: 256 * 1024 });
    expect(parseFilePeerRequest({ action: "stream-rpc", connection, payload: "{}", body: "aGk=", timeoutMs: 10 * 60 * 60_000 }))
      .toEqual({ action: "stream-rpc", connection, payload: "{}", body: "aGk=", timeoutMs: 60 * 60_000 });
  });
  it("keeps only the exact task-copy purpose on caps and stream-open so untagged requests stay byte-identical", () => {
    expect(parseFilePeerRequest({ action: "caps", purpose: "task-copy" })).toEqual({ action: "caps", purpose: "task-copy" });
    expect(parseFilePeerRequest({ action: "stream-open", sessionBound: true, purpose: "task-copy" }))
      .toEqual({ action: "stream-open", sessionBound: true, purpose: "task-copy" });
    for (const purpose of [undefined, "plugin-package", "Task-Copy", 1, null, ["task-copy"]]) {
      expect(parseFilePeerRequest({ action: "caps", purpose })).toEqual({ action: "caps" });
      expect(parseFilePeerRequest({ action: "stream-open", purpose })).toEqual({ action: "stream-open" });
    }
    expect(parseFilePeerRequest({ action: "offer", sdp: "v=0", purpose: "task-copy" })).toEqual({ action: "offer", sdp: "v=0" });
  });
  it("enables session-bound lifetime only with explicit boolean opt-in", () => {
    const offer = { action: "offer", sdp: "v=0" };
    expect(parseFilePeerRequest({ ...offer, sessionBound: true })).toEqual({ ...offer, sessionBound: true });
    for (const sessionBound of [undefined, false, 1, "true", null])
      expect(parseFilePeerRequest({ ...offer, sessionBound })).toEqual(offer);
  });
  it('validates negotiated bounded ranges without changing old full-file requests', () => {
    const base = { action: 'open', connection, url: 'xdt-file://test' };
    const range = { start: 1, end: 1048576, version: 'a'.repeat(64) };
    expect(parseFilePeerRequest({ ...base, range })).toEqual({ ...base, range });
    for (const bad of [null, { ...range, start: -1 }, { ...range, end: 1048577 },
      { ...range, end: 0 }, { ...range, version: '' }, { ...range, start: 1.5 }])
      expect(() => parseFilePeerRequest({ ...base, range: bad })).toThrow('FILE_PEER_RANGE');
    expect(parseFilePeerRequest(base)).toEqual(base);
  });
  it('parses opt-in WebP preview bounds and smoothly degrades unknown or malformed preview fields', () => {
    const base = { action: 'open', connection, url: 'xdt-image://sess/a.png' };
    expect(parseFilePeerRequest({ ...base, preview: {} })).toEqual({
      ...base,
      preview: { maxWidth: FILE_PEER_PREVIEW_DEFAULT_WIDTH, format: 'webp' },
    });
    expect(parseFilePeerRequest({ ...base, preview: { format: 'webp' } })).toEqual({
      ...base,
      preview: { maxWidth: FILE_PEER_PREVIEW_DEFAULT_WIDTH, format: 'webp' },
    });
    expect(parseFilePeerRequest({ ...base, preview: { maxWidth: 64 } })).toEqual({
      ...base,
      preview: { maxWidth: FILE_PEER_PREVIEW_MIN_WIDTH, format: 'webp' },
    });
    expect(parseFilePeerRequest({ ...base, preview: { maxWidth: 4096, format: 'webp' } })).toEqual({
      ...base,
      preview: { maxWidth: FILE_PEER_PREVIEW_MAX_WIDTH, format: 'webp' },
    });
    expect(parseFilePeerRequest({ ...base, preview: { maxWidth: 512.6, format: 'webp', extraHint: true } })).toEqual({
      ...base,
      preview: { maxWidth: 513, format: 'webp' },
    });
    for (const bad of [
      undefined,
      null,
      'webp',
      123,
      true,
      [],
      { format: 'avif' },
      { format: 'jpeg' },
      { format: 1 },
      { maxWidth: 0 },
      { maxWidth: -100 },
      { maxWidth: Number.NaN },
      { maxWidth: Number.POSITIVE_INFINITY },
      { maxWidth: '1024' },
      { maxWidth: null },
    ]) {
      expect(parseFilePeerPreview(bad)).toBeUndefined();
      expect(parseFilePeerRequest({ ...base, preview: bad })).toEqual(base);
    }
    const range = { start: 0, end: 1023, version: 'a'.repeat(64) };
    expect(parseFilePeerRequest({ ...base, range, preview: { maxWidth: 1024, format: 'webp' } })).toEqual({
      ...base,
      range,
    });
  });
  it("parses optional videoCompat on open requests with or without range and ignores unknown values", () => {
    const base = { action: "open", connection, url: "xdt-file://local/?path=/tmp/clip.webm" };
    const range = { start: 0, end: 4095, version: "b".repeat(64) };
    expect(parseFilePeerVideoCompat("mp4")).toBe("mp4");
    for (const bad of [undefined, null, "", "h264", "webm", 1, true, {}]) {
      expect(parseFilePeerVideoCompat(bad)).toBeUndefined();
      expect(parseFilePeerRequest({ ...base, videoCompat: bad })).toEqual(base);
    }
    expect(parseFilePeerRequest({ ...base, videoCompat: "mp4" })).toEqual({
      ...base,
      videoCompat: "mp4",
    });
    expect(parseFilePeerRequest({ ...base, range, videoCompat: "mp4" })).toEqual({
      ...base,
      range,
      videoCompat: "mp4",
    });
  });
  it("accepts empty files, optional preview marker, and rejects unbounded metadata", () => {
    expect(
      parseFilePeerFile({ ticket: connection, size: 0, mimeType: "text/html" })
        .size,
    ).toBe(0);
    expect(
      parseFilePeerFile({ ticket: connection, size: 1234, mimeType: "image/webp", preview: true }),
    ).toEqual({ ticket: connection, size: 1234, mimeType: "image/webp", preview: true });
    for (const preview of [false, 1, "true", null, undefined]) {
      expect(
        parseFilePeerFile({ ticket: connection, size: 1234, mimeType: "image/png", preview }),
      ).toEqual({ ticket: connection, size: 1234, mimeType: "image/png" });
    }
    expect(parseFilePeerFile({ ticket: connection, size: 2147483648, mimeType: "application/octet-stream" }).size).toBe(2147483648);
    for (const size of [-1, NaN, Infinity, 1.5, 2147483649])
      expect(() =>
        parseFilePeerFile({ ticket: connection, size, mimeType: "text/html" }),
      ).toThrow();
    expect(() =>
      parseFilePeerFile({
        ticket: connection,
        size: 1,
        mimeType: "text/html\r\nx:y",
      }),
    ).toThrow();
  });
});
