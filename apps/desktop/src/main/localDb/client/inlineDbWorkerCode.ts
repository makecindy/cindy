import { groupLaneGuestPolicy } from '@cindy/maker-shared/botGroupChat';
import { createBotLanePermissionEvaluator } from '@cindy/maker-shared/execution-policy';
import { normalizeBotName } from '../../../shared/botCreation.js';
import {
  BOT_TEMPLATE_PRESET_IDS, BOT_TEMPLATE_PRESET_IDENTITIES, CINDY_DEFAULT_IDENTITY, PREVIOUS_CINDY_DEFAULT_IDENTITY,
  createBotTemplatePresetInference,
} from '../../../shared/botTemplatePreset.js';
import { createScheduledModelBaselineParser, SCHEDULED_BASELINE_PERMISSION_MODES } from '../../../shared/scheduledModelBaseline.js';
import { isPluginEngineProviderIdShape } from '../../../shared/subscriptionAccounts.js';
import { createBotLanePermissionTransactions } from '../worker/opHandlers/botLanePermissionTx.js';
import { createBotProfileTransactions } from '../worker/opHandlers/botCreateProfileTx.js';
import { applyManualAcpRebuild, pendingAcpRebuild } from '../manualAcpRebuild.js';
import { applyRestoredModelRoute } from '../restoreModelRouteCore.js';
import { assertMemberFence, memberFenceVersion } from '../../device-link/memberWriteFence.js';
import { updateOrcaIdentity, markOrcaMemberRole, promoteOrcaSideChatLead } from '../worker/opHandlers/orcaMemberTx.js';
import { runOrcaPeerCollabTransaction } from '../worker/opHandlers/orcaPeerCollabTx.js';
import { runReviewStartTransaction } from '../worker/opHandlers/reviewStartReceiptTx.js';
import { REVIEW_SOURCE_LEASE_CLIENT_ID, reviewSourceLeaseToken } from '../../reviewer/reviewSourceLease.js';
import { readReviewRunOwner } from '../../../shared/reviewRun.js';
import { planMessageDelete } from '../worker/opHandlers/messageDeletePlan.js';
import { DELETED_USER_HEAD_TOMBSTONE_SQL, remapDeletedUserHeadTombstone } from '../messageTombstoneEvidence.js';
import { isHostLeaseDatabaseName, isVerifiedHostLeaseSchema, scanWorktreeReferenceFiles } from '../worker/worktreeReferences.js';
import { installDeletedTaskVectorCleanup } from '../deletedTaskVectors.js';
import { installHistorySessionWriteCounters } from '../historySessionWrites.js';
import { installScheduleIndexWriteCounters } from '../scheduleIndexWrites.js';
import { registerUnicodeLower } from '../registerUnicodeLower.js';
import { PROJECT_ARCHIVE_GUARD_SQL } from '../projectArchiveGuard.js';
import { ACTIVE_REMOTE_WORKER_PROXY_SQL, ATTACHED_OWNED_REMOTE_WORKER_SQL, activeRemoteWorkerArchiveError } from '../orcaRemoteWorkerArchiveGuard.js';
import { deleteDeletedSessionViewStates, saveMcpAppViewState, viewStateCardSql, assertViewStateCard } from '../worker/opHandlers/mcpAppViewState.js';
import { fastModeToStorage } from '@cindy/maker-shared';
import { extractToolResultDiagnostics, projectToolResultPresentation, sanitizeToolResultDiagnostics } from '@cindy/maker-shared/tool-result-compaction';
import { runChatCacheTransaction } from '../worker/opHandlers/chatCacheTx.js';
import { runPluginUsageTransaction } from '../worker/opHandlers/pluginUsageTx.js';
import { runPluginCallTransaction } from '../worker/opHandlers/pluginCallTx.js';
import { runPruneCompanionHotWindow } from '../worker/opHandlers/companionHotWindowPruneTx.js';
import { runSessionImportTransaction } from '../worker/opHandlers/sessionImportTx.js';
import { commitGoalEdit } from '../../goal-host/goalEditCore.js';
import { runGoalEditTransaction } from '../worker/opHandlers/goalEditTx.js';
import { runTaskTagsTransaction } from '../worker/opHandlers/taskTagsTx.js';
import { copyForkedImageRefs, insertTaskImageRefs } from '../worker/opHandlers/taskImageRefsCore.js';
import { recordMediaSpend } from '../worker/opHandlers/mediaSpendTx.js';
import { writeVideoSettlement, updateVideoSettlementTurn, videoSettlementFromRow } from '../worker/opHandlers/videoSettlementTx.js';
import { planGatewayVideoSettlementWrite } from '../../usage/gatewayVideoSettlementRecord.js';
import { writeModelUsage } from '../worker/opHandlers/modelUsageTx.js';
import { recordPiUsage } from '../worker/opHandlers/piUsageTx.js';
import { createAutoReviewIntentProjection } from '@cindy/maker-shared/auto-review-intent';
import { batchAutoReviewProjection, readAutoReviewProjection } from '../autoReviewProjection.js';
import { registerPluginPage, updatePluginPage } from '../worker/opHandlers/pluginPageRegistration.js';
import { CLOSE_SHARED_TASKS_FOR_SESSION_SQL } from '../sharedTaskClosureSql.js';
import { IDLE_ARCHIVE_GUARD_SQL } from '../../task-management/eligibility.js';
import {
  ACTIVE_BOT_TOOL_RESULT_COMPACT_MIN_BYTES,
  compactStoredToolResult,
  isBotGroupIdleArchiveEligible,
  runCompactSessionToolResultsExtended,
} from '../worker/opHandlers/toolResultCompactionTx.js';
import { assertSessionDeleteTarget, COMMITTED_SIDE_CHAT_WORKER_SQL, ORCA_WORKER_LINK_TEAM_SQL, SIDE_CHAT_CLOSE_TARGET_SQL } from '../sessionDeleteTarget.js';
import { readSqliteMemoryLimits } from '../worker/memoryLimits.js';
import { compactToolCardResultWithProjection } from '../../../shared/toolResultPersistCap.js';
import { UI_ACTION_TRIGGER_PREFIX } from '../../../shared/interruptedTurn.js';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';

import { admitWorkerTransaction, startDbRequest } from './DbTransport.js';
import { isSqliteCorruption, createCorruptDbUnavailableError } from './sqliteCorruption.js';

let cachedInlineDbWorkerCode: string | null = null;

