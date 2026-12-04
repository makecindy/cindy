export interface LinuxEwmhProcessSnapshotEntry {
  pid: number;
  parent_pid?: number;
  name?: string;
  command?: string;
  cwd?: string;
  executable?: string;
}

export interface LinuxEwmhProcessSnapshotResult {
  available: boolean;
  processes: Map<number, LinuxEwmhProcessSnapshotEntry>;
}

export const LINUX_X11_EWMH_FALLBACK_SOURCE = 'xdmaker_linux_x11_ewmh_fallback';
export const LINUX_X11_EWMH_PYTHON_PATH = '/usr/bin/python3';
export const LINUX_X11_EWMH_TIMEOUT_MS = 4_000;

export interface LinuxX11EwmhFallbackSnapshot {
  windows: Record<string, unknown>[];
  processSnapshot: LinuxEwmhProcessSnapshotResult;
  truncated: boolean;
  totalWindowCount?: number;
}

const LOCAL_X11_DISPLAY_RE = /^:([0-9]{1,5})(?:\.[0-9]{1,2})?$/;

/** True only for a local Linux X11 session (never Wayland, XWayland, or remote TCP DISPLAY). */
export function isLinuxX11EwmhSession(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== 'linux') return false;
  if (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland') return false;
  return LOCAL_X11_DISPLAY_RE.test(env.DISPLAY ?? '');
}

/**
 * Self-contained Python 3 EWMH + /proc snapshot script.
 *
 * Uses ctypes against system libX11.so.6 (no xdotool/wmctrl/xprop dependency),
 * verifies the local X11 Unix socket before opening DISPLAY, installs a non-fatal
 * X error handler for disappearing windows, and reads /proc/<pid> metadata.
 * Supports `--self-test` for standalone syntax and unit verification.
 */
