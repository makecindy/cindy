const checks = new WeakMap<object, Set<() => boolean>>();

export function addHostIpcReplyCheck(context: object, check: () => boolean): void {
  let registered = checks.get(context);
  if (!registered) checks.set(context, registered = new Set());
  registered.add(check);
}

export function getHostIpcReplyChecks(context: object) {
  return checks.get(context);
}
