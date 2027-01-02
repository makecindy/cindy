import { PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS } from '@cindy/maker-shared/device-link-contract';

function leadingCode(message: string): string | undefined {
  const match = /^(?:\[([A-Z][A-Z0-9_]+)\]|([A-Z][A-Z0-9_]+))(?=$|[\s:])/.exec(message);
  return match?.[1] ?? match?.[2];
}

export function deviceLinkReadMessage(error: unknown): string {
  const message = error && typeof error === 'object' && 'message' in error ? error.message : error;
  return typeof message === 'string'
    ? message.replace(/^(?:Error invoking remote method '[^']+': )?(?:Error: )?/, '')
    : '';
}

export function deviceLinkReadCode(error: unknown): string | undefined {
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
  if (code && code !== 'INTERNAL') return code;
  const message = deviceLinkReadMessage(error);
  const outer = code ?? leadingCode(message);
  if (outer === 'INTERNAL') {
    const marker = leadingCode(message.replace(/^\[INTERNAL\]\s*/, ''));
    if (PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS.some((known) => marker === known)) return marker;
  }
  return outer;
}
