import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import {
  COMPACT_STILL_TOO_LARGE_MARKER,
} from '../../../desktop/src/main/maker-ipc/companionRequestTooLargeRecovery.js';
import { createSessionStderrOptions } from '../../../desktop/src/main/maker-ipc/sessionRequest.js';
import { UI_ACTION_TRIGGER_PREFIX } from '../../../desktop/src/shared/interruptedTurn.js';
import { MESSAGE_METADATA_REFRESH } from '../events.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostContextRecoveryRollover } from './context-recovery-assembly.ts';
import { createHostAgentHandoffPending } from './handoff-pending.ts';
import { createInputQueue } from './input-queue.mjs';

const quiet = { info() {}, warn() {}, error() {} };
const layout = hostRuntimeLayout();
const REQUEST_TOO_LARGE_ERROR = '413 {"error":{"type":"request_too_large","message":"request body exceeds limit"}}';
const RECOVERED_TOO_LARGE_ERROR =
  '413 {"error":{"type":"proxy_error","reason":"recovered_body_too_large","message":"request body too large: >40000000 bytes exceeds proxy limit of 33554432 bytes"}}';

async function createCompanionCompactFixture(t: test.TestContext, opts: {
  source?: string;
  agentKind?: string;
  hasLiveSession?: boolean;
  needsRollover?: boolean;
  isTurnRunning?: boolean;
  compactImpl?: (instructions?: string, beforeDelivery?: () => Promise<void>) => Promise<unknown>;
  manualCompactSupported?: boolean;
  seedPriorRebuildWithoutProgress?: boolean;
  checkTurnProvider?: (live: unknown) => Promise<void>;
  onGetSession?: (callIndex: number) => void;
  resolveHandoffWindow?: () => Promise<number | null>;
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-companion-413-'));
  const opened = await openOwnerDatabase({
    userDataDir: dir,
    ownerId: 'owner-companion-413',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => { opened.db.close(); },
  });
  setCurrentDbClient(client, 'owner-companion-413');

  const events: Array<Record<string | symbol, unknown>> = [];
  const handoffs = createHostAgentHandoffPending({
    getOwner: getCurrentDbClientSnapshot,
    publish: event => events.push(event),
    log: quiet,
  });

  const sessionId = 'companion-pi-413';
  const now = Date.now();
  const dbSource = opts.source ?? 'bot';
  const dbAgentKind = opts.agentKind ?? 'pi';
  opened.db.prepare(
    `INSERT INTO sessions (id, title, working_dir, source, agent_kind, provider_id, model, sdk_session_id, status, context_tokens, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(sessionId, 'Companion Chat', dir, dbSource, dbAgentKind, 'xd', 'test-model', 'pi-native-1', 'active', 120_000, now, now);
  if (dbSource === 'bot') {
    opened.db.prepare(
      `INSERT INTO bot_profiles (id, display_name, status, canonical_session_id, created_at, updated_at)
       VALUES (?, ?, 'active', ?, ?, ?)`,
    ).run('bot-companion-1', 'Companion Bot', sessionId, now, now);
    opened.db.prepare(
      `INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at)
       VALUES (?, ?, ?, 'canonical', ?)`,
    ).run('link-companion-1', 'bot-companion-1', sessionId, now);
  }

  opened.db.prepare(
    `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('msg-u1', sessionId, 'user-1', 'user', 'Please continue our long companion conversation', now + 1);
  if (opts.seedPriorRebuildWithoutProgress) {
    opened.db.prepare(
      `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'msg-e0',
      sessionId,
      'err-413-prev',
      'error',
      JSON.stringify({ message: RECOVERED_TOO_LARGE_ERROR, sdkError: RECOVERED_TOO_LARGE_ERROR, diagnosticOnly: true }),
      now + 2,
    );
    opened.db.prepare(
      `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'msg-rb1',
      sessionId,
      'rebuild-1',
      'context_rebuild',
      JSON.stringify({ sourceUserClientId: 'user-1' }),
      now + 3,
    );
    opened.db.prepare(
      `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('msg-cont', sessionId, 'continue-1', 'user', `${UI_ACTION_TRIGGER_PREFIX} continue`, now + 4);
    opened.db.prepare(
      `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'msg-e1',
      sessionId,
      'err-413',
      'error',
      JSON.stringify({ message: RECOVERED_TOO_LARGE_ERROR, sdkError: RECOVERED_TOO_LARGE_ERROR }),
      now + 5,
    );
  } else {
    opened.db.prepare(
      `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('msg-a1', sessionId, 'asst-1', 'assistant', 'Here is a long earlier response', now + 2);
    opened.db.prepare(
      `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'msg-e1',
      sessionId,
      'err-413',
      'error',
      JSON.stringify({ message: REQUEST_TOO_LARGE_ERROR, sdkError: REQUEST_TOO_LARGE_ERROR }),
      now + 3,
    );
  }

  let compactCalls = 0;
  let closeCalls = 0;
  let createCalls = 0;
  const liveSession = opts.hasLiveSession === false ? null : {
    id: sessionId,
    agentKind: dbAgentKind,
    generation: 1,
    instanceId: 'live-1',
    capabilities: { manualCompact: { supported: opts.manualCompactSupported ?? true } },
    isTurnRunning: () => opts.isTurnRunning ?? false,
    getUsageSnapshot: () => ({ contextTokens: 120_000, contextWindow: 200_000, needsRollover: opts.needsRollover ?? false }),
    compactSession: async (instructions?: string, beforeDelivery?: () => Promise<void>) => {
      compactCalls += 1;
      if (opts.compactImpl) return opts.compactImpl(instructions, beforeDelivery);
      await beforeDelivery?.();
      throw new Error(`pi compact failed: ${REQUEST_TOO_LARGE_ERROR}`);
    },
    onEvent: () => () => {},
    send: async () => {},
    abort: async () => {},
  };

  let currentLive: typeof liveSession = liveSession;
  let getSessionCalls = 0;
  const maker = {
    getSession: (id: string) => {
      if (id === sessionId) {
        getSessionCalls += 1;
        opts.onGetSession?.(getSessionCalls);
        return currentLive;
      }
      return undefined;
    },
    closeSession: async (id: string) => {
      if (id === sessionId) {
        closeCalls += 1;
        currentLive = null;
      }
    },
    createSession: async () => {
      createCalls += 1;
      throw new Error('createSession should not be called during cold companion 413 rebuild');
    },
  };

  const persistMessage = async (sid: string, input: { clientId: string; role: string; content: unknown; agentMeta?: unknown }) => {
    const id = `db-${input.clientId}`;
    const contentStr = typeof input.content === 'string' ? input.content : JSON.stringify(input.content);
    const metaStr = input.agentMeta === undefined ? null : JSON.stringify(input.agentMeta);
    opened.db.prepare(
      `INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, sid, input.clientId, input.role, contentStr, metaStr, Date.now());
    return { id, sessionId: sid, clientId: input.clientId, role: input.role, content: contentStr };
  };

  const queue = createInputQueue({
    getMaker: () => maker,
    hub: { publish: (event: Record<string | symbol, unknown>) => events.push(event) },
    persistMessage,
    pendingHandoff: handoffs,
    readSession: async (id: string) => {
      const [row] = await opened.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
      if (!row) return null;
      return {
        id: row.id,
        status: row.status,
        source: row.source,
        agentKind: row.agentKind,
        model: row.model,
        workingDir: row.workingDir,
        providerId: row.providerId,
        permissionMode: 'ask',
        planModeEnabled: false,
      };
    },
    isContextRecoveryOpen: () => true,
    checkTurnProvider: opts.checkTurnProvider,
    createContextRecoveryRollover: (runtime: Parameters<typeof createHostContextRecoveryRollover>[1]) =>
      createHostContextRecoveryRollover({
        getMaker: () => maker as unknown as ReturnType<Parameters<typeof createHostContextRecoveryRollover>[0]['getMaker']>,
        persistMessage: persistMessage as unknown as Parameters<typeof createHostContextRecoveryRollover>[0]['persistMessage'],
        publish: event => events.push(event),
        buildCreateOptsWithStderr: createSessionStderrOptions(quiet),
        readSessionExtraDirsFromDb: async () => [],
        readSessionWritableDirsFromDb: async () => [],
        codexHistory: {
          readCodexThreadStorageReadOnly: async () => undefined,
          classifyCodexHistoryOversized: async () => 'unknown',
        },
        ...(opts.resolveHandoffWindow ? { resolveHandoffWindow: opts.resolveHandoffWindow } : {}),
        pendingHandoff: handoffs,
        log: quiet,
      }, runtime),
    log: quiet,
  });

  t.after(async () => {
    await queue.dispose();
    clearCurrentDbClient();
    await client.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const readMessages = (role?: string) =>
    (role
      ? opened.db.prepare('SELECT client_id, role, content FROM messages WHERE session_id = ? AND role = ? ORDER BY rowid').all(sessionId, role)
      : opened.db.prepare('SELECT client_id, role, content FROM messages WHERE session_id = ? ORDER BY rowid').all(sessionId)
    ) as Array<{ client_id: string; role: string; content: string }>;

  return {
    sessionId,
    queue,
    events,
    handoffs,
    opened,
    readMessages,
    getCompactCalls: () => compactCalls,
    getCloseCalls: () => closeCalls,
    getCreateCalls: () => createCalls,
  };
}

test('Host compactControl recovers an oversized Pi companion session via text handoff rebuild when native compact fails with 413', async (t) => {
  const f = await createCompanionCompactFixture(t);
  const result = await f.queue.compactControl(f.sessionId, undefined, async () => {}, async () => {}, () => {});
  assert.deepEqual(result, { tokensBefore: 120_000, estimatedTokensAfter: 0 });
  assert.equal(f.getCompactCalls(), 1);
  assert.equal(f.getCloseCalls(), 1);

  const rebuildRows = f.readMessages('context_rebuild');
  assert.equal(rebuildRows.length, 1);
  const pendingHandoff = await f.handoffs.peek(f.sessionId);
  assert.ok(pendingHandoff && pendingHandoff.length > 0);

  const errorRows = f.readMessages('error');
  assert.equal(errorRows.length, 1);
  assert.equal(JSON.parse(errorRows[0].content).diagnosticOnly, true);
  assert.ok(
    f.events.some(e => e.type === 'message_created' && e.sessionId === f.sessionId && e[MESSAGE_METADATA_REFRESH] === true),
  );
});

test('Host compactControl rebuilds a cold or needsRollover companion session directly without resuming bloated runtime', async (t) => {
  for (const mode of [{ hasLiveSession: false }, { hasLiveSession: true, needsRollover: true }]) {
    const f = await createCompanionCompactFixture(t, mode);
    const result = await f.queue.compactControl(f.sessionId, undefined, async () => {}, async () => {}, () => {});
    assert.deepEqual(result, { tokensBefore: 120_000, estimatedTokensAfter: 0 });
    assert.equal(f.getCompactCalls(), 0);
    assert.equal(f.getCreateCalls(), 0);
    assert.equal(f.readMessages('context_rebuild').length, 1);
    assert.equal(JSON.parse(f.readMessages('error')[0].content).diagnosticOnly, true);
  }
});

test('Host compactControl uses native compact when effective and falls back to rebuild when native compact is noop', async (t) => {
  const effective = await createCompanionCompactFixture(t, {
    compactImpl: async (_instructions, beforeDelivery) => {
      await beforeDelivery?.();
      return { tokensBefore: 120_000, estimatedTokensAfter: 25_000 };
    },
  });
  const okResult = await effective.queue.compactControl(effective.sessionId, 'focus', async () => {}, async () => {}, () => {});
  assert.deepEqual(okResult, { tokensBefore: 120_000, estimatedTokensAfter: 25_000 });
  assert.equal(effective.getCompactCalls(), 1);
  assert.equal(effective.readMessages('context_rebuild').length, 0);
  assert.equal(JSON.parse(effective.readMessages('error')[0].content).diagnosticOnly, true);

  const noop = await createCompanionCompactFixture(t, {
    compactImpl: async (_instructions, beforeDelivery) => {
      await beforeDelivery?.();
      return { noop: true };
    },
  });
  const rebuilt = await noop.queue.compactControl(noop.sessionId, undefined, async () => {}, async () => {}, () => {});
  assert.deepEqual(rebuilt, { tokensBefore: 120_000, estimatedTokensAfter: 0 });
  assert.equal(noop.getCompactCalls(), 1);
  assert.equal(noop.readMessages('context_rebuild').length, 1);
  assert.equal(JSON.parse(noop.readMessages('error')[0].content).diagnosticOnly, true);
});

test('Host compactControl still fences native compact delivery on the session owner when the caller passes no delivery guard', async (t) => {
  let ownerLost = false;
  const fixture = await createCompanionCompactFixture(t, {
    compactImpl: async (_instructions, beforeDelivery) => {
      ownerLost = true;
      await beforeDelivery?.();
      return { tokensBefore: 120_000, estimatedTokensAfter: 25_000 };
    },
  });
  await assert.rejects(
    fixture.queue.compactControl(fixture.sessionId, undefined, async () => {
      if (ownerLost) throw new Error('OWNER_CHANGED');
    }, undefined, () => {}),
    /OWNER_CHANGED/,
  );
  assert.equal(fixture.readMessages('context_rebuild').length, 0);
});

test('Host compactControl surfaces a provider check rejection instead of rebuilding the companion session', async (t) => {
  const fixture = await createCompanionCompactFixture(t, {
    checkTurnProvider: async () => { throw new Error('PROVIDER_UNAVAILABLE'); },
  });
  await assert.rejects(
    fixture.queue.compactControl(fixture.sessionId, undefined, async () => {}, async () => {}, () => {}),
    /PROVIDER_UNAVAILABLE/,
  );
  assert.equal(fixture.getCompactCalls(), 0);
  assert.equal(fixture.readMessages('context_rebuild').length, 0);
  assert.equal(fixture.readMessages('error').some(row => JSON.parse(row.content).diagnosticOnly === true), false);
});

test('Host compactControl blocks repeated 413 recovery immediately after a prior rebuild without progress', async (t) => {
  const f = await createCompanionCompactFixture(t, { seedPriorRebuildWithoutProgress: true });
  await assert.rejects(
    f.queue.compactControl(f.sessionId, undefined, async () => {}, async () => {}, () => {}),
    (error: unknown) => error instanceof Error && error.message.includes(COMPACT_STILL_TOO_LARGE_MARKER),
  );
  assert.equal(f.getCompactCalls(), 0);
  assert.equal(f.readMessages('context_rebuild').length, 1);
  const latestErr = f.readMessages('error').at(-1);
  assert.ok(latestErr);
  assert.equal(JSON.parse(latestErr.content).diagnosticOnly, undefined);
});

test('Host compactControl keeps non-companion Pi tasks on normal compact path and respects SESSION_RUNNING and guard errors', async (t) => {
  const desktopTask = await createCompanionCompactFixture(t, { source: 'desktop' });
  await assert.rejects(
    desktopTask.queue.compactControl(desktopTask.sessionId, undefined, async () => {}, async () => {}, () => {}),
    /pi compact failed: 413/,
  );
  assert.equal(desktopTask.readMessages('context_rebuild').length, 0);

  const running = await createCompanionCompactFixture(t, { isTurnRunning: true });
  await assert.rejects(
    running.queue.compactControl(running.sessionId, undefined, async () => {}, async () => {}, () => {}),
    { code: 'SESSION_RUNNING' },
  );
  assert.equal(running.readMessages('context_rebuild').length, 0);

  const deliveryGuarded = await createCompanionCompactFixture(t);
  await assert.rejects(
    deliveryGuarded.queue.compactControl(
      deliveryGuarded.sessionId,
      undefined,
      async () => {},
      async () => { throw new Error('OWNER_CHANGED'); },
      () => {},
    ),
    /OWNER_CHANGED/,
  );
  assert.equal(deliveryGuarded.readMessages('context_rebuild').length, 0);
  assert.equal(JSON.parse(deliveryGuarded.readMessages('error')[0].content).diagnosticOnly, undefined);

  const held = await createCompanionCompactFixture(t);
  held.queue.holdForDesktop('desktop holds profile');
  await assert.rejects(
    held.queue.compactControl(held.sessionId, undefined, async () => {}, async () => {}, () => {}),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(held.readMessages('context_rebuild').length, 0);
});

test('Host compactControl aborts fallback rebuild before closeSession or commitRebuild when grant is revoked or profile is held', async (t) => {
  let grantValidBeforeClose = true;
  let inRebuild = false;
  const beforeClose = await createCompanionCompactFixture(t, {
    compactImpl: async (_instructions, beforeDelivery) => {
      await beforeDelivery?.();
      inRebuild = true;
      throw new Error(`pi compact failed: ${REQUEST_TOO_LARGE_ERROR}`);
    },
    onGetSession: () => {
      if (inRebuild) grantValidBeforeClose = false;
    },
  });
  await assert.rejects(
    beforeClose.queue.compactControl(
      beforeClose.sessionId,
      undefined,
      async () => {},
      async () => {},
      () => {
        if (!grantValidBeforeClose) {
          throw Object.assign(new Error('GRANT_LOST_IN_PREPARE_BEFORE_CLOSE'), { code: 'PRECONDITION_FAILED' });
        }
      },
    ),
    /GRANT_LOST_IN_PREPARE_BEFORE_CLOSE/,
  );
  assert.equal(beforeClose.getCloseCalls(), 0);
  assert.equal(beforeClose.readMessages('context_rebuild').length, 0);
  assert.equal(await beforeClose.handoffs.peek(beforeClose.sessionId), null);
  assert.equal(JSON.parse(beforeClose.readMessages('error')[0].content).diagnosticOnly, undefined);

  let holdBeforeCommit: (() => void) | null = null;
  const beforeCommit = await createCompanionCompactFixture(t, {
    resolveHandoffWindow: async () => {
      holdBeforeCommit?.();
      return 200_000;
    },
  });
  holdBeforeCommit = () => {
    beforeCommit.queue.holdForDesktop('desktop took profile during window resolution');
  };
  await assert.rejects(
    beforeCommit.queue.compactControl(beforeCommit.sessionId, undefined, async () => {}, async () => {}, () => {}),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(beforeCommit.readMessages('context_rebuild').length, 0);
  assert.equal(await beforeCommit.handoffs.peek(beforeCommit.sessionId), null);
  assert.equal(JSON.parse(beforeCommit.readMessages('error')[0].content).diagnosticOnly, undefined);
});
