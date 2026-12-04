/** Crash isolation and readiness checks identify device terminal windows; the mark survives destroyed/gone ordering. */
const ids = new Set<number>();
export const markDeviceTerminalWindow = (id: number): void => {
  ids.add(id);
};
export const isDeviceTerminalWindow = (id: number): boolean => ids.has(id);
