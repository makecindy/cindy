import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fastModeToStorage } from '@cindy/maker-shared';
import { groupLaneGuestPolicy } from '@cindy/maker-shared/botGroupChat';
import { createBotLanePermissionEvaluator } from '@cindy/maker-shared/execution-policy';
import { createAutoReviewIntentProjection } from '@cindy/maker-shared/auto-review-intent';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import {
  extractToolResultDiagnostics,
  projectToolResultPresentation,
  sanitizeToolResultDiagnostics,
} from '@cindy/maker-shared/tool-result-compaction';

import { normalizeBotName } from '../../../../shared/botCreation.js';
import {
  BOT_TEMPLATE_PRESET_IDS, BOT_TEMPLATE_PRESET_IDENTITIES, CINDY_DEFAULT_IDENTITY, PREVIOUS_CINDY_DEFAULT_IDENTITY,
  createBotTemplatePresetInference,
} from '../../../../shared/botTemplatePreset.js';
import { UI_ACTION_TRIGGER_PREFIX } from '../../../../shared/interruptedTurn.js';
import { readReviewRunOwner } from '../../../../shared/reviewRun.js';
import { createScheduledModelBaselineParser, SCHEDULED_BASELINE_PERMISSION_MODES } from '../../../../shared/scheduledModelBaseline.js';
import { isPluginEngineProviderIdShape } from '../../../../shared/subscriptionAccounts.js';
import { compactToolCardResultWithProjection } from '../../../../shared/toolResultPersistCap.js';
import { assertMemberFence, memberFenceVersion } from '../../../device-link/memberWriteFence.js';
import { commitGoalEdit } from '../../../goal-host/goalEditCore.js';
import {
  REVIEW_SOURCE_LEASE_CLIENT_ID,
  reviewSourceLeaseToken,
} from '../../../reviewer/reviewSourceLease.js';
import { IDLE_ARCHIVE_GUARD_SQL } from '../../../task-management/eligibility.js';
import { buildDbWorkerBundle, createMigratedSmokeDb } from '../../__tests__/dbWorkerTestUtils.js';
import { batchAutoReviewProjection, readAutoReviewProjection } from '../../autoReviewProjection.js';
import { installDeletedTaskVectorCleanup } from '../../deletedTaskVectors.js';
import { installHistorySessionWriteCounters } from '../../historySessionWrites.js';
import { installScheduleIndexWriteCounters } from '../../scheduleIndexWrites.js';
import { applyManualAcpRebuild, pendingAcpRebuild } from '../../manualAcpRebuild.js';
import {
  ACTIVE_REMOTE_WORKER_PROXY_SQL,
  activeRemoteWorkerArchiveError,
} from '../../orcaRemoteWorkerArchiveGuard.js';
import { PROJECT_ARCHIVE_GUARD_SQL } from '../../projectArchiveGuard.js';
import {
  assertSessionDeleteTarget,
  COMMITTED_SIDE_CHAT_WORKER_SQL,
  ORCA_WORKER_LINK_TEAM_SQL,
  SIDE_CHAT_CLOSE_TARGET_SQL,
} from '../../sessionDeleteTarget.js';
import { CLOSE_SHARED_TASKS_FOR_SESSION_SQL } from '../../sharedTaskClosureSql.js';
import { createBotLanePermissionTransactions } from '../../worker/opHandlers/botLanePermissionTx.js';
import { createBotProfileTransactions } from '../../worker/opHandlers/botCreateProfileTx.js';
import { runGoalEditTransaction } from '../../worker/opHandlers/goalEditTx.js';
import {
  assertViewStateCard,
  deleteDeletedSessionViewStates,
  saveMcpAppViewState,
  viewStateCardSql,
} from '../../worker/opHandlers/mcpAppViewState.js';
import { recordMediaSpend } from '../../worker/opHandlers/mediaSpendTx.js';
import { planMessageDelete } from '../../worker/opHandlers/messageDeletePlan.js';
import { writeModelUsage } from '../../worker/opHandlers/modelUsageTx.js';
import {
  markOrcaMemberRole,
  promoteOrcaSideChatLead,
  updateOrcaIdentity,
} from '../../worker/opHandlers/orcaMemberTx.js';
import { recordPiUsage } from '../../worker/opHandlers/piUsageTx.js';
import {
  registerPluginPage,
  updatePluginPage,
} from '../../worker/opHandlers/pluginPageRegistration.js';
import { runPluginCallTransaction } from '../../worker/opHandlers/pluginCallTx.js';
import { runPluginUsageTransaction } from '../../worker/opHandlers/pluginUsageTx.js';
import { runReviewStartTransaction } from '../../worker/opHandlers/reviewStartReceiptTx.js';
import { runSessionImportTransaction } from '../../worker/opHandlers/sessionImportTx.js';
import { runTaskTagsTransaction } from '../../worker/opHandlers/taskTagsTx.js';
import { readSqliteMemoryLimits } from '../../worker/memoryLimits.js';
import { isHostLeaseDatabaseName, isVerifiedHostLeaseSchema, scanWorktreeReferenceFiles } from '../../worker/worktreeReferences.js';
import { admitWorkerTransaction, startDbRequest, type LogEvent } from '../DbTransport.js';
import * as inlineDbWorkerCode from '../inlineDbWorkerCode.js';
import { createCorruptDbUnavailableError, isSqliteCorruption } from '../sqliteCorruption.js';
import { WorkerThreadTransport } from '../WorkerThreadTransport.js';

