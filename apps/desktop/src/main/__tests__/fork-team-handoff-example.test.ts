import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, it, vi } from 'vitest';
import { withCrossProcessLock } from '../device-link/crossProcessLock';
import { openAcpSession } from '../../../../../packages/maker-core/src/agents/acp/session';
import type { AcpLineTransport } from '../../../../../packages/maker-core/src/agents/acp/line-transport';
import { forkSessionAtMessage } from '../maker-orchestration/fork.desktop';
import { forkRequestCapabilities, runForkRequest } from '../maker-orchestration/fork-request';
import { findPendingAgentHandoff, markLatestAgentHandoffConsumedWithPorts } from '../localDb/agentHandoffPendingQueries';
import { createAgentHandoffPending } from '../maker-ipc/agentHandoffPending';
import { estimateHandoffTokens, prependHandoffToUserMessage } from '../maker-ipc/agentHandoff';
import { createBetterSqliteDatabase } from '../localDb/betterSqliteFactory';
import { runMigrationReplay } from '../localDb/migrationRunner';
import { createDbClientForHandle } from '../localDb/client/createDbClientForHandle';
import * as schema from '../localDb/schema';

let receiptDir: string;
vi.mock('../userDataPath', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../userDataPath')>()),
  getUserDataDir: () => receiptDir,
}));
vi.mock('../ownerContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ownerContext')>()),
  activeDataOwnerId: () => 'example-owner',
  ownerGeneration: () => 1,
  isOwnerBoundaryPending: () => false,
  ownerScopedPath: (...parts: string[]) => path.join(receiptDir, ...parts),
}));

let client: ReturnType<typeof createDbClientForHandle>;
vi.mock('../localDb/client/current', () => ({ getDbClient: () => client }));
vi.mock('../maker-host', () => ({ getPluginRegistry: () => ({ isEnabled: () => true }) }));
vi.mock('../model-groups/sessionBindings', () => ({ readModelGroupSessionBinding: () => null }));
vi.mock('../maker-host/session-context-budget-store', () => ({
  copySessionContextWindowBudget: () => null,
  readSessionContextWindowBudget: () => null,
  pruneSessionContextWindowBudget: () => false,
}));

function localAgent(known: Map<string, string>) {
  const prompts: { sessionId: string; text: string; answer: string }[] = [];
  const open = async (cwd: string, resumeSessionId?: string) => {
    let emit = (line: string) => {
      void line;
    };
    const transport: AcpLineTransport = {
      onLine(f) {
        emit = f;
        return () => {};
      },
      onClose() {
        return () => {};
      },
      async close() {},
      write(line) {
        const { method, id, params } = JSON.parse(line);
        if (id === undefined) return;
        let result: unknown;
        if (method === 'initialize')
          result = {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { resume: {} } },
            authMethods: [],
          };
        else if (method === 'session/new') result = { sessionId: randomUUID() };
        else if (method === 'session/resume') result = {};
        else if (method === 'session/prompt') {
          const text = params.prompt.map((part: { text?: string }) => part.text ?? '').join('\n');
          const answer =
            text.match(/决定编号=(TOK-[a-f0-9-]+)/)?.[1] ??
            known.get(params.sessionId) ??
            'unknown';
          known.set(params.sessionId, answer);
          prompts.push({ sessionId: params.sessionId, text, answer });
          queueMicrotask(() =>
            emit(
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: answer },
                  },
                },
              }),
            ),
          );
          result = { stopReason: 'end_turn' };
        } else throw new Error('Unexpected ACP method ' + method);
        queueMicrotask(() => emit(JSON.stringify({ jsonrpc: '2.0', id, result })));
      },
    };
    return openAcpSession({
      cwd,
      transport,
      clientInfo: { name: 'fork-example', version: '1' },
      resumeSessionId,
    });
  };
  return { prompts, open };
}

