import { describe, expect, it } from 'vitest';
import { isLinuxX11Session } from '../linuxX11Session';

describe('isLinuxX11Session', () => {
  const x11 = { XDG_SESSION_TYPE: 'x11', DISPLAY: ':91' };

  it('requires Linux and an explicit X11 session with a display', () => {
    expect(isLinuxX11Session('linux', x11)).toBe(true);
    expect(isLinuxX11Session('darwin', x11)).toBe(false);
    expect(isLinuxX11Session('linux', { DISPLAY: ':91' })).toBe(false);
    expect(isLinuxX11Session('linux', { XDG_SESSION_TYPE: 'x11' })).toBe(false);
    expect(isLinuxX11Session('linux', { ...x11, DISPLAY: '  ' })).toBe(false);
  });

  it.each([
    { XDG_SESSION_TYPE: 'wayland' },
    { WAYLAND_DISPLAY: 'wayland-0' },
    { WAYLAND_SOCKET: '3' },
    { XWAYLAND_DISPLAY: ':91' },
  ])('rejects Wayland and XWayland markers even with DISPLAY (%j)', (env) => {
    expect(isLinuxX11Session('linux', { ...x11, ...env })).toBe(false);
  });
});