const cachedAfterModuleImport = inlineDbWorkerCode.isInlineDbWorkerCodeCached();

const EMBEDDED_FUNCTIONS: ReadonlyArray<[string, (...args: never[]) => unknown]> = [
  ['readSqliteMemoryLimits', readSqliteMemoryLimits],
  ['createBotLanePermissionEvaluator', createBotLanePermissionEvaluator],
  ['groupLaneGuestPolicy', groupLaneGuestPolicy],
  ['createScheduledModelBaselineParser', createScheduledModelBaselineParser],
  ['isPluginEngineProviderIdShape', isPluginEngineProviderIdShape],
  ['createBotLanePermissionTransactions', createBotLanePermissionTransactions],
  ['normalizeBotName', normalizeBotName],
  ['createBotTemplatePresetInference', createBotTemplatePresetInference],
  ['createBotProfileTransactions', createBotProfileTransactions],
  ['pendingAcpRebuild', pendingAcpRebuild],
  ['applyManualAcpRebuild', applyManualAcpRebuild],
  ['updateOrcaIdentity', updateOrcaIdentity],
  ['markOrcaMemberRole', markOrcaMemberRole],
  ['promoteOrcaSideChatLead', promoteOrcaSideChatLead],
  ['runGoalEditTransaction', runGoalEditTransaction],
  ['commitGoalEdit', commitGoalEdit],
  ['runReviewStartTransaction', runReviewStartTransaction],
  ['reviewSourceLeaseToken', reviewSourceLeaseToken],
  ['readReviewRunOwner', readReviewRunOwner],
  ['planMessageDelete', planMessageDelete],
  ['isHostLeaseDatabaseName', isHostLeaseDatabaseName],
  ['isVerifiedHostLeaseSchema', isVerifiedHostLeaseSchema],
  ['scanWorktreeReferenceFiles', scanWorktreeReferenceFiles],
  ['admitWorkerTransaction', admitWorkerTransaction],
  ['memberFenceVersion', memberFenceVersion],
  ['assertMemberFence', assertMemberFence],
  ['startDbRequest', startDbRequest],
  ['registerPluginPage', registerPluginPage],
  ['updatePluginPage', updatePluginPage],
  ['installDeletedTaskVectorCleanup', installDeletedTaskVectorCleanup],
  ['installHistorySessionWriteCounters', installHistorySessionWriteCounters],
  ['installScheduleIndexWriteCounters', installScheduleIndexWriteCounters],
  ['isSqliteCorruption', isSqliteCorruption],
  ['createCorruptDbUnavailableError', createCorruptDbUnavailableError],
  ['viewStateCardSql', viewStateCardSql],
  ['assertViewStateCard', assertViewStateCard],
  ['saveMcpAppViewState', saveMcpAppViewState],
  ['deleteDeletedSessionViewStates', deleteDeletedSessionViewStates],
  ['sanitizeToolResultDiagnostics', sanitizeToolResultDiagnostics],
  ['extractToolResultDiagnostics', extractToolResultDiagnostics],
  ['projectToolResultPresentation', projectToolResultPresentation],
  ['compactToolCardResultWithProjection', compactToolCardResultWithProjection],
  ['createAutoReviewIntentProjection', createAutoReviewIntentProjection],
  ['readAutoReviewProjection', readAutoReviewProjection],
  ['batchAutoReviewProjection', batchAutoReviewProjection],
  ['assertSessionDeleteTarget', assertSessionDeleteTarget],
  ['activeRemoteWorkerArchiveError', activeRemoteWorkerArchiveError],
  ['runPluginCallTransaction',runPluginCallTransaction],
  ['runPluginUsageTransaction', runPluginUsageTransaction],
  ['runSessionImportTransaction', runSessionImportTransaction],
  ['runTaskTagsTransaction', runTaskTagsTransaction],
  ['recordMediaSpend', recordMediaSpend],
  ['writeModelUsage', writeModelUsage],
  ['recordPiUsage', recordPiUsage],
  ['fastModeToStorage', fastModeToStorage],
];

