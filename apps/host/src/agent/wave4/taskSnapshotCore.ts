import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { acpHarnessKeyFromProviderId, acpProviderIdForHarness } from '@cindy/maker-core';
import { activeOwnerScopeKey } from '../../../../desktop/src/main/appSessionState.js';
import { pinTransferEntry } from '../../../../desktop/src/main/device-link/remoteAttachmentCore.js';
import type { DbClient } from '../../../../desktop/src/main/localDb/client/DbClient.js';
import { assertTaskImageGrants } from '../../../../desktop/src/main/localDb/taskImageGrantCore.js';
import { readTaskImage, taskImageUrls } from '../../../../desktop/src/main/task-migration/taskImageCore.js';
import { createSessionShareExporter } from '../../../../desktop/src/main/session-share/sessionShareExportCore.js';
import { collectMediaUrls } from '../../../../desktop/src/main/session-share/mediaUrlRewrite.pure.js';
import type { TaskMoveBindingsBundle } from '../../../../desktop/src/main/task-migration/moveBindingsBundle.js';
import { readPeerWorkspace } from '../../../../desktop/src/main/task-migration/peerWorkspaceCore.js';
import { MigrationSizeError, memoryBudget } from '../../../../desktop/src/main/task-migration/resources.js';
import type { SourceSession } from '../../../../desktop/src/main/task-migration/sourceInspectionCore.js';
import { withWorktreeResourceLock } from '../../../../desktop/src/main/worktree/resourceLock.js';
import { hostBlobStore } from '../../media-store.js';
import { captureTaskWorkspace, openTaskProject, readOwned } from './taskWorkspaceCore.js';

const maxSession = 32 * 1024 ** 2;
function unsupported(): never { throw new Error('MIGRATION_UNSUPPORTED'); }
function changed(): never { throw new Error('MIGRATION_WORKSPACE_CHANGED'); }
function conflict(): never { throw new Error('MIGRATION_ID_CONFLICT'); }

type Reader = Pick<DbClient, 'query'>;

export function assertCopyableSource(member: SourceSession, version: string | undefined) {
  const harness = member.providerId && acpHarnessKeyFromProviderId(member.providerId);
  if (member.source !== 'desktop' || member.orcaRole || member.workspaceKind !== 'project' || member.agentKind !== 'acp' ||
      !harness || acpProviderIdForHarness(harness) !== member.providerId || !version ||
      (member.projectDir && member.projectDir !== member.workingDir)) unsupported();
}

export async function assertPortableMessages(db: Reader, sessionId: string, check: () => void) {
  check();
  const rows = await db.query<{ content: string; agentMeta: string | null }>(
    'SELECT content, agent_meta AS agentMeta FROM messages WHERE session_id = ?', [sessionId]);
  check();
  taskImageUrls(rows);
}

function restrictedExporter(input: Snapshot) {
  const { db, member, check } = input;
  const evidence = createHash('sha256');
  let urls = new Set<string>();
  const pins = new Map<string, () => void>();
  const refs: Array<{ hash: string }> = [];
  function checkImages() {
    for (const pin of pins.values()) pin();
    assertTaskImageGrants(db, member.id, refs);
  }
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
      evidence.update(JSON.stringify(row));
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
      urls = taskImageUrls(rows as Array<{ content: string; agentMeta?: string | null }>);
      const snapshot = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
      evidence.update(snapshot);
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
    resolveCindyMediaUrl: hostBlobStore.resolveSafe,
    cindyMediaBlobsRoot: hostBlobStore.getBlobsRoot, legacyMediaRoot: hostBlobStore.getBlobsRoot,
    async readMigrationImage(url) {
      if (!urls.has(url) || pins.has(url)) unsupported();
      const { data, valid, hash } = await readTaskImage(db, url, check, member.id);
      refs.push({ hash });
      pins.set(url, valid);
      return data;
    },
  });
  return {
    ...exporter,
    checkImages,
    images: () => [...pins.keys()],
    fingerprint: () => evidence.update(JSON.stringify(refs)).digest('hex'),
    async verify() {
      if (queries.length !== 2 || pins.size !== urls.size) unsupported();
      for (const query of queries) {
        check();
        await query();
        check();
      }
      await input.recheck();
      checkImages();
    },
  };
}