function buildInlineDbWorkerCode(): string {
  return `
const readSqliteMemoryLimits = ${readSqliteMemoryLimits.toString()};
const __name = (fn, name) => Object.defineProperty(fn, "name", { configurable: true, value: name });
const createBotLanePermissionEvaluator = ${createBotLanePermissionEvaluator.toString()};
const groupLaneGuestPolicy = ${groupLaneGuestPolicy.toString()};
const { effectiveBotLanePermissionModeFromPolicy: effectiveBotLanePermissionMode } = createBotLanePermissionEvaluator();
const createScheduledModelBaselineParser = ${createScheduledModelBaselineParser.toString()};
const isPluginEngineProviderIdShape = ${isPluginEngineProviderIdShape.toString()};
const SCHEDULED_BASELINE_PERMISSION_MODES = ${JSON.stringify(SCHEDULED_BASELINE_PERMISSION_MODES)};
const createBotLanePermissionTransactions = ${createBotLanePermissionTransactions.toString()};
const { parseScheduledModelBaseline } = createScheduledModelBaselineParser(isPluginEngineProviderIdShape, SCHEDULED_BASELINE_PERMISSION_MODES);
const { botsReconcileLanePermission } = createBotLanePermissionTransactions({
  asRecord, expectString, parseScheduledModelBaseline, groupLaneGuestPolicy, effectiveBotLanePermissionMode,
});
const normalizeBotName = ${normalizeBotName.toString()};
const createBotTemplatePresetInference = ${createBotTemplatePresetInference.toString()};
const BOT_TEMPLATE_PRESET_IDS = ${JSON.stringify(BOT_TEMPLATE_PRESET_IDS)};
const BOT_TEMPLATE_PRESET_IDENTITIES = ${JSON.stringify(BOT_TEMPLATE_PRESET_IDENTITIES)};
const CINDY_DEFAULT_IDENTITY = ${JSON.stringify(CINDY_DEFAULT_IDENTITY)};
const PREVIOUS_CINDY_DEFAULT_IDENTITY = ${JSON.stringify(PREVIOUS_CINDY_DEFAULT_IDENTITY)};
const inferBotTemplatePresetId = createBotTemplatePresetInference(
  BOT_TEMPLATE_PRESET_IDS, BOT_TEMPLATE_PRESET_IDENTITIES, CINDY_DEFAULT_IDENTITY, PREVIOUS_CINDY_DEFAULT_IDENTITY,
);
const createBotProfileTransactions = ${createBotProfileTransactions.toString()};
const { botsCreateProfile } = createBotProfileTransactions({
  asRecord, expectString, expectNumber, invalidArgs, normalizeBotName, inferBotTemplatePresetId,
});
const pendingAcpRebuild = ${pendingAcpRebuild.toString()};
const applyManualAcpRebuild = ${applyManualAcpRebuild.toString()};
const applyRestoredModelRoute = ${applyRestoredModelRoute.toString()};
const updateOrcaIdentity = ${updateOrcaIdentity.toString()};
const markOrcaMemberRole = ${markOrcaMemberRole.toString()};
const promoteOrcaSideChatLead = ${promoteOrcaSideChatLead.toString()};
const runGoalEditTransaction = ${runGoalEditTransaction.toString()};
const commitGoalEdit = ${commitGoalEdit.toString()};
const runReviewStartTransaction = ${runReviewStartTransaction.toString()};
const runOrcaPeerCollabTransaction = ${runOrcaPeerCollabTransaction.toString()};
const reviewSourceLeaseToken = ${reviewSourceLeaseToken.toString()};
const readReviewRunOwner = ${readReviewRunOwner.toString()};
const REVIEW_SOURCE_LEASE_CLIENT_ID = ${JSON.stringify(REVIEW_SOURCE_LEASE_CLIENT_ID)};
const planMessageDelete = ${planMessageDelete.toString()};
const isHostLeaseDatabaseName = ${isHostLeaseDatabaseName.toString()};
const isVerifiedHostLeaseSchema = ${isVerifiedHostLeaseSchema.toString()};
const scanWorktreeReferenceFiles = ${scanWorktreeReferenceFiles.toString()};
const admitWorkerTransaction = ${admitWorkerTransaction.toString()};
const memberFenceVersion = ${memberFenceVersion.toString()};
const assertMemberFence = ${assertMemberFence.toString()};
const startDbRequest = ${startDbRequest.toString()};
const registerPluginPage = ${registerPluginPage.toString()};
const updatePluginPage = ${updatePluginPage.toString()};
const installDeletedTaskVectorCleanup = ${installDeletedTaskVectorCleanup.toString()};
const installHistorySessionWriteCounters = ${installHistorySessionWriteCounters.toString()};
const installScheduleIndexWriteCounters = ${installScheduleIndexWriteCounters.toString()};
const registerUnicodeLower = ${registerUnicodeLower.toString()};
const isSqliteCorruption = ${isSqliteCorruption.toString()};
const createCorruptDbUnavailableError = ${createCorruptDbUnavailableError.toString()};
let corruptionError = null;
const viewStateCardSql = ${viewStateCardSql.toString()};
const assertViewStateCard = ${assertViewStateCard.toString()};
const saveMcpAppViewState = ${saveMcpAppViewState.toString()};
const deleteDeletedSessionViewStates = ${deleteDeletedSessionViewStates.toString()};
const sanitizeToolResultDiagnostics = ${sanitizeToolResultDiagnostics.toString()};
const extractToolResultDiagnostics = ${extractToolResultDiagnostics.toString()};
const projectToolResultPresentation = ${projectToolResultPresentation.toString()};
const compactToolCardResultWithProjection = ${compactToolCardResultWithProjection.toString()};
const compactToolCardResult = (text, limit, diagnostics, preservePresentation) => compactToolCardResultWithProjection(text, limit, diagnostics, projectToolResultPresentation, preservePresentation);
const createAutoReviewIntentProjection = ${createAutoReviewIntentProjection.toString()};
const readAutoReviewProjection = ${readAutoReviewProjection.toString()};
const batchAutoReviewProjection = ${batchAutoReviewProjection.toString()};
const CLOSE_SHARED_TASKS_FOR_SESSION_SQL = ${JSON.stringify(CLOSE_SHARED_TASKS_FOR_SESSION_SQL)};
const PROJECT_ARCHIVE_GUARD_SQL = ${JSON.stringify(PROJECT_ARCHIVE_GUARD_SQL)};
const IDLE_ARCHIVE_GUARD_SQL = ${JSON.stringify(IDLE_ARCHIVE_GUARD_SQL)};
const isBotGroupIdleArchiveEligible = ${isBotGroupIdleArchiveEligible.toString()};
const ACTIVE_BOT_TOOL_RESULT_COMPACT_MIN_BYTES = ${ACTIVE_BOT_TOOL_RESULT_COMPACT_MIN_BYTES};
const compactStoredToolResult = ${compactStoredToolResult.toString()};
const runCompactSessionToolResultsExtended = ${runCompactSessionToolResultsExtended.toString()};
const COMMITTED_SIDE_CHAT_WORKER_SQL = ${JSON.stringify(COMMITTED_SIDE_CHAT_WORKER_SQL)};
const ORCA_WORKER_LINK_TEAM_SQL = ${JSON.stringify(ORCA_WORKER_LINK_TEAM_SQL)};
const assertSessionDeleteTarget = ${assertSessionDeleteTarget.toString()};
const SIDE_CHAT_CLOSE_TARGET_SQL = ${JSON.stringify(SIDE_CHAT_CLOSE_TARGET_SQL)};
const ACTIVE_REMOTE_WORKER_PROXY_SQL = ${JSON.stringify(ACTIVE_REMOTE_WORKER_PROXY_SQL)};
const ATTACHED_OWNED_REMOTE_WORKER_SQL = ${JSON.stringify(ATTACHED_OWNED_REMOTE_WORKER_SQL)};
const activeRemoteWorkerArchiveError = ${activeRemoteWorkerArchiveError.toString()};
const runChatCacheTransaction = ${runChatCacheTransaction.toString()};
const runPluginCallTransaction = ${runPluginCallTransaction.toString()};
const runPluginUsageTransaction = ${runPluginUsageTransaction.toString()};
const runPruneCompanionHotWindow = ${runPruneCompanionHotWindow.toString()};
const runSessionImportTransaction = ${runSessionImportTransaction.toString()};
const runTaskTagsTransaction = ${runTaskTagsTransaction.toString()};
const insertTaskImageRefs = ${insertTaskImageRefs.toString()};
const copyForkedImageRefs = ${copyForkedImageRefs.toString()};
const recordMediaSpend = ${recordMediaSpend.toString()};
const planGatewayVideoSettlementWrite = ${planGatewayVideoSettlementWrite.toString()};
const videoSettlementFromRow = ${videoSettlementFromRow.toString()};
const updateVideoSettlementTurn = ${updateVideoSettlementTurn.toString()};
const writeVideoSettlement = ${writeVideoSettlement.toString()};
const writeModelUsage = ${writeModelUsage.toString()};
const recordPiUsage = ${recordPiUsage.toString()};
const fastModeToStorage = ${fastModeToStorage.toString()};
const UI_ACTION_TRIGGER_PREFIX = ${JSON.stringify(UI_ACTION_TRIGGER_PREFIX)};
const ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX = ${JSON.stringify(ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX)};
function isEditableVisibleUserRow(row) {
  if (!row || row.role !== 'user') return false;
  if (typeof row.clientId === 'string' && row.clientId.startsWith(ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX)) return false;
  let content = row.content;
  if (typeof content === 'string') {
    if (content.startsWith(UI_ACTION_TRIGGER_PREFIX)) return false;
    try { content = JSON.parse(content); } catch {}
  }
  if (typeof content === 'string' && content.startsWith(UI_ACTION_TRIGGER_PREFIX)) return false;
  if (content && typeof content === 'object' && !Array.isArray(content) && typeof content.text === 'string' && content.text.startsWith(UI_ACTION_TRIGGER_PREFIX)) return false;
  let meta = row.agentMeta;
  if (typeof meta === 'string' && meta.trimStart().startsWith('{')) {
    try { meta = JSON.parse(meta); } catch { meta = null; }
  }
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    if (meta.autoResume === true) return false;
    const parent =
      (typeof meta.parentToolUseId === 'string' && meta.parentToolUseId) ||
      (typeof meta.parentUuid === 'string' && meta.parentUuid) ||
      null;
    if (parent && (/^(?:(?:toolu|call)[_-]|chatcmpl-tool-)/iu.test(parent.trim()) || /^[A-Za-z][A-Za-z0-9_-]*_x*\d+(?:_dup\d+)?$/u.test(parent.trim()))) {
      return false;
    }
  }
  return true;
}
// 旧版 inline worker fallback。默认运行时走 .vite/build/dbWorker.js；
// 这段只作为打包路径回滚口保留，后续验证 macOS / Windows packaged 后删除。
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

if (!parentPort) throw new Error('db worker must be spawned via worker_threads');

// betterSqliteModulePath：主进程 resolveBetterSqliteModuleEntry() 算好的
// better-sqlite3 入口 JS 绝对路径。inline 回滚口也复用真实 file worker 的解析策略，
// 避免 packaged 下裸 require('better-sqlite3') 猜错 node_modules 位置。
let Database = require((workerData && workerData.betterSqliteModulePath) || 'better-sqlite3');
let db = null;
let initError = null;

function postEvent(event, payload) {
  parentPort.postMessage({ event, payload });
}

function postLog(level, scope, payload) {
  postEvent('log', { level, scope, payload });
}

function normalizeParams(params) {
  return Array.isArray(params) ? params : [];
}

function rpcError(err) {
  return {
    code: err && typeof err === 'object' && typeof err.code === 'string'
      ? err.code
      : 'WORKER_RPC_ERROR',
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  };
}

function applyPragmas(nextDb) {
  nextDb.pragma('journal_mode = WAL');
  nextDb.pragma('foreign_keys = ON');
  nextDb.pragma('synchronous = NORMAL');
  nextDb.pragma('temp_store = FILE');
  nextDb.pragma('journal_size_limit = 67108864');
  nextDb.pragma('wal_autocheckpoint = 4000');
  nextDb.pragma('mmap_size = 268435456');
  nextDb.pragma('cache_size = -65536');
  nextDb.pragma('busy_timeout = 5000');
  nextDb.pragma('analysis_limit = 1000');
}

function registerCjkSeg(nextDb) {
  const hanChar = /\\p{Script=Han}/u;
  const letterOrNumber = /[\\p{L}\\p{N}]/u;
  const mark = /\\p{M}/u;
  const whitelist = "('user', 'assistant', 'ask_user', 'plan_review')";
  nextDb.function('cjk_seg', { deterministic: true }, (value) => {
    if (value == null) return null;
    const text = typeof value === 'string' ? value : String(value);
    if (text.length === 0) return text;
    const chars = Array.from(text);
    let out = '';
    let lastBoundary = '';
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      if (mark.test(ch)) {
        out += ch;
        continue;
      }
      if (lastBoundary) {
        const hanNow = hanChar.test(ch);
        const hanPrev = hanChar.test(lastBoundary);
        if ((hanNow && hanPrev) || (hanNow && letterOrNumber.test(lastBoundary)) || (hanPrev && letterOrNumber.test(ch))) {
          out += ' ';
        }
      }
      out += ch;
      lastBoundary = ch;
    }
    return out;
  });
  const row = nextDb.prepare("SELECT cjk_seg(?) AS v").get('探针');
  if (!row || row.v !== '探 针') {
    throw new Error("cjk_seg probe failed: expected '探 针', got " + JSON.stringify(row && row.v));
  }
  const hasMessages = !!nextDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get('messages');
  const hasFts = !!nextDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get('messages_fts');
  const hasRows = !!nextDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get('messages_fts_rows');
  if (!hasMessages || !hasFts || !hasRows) return;
  nextDb.exec('DROP TRIGGER IF EXISTS temp.messages_fts_insert_cjk;');
  nextDb.exec('DROP TRIGGER IF EXISTS temp.messages_fts_update_cjk;');
  nextDb.exec(
    "CREATE TEMP TRIGGER messages_fts_insert_cjk AFTER INSERT ON messages " +
    "WHEN new.rewind_at IS NULL AND new.role IN " + whitelist + " BEGIN " +
    "INSERT OR IGNORE INTO messages_fts_rows(message_id) VALUES (new.id); " +
    "INSERT OR REPLACE INTO messages_fts(rowid, message_id, session_id, role, content) " +
    "SELECT fts_rowid, new.id, new.session_id, new.role, cjk_seg(new.content) " +
    "FROM messages_fts_rows WHERE message_id = new.id; END;",
  );
  nextDb.exec(
    "CREATE TEMP TRIGGER messages_fts_update_cjk AFTER UPDATE OF id, session_id, role, content, rewind_at ON messages " +
    "WHEN old.id IS NOT new.id OR old.session_id IS NOT new.session_id OR old.role IS NOT new.role " +
    "OR old.content IS NOT new.content OR old.rewind_at IS NOT new.rewind_at BEGIN " +
    "DELETE FROM messages_fts WHERE rowid = (SELECT fts_rowid FROM messages_fts_rows WHERE message_id = old.id); " +
    "UPDATE messages_fts_rows SET message_id = new.id WHERE message_id = old.id AND old.id IS NOT new.id; " +
    "INSERT OR IGNORE INTO messages_fts_rows(message_id) SELECT new.id " +
    "WHERE new.rewind_at IS NULL AND new.role IN " + whitelist + "; " +
    "INSERT OR REPLACE INTO messages_fts(rowid, message_id, session_id, role, content) " +
    "SELECT fts_rowid, new.id, new.session_id, new.role, cjk_seg(new.content) FROM messages_fts_rows " +
    "WHERE message_id = new.id AND new.rewind_at IS NULL AND new.role IN " + whitelist + "; END;",
  );
}

function cjkFtsTempTriggersInstalled(nextDb) {
  return nextDb.prepare(
    "SELECT count(*) AS n FROM temp.sqlite_master WHERE type='trigger' AND name IN ('messages_fts_insert_cjk','messages_fts_update_cjk')",
  ).get().n === 2;
}

function ensureCjkFtsTempTriggersInstalled(nextDb) {
  const hasMessages = !!nextDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get('messages');
  const hasFts = !!nextDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get('messages_fts');
  const hasRows = !!nextDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get('messages_fts_rows');
  if (!hasMessages || !hasFts || !hasRows) return;
  if (cjkFtsTempTriggersInstalled(nextDb)) return;
  registerCjkSeg(nextDb);
  if (!cjkFtsTempTriggersInstalled(nextDb)) {
    throw new Error('cjk_seg temp triggers failed to install after retry; refusing to start with a silently-unindexed messages table (#3841)');
  }
}

function hashMigrationFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf-8');
  const normalized = raw.replace(/\\r\\n/g, '\\n');
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function readSchemaVersion(nextDb) {
  try {
    const row = nextDb
      .prepare("SELECT value FROM migration_meta WHERE key='schema_version'")
      .get();
    return row ? parseInt(row.value, 10) : -1;
  } catch (_) {
    return -1;
  }
}

function listPendingMigrations(drizzleDir, currentVersion) {
  const scriptDir = path.join(drizzleDir, 'scripts');
  return fs
    .readdirSync(drizzleDir)
    .filter((fileName) => /^\\d{4}_.+\\.sql$/.test(fileName))
    .map((fileName) => {
      const seq = Number(fileName.slice(0, 4));
      const baseName = fileName.slice(0, -'.sql'.length);
      const tsScriptPath = path.join(scriptDir, baseName + '.ts');
      return {
        seq,
        fileName,
        sqlPath: path.join(drizzleDir, fileName),
        tsScriptPath: fs.existsSync(tsScriptPath) ? tsScriptPath : undefined,
      };
    })
    .filter((migration) => migration.seq > currentVersion)
    .sort((a, b) => a.seq - b.seq);
}

function assertNoPendingMigrations(nextDb, dbPath, drizzleDir) {
  if (!drizzleDir || !fs.existsSync(drizzleDir)) {
    throw Object.assign(new Error('drizzle dir not found for db worker: ' + drizzleDir), {
      code: 'MIGRATION_DIR_MISSING',
    });
  }
  const currentVersion = readSchemaVersion(nextDb);
  const pending = listPendingMigrations(drizzleDir, currentVersion);
  postLog('info', 'db-worker', {
    event: 'dbWorker.migrate.scan',
    dbPath,
    drizzleDir,
    currentVersion,
    pendingCount: pending.length,
  });
  if (pending.length === 0) return;
  throw Object.assign(
    new Error(
      'db worker found ' + pending.length + ' pending migration(s); call localDb.ensureReady before createDbClient',
    ),
    {
      code: 'MIGRATION_REQUIRED',
      pending: pending.map((migration) => ({
        seq: migration.seq,
        fileName: migration.fileName,
      })),
    },
  );
}

function tableExists(nextDb, name) {
  return !!nextDb
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(name);
}

function detectSchemaDrift(nextDb, drizzleDir) {
  if (!drizzleDir || !fs.existsSync(drizzleDir) || !tableExists(nextDb, 'migration_history')) {
    return { status: 'unknown', entries: [] };
  }
  let rows;
  try {
    rows = nextDb
      .prepare('SELECT seq, file_name, content_hash FROM migration_history')
      .all();
  } catch (err) {
    postLog('warn', 'db-worker', {
      event: 'dbWorker.schemaDrift.queryFailed',
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: 'unknown', entries: [] };
  }
  const entries = [];
  let incomplete = false;
  for (const row of rows) {
    const filePath = path.join(drizzleDir, row.file_name);
    if (!fs.existsSync(filePath)) {
      entries.push({ seq: row.seq, fileName: row.file_name, kind: 'missing' });
      continue;
    }
    try {
      const currentHash = hashMigrationFile(filePath);
      if (currentHash !== row.content_hash) {
        entries.push({ seq: row.seq, fileName: row.file_name, kind: 'drifted' });
      }
    } catch (err) {
      incomplete = true;
      postLog('warn', 'db-worker', {
        event: 'dbWorker.schemaDrift.hashFailed',
        fileName: row.file_name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { status: entries.length > 0 ? 'drifted' : incomplete ? 'unknown' : 'clean', entries };
}

function loadSqliteVec(nextDb, sqliteVecExtPath) {
  if (!sqliteVecExtPath) return { loaded: false, error: 'sqlite-vec path not provided' };
  if (!fs.existsSync(sqliteVecExtPath)) {
    return {
      loaded: false,
      error: 'sqlite-vec binary not found at expected path',
      expectedPath: sqliteVecExtPath,
    };
  }
  try {
    nextDb.loadExtension(sqliteVecExtPath);
    const row = nextDb.prepare('SELECT vec_version() as v').get();
    return { loaded: true, version: row && row.v ? row.v : 'unknown' };
  } catch (err) {
    return {
      loaded: false,
      error: err instanceof Error ? err.message : String(err),
      expectedPath: sqliteVecExtPath,
    };
  }
}

const MESSAGE_INSERT_BATCH_SIZE = 200;

function createBatchedValuesWriter(readyDb, sqlPrefix, rowPlaceholder, sqlSuffix, columnsPerRow, batchSize = MESSAGE_INSERT_BATCH_SIZE) {
  const batchParams = [];
  let rowCount = 0;
  let totalChanges = 0;
  let fullBatchStmt = null;
  const flush = () => {
    if (rowCount === 0) return totalChanges;
    if (rowCount === batchSize) {
      if (!fullBatchStmt) {
        fullBatchStmt = readyDb.prepare(
          sqlPrefix + Array.from({ length: batchSize }, () => rowPlaceholder).join(',') + sqlSuffix,
        );
      }
      totalChanges += fullBatchStmt.run(...batchParams).changes;
    } else {
      const tailStmt = readyDb.prepare(
        sqlPrefix + Array.from({ length: rowCount }, () => rowPlaceholder).join(',') + sqlSuffix,
      );
      totalChanges += tailStmt.run(...batchParams).changes;
    }
    batchParams.length = 0;
    rowCount = 0;
    return totalChanges;
  };
  return {
    push: (...values) => {
      if (values.length !== columnsPerRow) {
        throw new RangeError('Expected ' + columnsPerRow + ' parameters, got ' + values.length);
      }
      for (let i = 0; i < values.length; i += 1) {
        batchParams.push(values[i]);
      }
      rowCount += 1;
      if (rowCount === batchSize) flush();
    },
    flush,
  };
}

function createDatabase(opts) {
  const dbPath = opts && typeof opts.dbPath === 'string' && opts.dbPath
    ? opts.dbPath
    : ':memory:';
  const dbOpts = opts && opts.nativeBinding ? { nativeBinding: opts.nativeBinding } : {};
  const nextDb = new Database(dbPath, dbOpts);
  try {
    applyPragmas(nextDb);
    registerUnicodeLower(nextDb);
    registerCjkSeg(nextDb);
    ensureCjkFtsTempTriggersInstalled(nextDb);
    installHistorySessionWriteCounters(nextDb);
    installScheduleIndexWriteCounters(nextDb);
    if (dbPath !== ':memory:') {
      const vec = loadSqliteVec(nextDb, opts.sqliteVecExtPath);
      postLog(vec.loaded ? 'info' : 'warn', 'db-worker', {
        event: 'dbWorker.sqliteVec',
        dbPath,
        ...vec,
      });
      if (vec.loaded) installDeletedTaskVectorCleanup(nextDb);
      parentPort.postMessage({ event: 'vec-status', payload: vec });
      assertNoPendingMigrations(nextDb, dbPath, opts.drizzleDir);
      const drift = detectSchemaDrift(nextDb, opts.drizzleDir);
      postLog(drift.status === 'clean' ? 'info' : 'warn', 'db-worker', {
        event: 'dbWorker.schemaDrift',
        dbPath,
        status: drift.status,
        entryCount: drift.entries.length,
      });
    }
  } catch (err) {
    try {
      nextDb.close();
    } catch (_) {}
    throw err;
  }
  postLog('info', 'db-worker', {
    event: 'dbWorker.init.ok',
    runtimeMode: 'inline',
    ...readSqliteMemoryLimits(nextDb),
    userId: opts && opts.userId,
    dbPath,
  });
  return nextDb;
}

function setDatabase(opts) {
  try {
    db = createDatabase(opts || {});
    initError = null;
  } catch (err) {
    initError = rpcError(err);
    db = null;
    postLog('error', 'db-worker', {
      event: 'dbWorker.init.failed',
      userId: opts && opts.userId,
      dbPath: opts && opts.dbPath,
      error: initError.message,
      code: initError.code,
    });
  }
}

function requireReadyDb() {
  if (db) return db;
  const err = new Error(initError ? initError.message : 'db worker is not initialized');
  err.code = initError ? initError.code : 'INIT_FAILED';
  throw err;
}

function worktreeReferenceQuery(nextDb) {
  const info = nextDb.prepare('PRAGMA table_info(sessions)').all();
  const columns = new Set(info.map((column) => column.name));
  const hasWorktree = columns.has('worktree_path');
  const hasSource = columns.has('source');
  const hasRemote = columns.has('remote_host_id');
  if (!['id', 'status', 'working_dir'].every((name) => columns.has(name))
    || (hasSource && !hasWorktree) || (hasRemote && !hasSource)) {
    throw new Error('unsupported task reference schema');
  }
  const status = hasRemote ? 'status' : 'NULL';
  return 'SELECT id, ' + status + ' AS status, ' + (hasSource ? 'source' : 'NULL') + ' AS source, '
    + 'working_dir AS workingDir, ' + (hasWorktree ? 'worktree_path' : 'NULL') + ' AS worktreePath '
    + 'FROM sessions' + (hasRemote ? ' WHERE remote_host_id IS NULL' : '');
}

function readLocalWorktreeReferences() {
  const location = db.prepare('PRAGMA database_list').all();
  const main = location.find((entry) => entry.name === 'main');
  const databasePath = main && main.file;
  if (!databasePath || !path.isAbsolute(databasePath)) throw new Error('task database path unavailable');
  const currentPath = path.resolve(databasePath);
  const root = path.dirname(currentPath);
  const profiles = path.join(root, 'profiles');
  if (fs.existsSync(profiles) && fs.readdirSync(profiles).length) {
    throw new Error('profile database catalog requires a compatible reader');
  }
  const rows = [];
  scanWorktreeReferenceFiles(fs, path, currentPath, (file, isCurrent) => {
    let nextDb;
    try {
      nextDb = isCurrent ? db : new Database(file, {
        readonly: true, fileMustExist: true,
        ...(workerData && workerData.nativeBinding ? { nativeBinding: workerData.nativeBinding } : {}),
      });
      if (!isCurrent && isHostLeaseDatabaseName(path.basename(file)) && isVerifiedHostLeaseSchema(nextDb)) return;
      const references = nextDb.transaction(() => nextDb.prepare(worktreeReferenceQuery(nextDb)).all())();
      rows.push(...references.map((row) => ({ ...row, currentDatabase: isCurrent })));
    } catch (error) {
      if (!isCurrent && isSqliteCorruption(error)) {
        throw Object.assign(new Error('Task reference source is corrupt'), { code: 'DB_REFERENCE_SOURCE_CORRUPT', cause: error });
      }
      throw error;
    } finally {
      if (!isCurrent && nextDb) nextDb.close();
    }
  });
  return rows;
}

const MAX_ATTEMPTS = 5;
const RETRY_BACKOFF_MS = [1000, 5000, 30000, 5 * 60000, 30 * 60000];

function dispatchTx(readyDb, payload, admitted = false) {
  return batchAutoReviewProjection(readyDb, expectString(asRecord(payload, 'tx args').name, 'name'), () => dispatchTransaction(readyDb, payload, admitted));
}

function dispatchTransaction(readyDb, payload, admitted) {
  const request = asRecord(payload, 'tx args');
  const name = expectString(request.name, 'name');
  switch (name) {
    case 'usage.writeVideoSettlement':
      return writeVideoSettlement(readyDb, request.args, { plan: planGatewayVideoSettlementWrite, fromRow: videoSettlementFromRow, updateTurn: updateVideoSettlementTurn, recordSpend: recordMediaSpend });
    case 'usage.recordMediaSpend':
      return recordMediaSpend(readyDb, request.args);
    case 'usage.recordModelUsage':
      return readyDb.transaction(() => writeModelUsage(readyDb, request.args))();
    case 'usage.recordPiUsage':
      return recordPiUsage(readyDb, request.args, writeModelUsage);
    case 'chatCache.execute':
      return runChatCacheTransaction(readyDb, request.args);
    case 'authorization.readProjection':
      return readAutoReviewProjection(readyDb, request.args, createAutoReviewIntentProjection);
    case 'rewind.commit':
      if (request.args?.requireHistoryWriter === true && !admitted) throw new Error('History writer is unavailable');
      return readyDb.transaction(() => rewindCommit(readyDb, request.args)).immediate();
    case 'session.treeRehydrate':
      return sessionTreeRehydrate(readyDb, request.args);
    case 'fork.session':
      return forkSession(readyDb, request.args);
    case 'embedding.markDone':
      return embeddingMarkDone(readyDb, request.args);
    case 'embedding.commit':
      return embeddingCommit(readyDb, request.args);
    case 'embedding.recordFailures':
      return embeddingRecordFailures(readyDb, request.args);
    case 'embedding.enqueue':
      return embeddingEnqueue(readyDb, request.args);
    case 'orca.reserveWorkerCreation':
      return orcaReserveWorkerCreation(readyDb, request.args);
    case 'orca.renewWorkerCreationReservation':
      return orcaRenewWorkerCreationReservation(readyDb, request.args);
    case 'orca.releaseWorkerCreationReservation':
      return orcaReleaseWorkerCreationReservation(readyDb, request.args);
    case 'orca.upsertWorker':
      return orcaUpsertWorker(readyDb, request.args);
    case 'orca.updateWorkerIdentity': return updateOrcaIdentity(readyDb, request.args);
    case 'orca.markMemberRole': return markOrcaMemberRole(readyDb, request.args);
    case 'orca.promoteSideChatLead': return promoteOrcaSideChatLead(readyDb, request.args);
    case 'orca.setWorkerFocus':
      return orcaSetWorkerFocus(readyDb, request.args);
    case 'orca.removeWorker':
      return orcaRemoveWorker(readyDb, request.args);
    case 'orca.cancelStaleTeams':
      return orcaCancelStaleTeams(readyDb, request.args);
    case 'orca.archiveWorkersByTeam':
      return orcaArchiveWorkersByTeam(readyDb, request.args);
    case 'orca.reconcileInactiveTeamWorkersForLead':
      return orcaReconcileInactiveTeamWorkersForLead(readyDb, request.args);
    case 'sessions.renameTitles':
      return sessionsRenameTitles(readyDb, request.args);
    case 'sessions.setStatus':
      return sessionsSetStatus(readyDb, request.args);
    case 'sessions.setTerminalStatus':
      return sessionsSetTerminalStatus(readyDb, request.args);
    case 'recentWorkdirs.mergeWindowsIdentity':
      return recentWorkdirsMergeWindowsIdentity(readyDb, request.args);
    case 'recentWorkdirs.removeWindowsIdentity':
      return recentWorkdirsRemoveWindowsIdentity(readyDb, request.args);
    case 'pluginUsage.execute': return runPluginUsageTransaction(readyDb, request.args);
    case 'pluginCall.execute': return runPluginCallTransaction(readyDb, request.args);
    case 'sessionImport.execute': return runSessionImportTransaction(readyDb, request.args);
    case 'taskTags.execute': return runTaskTagsTransaction(readyDb, request.args);
    case 'projectAliases.replaceIdentity':
      return projectAliasesReplaceIdentity(readyDb, request.args);
    case 'toolResults.compactSession':
      return compactSessionToolResults(readyDb, request.args);
    case 'session.agentSwitchFallback':
      return sessionAgentSwitchFallback(readyDb, request.args);
    case 'session.agentSwitchWithBoundary':
      return sessionAgentSwitchWithBoundary(readyDb, request.args);
    case 'context.rebuild':
      return contextRebuild(readyDb, request.args);
    case 'pluginTasks.createPage':
      return registerPluginPage(readyDb, request.args);
    case 'pluginTasks.updatePage':
      return updatePluginPage(readyDb, request.args);
    case 'mcpApps.viewState.save':
      return saveMcpAppViewState(readyDb, request.args);
    case 'bots.createProfile':
      return botsCreateProfile(readyDb, request.args);
    case 'bots.reconcileLanePermission':
      return botsReconcileLanePermission(readyDb, request.args);
    case 'goal.edit':
      return runGoalEditTransaction(readyDb, request.args, commitGoalEdit, messageInsert);
    case 'message.insert':
      return messageInsert(readyDb, request.args);
    case 'message.updateContent':
      return messageUpdateContent(readyDb, request.args);
    case 'reviewStart.receipt':
      return runReviewStartTransaction(readyDb, request.args, messageLeaseMutate, REVIEW_SOURCE_LEASE_CLIENT_ID, reviewSourceLeaseToken, readReviewRunOwner);
    case 'orcaPeerCollab.tx':
      return runOrcaPeerCollabTransaction(readyDb, request.args);
    case 'message.leaseMutate':
      return messageLeaseMutate(readyDb, request.args);
    case 'message.rewindUserAfterClear':
      return messageRewindUserAfterClear(readyDb, request.args);
    case 'message.purgeRewoundSchedulerPrompts':
      return messagePurgeRewoundSchedulerPrompts(readyDb, request.args);
    case 'message.deleteTarget': {
      const req = asRecord(request.args, 'message.deleteTarget');
      return planMessageDelete(readyDb, expectString(req.sessionId, 'sessionId'), expectString(req.clientId, 'clientId'),
        tool => crypto.createHash('sha256').update(tool).digest('hex'), UI_ACTION_TRIGGER_PREFIX)?.target ?? null;
    }
    case 'message.delete':
      return messageDelete(readyDb, request.args);
    case 'messages.pruneCompanionHotWindow':
      return runPruneCompanionHotWindow(readyDb, request.args);
    case 'im.deleteBindings':
      return imDeleteBindings(readyDb, request.args);
    case 'im.replaceBinding':
      return imReplaceBinding(readyDb, request.args);
    case 'skillUsage.applyMutation':
      return skillUsageApplyMutation(readyDb, request.args);
    case 'session.importShare':
      return sessionImportShare(readyDb, request.args);
    default:
      throw Object.assign(new Error('unknown tx: ' + name), { code: 'UNKNOWN_TX' });
  }
}

function recentWorkdirsMergeWindowsIdentity(readyDb, args) {
  const payload = asRecord(args, 'recentWorkdirs.mergeWindowsIdentity args');
  const path = expectString(payload.path, 'path');
  const lastUsedAt = expectNumber(payload.lastUsedAt, 'lastUsedAt');
  return readyDb.transaction(() => {
    const matches = recentWorkdirWindowsIdentityRows(readyDb, path);
    const representative = matches
      .slice()
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.rowid - b.rowid)[0];
    const representativePath = representative?.path ?? path;
    const newestTimestamp = Math.max(lastUsedAt, ...matches.map((row) => row.lastUsedAt));
    readyDb
      .prepare(
        'INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET last_used_at = MAX(recent_workdirs.last_used_at, excluded.last_used_at)',
      )
      .run(representativePath, newestTimestamp);
    const removeVariant = readyDb.prepare('DELETE FROM recent_workdirs WHERE path = ?');
    for (const row of matches) {
      if (row.path !== representativePath) removeVariant.run(row.path);
    }
  })();
}

function recentWorkdirsRemoveWindowsIdentity(readyDb, args) {
  const payload = asRecord(args, 'recentWorkdirs.removeWindowsIdentity args');
  const path = expectString(payload.path, 'path');
  return readyDb.transaction(() => {
    const matches = recentWorkdirWindowsIdentityRows(readyDb, path);
    const removeVariant = readyDb.prepare('DELETE FROM recent_workdirs WHERE path = ?');
    let changes = 0;
    for (const row of matches) changes += removeVariant.run(row.path).changes;
    return { changes };
  })();
}

function recentWorkdirWindowsIdentityRows(readyDb, path) {
  const identity = path.toLowerCase();
  return readyDb
    .prepare('SELECT rowid, path, last_used_at AS lastUsedAt FROM recent_workdirs')
    .all()
    .filter((row) => row.path.toLowerCase() === identity);
}

function projectAliasesReplaceIdentity(readyDb, args) {
  const payload = asRecord(args, 'projectAliases.replaceIdentity args');
  const projectKey = expectString(payload.projectKey, 'projectKey');
  const comparisonKey = expectString(payload.comparisonKey, 'comparisonKey');
  if (typeof payload.foldCase !== 'boolean') throw invalidArgs('foldCase must be a boolean');
  const alias = nullableString(payload.alias);
  const updatedAt = expectNumber(payload.updatedAt, 'updatedAt');
  return readyDb.transaction(() => {
    const rows = readyDb.prepare('SELECT project_key AS projectKey FROM project_aliases').all();
    const removeAlias = readyDb.prepare('DELETE FROM project_aliases WHERE project_key = ?');
    for (const row of rows) {
      const identity = payload.foldCase ? row.projectKey.toLowerCase() : row.projectKey;
      if (identity === comparisonKey) removeAlias.run(row.projectKey);
    }
    if (alias == null) return null;
    readyDb
      .prepare('INSERT INTO project_aliases (project_key, alias, updated_at) VALUES (?, ?, ?)')
      .run(projectKey, alias, updatedAt);
    return { projectKey, alias, updatedAt };
  })();
}

// Keep in sync with worker/opHandlers/tx.ts:skillUsageApplyMutation.
function skillUsageApplyMutation(readyDb, args) {
  const payload = asRecord(args, 'skillUsage.applyMutation args');
  const kind = expectString(payload.kind, 'kind');
  if (kind === 'persist') {
    const rawSource = asRecord(payload.source, 'source');
    const source = {
      rawFilePath: expectString(rawSource.rawFilePath, 'source.rawFilePath'),
      analyzerVersion: expectString(rawSource.analyzerVersion, 'source.analyzerVersion'),
      agentKind: expectString(rawSource.agentKind, 'source.agentKind'),
      sessionId: expectString(rawSource.sessionId, 'source.sessionId'),
      sdkSessionId: expectString(rawSource.sdkSessionId, 'source.sdkSessionId'),
      mtimeMs: expectNumber(rawSource.mtimeMs, 'source.mtimeMs'),
      sizeBytes: expectNumber(rawSource.sizeBytes, 'source.sizeBytes'),
      scannedAt: expectNumber(rawSource.scannedAt, 'source.scannedAt'),
    };
    const exposures = expectArray(payload.exposures, 'exposures');
    const upsertSource = readyDb.prepare(
      "INSERT INTO skill_usage_sources (raw_file_path, analyzer_version, agent_kind, session_id, sdk_session_id, mtime_ms, size_bytes, last_scanned_at, status, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ok', NULL) ON CONFLICT(raw_file_path) DO UPDATE SET analyzer_version = excluded.analyzer_version, agent_kind = excluded.agent_kind, session_id = excluded.session_id, sdk_session_id = excluded.sdk_session_id, mtime_ms = excluded.mtime_ms, size_bytes = excluded.size_bytes, last_scanned_at = excluded.last_scanned_at, status = 'ok', error = NULL",
    );
    const deleteExposure = readyDb.prepare(
      'DELETE FROM skill_usage_exposures WHERE raw_file_path = ? AND analyzer_version = ?',
    );
    const insertExposure = readyDb.prepare(
      'INSERT INTO skill_usage_exposures (id, analyzer_version, raw_file_path, raw_line_no, session_id, sdk_session_id, agent_kind, skill_name, skill_path, skill_document_hash, exposure_content_hash, document_hash_source, source, tool_use_id, seen_at, tool_call_count, repeated_tool_call_count, tool_error_count, command_call_count, command_failure_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    return readyDb.transaction(() => {
      upsertSource.run(source.rawFilePath, source.analyzerVersion, source.agentKind, source.sessionId, source.sdkSessionId, source.mtimeMs, source.sizeBytes, source.scannedAt);
      deleteExposure.run(source.rawFilePath, source.analyzerVersion);
      for (let index = 0; index < exposures.length; index += 1) {
        const row = asRecord(exposures[index], 'exposures.' + index);
        insertExposure.run(
          source.analyzerVersion + ':' + expectString(row.id, 'exposures.' + index + '.id'),
          source.analyzerVersion,
          expectString(row.rawFilePath, 'exposures.' + index + '.rawFilePath'),
          expectNumber(row.rawLineNo, 'exposures.' + index + '.rawLineNo'),
          expectString(row.sessionId, 'exposures.' + index + '.sessionId'),
          expectString(row.sdkSessionId, 'exposures.' + index + '.sdkSessionId'),
          expectString(row.agentKind, 'exposures.' + index + '.agentKind'),
          expectString(row.skillName, 'exposures.' + index + '.skillName'),
          nullableString(row.skillPath),
          nullableString(row.skillDocumentHash),
          expectString(row.exposureContentHash, 'exposures.' + index + '.exposureContentHash'),
          expectString(row.documentHashSource, 'exposures.' + index + '.documentHashSource'),
          expectString(row.source, 'exposures.' + index + '.source'),
          nullableString(row.toolUseId),
          expectNumber(row.seenAt, 'exposures.' + index + '.seenAt'),
          expectNumber(row.toolCallCount, 'exposures.' + index + '.toolCallCount'),
          expectNumber(row.repeatedToolCallCount, 'exposures.' + index + '.repeatedToolCallCount'),
          expectNumber(row.toolErrorCount, 'exposures.' + index + '.toolErrorCount'),
          expectNumber(row.commandCallCount, 'exposures.' + index + '.commandCallCount'),
          expectNumber(row.commandFailureCount, 'exposures.' + index + '.commandFailureCount'),
        );
      }
    })();
  }
  if (kind === 'deleteBefore') {
    const analyzerVersion = expectString(payload.analyzerVersion, 'analyzerVersion');
    const recentSince = expectNumber(payload.recentSince, 'recentSince');
    return readyDb.transaction(() => {
      readyDb.prepare('DELETE FROM skill_usage_exposures WHERE analyzer_version = ? AND seen_at < ?').run(analyzerVersion, recentSince);
      readyDb.prepare('DELETE FROM skill_usage_sources WHERE analyzer_version = ? AND mtime_ms < ? AND raw_file_path NOT IN (SELECT raw_file_path FROM skill_usage_exposures)').run(analyzerVersion, recentSince);
    })();
  }
  if (kind === 'carryForward') {
    const fromVersion = expectString(payload.fromVersion, 'fromVersion');
    const toVersion = expectString(payload.toVersion, 'toVersion');
    const rawFilePaths = JSON.stringify(expectArray(payload.rawFilePaths, 'rawFilePaths')
      .map((value, index) => expectString(value, 'rawFilePaths.' + index)));
    return readyDb.transaction(() => {
      readyDb.prepare('UPDATE skill_usage_exposures SET analyzer_version = ? WHERE analyzer_version = ? AND raw_file_path IN (SELECT CAST(value AS TEXT) FROM json_each(?))').run(toVersion, fromVersion, rawFilePaths);
      readyDb.prepare('UPDATE skill_usage_sources SET analyzer_version = ? WHERE analyzer_version = ? AND raw_file_path IN (SELECT CAST(value AS TEXT) FROM json_each(?))').run(toVersion, fromVersion, rawFilePaths);
    })();
  }
  if (kind === 'promote') {
    const analyzerVersion = expectString(payload.analyzerVersion, 'analyzerVersion');
    return readyDb.transaction(() => {
      readyDb.prepare("INSERT INTO migration_meta (key, value) VALUES ('skill_usage_analyzer_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(analyzerVersion);
      readyDb.prepare('DELETE FROM skill_usage_exposures WHERE analyzer_version <> ?').run(analyzerVersion);
    })();
  }
  throw invalidArgs('unknown skill usage mutation: ' + kind);
}

// ⚠️ 与 worker/opHandlers/tx.ts 的 imDeleteBindings 保持一致。
function imDeleteBindings(readyDb, args) {
  const payload = asRecord(args, 'im.deleteBindings args');
  const identities = expectArray(payload.identities, 'identities').map((raw, index) => {
    const identity = asRecord(raw, 'identities.' + index);
    return {
      channel: expectString(identity.channel, 'identities.' + index + '.channel'),
      botContextId: expectString(identity.botContextId, 'identities.' + index + '.botContextId'),
      userId: expectString(identity.userId, 'identities.' + index + '.userId'),
      scopeKey: expectString(identity.scopeKey, 'identities.' + index + '.scopeKey'),
    };
  });
  const deleteBinding = readyDb.prepare(
    'DELETE FROM im_bindings WHERE channel = ? AND bot_context_id = ? AND user_id = ? AND scope_key = ?',
  );
  return readyDb.transaction(() => {
    for (const identity of identities) {
      deleteBinding.run(
        identity.channel,
        identity.botContextId,
        identity.userId,
        identity.scopeKey,
      );
    }
  })();
}

// ⚠️ 与 worker/opHandlers/tx.ts 的 imReplaceBinding 保持一致。
function imReplaceBinding(readyDb, args) {
  const payload = asRecord(args, 'im.replaceBinding args');
  const channel = expectString(payload.channel, 'channel');
  const botContextId = expectString(payload.botContextId, 'botContextId');
  const userId = expectString(payload.userId, 'userId');
  const scopeKey = expectString(payload.scopeKey, 'scopeKey');
  const targetSessionId = expectString(payload.targetSessionId, 'targetSessionId');
  const attachedAt = expectNumber(payload.attachedAt, 'attachedAt');
  const attachedViaCardMessageId = nullableString(payload.attachedViaCardMessageId);
  return readyDb.transaction(() => {
    readyDb.prepare(
      'DELETE FROM im_bindings WHERE target_session_id = ? OR (channel = ? AND bot_context_id = ? AND user_id = ? AND scope_key = ?)',
    ).run(targetSessionId, channel, botContextId, userId, scopeKey);
    readyDb.prepare(
      'INSERT INTO im_bindings (channel, bot_context_id, user_id, scope_key, target_session_id, attached_at, attached_via_card_message_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      channel,
      botContextId,
      userId,
      scopeKey,
      targetSessionId,
      attachedAt,
      attachedViaCardMessageId,
    );
  })();
}

// ⚠️ 与 worker/opHandlers/tx.ts 的同名事务保持一致。
function sessionAgentSwitchFallback(readyDb, args) {
  const payload = asRecord(args, 'session.agentSwitchFallback args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const boundaryClientId = expectString(payload.boundaryClientId, 'boundaryClientId');
  const boundaryContent = expectString(payload.boundaryContent, 'boundaryContent');
  const updatedAt = expectNumber(payload.updatedAt, 'updatedAt');
  return readyDb.transaction(() => {
    const sessionResult = readyDb.prepare(
      'UPDATE sessions SET sdk_session_id = NULL, context_tokens = 0, updated_at = ? WHERE id = ?',
    ).run(updatedAt, sessionId);
    if (sessionResult.changes !== 1) {
      throw Object.assign(new Error('Session 不存在: ' + sessionId), { code: 'NOT_FOUND' });
    }
    const boundaryResult = readyDb.prepare(
      "UPDATE messages SET content = ? WHERE session_id = ? AND client_id = ? AND role = 'agent_switch' AND rewind_at IS NULL",
    ).run(boundaryContent, sessionId, boundaryClientId);
    if (boundaryResult.changes !== 1) {
      throw Object.assign(new Error('Agent switch boundary 不存在: ' + boundaryClientId), {
        code: 'NOT_FOUND',
      });
    }
  })();
}

// ⚠️ 与 worker/opHandlers/tx.ts 的同名事务保持一致。
function sessionAgentSwitchWithBoundary(readyDb, args) {
  const payload = asRecord(args, 'session.agentSwitchWithBoundary args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const row = asRecord(payload.row, 'row');
  const rowSql = expectString(row.sql, 'row.sql');
  if (!Array.isArray(row.params)) throw Object.assign(new Error('row.params must be an array'), { code: 'INVALID_PARAMS' });
  const rowParams = row.params;
  if (!/^update "sessions" set /.test(rowSql) || !rowSql.endsWith(' where "sessions"."id" = ?') || rowParams[rowParams.length - 1] !== sessionId) {
    throw Object.assign(new Error('Agent switch row must update only its own session'), { code: 'INVALID_PARAMS' });
  }
  const boundary = asRecord(payload.boundary, 'boundary');
  const boundaryId = expectString(boundary.id, 'boundary.id');
  const boundaryClientId = expectString(boundary.clientId, 'boundary.clientId');
  const boundaryContent = expectString(boundary.content, 'boundary.content');
  const boundaryCreatedAt = expectNumber(boundary.createdAt, 'boundary.createdAt');
  return readyDb.transaction(() => {
    if (readyDb.prepare(rowSql).run(...rowParams).changes !== 1) {
      throw Object.assign(new Error('Session 不存在: ' + sessionId), { code: 'NOT_FOUND' });
    }
    readyDb.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, 'agent_switch', ?, NULL, NULL, NULL, ?)",
    ).run(boundaryId, boundaryClientId, sessionId, boundaryContent, boundaryCreatedAt);
    readyDb.prepare('UPDATE sessions SET list_message_count = list_message_count + 1 WHERE id = ?').run(sessionId);
  })();
}

// ⚠️ 与 worker/opHandlers/tx.ts 的同名事务保持一致。
function contextRebuild(readyDb, args) {
  const payload = asRecord(args, 'context.rebuild args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const markerId = expectString(payload.markerId, 'markerId');
  const markerClientId = expectString(payload.markerClientId, 'markerClientId');
  const markerContent = expectString(payload.markerContent, 'markerContent');
  const markerCreatedAt = expectNumber(payload.markerCreatedAt, 'markerCreatedAt');
  const updatedAt = expectNumber(payload.updatedAt, 'updatedAt');
  const expectedClearedAt =
    payload.expectedClearedAt === undefined || payload.expectedClearedAt === null
      ? null
      : expectNumber(payload.expectedClearedAt, 'expectedClearedAt');
  const commit = readyDb.transaction(() => {
    let timestamp = markerCreatedAt;
    if (payload.manualAcp !== undefined) {
      const condition = asRecord(payload.manualAcp, 'manualAcp');
      const outcome = applyManualAcpRebuild(readyDb, sessionId, condition.sdkSessionId, expectedClearedAt, Math.max(markerCreatedAt, updatedAt));
      if (outcome.reused) return outcome;
      timestamp = outcome.updatedAt;
    } else if (payload.restoredModelRoute !== undefined) {
      timestamp = applyRestoredModelRoute(readyDb, sessionId, asRecord(payload.restoredModelRoute, 'restoredModelRoute'),
        expectString(payload.expectedSdkSessionId, 'expectedSdkSessionId'), expectedClearedAt, Math.max(markerCreatedAt, updatedAt));
    } else {
      const replacement = payload.replacementRoute === undefined
        ? null : asRecord(payload.replacementRoute, 'replacementRoute');
      const sessionResult = replacement
        ? readyDb.prepare(
            'UPDATE sessions SET sdk_session_id = NULL, context_tokens = 0, updated_at = ?, list_message_count = NULL, model = ?, provider_id = ?, effort = COALESCE(?, effort), fast_mode = ? WHERE id = ? AND ifnull(cleared_at, -1) = ifnull(?, -1) AND sdk_session_id = ? AND status != ?',
          ).run(updatedAt, expectString(replacement.model, 'replacementRoute.model'),
            nullableString(replacement.providerId), nullableString(replacement.effort),
            fastModeToStorage(replacement.fastMode), sessionId, expectedClearedAt,
            expectString(replacement.expectedSdkSessionId, 'replacementRoute.expectedSdkSessionId'), 'deleted')
        : payload.expectedSdkSessionId !== undefined
          ? readyDb.prepare(
              'UPDATE sessions SET sdk_session_id = NULL, context_tokens = 0, updated_at = ?, list_message_count = NULL WHERE id = ? AND ifnull(cleared_at, -1) = ifnull(?, -1) AND sdk_session_id = ? AND status != ?',
            ).run(updatedAt, sessionId, expectedClearedAt, expectString(payload.expectedSdkSessionId, 'expectedSdkSessionId'), 'deleted')
        : readyDb.prepare(
            'UPDATE sessions SET sdk_session_id = NULL, context_tokens = 0, updated_at = ?, list_message_count = NULL WHERE id = ? AND ifnull(cleared_at, -1) = ifnull(?, -1)',
          ).run(updatedAt, sessionId, expectedClearedAt);
      if (sessionResult.changes !== 1) {
        throw Object.assign(new Error('Session missing or clear-boundary changed: ' + sessionId), {
          code: 'PRECONDITION_FAILED',
        });
      }
      // 只追加新边界。删掉更早的 context_rebuild 会让 fork 丢掉中间失效点。
    }
    readyDb.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, 'context_rebuild', ?, ?, ?)",
    ).run(markerId, markerClientId, sessionId, markerContent, timestamp, timestamp);
    if (payload.manualAcp !== undefined || payload.restoredModelRoute !== undefined) return { updatedAt: timestamp };
  });
  return payload.manualAcp !== undefined || payload.restoredModelRoute !== undefined ? commit.immediate() : commit();
}

// ⚠️ 与 worker/opHandlers/tx.ts 的同名事务保持一致。
function messageInsert(readyDb, args) {
  const payload = asRecord(args, 'message.insert args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const id = expectString(payload.id, 'id');
  const clientId = expectString(payload.clientId, 'clientId');
  const role = expectString(payload.role, 'role');
  const content = expectString(payload.content, 'content');
  const toolUseId = nullableString(payload.toolUseId);
  const agentMeta = nullableString(payload.agentMeta);
  const agentKind = nullableString(payload.agentKind);
  const createdAt = expectNumber(payload.createdAt, 'createdAt');
  const guarded = payload.guarded === true;
  const expected =
    payload.expectedClearBoundaryMs === undefined || payload.expectedClearBoundaryMs === null
      ? null
      : expectNumber(payload.expectedClearBoundaryMs, 'expectedClearBoundaryMs');
  return readyDb.transaction(() => {
    let changes = 0;
    // Connection-local stages never enter history, counts or persistent FTS.
    // SQLite discards them automatically when this worker exits.
    if (payload.publication) {
      readyDb.exec('CREATE TEMP TABLE IF NOT EXISTS cindy_pending_message_publications (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER NOT NULL)');
    }
    if (payload.publication === 'publish') {
      if (payload.publicationGuard !== undefined) {
        const guard = asRecord(payload.publicationGuard, 'publicationGuard');
        const nativeId = guard.sdkSessionId === null ? null : expectString(guard.sdkSessionId, 'publicationGuard.sdkSessionId');
        const matches = readyDb.prepare(
          "SELECT 1 FROM sessions WHERE id = ? AND status NOT IN ('deleted', 'archived') AND sdk_session_id IS ? AND cleared_at IS ?",
        ).get(sessionId, nativeId, nullableNumber(guard.clearedAt));
        if (!matches) return { changes: 0 };
      }
      changes = readyDb.prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at) SELECT id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at FROM temp.cindy_pending_message_publications WHERE id = ? AND session_id = ? AND client_id = ?',
      ).run(id, sessionId, clientId).changes;
      if (changes > 0) readyDb.prepare('DELETE FROM temp.cindy_pending_message_publications WHERE id = ? AND session_id = ?').run(id, sessionId);
    } else if (payload.publication === 'rollback') {
      // CAS the complete published row; never remove a replacement or edited row.
      changes = readyDb.prepare(
        'DELETE FROM messages WHERE id = ? AND session_id = ? AND client_id = ? AND role = ? AND content = ? AND tool_use_id IS ? AND agent_meta IS ? AND agent_kind IS ? AND created_at = ? AND rewind_at IS NULL',
      ).run(id, sessionId, clientId, role, content, toolUseId, agentMeta, agentKind, createdAt).changes;
    } else if (payload.publication === 'discard') {
      changes = readyDb.prepare('DELETE FROM temp.cindy_pending_message_publications WHERE id = ? AND session_id = ? AND client_id = ?').run(id, sessionId, clientId).changes;
    } else if (payload.publication === 'stage') {
      changes = readyDb.prepare(
        'INSERT INTO temp.cindy_pending_message_publications (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(id, clientId, sessionId, role, content, toolUseId, agentMeta, agentKind, createdAt).changes;
    } else if (guarded) {
      changes = readyDb.prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? FROM sessions AS s WHERE s.id = ? AND COALESCE(s.cleared_at, -1) = COALESCE(?, -1) ON CONFLICT(session_id, client_id) DO NOTHING',
      ).run(id, clientId, sessionId, role, content, toolUseId, agentMeta, agentKind, createdAt, sessionId, expected).changes;
    } else {
      changes = readyDb.prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(id, clientId, sessionId, role, content, toolUseId, agentMeta, agentKind, createdAt).changes;
    }
    if (changes > 0 && (!payload.publication || payload.publication === 'publish' || payload.publication === 'rollback')) {
      const rollback = payload.publication === 'rollback';
      if (role === 'user' || role === 'assistant') {
        readyDb.prepare(rollback
          ? 'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL, list_message_count = NULL WHERE id = ?'
          : 'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL, list_message_count = list_message_count + 1 WHERE id = ?',
        ).run(sessionId);
      } else {
        readyDb.prepare(rollback
          ? 'UPDATE sessions SET list_message_count = NULL WHERE id = ?'
          : 'UPDATE sessions SET list_message_count = list_message_count + 1 WHERE id = ?',
        ).run(sessionId);
      }
    }
    return { changes };
  })();
}

function messageUpdateContent(readyDb, args) {
  const payload = asRecord(args, 'message.updateContent args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const clientId = expectString(payload.clientId, 'clientId');
  const content = expectString(payload.content, 'content');
  const visible = payload.unlessRewound === true ? ' AND rewind_at IS NULL' : '';
  return readyDb.transaction(() => {
    const changes = readyDb.prepare(
      'UPDATE messages SET content = ? WHERE session_id = ? AND client_id = ?' + visible,
    ).run(content, sessionId, clientId).changes;
    if (changes > 0) {
      const row = readyDb.prepare(
        'SELECT role, rewind_at FROM messages WHERE session_id = ? AND client_id = ? LIMIT 1',
      ).get(sessionId, clientId);
      if (row && row.rewind_at == null && (row.role === 'user' || row.role === 'assistant')) {
        readyDb.prepare(
          'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL WHERE id = ?',
        ).run(sessionId);
      }
    }
    return { changes };
  })();
}

function messageLeaseMutate(readyDb, args) {
  const payload = asRecord(args, 'message.leaseMutate args');
  const op = expectString(payload.op, 'op');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const clientId = expectString(payload.clientId, 'clientId');
  return readyDb.transaction(() => {
    let changes = 0;
    if (op === 'insert') {
      const createdAt = expectNumber(payload.createdAt, 'createdAt');
      changes = readyDb.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?) ON CONFLICT(session_id, client_id) DO NOTHING",
      ).run(
        expectString(payload.id, 'id'),
        clientId,
        sessionId,
        expectString(payload.content, 'content'),
        nullableString(payload.agentMeta),
        createdAt,
        createdAt,
      ).changes;
    } else if (op === 'deleteByContent') {
      changes = readyDb.prepare(
        'DELETE FROM messages WHERE session_id = ? AND client_id = ? AND content = ?',
      ).run(sessionId, clientId, expectString(payload.content, 'content')).changes;
    } else if (op === 'deleteById') {
      changes = readyDb.prepare(
        'DELETE FROM messages WHERE id = ? AND session_id = ? AND client_id = ?',
      ).run(expectString(payload.id, 'id'), sessionId, clientId).changes;
    } else {
      throw Object.assign(new Error('unknown message.leaseMutate op: ' + op), { code: 'INVALID_ARGS' });
    }
    if (changes > 0) {
      if (op === 'insert') {
        readyDb.prepare('UPDATE sessions SET list_message_count = list_message_count + ? WHERE id = ?').run(changes, sessionId);
      } else {
        readyDb.prepare(
          'UPDATE sessions SET list_message_count = CASE WHEN list_message_count >= ? THEN list_message_count - ? END WHERE id = ?',
        ).run(changes, changes, sessionId);
      }
    }
    return { changes };
  })();
}

function messageRewindUserAfterClear(readyDb, args) {
  const payload = asRecord(args, 'message.rewindUserAfterClear args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const clientId = expectString(payload.clientId, 'clientId');
  const rewoundAt = expectNumber(payload.rewoundAt, 'rewoundAt');
  const discard = payload.discard === true;
  const onlySteerUuid = payload.onlySteerUuid === undefined
    ? undefined
    : expectString(payload.onlySteerUuid, 'onlySteerUuid');
  return readyDb.transaction(() => {
    const changes = onlySteerUuid !== undefined
      ? readyDb.prepare(
          "UPDATE messages SET rewind_at = ? WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL AND json_valid(agent_meta) AND json_extract(agent_meta, '$.delivery') = 'steer' AND json_extract(agent_meta, '$.uuid') = ?",
        ).run(rewoundAt, sessionId, clientId, onlySteerUuid).changes
      : readyDb.prepare(
          "UPDATE messages SET rewind_at = ? WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL",
        ).run(rewoundAt, sessionId, clientId).changes;
    if (changes > 0 && discard) {
      if (onlySteerUuid !== undefined) {
        readyDb.prepare(
          "DELETE FROM messages WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at = ? AND json_valid(agent_meta) AND json_extract(agent_meta, '$.delivery') = 'steer' AND json_extract(agent_meta, '$.uuid') = ?",
        ).run(sessionId, clientId, rewoundAt, onlySteerUuid);
      } else {
        readyDb.prepare(
          "DELETE FROM messages WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at = ?",
        ).run(sessionId, clientId, rewoundAt);
      }
      readyDb.prepare(
        'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL, list_message_count = NULL WHERE id = ?',
      ).run(sessionId);
    } else if (changes > 0) {
      readyDb.prepare(
        'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL WHERE id = ?',
      ).run(sessionId);
    }
    return { changes };
  })();
}

// Mirrors opHandlers/tx.ts: only provably undelivered scheduler prompts (no executionModel,
// lone rewind_at in the session) are deleted, scanning idx_messages_rewind_at in bounded windows.
const PURGE_REWOUND_SCAN_WINDOW = 500;

function messagePurgeRewoundSchedulerPrompts(readyDb, args) {
  const payload = asRecord(args, 'message.purgeRewoundSchedulerPrompts args');
  const limit = expectNumber(payload.limit, 'limit');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw Object.assign(new Error('limit must be an integer from 1 to 200'), { code: 'INVALID_ARGS' });
  }
  const cursor = payload.cursor === undefined ? 0 : expectNumber(payload.cursor, 'cursor');
  const windowSql = 'SELECT rewind_at AS rewindAt FROM messages WHERE rewind_at > ? ORDER BY rewind_at LIMIT ?';
  const selectSql = (
    "SELECT m.id, m.session_id AS sessionId FROM messages m "
    + "WHERE m.rewind_at > ? AND m.rewind_at <= ? AND m.role = 'user' AND json_valid(m.agent_meta) "
    + "AND json_extract(m.agent_meta, '$.origin.kind') = 'scheduler' "
    + "AND json_extract(m.agent_meta, '$.executionModel') IS NULL "
    + 'AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.rewind_at = m.rewind_at AND o.session_id = m.session_id AND o.id <> m.id) '
    + 'ORDER BY m.rewind_at LIMIT ?'
  );
  return readyDb.transaction(() => {
    const window = readyDb.prepare(windowSql).all(cursor, PURGE_REWOUND_SCAN_WINDOW);
    if (window.length === 0) return { deleted: 0, sessionIds: [], cursor: null };
    const windowEnd = window[window.length - 1].rewindAt;
    const exhausted = window.length < PURGE_REWOUND_SCAN_WINDOW;
    const rows = readyDb.prepare(selectSql).all(cursor, windowEnd, limit);
    const nextCursor = rows.length === limit ? cursor : exhausted ? null : windowEnd;
    if (rows.length === 0) return { deleted: 0, sessionIds: [], cursor: nextCursor };
    const remove = readyDb.prepare(
      "DELETE FROM messages WHERE id = ? AND role = 'user' AND rewind_at IS NOT NULL",
    );
    for (const row of rows) remove.run(row.id);
    const sessionIds = [...new Set(rows.map((row) => row.sessionId))];
    const clearPreview = readyDb.prepare(
      'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL, list_message_count = NULL WHERE id = ?',
    );
    for (const sessionId of sessionIds) clearPreview.run(sessionId);
    return { deleted: rows.length, sessionIds, cursor: nextCursor };
  })();
}

function messageDelete(readyDb, args) {
  const payload = asRecord(args, 'message.delete args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const clientIds = [...new Set(
    expectArray(payload.clientIds, 'clientIds').map((value) =>
      expectString(value, 'clientId'),
    ),
  )];
  if (clientIds.length === 0) {
    throw Object.assign(new Error('message.delete requires at least one clientId'), {
      code: 'INVALID_ARGS',
    });
  }
  const marker = asRecord(payload.contextMarker, 'contextMarker');
  const markerId = expectString(marker.id, 'contextMarker.id');
  const markerClientId = expectString(marker.clientId, 'contextMarker.clientId');
  const markerContent = expectString(marker.content, 'contextMarker.content');
  const markerCreatedAt = expectNumber(marker.createdAt, 'contextMarker.createdAt');
  const updatedAt = expectNumber(payload.updatedAt, 'updatedAt');
  const rawSubagentTurnWindow = payload.subagentTurnWindow;
  const subagentTurnWindow = rawSubagentTurnWindow === undefined
    ? null
    : (() => {
        const window = asRecord(rawSubagentTurnWindow, 'subagentTurnWindow');
        const startedAtInclusive = expectNumber(window.startedAtInclusive, 'subagentTurnWindow.startedAtInclusive');
        const startedAtExclusive = window.startedAtExclusive === undefined
          ? undefined
          : expectNumber(window.startedAtExclusive, 'subagentTurnWindow.startedAtExclusive');
        if (
          !Number.isSafeInteger(startedAtInclusive)
          || startedAtInclusive < 0
          || (startedAtExclusive !== undefined
            && (!Number.isSafeInteger(startedAtExclusive) || startedAtExclusive < 0))
        ) {
          throw invalidArgs('subagentTurnWindow must contain non-negative integer timestamps');
        }
        return { startedAtInclusive, startedAtExclusive };
      })();

  return readyDb.transaction(() => {
    const scoped = payload.requestedClientId !== undefined;
    const hashTool = tool => crypto.createHash('sha256').update(tool).digest('hex');
    const proof = scoped ? planMessageDelete(readyDb, sessionId, expectString(payload.requestedClientId, 'requestedClientId'),
      hashTool, UI_ACTION_TRIGGER_PREFIX) : null;
    if (scoped && (!proof || subagentTurnWindow || proof.target.deletedClientIds.length !== clientIds.length
      || proof.target.deletedClientIds.some((id, index) => id !== clientIds[index]))) {
      throw Object.assign(new Error('Deletion targets changed'), { code: 'PRECONDITION_FAILED' });
    }
    const selectTarget = readyDb.prepare(
      "SELECT id, client_id AS clientId, tool_use_id AS toolUseId FROM messages WHERE session_id = ? AND client_id = ? AND role IN ('user', 'assistant', 'tool_use', 'tool_result', 'ask_user', 'plan_review', 'thinking', 'error') AND rewind_at IS NULL LIMIT 1",
    );
    const targets = clientIds.map((clientId) => {
      const target = selectTarget.get(sessionId, clientId);
      if (!target) {
        throw Object.assign(new Error('Message 不存在或不可删除: ' + clientId), {
          code: 'NOT_FOUND',
        });
      }
      return target;
    });
    const effectiveWindow = scoped ? proof?.roundWindow ?? null : subagentTurnWindow;
    const evidence = proof?.evidence ?? planMessageDelete(readyDb, sessionId, clientIds, hashTool, UI_ACTION_TRIGGER_PREFIX);

    for (const target of targets) {
      // 向量只保存语义而非原文，但也属于该消息的本地派生数据；先按 job 记录
      // 清各 vec 表，再删 job。缺失的旧 vec 表按已经清理处理，不能反向阻断正文删除。
      const jobs = readyDb.prepare(
        "SELECT rowid, vec_table AS vecTable FROM embedding_jobs WHERE source = 'chat' AND source_id = ?",
      ).all(target.id);
      const deleteVecByTable = new Map();
      for (const job of jobs) {
        assertIdentifier(job.vecTable);
        if (!readyDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(job.vecTable)) {
          continue;
        }
        let stmt = deleteVecByTable.get(job.vecTable);
        if (!stmt) {
          stmt = readyDb.prepare('DELETE FROM "' + job.vecTable + '" WHERE rowid = ?');
          deleteVecByTable.set(job.vecTable, stmt);
        }
        stmt.run(job.rowid);
      }
      readyDb.prepare("DELETE FROM embedding_jobs WHERE source = 'chat' AND source_id = ?").run(target.id);
    }

    const subagentRunIds = new Set();
    const hasSubagentRuns = Boolean(
      readyDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'subagent_runs'").get(),
    );
    if (hasSubagentRuns) {
      const selectLinkedSubagents = readyDb.prepare(
        'SELECT id FROM subagent_runs WHERE session_id = ? AND parent_tool_use_id = ? AND rewind_at IS NULL AND deleted_at IS NULL',
      );
      const lowerBoundOp = proof?.windowedStartStrict ? '>' : '>=';
      const selectWindowedLinkedSubagents = effectiveWindow
        ? effectiveWindow.startedAtExclusive === undefined
          ? readyDb.prepare(
              'SELECT id FROM subagent_runs WHERE session_id = ? AND parent_tool_use_id = ? AND rewind_at IS NULL AND deleted_at IS NULL AND started_at ' + lowerBoundOp + ' ?',
            )
          : readyDb.prepare(
              'SELECT id FROM subagent_runs WHERE session_id = ? AND parent_tool_use_id = ? AND rewind_at IS NULL AND deleted_at IS NULL AND started_at ' + lowerBoundOp + ' ? AND started_at < ?',
            )
        : null;
      const parentToolUseIds = new Set(
        targets.flatMap((target) => target.toolUseId ? [target.toolUseId] : []),
      );
      for (const toolUseId of parentToolUseIds) {
        if (!proof || proof.allowedTools.has(toolUseId)) {
          const linkedRows = selectLinkedSubagents.all(sessionId, toolUseId);
          for (const row of linkedRows) subagentRunIds.add(row.id);
        } else if (selectWindowedLinkedSubagents && effectiveWindow && proof.windowedTools?.has(toolUseId)) {
          const linkedRows = effectiveWindow.startedAtExclusive === undefined
            ? selectWindowedLinkedSubagents.all(sessionId, toolUseId, effectiveWindow.startedAtInclusive)
            : selectWindowedLinkedSubagents.all(
                sessionId,
                toolUseId,
                effectiveWindow.startedAtInclusive,
                effectiveWindow.startedAtExclusive,
              );
          for (const row of linkedRows) subagentRunIds.add(row.id);
        }
      }
      if (effectiveWindow) {
        const parentlessRows = effectiveWindow.startedAtExclusive === undefined
          ? readyDb.prepare(
              'SELECT id FROM subagent_runs WHERE session_id = ? AND parent_tool_use_id IS NULL AND rewind_at IS NULL AND deleted_at IS NULL AND started_at >= ?',
            ).all(sessionId, effectiveWindow.startedAtInclusive)
          : readyDb.prepare(
              'SELECT id FROM subagent_runs WHERE session_id = ? AND parent_tool_use_id IS NULL AND rewind_at IS NULL AND deleted_at IS NULL AND started_at >= ? AND started_at < ?',
            ).all(sessionId, effectiveWindow.startedAtInclusive, effectiveWindow.startedAtExclusive);
        for (const row of parentlessRows) subagentRunIds.add(row.id);
      }
      const deleteTranscript = readyDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'subagent_transcript_entries'").get()
        ? readyDb.prepare('DELETE FROM subagent_transcript_entries WHERE run_id = ?')
        : null;
      const scrubSubagent = readyDb.prepare(
        "UPDATE subagent_runs SET title = NULL, description = NULL, summary = NULL, activity = '[]', updated_at = MAX(updated_at, ?), deleted_at = ? WHERE id = ? AND session_id = ? AND rewind_at IS NULL AND deleted_at IS NULL",
      );
      for (const runId of subagentRunIds) {
        const scrubbed = scrubSubagent.run(updatedAt, updatedAt, runId, sessionId);
        if (scrubbed.changes !== 1) {
          throw Object.assign(new Error('Subagent 删除竞态: ' + runId), {
            code: 'PRECONDITION_FAILED',
          });
        }
        deleteTranscript?.run(runId);
      }
    }

    readyDb.prepare("DELETE FROM messages WHERE role = 'context_rebuild' AND session_id = ?").run(sessionId);
    // 保留不含正文/元数据的最小 tombstone，阻止外部 Claude/Codex transcript
    // importer 下次 messages:list 时把同一 clientId 重新导入；本地有效记录中
    // 消息内容已物理清空，普通历史读取因 rewind_at 非空完全不可见。
    const deleteState = readyDb.prepare('DELETE FROM mcp_app_view_states WHERE message_id = ?');
    const scrubTarget = readyDb.prepare(
      "UPDATE messages SET role = 'message_tombstone', content = 'null', tool_use_id = NULL, agent_meta = ?, agent_kind = NULL, rewind_at = ? WHERE id = ? AND session_id = ? AND client_id = ? AND role IN ('user', 'assistant', 'tool_use', 'tool_result', 'ask_user', 'plan_review', 'thinking', 'error') AND rewind_at IS NULL",
    );
    for (const target of targets) {
      const scrubbed = scrubTarget.run(evidence?.get(target.id) ?? null, updatedAt, target.id, sessionId, target.clientId);
      deleteState.run(target.id);
      if (scrubbed.changes !== 1) {
        throw Object.assign(new Error('Message 删除竞态: ' + target.clientId), {
          code: 'PRECONDITION_FAILED',
        });
      }
    }
    const sessionResult = readyDb.prepare(
      "UPDATE sessions SET sdk_session_id = NULL, updated_at = ?, list_preview = NULL, list_preview_role = NULL, list_message_count = NULL, im_channel = CASE WHEN im_channel = '' THEN NULL ELSE im_channel END WHERE id = ?",
    ).run(updatedAt, sessionId);
    if (sessionResult.changes !== 1) {
      throw Object.assign(new Error('Session 不存在: ' + sessionId), { code: 'NOT_FOUND' });
    }
    readyDb.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, 'context_rebuild', ?, ?, ?)",
    ).run(markerId, markerClientId, sessionId, markerContent, markerCreatedAt, markerCreatedAt);
    return {
      messages: targets.map((target) => ({
        messageId: target.id,
        clientId: target.clientId,
      })),
      subagentRunIds: [...subagentRunIds].sort(),
    };
  })();
}

function sessionsRenameTitles(readyDb, args) {
  const payload = asRecord(args, 'sessions.renameTitles args');
  const changes = expectArray(payload.changes, 'changes');
  const selectSession = readyDb.prepare(
    'SELECT id, title, working_dir AS workingDir, updated_at AS updatedAt FROM sessions WHERE id = ? LIMIT 1',
  );
  const updateSession = readyDb.prepare(
    "UPDATE sessions SET title = ?, title_source = 'user', updated_at = ? WHERE id = ? AND (? IS NULL OR title = ?) AND (? IS NULL OR updated_at = ?) RETURNING id, title, working_dir AS workingDir, updated_at AS updatedAt",
  );
  return readyDb.transaction(() => {
    const applied = [];
    for (const rawChange of changes) {
      const change = asRecord(rawChange, 'rename title change');
      const sessionId = expectString(change.sessionId, 'change.sessionId');
      const title = expectString(change.title, 'change.title');
      const existing = selectSession.get(sessionId);
      if (!existing) throw Object.assign(new Error('Session 不存在: ' + sessionId), { code: 'NOT_FOUND' });
      const expectedCurrentTitle = typeof change.expectedCurrentTitle === 'string'
        ? change.expectedCurrentTitle
        : null;
      const expectedUpdatedAt = typeof change.expectedUpdatedAt === 'string'
        ? change.expectedUpdatedAt
        : null;
      const expectedUpdatedAtMs = expectedUpdatedAt === null ? null : Date.parse(expectedUpdatedAt);
      if (expectedUpdatedAt !== null && !Number.isFinite(expectedUpdatedAtMs)) {
        throw Object.assign(new Error('Session expected_updated_at 非法: ' + sessionId), {
          code: 'PRECONDITION_FAILED',
        });
      }
      const updated = updateSession.get(
        title,
        Date.now(),
        sessionId,
        expectedCurrentTitle,
        expectedCurrentTitle,
        expectedUpdatedAtMs,
        expectedUpdatedAtMs,
      );
      if (!updated) {
        throw Object.assign(new Error('Session 标题或 updatedAt 已变化: ' + sessionId), {
          code: 'PRECONDITION_FAILED',
        });
      }
      applied.push({
        sessionId: updated.id,
        currentTitle: existing.title,
        newTitle: updated.title || title,
        workingDir: updated.workingDir,
        updatedAt: new Date(updated.updatedAt).toISOString(),
      });
    }
    return applied;
  })();
}

const TASK_LIST_BOT_LANE_SQL = "SELECT 1 FROM bot_session_links WHERE session_id = ? AND role IN ('routine', 'channel', 'group') LIMIT 1";

// ⚠️ 与 worker/opHandlers/tx.ts 的 sessionsSetStatus 必须逐字保持一致。
function sessionsSetStatus(readyDb, args) {
  const payload = asRecord(args, 'sessions.setStatus args');
  const sessionIds = expectArray(payload.sessionIds, 'sessionIds').map((id) =>
    expectString(id, 'sessionId'),
  );
  const status = expectString(payload.status, 'status');
  const closeSharedTasks = payload.closeSharedTasks === true;
  if (status !== 'active' && status !== 'archived') {
    throw Object.assign(new Error('invalid status: ' + status), { code: 'INVALID_ARGS' });
  }
  const selectSession = readyDb.prepare(
    'SELECT status, source, archived_at AS archivedAt, side_chat_close_pending AS sideChatClosePending FROM sessions WHERE id = ? LIMIT 1',
  );
  const updateSession = readyDb.prepare(
    'UPDATE sessions SET status = ?, snoozed_until = NULL, snoozed_at = NULL, archived_at = ?, last_turn_inbox_policy = CASE WHEN ? THEN NULL ELSE last_turn_inbox_policy END, updated_at = ? WHERE id = ? RETURNING id, title, working_dir AS workingDir, workspace_kind AS workspaceKind, remote_host_id AS remoteHostId, source, archived_at AS archivedAt',
  );
  return readyDb.transaction(() => {
    const applied = [];
    const now = Date.now();
    for (const sessionId of sessionIds) {
      const guard = payload.projectGuard;
      if (guard && !readyDb.prepare(PROJECT_ARCHIVE_GUARD_SQL).get(
        sessionId, guard.workingDir, guard.projectDir, guard.workspaceKind, guard.remoteHostId, status === 'active' ? 'archived' : 'active',
      )) throw Object.assign(new Error('Project task changed'), { code: 'PRECONDITION_FAILED' });
      const existing = selectSession.get(sessionId);
      if (!existing) throw Object.assign(new Error('Session 不存在: ' + sessionId), { code: 'NOT_FOUND' });
      if (existing.status === 'deleted') {
        throw Object.assign(new Error('已删除的任务不能恢复或归档: ' + sessionId), {
          code: 'PRECONDITION_FAILED',
        });
      }
      if (existing.sideChatClosePending) {
        throw Object.assign(new Error('Finish closing the follow-up before changing its status'), { code: 'PRECONDITION_FAILED' });
      }
      // Routine/channel lanes follow ordinary task lifecycle; keep in sync with worker/opHandlers/tx.ts.
      if (existing.source === 'bot' && !readyDb.prepare(TASK_LIST_BOT_LANE_SQL).get(sessionId)) {
        throw Object.assign(new Error('Bot 任务必须通过 Bot 生命周期管理: ' + sessionId), {
          code: 'PRECONDITION_FAILED',
        });
      }
      if ((status === 'archived' && readyDb.prepare(ACTIVE_REMOTE_WORKER_PROXY_SQL).get(sessionId))
        || readyDb.prepare(ATTACHED_OWNED_REMOTE_WORKER_SQL).get(sessionId)) {
        throw activeRemoteWorkerArchiveError(sessionId);
      }
      // Restoring history never makes it the live receiver again. Detach in
      // the same transaction, before a later trigger can create its successor.
      if (existing.source === 'bot' && (status === 'archived' || existing.status === 'archived')) {
        readyDb.prepare("UPDATE bot_session_links SET archived_at = COALESCE(archived_at, ?) WHERE session_id = ? AND role = 'group'").run(now, sessionId);
      }
      const nextArchivedAt = status === 'active'
        ? null
        : existing.status === 'archived'
          ? (existing.archivedAt ?? null)
          : now;
      const updated = updateSession.get(status, nextArchivedAt, status === 'active' ? 1 : 0, now, sessionId);
      if (closeSharedTasks && status === 'archived') {
        readyDb.prepare(CLOSE_SHARED_TASKS_FOR_SESSION_SQL).run(now, sessionId);
      }
      if (!updated) throw Object.assign(new Error('Session 不存在: ' + sessionId), { code: 'NOT_FOUND' });
      applied.push({
        sessionId: updated.id,
        title: updated.title,
        workingDir: updated.workingDir,
        workspaceKind: updated.workspaceKind,
        remoteHostId: updated.remoteHostId,
        source: updated.source,
        archivedAt: updated.archivedAt ?? null,
        status,
      });
    }
    return applied;
  })();
}

// Keep this in sync with worker/opHandlers/tx.ts.
function sessionsSetTerminalStatus(readyDb, args) {
  const payload = asRecord(args, 'sessions.setTerminalStatus args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const status = expectString(payload.status, 'status');
  if (status !== 'archived' && status !== 'deleted') {
    throw Object.assign(new Error('invalid terminal status: ' + status), { code: 'INVALID_ARGS' });
  }
  const hasExplicitArchivedAt = Object.prototype.hasOwnProperty.call(payload, 'archivedAt');
  if (hasExplicitArchivedAt && (status !== 'archived'
    || (payload.archivedAt !== null && (typeof payload.archivedAt !== 'number' || !Number.isFinite(payload.archivedAt))))) {
    throw Object.assign(new Error('invalid archivedAt'), { code: 'INVALID_ARGS' });
  }
  return readyDb.transaction(() => {
    const now = Date.now();
    const guard = payload.projectGuard;
    if (guard && !readyDb.prepare(PROJECT_ARCHIVE_GUARD_SQL).get(
      sessionId, guard.workingDir, guard.projectDir, guard.workspaceKind, guard.remoteHostId, 'active',
    )) throw Object.assign(new Error('Project task changed'), { code: 'PRECONDITION_FAILED' });
    if (payload.idleArchiveCutoff !== undefined && (status !== 'archived'
      || typeof payload.idleArchiveCutoff !== 'number' || !Number.isFinite(payload.idleArchiveCutoff)
      || !readyDb.prepare(IDLE_ARCHIVE_GUARD_SQL).get(sessionId, payload.idleArchiveCutoff, now))) {
      throw Object.assign(new Error('Task is no longer idle'), { code: 'PRECONDITION_FAILED' });
    }
    if (payload.botGroupIdleCutoff !== undefined && (status !== 'archived'
      || typeof payload.botGroupIdleCutoff !== 'number' || !Number.isFinite(payload.botGroupIdleCutoff)
      || !isBotGroupIdleArchiveEligible(readyDb, sessionId, payload.botGroupIdleCutoff))) {
      throw Object.assign(new Error('Group lane is no longer idle'), { code: 'PRECONDITION_FAILED' });
    }
    if (payload.unusedOnly !== undefined && (payload.unusedOnly !== true || status !== 'deleted'
      || !readyDb.prepare("SELECT id FROM sessions WHERE id = ? AND status = 'active' AND user_send_at IS NULL AND active_turn_started_at IS NULL AND pinned_at IS NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE session_id = sessions.id)").get(sessionId))) {
      throw Object.assign(new Error('Task is no longer unused'), { code: 'PRECONDITION_FAILED' });
    }
    const existing = readyDb.prepare('SELECT id, status, source, archived_at AS archivedAt, side_chat_promoted AS sideChatPromoted, side_chat_close_pending AS sideChatClosePending FROM sessions WHERE id = ? LIMIT 1').get(sessionId);
    if (!existing) throw Object.assign(new Error('Session not found: ' + sessionId), { code: 'NOT_FOUND' });
    if (existing.status === 'deleted') throw Object.assign(new Error('Deleted session cannot change status: ' + sessionId), { code: 'PRECONDITION_FAILED' });
    const closeParentId = payload.sideChatCloseParentId;
    if (status === 'archived' && existing.sideChatClosePending && closeParentId === undefined) {
      throw Object.assign(new Error('Finish closing the follow-up before changing its status'), { code: 'PRECONDITION_FAILED' });
    }
    if (closeParentId !== undefined && (status !== 'archived' || !readyDb.prepare(SIDE_CHAT_CLOSE_TARGET_SQL).get(sessionId, closeParentId))) {
      throw Object.assign(new Error('The linked follow-up no longer matches this tab'), { code: 'PRECONDITION_FAILED' });
    }
    if (status === 'deleted') {
      const hasCommittedWorker = existing.source === 'side-chat' && !existing.sideChatPromoted
        && Boolean(readyDb.prepare('SELECT id FROM sessions WHERE id = ? AND ' + COMMITTED_SIDE_CHAT_WORKER_SQL).get(sessionId));
      assertSessionDeleteTarget({ ...existing, hasCommittedWorker }, payload.deleteTarget);
    }
    // Routine/channel lanes are listed with ordinary tasks and follow their lifecycle.
    if (existing.source === 'bot' && !readyDb.prepare(TASK_LIST_BOT_LANE_SQL).get(sessionId)) throw Object.assign(new Error('Bot sessions must use Bot lifecycle: ' + sessionId), { code: 'PRECONDITION_FAILED' });
    if ((status === 'archived' && readyDb.prepare(ACTIVE_REMOTE_WORKER_PROXY_SQL).get(sessionId))
        || readyDb.prepare(ATTACHED_OWNED_REMOTE_WORKER_SQL).get(sessionId)) throw activeRemoteWorkerArchiveError(sessionId);
    if (existing.source === 'bot') {
      readyDb.prepare("UPDATE bot_session_links SET archived_at = COALESCE(archived_at, ?) WHERE session_id = ? AND role = 'group'").run(now, sessionId);
    }
    readyDb.prepare(CLOSE_SHARED_TASKS_FOR_SESSION_SQL).run(now, sessionId);
    const nextArchivedAt = status === 'deleted'
      ? null
      : payload.idleArchiveCutoff !== undefined
        ? (existing.archivedAt ?? null)
        : hasExplicitArchivedAt
          ? payload.archivedAt
          : existing.status === 'archived'
            ? (existing.archivedAt ?? null)
            : now;
    const preserveUpdatedAt = payload.idleArchiveCutoff ?? payload.botGroupIdleCutoff ?? null;
    const updated = readyDb.prepare(
      'UPDATE sessions SET status = ?, side_chat_close_pending = CASE WHEN ? THEN 1 ELSE side_chat_close_pending END, snoozed_until = NULL, snoozed_at = NULL, archived_at = ?, updated_at = CASE WHEN ? IS NOT NULL THEN updated_at ELSE ? END WHERE id = ? RETURNING id, title, working_dir AS workingDir, workspace_kind AS workspaceKind, remote_host_id AS remoteHostId, source, archived_at AS archivedAt',
    ).get(status, closeParentId === undefined ? 0 : 1, nextArchivedAt, preserveUpdatedAt, now, sessionId);
    if (!updated) throw Object.assign(new Error('Session not found: ' + sessionId), { code: 'NOT_FOUND' });
    const deletedSideChats = status === 'deleted' && (existing.source !== 'side-chat' || existing.sideChatPromoted)
      ? readyDb.prepare("UPDATE sessions SET status = 'deleted', archived_at = NULL, updated_at = ? " +
          "WHERE parent_session_id = ? AND source = 'side-chat' AND side_chat_promoted = 0 AND status <> 'deleted' " +
          'AND NOT ' + COMMITTED_SIDE_CHAT_WORKER_SQL + ' ' +
          'RETURNING id AS sessionId, title, working_dir AS workingDir, workspace_kind AS workspaceKind, ' +
          'remote_host_id AS remoteHostId, source, archived_at AS archivedAt').all(now, sessionId)
      : [];
    if (status === 'deleted') {
      deleteDeletedSessionViewStates(readyDb, [sessionId, ...deletedSideChats.map(child => child.sessionId)]);
    }
    for (const child of deletedSideChats) {
      readyDb.prepare(CLOSE_SHARED_TASKS_FOR_SESSION_SQL).run(now, child.sessionId);
    }
    return { ...updated, sessionId: updated.id, archivedAt: updated.archivedAt ?? null, status, deletedSideChats };
  })();
}

function compactSessionToolResults(readyDb, args) {
  const payload = asRecord(args, 'toolResults.compactSession args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const now = expectNumber(payload.now, 'now');
  const extended =
    payload.allowActive === true
    || payload.beforeCreatedAt !== undefined
    || payload.afterCreatedAt !== undefined
    || payload.afterRowid !== undefined
    || payload.maxScanRows !== undefined
    || payload.maxCompactRows !== undefined
    || payload.minBytes !== undefined
    || payload.skipMessageScan === true
    || payload.pruneSubagentTranscripts === true
    || payload.maxDeleteTranscriptRows !== undefined;
  if (extended) {
    return runCompactSessionToolResultsExtended(
      readyDb,
      {
        sessionId,
        now,
        allowActive: payload.allowActive === true,
        beforeCreatedAt: payload.beforeCreatedAt === undefined ? undefined : expectNumber(payload.beforeCreatedAt, 'beforeCreatedAt'),
        afterCreatedAt: payload.afterCreatedAt === undefined ? -1 : expectNumber(payload.afterCreatedAt, 'afterCreatedAt'),
        afterRowid: payload.afterRowid === undefined ? 0 : expectNumber(payload.afterRowid, 'afterRowid'),
        maxScanRows: Math.max(1, Math.min(2000, Math.floor(payload.maxScanRows === undefined ? 500 : expectNumber(payload.maxScanRows, 'maxScanRows')))),
        maxCompactRows: Math.max(1, Math.min(500, Math.floor(payload.maxCompactRows === undefined ? 100 : expectNumber(payload.maxCompactRows, 'maxCompactRows')))),
        minBytes: payload.minBytes === undefined ? undefined : Math.max(0, Math.floor(expectNumber(payload.minBytes, 'minBytes'))),
        skipMessageScan: payload.skipMessageScan === true,
        pruneSubagentTranscripts: payload.pruneSubagentTranscripts === true,
        maxDeleteTranscriptRows: Math.max(1, Math.min(500, Math.floor(payload.maxDeleteTranscriptRows === undefined ? 200 : expectNumber(payload.maxDeleteTranscriptRows, 'maxDeleteTranscriptRows')))),
      },
      extractToolResultDiagnostics,
      compactToolCardResult,
    );
  }
  readyDb.function('tool_result_diagnostics', { deterministic: true }, content => {
    const diagnostics = extractToolResultDiagnostics(content);
    return diagnostics ? JSON.stringify(diagnostics) : null;
  });

  const selectSession = readyDb.prepare(
    "SELECT id, status FROM sessions WHERE id = ? AND status IN ('archived', 'deleted') LIMIT 1",
  );
  const uncompactedContentPredicate = [
    'CASE',
    "WHEN content NOT GLOB '{\\\"type\\\":\\\"tool_result_compacted\\\",\\\"version\\\":1,*' THEN 1",
    'WHEN json_valid(content) = 0 THEN 1',
    "WHEN json_type(content) = 'object'",
    "AND json_extract(content, '$.type') = 'tool_result_compacted'",
    "AND json_extract(content, '$.version') = 1",
    "AND json_type(content, '$.originalBytes') IN ('integer', 'real')",
    "AND json_extract(content, '$.originalBytes') >= 0",
    "AND json_type(content, '$.compactedAt') IN ('integer', 'real')",
    "AND json_extract(content, '$.compactedAt') >= 0 THEN 0",
    'ELSE 1 END',
  ].join(' ');
  const summarizeCandidates = readyDb.prepare(
    "SELECT COALESCE(SUM(octet_length(content)), 0) AS originalBytes FROM messages WHERE session_id = ? AND role = 'tool_result' AND (" + uncompactedContentPredicate + ') = 1',
  );
  const compactMessages = readyDb.prepare(
    "UPDATE messages SET content = json_patch(json_object('type', 'tool_result_compacted', 'version', 1, 'originalBytes', octet_length(content), 'compactedAt', ?), json_object('diagnostics', json(tool_result_diagnostics(content)))) WHERE session_id = ? AND role = 'tool_result' AND (" + uncompactedContentPredicate + ') = 1',
  );

  return readyDb.transaction(() => {
    const session = selectSession.get(sessionId);
    if (!session) {
      return { compactedRows: 0, originalBytes: 0 };
    }
    if (session.status === 'archived') {
      const hasCreatedAt = readyDb.prepare("PRAGMA table_info('messages')").all().some(col => col.name === 'created_at');
      const selectArchivedBatch = hasCreatedAt
        ? readyDb.prepare(
            "SELECT rowid, created_at AS createdAt, content FROM messages WHERE session_id = ? AND created_at >= ? AND (created_at > ? OR rowid > ?) AND role = 'tool_result' AND (" + uncompactedContentPredicate + ') = 1 ORDER BY created_at ASC, rowid ASC LIMIT 100',
          )
        : readyDb.prepare(
            "SELECT rowid, content FROM messages WHERE session_id = ? AND role = 'tool_result' AND rowid > ? AND (" + uncompactedContentPredicate + ') = 1 ORDER BY rowid ASC LIMIT 100',
          );
      const updateArchivedMessage = readyDb.prepare('UPDATE messages SET content = ? WHERE rowid = ?');
      let compactedRows = 0;
      let originalBytes = 0;
      let afterCreatedAt = Number.MIN_SAFE_INTEGER;
      let afterRowid = 0;
      for (;;) {
        const batch = hasCreatedAt
          ? selectArchivedBatch.all(session.id, afterCreatedAt, afterCreatedAt, afterRowid)
          : selectArchivedBatch.all(session.id, afterRowid);
        if (batch.length === 0) break;
        for (const row of batch) {
          if (hasCreatedAt && typeof row.createdAt === 'number') afterCreatedAt = row.createdAt;
          afterRowid = row.rowid;
          const rowBytes = Buffer.byteLength(row.content, 'utf8');
          const nextContent = compactStoredToolResult(
            row.content, rowBytes, now, extractToolResultDiagnostics, true, compactToolCardResult,
          );
          if (nextContent === null) continue;
          updateArchivedMessage.run(nextContent, row.rowid);
          compactedRows += 1;
          originalBytes += rowBytes;
        }
        if (batch.length < 100) break;
      }
      return { compactedRows, originalBytes };
    }
    const summary = summarizeCandidates.get(session.id);
    const compactedRows = compactMessages.run(now, session.id).changes;
    return {
      compactedRows,
      originalBytes: compactedRows > 0 ? summary.originalBytes : 0,
    };
  })();
}

// 单事务插 session 行 + 全量 messages, 任一行非法整体回滚零写入;
// session 已存在按 ALREADY_EXISTS 抛(并发双导入兜底)。
// 协同包经可选 orca 段在同一事务追加 Worker 会话 + orca_teams/orca_workers 关系图。
// 会话分享(.xdtshare)导入落库: 与 worker/opHandlers/tx.ts 的同名 handler 保持一致。
function sessionImportShare(readyDb, args) {
  const payload = asRecord(args, 'session.importShare args');
  const session = asRecord(payload.session, 'session');
  const messages = expectArray(payload.messages, 'messages');
  const replaceSessions = payload.replaceSessions == null
    ? []
    : expectArray(payload.replaceSessions, 'replaceSessions').map((raw, i) => {
        const replacement = asRecord(raw, 'replaceSessions[' + i + ']');
        const status = expectString(replacement.status, 'replaceSessions[' + i + '].status');
        if (status !== 'active' && status !== 'archived') {
          throw new Error('replaceSessions[' + i + '].status must be active or archived');
        }
        return {
          id: expectString(replacement.id, 'replaceSessions[' + i + '].id'),
          status,
        };
      });
  const orca = payload.orca == null ? null : asRecord(payload.orca, 'orca');
  const insertSession = readyDb.prepare(
    'INSERT INTO sessions (id, title, working_dir, workspace_kind, worktree_path, model, effort, permission_mode, provider_id, agent_device_id, status, sdk_session_id, total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode, plan_mode_enabled, agent_kind, orca_role, source, extra_dirs, codex_history_has_product_prompt, cleared_at, user_send_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const insertSessionWithMessages = (rawSession, rawMessages) => {
    const sessionId = expectString(rawSession.id, 'session.id');
    const existing = readyDb.prepare('SELECT id FROM sessions WHERE id = ? LIMIT 1').get(sessionId);
    if (existing) {
      throw Object.assign(new Error('session already exists: ' + sessionId), { code: 'ALREADY_EXISTS' });
    }
    insertSession.run(
      sessionId,
      expectString(rawSession.title, 'session.title'),
      nullableString(rawSession.workingDir),
      expectString(rawSession.workspaceKind, 'session.workspaceKind'),
      nullableString(rawSession.worktreePath),
      expectString(rawSession.model, 'session.model'),
      expectString(rawSession.effort, 'session.effort'),
      expectString(rawSession.permissionMode, 'session.permissionMode'),
      nullableString(rawSession.providerId),
      nullableString(rawSession.agentDeviceId),
      expectString(rawSession.status, 'session.status'),
      nullableString(rawSession.sdkSessionId),
      expectNumber(rawSession.totalTokenUsage, 'session.totalTokenUsage'),
      expectNumber(rawSession.totalCostUsd, 'session.totalCostUsd'),
      expectNumber(rawSession.contextTokens, 'session.contextTokens'),
      expectNumber(rawSession.contextWindow, 'session.contextWindow'),
      fastModeToStorage(rawSession.fastMode),
      rawSession.planModeEnabled ? 1 : 0,
      expectString(rawSession.agentKind, 'session.agentKind'),
      nullableString(rawSession.orcaRole),
      expectString(rawSession.source, 'session.source'),
      expectString(rawSession.extraDirs, 'session.extraDirs'),
      rawSession.codexHistoryHasProductPrompt == null ? null : (rawSession.codexHistoryHasProductPrompt ? 1 : 0),
      nullableNumber(rawSession.clearedAt),
      nullableNumber(rawSession.userSendAt),
      expectNumber(rawSession.createdAt, 'session.createdAt'),
      expectNumber(rawSession.updatedAt, 'session.updatedAt'),
    );
    if (rawSession.shareOriginId != null) {
      runSessionImportTransaction(readyDb, {
        action: 'shareHandoff', sessionId, shareOriginId: rawSession.shareOriginId, now: rawSession.updatedAt,
      });
    }
    const insertBatch = createBatchedValuesWriter(
      readyDb,
      'INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at) VALUES ',
      '(?,?,?,?,?,?,?,?,?,?)',
      '',
      10,
    );
    for (const rawMessage of rawMessages) {
      const m = asRecord(rawMessage, 'message');
      insertBatch.push(
        expectString(m.id, 'message.id'),
        expectString(m.clientId, 'message.clientId'),
        sessionId,
        expectString(m.role, 'message.role'),
        expectString(m.content, 'message.content'),
        nullableString(m.toolUseId),
        nullableString(m.agentMeta),
        nullableString(m.agentKind),
        expectNumber(m.createdAt, 'message.createdAt'),
        nullableNumber(m.rewindAt),
      );
    }
    insertBatch.flush();
    return rawMessages.length;
  };
  const messageCount = readyDb.transaction(() => {
    // 覆盖导入的替换必须与新图落库同事务:失败时旧 session 状态原子回滚。
    // 不能走带异步资源清理副作用的 patchSessionMetaInDb。
    const deleteReplacedSession = readyDb.prepare(
      "UPDATE sessions SET status = 'deleted', updated_at = ? WHERE id = ? AND status != 'deleted'",
    );
    const replacementUpdatedAt = expectNumber(session.updatedAt, 'session.updatedAt');
    for (const replacedSession of replaceSessions) {
      deleteReplacedSession.run(replacementUpdatedAt, replacedSession.id);
      readyDb.prepare(CLOSE_SHARED_TASKS_FOR_SESSION_SQL).run(replacementUpdatedAt, replacedSession.id);
    }
    deleteDeletedSessionViewStates(readyDb, replaceSessions.map(session => session.id));
    let count = insertSessionWithMessages(session, messages);
    if (payload.taskImages !== undefined) insertTaskImageRefs(readyDb, expectString(session.id, 'session.id'), payload.taskImages);
    if (orca) {
      const team = asRecord(orca.team, 'orca.team');
      readyDb.prepare(
        'INSERT INTO orca_teams (id, lead_session_id, status, completed_at, created_at, updated_at) VALUES (?,?,?,?,?,?)',
      ).run(
        expectString(team.id, 'orca.team.id'),
        expectString(team.leadSessionId, 'orca.team.leadSessionId'),
        expectString(team.status, 'orca.team.status'),
        nullableNumber(team.completedAt),
        expectNumber(team.createdAt, 'orca.team.createdAt'),
        expectNumber(team.updatedAt, 'orca.team.updatedAt'),
      );
      const insertWorker = readyDb.prepare(
        'INSERT INTO orca_workers (id, team_id, session_id, status, label, worktree_branch, role, focused, idle_since, created_at, updated_at) VALUES (?,?,?,?,?,NULL,?,?,NULL,?,?)',
      );
      for (const rawWorker of expectArray(orca.workers, 'orca.workers')) {
        const worker = asRecord(rawWorker, 'orca.workers[]');
        const record = asRecord(worker.record, 'orca.workers[].record');
        count += insertSessionWithMessages(
          asRecord(worker.session, 'orca.workers[].session'),
          expectArray(worker.messages, 'orca.workers[].messages'),
        );
        insertWorker.run(
          expectString(record.id, 'orca.workers[].record.id'),
          expectString(record.teamId, 'orca.workers[].record.teamId'),
          expectString(record.sessionId, 'orca.workers[].record.sessionId'),
          expectString(record.status, 'orca.workers[].record.status'),
          nullableString(record.label),
          expectString(record.role, 'orca.workers[].record.role'),
          record.focused ? 1 : 0,
          expectNumber(record.createdAt, 'orca.workers[].record.createdAt'),
          expectNumber(record.updatedAt, 'orca.workers[].record.updatedAt'),
        );
      }
    }
    return count;
  })();
  return { messageCount };
}

// ⚠️ F-COLLAB orca 事务: 与 worker/opHandlers/tx.ts 的同名 handler 必须逐字保持一致。
// focused 列是 integer(0/1); better-sqlite3 不接受 boolean 绑定, 一律转 0/1。
// 可选字段 === undefined 表示 "保留 existing 当前值", 与原 drizzle 写法语义一致。
function orcaSetWorkerFocus(readyDb, args) {
  const payload = asRecord(args, 'orca.setWorkerFocus args');
  const teamId = expectString(payload.teamId, 'teamId');
  const workerId = expectString(payload.workerId, 'workerId');
  const now = expectNumber(payload.now, 'now');
  const clearOthers = readyDb.prepare('UPDATE orca_workers SET focused = 0, updated_at = ? WHERE team_id = ? AND focused = 1');
  const setOne = readyDb.prepare("UPDATE orca_workers SET focused = 1, updated_at = ? WHERE id = ? AND team_id = ? AND EXISTS (SELECT 1 FROM orca_teams WHERE id = ? AND status = 'active' AND (? IS NULL OR lead_session_id = ?))");
  readyDb.transaction(() => {
    clearOthers.run(now, teamId);
    if (setOne.run(now, workerId, teamId, teamId, payload.leadSessionId ?? null, payload.leadSessionId ?? null).changes !== 1) throw new Error('WORKER_STATE_CHANGED');
  })();
}

function orcaRemoveWorker(readyDb, args) {
  const payload = asRecord(args, 'orca.removeWorker args');
  const workerId = expectString(payload.workerId, 'workerId');
  const now = expectNumber(payload.now, 'now');
  const selectWorker = readyDb.prepare('SELECT session_id AS sessionId, execution_device_id AS deviceId, remote_released_at AS releasedAt FROM orca_workers WHERE id = ? LIMIT 1');
  const deleteWorker = readyDb.prepare('DELETE FROM orca_workers WHERE id = ?');
  const archiveSession = readyDb.prepare("UPDATE sessions SET status = 'archived', orca_role = NULL, updated_at = ? WHERE id = ? AND status != 'deleted'");
  return readyDb.transaction(() => {
    const row = selectWorker.get(workerId);
    if (!row) return null;
    // 回滚先隐藏代理并释放 label；远端 stop/release 未确认前必须保留持久重试路由。
    if (row.deviceId && row.releasedAt == null) {
      readyDb.prepare('UPDATE orca_workers SET label = NULL, updated_at = ? WHERE id = ?').run(now, workerId);
    } else {
      deleteWorker.run(workerId);
    }
    const archived = archiveSession.run(now, row.sessionId);
    return archived.changes > 0 ? row.sessionId : null;
  })();
}

function orcaCancelStaleTeams(readyDb, args) {
  const payload = asRecord(args, 'orca.cancelStaleTeams args');
  const leadSessionId = expectString(payload.leadSessionId, 'leadSessionId');
  const keepTeamId = expectString(payload.keepTeamId, 'keepTeamId');
  const now = expectNumber(payload.now, 'now');
  const cancel = readyDb.prepare("UPDATE orca_teams SET status = 'cancelled', completed_at = ?, updated_at = ? WHERE lead_session_id = ? AND status = 'active' AND id != ?");
  readyDb.transaction(() => {
    cancel.run(now, now, leadSessionId, keepTeamId);
  })();
}

function orcaArchiveWorkersByTeam(readyDb, args) {
  const payload = asRecord(args, 'orca.archiveWorkersByTeam args');
  const teamId = expectString(payload.teamId, 'teamId');
  const sessionIds = expectArray(payload.sessionIds, 'sessionIds').map((value, index) =>
    expectString(value, 'sessionIds[' + index + ']'),
  );
  const now = expectNumber(payload.now, 'now');
  const archiveSession = readyDb.prepare(
    "UPDATE sessions SET status = 'archived', updated_at = ? WHERE id = ? AND status = 'active' AND EXISTS (SELECT 1 FROM orca_workers WHERE orca_workers.session_id = sessions.id AND orca_workers.team_id = ?)",
  );
  return readyDb.transaction(() => {
    const updatedIds = [];
    for (const id of sessionIds) {
      if (archiveSession.run(now, id, teamId).changes > 0) updatedIds.push(id);
    }
    return updatedIds;
  })();
}

function orcaReconcileInactiveTeamWorkersForLead(readyDb, args) {
  const payload = asRecord(args, 'orca.reconcileInactiveTeamWorkersForLead args');
  const leadSessionId = expectString(payload.leadSessionId, 'leadSessionId');
  const sessionIds = expectArray(payload.sessionIds, 'sessionIds').map((value, index) =>
    expectString(value, 'sessionIds[' + index + ']'),
  );
  const now = expectNumber(payload.now, 'now');
  const finishWorkers = readyDb.prepare(
    "UPDATE orca_workers SET status = 'done', updated_at = ? WHERE team_id IN (SELECT id FROM orca_teams WHERE lead_session_id = ? AND status != 'active')",
  );
  const archiveSession = readyDb.prepare(
    "UPDATE sessions SET status = 'archived', updated_at = ? WHERE id = ? AND status = 'active' AND EXISTS (SELECT 1 FROM orca_workers INNER JOIN orca_teams ON orca_workers.team_id = orca_teams.id WHERE orca_workers.session_id = sessions.id AND orca_teams.lead_session_id = ? AND orca_teams.status != 'active')",
  );
  return readyDb.transaction(() => {
    finishWorkers.run(now, leadSessionId);
    const updatedIds = [];
    for (const id of sessionIds) {
      if (archiveSession.run(now, id, leadSessionId).changes > 0) updatedIds.push(id);
    }
    return updatedIds;
  })();
}

function orcaUpsertWorker(readyDb, args) {
  const payload = asRecord(args, 'orca.upsertWorker args');
  const id = expectString(payload.id, 'id');
  const teamId = expectString(payload.teamId, 'teamId');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const now = expectNumber(payload.now, 'now');
  readyDb.transaction(() => {
    const activeTeam = readyDb.prepare(ORCA_WORKER_LINK_TEAM_SQL).get(teamId);
    if (!activeTeam) {
      throw new Error('Orca team ' + teamId + ' is no longer active');
    }
    if (payload.remoteExecution !== undefined) {
      const remote = asRecord(payload.remoteExecution, 'remoteExecution');
      if (remote.proxySession !== undefined) {
        const proxy = asRecord(remote.proxySession, 'remoteExecution.proxySession');
        const hiddenAt = proxy.hiddenAt == null ? null : expectNumber(proxy.hiddenAt, 'proxySession.hiddenAt');
        const baseParams = [
          sessionId, expectString(proxy.title, 'proxySession.title'),
          expectString(proxy.model, 'proxySession.model'),
          proxy.effort == null ? 'high' : expectString(proxy.effort, 'proxySession.effort'),
          expectString(proxy.permissionMode, 'proxySession.permissionMode'), fastModeToStorage(proxy.fastMode),
          expectString(proxy.agentKind, 'proxySession.agentKind'), now, now,
          proxy.providerId == null ? null : expectString(proxy.providerId, 'proxySession.providerId'),
          proxy.agentDeviceId == null ? null : expectString(proxy.agentDeviceId, 'proxySession.agentDeviceId'),
        ];
        if (hiddenAt !== null) {
          readyDb.prepare("INSERT INTO sessions (id, title, title_source, working_dir, workspace_kind, model, effort, permission_mode, fast_mode, status, agent_kind, orca_role, source, created_at, updated_at, provider_id, agent_device_id, hidden_at) VALUES (?, ?, 'default', NULL, 'project', ?, ?, ?, ?, 'active', ?, 'worker', 'desktop', ?, ?, ?, ?, ?)").run(
            ...baseParams,
            hiddenAt,
          );
        } else {
          readyDb.prepare("INSERT INTO sessions (id, title, title_source, working_dir, workspace_kind, model, effort, permission_mode, fast_mode, status, agent_kind, orca_role, source, created_at, updated_at, provider_id, agent_device_id) VALUES (?, ?, 'default', NULL, 'project', ?, ?, ?, ?, 'active', ?, 'worker', 'desktop', ?, ?, ?, ?)").run(
            ...baseParams,
          );
        }
      }
    }
    if (payload.focused === true) {
      readyDb.prepare('UPDATE orca_workers SET focused = 0, updated_at = ? WHERE team_id = ? AND focused = 1').run(now, teamId);
    }
    const persistRemoteExecution = () => {
      if (payload.remoteExecution === undefined) return;
      const remote = asRecord(payload.remoteExecution, 'remoteExecution');
      const deviceId = expectString(remote.deviceId, 'remoteExecution.deviceId');
      const remoteSessionId = expectString(remote.remoteSessionId, 'remoteExecution.remoteSessionId');
      readyDb.prepare('UPDATE orca_workers SET execution_device_id = ?, remote_session_id = ? WHERE session_id = ?').run(deviceId, remoteSessionId, sessionId);
      readyDb.prepare("UPDATE sessions SET orca_role = 'worker' WHERE id = ?").run(sessionId);
      readyDb.prepare('DELETE FROM orca_remote_opens WHERE device_id = ? AND remote_session_id = ?').run(deviceId, remoteSessionId);
    };
    const existing = readyDb.prepare('SELECT * FROM orca_workers WHERE id = ? LIMIT 1').get(id);
    if (existing) {
      readyDb.prepare('UPDATE orca_workers SET team_id = ?, session_id = ?, status = ?, label = ?, worktree_branch = ?, role = ?, focused = ?, idle_since = ?, updated_at = ? WHERE id = ?').run(
        teamId,
        sessionId,
        payload.status != null ? payload.status : existing.status,
        payload.label === undefined ? existing.label : nullableString(payload.label),
        payload.worktreeBranch === undefined ? existing.worktree_branch : nullableString(payload.worktreeBranch),
        payload.role === undefined ? existing.role : expectString(payload.role, 'role'),
        payload.focused === undefined ? existing.focused : (payload.focused ? 1 : 0),
        payload.idleSince === undefined ? existing.idle_since : (payload.idleSince == null ? null : expectNumber(payload.idleSince, 'idleSince')),
        now,
        id,
      );
      persistRemoteExecution();
      return;
    }
    const bySession = readyDb.prepare('SELECT * FROM orca_workers WHERE session_id = ? LIMIT 1').get(sessionId);
    if (bySession) {
      readyDb.prepare('UPDATE orca_workers SET team_id = ?, status = ?, label = ?, worktree_branch = ?, role = ?, focused = ?, idle_since = ?, updated_at = ? WHERE session_id = ?').run(
        teamId,
        payload.status != null ? payload.status : bySession.status,
        payload.label === undefined ? bySession.label : nullableString(payload.label),
        payload.worktreeBranch === undefined ? bySession.worktree_branch : nullableString(payload.worktreeBranch),
        payload.role === undefined ? bySession.role : expectString(payload.role, 'role'),
        payload.focused === undefined ? bySession.focused : (payload.focused ? 1 : 0),
        payload.idleSince === undefined ? bySession.idle_since : (payload.idleSince == null ? null : expectNumber(payload.idleSince, 'idleSince')),
        now,
        sessionId,
      );
      persistRemoteExecution();
      return;
    }
    readyDb.prepare('INSERT INTO orca_workers (id, team_id, session_id, status, label, worktree_branch, role, focused, idle_since, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      id,
      teamId,
      sessionId,
      payload.status != null ? payload.status : 'idle',
      payload.label == null ? null : nullableString(payload.label),
      payload.worktreeBranch == null ? null : nullableString(payload.worktreeBranch),
      payload.role != null ? expectString(payload.role, 'role') : 'developer',
      payload.focused ? 1 : 0,
      payload.idleSince == null ? null : expectNumber(payload.idleSince, 'idleSince'),
      now,
      now,
    );
    persistRemoteExecution();
  })();
}

function orcaReserveWorkerCreation(readyDb, args) {
  const payload = asRecord(args, 'orca.reserveWorkerCreation args');
  const reservationId = expectString(payload.reservationId, 'reservationId');
  const teamId = expectString(payload.teamId, 'teamId');
  const label = expectString(payload.label, 'label').toLowerCase();
  const hardLimit = expectNumber(payload.hardLimit, 'hardLimit');
  const now = expectNumber(payload.now, 'now');
  const expiresAt = expectNumber(payload.expiresAt, 'expiresAt');
  return readyDb.transaction(() => {
    readyDb.prepare('DELETE FROM orca_worker_creation_reservations WHERE expires_at <= ?').run(now);
    // 与 worker/opHandlers/tx.ts 的 orcaReserveWorkerCreation 保持一致：已归档／已删除任务的 Worker 让出名字。
    readyDb.prepare(\`UPDATE orca_workers SET label = label || '~' || id, updated_at = ?
      WHERE team_id = ? AND label = ? COLLATE NOCASE
        AND session_id IN (SELECT id FROM sessions WHERE status != 'active')\`).run(now, teamId, label);
    const duplicateWorker = readyDb.prepare(
      'SELECT 1 FROM orca_workers WHERE team_id = ? AND label = ? COLLATE NOCASE LIMIT 1',
    ).get(teamId, label);
    const duplicateReservation = readyDb.prepare(
      'SELECT 1 FROM orca_worker_creation_reservations WHERE team_id = ? AND label = ? COLLATE NOCASE LIMIT 1',
    ).get(teamId, label);
    if (duplicateWorker) return { ok: false, errorCode: 'DUPLICATE_LABEL' };
    if (duplicateReservation) return { ok: false, errorCode: 'WORKER_CREATION_IN_PROGRESS' };
    // Worker 进入终态仍占槽，只有关联 session 归档后才释放。
    const occupiedWorkerCount = Number(readyDb.prepare(\`SELECT COUNT(*)
      FROM orca_workers w INNER JOIN sessions s ON s.id = w.session_id
      WHERE w.team_id = ? AND s.status = 'active'\`).pluck().get(teamId) || 0);
    const reservationCount = Number(readyDb.prepare(
      'SELECT COUNT(*) FROM orca_worker_creation_reservations WHERE team_id = ?',
    ).pluck().get(teamId) || 0);
    const occupiedSlotsBefore = occupiedWorkerCount + reservationCount;
    if (occupiedSlotsBefore >= hardLimit) return { ok: false, errorCode: 'WORKER_LIMIT_HARD_EXCEEDED' };
    readyDb.prepare(\`INSERT INTO orca_worker_creation_reservations
      (id, team_id, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)\`)
      .run(reservationId, teamId, label, now, expiresAt);
    return { ok: true, occupiedSlotsBefore };
  })();
}

function orcaRenewWorkerCreationReservation(readyDb, args) {
  const payload = asRecord(args, 'orca.renewWorkerCreationReservation args');
  const result = readyDb.prepare(
    'UPDATE orca_worker_creation_reservations SET expires_at = ? WHERE id = ? AND expires_at > ?',
  ).run(
    expectNumber(payload.expiresAt, 'expiresAt'),
    expectString(payload.reservationId, 'reservationId'),
    expectNumber(payload.now, 'now'),
  );
  return result.changes === 1;
}

function orcaReleaseWorkerCreationReservation(readyDb, args) {
  const payload = asRecord(args, 'orca.releaseWorkerCreationReservation args');
  readyDb.prepare('DELETE FROM orca_worker_creation_reservations WHERE id = ?').run(
    expectString(payload.reservationId, 'reservationId'),
  );
}

function rewindCommit(readyDb, args) {
  const payload = asRecord(args, 'rewind.commit args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const targetCreatedAt = expectNumber(payload.targetCreatedAt, 'targetCreatedAt');
  const targetMessageId = typeof payload.targetMessageId === 'string' ? payload.targetMessageId : null;
  const targetClientId = typeof payload.targetClientId === 'string' ? payload.targetClientId : null;
  const targetMessageUuid = typeof payload.targetMessageUuid === 'string' ? payload.targetMessageUuid : null;
  const preserveMessageUuid = typeof payload.preserveMessageUuid === 'string' ? payload.preserveMessageUuid : null;
  const sdkSessionId = typeof payload.sdkSessionId === 'string' && payload.sdkSessionId ? payload.sdkSessionId : null;
  const requireLatestUser = payload.requireLatestUser === true;
  const nativeForkAnchorSessionMap = normalizeNativeForkAnchorSessionMap(payload.nativeForkAnchorSessionMap);
  const now = expectNumber(payload.now, 'now');
  const expectedClearedAt =
    payload.expectedClearedAt === undefined || payload.expectedClearedAt === null
      ? null
      : expectNumber(payload.expectedClearedAt, 'expectedClearedAt');
  // Mirror worker/opHandlers/tx.ts: a Claude rewind without a prior reply
  // clears the native session id and leaves a hidden context_rebuild marker.
  const resetPayload = payload.nativeContextReset === undefined
    ? null
    : asRecord(payload.nativeContextReset, 'nativeContextReset');
  const nativeContextReset = resetPayload
    ? {
        markerId: expectString(resetPayload.markerId, 'nativeContextReset.markerId'),
        markerClientId: expectString(resetPayload.markerClientId, 'nativeContextReset.markerClientId'),
        markerContent: expectString(resetPayload.markerContent, 'nativeContextReset.markerContent'),
      }
    : null;
  const rows = readyDb.prepare(
    'SELECT id, client_id, role, content, created_at, agent_meta, tool_use_id FROM messages WHERE session_id = ? AND rewind_at IS NULL',
  ).all(sessionId);
  // edit-last-message 原子守卫(与 worker/opHandlers/tx.ts 镜像同步):软删同一
  // 临界区内断言 target 之后没有更新的可见 user 消息,命中 → 抛错,软删不发生。
  if (payload.requireHistoryWriter === true && !rows.some(row =>
    row.id === targetMessageId && row.client_id === targetClientId &&
    row.role === 'user' && row.created_at === targetCreatedAt)) {
    throw new Error('Rewind anchor changed');
  }
  if (requireLatestUser) {
    for (const row of rows) {
      if (
        !isEditableVisibleUserRow({
          role: row.role,
          clientId: row.client_id,
          content: row.content,
          agentMeta: row.agent_meta,
        })
      ) {
        continue;
      }
      const rowCreatedAt = Number(row.created_at);
      const isNewer =
        rowCreatedAt > targetCreatedAt ||
        (rowCreatedAt === targetCreatedAt && targetMessageId !== null && row.id > targetMessageId);
      if (isNewer) {
        throw new Error('REWIND_TARGET_NOT_LATEST: newer visible user message exists');
      }
    }
  }
  const idsToRewind = selectRewindMessageIds(rows, {
    targetCreatedAt,
    targetMessageId,
    targetClientId,
    targetMessageUuid,
    preserveMessageUuid,
  });
  const rewoundIds = new Set(idsToRewind);
  const updateMessage = readyDb.prepare('UPDATE messages SET rewind_at = ? WHERE id = ?');
  const hasSubagentRuns = Boolean(
    readyDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'subagent_runs'").get(),
  );
  const rewindSubagentByParent = hasSubagentRuns
    ? readyDb.prepare('UPDATE subagent_runs SET rewind_at = ? WHERE session_id = ? AND rewind_at IS NULL AND parent_tool_use_id = ?')
    : null;
  const rewindParentlessSubagentTail = hasSubagentRuns
    ? readyDb.prepare('UPDATE subagent_runs SET rewind_at = ? WHERE session_id = ? AND rewind_at IS NULL AND parent_tool_use_id IS NULL AND started_at >= ?')
    : null;
  const updateAgentMeta = readyDb.prepare('UPDATE messages SET agent_meta = ? WHERE id = ?');
  readyDb.transaction(() => {
    const session = readyDb.prepare('SELECT cleared_at FROM sessions WHERE id = ?').get(sessionId);
    if (!session) {
      throw Object.assign(new Error('Session missing: ' + sessionId), { code: 'NOT_FOUND' });
    }
    const currentClearedAt = session.cleared_at ?? null;
    if ((currentClearedAt ?? -1) !== (expectedClearedAt ?? -1)) {
      throw Object.assign(
        new Error('CLEAR_GENERATION_CHANGED: clear-boundary changed for ' + sessionId),
        { code: 'PRECONDITION_FAILED' },
      );
    }
    if (currentClearedAt !== null && targetCreatedAt <= currentClearedAt) {
      throw Object.assign(
        new Error('CLEAR_GENERATION_CHANGED: target is at or before /clear for ' + sessionId),
        { code: 'PRECONDITION_FAILED' },
      );
    }
    for (const id of idsToRewind) updateMessage.run(now, id);
    // Mirror worker/opHandlers/tx.ts: surviving rows that still anchor the old
    // Codex thread are remapped to the replacement thread in the same transaction.
    if (nativeForkAnchorSessionMap.size > 0) {
      for (const row of rows) {
        if (rewoundIds.has(row.id) || !row.agent_meta) continue;
        const remapped = remapNativeForkAnchorSession(row.agent_meta, nativeForkAnchorSessionMap);
        if (remapped !== row.agent_meta) updateAgentMeta.run(remapped, row.id);
      }
    }
    if (rewindSubagentByParent && rewindParentlessSubagentTail) {
      const parentToolUseIds = new Set(
        rows.flatMap((row) => rewoundIds.has(row.id) && row.tool_use_id ? [row.tool_use_id] : []),
      );
      for (const toolUseId of parentToolUseIds) {
        rewindSubagentByParent.run(now, sessionId, toolUseId);
      }
      // Mirror worker/opHandlers/tx.ts: parentless same-ms rows are ambiguous,
      // so fail closed rather than expose work from a withdrawn branch.
      rewindParentlessSubagentTail.run(now, sessionId, targetCreatedAt);
    }
    if (nativeContextReset) {
      readyDb.prepare('UPDATE sessions SET user_send_at = ?, updated_at = ?, context_tokens = 0, context_window = 0, codex_plan_json = NULL, sdk_session_id = NULL, list_preview = NULL, list_preview_role = NULL, list_message_count = NULL WHERE id = ?').run(now, now, sessionId);
      readyDb.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, 'context_rebuild', ?, ?, ?)").run(
        nativeContextReset.markerId,
        nativeContextReset.markerClientId,
        sessionId,
        nativeContextReset.markerContent,
        now,
        now,
      );
    } else if (sdkSessionId) {
      readyDb.prepare('UPDATE sessions SET user_send_at = ?, updated_at = ?, context_tokens = 0, context_window = 0, codex_plan_json = NULL, sdk_session_id = ?, list_preview = NULL, list_preview_role = NULL WHERE id = ?').run(now, now, sdkSessionId, sessionId);
    } else {
      readyDb.prepare('UPDATE sessions SET user_send_at = ?, updated_at = ?, context_tokens = 0, context_window = 0, codex_plan_json = NULL, list_preview = NULL, list_preview_role = NULL WHERE id = ?').run(now, now, sessionId);
    }
  })();
  return rows.filter((row) => rewoundIds.has(row.id)).map((row) => row.client_id);
}

function parsedTreeObjectJson(value) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function treeEntryUuid(agentMeta) {
  const parsed = parsedTreeObjectJson(agentMeta);
  return parsed && typeof parsed.uuid === 'string' && parsed.uuid ? parsed.uuid : null;
}

function linkedPiEntryId(agentMeta) {
  const parsed = parsedTreeObjectJson(agentMeta);
  return parsed && typeof parsed.piEntryId === 'string' && parsed.piEntryId ? parsed.piEntryId : null;
}

function normalizedTreeUserText(content) {
  const parsed = parsedTreeObjectJson(content);
  if (!parsed || typeof parsed.text !== 'string') return null;
  return parsed.text
    .split(/\\r?\\n/)
    .filter((line) => line.trim() !== '[image]')
    .join('\\n')
    .replace(/\\s+/g, ' ')
    .trim();
}

function mergeTreeUserAttachments(content, source) {
  if (!source) return content;
  const next = parsedTreeObjectJson(content);
  const previous = parsedTreeObjectJson(source.content);
  if (!next || !previous) return content;
  const merged = { ...next };
  if (!Object.hasOwn(next, 'images') && Array.isArray(previous.images)) merged.images = previous.images;
  if (!Object.hasOwn(next, 'files') && Array.isArray(previous.files)) merged.files = previous.files;
  return JSON.stringify(merged);
}

const TREE_HOST_AGENT_META_KEYS = ['origin', 'autoResume', 'autoResumeInfo'];

function mergeTreeUserAgentMeta(agentMeta, source) {
  if (!source) return agentMeta;
  const previous = parsedTreeObjectJson(source.agent_meta);
  if (!previous) return agentMeta;
  const projected = parsedTreeObjectJson(agentMeta) || {};
  const merged = { ...projected };
  let changed = false;
  for (const key of TREE_HOST_AGENT_META_KEYS) {
    if (!Object.hasOwn(previous, key)) continue;
    merged[key] = previous[key];
    changed = true;
  }
  return changed ? JSON.stringify(merged) : agentMeta;
}

function sessionTreeRehydrate(readyDb, args) {
  const payload = asRecord(args, 'session.treeRehydrate args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const now = expectNumber(payload.now, 'now');
  const contextTokens = expectNumber(payload.contextTokens, 'contextTokens');
  if (contextTokens < 0) throw new TypeError('contextTokens must be non-negative');
  const contextWindow = expectNumber(payload.contextWindow, 'contextWindow');
  if (contextWindow < 0) throw new TypeError('contextWindow must be non-negative');
  const rows = expectArray(payload.messages, 'messages').map((raw, index) => {
    const row = asRecord(raw, 'messages.' + index);
    return {
      id: expectString(row.id, 'messages.' + index + '.id'),
      clientId: expectString(row.clientId, 'messages.' + index + '.clientId'),
      role: expectString(row.role, 'messages.' + index + '.role'),
      content: expectString(row.content, 'messages.' + index + '.content'),
      toolUseId: nullableString(row.toolUseId),
      agentMeta: nullableString(row.agentMeta),
      agentKind: expectString(row.agentKind, 'messages.' + index + '.agentKind'),
      createdAt: expectNumber(row.createdAt, 'messages.' + index + '.createdAt'),
    };
  });
  const selectVisibleClientIds = readyDb.prepare(
    'SELECT client_id FROM messages WHERE session_id = ? AND rewind_at IS NULL',
  );
  const selectUserAttachmentSources = readyDb.prepare(
    "SELECT client_id, content, agent_meta, created_at, rewind_at FROM messages WHERE session_id = ? AND role = 'user' ORDER BY created_at ASC, id ASC",
  );
  const hideVisible = readyDb.prepare(
    'UPDATE messages SET rewind_at = ? WHERE session_id = ? AND rewind_at IS NULL',
  );
  const hiddenClientIds = readyDb.transaction(() => {
    const session = readyDb.prepare('SELECT id FROM sessions WHERE id = ? LIMIT 1').get(sessionId);
    if (!session) throw Object.assign(new Error('Session 不存在: ' + sessionId), { code: 'NOT_FOUND' });
    const attachmentSources = selectUserAttachmentSources.all(sessionId);
    const byClientId = new Map(attachmentSources.map((row) => [row.client_id, row]));
    const byUuid = new Map();
    const byLinkedPiEntryId = new Map();
    for (const source of attachmentSources) {
      const uuid = treeEntryUuid(source.agent_meta);
      if (uuid) byUuid.set(uuid, source);
      const piEntryId = linkedPiEntryId(source.agent_meta);
      if (piEntryId) byLinkedPiEntryId.set(piEntryId, source);
    }
    const visibleUserSources = attachmentSources.filter((row) => row.rewind_at === null);
    let visiblePrefixIndex = 0;
    let visiblePrefixIntact = true;
    const captured = selectVisibleClientIds.all(sessionId).map((row) => row.client_id);
    hideVisible.run(now, sessionId);
    const upsertBatch = createBatchedValuesWriter(
      readyDb,
      'INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at) VALUES ',
      '(?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)',
      ' ON CONFLICT(session_id, client_id) DO UPDATE SET role = excluded.role, content = excluded.content, tool_use_id = excluded.tool_use_id, agent_meta = excluded.agent_meta, agent_kind = excluded.agent_kind, created_at = excluded.created_at, rewind_at = NULL',
      9,
    );
    for (const row of rows) {
      let content = row.content;
      let agentMeta = row.agentMeta;
      if (row.role === 'user') {
        const uuid = treeEntryUuid(row.agentMeta);
        let source = byClientId.get(row.clientId)
          || (uuid ? byUuid.get(uuid) : null)
          || (uuid ? byLinkedPiEntryId.get(uuid) : null)
          || null;
        const candidate = visibleUserSources[visiblePrefixIndex] || null;
        if (source && visiblePrefixIntact && source !== candidate) {
          visiblePrefixIntact = false;
        } else if (!source && visiblePrefixIntact) {
          const samePrefix = candidate &&
            candidate.created_at === row.createdAt &&
            normalizedTreeUserText(candidate.content) === normalizedTreeUserText(row.content);
          if (samePrefix) source = candidate;
          else visiblePrefixIntact = false;
        }
        visiblePrefixIndex += 1;
        content = mergeTreeUserAttachments(row.content, source);
        agentMeta = mergeTreeUserAgentMeta(row.agentMeta, source);
      }
      upsertBatch.push(row.id, row.clientId, sessionId, row.role, content, row.toolUseId, agentMeta, row.agentKind, row.createdAt);
    }
    upsertBatch.flush();
    readyDb.prepare("UPDATE sessions SET cleared_at = NULL, context_tokens = ?, context_window = ?, updated_at = ?, list_preview = NULL, list_preview_role = NULL, list_message_count = NULL, im_channel = CASE WHEN im_channel = '' THEN NULL ELSE im_channel END WHERE id = ?").run(contextTokens, contextWindow, now, sessionId);
    return captured;
  })();
  return { messageCount: rows.length, hiddenClientIds };
}

function selectRewindMessageIds(rows, opts) {
  // Keep this mirror in sync with worker/opHandlers/tx.ts.
  const targetCreatedAt = opts.targetCreatedAt;
  const targetMessageId = opts.targetMessageId;
  const targetClientId = opts.targetClientId;
  const targetMessageUuid = opts.targetMessageUuid;
  const preserveMessageUuid = opts.preserveMessageUuid;
  const hasTranscriptBranch = Boolean(targetMessageUuid);
  const branchUuids = new Set();
  if (targetMessageUuid) branchUuids.add(targetMessageUuid);
  const selected = new Set();

  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (selected.has(row.id)) continue;
      const meta = parseAgentMeta(row.agent_meta);
      if (preserveMessageUuid && meta.uuid === preserveMessageUuid) continue;
      const isTarget = (targetClientId && row.client_id === targetClientId) ||
        (targetMessageUuid && meta.uuid === targetMessageUuid);
      const isBranchDescendant = Boolean(meta.transcriptParentUuid && branchUuids.has(meta.transcriptParentUuid));
      const rowCreatedAt = Number(row.created_at);
      const isSameTimestampTail = rowCreatedAt === targetCreatedAt &&
        (targetMessageId === null || String(row.id) >= targetMessageId);
      const isLegacyTail = (rowCreatedAt > targetCreatedAt || isSameTimestampTail) &&
        (!hasTranscriptBranch || !meta.transcriptParentUuid);
      if (!isTarget && !isBranchDescendant && !isLegacyTail) continue;
      selected.add(row.id);
      if (meta.uuid && !branchUuids.has(meta.uuid)) {
        branchUuids.add(meta.uuid);
        changed = true;
      }
    }
  }

  return [...selected];
}

function parseAgentMeta(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const uuid = typeof parsed.uuid === 'string' && parsed.uuid ? parsed.uuid : undefined;
    const transcriptParentUuid =
      typeof parsed.transcriptParentUuid === 'string' && parsed.transcriptParentUuid
        ? parsed.transcriptParentUuid
        : undefined;
    return { uuid, transcriptParentUuid };
  } catch {
    return {};
  }
}

// Keep the inline fallback aligned with localDb/forkRecoverySnapshot.ts.
function computeForkSourceMessagesDigest(rows) {
  const hash = crypto.createHash('sha256');
  for (const row of rows) {
    hash.update(JSON.stringify([
      row.client_id, row.role, row.content, row.tool_use_id ?? null,
      row.agent_meta ?? null, row.agent_kind ?? null, row.created_at,
      ...(row.rewind_at == null ? [] : [row.rewind_at]),
    ])).update('\\n');
  }
  return hash.digest('hex');
}

const DELETED_USER_HEAD_TOMBSTONE_SQL = ${JSON.stringify(DELETED_USER_HEAD_TOMBSTONE_SQL)};
const remapDeletedUserHeadTombstone = ${remapDeletedUserHeadTombstone.toString()};

function forkSession(readyDb, args) {
  const payload = asRecord(args, 'fork.session args');
  const sourceSessionId = expectString(payload.sourceSessionId, 'sourceSessionId');
  const sourceClearedAt = nullableNumber(payload.sourceClearedAt);
  const targetCreatedAt = expectNumber(payload.targetCreatedAt, 'targetCreatedAt');
  const targetRowid = nullableNumber(payload.targetRowid);
  const newSession = asRecord(payload.newSession, 'newSession');
  const uuidMap = normalizeUuidMap(payload.uuidMap);
  const nativeForkAnchorSessionMap = normalizeNativeForkAnchorSessionMap(payload.nativeForkAnchorSessionMap);
  const legacyTranscriptParentUuids = normalizeStringSet(payload.legacyTranscriptParentUuids, 'legacyTranscriptParentUuids');
  const toolParentUuids = normalizeStringSet(payload.toolParentUuids, 'toolParentUuids');
  const detachAgentSwitchSessions = payload.detachAgentSwitchSessions === true;
  const resetHandoffBoundaryClientId = nullableString(payload.resetHandoffBoundaryClientId);
  const newMessageIds = normalizeNewMessageIds(payload.newMessageIds);
  return readyDb.transaction(() => {
    if (payload.sourceAnchorClientId != null && !readyDb.prepare(
      "SELECT 1 FROM sessions s JOIN messages m ON m.session_id = s.id WHERE s.id = ? AND s.status != 'deleted' AND s.cleared_at IS ? AND m.client_id = ? AND m.rewind_at IS NULL AND m.role IN ('user', 'assistant') AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)",
    ).get(sourceSessionId, sourceClearedAt, expectString(payload.sourceAnchorClientId, 'sourceAnchorClientId'))) {
      throw invalidArgs('Source fork point changed while preparing fork');
    }
    if (newSession.source === 'side-chat' && !readyDb.prepare(
      "SELECT 1 FROM sessions WHERE id = ? AND status = 'active' AND cleared_at IS ?",
    ).get(sourceSessionId, sourceClearedAt)) {
      throw invalidArgs('Source task changed while opening side chat');
    }
    if (payload.recoveryMarker != null && !readyDb.prepare(
      'SELECT 1 FROM sessions WHERE id = ? AND cleared_at IS ?',
    ).get(sourceSessionId, sourceClearedAt)) {
      throw invalidArgs('Source history changed while preparing recovery fork');
    }
    const sourceMessages = readyDb.prepare(
      \`SELECT rowid, client_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at
       FROM messages WHERE session_id = ? AND (? IS NULL OR created_at > ?)
         AND (created_at < ? OR (? IS NOT NULL AND created_at = ? AND rowid < ?))
         AND (rewind_at IS NULL OR (? = 1 AND role = 'message_tombstone' AND content = 'null'
           AND tool_use_id IS NULL AND agent_kind IS NULL AND \${DELETED_USER_HEAD_TOMBSTONE_SQL}))
       ORDER BY created_at ASC, rowid ASC\`,
    ).all(sourceSessionId, sourceClearedAt, sourceClearedAt, targetCreatedAt, targetRowid, targetCreatedAt, targetRowid, payload.copyDeletedUserHeads === true ? 1 : 0);
    let sourceDigest;
    const getSourceDigest = () => {
      if (sourceDigest === undefined) {
        sourceDigest = computeForkSourceMessagesDigest(sourceMessages);
      }
      return sourceDigest;
    };
    if (payload.recoveryMarker != null) {
      const marker = asRecord(payload.recoveryMarker, 'recoveryMarker');
      if (getSourceDigest() !== expectString(marker.sourceMessagesDigest, 'recoveryMarker.sourceMessagesDigest')) {
        throw invalidArgs('Source history changed while preparing recovery fork');
      }
    }
    if (newMessageIds.length !== sourceMessages.length) {
      throw invalidArgs('newMessageIds length mismatch: expected ' + sourceMessages.length + ', got ' + newMessageIds.length);
    }
    if (payload.sourceMessagesDigest != null && getSourceDigest() !== expectString(payload.sourceMessagesDigest, 'sourceMessagesDigest')) {
      throw invalidArgs('Source history changed while preparing fork');
    }
    const newSessionId = expectString(newSession.id, 'newSession.id');
    const childCreatedAt = expectNumber(newSession.createdAt, 'newSession.createdAt');
    const historyBoundary = newSession.source === 'side-chat' ? childCreatedAt
      : payload.recoveryMarker != null
        ? expectNumber(asRecord(payload.recoveryMarker, 'recoveryMarker').createdAt, 'recoveryMarker.createdAt')
        : null;
    const historyTimeOffset = historyBoundary !== null
      ? sourceMessages.reduce((offset, message) => Math.max(offset, message.created_at - historyBoundary + 1), 0)
      : 0;
    readyDb.prepare(
      'INSERT INTO sessions (id, title, working_dir, model, provider_id, effort, permission_mode, status, sdk_session_id, total_token_usage, total_cost_usd, context_tokens, context_window, context_window_runtime, fast_mode, cleared_at, pinned_at, user_send_at, agent_kind, workspace_kind, codex_history_has_product_prompt, parent_session_id, forked_at_message_id, agent_device_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      newSessionId,
      expectString(newSession.title, 'newSession.title'),
      normalizeWorkingDirForStorage(newSession.workingDir),
      expectString(newSession.model, 'newSession.model'),
      nullableString(newSession.providerId),
      expectString(newSession.effort, 'newSession.effort'),
      expectString(newSession.permissionMode, 'newSession.permissionMode'),
      expectString(newSession.status, 'newSession.status'),
      nullableString(newSession.sdkSessionId),
      expectNumber(newSession.totalTokenUsage, 'newSession.totalTokenUsage'),
      expectNumber(newSession.totalCostUsd, 'newSession.totalCostUsd'),
      expectNumber(newSession.contextTokens, 'newSession.contextTokens'),
      expectNumber(newSession.contextWindow, 'newSession.contextWindow'),
      nullableNumber(newSession.contextWindowRuntime),
      fastModeToStorage(newSession.fastMode),
      nullableNumber(newSession.clearedAt),
      nullableNumber(newSession.pinnedAt),
      nullableNumber(newSession.userSendAt),
      expectString(newSession.agentKind, 'newSession.agentKind'),
      expectString(newSession.workspaceKind, 'newSession.workspaceKind'),
      newSession.codexHistoryHasProductPrompt == null ? null : (newSession.codexHistoryHasProductPrompt ? 1 : 0),
      nullableString(newSession.parentSessionId),
      nullableString(newSession.forkedAtMessageId),
      nullableString(newSession.agentDeviceId),
      childCreatedAt,
      expectNumber(newSession.updatedAt, 'newSession.updatedAt'),
    );
    readyDb.prepare('UPDATE sessions SET project_dir = (SELECT project_dir FROM sessions WHERE id = ?) WHERE id = ?')
      .run(sourceSessionId, newSessionId);
    if (newSession.source === 'side-chat') {
      readyDb.prepare("UPDATE sessions SET source = 'side-chat', extra_dirs = (SELECT extra_dirs FROM sessions WHERE id = ?), writable_dirs = (SELECT writable_dirs FROM sessions WHERE id = ?) WHERE id = ?")
        .run(sourceSessionId, sourceSessionId, newSessionId);
    }
    const visibleSourceMessages = sourceMessages.filter(message => message.rewind_at === null);
    let forkClientIds;
    const getForkClientIds = () => {
      if (!forkClientIds) {
        forkClientIds = new Map(sourceMessages.flatMap((message, i) =>
          message.rewind_at === null ? [[message.client_id, newMessageIds[i].clientId]] : []));
      }
      return forkClientIds;
    };
    const insertBatch = createBatchedValuesWriter(
      readyDb,
      'INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at) VALUES ',
      '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      '',
      10,
    );
    const unmappedRefusalSwitches = [];
    for (let i = 0; i < sourceMessages.length; i += 1) {
      const message = sourceMessages[i];
      const ids = newMessageIds[i];
      const createdAt = message.created_at - historyTimeOffset;
      if (message.rewind_at !== null) {
        insertBatch.push(ids.id, ids.clientId, newSessionId, 'message_tombstone', 'null', null,
          remapDeletedUserHeadTombstone(message.agent_meta, ids.id), null, createdAt, childCreatedAt);
        continue;
      }
      insertBatch.push(
        ids.id,
        ids.clientId,
        newSessionId,
        message.role,
        sanitizeForkedMessageContent(message, {
          detachAgentSwitchSessions,
          resetHandoffBoundaryClientId,
          getForkClientIds,
          onUnmappedRefusalSwitch: (refusedTurnClientId, parsed) => {
            unmappedRefusalSwitches.push({ newClientId: ids.clientId, refusedTurnClientId, parsed });
          },
        }),
        message.tool_use_id,
        remapForkedAgentMeta(message.agent_meta, uuidMap, legacyTranscriptParentUuids, toolParentUuids, nativeForkAnchorSessionMap, message),
        message.agent_kind,
        createdAt,
        null,
      );
    }
    insertBatch.flush();
    if (unmappedRefusalSwitches.length > 0) {
      remapDeletedRefusalSwitches(
        readyDb,
        sourceSessionId,
        newSessionId,
        sourceClearedAt,
        targetCreatedAt,
        targetRowid,
        historyTimeOffset,
        visibleSourceMessages,
        newMessageIds.filter((_, index) => sourceMessages[index].rewind_at === null),
        unmappedRefusalSwitches,
      );
    }
    copyForkedImageRefs(readyDb, sourceSessionId, newSessionId, visibleSourceMessages);
    if (payload.recoveryMarker != null) {
      const marker = asRecord(payload.recoveryMarker, 'recoveryMarker');
      const markerCreatedAt = newSession.source === 'side-chat'
        ? childCreatedAt
        : expectNumber(marker.createdAt, 'recoveryMarker.createdAt');
      const markerId = expectString(marker.id, 'recoveryMarker.id');
      const markerClientId = expectString(marker.clientId, 'recoveryMarker.clientId');
      const markerContent = expectString(marker.content, 'recoveryMarker.content');
      const newAgentKind = expectString(newSession.agentKind, 'newSession.agentKind');
      readyDb.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, agent_kind, created_at, rewind_at) VALUES (?, ?, ?, 'context_rebuild', ?, ?, ?, ?)",
      ).run(
        markerId,
        markerClientId,
        newSessionId,
        markerContent,
        newAgentKind,
        markerCreatedAt,
        markerCreatedAt,
      );
      const content = asRecord(JSON.parse(markerContent), 'recoveryMarker content');
      readyDb.prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)',
      ).run(
        markerId + ':card',
        markerClientId + ':card',
        newSessionId,
        'assistant', '', null,
        JSON.stringify({ contextRebuild: {
          reason: content.reason,
          handoff: content.handoffPreview ?? content.handoff,
          handoffCoverage: content.handoffCoverage,
        } }),
        newAgentKind,
        markerCreatedAt,
      );
    }
    return { messageCount: visibleSourceMessages.length };
  })();
}

function readRefusedTurnStartFromRecord(value) {
  if (!isRecord(value)) return undefined;
  const createdAt = typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)
    ? value.createdAt
    : undefined;
  const afterClientId = typeof value.afterClientId === 'string'
    ? value.afterClientId.trim() || undefined
    : undefined;
  if (afterClientId) return createdAt === undefined ? { afterClientId } : { createdAt, afterClientId };
  if (createdAt !== undefined && value.rowid === undefined) return { createdAt };
  return undefined;
}

function remapDeletedRefusalSwitches(
  readyDb,
  sourceSessionId,
  newSessionId,
  sourceClearedAt,
  targetCreatedAt,
  targetRowid,
  historyTimeOffset,
  sourceMessages,
  newMessageIds,
  switches,
) {
  const missingIds = [...new Set(switches.map((entry) => entry.refusedTurnClientId))];
  const originByClientId = new Map();
  for (let i = 0; i < missingIds.length; i += 500) {
    const chunk = missingIds.slice(i, i + 500);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = readyDb.prepare(
      "SELECT client_id, created_at, rowid FROM messages WHERE session_id = ? AND role IN ('user', 'message_tombstone') AND client_id IN (" + placeholders + ") AND (? IS NULL OR created_at > ?) AND (created_at < ? OR (? IS NOT NULL AND created_at = ? AND rowid < ?))",
    ).all(
      sourceSessionId,
      ...chunk,
      sourceClearedAt,
      sourceClearedAt,
      targetCreatedAt,
      targetRowid,
      targetCreatedAt,
      targetRowid,
    );
    for (const row of rows) {
      originByClientId.set(row.client_id, { createdAt: row.created_at, rowid: row.rowid });
    }
  }
  const fallbackAfterClientIds = [...new Set(
    switches
      .filter((entry) => !originByClientId.has(entry.refusedTurnClientId))
      .map((entry) => readRefusedTurnStartFromRecord(entry.parsed.refusedTurnStart)?.afterClientId)
      .filter(Boolean),
  )];
  const afterOriginByClientId = new Map();
  for (let i = 0; i < fallbackAfterClientIds.length; i += 500) {
    const chunk = fallbackAfterClientIds.slice(i, i + 500);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = readyDb.prepare(
      "SELECT client_id, created_at, rowid FROM messages WHERE session_id = ? AND client_id IN (" + placeholders + ") AND (? IS NULL OR created_at > ?) AND (created_at < ? OR (? IS NOT NULL AND created_at = ? AND rowid < ?))",
    ).all(
      sourceSessionId,
      ...chunk,
      sourceClearedAt,
      sourceClearedAt,
      targetCreatedAt,
      targetRowid,
      targetCreatedAt,
      targetRowid,
    );
    for (const row of rows) {
      afterOriginByClientId.set(row.client_id, { createdAt: row.created_at, rowid: row.rowid });
    }
  }
  const updateSwitch = readyDb.prepare('UPDATE messages SET content = ? WHERE session_id = ? AND client_id = ?');
  const localRefusedIds = new Map();
  for (const entry of switches) {
    const dbOrigin = originByClientId.get(entry.refusedTurnClientId);
    let origin;
    let inclusive = false;
    if (dbOrigin) {
      origin = dbOrigin;
    } else {
      const embedded = readRefusedTurnStartFromRecord(entry.parsed.refusedTurnStart);
      if (!embedded) continue;
      inclusive = true;
      if (embedded.afterClientId) {
        origin = afterOriginByClientId.get(embedded.afterClientId)
          ?? (embedded.createdAt !== undefined ? { createdAt: embedded.createdAt, rowid: Number.POSITIVE_INFINITY } : undefined);
      } else if (embedded.createdAt !== undefined) {
        origin = { createdAt: embedded.createdAt, rowid: 0 };
      }
    }
    if (!origin) continue;
    let lo = 0;
    let hi = sourceMessages.length - 1;
    let lastBefore = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const candidate = sourceMessages[mid];
      if (candidate.created_at < origin.createdAt
        || (candidate.created_at === origin.createdAt
          && (inclusive ? candidate.rowid <= origin.rowid : candidate.rowid < origin.rowid))) {
        lastBefore = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const localStart = lastBefore >= 0
      ? {
          createdAt: sourceMessages[lastBefore].created_at - historyTimeOffset,
          afterClientId: newMessageIds[lastBefore].clientId,
        }
      : { createdAt: sourceMessages[0].created_at - historyTimeOffset - 1 };
    let localRefusedId = localRefusedIds.get(entry.refusedTurnClientId);
    if (!localRefusedId) {
      localRefusedId = 'forked-refusal:' + entry.newClientId;
      localRefusedIds.set(entry.refusedTurnClientId, localRefusedId);
    }
    updateSwitch.run(
      JSON.stringify({
        ...entry.parsed,
        refusedTurnClientId: localRefusedId,
        refusedTurnStart: localStart,
      }),
      newSessionId,
      entry.newClientId,
    );
  }
}

function sanitizeForkedMessageContent(message, opts) {
  if (message.role !== 'agent_switch') return message.content;
  const resetConsumed = message.client_id === opts.resetHandoffBoundaryClientId;
  try {
    const parsed = JSON.parse(message.content);
    if (!isRecord(parsed)) return message.content;
    const rawRefusedId = typeof parsed.refusedTurnClientId === 'string'
      ? parsed.refusedTurnClientId.trim()
      : '';
    const refusedTurnClientId = rawRefusedId
      ? opts.getForkClientIds().get(rawRefusedId)
      : undefined;
    const nextParsed = (!opts.detachAgentSwitchSessions && !resetConsumed && !refusedTurnClientId)
      ? parsed
      : {
          ...parsed,
          ...(refusedTurnClientId ? { refusedTurnClientId } : {}),
          ...(opts.detachAgentSwitchSessions ? { fromSdkSessionId: null } : {}),
          ...(resetConsumed ? { consumed: false } : {}),
        };
    if (rawRefusedId && !refusedTurnClientId) {
      opts.onUnmappedRefusalSwitch?.(rawRefusedId, nextParsed);
    }
    if (nextParsed === parsed) return message.content;
    return JSON.stringify(nextParsed);
  } catch (_) {
    return message.content;
  }
}

function embeddingMarkDone(readyDb, args) {
  const payload = asRecord(args, 'embedding.markDone args');
  const stmt = readyDb.prepare("UPDATE embedding_jobs SET status = 'done', last_error = NULL WHERE rowid = ?");
  readyDb.transaction(() => {
    for (const rowid of expectArray(payload.rowids, 'rowids')) stmt.run(expectNumber(rowid, 'rowid'));
  })();
}

function embeddingCommit(readyDb, args) {
  const payload = asRecord(args, 'embedding.commit args');
  // DELETE + plain INSERT — 详见 worker/opHandlers/tx.ts:embeddingCommit 同位置注释。
  // 历史 INSERT OR REPLACE 在 sqlite-vec vec0 虚表上不生效(虚表 xUpdate 不支持
  // OR REPLACE conflict resolution),改成同事务内 DELETE+INSERT。两份实现必须保持
  // inline 回滚口、file worker tx handler、inproc 回滚口三处都要保持同一语义。
  // typecheck 抓不到跨运行时 drift。
  const deleteCache = new Map();
  const insertCache = new Map();
  const getDeleteStmt = (vecTable) => {
    let stmt = deleteCache.get(vecTable);
    if (!stmt) {
      assertIdentifier(vecTable);
      stmt = readyDb.prepare('DELETE FROM "' + vecTable + '" WHERE rowid = ?');
      deleteCache.set(vecTable, stmt);
    }
    return stmt;
  };
  const getInsertStmt = (vecTable) => {
    let stmt = insertCache.get(vecTable);
    if (!stmt) {
      assertIdentifier(vecTable);
      stmt = readyDb.prepare('INSERT INTO "' + vecTable + '" (rowid, embedding) VALUES (?, ?)');
      insertCache.set(vecTable, stmt);
    }
    return stmt;
  };
  const updateStmt = readyDb.prepare("UPDATE embedding_jobs SET status = 'done', last_error = NULL WHERE rowid = ?");
  readyDb.transaction(() => {
    for (const rawItem of expectArray(payload.items, 'items')) {
      const item = asRecord(rawItem, 'embedding item');
      const rowid = expectNumber(item.rowid, 'item.rowid');
      if (!(item.embedding instanceof Float32Array)) throw invalidArgs('item.embedding must be Float32Array');
      const vecTable = expectString(item.vecTable, 'item.vecTable');
      const rowidBig = BigInt(rowid);
      // 与 file worker 同语义：job 可能被消息删除事务并发清掉；不存在时只清
      // 孤立 vec，不允许飞行中的 embedding 结果把已删除消息的派生数据写回来。
      const updated = updateStmt.run(rowid);
      getDeleteStmt(vecTable).run(rowidBig);
      if (updated.changes !== 1) continue;
      getInsertStmt(vecTable).run(rowidBig, item.embedding);
    }
  })();
}

function embeddingRecordFailures(readyDb, args) {
  const payload = asRecord(args, 'embedding.recordFailures args');
  const jobs = expectArray(payload.jobs, 'jobs');
  const errMsg = truncate(expectString(payload.errMsg, 'errMsg'), 2000);
  const now = expectNumber(payload.now, 'now');
  const updReschedule = readyDb.prepare('UPDATE embedding_jobs SET attempts = ?, last_error = ?, scheduled_at = ? WHERE rowid = ?');
  const updFail = readyDb.prepare("UPDATE embedding_jobs SET attempts = ?, last_error = ?, status = 'failed' WHERE rowid = ?");
  const failCount = readyDb.transaction(() => {
    let count = 0;
    for (const rawJob of jobs) {
      const job = asRecord(rawJob, 'failure job');
      const rowid = expectNumber(job.rowid, 'job.rowid');
      const nextAttempts = expectNumber(job.attempts, 'job.attempts') + 1;
      if (nextAttempts >= MAX_ATTEMPTS) {
        updFail.run(nextAttempts, errMsg, rowid);
        count++;
      } else {
        const backoff = RETRY_BACKOFF_MS[Math.min(nextAttempts - 1, RETRY_BACKOFF_MS.length - 1)];
        updReschedule.run(nextAttempts, errMsg, now + backoff, rowid);
      }
    }
    return count;
  })();
  return { failCount };
}

function embeddingEnqueue(readyDb, args) {
  const payload = asRecord(args, 'embedding.enqueue args');
  const source = expectString(payload.source, 'source');
  const now = expectNumber(payload.now, 'now');
  const items = expectArray(payload.items, 'items');
  const stmt = readyDb.prepare("INSERT OR IGNORE INTO embedding_jobs (source, source_id, chunk_index, model_id, vec_table, status, attempts, scheduled_at) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)");
  const inserted = readyDb.transaction(() => {
    let count = 0;
    for (const rawItem of items) {
      const item = asRecord(rawItem, 'enqueue item');
      const result = stmt.run(
        source,
        expectString(item.sourceId, 'item.sourceId'),
        typeof item.chunkIndex === 'number' ? item.chunkIndex : 0,
        expectString(item.modelId, 'item.modelId'),
        expectString(item.vecTable, 'item.vecTable'),
        now,
      );
      if (result.changes > 0) count++;
    }
    return count;
  })();
  return { inserted, skipped: items.length - inserted };
}

// Mirror of worker/opHandlers/tx.ts remapNativeForkAnchorSession: only the
// nativeForkAnchor.sdkSessionId moves; uuid / parent chains are untouched.
function remapNativeForkAnchorSession(raw, map) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!isRecord(parsed)) return raw;
  const nativeForkAnchor = parsed.nativeForkAnchor;
  if (
    !isRecord(nativeForkAnchor) ||
    nativeForkAnchor.agentKind !== 'codex' ||
    nativeForkAnchor.kind !== 'turn' ||
    typeof nativeForkAnchor.sdkSessionId !== 'string'
  ) {
    return raw;
  }
  const mapped = map.get(nativeForkAnchor.sdkSessionId);
  if (!mapped || mapped === nativeForkAnchor.sdkSessionId) return raw;
  return JSON.stringify({ ...parsed, nativeForkAnchor: { ...nativeForkAnchor, sdkSessionId: mapped } });
}

function forkedOrcaReportId(message, parsedMeta) {
  if (!message || message.role !== 'user') return null;
  let body;
  try { body = JSON.parse(message.content); } catch (_) { return null; }
  if (!isRecord(body) || body.orcaSource !== 'worker' || typeof body.content !== 'string') return null;
  const origin = parsedMeta && parsedMeta.origin;
  if (isRecord(origin) && origin.kind !== 'orca') return null;
  const existing = parsedMeta && typeof parsedMeta.orcaReportId === 'string' ? parsedMeta.orcaReportId.trim() : '';
  if (existing) return existing;
  const clientId = typeof message.client_id === 'string' ? message.client_id.trim() : '';
  return clientId || null;
}

function mayHaveOrcaSource(message) {
  if (!message || message.role !== 'user') return false;
  const content = message.content;
  if (typeof content !== 'string' || !content.trimStart().startsWith('{')) return false;
  return content.includes('"orcaSource"') || content.includes('\\\\u');
}

function remapForkedAgentMeta(raw, map, legacyTranscriptParentUuids = new Set(), toolParentUuids = new Set(), nativeForkAnchorSessionMap = new Map(), message = undefined) {
  const checkOrca = mayHaveOrcaSource(message);
  if (!raw || raw === 'null') {
    if (!checkOrca) return raw;
    const reportId = message ? forkedOrcaReportId(message, null) : null;
    return reportId ? JSON.stringify({ orcaReportId: reportId }) : raw;
  }
  if (
    !checkOrca &&
    !raw.includes('\\\\u') &&
    !raw.includes('"uuid"') &&
    !raw.includes('"parentUuid"') &&
    !raw.includes('"transcriptParentUuid"') &&
    (nativeForkAnchorSessionMap.size === 0 || !raw.includes('"nativeForkAnchor"'))
  ) {
    return raw;
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (_) { return raw; }
  if (!isRecord(parsed)) return raw;
  const next = { ...parsed };
  if (typeof next.uuid === 'string' && legacyTranscriptParentUuids.has(next.uuid) && typeof next.parentUuid === 'string' && !next.transcriptParentUuid) {
    next.transcriptParentUuid = next.parentUuid;
    delete next.parentUuid;
  }
  if (typeof next.uuid === 'string') {
    const mapped = map.get(next.uuid);
    if (mapped) next.uuid = mapped;
    else delete next.uuid;
  }
  if (typeof next.parentUuid === 'string') {
    const mapped = map.get(next.parentUuid);
    if (mapped) next.parentUuid = mapped;
    else if (!toolParentUuids.has(next.parentUuid)) delete next.parentUuid;
  }
  if (typeof next.transcriptParentUuid === 'string') {
    const mapped = map.get(next.transcriptParentUuid);
    if (mapped) next.transcriptParentUuid = mapped;
    else delete next.transcriptParentUuid;
  }
  const nativeForkAnchor = next.nativeForkAnchor;
  if (
    next.turnCompleted === true &&
    isRecord(nativeForkAnchor) &&
    nativeForkAnchor.agentKind === 'codex' &&
    nativeForkAnchor.kind === 'turn' &&
    typeof nativeForkAnchor.id === 'string' &&
    nativeForkAnchor.id &&
    typeof nativeForkAnchor.sdkSessionId === 'string'
  ) {
    const mapped = nativeForkAnchorSessionMap.get(nativeForkAnchor.sdkSessionId);
    if (mapped) next.nativeForkAnchor = { ...nativeForkAnchor, sdkSessionId: mapped };
  }
  const reportId = checkOrca && message ? forkedOrcaReportId(message, next) : null;
  if (reportId) next.orcaReportId = reportId;
  return JSON.stringify(next);
}

function normalizeStringSet(value, label) {
  if (value === undefined) return new Set();
  return new Set(expectArray(value, label).map((item, index) => expectString(item, label + '.' + index)));
}

function normalizeUuidMap(value) {
  return normalizeStringMap(value, 'uuidMap');
}

function normalizeNativeForkAnchorSessionMap(value) {
  return value === undefined ? new Map() : normalizeStringMap(value, 'nativeForkAnchorSessionMap');
}

function normalizeStringMap(value, label) {
  if (Array.isArray(value)) {
    return new Map(value.map((entry) => {
      if (!Array.isArray(entry) || entry.length !== 2) throw invalidArgs(label + ' entries must be pairs');
      return [expectString(entry[0], label + '.key'), expectString(entry[1], label + '.value')];
    }));
  }
  const record = asRecord(value, label);
  return new Map(Object.entries(record).map(([key, mapped]) => [key, expectString(mapped, label + '.' + key)]));
}

function normalizeNewMessageIds(value) {
  return expectArray(value, 'newMessageIds').map((rawItem, index) => {
    const item = asRecord(rawItem, 'newMessageIds.' + index);
    return {
      id: expectString(item.id, 'newMessageIds.' + index + '.id'),
      clientId: expectString(item.clientId, 'newMessageIds.' + index + '.clientId'),
    };
  });
}

function assertIdentifier(value) {
  if (!/^[A-Za-z0-9_]+$/.test(value)) throw invalidArgs('invalid vec_table identifier: ' + value);
}

function truncate(value, max) {
  return value.length <= max ? value : value.slice(0, max) + '...';
}

function asRecord(value, label) {
  if (!isRecord(value)) throw invalidArgs(label + ' must be an object');
  return value;
}

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function expectString(value, label) {
  if (typeof value !== 'string') throw invalidArgs(label + ' must be a string');
  return value;
}

function nullableString(value) {
  if (value == null) return null;
  if (typeof value !== 'string') throw invalidArgs('value must be string or null');
  return value;
}

function normalizeWorkingDirForStorage(value) {
  const input = nullableString(value);
  if (input == null) return null;
  const trimmed = String(input).trim();
  if (!trimmed) return null;

  const bs = String.fromCharCode(92);
  const longUncPrefix = bs + bs + '?' + bs + 'UNC' + bs;
  const longPathPrefix = bs + bs + '?' + bs;
  let out = trimmed;
  if (out.startsWith(longUncPrefix)) {
    out = bs + bs + out.slice(longUncPrefix.length);
  } else if (out.startsWith(longPathPrefix)) {
    out = out.slice(longPathPrefix.length);
  }

  if (isWindowsPathLike(trimmed, bs) || isWindowsPathLike(out, bs)) {
    out = out.split(bs).join('/');
  }
  while (out.length > 1 && out.endsWith('/')) {
    if (isWindowsDriveRoot(out)) break;
    out = out.slice(0, -1);
  }
  return out;
}

function isWindowsPathLike(value, bs) {
  return isWindowsDrivePath(value, bs) || value.startsWith(bs + bs) || value.startsWith('//');
}

function isWindowsDrivePath(value, bs) {
  if (value.length < 3) return false;
  const ch = value[0];
  return ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) &&
    value[1] === ':' &&
    (value[2] === bs || value[2] === '/');
}

function isWindowsDriveRoot(value) {
  if (value.length !== 3) return false;
  const ch = value[0];
  return ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) &&
    value[1] === ':' &&
    value[2] === '/';
}

function expectNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalidArgs(label + ' must be a finite number');
  return value;
}

function nullableNumber(value) {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalidArgs('value must be finite number or null');
  return value;
}

function expectArray(value, label) {
  if (!Array.isArray(value)) throw invalidArgs(label + ' must be an array');
  return value;
}

function invalidArgs(message) {
  return Object.assign(new Error(message), { code: 'INVALID_ARGS' });
}

async function dispatch(op, args) {
  const readyDb = requireReadyDb();
  switch (op) {
    case 'worktreeReferences':
      return readLocalWorktreeReferences();
    case 'query': {
      const { sql, params } = args || {};
      return readyDb.prepare(sql).all(...normalizeParams(params));
    }
    case 'queryOne': {
      const { sql, params } = args || {};
      return readyDb.prepare(sql).get(...normalizeParams(params));
    }
    case 'exec':
    case 'run': {
      const { sql, params } = args || {};
      const info = readyDb.prepare(sql).run(...normalizeParams(params));
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    }
    case 'rawAll': {
      const { sql, params } = args || {};
      return readyDb.prepare(sql).raw().all(...normalizeParams(params));
    }
    case 'rawGet': {
      const { sql, params } = args || {};
      return readyDb.prepare(sql).raw().get(...normalizeParams(params));
    }
    case 'tx':
      return dispatchTx(readyDb, args);
    case 'closeDb': {
      if (db) db.close();
      db = null;
      return undefined;
    }
    case 'echoTransfer': {
      const { buffer } = args || {};
      return { byteLength: buffer && typeof buffer.byteLength === 'number' ? buffer.byteLength : 0 };
    }
    case 'sleep': {
      const { ms } = args || {};
      await new Promise((resolve) => setTimeout(resolve, Number(ms) || 0));
      return { slept: Number(ms) || 0 };
    }
    default:
      throw Object.assign(new Error('unknown op: ' + op), { code: 'UNKNOWN_OP' });
  }
}

setDatabase(workerData || {});

parentPort.on('message', async (req) => {
  const startedAt = performance.timeOrigin + performance.now();
  const timing = () => ({ startedAt, finishedAt: performance.timeOrigin + performance.now() });
  try {
    if (workerData?.corruptionFlag && Atomics.load(workerData.corruptionFlag, 0)) {
      corruptionError ??= new Error('database corruption reported by another connection');
    }
    if (corruptionError && req.op !== 'closeDb') throw createCorruptDbUnavailableError(corruptionError);
    startDbRequest(req.startState);
    const result = req.memberAdmission ? requireReadyDb().transaction(() => {
      admitWorkerTransaction(req.memberAdmission, () => parentPort.postMessage({memberAdmission: req.id}));
      if (req.memberFence) assertMemberFence(requireReadyDb(), req.memberFence, memberFenceVersion);
      const result = dispatchTx(requireReadyDb(), req.args, true);
      admitWorkerTransaction(req.memberAdmission, () => parentPort.postMessage({ memberAdmission: req.id, committing: true }));
      return result;
    }).immediate() : await dispatch(req.op, req.args);
    parentPort.postMessage({ id: req.id, ok: true, result, timing: timing() });
  } catch (err) {
    if (isSqliteCorruption(err)) corruptionError = err;
    parentPort.postMessage({ id: req.id, ok: false, error: rpcError(err), timing: timing() });
  }
});
`;
}

export function getInlineDbWorkerCode(): string {
  if (cachedInlineDbWorkerCode === null) {
    cachedInlineDbWorkerCode = buildInlineDbWorkerCode();
  }
  return cachedInlineDbWorkerCode;
}

export function isInlineDbWorkerCodeCached(): boolean {
  return cachedInlineDbWorkerCode !== null;
}

export function resetInlineDbWorkerCodeCacheForTest(): void {
  cachedInlineDbWorkerCode = null;
}