const EMBEDDED_JSON_CONSTANTS: ReadonlyArray<[string, unknown]> = [
  ['REVIEW_SOURCE_LEASE_CLIENT_ID', REVIEW_SOURCE_LEASE_CLIENT_ID],
  ['CLOSE_SHARED_TASKS_FOR_SESSION_SQL', CLOSE_SHARED_TASKS_FOR_SESSION_SQL],
  ['PROJECT_ARCHIVE_GUARD_SQL', PROJECT_ARCHIVE_GUARD_SQL],
  ['IDLE_ARCHIVE_GUARD_SQL', IDLE_ARCHIVE_GUARD_SQL],
  ['COMMITTED_SIDE_CHAT_WORKER_SQL', COMMITTED_SIDE_CHAT_WORKER_SQL],
  ['ORCA_WORKER_LINK_TEAM_SQL', ORCA_WORKER_LINK_TEAM_SQL],
  ['SIDE_CHAT_CLOSE_TARGET_SQL', SIDE_CHAT_CLOSE_TARGET_SQL],
  ['ACTIVE_REMOTE_WORKER_PROXY_SQL', ACTIVE_REMOTE_WORKER_PROXY_SQL],
  ['SCHEDULED_BASELINE_PERMISSION_MODES', SCHEDULED_BASELINE_PERMISSION_MODES],
  ['BOT_TEMPLATE_PRESET_IDS', BOT_TEMPLATE_PRESET_IDS],
  ['BOT_TEMPLATE_PRESET_IDENTITIES', BOT_TEMPLATE_PRESET_IDENTITIES],
  ['CINDY_DEFAULT_IDENTITY', CINDY_DEFAULT_IDENTITY],
  ['PREVIOUS_CINDY_DEFAULT_IDENTITY', PREVIOUS_CINDY_DEFAULT_IDENTITY],
  ['UI_ACTION_TRIGGER_PREFIX', UI_ACTION_TRIGGER_PREFIX],
  ['ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX', ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX],
];

const EMBEDDED_FUNCTION_SET = new Set<unknown>(EMBEDDED_FUNCTIONS.map(([, fn]) => fn));

function trackEmbeddedToStringCalls() {
  let count = 0;
  const originalToString = Function.prototype.toString;
  const spy = vi.spyOn(Function.prototype, 'toString').mockImplementation(function (this: unknown) {
    if (EMBEDDED_FUNCTION_SET.has(this)) {
      count += 1;
    }
    return originalToString.call(this);
  });
  return {
    getCount: () => count,
    resetCount: () => {
      count = 0;
    },
    restore: () => spy.mockRestore(),
  };
}

function writeSmokeDrizzleDir(drizzleDir: string): void {
  fs.mkdirSync(drizzleDir, { recursive: true });
  fs.writeFileSync(
    path.join(drizzleDir, '0000_init.sql'),
    [
      'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
      'CREATE TABLE worker_smoke (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
    ].join('\n'),
    'utf-8',
  );
}

