import { exitChangesView } from '../changes/changesParams';

export function buildNormalFileSelectionParams(
  prev: URLSearchParams,
  relPath: string,
): URLSearchParams {
  const next = exitChangesView(prev);
  next.set('file', relPath);
  next.delete('search');
  next.delete('line');
  return next;
}

export function clearConsumedSearchJumpParams(prev: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(prev);
  next.delete('search');
  next.delete('line');
  return next;
}

export function shouldConsumeStaleSearchJump(
  run: { query: string; total: number } | null,
  jumpQuery: string,
): boolean {
  return run?.query === jumpQuery && run.total === 0;
}
