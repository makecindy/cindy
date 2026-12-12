import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fastModeFromStorage, fastModeToStorage } from '@cindy/maker-shared';
import { eq } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient';
import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport';
import type { ForkSessionArgs } from '../localDb/client/tx/types';
import {
  copySessionContextWindowBudget,
  pruneSessionContextWindowBudget,
  readSessionContextWindowBudget,
} from '../maker-host/session-context-budget-store';
import { computeForkSourceMessagesDigest } from '../localDb/forkRecoverySnapshot';
import { prepareSessionForkAtMessage } from './fork.desktop.js';
import {
  assertCheckpointNativeSource,
  isTeamEngineFile,
  stageCheckpointNativeFork,
  type RecordedAnchor,
} from './fork-native-checkpoint';
import { getPluginRegistry } from '../maker-host';
import { isManagedDialogueWorkspace } from '../localDb/dialogueWorkspace';
import { collabProjectUnavailableReason } from '../maker-ipc/collabProjectPolicy';
import { sessions } from '../localDb/schema';
import { sessionToCamel } from '../localDb/mapper';
import { readModelGroupSessionBinding } from '../model-groups/sessionBindings';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile';
import { throwIpcError } from '../utils/ipcValidate';
import { defaultClaudeConfigDirCandidates } from './claudeTranscriptAnchors';

function unavailable(reason: string): never {
  return throwIpcError('PRECONDITION_FAILED', '[TEAM_FORK_UNAVAILABLE] ' + reason);
}

type Source = typeof sessions.$inferSelect;
type Member = Pick<
  Source,
  | 'title'
  | 'workspaceKind'
  | 'agentKind'
  | 'model'
  | 'providerId'
  | 'sdkSessionId'
  | 'workingDir'
  | 'projectDir'
  | 'effort'
  | 'permissionMode'
  | 'extraDirs'
  | 'writableDirs'
  | 'clearedAt'
> & {
  sessionId: string;
  role: string;
  label: string | null;
  anchor: RecordedAnchor | null;
  emptyAtCut?: number;
  agentDeviceId: string | null;
  executionDeviceId: string | null;
  remoteHostId: string | null;
  remoteSessionId: string | null;
  worktreeBranch: string | null;
  worktreePath: string | null;
  botBound: number;
  planModeEnabled: number;
  fastMode: number;
};
type Anchor = { id: string; client_id: string; role: string; created_at: number; pos: number };
type Prepared = { args: ForkSessionArgs; staged?: { file: string; bytes: string } };

