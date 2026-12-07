/** A handler can bind the particular sources it used to the HTTP projection.
 * These synchronous checks are process-local and never alter the IPC context. */
const checks = new WeakMap<object, Set<() => boolean>>();

export function addHostIpcReplyCheck(context: object, check: () => boolean): void {
  let registered = checks.get(context);
  if (!registered) checks.set(context, registered = new Set());
  registered.add(check);
}

export function getHostIpcReplyChecks(context: object) {
  return checks.get(context);
}
