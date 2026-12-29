import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { migrationNativeContext } from '../session-share/migrationNativeContext.js';
import { TranscriptLines } from '../session-share/migrationTranscriptWriter.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import type { createSessionShareExporter } from '../session-share/sessionShareExportCore.js';
import type {
  CommitShareImportRuntimeScope,
  createSessionShareImporter,
} from '../session-share/sessionShareImportCore.js';

export interface ProjectSessionPorts {
  transcriptFile(side: 'source' | 'target', agent: string, sdk: string): Promise<string>;
  sourceDb: Pick<DbClient, 'query'>;
  exportSessionShare: ReturnType<typeof createSessionShareExporter>['exportSessionShare'];
  importer: Pick<
    ReturnType<typeof createSessionShareImporter>,
    'inspectShareFile' | 'cancelShareDraft' | 'commitShareImport'
  >;
  scope: Omit<CommitShareImportRuntimeScope, 'migration'>;
}

interface Session {
  id: string;
  title: string;
  agent: string;
  sdk: string | null;
  status: string;
  model: string;
  provider: string | null;
  effort: string;
  updated: number;
  restricted: number;
}

function list(db: ProjectSessionPorts['sourceDb'], root: string, id?: string) {
  return db.query<Session>(
    `SELECT id, title, agent_kind AS agent, sdk_session_id AS sdk, status, model, provider_id AS provider,
      effort, updated_at AS updated, (source NOT IN ('desktop','shared') OR remote_host_id IS NOT NULL OR agent_device_id IS NOT NULL
        OR orca_role IS NOT NULL OR worktree_path IS NOT NULL OR EXISTS
          (SELECT 1 FROM bot_session_links b WHERE b.session_id = sessions.id)) AS restricted
      FROM sessions WHERE workspace_kind = 'project' AND working_dir = ? AND status <> 'deleted'
      ${id ? 'AND id = ?' : ''} ORDER BY id`,
    id ? [root, id] : [root],
  );
}

export function version(file: string) {
  const st = lstatSync(file, { bigint: true });
  if (!st.isFile() || !path.isAbsolute(file) || !st.size || st.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('MIGRATION_INVALID_TRANSCRIPT');
  }
  return { stamp: [st.dev, st.ino, st.size, st.ctimeNs].join(':'), bytes: Number(st.size) };
}

export async function piProof(file: string, limit?: number) {
  const { stamp } = version(file);
  const hash = createHash('sha256');
  let bytes = 0;
  await pipeline(createReadStream(file), new TranscriptLines({ agent: 'pi', cwd: '' }), async (parts) => {
    for await (const part of parts) {
      if (limit === undefined || bytes < limit)
        hash.update(limit === undefined ? part : part.subarray(0, limit - bytes));
      bytes += part.length;
    }
  });
  if (version(file).stamp !== stamp) throw new Error('MIGRATION_SESSION_CHANGED');
  return { digest: hash.digest('hex'), bytes, stamp };
}

async function evidence(
  ports: ProjectSessionPorts,
  side: 'source' | 'target',
  row: Session,
  prefix?: { messages: number; bytes: number },
) {
  const db = side === 'source' ? ports.sourceDb : ports.scope.dbClient;
  const rows = await db.query<{ agent_meta: string | null }>(
    `SELECT client_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at
     FROM messages WHERE session_id = ? AND created_at > COALESCE(
       (SELECT cleared_at FROM sessions WHERE id = ?), -1) ORDER BY created_at, rowid`,
    [row.id, row.id],
  );
  if (!row.sdk) throw new Error('MIGRATION_INVALID_TRANSCRIPT');
  const digest = createHash('sha256').update(JSON.stringify([row.agent, row.title, row.status]));
  const context = migrationNativeContext('comparison', [row.sdk], new Map([[row.sdk, 'active']]));
  for (const message of rows.slice(0, prefix?.messages)) {
    message.agent_meta = context.metadata(message.agent_meta);
    digest.update(JSON.stringify(message));
  }
  const file = await ports.transcriptFile(side, row.agent, row.sdk);
  const { stamp } = version(file);
  const { bytes } = version(file);
  const hash = createHash('sha256');
  if (row.agent === 'pi') {
    const proof = await piProof(file, prefix?.bytes);
    return {
      messages: rows.length,
      digest: digest.digest('hex'),
      transcript: proof.digest,
      bytes: proof.bytes,
      stamp,
      file,
    };
  } else {
    await pipeline(
      createReadStream(file),
      new TranscriptLines({
        context,
        agent: row.agent === 'cc' ? 'cc' : 'codex',
      }),
      hash,
    );
  }
  if (stamp !== version(file).stamp) throw new Error('MIGRATION_SESSION_CHANGED');
  return {
    messages: rows.length,
    digest: digest.digest('hex'),
    transcript: hash.digest('hex'),
    bytes,
    stamp,
    file,
  };
}

export function destinationId(id: string) {
  const hash = createHash('sha256')
    .update('cindy-project-copy-v1:' + id)
    .digest('hex');
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '8' + hash.slice(13, 16),
    'a' + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join('-');
}