it.each([false, true])(
  'compares manual and team ACP inputs at the same cutoff (long history: %s)',
  async (longHistory) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fork-handoff-example-')));
    receiptDir = dir;
    const db = createBetterSqliteDatabase(path.join(dir, 'example.db'));
    try {
      db.loadExtension(
        process.env.CINDY_TEST_VEC_PATH ??
          path.resolve(
            'native/sqlite-vec',
            process.platform + '-' + process.arch,
            process.platform === 'darwin'
              ? 'vec0.dylib'
              : process.platform === 'win32'
                ? 'vec0.dll'
                : 'vec0.so',
          ),
      );
      runMigrationReplay(db, { drizzleDir: path.resolve('drizzle') });
      client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
      const roles = ['lead', 'reviewer', 'designer'];
      const tokens = roles.map(() => 'TOK-' + randomUUID());
      const future = 'FUTURE-' + randomUUID();
      const late = 'late-member';
      const addSession = (id: string, role: string) =>
        db
          .prepare(
            "INSERT INTO sessions(id,working_dir,agent_kind,model,provider_id,sdk_session_id,orca_role,created_at,updated_at) VALUES(?,?,'acp','fixture-model','acp-plugin:antigravity:agy',?,?,1,1)",
          )
          .run(id, dir, 'source-' + id, role);
      let stamp = Date.now() + 1000;
      const say = (id: string, role: string, text: string) => {
        stamp = Math.max(stamp, Date.now() + 1000);
        const key = randomUUID();
        db.prepare(
          'INSERT INTO messages(id,client_id,session_id,role,content,agent_kind,created_at) VALUES(?,?,?,?,?,?,?)',
        ).run(key, key, id, role, JSON.stringify(text), 'acp', stamp++);
        return key;
      };
      const link = (id: string) =>
        db
          .prepare(
            "INSERT INTO orca_workers(id,team_id,session_id,role,label,created_at,updated_at) VALUES(?,'source-team',?,?,?,1,1)",
          )
          .run(randomUUID(), id, id, id);
      for (const role of roles) addSession(role, role === 'lead' ? 'lead' : 'worker');
      db.prepare(
        "INSERT INTO orca_teams(id,lead_session_id,created_at,updated_at) VALUES('source-team','lead',1,1)",
      ).run();
      roles.slice(1).forEach(link);
      const decisionRequest =
        '请记住本次讨论的决定。' + (longHistory ? '之前讨论过的背景。'.repeat(6000) : '');
      db.prepare('UPDATE sessions SET context_window=8192').run();
      const cuts = new Map<string, string>();
      for (const i of [1, 2, 0]) {
        say(roles[i]!, 'user', decisionRequest);
        cuts.set(roles[i]!, say(roles[i]!, 'assistant', '决定编号=' + tokens[i]));
      }
      for (const role of roles) say(role, 'user', future);
      addSession(late, 'worker');
      link(late);
      const snapshots = () =>
        db
          .prepare(
            "SELECT * FROM messages WHERE session_id IN ('lead','designer','reviewer') ORDER BY rowid",
          )
          .all();
      const original = snapshots();
      expect(
        (await forkRequestCapabilities('lead', cuts.get('lead'))).handoffMembers?.sort(),
      ).toEqual(['Lead', 'designer', 'reviewer']);
      const manual = new Map<string, string>();
      for (const role of roles) {
        const child = await forkSessionAtMessage(role, cuts.get(role)!);
        expect(child.forkOutcome).toBe('history-handoff');
        manual.set(role, child.id);
      }
      const request = {
        version: 1 as const,
        action: 'create' as const,
        requestId: randomUUID(),
        sourceSessionId: 'lead',
        messageClientId: cuts.get('lead')!,
        forkTeamContext: true as const,
      };
      await expect(runForkRequest(request)).rejects.toThrow('ACP_CHECKPOINT');
      const result = await runForkRequest({
        ...request,
        requestId: randomUUID(),
        allowPluginHandoff: true,
      });
      expect(result).toMatchObject({ state: 'complete', outcome: 'history-handoff' });
      const branch = result.session!;
      const workers = db
        .prepare(
          'SELECT w.role,w.session_id AS id,w.status FROM orca_workers w JOIN orca_teams t ON t.id=w.team_id WHERE t.lead_session_id=? ORDER BY role',
        )
        .all(branch.id) as { role: string; id: string; status: string }[];
      expect(workers.map((w) => [w.role, w.status])).toEqual([
        ['designer', 'idle'],
        ['reviewer', 'idle'],
      ]);
      const team = new Map([
        ['lead', branch.id],
        ...workers.map((w) => [w.role, w.id] as [string, string]),
      ]);
      expect(new Set([...team.values(), ...manual.values(), ...roles]).size).toBe(9);
      const consumeHandoff = (sessionId: string) => markLatestAgentHandoffConsumedWithPorts({
        captureOwnerBroadcastScope: () => null,
        updateAgentSwitchBoundaryContent: async () => { throw new Error('Unexpected agent switch'); },
      }, sessionId);
      const pending = createAgentHandoffPending({
        markLatestAgentHandoffConsumed: consumeHandoff,
        log: { warn() {} },
      });
      const endpoint = localAgent(new Map(roles.map((role, i) => ['source-' + role, tokens[i]!])));
      const ask = '请只回答上次讨论的决定编号。';
      const visible = (id: string) =>
        db
          .prepare(
            "SELECT role,content FROM messages WHERE session_id=? AND role IN ('user','assistant') ORDER BY created_at,rowid",
          )
          .all(id);
      const receivedIds = new Set<string>();
      for (const [i, role] of roles.entries()) {
        let expectedPrompt: string | undefined;
        for (const copy of [manual.get(role)!, team.get(role)!]) {
          expect(visible(copy)).toEqual([
            { role: 'user', content: JSON.stringify(decisionRequest) },
            { role: 'assistant', content: JSON.stringify('决定编号=' + tokens[i]) },
            { role: 'assistant', content: '' },
          ]);
          expect(
            db
              .prepare(
                "SELECT json_extract(agent_meta,'$.contextRebuild.reason') AS reason,json_extract(agent_meta,'$.contextRebuild.handoffCoverage') AS coverage FROM messages WHERE session_id=? AND content=''",
              )
              .get(copy),
          ).toEqual({
            reason: 'native-session-recovery',
            coverage: longHistory ? 'condensed' : 'complete',
          });
          const marker = db
            .prepare(
              "SELECT json_extract(content,'$.handoff') AS text FROM messages WHERE session_id=? AND role='context_rebuild'",
            )
            .get(copy) as { text: string };
          expect(estimateHandoffTokens(marker.text)).toBeLessThanOrEqual(Math.floor(8192 * 0.3));
          const handoff = await pending.peek(copy);
          expect(handoff).toBeTruthy();
          const outgoing = prependHandoffToUserMessage(ask, handoff!);
          if (typeof outgoing !== 'string') throw new Error('Expected text prompt');
          const session = await endpoint.open(dir);
          try {
            const finalAnswer = (async () => {
              for await (const event of session.events()) {
                if (event.type === 'text') {
                  const data = event.data as { isFinal?: boolean; text?: string };
                  if (data.isFinal) return data.text;
                }
              }
            })();
            await session.send({ type: 'user', content: outgoing });
            const reply = await finalAnswer;
            expect(reply).toBe(tokens[i]);
            await consumeHandoff(copy);
            expect(await findPendingAgentHandoff(copy)).toBeNull();
            db.prepare('UPDATE sessions SET sdk_session_id=? WHERE id=?').run(endpoint.prompts.at(-1)!.sessionId, copy);
            say(copy, 'user', ask);
            say(copy, 'assistant', reply!);
            const receipt = endpoint.prompts.at(-1)!;
            expect(receipt.text).toContain(tokens[i]);
            expect(receipt.text).toContain(ask);
            if (longHistory) {
              expect(receipt.text).not.toContain(decisionRequest);
              expect(receipt.text.length).toBeLessThan(decisionRequest.length);
            } else expect(receipt.text).toContain(decisionRequest);
            expect(receipt.text).not.toContain(future);
            for (const other of tokens.filter((token) => token !== tokens[i]))
              expect(receipt.text).not.toContain(other);
            expect(receipt.answer).toBe(tokens[i]);
            expect(receivedIds.has(receipt.sessionId)).toBe(false);
            receivedIds.add(receipt.sessionId);
            expect(receipt.text).toContain('Session id: ' + copy);
            const comparablePrompt = receipt.text.replaceAll(copy, '<current-session-id>');
            if (expectedPrompt !== undefined) expect(comparablePrompt).toBe(expectedPrompt);
            expectedPrompt = comparablePrompt;
          } finally {
            await session.close();
          }
        }
      }
      expect(snapshots()).toEqual(original);
      for (const [i, role] of roles.entries()) {
        const session = await endpoint.open(dir, 'source-' + role);
        try {
          await session.send({ type: 'user', content: ask });
          const receipt = endpoint.prompts.at(-1)!;
          expect(receipt).toMatchObject({ sessionId: 'source-' + role, answer: tokens[i] });
          say(role, 'assistant', receipt.answer);
        } finally {
          await session.close();
        }
        expect(visible(team.get(role)!)).toHaveLength(5);
      }
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM orca_workers WHERE team_id='source-team'").get(),
      ).toEqual({ count: 3 });
      db.prepare("UPDATE sessions SET agent_kind='pi' WHERE id='reviewer'").run();
      const newCut = say('lead', 'assistant', 'New roster');
      expect((await forkRequestCapabilities('lead', newCut)).handoffMembers?.sort()).toEqual(
        ['Lead', 'designer', late].sort(),
      );
      expect(
        (await forkRequestCapabilities('lead', cuts.get('lead'))).handoffMembers?.sort(),
      ).toEqual(['Lead', 'designer', 'reviewer']);

      const nextCut = say(branch.id, 'assistant', 'second generation');
      const second = await runForkRequest({
        ...request,
        requestId: randomUUID(),
        sourceSessionId: branch.id,
        messageClientId: nextCut,
        allowPluginHandoff: true,
      });
      expect(second.state).toBe('complete');
      expect(second.session!.id).not.toBe(branch.id);
      const nextWorkers = db
        .prepare(
          'SELECT w.role,w.session_id FROM orca_workers w JOIN orca_teams t ON t.id=w.team_id WHERE t.lead_session_id=?',
        )
        .all(second.session!.id) as Array<{ role: string; session_id: string }>;
      expect(nextWorkers).toHaveLength(2);
      for (const worker of nextWorkers) {
        const marker = db
          .prepare(
            "SELECT json_extract(content,'$.handoff') AS text FROM messages WHERE session_id=? AND role='context_rebuild'",
          )
          .get(worker.session_id) as { text: string };
        expect(marker.text).toContain(tokens[roles.indexOf(worker.role)]);
        expect(marker.text).not.toContain(future);
      }
      const sourceWorker = team.get('reviewer')!;
      db.prepare("UPDATE messages SET rewind_at=created_at WHERE session_id=? AND role='user'").run(
        sourceWorker,
      );
      const damagedCut = say(branch.id, 'assistant', 'after rewind');
      await expect(
        runForkRequest({
          ...request,
          requestId: randomUUID(),
          sourceSessionId: branch.id,
          messageClientId: damagedCut,
          allowPluginHandoff: true,
        }),
      ).rejects.toThrow('NATIVE_HISTORY');
      db.prepare("UPDATE sessions SET agent_kind='acp' WHERE id='reviewer'").run();
      say(late, 'assistant', 'ready');
      const workerCut = say('reviewer', 'assistant', 'first part');
      const comparisonCut = say('lead', 'assistant', 'review point');
      say('reviewer', 'assistant', 'extra-after-cut');
      const manualPeer = await forkSessionAtMessage('reviewer', workerCut);
      const sameRequest = {
        ...request,
        requestId: randomUUID(),
        messageClientId: comparisonCut,
        allowPluginHandoff: true as const,
      };
      const compared = await runForkRequest(sameRequest);
      expect(compared.state).toBe('complete');
      const copied = db
        .prepare(
          "SELECT w.session_id AS id FROM orca_workers w JOIN orca_teams t ON w.team_id=t.id WHERE t.lead_session_id=? AND w.role='reviewer'",
        )
        .get(compared.session!.id) as { id: string };
      const tail = (id: string) =>
        db
          .prepare(
            "SELECT count(*) AS n FROM messages WHERE session_id=? AND role='assistant' AND content LIKE '%extra-after-cut%'",
          )
          .get(id);
      expect(tail(manualPeer.id)).toEqual({ n: 1 });
      expect(tail(copied.id)).toEqual({ n: 0 });
      const receipts = path.join(dir, 'fork-requests');
      const filename = fs
        .readdirSync(receipts)
        .find(
          (f) =>
            JSON.parse(fs.readFileSync(path.join(receipts, f), 'utf8')).childId ===
            compared.session!.id,
        )!;
      const receiptPath = path.join(receipts, filename);
      const initialRecord = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      const interruptedChild = randomUUID();
      fs.writeFileSync(
        receiptPath,
        JSON.stringify({ ...initialRecord, phase: 'preparing', childId: interruptedChild }),
      );
      await withCrossProcessLock(
        receiptPath + '.lock',
        { label: 'active fork producer' },
        async (lock) => {
          expect(lock.held).toBe(true);
          for (const action of ['status', 'create'] as const) {
            expect((await runForkRequest({ ...sameRequest, action })).state).toBe('pending');
          }
          expect(JSON.parse(fs.readFileSync(receiptPath, 'utf8')).phase).toBe('preparing');
        },
      );
      const outcomes = await Promise.all(
        [1, 2].map(() => runForkRequest({ ...sameRequest, action: 'status' })),
      );
      expect(outcomes.some((outcome) => outcome.state === 'failed')).toBe(true);
      expect(JSON.parse(fs.readFileSync(receiptPath, 'utf8')).phase).toBe('failed');
      expect((await runForkRequest(sameRequest)).session?.id).toBe(interruptedChild);
      expect((await runForkRequest(sameRequest)).session?.id).toBe(interruptedChild);
      addSession('empty-worker', 'worker');
      db.prepare("UPDATE sessions SET sdk_session_id=NULL WHERE id='empty-worker'").run();
      link('empty-worker');
      const emptyCut = say('lead', 'assistant', 'empty member');
      say('empty-worker', 'user', future);
      const ambiguousCut = say('lead', 'assistant', 'incomplete worker turn');
      await expect(
        runForkRequest({ ...sameRequest, requestId: randomUUID(), messageClientId: ambiguousCut }),
      ).rejects.toThrow('MEMBER_ANCHOR');
      const emptyFork = await runForkRequest({
        ...sameRequest,
        requestId: randomUUID(),
        messageClientId: emptyCut,
      });
      const idle = db
        .prepare(
          "SELECT w.session_id AS id,w.status,s.sdk_session_id FROM orca_workers w JOIN sessions s ON w.session_id=s.id JOIN orca_teams t ON w.team_id=t.id WHERE w.role='empty-worker' AND t.lead_session_id=?",
        )
        .get(emptyFork.session!.id) as { id: string };
      expect(idle).toMatchObject({ status: 'idle', sdk_session_id: null });
      expect(idle.id).not.toBe('empty-worker');
      expect(
        db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id=?').get(idle.id),
      ).toEqual({ n: 0 });
      const abandonedChild = randomUUID();
      fs.writeFileSync(
        receiptPath,
        JSON.stringify({ ...initialRecord, phase: 'preparing', childId: abandonedChild }),
      );
      const otherChild = randomUUID();
      const otherToken = randomUUID();
      db.prepare('INSERT INTO orca_fork_staging(child_id,token,files) VALUES(?,?,?)').run(
        otherChild,
        otherToken,
        '[]',
      );
      const orphan = randomUUID();
      db.prepare('INSERT INTO orca_fork_staging(child_id,token,files) VALUES(?,?,?)').run(
        abandonedChild,
        orphan,
        '[]',
      );
      db.prepare("UPDATE sessions SET status='deleted' WHERE id='lead'").run();
      await expect(runForkRequest({ ...sameRequest, action: 'status' })).rejects.toThrow(
        'Source task is unavailable',
      );
      expect(
        db.prepare('SELECT token FROM orca_fork_staging WHERE child_id=?').get(abandonedChild),
      ).toBeUndefined();
      expect(
        db.prepare('SELECT token FROM orca_fork_staging WHERE child_id=?').get(otherChild),
      ).toEqual({ token: otherToken });
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  30000,
);
