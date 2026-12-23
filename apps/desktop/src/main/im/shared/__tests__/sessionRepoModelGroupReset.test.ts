import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../localDb/sessionOpening', () => ({
  openSession: vi.fn(async () => ({ row: {}, value: undefined })),
}));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '/tmp/never-used-here' },
}));
vi.mock('../../../device-link/broadcast-tap', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  maskPath: (p: string) => p,
}));
vi.mock('../../../maker-host/session-provider-store', () => ({
  setSessionProvider: vi.fn(),
}));
vi.mock('../../defaultSessionSettings', () => ({
  getImDefaultEffortFor: vi.fn(() => 'high'),
  resolveImSessionDefaults: vi.fn(async () => ({
    agentKind: 'acp',
    model: 'dsh-v1',
    effort: 'high',
    permissionMode: 'auto',
    fastMode: false,
    providerId: 'acp-plugin:dsh:dsh',
  })),
}));

let db: ReturnType<typeof drizzle>;
const account = vi.hoisted(() => ({ current: {} as object }));
vi.mock('../../../localDb/client/current', () => ({
  getDbClient: () => ({ drizzle: db }),
  getCurrentDbClientSnapshot: () => account.current,
}));

const attach = vi.hoisted(() => vi.fn());
vi.mock('../../../model-groups/startBridge', () => ({
  getModelGroupStartBridge: () => ({ attach }),
  registerModelGroupStartBridge: vi.fn(),
}));

import type { ImOrchestratorConfig } from '../types';

const { sessions } = await import('../../../localDb/schema');
const { resetSessionToDefaults } = await import('../sessionRepo');

function createTableSql(): string {
  const config = getTableConfig(sessions);
  const cols = config.columns.map((col) => {
    const parts = [`"${col.name}"`, col.getSQLType()];
    if (col.primary) parts.push('PRIMARY KEY');
    if (col.notNull) parts.push('NOT NULL');
    const dflt = col.default;
    if (dflt !== undefined && typeof dflt !== 'object') {
      parts.push(`DEFAULT ${typeof dflt === 'string' ? `'${dflt}'` : Number(dflt)}`);
    }
    return parts.join(' ');
  });
  return `CREATE TABLE "${config.name}" (${cols.join(', ')})`;
}

beforeEach(() => {
  const raw = new Database(':memory:');
  raw.exec(createTableSql());
  db = drizzle(raw);
  attach.mockClear();
});

describe('重置后的任务不继承上一轮执行留下的账号绑定', () => {
  it('重置任务时按新执行接管模型组, 不沿用旧账号', async () => {
    await resetSessionToDefaults('s-reset', {} as ImOrchestratorConfig, {
      id: 's-reset',
      agentKind: 'acp',
      workingDir: '/tmp/work',
      model: 'dsh-v1',
      effort: 'high',
      permissionMode: 'bypassPermissions',
      fastMode: false,
      sdkSessionId: null,
      providerId: 'acp-plugin:dsh:dsh',
      agentDeviceId: null,
      modelGroupStart: 'tok-reset',
    }, 'wechat');
    expect(attach).toHaveBeenCalledWith('s-reset', 'tok-reset', undefined, { freshExecution: true });
  });
});
