export function firstRunningActivityTimes(
  previous: ReadonlyMap<string, number>,
  latest: ReadonlyMap<string, number>,
  restarted?: ReadonlySet<string>,
): ReadonlyMap<string, number> {
  if (!previous.size || !latest.size) return latest;
  if (!restarted?.size && previous.size === latest.size) {
    let unchanged = true;
    for (const key of latest.keys()) {
      if (!previous.has(key)) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return previous;
  }
  const first = new Map<string, number>();
  for (const [key, time] of latest) {
    first.set(key, restarted?.has(key) ? time : previous.get(key) ?? time);
  }
  return first;
}