export async function restoreProjectSessions(
  from: string,
  to: string,
  scratch: string,
  ports: ProjectSessionPorts,
  check: () => void,
) {
  const { sourceDb, importer, scope } = ports;
  const targetDb = scope.dbClient;
  const original = await list(sourceDb, from);
  const existing = await list(targetDb, to);
  const result = {
    added: [] as string[],
    identical: [] as string[],
    conflicts: [] as string[],
    unsupported: [] as string[],
    incomplete: [] as string[],
    targetOnly: [] as string[],
    extended: [] as string[],
    verifiedMessages: 0,
    sourceChanged: false,
  };
  const claimed = new Set<string>();
  for (const session of original) {
    check();
    try {
      if (
        session.restricted !== 0 ||
        !['active', 'archived'].includes(session.status) ||
        !['pi', 'cc', 'codex'].includes(session.agent)
      ) {
        result.unsupported.push(session.id);
        continue;
      }
      if (!session.sdk) {
        result.incomplete.push(session.id);
        continue;
      }
      const id = destinationId(session.id);
      const expected = await evidence(ports, 'source', session);
      const same = async (candidate: Session) => {
        if (candidate.restricted !== 0 || !candidate.sdk || candidate.agent !== session.agent) return false;
        const actual = await evidence(ports, 'target', candidate);
        return actual.digest === expected.digest && actual.transcript === expected.transcript;
      };
      let previous = existing.find((item) => item.id === id || item.id === session.id);
      if (!previous) {
        for (const candidate of existing) {
          if (candidate.title !== session.title || claimed.has(candidate.id) || candidate.restricted)
            continue;
          if (await same(candidate)) {
            previous = candidate;
            break;
          }
        }
      }
      let projectTail: { sdk: string; count: number } | undefined;
      let beforeCommit = check;
      if (previous) {
        const available = !claimed.has(previous.id);
        claimed.add(previous.id);
        if (available && (await same(previous))) {
          result.identical.push(session.id);
          result.verifiedMessages += expected.messages;
          continue;
        }
        if (
          available &&
          previous.id === id &&
          previous.sdk &&
          previous.agent === 'pi' &&
          !previous.restricted &&
          session.agent === 'pi' &&
          session.sdk
        ) {
          const old = await evidence(ports, 'target', previous);
          if (old.messages && old.messages < expected.messages && old.bytes < expected.bytes) {
            const prefix = await evidence(ports, 'source', session, old);
            if (prefix.digest === old.digest && prefix.transcript === old.transcript) {
              const sdk = previous.sdk;
              projectTail = { sdk, count: old.messages };
              beforeCommit = () => {
                check();
                if (
                  version(old.file).stamp !== old.stamp ||
                  version(expected.file).stamp !== expected.stamp
                ) {
                  throw new Error('MIGRATION_SESSION_CHANGED');
                }
              };
            }
          }
        }
        if (!projectTail) {
          result.conflicts.push(session.id);
          continue;
        }
      }
      if (!projectTail && (await targetDb.queryOne('SELECT id FROM sessions WHERE id = ?', [id]))) {
        result.conflicts.push(session.id);
        continue;
      }
      if (!expected.messages) {
        result.incomplete.push(session.id);
        continue;
      }
      const targetPath = path.join(scratch, randomUUID() + '.cshare');
      const exported = await ports.exportSessionShare(
        { sessionId: session.id, targetPath, migration: true },
        check,
      );
      if (
        exported.status !== 'ok' ||
        exported.fidelity !== 'full' ||
        exported.mediaDropped ||
        exported.mediaMissing ||
        exported.missingTranscripts.length ||
        exported.orcaWorkers
      ) {
        result.incomplete.push(session.id);
        continue;
      }
      check();
      const draft = await importer.inspectShareFile(targetPath);
      try {
        if (
          draft.encrypted ||
          draft.preview.originalWorkingDir !== from ||
          draft.preview.agentKind !== session.agent ||
          draft.preview.messageCount !== expected.messages ||
          draft.preview.workspaceKind !== 'project'
        ) {
          throw new Error('MIGRATION_SESSION_CHANGED');
        }
        check();
        const receipt = await importer.commitShareImport(
          {
            draftId: draft.draftId,
            workingDir: to,
            overwrite: false,
            draftPrefs: {
              model: session.model,
              providerId: session.provider,
              effort: session.effort,
              permissionMode: 'ask',
            },
          },
          {
            ...scope,
            assertStillValid: check,
            migration: {
              sessionId: id,
              workingDir: to,
              preserveProjectStatus: true,
              beforeCommit,
              projectTail,
            },
          },
        );
        check();
        const [saved] = await list(targetDb, to, id);
        if (!saved || receipt.sessionId !== id || receipt.fidelity !== 'full' || !(await same(saved))) {
          result.incomplete.push(session.id);
          continue;
        }
        (projectTail ? result.extended : result.added).push(session.id);
        result.verifiedMessages += expected.messages;
      } catch (error) {
        if ((error as { code?: string }).code !== 'SHARE_CONFLICT') throw error;
        result.conflicts.push(session.id);
      } finally {
        importer.cancelShareDraft(draft.draftId);
      }
    } catch (error) {
      check();
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' &&
        !(error instanceof Error && error.message === 'MIGRATION_INVALID_TRANSCRIPT')
      )
        throw error;
      result.incomplete.push(session.id);
    }
  }
  result.targetOnly = existing.filter((item) => !claimed.has(item.id)).map((item) => item.id);
  result.sourceChanged = JSON.stringify(original) !== JSON.stringify(await list(sourceDb, from));
  return result;
}