async function prepare(
  db: DbClient,
  source: Source,
  anchor: Anchor | null,
  childId: string,
  recorded: RecordedAnchor | null,
  watermark: number,
  settings: Pick<Source, 'model' | 'effort'> & { fastMode: number },
  assertCurrent: () => Promise<void>,
  allowPluginHandoff: boolean,
  member?: Member,
): Promise<Prepared> {
  if (
    collabProjectUnavailableReason(
      source,
      (id, dir) => getPluginRegistry().isEnabled(id, dir),
      isManagedDialogueWorkspace,
    )
  )
    unavailable('MEMBER_UNAVAILABLE');
  if (
    source.source !== 'desktop' ||
    source.createdBySession ||
    source.clearedAt !== null ||
    (await db.queryOne(
      `SELECT m.id FROM messages m WHERE m.session_id = ? AND m.rewind_at IS NOT NULL
       AND NOT (m.role = 'context_rebuild' AND m.rewind_at = m.created_at AND EXISTS (
         SELECT 1 FROM messages card WHERE card.session_id=m.session_id AND card.id=m.id || ':card'
           AND card.client_id=m.client_id || ':card' AND card.role='assistant' AND card.created_at=m.created_at
           AND card.rewind_at IS NULL AND json_type(CASE WHEN json_valid(card.agent_meta) THEN card.agent_meta END,'$.contextRebuild')='object'
       )) LIMIT 1`,
      [source.id],
    ))
  )
    unavailable('NATIVE_HISTORY');
  const empty = !anchor && member?.emptyAtCut === 1 && !member.anchor;
  assertCheckpointNativeSource(source, allowPluginHandoff, empty);
  if (readModelGroupSessionBinding(source.id, { repair: false })) unavailable('MEMBER_BINDING');
  if (
    await db.queryOne(
      'SELECT id FROM bot_session_links WHERE session_id = ? AND archived_at IS NULL',
      [source.id],
    )
  )
    unavailable('MEMBER_BINDING');
  if (member) {
    if (
      member.executionDeviceId ||
      member.remoteSessionId ||
      member.worktreePath ||
      member.worktreeBranch ||
      member.botBound ||
      member.planModeEnabled ||
      member.agentDeviceId ||
      member.remoteHostId
    )
      unavailable('MEMBER_BINDING');
    for (const key of [
      'workspaceKind',
      'agentKind',
      'providerId',
      'sdkSessionId',
      'workingDir',
      'projectDir',
      'permissionMode',
      'extraDirs',
      'writableDirs',
      'clearedAt',
    ] as const) {
      if (empty && key === 'sdkSessionId' && member.sdkSessionId === null) continue;
      if (source[key] !== member[key]) unavailable('CONFIG_CHANGED');
    }
  }
  const checkpointSource = {
    sdkSessionId: source.sdkSessionId,
    projectDir: source.projectDir,
    model: source.model,
    effort: source.effort,
    fastMode: fastModeToStorage(source.fastMode),
  };
  if (!anchor) {
    if (!empty) unavailable('MEMBER_ANCHOR');
    const now = Date.now();
    return {
      args: {
        sourceSessionId: source.id,
        checkpointSource,
        sourceClearedAt: null,
        targetCreatedAt: Number.MIN_SAFE_INTEGER,
        newMessageIds: [],
        uuidMap: [],
        sourceMessagesDigest: computeForkSourceMessagesDigest([]),
        newSession: {
          id: childId,
          title: member!.title,
          workingDir: source.workingDir,
          model: settings.model,
          providerId: source.providerId,
          effort: settings.effort,
          fastMode: settings.fastMode,
          permissionMode: source.permissionMode,
          status: 'active',
          sdkSessionId: null,
          totalTokenUsage: 0,
          totalCostUsd: 0,
          contextTokens: 0,
          contextWindow: 0,
          clearedAt: null,
          pinnedAt: null,
          userSendAt: null,
          agentKind: source.agentKind,
          workspaceKind: source.workspaceKind,
          codexHistoryHasProductPrompt: null,
          parentSessionId: source.id,
          forkedAtMessageId: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    };
  }
  const pos = anchor.pos + (anchor.role === 'assistant' ? 1 : 0);
  const { args, staged } = await prepareSessionForkAtMessage(
    db,
    source.id,
    anchor.client_id,
    { childId },
    {
      stageNative: stageCheckpointNativeFork,
      boundary: { createdAt: anchor.created_at, rowid: pos },
      source: {
        ...source,
        model: settings.model,
        effort: settings.effort,
        fastMode: fastModeFromStorage(settings.fastMode),
      },
      assertCurrent,
      anchor: recorded,
      allowPluginHandoff,
      watermark,
    },
  );
  if (!staged && !args.recoveryMarker) unavailable('NATIVE_HISTORY');
  return {
    staged,
    args: {
      ...args,
      checkpointSource,
    },
  };
}

export async function discardInterruptedTeamFork(
  db: DbClient,
  childId: string,
  assertCurrent: () => Promise<void>,
) {
  await assertCurrent();
  const changed = await db.exec('UPDATE orca_fork_staging SET abandoned = 1 WHERE child_id = ?', [
    childId,
  ]);
  if (!changed.changes) return false;
  const entry = await db.queryOne<{ token: string; files: string }>(
    'SELECT token,files FROM orca_fork_staging WHERE child_id = ?',
    [childId],
  );
  if (!entry) return true;
  const roots = await Promise.all(
    defaultClaudeConfigDirCandidates().map((dir) =>
      fs.realpath(path.join(dir, 'projects')).catch(() => null),
    ),
  );
  for (const item of JSON.parse(entry.files) as Array<{
    file: string | null;
    digest?: string;
    budgetTarget?: string;
  }>) {
    if (item.file !== null) {
      const parent = path.dirname(item.file);
      if (
        (await fs.realpath(parent)) !== parent ||
        (!(
          roots.includes(path.dirname(parent)) &&
          /^[a-f0-9-]{36}\.jsonl$/.test(path.basename(item.file))
        ) &&
          !(await isTeamEngineFile(item.file)))
      )
        unavailable('NATIVE_HISTORY');
      if (!/^[a-f0-9-]{36}$/.test(entry.token)) unavailable('NATIVE_HISTORY');
      await assertCurrent();
      await fs.unlink(item.file + '.' + entry.token + '.part').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      const bytes = await readBoundedFileNoFollow(item.file, 128 * 1024 * 1024, {
        rejectHardLinks: true,
        nonBlocking: true,
      }).catch((error) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (bytes !== undefined) {
        if (!bytes || createHash('sha256').update(bytes).digest('hex') !== item.digest)
          unavailable('NATIVE_HISTORY');
        await assertCurrent();
        await fs.unlink(item.file).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
    }
    if (item.budgetTarget) {
      if (item.budgetTarget !== childId && !/^[a-f0-9-]{36}$/.test(item.budgetTarget))
        unavailable('NATIVE_HISTORY');
      if (await db.queryOne('SELECT id FROM sessions WHERE id=?', [item.budgetTarget]))
        unavailable('CONFIG_CHANGED');
      await assertCurrent();
      pruneSessionContextWindowBudget(item.budgetTarget);
    }
  }
  await db.exec(
    'DELETE FROM orca_fork_staging WHERE child_id = ? AND token = ? AND abandoned = 1',
    [childId, entry.token],
  );
  return true;
}

export async function forkTeamAtCheckpoint(
  db: DbClient,
  sourceId: string,
  messageClientId: string,
  childId: string,
  assertCurrent: () => Promise<void>,
  onPrepared: (value: string, outcome: 'native' | 'history-handoff') => Promise<void>,
  { allowPluginHandoff = false }: { allowPluginHandoff?: boolean } = {},
) {
  const checkpoint = await db.queryOne<Anchor & { checkpoint: number; roster: string }>(
    'SELECT m.id,m.client_id,m.role,m.created_at,m.rowid AS pos,c.id AS checkpoint,c.roster FROM messages m JOIN orca_fork_checkpoints c ON c.message_id=m.id WHERE m.session_id=? AND m.client_id=? AND m.rewind_at IS NULL',
    [sourceId, messageClientId],
  );
  if (!checkpoint) unavailable('NO_CHECKPOINT');
  const getSource = async (id: string) => {
    const [row] = await db.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
    if (!row || row.status === 'deleted') unavailable('MEMBER_UNAVAILABLE');
    return row;
  };
  const history = JSON.parse(checkpoint.roster) as {
    members: Member[];
    lead: Omit<Source, 'fastMode'> & { fastMode: number };
    anchor: RecordedAnchor | null;
    watermark: number;
  };
  const leadSource = await getSource(sourceId);
  for (const key of [
    'workspaceKind',
    'sdkSessionId',
    'providerId',
    'workingDir',
    'agentKind',
    'permissionMode',
    'projectDir',
    'clearedAt',
  ] as const) {
    if (leadSource[key] !== history.lead[key]) unavailable('CONFIG_CHANGED');
  }
  const lead = await prepare(
    db,
    leadSource,
    checkpoint,
    childId,
    history.anchor,
    history.watermark,
    history.lead,
    assertCurrent,
    allowPluginHandoff,
  );
  const members = [];
  const prepared = [lead];
  for (const member of history.members) {
    await assertCurrent();
    const anchor = await db.queryOne<Anchor>(
      'SELECT id,client_id,role,created_at,rowid AS pos FROM messages WHERE session_id=? AND id=? AND rewind_at IS NULL',
      [member.sessionId, member.anchor?.id ?? null],
    );
    if (
      anchor
        ? anchor.role !== 'assistant' || anchor.created_at > checkpoint.created_at
        : member.emptyAtCut !== 1 || member.anchor
    )
      unavailable('MEMBER_ANCHOR');
    const worker = await prepare(
      db,
      await getSource(member.sessionId),
      anchor ?? null,
      randomUUID(),
      member.anchor,
      history.watermark,
      member,
      assertCurrent,
      allowPluginHandoff,
      member,
    );
    members.push({ id: randomUUID(), role: member.role, label: member.label, fork: worker.args });
    prepared.push(worker);
  }
  const forkOutcome = prepared.some(({ args }) => args.recoveryMarker)
    ? ('history-handoff' as const)
    : ('native' as const);
  await onPrepared(
    JSON.stringify([checkpoint.checkpoint, prepared.map((item) => item.args.sourceMessagesDigest)]),
    forkOutcome,
  );
  const token = randomUUID();
  lead.args.checkpointTeam = {
    token,
    teamId: randomUUID(),
    checkpointId: checkpoint.checkpoint,
    members,
  };
  const created: string[] = [];
  await assertCurrent();
  if (prepared.some(({ args }) => readSessionContextWindowBudget(args.newSession.id) !== null))
    unavailable('CONFIG_CHANGED');
  const manifest = prepared.map(({ staged, args }) => ({
    budgetTarget: args.newSession.id,
    file: staged?.file ?? null,
    digest: staged && createHash('sha256').update(staged.bytes).digest('hex'),
  }));
  await db.exec('INSERT INTO orca_fork_staging(child_id,token,files) VALUES(?,?,?)', [
    childId,
    token,
    JSON.stringify(manifest),
  ]);
  let committed = false;
  try {
    for (const { staged } of prepared) {
      if (!staged) continue;
      await assertCurrent();
      const partial = staged.file + '.' + token + '.part';
      const handle = await fs.open(partial, 'wx', 0o600);
      try {
        try {
          await handle.writeFile(staged.bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.link(partial, staged.file);
        created.push(staged.file);
        if (process.platform !== 'win32') {
          const directory = await fs.open(path.dirname(staged.file), 'r');
          try {
            await directory.sync();
          } finally {
            await directory.close();
          }
        }
      } finally {
        await fs.unlink(partial);
      }
    }
    await assertCurrent();
    for (const { args } of prepared)
      copySessionContextWindowBudget(args.sourceSessionId, args.newSession.id);
    await db.tx('fork.session', lead.args);
    committed = true;
    const child = await getSource(childId);
    return {
      ...sessionToCamel({
        ...child,
        messageCount: lead.args.newMessageIds.length + (lead.args.recoveryMarker ? 1 : 0),
      }),
      forkOutcome,
    };
  } catch (error) {
    if (!committed && !isDbTransportOutcomeUnknown(error)) {
      await Promise.all(created.map((file) => fs.unlink(file)));
      await assertCurrent();
      for (const { args } of prepared) pruneSessionContextWindowBudget(args.newSession.id);
      await db.exec('DELETE FROM orca_fork_staging WHERE child_id = ? AND token = ?', [
        childId,
        token,
      ]);
    }
    throw error;
  }
}
