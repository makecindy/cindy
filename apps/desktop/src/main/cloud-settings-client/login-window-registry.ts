const ids = new Set<number>();
export const markCloudLoginWindow = (id: number): void => {
  ids.add(id);
};
export const isCloudLoginWindow = (id: number): boolean => ids.has(id);
