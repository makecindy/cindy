export type LspErrorCode =
  | 'LSP_NOT_READY'
  | 'SYMBOL_NOT_FOUND'
  | 'INVALID_POSITION'
  | 'FILE_TOO_LARGE'
  | 'LSP_TIMEOUT'
  | 'INTERNAL';

export class LspMcpError extends Error {
  constructor(
    public readonly code: LspErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LspMcpError';
  }
}

export function classifyLspError(err: unknown): { code: LspErrorCode; message: string } {
  if (err instanceof LspMcpError) {
    return { code: err.code, message: err.message };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/timeout/i.test(message)) return { code: 'LSP_TIMEOUT', message };
  if (/not found|ENOENT|spawn/i.test(message)) return { code: 'LSP_NOT_READY', message };
  return { code: 'INTERNAL', message };
}
