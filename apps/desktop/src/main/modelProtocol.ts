import { protocol, type CustomScheme } from 'electron';
import * as modelCacheStore from './modelCacheStore';

import { createLogger } from './logger';

const log = createLogger('modelProtocol');

const SCHEME = 'xdt-model';

export const modelSchemePrivilege: CustomScheme = {
  scheme: SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    bypassCSP: false,
    stream: false,
    corsEnabled: false,
  },
};

export function registerModelProtocolHandler(): void {
  protocol.handle(SCHEME, async (request) => {
    try {
      const { buffer, mimeType } = await modelCacheStore.readFile(request.url);
      const body = buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + buffer.byteLength,
      ) as ArrayBuffer;
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': mimeType,
          'Content-Length': String(buffer.byteLength),
          'Cache-Control': 'no-cache',
        },
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg = (err as Error)?.message ?? '';
      if (
        msg.includes('path out of bounds') ||
        msg.includes('invalid url') ||
        msg.includes('malformed url') ||
        msg.includes('unknown host')
      ) {
        return new Response(null, { status: 403 });
      }
      if (code === 'ENOENT') {
        return new Response(null, { status: 404 });
      }
      log.error('[xdt-model] handler error:', err);
      return new Response(null, { status: 500 });
    }
  });
}
