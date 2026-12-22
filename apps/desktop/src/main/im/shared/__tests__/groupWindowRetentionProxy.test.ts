import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import type { DbTransport } from '../../../localDb/client/DbTransport.js';

const h = vi.hoisted(() => ({
  sqlite: null as InstanceType<typeof import('better-sqlite3')> | null,
  client: null as { drizzle: unknown } | null,
}));

vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  maskPath: (p: string) => p,
}));
vi.mock('../../../localDb/client/current', () => ({
  getDbClient: () => h.client,
  tryGetDbClient: () => h.client,
}));

import { createDrizzleProxy } from '../../../localDb/client/drizzleProxy';
import { recordGroupWindowEntry } from '../groupWindowCore';

const PROVIDER = 'telegram-personal:proxy-bot';

function createTransport(): DbTransport {
  return {
    send: async (op: string, args?: unknown) => {
      const { sql: text, params = [] } = (args ?? {}) as { sql: string; params?: unknown[] };
      const stmt = h.sqlite!.prepare(text);
      if (op === 'query') return stmt.all(...(params as never[]));
      if (op === 'queryOne') return stmt.get(...(params as never[]));
      if (op === 'rawAll') return stmt.raw().all(...(params as never[]));
      if (op === 'rawGet') return stmt.raw().get(...(params as never[]));
      if (op === 'run' || op === 'exec') return stmt.run(...(params as never[]));
      throw new Error(`unexpected op: ${op}`);
    },
    on: () => {},
    onTerminated: () => {},
    close: async () => {},
  } as unknown as DbTransport;
}

function migrationSql(): string {
  const dir = path.resolve(__dirname, '../../../../../drizzle');
  return ['0083_', '0086_', '0087_', '0088_', '0136_']
    .map((prefix) => {
      const file = fs.readdirSync(dir).find((name) => name.startsWith(prefix));
      if (!file) throw new Error(`${prefix} migration not found`);
      return fs.readFileSync(path.join(dir, file), 'utf8');
    })
    .join('\n')
    .replaceAll('--> statement-breakpoint', ';');
}

function stats(): { b: number; n: number } {
  const row = h
    .sqlite!.prepare(
      'SELECT text_bytes AS b, row_count AS n FROM hook_group_message_stats WHERE provider = ?',
    )
    .get(PROVIDER) as { b: number; n: number } | undefined;
  return row ?? { b: 0, n: 0 };
}

beforeEach(() => {
  h.sqlite?.close();
  const sqlite = new Database(':memory:');
  sqlite.exec(migrationSql());
  h.sqlite = sqlite;
  const transport = createTransport();
  h.client = { drizzle: createDrizzleProxy(() => transport) };
});

afterEach(() => {
  h.sqlite?.close();
  h.sqlite = null;
});

describe('群历史回收(worker RPC 代理下)', () => {
  it.each([false, true])('回收真的执行了 —— 含图片标识: %s', async (withImages) => {
    const body = withImages ? '图' : 'x'.repeat(100);
    const imageRefs = withImages
      ? [
          {
            fileId: 'photo',
            name: 'image.png',
            mimeType: 'image/png',
            downloadToken: '签'.repeat(100),
          },
        ]
      : undefined;
    const rowBytes =
      Buffer.byteLength(body) + (imageRefs ? Buffer.byteLength(JSON.stringify(imageRefs)) : 0);
    const retention = { maxTextBytesPerNamespace: rowBytes * 20, maxRowsPerNamespace: 5_000_000 };
    for (let i = 0; i < 21; i += 1) {
      await recordGroupWindowEntry(
        {
          provider: PROVIDER,
          chatId: '-900',
          threadId: '',
          messageId: `p${i}`,
          author: { name: '@u' },
          text: body,
          imageRefs,
          sentAt: 1,
        },
        retention,
      );
    }

    const after = stats();
    expect(after).toEqual({ b: rowBytes * 18, n: 18 });
    expect(
      h
        .sqlite!.prepare('SELECT 1 FROM hook_group_messages WHERE provider = ? AND message_id = ?')
        .get(PROVIDER, 'p0'),
    ).toBeUndefined();
    expect(
      h
        .sqlite!.prepare('SELECT 1 FROM hook_group_messages WHERE provider = ? AND message_id = ?')
        .get(PROVIDER, 'p20'),
    ).toBeDefined();
  });
});
