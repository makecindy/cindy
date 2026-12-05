import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  isLinuxX11EwmhSession,
  LINUX_X11_EWMH_FALLBACK_SOURCE,
  LINUX_X11_EWMH_PYTHON_PATH,
  LINUX_X11_EWMH_SNAPSHOT_SCRIPT,
  parseLinuxX11EwmhSnapshot,
} from '../linuxX11Ewmh';

// 依据：B12 要求为 Linux X11 补齐 Computer Use 的 EWMH (_NET_CLIENT_LIST + /proc) 回退，
// 仅限本地 X11（拒绝 Wayland/XWayland 与远程 TCP DISPLAY），且外部解释器固定绝对路径 /usr/bin/python3。
// 覆盖缺口：此前仅有 Win32 回退，无 Linux X11 EWMH 实现与单测。
// 最小失败输入：Wayland/远程 DISPLAY 校验、EWMH JSON 解析与缺省字段过滤。
// tier: unit。
describe('Linux X11 EWMH fallback helpers', () => {
  it('pins python3 to a fixed absolute system path', () => {
    expect(LINUX_X11_EWMH_PYTHON_PATH).toBe('/usr/bin/python3');
  });

  it('allows only local Linux X11 sessions and rejects Wayland or remote TCP DISPLAY', () => {
    expect(isLinuxX11EwmhSession('linux', { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' })).toBe(true);
    expect(isLinuxX11EwmhSession('linux', { DISPLAY: ':10.0' })).toBe(true);
    expect(isLinuxX11EwmhSession('darwin', { DISPLAY: ':0' })).toBe(false);
    expect(isLinuxX11EwmhSession('linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })).toBe(false);
    expect(isLinuxX11EwmhSession('linux', { DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' })).toBe(false);
    expect(isLinuxX11EwmhSession('linux', { DISPLAY: '192.168.1.5:0' })).toBe(false);
    expect(isLinuxX11EwmhSession('linux', { DISPLAY: 'localhost:10.0' })).toBe(false);
    expect(isLinuxX11EwmhSession('linux', {})).toBe(false);
  });

  it('parses EWMH windows and /proc processes into degraded fallback records', () => {
    const snapshot = parseLinuxX11EwmhSnapshot(
      JSON.stringify({
        Processes: [
          {
            ProcessId: 4200,
            ParentProcessId: 1000,
            Name: 'firefox',
            CommandLine: '/usr/lib/firefox/firefox --new-window',
            ExecutablePath: '/usr/lib/firefox/firefox',
            Cwd: '/home/alice/project',
          },
        ],
        Windows: [
          {
            WindowId: 0x02400007,
            ProcessId: 4200,
            Title: 'Cindy Docs — Mozilla Firefox',
            WmClass: 'Navigator.firefox',
            Left: 100,
            Top: 50,
            Width: 1280,
            Height: 800,
            ZIndex: 3,
            IsVisible: true,
            IsIconic: false,
            IsOnScreen: true,
          },
          // Invalid PID must be dropped cleanly.
          {
            WindowId: 99,
            ProcessId: 0,
            Title: 'Orphan',
            Left: 0,
            Top: 0,
            Width: 10,
            Height: 10,
          },
        ],
      }),
    );

    expect(snapshot.processSnapshot.available).toBe(true);
    expect(snapshot.processSnapshot.processes.get(4200)).toEqual({
      pid: 4200,
      parent_pid: 1000,
      name: 'firefox',
      command: '/usr/lib/firefox/firefox --new-window',
      executable: '/usr/lib/firefox/firefox',
      cwd: '/home/alice/project',
    });
    expect(snapshot.windows).toEqual([
      {
        window_id: 0x02400007,
        pid: 4200,
        app_name: 'firefox',
        title: 'Cindy Docs — Mozilla Firefox',
        wm_class: 'Navigator.firefox',
        z_index: 3,
        bounds: { x: 100, y: 50, width: 1280, height: 800 },
        is_visible: true,
        is_minimized: false,
        is_on_screen: true,
        source: LINUX_X11_EWMH_FALLBACK_SOURCE,
        accessibility_unavailable: true,
      },
    ]);
  });

  it('rejects empty or invalid JSON payloads', () => {
    expect(() => parseLinuxX11EwmhSnapshot('')).toThrow();
    expect(() => parseLinuxX11EwmhSnapshot('{bad json')).toThrow();
  });

  // Review (#14382): _NET_CLIENT_LIST_STACKING is bottom-to-top; capping at 256
  // must retain the topmost windows and mark truncation, and WM_NAME must decode
  // according to actual X11 property type (UTF8_STRING / STRING Latin-1 / COMPOUND_TEXT).
  // Minimal failing input: Truncated=true payload + 300-window stacking slice + b"Caf\xe9".
  // Tier: unit.
  it('propagates window truncation metadata from the EWMH snapshot payload', () => {
    const truncated = parseLinuxX11EwmhSnapshot(
      JSON.stringify({
        Processes: [],
        Windows: [],
        Truncated: true,
        TotalWindowCount: 300,
      }),
    );
    expect(truncated.truncated).toBe(true);
    expect(truncated.totalWindowCount).toBe(300);

    const complete = parseLinuxX11EwmhSnapshot(
      JSON.stringify({
        Processes: [],
        Windows: [],
        Truncated: false,
        TotalWindowCount: 2,
      }),
    );
    expect(complete.truncated).toBe(false);
    expect(complete.totalWindowCount).toBe(2);
  });

  it('keeps topmost stacking windows when capped and decodes WM_NAME by property type (including Latin-1 Café)', () => {
    let hasPython = false;
    try {
      accessSync(LINUX_X11_EWMH_PYTHON_PATH, constants.X_OK);
      hasPython = true;
    } catch {
      hasPython = false;
    }
    if (!hasPython) return;

    const probe = [
      LINUX_X11_EWMH_SNAPSHOT_SCRIPT,
      `
selected, start_idx, truncated, total = select_client_window_ids(list(range(1, 301)), True, 256)
assert len(selected) == 256
assert selected[0] == 45 and selected[-1] == 300
assert start_idx == 44 and truncated is True and total == 300

assert decode_x11_text_property(b"Caf\\xe9", 31, utf8_atom=100, string_atom=31, compound_text_atom=200) == "Caf\\u00e9"
assert decode_x11_text_property("Caf\\u00e9 \\u4e2d\\u6587".encode("utf-8"), 100, utf8_atom=100, string_atom=31, compound_text_atom=200) == "Caf\\u00e9 \\u4e2d\\u6587"
assert decode_x11_text_property(b"raw-ct", 200, utf8_atom=100, string_atom=31, compound_text_atom=200, converter=lambda _b: "Converted \\u6d4b\\u8bd5") == "Converted \\u6d4b\\u8bd5"
assert decode_x11_text_property(b"Caf\\xe9", 200, utf8_atom=100, string_atom=31, compound_text_atom=200, converter=lambda _b: None) == "Caf\\u00e9"
print("py-ewmh-checks: ok")
`,
    ].join('\n');
    const out = execFileSync(LINUX_X11_EWMH_PYTHON_PATH, ['-I', '-B', '-c', probe, '--self-test'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    expect(out).toContain('self-test ok');
    expect(out).toContain('py-ewmh-checks: ok');
  });

  // 依据：评审 #14382 (PRRT_kwDOTgdRUs696mcS) 指出大量中文/emoji 标题跨越 stdout 分块时，
  // ensure_ascii=False 会让调用方按块 toString('utf8') 把多字节字符切坏成 U+FFFD。
  // 覆盖缺口：此前单测仅测单个短标题，未验证 Python 实际 JSON 输出为纯 ASCII 及跨分块解码无损。
  // 最小失败输入：80 个 512 字符中文/emoji 标题，按 17 字节分块逐块 toString('utf8') 后解析。
  // tier: unit。
  it('emits ASCII-escaped JSON from the Python EWMH entrypoint so chunked UTF-8 reads never corrupt CJK or emoji titles', () => {
    let hasPython = false;
    try {
      accessSync(LINUX_X11_EWMH_PYTHON_PATH, constants.X_OK);
      hasPython = true;
    } catch {
      hasPython = false;
    }
    if (!hasPython) return;

    const runner = `
import types
ns = {"__name__": "__not_main__"}
exec(${JSON.stringify(LINUX_X11_EWMH_SNAPSHOT_SCRIPT)}, ns)
sample_title = ("中文窗口标题🚀" * 74)[:512]
payload = {
    "Processes": [{"ProcessId": 4200, "Name": "editor"}],
    "Windows": [
        {
            "WindowId": 1000 + i,
            "ProcessId": 4200,
            "Title": sample_title,
            "WmClass": "code.Code",
            "Left": 0,
            "Top": 0,
            "Width": 800,
            "Height": 600,
            "ZIndex": i,
            "IsVisible": True,
            "IsIconic": False,
            "IsOnScreen": True,
        }
        for i in range(80)
    ],
    "Truncated": False,
    "TotalWindowCount": 80,
}
ns["collect_snapshot"] = lambda: payload
ns["main"]([])
`;
    const rawBuf = execFileSync(LINUX_X11_EWMH_PYTHON_PATH, ['-I', '-B', '-c', runner], {
      timeout: 5_000,
    });
    // Every byte must be pure 7-bit ASCII so arbitrary chunk splits cannot bisect multi-byte UTF-8.
    // Scan the whole buffer and assert once: the escaped payload is ~300 KB, and one matcher call
    // per byte made this test exceed its 5s budget on loaded Linux CI runners.
    const firstNonAscii = rawBuf.findIndex((byte) => byte >= 0x80);
    expect(firstNonAscii).toBe(-1);

    // Reproduce computer.ts runProcess per-chunk toString('utf8') across odd 17-byte boundaries.
    let reassembled = '';
    for (let offset = 0; offset < rawBuf.length; offset += 17) {
      reassembled += rawBuf.subarray(offset, offset + 17).toString('utf8');
    }
    const expectedTitle = Array.from('中文窗口标题🚀'.repeat(74)).slice(0, 512).join('');
    const snapshot = parseLinuxX11EwmhSnapshot(reassembled);
    expect(snapshot.windows).toHaveLength(80);
    for (const win of snapshot.windows) {
      expect(String(win.title)).not.toContain('\uFFFD');
      expect(win.title).toBe(expectedTitle);
    }
  });

  // 依据：评审 #14382 (PRRT_kwDOTgdRUs696mcW) 指出 X11 转发的远端窗口带有远端机器的 _NET_WM_PID，
  // 未核对 WM_CLIENT_MACHINE 直接读本机 /proc/<pid> 会把无关本机进程错配到远端窗口。
  // 覆盖缺口：此前无 WM_CLIENT_MACHINE 本机主机核对与远端窗口去 PID 关联测试。
  // 最小失败输入：WM_CLIENT_MACHINE="remote-server" 且 _NET_WM_PID 与本机进程 PID 4200 重合。
  // tier: unit。
  it('verifies WM_CLIENT_MACHINE against local hostnames and never associates remote X11 windows with local PIDs', () => {
    const snapshot = parseLinuxX11EwmhSnapshot(
      JSON.stringify({
        Processes: [
          {
            ProcessId: 4200,
            Name: 'local-firefox',
            CommandLine: '/usr/lib/firefox/firefox',
            Cwd: '/home/alice/secret',
          },
        ],
        Windows: [
          {
            WindowId: 0x101,
            ProcessId: 4200,
            ClientMachine: 'workstation',
            RemoteClient: false,
            Title: 'Local Browser',
            WmClass: 'Navigator.firefox',
            Left: 0,
            Top: 0,
            Width: 800,
            Height: 600,
            ZIndex: 0,
            IsVisible: true,
            IsIconic: false,
            IsOnScreen: true,
          },
          {
            WindowId: 0x202,
            // Even if a stale/foreign PID number appears alongside RemoteClient=true, parser must never bind local PID/process.
            ProcessId: 4200,
            ClientMachine: 'remote-buildbox',
            RemoteClient: true,
            Title: 'Remote xterm',
            WmClass: 'xterm.XTerm',
            Left: 50,
            Top: 50,
            Width: 640,
            Height: 480,
            ZIndex: 1,
            IsVisible: true,
            IsIconic: false,
            IsOnScreen: true,
          },
          {
            WindowId: 0x303,
            ProcessId: null,
            ClientMachine: 'remote-server',
            RemoteClient: true,
            Title: 'Forwarded GUI',
            WmClass: 'gedit.Gedit',
            Left: 80,
            Top: 80,
            Width: 700,
            Height: 500,
            ZIndex: 2,
            IsVisible: true,
            IsIconic: false,
            IsOnScreen: true,
          },
        ],
      }),
    );

    expect(snapshot.windows).toHaveLength(3);
    expect(snapshot.windows[0]).toMatchObject({
      window_id: 0x101,
      pid: 4200,
      app_name: 'local-firefox',
    });
    expect(snapshot.windows[0]).not.toHaveProperty('remote_client');

    expect(snapshot.windows[1]).toMatchObject({
      window_id: 0x202,
      app_name: 'XTerm',
      remote_client: true,
      client_machine: 'remote-buildbox',
    });
    expect(snapshot.windows[1]).not.toHaveProperty('pid');

    expect(snapshot.windows[2]).toMatchObject({
      window_id: 0x303,
      app_name: 'Gedit',
      remote_client: true,
      client_machine: 'remote-server',
    });
    expect(snapshot.windows[2]).not.toHaveProperty('pid');

    let hasPython = false;
    try {
      accessSync(LINUX_X11_EWMH_PYTHON_PATH, constants.X_OK);
      hasPython = true;
    } catch {
      hasPython = false;
    }
    if (!hasPython) return;

    const probe = [
      LINUX_X11_EWMH_SNAPSHOT_SCRIPT,
      `
assert is_local_client_machine("gx101", ["gx101"]) is True
assert is_local_client_machine("GX101.", ["gx101"]) is True
assert is_local_client_machine("gx101", ["gx101.corp.local"]) is True
assert is_local_client_machine("gx101.other.com", ["gx101.corp.local"]) is False
assert is_local_client_machine("gx101.remote.org", ["gx101"]) is False
assert is_local_client_machine("localhost", ["gx101"]) is True
assert is_local_client_machine("remote-box", ["gx101"]) is False
assert is_local_client_machine("", ["gx101"]) is False
assert is_local_client_machine(None, ["gx101"]) is False

assert resolve_local_pid(4200, "gx101", ["gx101"]) == (4200, False)
assert resolve_local_pid(4200, "remote-box", ["gx101"]) == (None, True)
assert resolve_local_pid(4200, None, ["gx101"]) == (None, False)
print("wm-client-machine-checks: ok")
`,
    ].join('\n');
    const out = execFileSync(LINUX_X11_EWMH_PYTHON_PATH, ['-I', '-B', '-c', probe, '--self-test'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    expect(out).toContain('wm-client-machine-checks: ok');
  });
});
