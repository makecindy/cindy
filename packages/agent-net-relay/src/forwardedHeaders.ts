import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';

export function forwardedHeaders(req: IncomingMessage): IncomingHttpHeaders {
  const headers = { ...req.headers };
  delete headers.trailer;
  return headers;
}
