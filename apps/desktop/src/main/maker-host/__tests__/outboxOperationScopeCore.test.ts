import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccountOperationScope } from '../../localDb/ipc/accountRecordActionsCore.js';
import { createScopedOutbox } from '../outboxOperationScopeCore.js';

describe('scoped outbox', () => {
  let directory: string;
  const now = 1_700_000_000_000;
  const scope: AccountOperationScope = { document: {}, origin: 'document', read() {}, write() {} };

  beforeEach(() => {
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-scoped-outbox-')));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function openOutbox() {
    return createScopedOutbox({
      accountDirectory: directory,
      withMediaLock: run => run(() => {}),
      assertMediaAvailable() {},
      now: () => now,
    });
  }

  it('lists an existing empty queue', async () => {
    fs.writeFileSync(path.join(directory, 'desktop-remote-outbox.json'), JSON.stringify({ version: 1, nextSeq: 1, records: [] }));
    await expect(openOutbox().list(scope)).resolves.toEqual([]);
  });

  it('persists the first record in a new queue', async () => {
    const record = {
      kind: 'message',
      deviceId: 'device',
      sessionId: 'session',
      clientId: 'client',
      createdAt: now,
      queued: { clientId: 'client', content: 'hello', createdAt: new Date(now).toISOString() },
    };
    await expect(openOutbox().upsert(scope, record)).resolves.toMatchObject({ clientId: 'client', localSeq: 1 });
    await expect(openOutbox().list(scope)).resolves.toMatchObject([{ clientId: 'client', localSeq: 1 }]);
  });
});
