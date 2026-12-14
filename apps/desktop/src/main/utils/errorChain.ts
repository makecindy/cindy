const MAX_CAUSE_DEPTH = 4;

function describeSingle(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const code = (err as NodeJS.ErrnoException).code;
  let part = err.message || (code ? String(code) : err.name);
  if (code && err.message && !err.message.includes(String(code))) part += ` (${code})`;
  return part;
}

export function describeErrorChain(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    let part = describeSingle(current);
    if (current instanceof AggregateError && current.errors.length > 0) {
      part += ` [${current.errors.map(describeSingle).filter(Boolean).join('; ')}]`;
    }
    parts.push(part);
    current = current.cause;
  }
  return parts.filter(Boolean).join(' <- ');
}
