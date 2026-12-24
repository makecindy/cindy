export function isLowPowerModeEnabled(): boolean {
  return false;
}

export function subscribeLowPowerMode(_listener: () => void): () => void {
  return () => undefined;
}
