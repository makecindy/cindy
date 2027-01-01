import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { z } from 'zod';
import { getClientEndpoint } from '../clientEndpointsService.js';

export function getDesktopChatServerEndpoint(): string {
  if (process.env.XDT_ISOLATED === '1' && !app.isPackaged) {
    const file = path.join(app.getPath('userData'), 'chat-server-dev.json');
    if (existsSync(file)) {
      return z.object({ baseUrl: z.literal('http://127.0.0.1:3018'), auth: z.literal('cindy') }).strict()
        .parse(JSON.parse(readFileSync(file, 'utf8'))).baseUrl;
    }
  }
  return getClientEndpoint('chatApiBaseUrl');
}
