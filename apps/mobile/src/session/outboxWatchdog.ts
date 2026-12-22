export function createOutboxWatchdog(run: () => void, intervalMs: number) {
  let timer: ReturnType<typeof setInterval> | undefined;
  return (needed: boolean) => {
    if (needed === (timer !== undefined)) return;
    if (needed) {
      timer = setInterval(run, intervalMs);
    } else {
      clearInterval(timer);
      timer = undefined;
    }
  };
}
