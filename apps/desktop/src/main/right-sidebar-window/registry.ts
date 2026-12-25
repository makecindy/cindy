const rsbWindowWebContentsIds = new Set<number>();

export function markRsbWindowWebContentsId(id: number): void {
  rsbWindowWebContentsIds.add(id);
}

export function isRsbWindowWebContentsId(id: number): boolean {
  return rsbWindowWebContentsIds.has(id);
}
