export const DESKTOP_FILE_CHUNK = 48 * 1024;
export const DESKTOP_FILE_STREAM_CHUNK = 192 * 1024;
export const DESKTOP_FILE_WINDOW = 6;
export const DESKTOP_FILE_LIMIT = 1024 * 1024 * 1024;
export const DESKTOP_FILE_COUNT = 2048;
export const DESKTOP_FILE_PAGE_CHARS = 48 * 1024;
export interface DesktopFileEntry {
  path: string;
  size: number | null;
}

export type DesktopFilePoint = { x: number; y: number };

export type DesktopFileAction = (
  | { action: "offer"; drag: boolean; allowDirect?: true }
  | { action: "begin"; entries: DesktopFileEntry[]; point?: DesktopFilePoint; more?: true }
  | { action: "append"; id: string; index: number; entries: DesktopFileEntry[]; more?: true }
  | { action: "list"; id: string; index: number }
  | { action: "read"; id: string; offset: number }
  | { action: "write"; id: string; offset: number; data: string }
  | { action: "commit" | "cancel" | "resume" | "pause"; id: string }
) & { stream?: true; direct?: true };

export type DesktopFileRequest = DesktopFileAction & {
  op: "desktopFiles";
  lease: string;
};

function invalid(): never {
  throw new Error("INVALID_REQUEST");
}

export function desktopFilePage(entries: DesktopFileEntry[], index = 0) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= entries.length) invalid();
  let end = index;
  let chars = 0;
  while (end < entries.length && end - index < DESKTOP_FILE_COUNT &&
    (chars += entries[end]!.path.length) <= DESKTOP_FILE_PAGE_CHARS) end++;
  if (end === index) invalid();
  return { entries: entries.slice(index, end), ...(end < entries.length ? { more: true as const } : {}) };
}

export function desktopFilesNeedDirect(entries: DesktopFileEntry[]) {
  let bytes = 0;
  let chars = 0;
  return entries.length > DESKTOP_FILE_COUNT || entries.some(entry =>
    (bytes += entry.size ?? 0) > DESKTOP_FILE_LIMIT || (chars += entry.path.length) > DESKTOP_FILE_PAGE_CHARS);
}

function parseEntries(value: unknown, direct: boolean, page: boolean, continuation = false): DesktopFileEntry[] {
  if (!Array.isArray(value) || !value.length || (page && value.length > DESKTOP_FILE_COUNT)) invalid();
  let bytes = 0;
  let chars = 0;
  const names = new Set<string>();
  const directories = new Set<string>();
  return value.map((item) => {
    const path: unknown = item?.path;
    const size: unknown = item?.size;
    if (typeof path !== "string" || !path || path.length > 1024 ||
        (page && (chars += path.length) > DESKTOP_FILE_PAGE_CHARS)) invalid();
    if (size !== null && (typeof size !== "number" || !Number.isSafeInteger(size) ||
        size < 0 || (bytes += size) > (direct ? Number.MAX_SAFE_INTEGER : DESKTOP_FILE_LIMIT))) invalid();
    const parts = path.split("/");
    if (parts.length > 64 || parts.some((part) =>
      !part || part.length > 255 || /[\\:*?"<>|\u0000-\u001f]|[. ]$/u.test(part) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) invalid();
    const key = path.normalize("NFC").toLowerCase();
    const parent = path.slice(0, path.lastIndexOf("/"));
    if (names.has(key) || (!continuation && parts.length > 1 && !directories.has(parent))) invalid();
    names.add(key);
    if (size === null) directories.add(path);
    return { path, size };
  });
}

export function parseDesktopFileEntries(value: unknown, direct = false): DesktopFileEntry[] {
  return parseEntries(value, direct, !direct);
}

export function parseDesktopFilePage(value: unknown, continuation = false): DesktopFileEntry[] {
  return parseEntries(value, true, true, continuation);
}

export function parseDesktopFilePoint(value: unknown): DesktopFilePoint {
  const { x, y } = (value ?? {}) as Partial<DesktopFilePoint>;
  if (typeof x !== "number" || typeof y !== "number" ||
      !(x >= 0 && x <= 1 && y >= 0 && y <= 1)) invalid();
  return { x, y };
}

export function parseDesktopFileRequest(v: Record<string, unknown>, lease: string): DesktopFileRequest {
  const op = "desktopFiles" as const;
  const { action, id, offset, data } = v;
  if (v.stream !== undefined && v.stream !== true) invalid();
  const stream = v.stream === true;
  const direct = stream && v.direct === true;
  if (v.direct !== undefined && !direct) invalid();
  if (v.more !== undefined && (!direct || v.more !== true || (action !== "begin" && action !== "append"))) invalid();
  if (v.allowDirect !== undefined && (!stream || action !== "offer" || v.allowDirect !== true)) invalid();
  const header = { op, lease, ...(stream ? { stream: true as const } : {}), ...(direct ? { direct: true as const } : {}) };
  const more = v.more === true ? { more: true as const } : {};
  if (action === "offer" && !direct && typeof v.drag === "boolean")
    return { ...header, action, drag: v.drag, ...(v.allowDirect ? { allowDirect: true as const } : {}) };
  if (action === "begin")
    return { ...header, action, ...more, entries: parseEntries(v.entries, direct, true),
      ...(v.point === undefined ? {} : { point: parseDesktopFilePoint(v.point) }) };
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) invalid();
  if (direct && (action === "append" || action === "list")) {
    const index = v.index;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 1) invalid();
    return action === "list" ? { ...header, action, id, index }
      : { ...header, action, id, index, ...more, entries: parseDesktopFilePage(v.entries, true) };
  }
  if (action === "cancel" || action === "commit" || (stream && (action === "resume" || action === "pause")))
    return { ...header, action, id };
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
      offset >= (direct ? Number.MAX_SAFE_INTEGER : DESKTOP_FILE_LIMIT)) invalid();
  if (action === "read") return { ...header, action, id, offset };
  if (action === "write" && typeof data === "string" && data.length > 0 &&
      data.length <= (stream ? DESKTOP_FILE_STREAM_CHUNK : DESKTOP_FILE_CHUNK) * 4 / 3 && data.length % 4 === 0 &&
      /^[a-zA-Z0-9+/]+={0,2}$/.test(data))
    return { ...header, action, id, offset, data };
  return invalid();
}
