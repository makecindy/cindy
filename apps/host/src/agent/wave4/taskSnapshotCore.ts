import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { acpHarnessKeyFromProviderId, acpProviderIdForHarness } from '@cindy/maker-core';
import { activeOwnerScopeKey } from '../../../../desktop/src/main/appSessionState.js';
import { pinTransferEntry } from '../../../../desktop/src/main/device-link/remoteAttachmentCore.js';
import type { DbClient } from '../../../../desktop/src/main/localDb/client/DbClient.js';
import { collectMediaUrls } from '../../../../desktop/src/main/session-share/mediaUrlRewrite.pure.js';
import { createSessionShareExporter } from '../../../../desktop/src/main/session-share/sessionShareExportCore.js';
import { readPeerWorkspace } from '../../../../desktop/src/main/task-migration/peerWorkspaceCore.js';
import { MigrationSizeError, memoryBudget } from '../../../../desktop/src/main/task-migration/resources.js';
import type { SourceSession } from '../../../../desktop/src/main/task-migration/sourceInspectionCore.js';
import { withWorktreeResourceLock } from '../../../../desktop/src/main/worktree/resourceLock.js';
import { captureTaskWorkspace, openTaskProject, readOwned } from './taskWorkspaceCore.js';

const maxSession = 32 * 1024 ** 2;
function unsupported(): never { throw new Error('MIGRATION_UNSUPPORTED'); }
function changed(): never { throw new Error('MIGRATION_WORKSPACE_CHANGED'); }

type Reader = Pick<DbClient, 'query'>;

export function assertCopyableSource(member: SourceSession, version: string | undefined) {
  const harness = member.providerId && acpHarnessKeyFromProviderId(member.providerId);
  if (member.source !== 'desktop' || member.orcaRole || member.workspaceKind !== 'project' || member.agentKind !== 'acp' ||
      !harness || acpProviderIdForHarness(harness) !== member.providerId || !version ||
      (member.projectDir && member.projectDir !== member.workingDir)) unsupported();
}

export async function assertTextOnly(db: Reader, sessionId: string, check: () => void) {
  check();
  const rows = await db.query<{ content: string }>('SELECT content FROM messages WHERE session_id = ?', [sessionId]);
  check();
  if (rows.some(row => typeof row.content !== 'string' || collectMediaUrls(row.content).length)) unsupported();
}

function restrictedExporter(input: Snapshot) {
  const { db, member, check } = input;
  const queries: Array<() => Promise<void>> = [];
  const guarded: Pick<DbClient, 'queryOne' | 'query'> = {
    async queryOne<T>(sql: string, params?: unknown[]) {
      check();
      const row = await db.queryOne<T>(sql, params);
      check();
      const source = row as Partial<SourceSession> | undefined;
      if (source?.id !== member.id || source.agentKind !== 'acp' || source.status !== 'active' ||
          source.providerId !== member.providerId || source.orcaRole || source.remoteHostId || source.agentDeviceId ||
          source.workspaceKind !== 'project' || source.workingDir !== member.workingDir) unsupported();
      const snapshot = structuredClone(row);
      queries.push(async () => {
        if (!isDeepStrictEqual(snapshot, await db.queryOne<T>(sql, params))) changed();
      });
      return row;
    },
    async query<T>(sql: string, params?: unknown[]) {
      check();
      const rows = await db.query<T>(sql, params);
      check();
      if ((rows as Array<{ content?: unknown }>).some(row =>
        typeof row.content !== 'string' || collectMediaUrls(row.content).length)) unsupported();
      const snapshot = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
      queries.push(async () => {
        const fresh = await db.query<T>(sql, params);
        if (snapshot !== createHash('sha256').update(JSON.stringify(fresh)).digest('hex')) changed();
      });
      return rows;
    },
  };
  const exporter = createSessionShareExporter({
    getDbClient: () => guarded, activeOwnerScopeKey, appVersion: () => input.version,
    getActiveTeamByLead: unsupported, collectClaudeSdkSessionIds: unsupported,
    dumpCodexThreadStateRows: unsupported, readCodexThreadStorageReadOnly: unsupported,
    defaultClaudeConfigDirCandidates: unsupported, readBoundClaudeConfigDir: unsupported,
    resolveImageUrl: unsupported, resolveVideoUrl: unsupported, resolveModelUrl: unsupported,
    resolveCindyMediaUrl: unsupported, cindyMediaBlobsRoot: unsupported, legacyMediaRoot: unsupported,
  });
  return {
    ...exporter,
    async verify() {
      if (queries.length !== 2) unsupported();
      for (const query of queries) {
        check();
        await query();
        check();
      }
      await input.recheck();
    },
  };
}

interface Snapshot {
  move?: { autoContinue: boolean };
  handoffId: string;
  db: DbClient;
  member: SourceSession;
  profile: string;
  root: string;
  version: string;
  signal: AbortSignal;
  check(): void;
  recheck(): Promise<void>;
}

export async function captureTaskSnapshot(input: Snapshot) {
  const { member, root } = input;
  assertCopyableSource(member, input.version);
  const opened = openTaskProject(member.workingDir, input.profile, false, input.check);
  const { verify } = opened;
  return withWorktreeResourceLock(opened.project, async () => {
    await input.recheck();
    verify();
    const stage = await fs.mkdtemp(path.join(root, 'sending-'));
    const guard = pinTransferEntry(stage, true);
    const current = () => { verify(); guard(); };
    try {
      const captured = await captureTaskWorkspace(opened, stage, input.handoffId);
      if (captured.repository || captured.description.git) unsupported();
      const capture = restrictedExporter({ ...input, check: verify });
      const result = await capture.exportSessionShare({
        sessionId: member.id, targetPath: path.join(stage, 'session.cshare'),
        sizeLimitBytes: Math.min(maxSession, Math.floor(memoryBudget() / 2)), migration: true, excludeMedia: true,
      }, current);
      if (result.status === 'oversize' && result.totalBytes <= maxSession)
        throw new MigrationSizeError('MIGRATION_NO_MEMORY', 2 * result.totalBytes, 2 * result.limitBytes);
      if (result.status !== 'ok' || result.fidelity !== 'db-only' || result.missingTranscripts.length ||
          result.mediaMissing || result.mediaDropped || result.orcaWorkers || result.unpackedBytes > maxSession) unsupported();
      current();
      const manifest = Buffer.from(JSON.stringify({ ...captured.description,
        ...(input.move && { move: { autoContinue: input.move.autoContinue } }), contextBytes: result.unpackedBytes }));
      if (manifest.length > 8 * 1024 ** 2) unsupported();
      readPeerWorkspace(manifest, !!input.move, input.handoffId);
      const session = await readOwned(result.filePath, maxSession, current);
      const { workspace } = captured;
      const confirm = async () => {
        await captured.confirm();
        await capture.verify();
        verify();
      };
      await confirm();
      return { manifest, session, workspace, confirm, checkAssets: verify, resources: {
        unpackedBytes: captured.description.unpackedBytes, contextBytes: result.unpackedBytes,
        manifestBytes: manifest.length, transferBytes: session.length + manifest.length + workspace.length,
        entries: captured.entries, repositoryBytes: 0,
      } };
    } finally {
      guard();
      await fs.rm(stage, { recursive: true, force: true });
    }
  }, input.signal, verify);
}
