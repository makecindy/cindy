export async function finishHostShutdown(
  boundary: Promise<{ errors: unknown[] }>,
  errors: unknown[],
  stopProxy: () => Promise<unknown>,
  release: () => void,
) {
  try {
    errors.push(...(await boundary).errors);
    try { await stopProxy(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Host shutdown did not complete cleanly');
  } finally {
    release();
  }
}
