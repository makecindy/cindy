export function isSuccessfulClaudeDoneEventData(data: unknown): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const done = data as { silentStop?: unknown; is_error?: unknown };
  if (done.silentStop === true) return false;
  return done.is_error !== true;
}
