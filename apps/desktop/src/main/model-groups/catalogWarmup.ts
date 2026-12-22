export function warmCatalogSource(read: Promise<unknown>, onLate?: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const warm = read.then(() => {
    if (settled) onLate?.();
  }, () => undefined);
  return Promise.race([
    warm,
    new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_500); }),
  ]).finally(() => {
    settled = true;
    clearTimeout(timer);
  });
}
