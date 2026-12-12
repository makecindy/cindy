let clientMode = false;

export function setHostClientMode(enabled: boolean): void {
  clientMode = enabled;
}

export function isHostClientMode(): boolean {
  return clientMode;
}
