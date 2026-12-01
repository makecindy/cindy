import { describe, expect, it } from 'vitest';

import {
  isLinuxX11EwmhSession,
  LINUX_X11_EWMH_FALLBACK_SOURCE,
  LINUX_X11_EWMH_PYTHON_PATH,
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
});
