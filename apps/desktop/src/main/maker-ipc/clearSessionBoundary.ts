export function resolveClearSessionBoundary(params: {
  clearedAt?: string;
  isRemoteInvoke: boolean;
  nowMs?: number;
}): string | number {
  const nowMs = params.nowMs ?? Date.now();
  if (params.isRemoteInvoke) {
    return nowMs;
  }
  return params.clearedAt ?? nowMs;
}
