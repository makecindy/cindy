export function isSteerDeliveryUncertainError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /did not acknowledge within|delivery uncertain/i.test(msg);
}
