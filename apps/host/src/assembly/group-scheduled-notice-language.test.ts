import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMainI18n } from '../../../desktop/src/main/i18n.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGroupEntry } from '../agent/group-entry.ts';

test('a scheduled group push from Host explains skipped files in the app language', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-group-notice-'));
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  const outside = path.join(dir, 'outside.pdf');
  fs.writeFileSync(outside, 'pdf');
  configureAppDataDir(path.join(dir, 'app-data'));
  configureHostOwner({ userDataDir: dir, ownerId: 'owner-a' });
  const layout = hostRuntimeLayout();
  const handle = await openOwnerDatabase({ userDataDir: dir, ownerId: 'owner-a', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: handle.db, drizzle: handle.drizzle, dispose: async () => { handle.db.close(); } });
  setCurrentDbClient(database, 'owner-a');
  await database.drizzle.insert(sessions).values({ id: 'task', title: 'task', workingDir: work, createdAt: 1, updatedAt: 1 });

  const self = { id: randomUUID(), kind: 'human', name: 'Chris' };
  const roomId = randomUUID();
  const posted: Array<{ content: Array<{ type: string; text?: string }> }> = [];
  const english = createMainI18n(() => ['en-US']);
  const ports = {
    endpoint: () => 'https://chat.example.test',
    captureAccess: () => () => {}, profileHoldGeneration: () => 0, profileHeld: () => false,
    translate: (key: string) => english.t(key),
    async request(route: string, _signal: AbortSignal, method?: string, body?: unknown) {
      if (route === '/me') return { actor: self, deviceId: 'device-1', capabilities: {} };
      if (route === '/actors') return [self];
      if (route === `/conversations/${roomId}/snapshot`) return { cursor: '0', messages: [],
        members: [{ ...self, nickname: 'Chris', state: 'joined', role: 'owner' }],
        room: { id: roomId, kind: 'group', name: 'Launch', topic: '', description: '', state: 'joined', role: 'owner',
          response_mode: 'mentioned', speaking_mode: 'auto', revision: 1, archived: false, dissolved_at: null, latest_seq: '0' } };
      if (method === 'POST' && route === `/conversations/${roomId}/messages`) {
        posted.push(body as typeof posted[number]);
        return { id: randomUUID(), seq: '1' };
      }
      throw new Error(`Unexpected route: ${method ?? 'GET'} ${route}`);
    },
  };
  const entry = createHostGroupEntry(ports as unknown as Parameters<typeof createHostGroupEntry>[0]);
  t.after(async () => {
    entry.dispose();
    clearCurrentDbClient();
    await database.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await entry.agentTools.postScheduledGroupMessage({ groupId: roomId, actorId: self.id, operationId: 'op-1',
    text: `Daily report: [outside.pdf](${outside})`, turn: { sessionId: 'task', workingDir: work } } as never);
  const text = posted[0]?.content[0]?.text ?? '';
  assert.equal(text, 'Files outside the working directory were not attached.\n\nDaily report: outside.pdf');
});
