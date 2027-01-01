import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPeerMedia,
  canStagePeerMedia,
  installPeerFileDownload,
  peerMediaUri,
  protectPeerMedia,
  recordPeerMedia,
  releasePeerMedia,
  tryMobilePeerFile,
} from "../device-link/peerFileRegistry";
afterEach(() => {
  clearPeerMedia();
  vi.useRealTimers();
});
describe("peer file staging ownership", () => {
  it("cannot be forged by fields in a remote JSON response", () => {
    expect(
      peerMediaUri({
        uri: "file:///private/secret",
        localUri: "file:///private/secret",
      }),
    ).toBeUndefined();
    const result = { ossKey: "", size: 1, mimeType: "image/png" };
    expect(recordPeerMedia(result, "file:///cache/owned", vi.fn())).toBe(true);
    expect(peerMediaUri(result)).toBe("file:///cache/owned");
    expect(peerMediaUri({ ...result })).toBeUndefined();
  });
  it("releases consumed snapshots once and expires abandoned staging files", () => {
    vi.useFakeTimers();
    const dispose = vi.fn(),
      abandon = vi.fn();
    recordPeerMedia(
      { ossKey: "", size: 10, mimeType: "text/html" },
      "file:///one",
      dispose,
    );
    recordPeerMedia(
      { ossKey: "", size: 10, mimeType: "text/html" },
      "file:///two",
      abandon,
    );
    releasePeerMedia("file:///one");
    releasePeerMedia("file:///one");
    vi.advanceTimersByTime(300000);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(abandon).toHaveBeenCalledTimes(1);
  });
  it("keeps a staged file until its last concurrent reader finishes, but not across an account reset", () => {
    vi.useFakeTimers();
    const staged = { ossKey: "", size: 10, mimeType: "video/mp4" };
    const dispose = vi.fn();
    recordPeerMedia({ ...staged }, "file:///shared", dispose);
    const first = protectPeerMedia("file:///shared");
    const second = protectPeerMedia("file:///shared");
    first();
    first();
    releasePeerMedia("file:///shared");
    vi.advanceTimersByTime(300000);
    expect(dispose).not.toHaveBeenCalled();
    second();
    expect(dispose).toHaveBeenCalledOnce();
    recordPeerMedia({ ...staged }, "file:///shared", dispose);
    protectPeerMedia("file:///shared");
    clearPeerMedia();
    expect(dispose).toHaveBeenCalledTimes(2);
  });
  it("bounds aggregate staging storage and keeps replacement providers registered", async () => {
    expect(
      recordPeerMedia(
        { ossKey: "", size: 2 * 1024 * 1024 * 1024, mimeType: "text/plain" },
        "file:///full",
        vi.fn(),
      ),
    ).toBe(true);
    expect(recordPeerMedia({ ossKey: "", size: 2 * 1024 * 1024 * 1024, mimeType: "text/plain" }, "file:///full-two", vi.fn())).toBe(true);
    expect(
      recordPeerMedia(
        { ossKey: "", size: 1, mimeType: "text/plain" },
        "file:///extra",
        vi.fn(),
      ),
    ).toBe(false);
    const old = installPeerFileDownload(async () => null);
    const result = { ossKey: "", size: 0, mimeType: "text/plain" };
    const remove = installPeerFileDownload(async () => result);
    old();
    expect(await tryMobilePeerFile("device", "url")).toBe(result);
    remove();
    expect(await tryMobilePeerFile("device", "url")).toBeNull();
  });
  it("forwards the read-level trace to the download provider", async () => {
    const peer = vi.fn(async () => null);
    const remove = installPeerFileDownload(peer);
    await tryMobilePeerFile("device", "url", undefined, 42);
    expect(peer).toHaveBeenCalledWith("device", "url", undefined, 42, undefined, undefined);
    const metadata = { version: 'a'.repeat(64), size: 12, mimeType: 'text/html' };
    await tryMobilePeerFile('device', 'url', undefined, 43, metadata);
    expect(peer).toHaveBeenLastCalledWith('device', 'url', undefined, 43, metadata, undefined);
    remove();
  });
  it("pauses staging TTL while protected and disposes immediately on close when requested", () => {
    vi.useFakeTimers();
    const dispose = vi.fn();
    recordPeerMedia(
      { ossKey: "", size: 128, mimeType: "audio/mpeg" },
      "file:///staging/long-track.mp3",
      dispose,
    );
    const release = protectPeerMedia("file:///staging/long-track.mp3", true);
    expect(release).not.toBeNull();
    vi.advanceTimersByTime(10 * 60_000);
    expect(dispose).not.toHaveBeenCalled();
    releasePeerMedia("file:///staging/long-track.mp3");
    expect(dispose).not.toHaveBeenCalled();
    release!();
    release!();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

it("reserves space for a 2 GiB consumer copy before transfer, and rejects invalid sizes", () => {
  const size = 2 * 1024 * 1024 * 1024;
  expect(canStagePeerMedia(size, 2 * size + 256 * 1024 * 1024)).toBe(true);
  expect(canStagePeerMedia(size, 2 * size)).toBe(false);
  for (const invalid of [-1, NaN, Infinity, size + 1]) expect(canStagePeerMedia(invalid)).toBe(false);
});
