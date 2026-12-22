export function isLinuxX11Session(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    platform === 'linux' &&
    env.XDG_SESSION_TYPE === 'x11' &&
    Boolean(env.DISPLAY?.trim()) &&
    !env.WAYLAND_DISPLAY &&
    !env.WAYLAND_SOCKET &&
    !env.XWAYLAND_DISPLAY
  );
}