export const LINUX_X11_EWMH_SNAPSHOT_SCRIPT = String.raw`
import ctypes
import json
import locale
import os
import re
import socket
import stat
import sys

MAX_WINDOWS = 256
MAX_CLIENT_LIST_READ = 4096
MAX_TITLE_CHARS = 512
MAX_CMDLINE_CHARS = 2048
XA_STRING = 31
LOCAL_DISPLAY_RE = re.compile(r"^:([0-9]{1,5})(?:\.[0-9]{1,2})?$")


def select_client_window_ids(client_ids, has_stacking, max_windows=MAX_WINDOWS):
    total = len(client_ids)
    if total <= max_windows:
        return list(client_ids), 0, False, total
    # _NET_CLIENT_LIST_STACKING is ordered bottom-to-top, so keep the tail
    # (the topmost windows) when capping instead of dropping frontmost windows.
    start_idx = total - max_windows
    return list(client_ids[start_idx:]), start_idx, True, total


def decode_x11_text_property(
    raw_bytes,
    actual_type,
    utf8_atom,
    string_atom=XA_STRING,
    compound_text_atom=0,
    converter=None,
):
    if not isinstance(raw_bytes, (bytes, bytearray)) or not raw_bytes:
        return ""
    data = bytes(raw_bytes).rstrip(b"\x00")
    if not data:
        return ""
    if utf8_atom and actual_type == utf8_atom:
        return data.decode("utf-8", "replace")
    if string_atom and actual_type == string_atom:
        return data.decode("latin-1")
    if compound_text_atom and actual_type == compound_text_atom:
        if converter is not None:
            try:
                converted = converter(data)
                if isinstance(converted, str) and converted:
                    return converted
            except Exception:
                pass
        return data.decode("latin-1")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("latin-1")


def parse_proc_stat_ppid(stat_text):
    end = stat_text.rfind(")")
    if end < 0:
        return None
    fields = stat_text[end + 1 :].strip().split()
    if len(fields) < 2:
        return None
    try:
        ppid = int(fields[1])
        return ppid if ppid > 0 else None
    except ValueError:
        return None


def parse_wm_class(raw_bytes):
    if not raw_bytes:
        return None
    parts = [p.decode("utf-8", "replace").strip() for p in raw_bytes.split(b"\x00") if p]
    if not parts:
        return None
    return ".".join(parts[:2])[:256]


def get_local_hostnames():
    names = []
    try:
        nodename = os.uname().nodename
        if nodename:
            names.append(nodename)
    except AttributeError:
        pass
    try:
        hostname = socket.gethostname()
        if hostname:
            names.append(hostname)
    except OSError:
        pass
    return names


def is_local_client_machine(client_machine, local_hostnames=None):
    if not isinstance(client_machine, str):
        return False
    candidate = client_machine.strip().rstrip(".").lower()
    if not candidate:
        return False
    if candidate in ("localhost", "localhost.localdomain", "127.0.0.1", "::1"):
        return True
    if local_hostnames is None:
        local_hostnames = get_local_hostnames()
    normalized_locals = set()
    short_locals = set()
    for host in local_hostnames:
        if not isinstance(host, str):
            continue
        h = host.strip().rstrip(".").lower()
        if not h:
            continue
        normalized_locals.add(h)
        if "." in h:
            short_locals.add(h.split(".", 1)[0])
        else:
            normalized_locals.add(f"{h}.localdomain")
    if candidate in normalized_locals:
        return True
    if "." not in candidate and candidate in short_locals:
        return True
    return False


def resolve_local_pid(raw_pid, client_machine, local_hostnames=None):
    has_machine = isinstance(client_machine, str) and bool(client_machine.strip())
    if has_machine and is_local_client_machine(client_machine, local_hostnames):
        if isinstance(raw_pid, int) and raw_pid > 0:
            return raw_pid, False
        return None, False
    if has_machine:
        # X11-forwarded remote client: never correlate _NET_WM_PID against local /proc.
        return None, True
    # Missing WM_CLIENT_MACHINE cannot prove the PID belongs to the local host.
    return None, False


def serialize_snapshot(snapshot):
    # Pure ASCII output avoids corrupting multi-byte UTF-8 characters when callers
    # decode stdout chunks independently.
    return json.dumps(snapshot, ensure_ascii=True)


def read_proc_info(pid):
    base = f"/proc/{pid}"
    info = {
        "ProcessId": pid,
        "ParentProcessId": None,
        "Name": None,
        "CommandLine": None,
        "ExecutablePath": None,
        "Cwd": None,
    }
    try:
        with open(f"{base}/comm", "r", encoding="utf-8", errors="replace") as fh:
            name = fh.read().strip()
            if name:
                info["Name"] = name[:256]
    except OSError:
        pass
    try:
        with open(f"{base}/cmdline", "rb") as fh:
            raw = fh.read(MAX_CMDLINE_CHARS * 2)
        parts = [p.decode("utf-8", "replace") for p in raw.split(b"\x00") if p]
        if parts:
            info["CommandLine"] = " ".join(parts)[:MAX_CMDLINE_CHARS]
    except OSError:
        pass
    try:
        info["ExecutablePath"] = os.readlink(f"{base}/exe")[:1024]
    except OSError:
        pass
    try:
        info["Cwd"] = os.readlink(f"{base}/cwd")[:1024]
    except OSError:
        pass
    try:
        with open(f"{base}/stat", "r", encoding="utf-8", errors="replace") as fh:
            info["ParentProcessId"] = parse_proc_stat_ppid(fh.read())
    except OSError:
        pass
    return info


class XWindowAttributes(ctypes.Structure):
    _fields_ = [
        ("x", ctypes.c_int),
        ("y", ctypes.c_int),
        ("width", ctypes.c_int),
        ("height", ctypes.c_int),
        ("border_width", ctypes.c_int),
        ("depth", ctypes.c_int),
        ("visual", ctypes.c_void_p),
        ("root", ctypes.c_ulong),
        ("c_class", ctypes.c_int),
        ("bit_gravity", ctypes.c_int),
        ("win_gravity", ctypes.c_int),
        ("backing_store", ctypes.c_int),
        ("backing_planes", ctypes.c_ulong),
        ("backing_pixel", ctypes.c_ulong),
        ("save_under", ctypes.c_int),
        ("colormap", ctypes.c_ulong),
        ("map_installed", ctypes.c_int),
        ("map_state", ctypes.c_int),
        ("all_event_masks", ctypes.c_long),
        ("your_event_mask", ctypes.c_long),
        ("do_not_propagate_mask", ctypes.c_long),
        ("override_redirect", ctypes.c_int),
        ("screen", ctypes.c_void_p),
    ]


class XTextProperty(ctypes.Structure):
    _fields_ = [
        ("value", ctypes.c_void_p),
        ("encoding", ctypes.c_ulong),
        ("format", ctypes.c_int),
        ("nitems", ctypes.c_ulong),
    ]


def collect_snapshot():
    if os.environ.get("WAYLAND_DISPLAY") or os.environ.get("XDG_SESSION_TYPE") == "wayland":
        raise RuntimeError("Wayland session rejected for X11 EWMH fallback")
    display_env = os.environ.get("DISPLAY", "")
    match = LOCAL_DISPLAY_RE.match(display_env)
    if not match:
        raise RuntimeError("Local X11 DISPLAY required")
    socket_path = f"/tmp/.X11-unix/X{int(match.group(1))}"
    st = os.stat(socket_path)
    if not stat.S_ISSOCK(st.st_mode):
        raise RuntimeError("X11 socket missing")

    try:
        locale.setlocale(locale.LC_CTYPE, "")
    except locale.Error:
        pass

    x11 = ctypes.CDLL("libX11.so.6")
    XErrorHandler = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
    _handler = XErrorHandler(lambda _d, _e: 0)
    x11.XSetErrorHandler.argtypes = [XErrorHandler]
    x11.XSetErrorHandler.restype = ctypes.c_void_p
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
    x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
    x11.XDefaultRootWindow.restype = ctypes.c_ulong
    x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
    x11.XInternAtom.restype = ctypes.c_ulong
    x11.XGetWindowProperty.argtypes = [
        ctypes.c_void_p,
        ctypes.c_ulong,
        ctypes.c_ulong,
        ctypes.c_long,
        ctypes.c_long,
        ctypes.c_int,
        ctypes.c_ulong,
        ctypes.POINTER(ctypes.c_ulong),
        ctypes.POINTER(ctypes.c_int),
        ctypes.POINTER(ctypes.c_ulong),
        ctypes.POINTER(ctypes.c_ulong),
        ctypes.POINTER(ctypes.c_void_p),
    ]
    x11.XGetWindowProperty.restype = ctypes.c_int
    x11.XFree.argtypes = [ctypes.c_void_p]
    x11.XGetWindowAttributes.argtypes = [
        ctypes.c_void_p,
        ctypes.c_ulong,
        ctypes.POINTER(XWindowAttributes),
    ]
    x11.XGetWindowAttributes.restype = ctypes.c_int
    x11.XTranslateCoordinates.argtypes = [
        ctypes.c_void_p,
        ctypes.c_ulong,
        ctypes.c_ulong,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.POINTER(ctypes.c_int),
        ctypes.POINTER(ctypes.c_int),
        ctypes.POINTER(ctypes.c_ulong),
    ]
    x11.XTranslateCoordinates.restype = ctypes.c_int

    has_ct_converter = hasattr(x11, "Xutf8TextPropertyToTextList") and hasattr(x11, "XFreeStringList")
    if has_ct_converter:
        x11.Xutf8TextPropertyToTextList.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(XTextProperty),
            ctypes.POINTER(ctypes.POINTER(ctypes.c_char_p)),
            ctypes.POINTER(ctypes.c_int),
        ]
        x11.Xutf8TextPropertyToTextList.restype = ctypes.c_int
        x11.XFreeStringList.argtypes = [ctypes.POINTER(ctypes.c_char_p)]

    x11.XSetErrorHandler(_handler)
    display = x11.XOpenDisplay(None)
    if not display:
        raise RuntimeError("Failed to open X11 display")

    try:
        root = x11.XDefaultRootWindow(display)
        atom = lambda name: x11.XInternAtom(display, name.encode("ascii"), 0)
        a_stacking = atom("_NET_CLIENT_LIST_STACKING")
        a_clients = atom("_NET_CLIENT_LIST")
        a_pid = atom("_NET_WM_PID")
        a_net_name = atom("_NET_WM_NAME")
        a_wm_name = atom("WM_NAME")
        a_wm_class = atom("WM_CLASS")
        a_client_machine = atom("WM_CLIENT_MACHINE")
        a_wm_state = atom("_NET_WM_STATE")
        a_state_hidden = atom("_NET_WM_STATE_HIDDEN")
        a_utf8 = atom("UTF8_STRING")
        a_compound_text = atom("COMPOUND_TEXT")

        def convert_compound_text(data):
            if not has_ct_converter:
                return None
            buf = ctypes.create_string_buffer(data, len(data))
            tp = XTextProperty(
                ctypes.cast(buf, ctypes.c_void_p),
                a_compound_text,
                8,
                len(data),
            )
            list_ptr = ctypes.POINTER(ctypes.c_char_p)()
            count = ctypes.c_int(0)
            rc = x11.Xutf8TextPropertyToTextList(
                display,
                ctypes.byref(tp),
                ctypes.byref(list_ptr),
                ctypes.byref(count),
            )
            if rc < 0 or not bool(list_ptr):
                return None
            try:
                parts = []
                for i in range(max(0, count.value)):
                    item = list_ptr[i]
                    if item:
                        parts.append(item.decode("utf-8", "replace"))
                return "".join(parts) if parts else None
            finally:
                x11.XFreeStringList(list_ptr)

        def get_prop_raw(win, prop_atom, max_longs=4096, long_offset=0):
            actual_type = ctypes.c_ulong(0)
            actual_format = ctypes.c_int(0)
            nitems = ctypes.c_ulong(0)
            bytes_after = ctypes.c_ulong(0)
            prop_ptr = ctypes.c_void_p(0)
            status = x11.XGetWindowProperty(
                display,
                win,
                prop_atom,
                long_offset,
                max_longs,
                0,
                0,  # AnyPropertyType
                ctypes.byref(actual_type),
                ctypes.byref(actual_format),
                ctypes.byref(nitems),
                ctypes.byref(bytes_after),
                ctypes.byref(prop_ptr),
            )
            if status != 0 or not prop_ptr.value:
                if prop_ptr.value:
                    x11.XFree(prop_ptr)
                return None, 0, 0, 0
            try:
                fmt = actual_format.value
                count = nitems.value
                atype = int(actual_type.value)
                rem = int(bytes_after.value)
                if fmt == 32:
                    arr = (ctypes.c_ulong * count).from_address(prop_ptr.value)
                    return [int(arr[i]) for i in range(count)], 32, atype, rem
                if fmt == 8:
                    return ctypes.string_at(prop_ptr.value, count), 8, atype, rem
                return None, fmt, atype, rem
            finally:
                x11.XFree(prop_ptr)

        def read_client_window_ids(prop_atom, stacking):
            ids, fmt, _, rem = get_prop_raw(root, prop_atom, MAX_CLIENT_LIST_READ, 0)
            if fmt != 32 or not ids:
                return [], 0, False, 0
            if rem > 0:
                total = len(ids) + (rem // 4)
                tail_offset = max(0, total - MAX_WINDOWS)
                tail_ids, tail_fmt, _, _ = get_prop_raw(root, prop_atom, MAX_WINDOWS, tail_offset)
                if tail_fmt == 32 and tail_ids:
                    selected = tail_ids[-MAX_WINDOWS:]
                    return selected, max(0, total - len(selected)), True, total
                selected = ids[-MAX_WINDOWS:]
                return selected, max(0, len(ids) - len(selected)), True, total
            return select_client_window_ids(ids, stacking, MAX_WINDOWS)

        client_ids, start_idx, truncated, total_windows = read_client_window_ids(a_stacking, True)
        has_stacking = bool(client_ids)
        if not client_ids:
            client_ids, start_idx, truncated, total_windows = read_client_window_ids(a_clients, False)
        if not client_ids:
            return {"Processes": [], "Windows": [], "Truncated": False, "TotalWindowCount": 0}

        local_hostnames = get_local_hostnames()
        windows = []
        processes = {}
        for offset, wid in enumerate(client_ids):
            pid_vals, _, _, _ = get_prop_raw(wid, a_pid, 4)
            raw_pid = int(pid_vals[0]) if (pid_vals and pid_vals[0] > 0) else None
            cm_bytes, _, cm_type, _ = get_prop_raw(wid, a_client_machine, 256)
            client_machine = (
                decode_x11_text_property(
                    cm_bytes,
                    cm_type,
                    utf8_atom=a_utf8,
                    string_atom=XA_STRING,
                    compound_text_atom=a_compound_text,
                    converter=convert_compound_text,
                ).strip()[:256]
                or None
            )
            local_pid, is_remote = resolve_local_pid(raw_pid, client_machine, local_hostnames)
            if local_pid is None and not is_remote:
                continue
            attrs = XWindowAttributes()
            if not x11.XGetWindowAttributes(display, wid, ctypes.byref(attrs)):
                continue
            rx = ctypes.c_int(0)
            ry = ctypes.c_int(0)
            child = ctypes.c_ulong(0)
            if not x11.XTranslateCoordinates(
                display, wid, root, 0, 0, ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(child)
            ):
                continue

            title_bytes, _, title_type, _ = get_prop_raw(wid, a_net_name, 1024)
            if not isinstance(title_bytes, (bytes, bytearray)) or not title_bytes:
                title_bytes, _, title_type, _ = get_prop_raw(wid, a_wm_name, 1024)
            title = decode_x11_text_property(
                title_bytes,
                title_type,
                utf8_atom=a_utf8,
                string_atom=XA_STRING,
                compound_text_atom=a_compound_text,
                converter=convert_compound_text,
            )[:MAX_TITLE_CHARS]

            cls_bytes, _, _, _ = get_prop_raw(wid, a_wm_class, 256)
            wm_class = parse_wm_class(cls_bytes) if isinstance(cls_bytes, (bytes, bytearray)) else None

            states, _, _, _ = get_prop_raw(wid, a_wm_state, 64)
            is_iconic = bool(states and a_state_hidden in states)
            is_visible = attrs.map_state == 2
            is_on_screen = bool(is_visible and not is_iconic and attrs.width > 0 and attrs.height > 0)

            if local_pid is not None and local_pid not in processes:
                processes[local_pid] = read_proc_info(local_pid)

            windows.append(
                {
                    "WindowId": int(wid),
                    "ProcessId": local_pid,
                    "ClientMachine": client_machine,
                    "RemoteClient": is_remote,
                    "Title": title,
                    "WmClass": wm_class,
                    "Left": int(rx.value),
                    "Top": int(ry.value),
                    "Width": int(attrs.width),
                    "Height": int(attrs.height),
                    "ZIndex": (start_idx + offset) if has_stacking else None,
                    "IsVisible": is_visible,
                    "IsIconic": is_iconic,
                    "IsOnScreen": is_on_screen,
                }
            )

        return {
            "Processes": list(processes.values()),
            "Windows": windows,
            "Truncated": truncated,
            "TotalWindowCount": total_windows,
        }
    finally:
        x11.XCloseDisplay(display)


def self_test():
    assert parse_proc_stat_ppid("1234 (my (app) name) S 567 1234 1234 0 -1") == 567
    assert parse_proc_stat_ppid("bad") is None
    assert parse_wm_class(b"Navigator\x00firefox\x00") == "Navigator.firefox"
    assert parse_wm_class(b"") is None
    selected, start_idx, truncated, total = select_client_window_ids(list(range(1, 301)), True, 256)
    assert len(selected) == 256 and selected[0] == 45 and selected[-1] == 300
    assert start_idx == 44 and truncated is True and total == 300
    assert decode_x11_text_property(b"Caf\xe9", XA_STRING, utf8_atom=100, string_atom=XA_STRING, compound_text_atom=200) == "Caf\u00e9"
    assert decode_x11_text_property("Caf\u00e9".encode("utf-8"), 100, utf8_atom=100, string_atom=XA_STRING, compound_text_atom=200) == "Caf\u00e9"
    assert decode_x11_text_property(b"ct", 200, utf8_atom=100, string_atom=XA_STRING, compound_text_atom=200, converter=lambda _b: "OK") == "OK"
    assert decode_x11_text_property(b"Caf\xe9", 200, utf8_atom=100, string_atom=XA_STRING, compound_text_atom=200, converter=lambda _b: None) == "Caf\u00e9"
    assert is_local_client_machine("gx101", ["gx101"]) is True
    assert is_local_client_machine("remote-box", ["gx101"]) is False
    assert resolve_local_pid(4200, "remote-box", ["gx101"]) == (None, True)
    assert resolve_local_pid(4200, None, ["gx101"]) == (None, False)
    encoded = serialize_snapshot({"Windows": [{"Title": "\u4e2d\u6587\U0001f680"}]})
    assert encoded.isascii() and json.loads(encoded)["Windows"][0]["Title"] == "\u4e2d\u6587\U0001f680"
    assert LOCAL_DISPLAY_RE.match(":0") is not None
    assert LOCAL_DISPLAY_RE.match(":12.0") is not None
    assert LOCAL_DISPLAY_RE.match("192.168.1.1:0") is None
    assert ctypes.sizeof(XWindowAttributes) >= 96
    print("self-test ok")


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    if "--self-test" in args:
        self_test()
    else:
        print(serialize_snapshot(collect_snapshot()))


if __name__ == "__main__":
    main()
`;

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function parseLinuxX11EwmhSnapshot(stdout: string): LinuxX11EwmhFallbackSnapshot {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error('Linux X11 EWMH fallback returned no output');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('Linux X11 EWMH fallback returned invalid JSON');
  }
  const root = objectValue(parsed);
  if (!root) {
    throw new Error('Linux X11 EWMH fallback returned an invalid payload');
  }

  const processRows = Array.isArray(root.Processes)
    ? root.Processes
    : root.Processes
      ? [root.Processes]
      : [];
  const processEntries: LinuxEwmhProcessSnapshotEntry[] = [];
  for (const row of processRows) {
    const obj = objectValue(row);
    if (!obj) continue;
    const pid = Number(obj.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const parentPid = Number(obj.ParentProcessId);
    processEntries.push({
      pid,
      ...(Number.isInteger(parentPid) && parentPid > 0 ? { parent_pid: parentPid } : {}),
      ...(typeof obj.Name === 'string' && obj.Name.length > 0 ? { name: obj.Name } : {}),
      ...(typeof obj.CommandLine === 'string' && obj.CommandLine.length > 0
        ? { command: obj.CommandLine }
        : {}),
      ...(typeof obj.ExecutablePath === 'string' && obj.ExecutablePath.length > 0
        ? { executable: obj.ExecutablePath }
        : {}),
      ...(typeof obj.Cwd === 'string' && obj.Cwd.length > 0 ? { cwd: obj.Cwd } : {}),
    });
  }
  const processes = new Map(processEntries.map((entry) => [entry.pid, entry]));

  const windowRows = Array.isArray(root.Windows)
    ? root.Windows
    : root.Windows
      ? [root.Windows]
      : [];
  const windows: Record<string, unknown>[] = [];
  for (const row of windowRows) {
    const obj = objectValue(row);
    if (!obj) continue;
    const windowId = Number(obj.WindowId);
    const isRemoteClient = obj.RemoteClient === true;
    const clientMachine =
      typeof obj.ClientMachine === 'string' && obj.ClientMachine.trim().length > 0
        ? obj.ClientMachine.trim()
        : undefined;
    const rawPid = obj.ProcessId === null || obj.ProcessId === undefined ? NaN : Number(obj.ProcessId);
    const localPid =
      !isRemoteClient && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : undefined;
    const left = Number(obj.Left);
    const top = Number(obj.Top);
    const width = Number(obj.Width);
    const height = Number(obj.Height);
    if (
      !Number.isSafeInteger(windowId) ||
      windowId < 0 ||
      (localPid === undefined && !isRemoteClient) ||
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height)
    ) {
      continue;
    }
    const processInfo = localPid !== undefined ? processes.get(localPid) : undefined;
    const wmClass = typeof obj.WmClass === 'string' && obj.WmClass.length > 0 ? obj.WmClass : undefined;
    const fallbackClassApp = wmClass?.split('.').at(-1) || wmClass;
    const zIndex =
      typeof obj.ZIndex === 'number' && Number.isInteger(obj.ZIndex) ? obj.ZIndex : null;
    windows.push({
      window_id: windowId,
      ...(localPid !== undefined ? { pid: localPid } : {}),
      app_name:
        processInfo?.name ??
        fallbackClassApp ??
        (isRemoteClient
          ? clientMachine
            ? `remote:${clientMachine}`
            : 'remote-x11'
          : `pid:${localPid}`),
      title: typeof obj.Title === 'string' ? obj.Title : '',
      ...(wmClass ? { wm_class: wmClass } : {}),
      ...(isRemoteClient ? { remote_client: true } : {}),
      ...(isRemoteClient && clientMachine ? { client_machine: clientMachine } : {}),
      z_index: zIndex,
      bounds: {
        x: left,
        y: top,
        width,
        height,
      },
      is_visible: obj.IsVisible === true,
      is_minimized: obj.IsIconic === true,
      is_on_screen: obj.IsOnScreen === true,
      source: LINUX_X11_EWMH_FALLBACK_SOURCE,
      accessibility_unavailable: true,
    });
  }

  const totalWindowCount =
    typeof root.TotalWindowCount === 'number' &&
    Number.isInteger(root.TotalWindowCount) &&
    root.TotalWindowCount >= 0
      ? root.TotalWindowCount
      : undefined;

  return {
    windows,
    processSnapshot: {
      available: true,
      processes,
    },
    truncated: root.Truncated === true,
    ...(totalWindowCount !== undefined ? { totalWindowCount } : {}),
  };
}
