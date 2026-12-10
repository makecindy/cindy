const ids = new Set<number>();
export const markDeviceTerminalWindow = (id: number): void => {
  ids.add(id);
};
export const isDeviceTerminalWindow = (id: number): boolean => ids.has(id);
