export function routeInjectedRemoteMcpApprovalsThroughCindy(
  startParams: Record<string, unknown>,
  injectedServerCount: number,
): void {
  if (injectedServerCount > 0 && startParams.permissionMode === 'auto') {
    startParams.permissionMode = 'default';
  }
}
