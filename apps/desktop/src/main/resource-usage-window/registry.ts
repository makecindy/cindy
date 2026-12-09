const resourceUsageWebContentsIds = new Set<number>();

export function markResourceUsageWebContentsId(id: number): void {
  resourceUsageWebContentsIds.add(id);
}

export function isResourceUsageWebContentsId(id: number): boolean {
  return resourceUsageWebContentsIds.has(id);
}
