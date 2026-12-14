export function localDbFatalDetailsText(error: { code?: string; message?: string } | undefined): string {
  return [error?.code, error?.message].filter(Boolean).join('\n');
}