describe('inlineDbWorkerCode lazy loading', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    inlineDbWorkerCode.resetInlineDbWorkerCodeCacheForTest();
  });

  it('does not build inline worker code on module import or default bundle mode startup', async () => {
    expect(cachedAfterModuleImport).toBe(false);
    expect(inlineDbWorkerCode.isInlineDbWorkerCodeCached()).toBe(false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-lazy-inline-bundle-'));
    const toStringTracker = trackEmbeddedToStringCalls();
    const getCodeSpy = vi.spyOn(inlineDbWorkerCode, 'getInlineDbWorkerCode');
    let transport: WorkerThreadTransport | undefined;
    try {
      const drizzleDir = path.join(dir, 'drizzle');
      const dbPath = path.join(dir, 'xdt-maker-test-user.db');
      const workerScriptPath = await buildDbWorkerBundle(path.join(dir, 'build'));
      writeSmokeDrizzleDir(drizzleDir);
      createMigratedSmokeDb(dbPath, { smokeName: 'bundle-lazy' });

      expect(
        () =>
          new WorkerThreadTransport({
            workerScriptPath: path.join(dir, 'missing-db-worker.js'),
          }),
      ).toThrow(/db worker script not found/i);

      transport = new WorkerThreadTransport({
        userId: 'test-user',
        dbPath,
        drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        workerScriptPath,
      });

      const first = await transport.send('query', {
        sql: 'SELECT name FROM worker_smoke WHERE id = ?',
        params: [1],
      });
      const second = await transport.send('query', {
        sql: 'SELECT name FROM worker_smoke WHERE id = ?',
        params: [1],
      });
      const rawRow = await transport.send('rawGet', {
        sql: 'SELECT id, name FROM worker_smoke WHERE id = ?',
        params: [1],
      });

      expect(first).toEqual([{ name: 'bundle-lazy' }]);
      expect(second).toEqual([{ name: 'bundle-lazy' }]);
      expect(rawRow).toEqual([1, 'bundle-lazy']);
      expect(getCodeSpy).not.toHaveBeenCalled();
      expect(inlineDbWorkerCode.isInlineDbWorkerCodeCached()).toBe(false);
      expect(toStringTracker.getCount()).toBe(0);
    } finally {
      toStringTracker.restore();
      if (transport) await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds once and reuses cached code across useInlineWorker and XDT_DB_WORKER_INLINE=true', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-lazy-inline-fallback-'));
    const previousInlineEnv = process.env.XDT_DB_WORKER_INLINE;
    const toStringTracker = trackEmbeddedToStringCalls();
    const getCodeSpy = vi.spyOn(inlineDbWorkerCode, 'getInlineDbWorkerCode');
    let explicitTransport: WorkerThreadTransport | undefined;
    let envTransport: WorkerThreadTransport | undefined;
    let unmigratedTransport: WorkerThreadTransport | undefined;
    try {
      const drizzleDir = path.join(dir, 'drizzle');
      const dbPath = path.join(dir, 'xdt-maker-inline.db');
      const unmigratedDbPath = path.join(dir, 'xdt-maker-unmigrated.db');
      writeSmokeDrizzleDir(drizzleDir);
      createMigratedSmokeDb(dbPath, { smokeName: 'inline-initial' });

      expect(inlineDbWorkerCode.isInlineDbWorkerCodeCached()).toBe(false);

      explicitTransport = new WorkerThreadTransport({
        userId: 'test-user',
        dbPath,
        drizzleDir,
        useInlineWorker: true,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
      });
      const explicitLogs: LogEvent[] = [];
      explicitTransport.on('log', (event) => explicitLogs.push(event));

      expect(inlineDbWorkerCode.isInlineDbWorkerCodeCached()).toBe(true);
      expect(getCodeSpy).toHaveBeenCalledTimes(1);
      expect(toStringTracker.getCount()).toBe(EMBEDDED_FUNCTIONS.length);
      const firstResult = getCodeSpy.mock.results[0]?.value;
      expect(typeof firstResult).toBe('string');

      await explicitTransport.send('run', {
        sql: 'INSERT INTO worker_smoke (name) VALUES (?)',
        params: ['inline-added'],
      });
      await expect(
        explicitTransport.send('query', {
          sql: 'SELECT name FROM worker_smoke ORDER BY id ASC',
        }),
      ).resolves.toEqual([{ name: 'inline-initial' }, { name: 'inline-added' }]);
      await expect(
        explicitTransport.send('rawAll', {
          sql: 'SELECT id, name FROM worker_smoke ORDER BY id ASC',
        }),
      ).resolves.toEqual([
        [1, 'inline-initial'],
        [2, 'inline-added'],
      ]);
      expect(explicitLogs.map((event) => event.payload)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ event: 'dbWorker.schemaDrift', status: 'clean' }),
        ]),
      );
      await explicitTransport.close();
      explicitTransport = undefined;

      toStringTracker.resetCount();
      process.env.XDT_DB_WORKER_INLINE = 'true';
      envTransport = new WorkerThreadTransport({
        userId: 'test-user',
        dbPath,
        drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
      });

      expect(getCodeSpy).toHaveBeenCalledTimes(2);
      expect(toStringTracker.getCount()).toBe(0);
      expect(Object.is(firstResult, getCodeSpy.mock.results[1]?.value)).toBe(true);
      await expect(
        envTransport.send('queryOne', {
          sql: 'SELECT COUNT(*) AS count FROM worker_smoke',
        }),
      ).resolves.toEqual({ count: 2 });
      await envTransport.close();
      envTransport = undefined;

      unmigratedTransport = new WorkerThreadTransport({
        userId: 'test-user',
        dbPath: unmigratedDbPath,
        drizzleDir,
        useInlineWorker: true,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
      });
      expect(getCodeSpy).toHaveBeenCalledTimes(3);
      expect(toStringTracker.getCount()).toBe(0);
      await expect(
        unmigratedTransport.send('query', {
          sql: 'SELECT name FROM worker_smoke',
        }),
      ).rejects.toMatchObject({ code: 'MIGRATION_REQUIRED' });
    } finally {
      toStringTracker.restore();
      if (previousInlineEnv === undefined) {
        delete process.env.XDT_DB_WORKER_INLINE;
      } else {
        process.env.XDT_DB_WORKER_INLINE = previousInlineEnv;
      }
      if (explicitTransport) await explicitTransport.close();
      if (envTransport) await envTransport.close();
      if (unmigratedTransport) await unmigratedTransport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('produces identical cached worker source with all embedded handlers and valid syntax', () => {
    expect(EMBEDDED_FUNCTIONS).toHaveLength(55);
    expect(EMBEDDED_JSON_CONSTANTS).toHaveLength(15);

    const code = inlineDbWorkerCode.getInlineDbWorkerCode();
    const cached = inlineDbWorkerCode.getInlineDbWorkerCode();

    expect(Object.is(code, cached)).toBe(true);
    expect(
      code.startsWith(
        `\nconst readSqliteMemoryLimits = ${readSqliteMemoryLimits.toString()};\nconst __name = (fn, name) => Object.defineProperty(fn, "name", { configurable: true, value: name });\n`,
      ),
    ).toBe(true);
    expect(code.endsWith("  }\n});\n")).toBe(true);

    for (const [name, fn] of EMBEDDED_FUNCTIONS) {
      expect(code).toContain(`const ${name} = ${fn.toString()};`);
    }
    for (const [name, value] of EMBEDDED_JSON_CONSTANTS) {
      expect(code).toContain(`const ${name} = ${JSON.stringify(value)};`);
    }

    expect(() => new Function(code)).not.toThrow();
  });

  it('embeds self-contained bot lane permission functions without external module references', () => {
    const evaluatorSource = createBotLanePermissionEvaluator.toString();
    const guestPolicySource = groupLaneGuestPolicy.toString();

    expect(evaluatorSource).not.toMatch(/__vite_ssr_import_|import_/);
    expect(guestPolicySource).not.toMatch(/__vite_ssr_import_|import_/);

    const runIsolated = new Function(
      'const __name = (fn, name) => Object.defineProperty(fn, "name", { configurable: true, value: name });\n'
      + `const createBotLanePermissionEvaluator = ${evaluatorSource};\n`
      + `const groupLaneGuestPolicy = ${guestPolicySource};\n`
      + 'const { effectiveBotLanePermissionModeFromPolicy: effectiveBotLanePermissionMode } = createBotLanePermissionEvaluator();\n'
      + 'return { groupLaneGuestPolicy, effectiveBotLanePermissionMode };',
    ) as () => {
      groupLaneGuestPolicy: typeof groupLaneGuestPolicy;
      effectiveBotLanePermissionMode: ReturnType<typeof createBotLanePermissionEvaluator>['effectiveBotLanePermissionModeFromPolicy'];
    };
    const policy = runIsolated();
    const pluginHash = 'a'.repeat(64);

    expect(policy.groupLaneGuestPolicy('group:g:access:tools:1:policy:ro')).toBe('ro');
    expect(policy.groupLaneGuestPolicy('group:g:access:tools:1:policy:auto')).toBe('auto');
    expect(policy.groupLaneGuestPolicy('group:g:access:tools:1:policy:full')).toBe('full');
    expect(policy.effectiveBotLanePermissionMode('bypassPermissions', 'group', 'group:g:access:tools:1:policy:ro')).toBe('ask');
    expect(policy.effectiveBotLanePermissionMode('plan', 'group', 'group:g:access:tools:1:policy:ro')).toBe('plan');
    expect(policy.effectiveBotLanePermissionMode('bypassPermissions', 'group', 'group:g:access:tools:1:mask:u1:policy:ro')).toBe('ask');
    expect(policy.effectiveBotLanePermissionMode('bypassPermissions', 'group', 'group:g:access:tools:2:mask:u1:policy:auto:talk:m1')).toBe('auto');
    expect(policy.effectiveBotLanePermissionMode('acceptEdits', 'group', 'group:g:access:tools:2:policy:auto')).toBe('acceptEdits');
    expect(policy.effectiveBotLanePermissionMode('default', 'group', 'group:g:access:tools:2:policy:auto')).toBe('default');
    expect(policy.effectiveBotLanePermissionMode('bypassPermissions', 'group', 'group:g:access:tools:2:mask:u1:policy:full:personal-digest')).toBe('bypassPermissions');
    expect(policy.effectiveBotLanePermissionMode('bypassPermissions', 'channel', `im:plugin:0123456789ab:guest:${pluginHash}`)).toBe('ask');
    expect(policy.effectiveBotLanePermissionMode('bypassPermissions', 'channel', `im:plugin:0123456789ab:owner:${pluginHash}:ask`)).toBe('ask');
    expect(policy.effectiveBotLanePermissionMode('bypassPermissions', 'channel', `im:plugin:0123456789ab:owner:${pluginHash}:auto`)).toBe('auto');
    expect(policy.effectiveBotLanePermissionMode('bypassPermissions', 'channel', `im:plugin:0123456789ab:owner:${pluginHash}`)).toBe('bypassPermissions');
  });

  it('scopes message.rewindUserAfterClear onlySteerUuid identically across bundle and inline workers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-rewind-steer-uuid-'));
    let bundleTransport: WorkerThreadTransport | undefined;
    let inlineTransport: WorkerThreadTransport | undefined;
    try {
      const drizzleDir = path.join(dir, 'drizzle');
      writeSmokeDrizzleDir(drizzleDir);
      const workerScriptPath = await buildDbWorkerBundle(path.join(dir, 'build'));
      const runMode = async (mode: 'bundle' | 'inline') => {
        const dbPath = path.join(dir, `rewind-${mode}.db`);
        createMigratedSmokeDb(dbPath, { smokeName: `rewind-${mode}` });
        const transport = new WorkerThreadTransport({
          userId: `test-${mode}`,
          dbPath,
          drizzleDir,
          betterSqliteModulePath: require.resolve('better-sqlite3'),
          ...(mode === 'inline' ? { useInlineWorker: true } : { workerScriptPath }),
        });
        if (mode === 'bundle') bundleTransport = transport;
        else inlineTransport = transport;
        await transport.send('exec', {
          sql: `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER)`,
        });
        await transport.send('exec', {
          sql: `CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, client_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, agent_meta TEXT, rewind_at INTEGER)`,
        });
        await transport.send('exec', {
          sql: `INSERT INTO sessions (id, list_preview, list_preview_role, list_message_count) VALUES ('s1', 'p', 'user', 4)`,
        });
        await transport.send('exec', {
          sql: `INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, rewind_at) VALUES
                ('m-u1', 's1', 'cid-steer', 'user', 's1', '{"delivery":"steer","uuid":"u1"}', NULL),
                ('m-u2', 's1', 'cid-other-steer', 'user', 's2', '{"delivery":"steer","uuid":"u2"}', NULL),
                ('m-turn', 's1', 'cid-turn', 'user', 'turn', NULL, NULL),
                ('m-tomb', 's1', 'cid-tomb', 'message_tombstone', 'null', NULL, 100)`,
        });
        const wrongUuid = await transport.send('tx', {
          name: 'message.rewindUserAfterClear',
          args: { sessionId: 's1', clientId: 'cid-other-steer', rewoundAt: 200, discard: true, onlySteerUuid: 'u1' },
        });
        const turnAttempt = await transport.send('tx', {
          name: 'message.rewindUserAfterClear',
          args: { sessionId: 's1', clientId: 'cid-turn', rewoundAt: 201, discard: true, onlySteerUuid: 'u1' },
        });
        const tombAttempt = await transport.send('tx', {
          name: 'message.rewindUserAfterClear',
          args: { sessionId: 's1', clientId: 'cid-tomb', rewoundAt: 202, discard: true, onlySteerUuid: 'u1' },
        });
        const matched = await transport.send('tx', {
          name: 'message.rewindUserAfterClear',
          args: { sessionId: 's1', clientId: 'cid-steer', rewoundAt: 203, discard: true, onlySteerUuid: 'u1' },
        });
        const remaining = await transport.send('query', {
          sql: `SELECT id, role FROM messages WHERE session_id = 's1' ORDER BY id ASC`,
        });
        await transport.close();
        if (mode === 'bundle') bundleTransport = undefined;
        else inlineTransport = undefined;
        return { wrongUuid, turnAttempt, tombAttempt, matched, remaining };
      };

      const bundleRes = await runMode('bundle');
      const inlineRes = await runMode('inline');
      for (const res of [bundleRes, inlineRes]) {
        expect(res.wrongUuid).toEqual({ changes: 0 });
        expect(res.turnAttempt).toEqual({ changes: 0 });
        expect(res.tombAttempt).toEqual({ changes: 0 });
        expect(res.matched).toEqual({ changes: 1 });
        expect(res.remaining).toEqual([
          { id: 'm-tomb', role: 'message_tombstone' },
          { id: 'm-turn', role: 'user' },
          { id: 'm-u2', role: 'user' },
        ]);
      }
    } finally {
      if (bundleTransport) await bundleTransport.close();
      if (inlineTransport) await inlineTransport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves orcaPeerCollab.tx snapshot/delta with stable dbInstanceId and reopen invalidation across bundle and inline workers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-orca-board-worker-'));
    const transports: WorkerThreadTransport[] = [];
    try {
      const drizzleDir = path.join(dir, 'drizzle');
      writeSmokeDrizzleDir(drizzleDir);
      const workerScriptPath = await buildDbWorkerBundle(path.join(dir, 'build'));
      const openTransport = (dbPath: string, mode: 'bundle' | 'inline', label: string) => {
        const transport = new WorkerThreadTransport({
          userId: `test-orca-${mode}-${label}`,
          dbPath,
          drizzleDir,
          betterSqliteModulePath: require.resolve('better-sqlite3'),
          ...(mode === 'inline' ? { useInlineWorker: true } : { workerScriptPath }),
        });
        transports.push(transport);
        return transport;
      };
      const seedOrcaSchema = async (transport: WorkerThreadTransport) => {
        await transport.send('exec', {
          sql: `CREATE TABLE IF NOT EXISTS orca_teams (
            id TEXT PRIMARY KEY,
            lead_session_id TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            board_change_seq INTEGER NOT NULL DEFAULT 0,
            board_epoch INTEGER NOT NULL DEFAULT 1
          )`,
        });
        await transport.send('exec', {
          sql: `CREATE TABLE IF NOT EXISTS orca_team_links (
            id TEXT PRIMARY KEY,
            team_id TEXT NOT NULL,
            member_a_session_id TEXT NOT NULL,
            member_b_session_id TEXT NOT NULL,
            status TEXT NOT NULL,
            decision_source TEXT NOT NULL,
            link_epoch INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )`,
        });
        await transport.send('exec', {
          sql: `CREATE TABLE IF NOT EXISTS orca_team_messages (
            id TEXT PRIMARY KEY,
            team_id TEXT NOT NULL,
            sender_session_id TEXT NOT NULL,
            recipient_session_id TEXT NOT NULL,
            request_id TEXT NOT NULL,
            channel_kind TEXT NOT NULL,
            link_epoch INTEGER,
            message_kind TEXT NOT NULL,
            expects_reply INTEGER NOT NULL DEFAULT 0,
            references_json TEXT,
            assignment_id TEXT,
            body TEXT NOT NULL,
            delivery_mode TEXT NOT NULL,
            delivery_status TEXT NOT NULL,
            merged_into_message_id TEXT,
            error_code TEXT,
            error_message TEXT,
            void_notified_at INTEGER,
            revision INTEGER NOT NULL DEFAULT 1,
            change_seq INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )`,
        });
        await transport.send('exec', {
          sql: `CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            client_id TEXT,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            agent_meta TEXT,
            rewind_at INTEGER
          )`,
        });
        await transport.send('exec', {
          sql: `CREATE TABLE IF NOT EXISTS agent_input_queue_snapshots (
            session_id TEXT PRIMARY KEY,
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          )`,
        });
        await transport.send('exec', {
          sql: `INSERT INTO orca_teams (id, lead_session_id, status, created_at, board_change_seq, board_epoch)
                VALUES ('tm-w', 'ld-w', 'active', 1000, 0, 1)`,
        });
      };

      for (const mode of ['bundle', 'inline'] as const) {
        const dbPath = path.join(dir, `orca-board-${mode}.db`);
        createMigratedSmokeDb(dbPath, { smokeName: `orca-${mode}` });
        const t1 = openTransport(dbPath, mode, 'open1');
        await seedOrcaSchema(t1);
        const snap1 = await t1.send('tx', {
          name: 'orcaPeerCollab.tx',
          args: {
            action: 'getBoardSnapshotPage',
            teamId: 'tm-w',
            callerSessionId: 'ld-w',
            callerRole: 'lead',
            includeLinks: true,
            includeDisconnectPreview: true,
            restoredQueueSessionIds: [],
            checkedQueueSessionIds: [],
          },
        }) as { ok: boolean; boardSnapshot?: { dbInstanceId: string; latestSeq: number; teamCreatedAt: number; boardEpoch: number } };
        expect(snap1.ok).toBe(true);
        const firstDbInstanceId = snap1.boardSnapshot?.dbInstanceId ?? '';
        expect(firstDbInstanceId.length).toBeGreaterThan(8);
        const delta1 = await t1.send('tx', {
          name: 'orcaPeerCollab.tx',
          args: {
            action: 'listBoardDelta',
            teamId: 'tm-w',
            callerSessionId: 'ld-w',
            callerRole: 'lead',
            afterSeq: snap1.boardSnapshot?.latestSeq ?? 0,
            expectedDbInstanceId: firstDbInstanceId,
            expectedTeamCreatedAt: snap1.boardSnapshot?.teamCreatedAt,
            expectedBoardEpoch: snap1.boardSnapshot?.boardEpoch,
          },
        }) as { ok: boolean; boardDelta?: { resetRequired: boolean; dbInstanceId: string } };
        expect(delta1.ok).toBe(true);
        expect(delta1.boardDelta?.resetRequired).toBe(false);
        expect(delta1.boardDelta?.dbInstanceId).toBe(firstDbInstanceId);
        const seqAfterReads = await t1.send('query', {
          sql: `SELECT board_change_seq FROM orca_teams WHERE id = 'tm-w'`,
        }) as Array<{ board_change_seq: number }>;
        expect(seqAfterReads[0]?.board_change_seq).toBe(0);
        await t1.close();

        const t2 = openTransport(dbPath, mode, 'open2');
        const deltaAfterReopen = await t2.send('tx', {
          name: 'orcaPeerCollab.tx',
          args: {
            action: 'listBoardDelta',
            teamId: 'tm-w',
            callerSessionId: 'ld-w',
            callerRole: 'lead',
            afterSeq: 0,
            expectedDbInstanceId: firstDbInstanceId,
            expectedTeamCreatedAt: snap1.boardSnapshot?.teamCreatedAt,
            expectedBoardEpoch: snap1.boardSnapshot?.boardEpoch,
          },
        }) as { ok: boolean; boardDelta?: { resetRequired: boolean; resetReason?: string; dbInstanceId: string } };
        expect(deltaAfterReopen.ok).toBe(true);
        expect(deltaAfterReopen.boardDelta?.resetRequired).toBe(true);
        expect(deltaAfterReopen.boardDelta?.resetReason).toBe('db_instance_changed');
        expect(deltaAfterReopen.boardDelta?.dbInstanceId).not.toBe(firstDbInstanceId);
        await t2.close();
      }
    } finally {
      for (const transport of transports) {
        await transport.close().catch(() => {});
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