interface Snapshot {
  move?: { autoContinue: boolean; bindings?: TaskMoveBindingsBundle };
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
  const opened = openTaskProject(member.workingDir, input.profile, !!input.move, input.check);
  const { verify } = opened;
  return withWorktreeResourceLock(opened.project, async () => {
    await input.recheck();
    verify();
    const stage = await fs.mkdtemp(path.join(root, 'sending-'));
    const guard = pinTransferEntry(stage, true);
    const current = () => { verify(); guard(); };
    try {
      const captured = await captureTaskWorkspace(opened, stage, input.handoffId);
      if (!!captured.repository !== !!captured.description.git || (captured.repository && !input.move)) unsupported();
      const capture = restrictedExporter({ ...input, check: verify });
      const result = await capture.exportSessionShare({
        sessionId: member.id, targetPath: path.join(stage, 'session.cshare'),
        sizeLimitBytes: Math.min(maxSession, Math.floor(memoryBudget() / 2)), migration: true, excludeMedia: false,
      }, current);
      if (result.status === 'oversize' && result.totalBytes <= maxSession)
        throw new MigrationSizeError('MIGRATION_NO_MEMORY', 2 * result.totalBytes, 2 * result.limitBytes);
      if (result.status !== 'ok' || result.fidelity !== 'db-only' || result.missingTranscripts.length ||
          result.mediaMissing || result.mediaDropped || result.orcaWorkers || result.unpackedBytes > maxSession) unsupported();
      current();
      const manifest = Buffer.from(JSON.stringify({ ...captured.description,
        ...(input.move && { move: { autoContinue: input.move.autoContinue,
          ...(input.move.bindings && { bindings: input.move.bindings, sourceWorkingDir: member.workingDir }) } }),
        contextBytes: result.unpackedBytes }));
      if (manifest.length > 8 * 1024 ** 2) unsupported();
      readPeerWorkspace(manifest, !!input.move, input.handoffId, member.id);
      const session = await readOwned(result.filePath, maxSession, current);
      const { workspace, repository } = captured;
      const checkAssets = () => {
        verify();
        captured.checkRepository();
        capture.checkImages();
      };
      const confirm = async () => {
        await captured.confirm();
        await capture.verify();
        checkAssets();
      };
      await confirm();
      const repositoryBytes = repository?.length ?? 0;
      const fingerprint = createHash('sha256').update(JSON.stringify([
        activeOwnerScopeKey(), input.profile, member.id, input.version, input.move, capture.fingerprint(), captured.description.archive.files,
        captured.description.git, repository && createHash('sha256').update(repository).digest('hex'),
      ])).digest('hex');
      return { fingerprint, manifest, session, workspace, repository, confirm, checkAssets, images: capture.images(), resources: {
        unpackedBytes: captured.description.unpackedBytes, contextBytes: result.unpackedBytes,
        manifestBytes: manifest.length, transferBytes: session.length + manifest.length + workspace.length + repositoryBytes,
        entries: captured.entries, repositoryBytes,
      } };
    } finally {
      guard();
      await fs.rm(stage, { recursive: true, force: true });
    }
  }, input.signal, verify);
}

function referencedMedia(rows: Array<{ content: unknown }>) {
  return new Set(rows.flatMap(row => typeof row.content === 'string' ? collectMediaUrls(row.content).map(entry => entry.url) : []));
}

export async function checkSentImages(db: DbClient, sessionId: string, urls: readonly string[] | undefined, check: () => void) {
  check();
  const rows = await db.query<{ content: unknown }>('SELECT content FROM messages WHERE session_id = ?', [sessionId]);
  check();
  const current = referencedMedia(rows);
  if (!urls) {
    if (current.size) conflict();
    return () => undefined;
  }
  const pins: Array<() => void> = [];
  const refs: Array<{ hash: string }> = [];
  for (const url of urls) {
    if (!current.has(url) || !lstatSync(hostBlobStore.resolveSafe(url).absPath, { throwIfNoEntry: false })) conflict();
    const { valid, hash } = await readTaskImage(db, url, check, sessionId);
    pins.push(valid);
    refs.push({ hash });
  }
  const guard = () => {
    if (!urls.length) return;
    if (!db.withMemberDatabase) conflict();
    const referenced = db.withMemberDatabase(member => referencedMedia(member.prepare(
      "SELECT content FROM messages WHERE session_id = ? AND instr(content, 'cindy-media://') > 0").all(sessionId) as Array<{ content: unknown }>));
    if (urls.some(url => !referenced.has(url))) conflict();
    for (const pin of pins) pin();
    assertTaskImageGrants(db, sessionId, refs);
  };
  guard();
  check();
  return guard;
}
