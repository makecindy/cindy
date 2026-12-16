export type MemoryToolErrorCode =
  | 'PRECONDITION_FAILED'
  | 'MAKER_MEMORY_NOT_READY'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'INVALID_PARAMS'
  | 'INTERNAL';

export interface MemoryToolError {
  code: MemoryToolErrorCode;
  reason?: 'HOST_PROFILE_RELEASE_FAILED';
  message: string;
}

export function classifyMemoryError(err: unknown): MemoryToolError {
  if (err instanceof Error && 'code' in err && err.code === 'PRECONDITION_FAILED'
    && 'reason' in err && err.reason === 'HOST_PROFILE_RELEASE_FAILED') {
    return { code: err.code, reason: err.reason, message: '' };
  }
  const message = err instanceof Error ? err.message : String(err);
  const tag = message.match(/^memory:([a-z-]+)\s/);
  if (tag) {
    const code = tag[1];
    if (code === 'not-found') return { code: 'NOT_FOUND', message };
    if (code === 'already-exists') return { code: 'ALREADY_EXISTS', message };
    if (
      code === 'invalid-scope' ||
      code === 'invalid-type' ||
      code === 'invalid-slug' ||
      code === 'invalid-frontmatter' ||
      code === 'invalid-filename' ||
      code === 'description-too-long' ||
      code === 'title-too-long' ||
      code === 'description-has-newline' ||
      code === 'shard-too-large' ||
      code === 'path-traversal' ||
      code === 'ambiguous-address' ||
      code === 'index-too-large'
    ) {
      return { code: 'INVALID_PARAMS', message };
    }
    if (code === 'io-error') return { code: 'INTERNAL', message };
    if (code === 'not-ready') return { code: 'MAKER_MEMORY_NOT_READY', message };
  }
  if (/manager not (?:available|ready|injected)|memory disabled/i.test(message)) {
    return { code: 'MAKER_MEMORY_NOT_READY', message };
  }
  return { code: 'INTERNAL', message };
}
