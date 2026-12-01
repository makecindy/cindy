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
});
