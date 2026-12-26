export function isSteerDeliveryUncertainError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'PI_RPC_TIMEOUT' && 'commandType' in err) {
    return err.commandType === 'steer' || err.commandType === 'prompt';
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /did not acknowledge within|delivery uncertain/i.test(msg)
    || /^(?:\[INTERNAL\] )?pi rpc timeout after \d+ms: (?:steer|prompt)$/.test(msg);
}
