import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import {
  listPrRefs, managePrRefs, recordPrRefsForCards, recordPrRefsForMessage, trackCardPrRefs,
} from '../../../desktop/src/main/git-context/prRefsStore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { ghostCards, messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createInputQueue } from './input-queue.mjs';

const TASK = 'card-task';
const cardRow = (callId: string, pr: number | null) => ({
  callId, ghostId: 'cindy-github', sessionId: TASK, height: 1, v: 1, updatedAt: 1,
  html: pr === null ? '<div>checking</div>' : `<div data-ghost-pr-status="example/repo#${pr}"></div>`,
});
const resultRow = (id: string, callId: string, createdAt: number) => ({
  id, clientId: id, sessionId: TASK, role: 'tool_result' as const, createdAt,
  content: JSON.stringify({ ok: true, xdt_card_id: callId }),
});

test('a card written while the desktop held the profile registers its PR after the Host takes it back', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-card-pr-return-'));
  const layout = hostRuntimeLayout();
  const open = () => openOwnerDatabase({
    userDataDir: root, ownerId: 'owner', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const db = await open();
  const client = createDbClientForHandle({ db: db.db, drizzle: db.drizzle, dispose: async () => { db.db.close(); } });
  setCurrentDbClient(client, 'owner');
  const queue = createInputQueue({ getMaker: () => null, hub: { publish() {} } });
  t.after(async () => {
    await queue.dispose();
    clearCurrentDbClient(client);
    await client.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  client.drizzle.insert(sessions).values({
    id: TASK, status: 'active', title: 'Cards', agentKind: 'cc', workingDir: root,
    workspaceKind: 'dialogue', createdAt: 1, updatedAt: 1,
  }).run();
  const own = resultRow('own', 'card-own', 10);
  client.drizzle.insert(ghostCards).values(cardRow('card-own', 1)).run();
  client.drizzle.insert(messages).values(own).run();
  await recordPrRefsForMessage(own);
  await recordPrRefsForCards(TASK);
  assert.deepEqual((await listPrRefs(TASK)).map(ref => ref.prNumber), [1]);

  queue.holdForDesktop('desktop is open');
  const desktop = await open();
  desktop.drizzle.insert(ghostCards).values(cardRow('card-desktop', null)).run();
  desktop.drizzle.insert(messages).values(resultRow('desktop', 'card-desktop', 20)).run();
  desktop.db.close();
  assert.equal(await queue.releaseDesktopHold(), true);

  const declared = cardRow('card-desktop', 2);
  client.drizzle.update(ghostCards).set({ html: declared.html }).where(eq(ghostCards.callId, declared.callId)).run();
  trackCardPrRefs(declared);
  await managePrRefs(TASK, { action: 'list' }, async () => {});
  assert.deepEqual((await listPrRefs(TASK)).map(ref => [ref.prNumber, ref.lastSeenAt]), [[2, 20], [1, 10]]);
});
