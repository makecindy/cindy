import { expect, it } from "vitest";
import { desktopFilePage, desktopFilesNeedDirect, DESKTOP_FILE_CHUNK, DESKTOP_FILE_STREAM_CHUNK, DESKTOP_FILE_LIMIT, parseDesktopFileEntries } from "../desktopFiles";
import { parseRemoteDesktopRequest, REMOTE_DESKTOP_CHANNEL } from "../remoteDesktop";
import { canUsePeerInvoke } from "../peerInvoke";

const base = { op: "desktopFiles", lease: "lease" };
const id = "485c27ca-c40a-462c-b60d-173ba4c683db";
const request = { ...base, action: "begin", entries: [{ path: "文档", size: null }, { path: "文档/空.txt", size: 0 }] };

it("round trips relative entries and normalized drop coordinates, never accepting a destination path", () => {
  const value = { ...request, point: { x: 0, y: 1 } };
  expect(parseRemoteDesktopRequest({ ...value, destination: "/etc" })).toEqual(value);
  for (const x of [-0.1, 1.01, NaN, Infinity, "0"])
    expect(() => parseRemoteDesktopRequest({ ...value, point: { x, y: 0 } })).toThrow();
  expect(() => parseRemoteDesktopRequest({ ...request, lease: "" })).toThrow();
});

it("rejects path traversal, file parents, missing parents, device names and ambiguous names", () => {
  for (const path of ["/a", ".", "..", "../a", "a/../b", "C:/a", "a\\b", "a:b", "NUL.txt", "COM1", "a ", "foo.", "a/b", "a\0b"])
    expect(() => parseDesktopFileEntries([{ path, size: 1 }])).toThrow();
  for (const [first, second] of [["A", "a"], ["A", "a/b"], ["é", "e\u0301"]])
    expect(() => parseDesktopFileEntries([{ path: first, size: null }, { path: second, size: 1 }])).toThrow();
  expect(() => parseDesktopFileEntries([{ path: "a", size: 0 }, { path: "a/b", size: 2 }])).toThrow();
});

it("bounds the complete manifest, each block and each offset before dispatch", () => {
  for (const size of [-1, 0.5, NaN, DESKTOP_FILE_LIMIT + 1])
    expect(() => parseDesktopFileEntries([{ path: "file", size }])).toThrow();
  expect(() => parseDesktopFileEntries([{ path: "a", size: DESKTOP_FILE_LIMIT }, { path: "b", size: 1 }])).toThrow();
  expect(() => parseDesktopFileEntries(Array.from({ length: 2049 }, (_, i) => ({ path: String(i), size: 0 })))).toThrow();
  const write = { ...base, action: "write", id, offset: 0, data: "YQ==" };
  expect(parseRemoteDesktopRequest(write)).toEqual(write);
  for (const patch of [{ data: "" }, { data: "evil!" }, { data: "a".repeat(DESKTOP_FILE_CHUNK * 4 / 3 + 4) },
    { offset: -1 }, { offset: 1.2 }, { id: "../a" }])
    expect(() => parseRemoteDesktopRequest({ ...write, ...patch })).toThrow();
});

it("negotiates extended offsets, larger blocks and resume without changing legacy limits", () => {
  const size = DESKTOP_FILE_LIMIT + 1;
  const large = { ...request, entries: [{ path: "video", size }] };
  expect(() => parseRemoteDesktopRequest(large)).toThrow();
  expect(() => parseRemoteDesktopRequest({ ...large, stream: true })).toThrow();
  expect(() => parseRemoteDesktopRequest({ ...large, direct: true })).toThrow();
  const direct = { ...large, stream: true, direct: true };
  expect(parseRemoteDesktopRequest(direct)).toEqual(direct);
  for (const action of ["pause", "resume"]) {
    const control = { ...base, action, id };
    expect(() => parseRemoteDesktopRequest(control)).toThrow();
    expect(parseRemoteDesktopRequest({ ...control, stream: true })).toEqual({ ...control, stream: true });
    expect(canUsePeerInvoke(REMOTE_DESKTOP_CHANNEL, [control])).toBe(false);
  }
  const write = { ...base, action: "write", id, stream: true, direct: true, offset: size, data: "A".repeat(DESKTOP_FILE_STREAM_CHUNK * 4 / 3) };
  expect(parseRemoteDesktopRequest(write)).toEqual(write);
  expect(canUsePeerInvoke(REMOTE_DESKTOP_CHANNEL, [write])).toBe(false);
  for (const patch of [{ direct: undefined }, { stream: false }, { stream: undefined }, { data: write.data + "AAAA" },
    { offset: Number.MAX_SAFE_INTEGER + 1 }])
    expect(() => parseRemoteDesktopRequest({ ...write, ...patch })).toThrow();
});

it("pages large manifests at either boundary and revalidates the complete tree", () => {
  const entries = Array.from({ length: 2048 }, (_, n) => ({ path: String(n), size: n ? 0 : DESKTOP_FILE_LIMIT }));
  expect(desktopFilesNeedDirect(entries)).toBe(false);
  expect(desktopFilesNeedDirect([...entries, { path: "last", size: 0 }])).toBe(true);
  expect(desktopFilesNeedDirect([{ path: "file", size: DESKTOP_FILE_LIMIT + 1 }])).toBe(true);
  const tree = [{ path: "root", size: null }, ...entries.map(e => ({ ...e, path: "root/" + "文".repeat(60) + e.path }))];
  const first = desktopFilePage(tree);
  expect(first.more).toBe(true);
  expect(first.entries.length).toBeLessThan(2048);
  expect(() => parseRemoteDesktopRequest({ ...request, entries: tree, direct: true, stream: true })).toThrow();
  const next = { ...base, action: "append", id, stream: true, direct: true, index: first.entries.length,
    ...desktopFilePage(tree, first.entries.length) };
  expect(parseRemoteDesktopRequest(next)).toEqual(next);
  for (const patch of [{ index: -1 }, { index: 0 }, { direct: undefined }, { more: "yes" }])
    expect(() => parseRemoteDesktopRequest({ ...next, ...patch })).toThrow();
  expect(parseDesktopFileEntries(tree, true)).toEqual(tree);
  expect(() => parseDesktopFileEntries([...tree, tree[1]], true)).toThrow();
  expect(() => parseDesktopFileEntries([...tree, { path: "missing/file", size: 0 }], true)).toThrow();
  expect(() => parseDesktopFileEntries([{ path: "a", size: Number.MAX_SAFE_INTEGER }, { path: "b", size: 1 }], true)).toThrow();
});

it("uses direct block transfer only for read and write, keeping side effects on the session channel", () => {
  for (const action of ["read", "write", "begin", "offer", "commit", "cancel"])
    expect(canUsePeerInvoke(REMOTE_DESKTOP_CHANNEL, [{ ...base, action }])).toBe(["read", "write"].includes(action));
});
