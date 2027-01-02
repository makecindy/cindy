import { createHash, randomBytes } from 'node:crypto';
import { promises as fsp, lstatSync, unlinkSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import JSZip from 'jszip';
import { findClaudeSessionJsonl } from '@cindy/maker-core';

import { pinDirectory, publishPinnedSibling, replacePinnedSibling } from '../utils/pinnedDirectory.js';
import { createLogger } from '../logger.js';

import {
  XDTSHARE_ACP_MIN_READER_VERSION,
  XDTSHARE_FORMAT_VERSION,
  XDTSHARE_MIN_READER_VERSION,
  XDTSHARE_ORCA_MIN_READER_VERSION,
  type XdtshareAgentKind,
  type XdtshareFidelity,
  type XdtshareManifest,
  type XdtshareManifestEntry,
  type XdtshareOrcaManifest,
  type XdtshareOrcaWorkerManifest,
  type XdtshareTranscriptRef,
} from './xdtshareFormat.pure.js';
import { buildPlainFile, sealPayload } from './xdtshareCrypto.js';
import {
  collectMediaUrls,
  extractLoosePath,
  parseImageUrl,
  type MediaScheme,
} from './mediaUrlRewrite.pure.js';

import type { DbClient } from '../localDb/client/DbClient.js';
import type { CodexThreadStateDump } from '../maker-host/codexLocalSessionsCore.js';

export interface SessionShareExportPorts {
  activeOwnerScopeKey(): string;
  getDbClient(): Pick<DbClient, 'query' | 'queryOne'>;
  getActiveTeamByLead(id: string): Promise<{ id: string; status: string } | null>;
  collectClaudeSdkSessionIds(id: string): Promise<{ ids: string[]; activeId: string | null }>;
  dumpCodexThreadStateRows(id: string, storage?: { sqliteHome: string; rolloutPath?: string }): Promise<CodexThreadStateDump>;
  readCodexThreadStorageReadOnly(id: string): Promise<{ sqliteHome: string; rolloutPath?: string } | undefined>;
  defaultClaudeConfigDirCandidates(): string[];
  readBoundClaudeConfigDir(id: string): string | undefined;
  resolveImageUrl(url: string): { absPath: string };
  resolveVideoUrl(url: string): { absPath: string };
  resolveModelUrl(url: string): { absPath: string };
  readMigrationImage?(url: string): Promise<Buffer>;
  resolveCindyMediaUrl(url: string): { absPath: string };
  cindyMediaBlobsRoot(): string;
  legacyMediaRoot(): string;
  appVersion(): string;
}

const log = createLogger('session-share-export');

export const SHARE_EXPORT_SIZE_LIMIT_BYTES = 256 * 1024 * 1024;
const HARD_LINK_UNAVAILABLE_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP']);

export interface SessionShareExportTarget {
  targetPath: string;
  targetIdentity: BigIntStats | null;
}

export function snapshotSessionShareExportTarget(targetPath: string): SessionShareExportTarget {
  const targetIdentity = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  if (targetIdentity && !targetIdentity.isFile()) {
    throw codedError('PRECONDITION_FAILED', 'Export target is not a regular file');
  }
  return { targetPath, targetIdentity: targetIdentity ?? null };
}

export interface SessionShareExportOptions {
  sessionId: string;
  targetPath: string;
  targetIdentity?: SessionShareExportTarget['targetIdentity'];
  password?: string | null;
  excludeMedia?: boolean;
  sizeLimitBytes?: number;
  migration?: boolean;
  partialHistory?: { textOnly: ReadonlySet<string> };
  externalTranscripts?: { dir: string; minBytes: number };
  pinTarget?: boolean;
}

export interface ExternalTranscript {
  path: string;
  file: string;
  bytes: number;
  sha256: string;
}

export type SessionShareExportOutcome =
  | {
      status: 'ok';
      unpackedBytes: number;
      filePath: string;
      externalTranscripts?: ExternalTranscript[];
      fidelity: XdtshareFidelity;
      missingTranscripts: string[];
      membersWithoutTranscript?: string[];
      mediaMissing: number;
      mediaDropped: number;
      orcaWorkers: number;
    }
  | {
      status: 'oversize';
      totalBytes: number;
      mediaBytes: number;
      limitBytes: number;
      messagesBytes?: number;
      transcriptBytes?: number;
      transcriptFileBytes?: number[];
      externalTranscriptBytes?: number;
    };

export interface MediaMapEntry {
  url: string;
  scheme: MediaScheme;
  kind: 'image' | 'video' | 'model' | 'loose' | 'blob';
  zipPath: string | null;
  imageHost?: string;
  filename: string;
}

interface SessionRow {
  id: string;
  title: string;
  workingDir: string | null;
  workspaceKind: string;
  model: string;
  effort: string;
  permissionMode: string;
  providerId: string | null;
  status: string;
  sdkSessionId: string | null;
  totalTokenUsage: number;
  totalCostUsd: number;
  contextTokens: number;
  contextWindow: number;
  fastMode: number;
  planModeEnabled: number;
  agentKind: string;
  orcaRole: string | null;
  remoteHostId: string | null;
  agentDeviceId: string | null;
  textOnly?: true;
  codexHistoryHasProductPrompt: number | null;
  clearedAt: number | null;
  userSendAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface MessageRow {
  id: string;
  clientId: string;
  role: string;
  content: string;
  toolUseId: string | null;
  agentMeta: string | null;
  agentKind: string | null;
  createdAt: number;
  rewindAt: number | null;
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function portablePiSessionId(buffer: Buffer): string {
  return piSessionIdFromDigest(createHash('sha256').update(buffer).digest('hex'));
}

function piSessionIdFromDigest(sha256: string): string {
  return `pi-${sha256.slice(0, 32)}.jsonl`;
}

function rewriteAgentMetaForExport(
  agentMeta: string | null,
  portableIds: ReadonlyMap<string, string>,
): string | null {
  if (!agentMeta) return agentMeta;
  try {
    const parsed = JSON.parse(agentMeta) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const meta = parsed as Record<string, unknown>;
    if (typeof meta.sdkSessionId !== 'string') return agentMeta;
    const portable = portableIds.get(meta.sdkSessionId);
    if (portable) meta.sdkSessionId = portable;
    else delete meta.sdkSessionId;
    return JSON.stringify(meta);
  } catch {
    return null;
  }
}

function detachAgentSwitchSessionForExport(content: string): string {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return content;
    return JSON.stringify({ ...parsed, fromSdkSessionId: null });
  } catch {
    return content;
  }
}

interface TranscriptCandidate {
  sdkSessionId: string;
  zipPath: string;
  absPath: string;
  bytes: number;
  external?: boolean;
}

interface ExternalStaging {
  dir: string;
  staged: ExternalTranscript[];
  check(): void;
  undo: Array<() => void>;
}

async function stageTranscript(
  absPath: string,
  dest: string,
  external: ExternalStaging,
): Promise<{ bytes: number; sha256: string } | null> {
  const handle = await fsp.open(absPath, 'r').catch(() => null);
  if (!handle) return null;
  const hash = createHash('sha256');
  let bytes = 0;
  let failedSide: 'read' | 'write' | null = null;
  const source = handle.createReadStream();
  source.on('error', () => (failedSide ??= 'read'));
  let output;
  try {
    external.check();
    output = await fsp.open(dest, 'wx', 0o600);
  } catch (error) {
    await handle.close();
    throw error;
  }
  const stat = await output.stat({ bigint: true });
  const remove = () => removeCreatedFile(dest, stat);
  external.undo.push(remove);
  const destination = output.createWriteStream();
  destination.on('error', () => (failedSide ??= 'write'));
  try {
    await pipeline(
      source,
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          try { external.check(); } catch (error) { failedSide = 'write'; done(error as Error); return; }
          hash.update(chunk);
          bytes += chunk.length;
          done(null, chunk);
        },
      }),
      destination,
    );
  } catch (err) {
    remove();
    if (failedSide === 'read') return null;
    throw err;
  }
  if (bytes === 0) {
    remove();
    return null;
  }
  return { bytes, sha256: hash.digest('hex') };
}

interface SessionPhaseA {
  session: SessionRow;
  messages: MessageRow[];
  zipPrefix: string;
  sdkSessionIds: string[];
  activeSdkSessionId: string | null;
  candidates: TranscriptCandidate[];
  refs: XdtshareTranscriptRef[];
  codexState: CodexThreadStateDump | null;
}

interface SessionPhaseB {
  transcriptFiles: Array<{ zipPath: string; buffer: Buffer }>;
  bundleMessages: MessageRow[];
  sdkSessionIds: string[];
  activeSdkSessionId: string | null;
  refs: XdtshareTranscriptRef[];
}

interface OrcaWorkerSource {
  record: { status: string; label: string | null; role: string; focused: number };
  session: SessionRow;
  messages: MessageRow[];
}

async function readSessionPhaseB(
  a: SessionPhaseA,
  external?: ExternalStaging,
): Promise<SessionPhaseB> {
  const { session, zipPrefix } = a;
  const sdkSessionIds = [...a.sdkSessionIds];
  const refs = a.refs.map((r) => ({ ...r }));
  let activeSdkSessionId = a.activeSdkSessionId;
  let bundleMessages = a.messages;
  const transcriptFiles: Array<{ zipPath: string; buffer: Buffer }> = [];
  const piPortableIds = new Map<string, string>();
  const seenPiPortableIds = new Set<string>();
  for (const candidate of a.candidates) {
    let content: { buffer: Buffer } | { file: string; bytes: number; sha256: string } | null;
    if (candidate.external && external) {
      const file = `transcript-${external.staged.length}-${randomBytes(4).toString('hex')}.jsonl`;
      const staged = await stageTranscript(candidate.absPath, path.join(external.dir, file), external);
      content = staged && { file, ...staged };
    } else {
      const buffer = await fsp.readFile(candidate.absPath).catch(() => null);
      content = buffer && buffer.length > 0 ? { buffer } : null;
    }
    const keep = (zipPath: string) => {
      if (!content) return;
      if ('buffer' in content) transcriptFiles.push({ zipPath, buffer: content.buffer });
      else external!.staged.push({ path: zipPath, ...content });
    };
    if (content) {
      if (session.agentKind === 'pi') {
        const portableId =
          'buffer' in content
            ? portablePiSessionId(content.buffer)
            : piSessionIdFromDigest(content.sha256);
        piPortableIds.set(candidate.absPath, portableId);
        if (!seenPiPortableIds.has(portableId)) {
          seenPiPortableIds.add(portableId);
          const zipPath = `${zipPrefix}transcripts/pi/${portableId}`;
          sdkSessionIds.push(portableId);
          refs.push({ sdkSessionId: portableId, path: zipPath });
          keep(zipPath);
        } else if ('file' in content) {
          external!.undo.pop()!();
        }
      } else {
        keep(candidate.zipPath);
      }
    } else {
      if (session.agentKind !== 'pi') {
        const ref = refs.find((r) => r.path === candidate.zipPath);
        if (ref) ref.path = null;
      }
    }
  }
  if (session.agentKind === 'pi' || session.agentKind === 'acp' || session.agentDeviceId || session.textOnly) {
    activeSdkSessionId =
      session.agentKind === 'pi' && session.sdkSessionId
        ? (piPortableIds.get(session.sdkSessionId) ?? null)
        : null;
    bundleMessages = a.messages.map((message) => ({
      ...message,
      content: (session.agentDeviceId || session.textOnly || session.agentKind === 'acp') && message.role === 'agent_switch'
        ? detachAgentSwitchSessionForExport(message.content)
        : message.content,
      agentMeta: rewriteAgentMetaForExport(message.agentMeta, piPortableIds),
    }));
  }
  return { transcriptFiles, bundleMessages, sdkSessionIds, activeSdkSessionId, refs };
}

function buildSessionSnapshot(
  session: SessionRow,
  activeSdkSessionId: string | null,
): Record<string, unknown> {
  return {
    title: session.title,
    workspaceKind: session.workspaceKind,
    model: session.model,
    effort: session.effort,
    permissionMode: session.permissionMode,
    sdkSessionId:
      session.agentKind === 'pi' || session.agentKind === 'acp' || session.agentDeviceId || session.textOnly
        ? activeSdkSessionId
        : (activeSdkSessionId ?? session.sdkSessionId),
    totalTokenUsage: session.totalTokenUsage,
    totalCostUsd: session.totalCostUsd,
    contextTokens: session.contextTokens,
    contextWindow: session.contextWindow,
    fastMode: (session.fastMode ?? false),
    planModeEnabled: !!session.planModeEnabled,
    agentKind: session.agentKind,
    ...(session.agentKind === 'acp' ? { providerId: session.providerId ?? null } : {}),
    codexHistoryHasProductPrompt:
      session.codexHistoryHasProductPrompt == null ? null : !!session.codexHistoryHasProductPrompt,
    clearedAt: session.clearedAt,
    userSendAt: session.userSendAt,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

function sameEntry(name: string, original: BigIntStats) {
  const current = lstatSync(name, { bigint: true, throwIfNoEntry: false });
  return original.ino !== 0n && current?.dev === original.dev && current.ino === original.ino;
}

function removeCreatedFile(name: string, original: BigIntStats) {
  if (sameEntry(name, original)) unlinkSync(name);
}

async function writeExclusiveExport(target: string, bytes: Buffer, check: () => void) {
  const output = await fsp.open(target, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
    throw codedError('PRECONDITION_FAILED', 'Export target already exists');
  });
  let written: BigIntStats | undefined;
  const verify = () => {
    check();
    const current = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (written?.size !== BigInt(bytes.length) || current?.size !== written.size || !sameEntry(target, written)) {
      throw codedError('PRECONDITION_FAILED', 'Export file changed');
    }
  };
  try {
    check();
    await output.writeFile(bytes);
    written = await output.stat({ bigint: true });
    verify();
    await output.close();
    verify();
  } catch (error) {
    try {
      const own = await output.stat({ bigint: true }).catch(() => written);
      if (own) removeCreatedFile(target, own);
    } catch (cleanupError) {
      log.warn('session share export cleanup failed', { code: (cleanupError as NodeJS.ErrnoException).code });
    }
    await output.close().catch(() => undefined);
    throw error;
  }
}

export function createSessionShareExporter(ports: SessionShareExportPorts) {
  async function collectSessionPhaseA(
    session: SessionRow,
    messages: MessageRow[],
    zipPrefix: string,
  ): Promise<SessionPhaseA> {
    let sdkSessionIds: string[] = [];
    let activeSdkSessionId: string | null = null;
    const candidates: TranscriptCandidate[] = [];
    const refs: XdtshareTranscriptRef[] = [];
    let codexState: CodexThreadStateDump | null = null;

    if (session.agentDeviceId || session.textOnly || session.agentKind === 'acp') {
      return {
        session, messages, zipPrefix, sdkSessionIds, activeSdkSessionId, candidates, refs, codexState,
      };
    }

    const statSize = async (absPath: string): Promise<number | null> => {
      const stat = await fsp.stat(absPath, { bigint: true }).catch(() => null);
      return stat?.isFile() && stat.size > 0n ? Number(stat.size) : null;
    };

    if (session.agentKind === 'cc') {
      const collected = await ports.collectClaudeSdkSessionIds(session.id);
      sdkSessionIds = collected.ids;
      activeSdkSessionId = collected.activeId;
      if (session.clearedAt != null) {
        const allowed = new Set<string>();
        if (collected.activeId) allowed.add(collected.activeId);
        if (session.sdkSessionId) allowed.add(session.sdkSessionId);
        for (const m of messages) {
          if (!m.agentMeta) continue;
          try {
            const sid = (JSON.parse(m.agentMeta) as { sdkSessionId?: unknown }).sdkSessionId;
            if (typeof sid === 'string' && sid.trim()) allowed.add(sid.trim());
          } catch {
          }
        }
        sdkSessionIds = sdkSessionIds.filter((id) => allowed.has(id));
      }
      for (const sid of sdkSessionIds) {
        const boundDir = ports.readBoundClaudeConfigDir(sid);
        const projectsRoots = (boundDir ? [boundDir] : ports.defaultClaudeConfigDirCandidates())
          .map((dir) => path.join(dir, 'projects'));
        let jsonl: string | null = null;
        for (const projectsRoot of projectsRoots) {
          jsonl = await findClaudeSessionJsonl(sid, session.workingDir ?? undefined, projectsRoot);
          if (jsonl) break;
        }
        const bytes = jsonl ? await statSize(jsonl) : null;
        if (jsonl && bytes) {
          const zipPath = `${zipPrefix}transcripts/claude/${sid}.jsonl`;
          candidates.push({ sdkSessionId: sid, zipPath, absPath: jsonl, bytes });
          refs.push({ sdkSessionId: sid, path: zipPath });
        } else {
          refs.push({ sdkSessionId: sid, path: null });
        }
      }
    } else if (session.agentKind === 'pi') {
      const absoluteIds = new Set<string>();
      if (session.sdkSessionId && path.isAbsolute(session.sdkSessionId)) {
        absoluteIds.add(session.sdkSessionId);
      }
      for (const message of messages) {
        if (!message.agentMeta) continue;
        try {
          const sid = (JSON.parse(message.agentMeta) as { sdkSessionId?: unknown }).sdkSessionId;
          if (typeof sid === 'string' && path.isAbsolute(sid)) absoluteIds.add(sid);
        } catch {
        }
      }
      for (const absPath of absoluteIds) {
        const bytes = await statSize(absPath);
        if (bytes) {
          candidates.push({ sdkSessionId: absPath, zipPath: '', absPath, bytes });
        }
      }
    } else {
      activeSdkSessionId = session.sdkSessionId;
      sdkSessionIds = session.sdkSessionId ? [session.sdkSessionId] : [];
      if (session.sdkSessionId) {
        let lookupFailed = false;
        const storage = await ports.readCodexThreadStorageReadOnly(session.sdkSessionId).catch((err) => {
          log.warn('codex thread storage lookup failed, exporting without its history', {
            sessionId: session.id,
            error: err instanceof Error ? err.message : String(err),
          });
          lookupFailed = true;
          return undefined;
        });
        codexState = lookupFailed
          ? { threads: [], threadDynamicTools: [], threadSpawnEdges: [], rolloutPath: null }
          : await ports.dumpCodexThreadStateRows(session.sdkSessionId, storage);
        const bytes = codexState.rolloutPath ? await statSize(codexState.rolloutPath) : null;
        if (codexState.rolloutPath && bytes) {
          const zipPath = `${zipPrefix}transcripts/codex/${path.basename(codexState.rolloutPath)}`;
          candidates.push({
            sdkSessionId: session.sdkSessionId,
            zipPath,
            absPath: codexState.rolloutPath,
            bytes,
          });
          refs.push({ sdkSessionId: session.sdkSessionId, path: zipPath });
        } else {
          refs.push({ sdkSessionId: session.sdkSessionId, path: null });
        }
      }
    }

    return { session, messages, zipPrefix, sdkSessionIds, activeSdkSessionId, candidates, refs, codexState };
  }

  async function collectOrcaWorkerSources(
    leadSessionId: string,
    includeArchived = false,
    skipDeleted = false,
  ): Promise<{ teamStatus: XdtshareOrcaManifest['teamStatus']; workers: OrcaWorkerSource[] } | null> {
    const team = await ports.getActiveTeamByLead(leadSessionId);
    if (!team) return null;
    const workerRows = await ports.getDbClient().query<{
      sessionId: string;
      status: string;
      label: string | null;
      role: string;
      focused: number;
    }>(
      `SELECT session_id AS sessionId, status, label, role, focused
       FROM orca_workers WHERE team_id = ? ORDER BY created_at ASC, id ASC`,
      [team.id],
    );
    const workers: OrcaWorkerSource[] = [];
    for (const record of workerRows) {
      const workerSession = await readSessionRow(record.sessionId);
      if (!workerSession || workerSession.status === 'deleted') {
        if (skipDeleted) continue;
        throw codedError(
          'SHARE_EXPORT_FAILED',
          `orca worker session is missing or deleted: ${record.sessionId}`,
        );
      }
      if (workerSession.status === 'archived' && !includeArchived) {
        log.info('archived orca worker excluded from export', {
          workerSessionId: record.sessionId,
        });
        continue;
      }
      if (
        workerSession.agentKind !== 'cc' &&
        workerSession.agentKind !== 'codex' &&
        workerSession.agentKind !== 'pi' &&
        workerSession.agentKind !== 'acp'
      ) {
        throw codedError(
          'SHARE_EXPORT_FAILED',
          `unsupported agentKind for orca worker ${record.sessionId}: ${workerSession.agentKind}`,
        );
      }
      workers.push({
        record,
        session: workerSession,
        messages: await readMessageRows(workerSession.id, workerSession.clearedAt),
      });
    }
    return { teamStatus: team.status as XdtshareOrcaManifest['teamStatus'], workers };
  }

  async function exportSessionShare(
    opts: SessionShareExportOptions,
    assertStillValid?: () => void,
  ): Promise<SessionShareExportOutcome> {
    const ownerScope = ports.activeOwnerScopeKey();
    assertStillValid?.();
    const dir = path.dirname(path.resolve(opts.targetPath));
    const pin = assertStillValid && opts.pinTarget !== false ? pinDirectory(dir, dir) : undefined;
    const check = () => {
      assertStillValid?.();
      if (pin && !sameEntry(dir, pin.stat)) throw codedError('PRECONDITION_FAILED', 'Export directory changed');
      if (ports.activeOwnerScopeKey() !== ownerScope) throw codedError('SHARE_EXPORT_FAILED', 'account changed during export');
    };
    const undo: Array<() => void> = [];
    let externalPin: ReturnType<typeof pinDirectory> | undefined;
    let published = false;
    try {
      const externalDir = opts.migration && opts.externalTranscripts?.dir;
      const existing = externalDir && pin && lstatSync(externalDir, { bigint: true, throwIfNoEntry: false });
      const stage = async (directory: string) => {
        check();
        if (!existing) await fsp.mkdir(directory, { recursive: true });
        check();
        if (existing && !sameEntry(directory, existing)) throw codedError('PRECONDITION_FAILED', 'Transcript directory changed');
        if (!pin) return { dir: directory, staged: [], undo, check };
        externalPin = pinDirectory(directory, directory);
        const fixed = externalPin;
        return {
          dir: fixed.path, staged: [], undo,
          check() {
            check();
            if (!sameEntry(directory, fixed.stat)) throw codedError('PRECONDITION_FAILED', 'Transcript directory changed');
          },
        };
      };
      const result = await buildShare(opts, check, pin, stage);
      published = result.status === 'ok';
      return result;
    } finally {
      try {
        if (!published) for (const remove of undo.reverse()) remove();
      } finally {
        externalPin?.close();
        pin?.close();
      }
    }
  }

  async function buildShare(
    opts: SessionShareExportOptions,
    check: () => void,
    pin: ReturnType<typeof pinDirectory> | undefined,
    stage: (dir: string) => Promise<ExternalStaging>,
  ): Promise<SessionShareExportOutcome> {
    const session = await readSessionRow(opts.sessionId);
    if (!session) throw codedError('NOT_FOUND', `session not found: ${opts.sessionId}`);
    if (session.status === 'deleted') {
      throw codedError('NOT_FOUND', 'session is deleted');
    }
    if (session.remoteHostId) {
      throw codedError('PRECONDITION_FAILED', 'remote sessions cannot be exported');
    }
    if (session.orcaRole === 'worker') {
      throw codedError(
        'PRECONDITION_FAILED',
        'orca worker sessions cannot be exported directly; export the lead session',
      );
    }
    if (
      session.agentKind !== 'cc' &&
      session.agentKind !== 'codex' &&
      session.agentKind !== 'pi' &&
      session.agentKind !== 'acp'
    ) {
      throw codedError('PRECONDITION_FAILED', `unsupported agentKind: ${session.agentKind}`);
    }

    let messages = await readMessageRows(opts.sessionId, session.clearedAt);
    if (messages.length === 0 && opts.migration && session.clearedAt !== null)
      messages = await readMessageRows(opts.sessionId, null);
    if (messages.length === 0) {
      throw codedError('SHARE_EXPORT_FAILED', 'session has no messages to share');
    }

    const orcaSources =
      session.orcaRole === 'lead' ? await collectOrcaWorkerSources(session.id, opts.migration, !!opts.partialHistory) : null;
    const workerSources = orcaSources?.workers ?? [];

    if (opts.migration)
      for (const member of [session, ...workerSources.map((worker) => worker.session)])
        if (opts.partialHistory?.textOnly.has(member.id)) member.textOnly = true;
    const leadA = await collectSessionPhaseA(session, messages, '');
    const workersA: SessionPhaseA[] = [];
    for (let i = 0; i < workerSources.length; i += 1) {
      workersA.push(
        await collectSessionPhaseA(
          workerSources[i].session,
          workerSources[i].messages,
          `orca/workers/${i}/`,
        ),
      );
    }
    const allA = [leadA, ...workersA];
    const externalOption = opts.migration ? opts.externalTranscripts : undefined;
    if (externalOption) {
      for (const a of allA)
        for (const candidate of a.candidates)
          candidate.external = candidate.bytes >= externalOption.minBytes;
    }

    const mediaMap: MediaMapEntry[] = [];
    const mediaCandidates: Array<{
      entry: MediaMapEntry;
      absPath: string;
      folder: string;
      bytes: number;
    }> = [];
    let mediaDropped = 0;
    if (opts.excludeMedia && opts.migration)
      mediaDropped = new Set(
        allA.flatMap((a) =>
          a.messages.flatMap((message) => collectMediaUrls(message.content).map(({ url }) => url))),
      ).size;
    if (!opts.excludeMedia) {
      const managedMediaRoots: string[] = [];
      for (const root of [
        path.resolve(ports.legacyMediaRoot()),
        path.resolve(ports.cindyMediaBlobsRoot()),
      ]) {
        managedMediaRoots.push(await fsp.realpath(root).catch(() => root));
      }
      const isManagedMediaPath = async (p: string): Promise<boolean> => {
        const real = await fsp.realpath(p).catch(() => null);
        if (!real) return false;
        return managedMediaRoots.some((r) => real === r || real.startsWith(r + path.sep));
      };
      const statSize = async (absPath: string): Promise<number | null> => {
        const stat = await fsp.stat(absPath, { bigint: true }).catch(() => null);
        return stat?.isFile() && stat.size > 0n ? Number(stat.size) : null;
      };
      const confirmedAbsent = async (absPath: string): Promise<boolean> => {
        try {
          const stat = await fsp.stat(absPath, { bigint: true });
          return !stat.isFile() || stat.size === 0n;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          return code === 'ENOENT' || code === 'ENOTDIR';
        }
      };
      const seenUrls = new Set<string>();
      for (const a of allA) {
        for (const message of a.messages) {
          for (const { scheme, url } of collectMediaUrls(message.content)) {
            if (seenUrls.has(url)) continue;
            seenUrls.add(url);
            const resolved = resolveMediaFile(scheme, url);
            if (!resolved) continue;
            const looseBlocked =
              resolved.entry.kind === 'loose' &&
              (!resolved.absPath || !(await isManagedMediaPath(resolved.absPath)));
            const bytes = !looseBlocked && resolved.absPath ? await statSize(resolved.absPath) : null;
            if (!bytes) {
              if (resolved.absPath && !(await confirmedAbsent(resolved.absPath))) {
                mediaDropped += 1;
              }
              mediaMap.push({ ...resolved.entry, zipPath: null });
              continue;
            }
            mediaCandidates.push({
              entry: resolved.entry,
              absPath: resolved.absPath!,
              folder: resolved.folder,
              bytes,
            });
          }
        }
      }
    }

    const messagesBytes = allA.reduce(
      (sum, a) => sum + a.messages.reduce((s, m) => s + Buffer.byteLength(m.content), 0),
      0,
    );
    const transcriptBytesOf = (external: boolean) =>
      allA.reduce(
        (sum, a) =>
          sum + a.candidates.reduce((s, f) => s + (!!f.external === external ? f.bytes : 0), 0),
        0,
      );
    const transcriptBytes = transcriptBytesOf(false);
    const externalTranscriptBytes = transcriptBytesOf(true);
    const mediaBytes = mediaCandidates.reduce((sum, f) => sum + f.bytes, 0);
    const totalBytes = messagesBytes + transcriptBytes + mediaBytes;
    const limitBytes = opts.sizeLimitBytes ?? SHARE_EXPORT_SIZE_LIMIT_BYTES;
    const transcriptFileBytes = allA.flatMap((a) =>
      a.candidates.filter((f) => !f.external).map((f) => f.bytes),
    );
    const sizes = {
      mediaBytes,
      limitBytes,
      messagesBytes,
      transcriptBytes,
      transcriptFileBytes,
      externalTranscriptBytes,
    };
    if (totalBytes > limitBytes) {
      return { status: 'oversize', totalBytes, ...sizes };
    }

    const external: ExternalStaging | undefined = externalOption
      ? await stage(path.resolve(externalOption.dir))
      : undefined;
    const leadB = await readSessionPhaseB(leadA, external);
    const workersB: SessionPhaseB[] = [];
    for (const a of workersA) workersB.push(await readSessionPhaseB(a, external));
    const allB = [leadB, ...workersB];
    if (opts.migration && opts.partialHistory)
      for (const b of allB) {
        const present = new Set(b.refs.filter((ref) => ref.path !== null).map((ref) => ref.sdkSessionId));
        if (!b.activeSdkSessionId || !present.has(b.activeSdkSessionId)) continue;
        b.refs = b.refs.filter((ref) => present.has(ref.sdkSessionId));
        b.sdkSessionIds = b.sdkSessionIds.filter((id) => present.has(id));
      }

    const mediaFiles: Array<{ zipPath: string; buffer: Buffer }> = [];
    let mediaIndex = 0;
    for (const candidate of mediaCandidates) {
      const buffer = ports.readMigrationImage && opts.migration
        ? await ports.readMigrationImage(candidate.entry.url)
        : await fsp.readFile(candidate.absPath).catch(() => null);
      if (!buffer || buffer.length === 0) {
        mediaDropped += 1;
        mediaMap.push({ ...candidate.entry, zipPath: null });
        continue;
      }
      mediaIndex += 1;
      const zipPath = `media/${candidate.folder}/${mediaIndex}-${candidate.entry.filename}`;
      mediaMap.push({ ...candidate.entry, zipPath });
      mediaFiles.push({ zipPath, buffer });
    }

    const allRefs = allB.flatMap((b) => b.refs);
    const foundCount = allRefs.filter((t) => t.path !== null).length;
    let fidelity: XdtshareFidelity;
    const hasDbOnlyMember = allA.some(
      (a) => a.session.agentDeviceId || a.session.textOnly || a.session.agentKind === 'acp',
    );
    if (allRefs.length === 0 || foundCount === 0) fidelity = 'db-only';
    else if (foundCount === allRefs.length && !hasDbOnlyMember) fidelity = 'full';
    else fidelity = 'partial';

    const zip = new JSZip();
    const entries: XdtshareManifestEntry[] = [];
    const HASH_CHUNK_BYTES = 8 * 1024 * 1024;
    const addEntry = async (zipPath: string, content: Buffer | string): Promise<void> => {
      const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
      zip.file(zipPath, buf);
      const hash = createHash('sha256');
      if (buf.length <= HASH_CHUNK_BYTES) {
        hash.update(buf);
      } else {
        for (let offset = 0; offset < buf.length; offset += HASH_CHUNK_BYTES) {
          hash.update(buf.subarray(offset, offset + HASH_CHUNK_BYTES));
          await yieldToEventLoop();
        }
      }
      entries.push({ path: zipPath, bytes: buf.length, sha256: hash.digest('hex') });
    };

    const addSessionEntries = async (a: SessionPhaseA, b: SessionPhaseB): Promise<void> => {
      await addEntry(
        `${a.zipPrefix}session.json`,
        JSON.stringify(
          {
            ...buildSessionSnapshot(a.session, b.activeSdkSessionId),
            ...(opts.migration ? { migrationSourceId: a.session.id, status: a.session.status } : {}),
          },
          null,
          2,
        ),
      );
      await addEntry(
        `${a.zipPrefix}messages.jsonl`,
        b.bundleMessages.map((m) => JSON.stringify(m)).join('\n'),
      );
      for (const f of b.transcriptFiles) await addEntry(f.zipPath, f.buffer);
      if (a.codexState) {
        await addEntry(
          `${a.zipPrefix}codex-state/thread.json`,
          JSON.stringify(
            {
              threads: a.codexState.threads,
              threadDynamicTools: a.codexState.threadDynamicTools,
              threadSpawnEdges: a.codexState.threadSpawnEdges,
            },
            null,
            2,
          ),
        );
      }
    };

    await addSessionEntries(leadA, leadB);
    for (let i = 0; i < workersA.length; i += 1) await addSessionEntries(workersA[i], workersB[i]);
    for (const f of mediaFiles) await addEntry(f.zipPath, f.buffer);
    await addEntry('media-map.json', JSON.stringify({ entries: mediaMap }, null, 2));

    const orcaSection: XdtshareOrcaManifest | undefined = orcaSources
      ? {
          teamStatus: orcaSources.teamStatus,
          workers: workerSources.map((w, i): XdtshareOrcaWorkerManifest => ({
            index: i,
            agentKind: w.session.agentKind as XdtshareAgentKind,
            ...(w.session.agentKind === 'acp' ? { providerId: w.session.providerId ?? null } : {}),
            title: w.session.title,
            role: w.record.role,
            label: w.record.label,
            status: w.record.status as XdtshareOrcaWorkerManifest['status'],
            focused: !!w.record.focused,
            sdkSessionIds: workersB[i].sdkSessionIds,
            activeSdkSessionId: workersB[i].activeSdkSessionId,
            counts: { messages: workersB[i].bundleMessages.length },
            transcripts: workersB[i].refs,
          })),
        }
      : undefined;

    const hasAcpMember =
      session.agentKind === 'acp' || workerSources.some((w) => w.session.agentKind === 'acp');
    const bundleVersion = hasAcpMember
      ? XDTSHARE_ACP_MIN_READER_VERSION
      : orcaSection
        ? XDTSHARE_ORCA_MIN_READER_VERSION
        : XDTSHARE_MIN_READER_VERSION;

    const manifest: XdtshareManifest = {
      formatVersion: hasAcpMember ? XDTSHARE_FORMAT_VERSION : bundleVersion,
      minReaderVersion: bundleVersion,
      appVersion: safeAppVersion(),
      platform: process.platform,
      exportedAt: new Date().toISOString(),
      agentKind: session.agentKind as XdtshareAgentKind,
      ...(session.agentKind === 'acp' ? { providerId: session.providerId ?? null } : {}),
      title: session.title,
      workspaceKind: session.workspaceKind === 'dialogue' ? 'dialogue' : 'project',
      originalWorkingDir: session.workingDir,
      sdkSessionIds: leadB.sdkSessionIds,
      activeSdkSessionId: leadB.activeSdkSessionId,
      exportFidelity: fidelity,
      counts: { messages: leadB.bundleMessages.length, media: mediaFiles.length },
      entries,
      transcripts: leadB.refs,
      ...(orcaSection ? { orca: orcaSection } : {}),
    };
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));

    const unpackedBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0) +
      Buffer.byteLength(JSON.stringify(manifest, null, 2));
    if (opts.sizeLimitBytes !== undefined && unpackedBytes > limitBytes)
      return { status: 'oversize', totalBytes: unpackedBytes, ...sizes };

    const zipBytes = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });
    const fileBytes = opts.password
      ? await sealPayload(zipBytes, opts.password)
      : buildPlainFile(zipBytes);

    check();
    external?.check();
    const target = pin ? path.join(pin.path, path.basename(opts.targetPath)) : opts.targetPath;
    const tmpPath = `${target}.${randomBytes(8).toString('hex')}.tmp`;
    const output = await fsp.open(tmpPath, 'wx', 0o600);
    let staged: BigIntStats | undefined;
    let kept = false;
    try {
      try {
        staged = await output.stat({ bigint: true });
        check();
        await output.writeFile(fileBytes);
      } finally {
        staged = await output.stat({ bigint: true }).catch(() => staged);
        try { kept = !!staged && sameEntry(tmpPath, staged); } catch { kept = false; }
        if (!kept) await output.truncate(0).catch(() => undefined);
        await output.close();
      }
      external?.check();
      check();
      if (!kept || !staged || !sameEntry(tmpPath, staged)) throw codedError('PRECONDITION_FAILED', 'Export file changed');
      if (opts.targetIdentity === null) {
        try {
          await publishPinnedSibling(tmpPath, target, staged.ino);
        } catch (error) {
          const { code } = error as NodeJS.ErrnoException;
          if (code === 'EEXIST') throw codedError('PRECONDITION_FAILED', 'Export target already exists');
          if (process.platform === 'win32' || !HARD_LINK_UNAVAILABLE_CODES.has(code ?? '')) throw error;
          external?.check();
          check();
          if (!sameEntry(tmpPath, staged)) throw codedError('PRECONDITION_FAILED', 'Export file changed');
          removeCreatedFile(tmpPath, staged);
          staged = undefined;
          await writeExclusiveExport(target, fileBytes, () => {
            external?.check();
            check();
          });
        }
      } else {
        if (opts.targetIdentity) {
          const before = opts.targetIdentity;
          const current = lstatSync(target, { bigint: true, throwIfNoEntry: false });
          if (!current?.isFile() || current.ino === 0n || current.dev !== before.dev || current.ino !== before.ino ||
            current.size !== before.size || current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs) {
            throw codedError('PRECONDITION_FAILED', 'Export target changed');
          }
        }
        if (pin || opts.targetIdentity) await replacePinnedSibling(tmpPath, target, staged.ino, true);
        else await fsp.rename(tmpPath, target);
      }
    } finally {
      if (staged) removeCreatedFile(tmpPath, staged);
    }

    const missingTranscripts = allRefs.filter((t) => t.path === null).map((t) => t.sdkSessionId);
    const membersWithoutTranscript = allB
      .map((b, index) => ({ session: allA[index].session, refs: b.refs }))
      .filter(({ session: member, refs }) =>
        member.agentKind !== 'acp' && !member.agentDeviceId && !member.textOnly &&
        (!refs.length || refs.some((ref) => ref.path === null)))
      .map(({ session: member }) => member.id);
    const mediaMissing = mediaMap.filter((m) => m.zipPath === null).length;
    log.info('session share exported', {
      sessionId: opts.sessionId,
      agentKind: session.agentKind,
      fidelity,
      messages: messages.length,
      orcaWorkers: workerSources.length,
      transcripts: allB.reduce((sum, b) => sum + b.transcriptFiles.length, 0),
      externalTranscripts: external?.staged.length ?? 0,
      externalTranscriptBytes: external?.staged.reduce((sum, t) => sum + t.bytes, 0) ?? 0,
      missingTranscripts: missingTranscripts.length,
      media: mediaFiles.length,
      mediaMissing,
      mediaDropped,
      encrypted: !!opts.password,
      fileBytes: fileBytes.length,
    });
    return {
      status: 'ok',
      unpackedBytes,
      filePath: opts.targetPath,
      ...(external ? { externalTranscripts: external.staged } : {}),
      fidelity,
      missingTranscripts,
      ...(opts.migration ? { membersWithoutTranscript } : {}),
      mediaMissing,
      mediaDropped,
      orcaWorkers: workerSources.length,
    };
  }

  function resolveMediaFile(
    scheme: MediaScheme,
    url: string,
  ): { entry: MediaMapEntry; absPath: string | null; folder: string } | null {
    try {
      switch (scheme) {
        case 'xdt-image': {
          const parsed = parseImageUrl(url);
          if (!parsed) return null;
          const { absPath } = ports.resolveImageUrl(url);
          return {
            entry: {
              url,
              scheme,
              kind: 'image',
              zipPath: null,
              imageHost: parsed.host,
              filename: parsed.filename,
            },
            absPath,
            folder: 'images',
          };
        }
        case 'xdt-video': {
          const { absPath } = ports.resolveVideoUrl(url);
          return {
            entry: { url, scheme, kind: 'video', zipPath: null, filename: path.basename(absPath) },
            absPath,
            folder: 'videos',
          };
        }
        case 'xdt-model': {
          const { absPath } = ports.resolveModelUrl(url);
          return {
            entry: { url, scheme, kind: 'model', zipPath: null, filename: path.basename(absPath) },
            absPath,
            folder: 'models',
          };
        }
        case 'xdt-file':
        case 'xdt-audio': {
          const absPath = extractLoosePath(url);
          if (!absPath) return null;
          return {
            entry: { url, scheme, kind: 'loose', zipPath: null, filename: path.basename(absPath) },
            absPath,
            folder: 'loose',
          };
        }
        case 'cindy-media': {
          const { absPath } = ports.resolveCindyMediaUrl(url);
          return {
            entry: { url, scheme, kind: 'blob', zipPath: null, filename: path.basename(absPath) },
            absPath,
            folder: 'blobs',
          };
        }
        default:
          return null;
      }
    } catch {
      return null;
    }
  }

  async function readSessionRow(sessionId: string): Promise<SessionRow | null> {
    return (
      (await ports.getDbClient().queryOne<SessionRow>(
        `SELECT
          id, title,
          working_dir AS workingDir,
          workspace_kind AS workspaceKind,
          model, effort,
          permission_mode AS permissionMode,
          provider_id AS providerId,
          status,
          sdk_session_id AS sdkSessionId,
          total_token_usage AS totalTokenUsage,
          total_cost_usd AS totalCostUsd,
          context_tokens AS contextTokens,
          context_window AS contextWindow,
          fast_mode AS fastMode,
          plan_mode_enabled AS planModeEnabled,
          agent_kind AS agentKind,
          orca_role AS orcaRole,
          remote_host_id AS remoteHostId,
          agent_device_id AS agentDeviceId,
          codex_history_has_product_prompt AS codexHistoryHasProductPrompt,
          cleared_at AS clearedAt,
          user_send_at AS userSendAt,
          created_at AS createdAt,
          updated_at AS updatedAt
        FROM sessions WHERE id = ? LIMIT 1`,
        [sessionId],
      )) ?? null
    );
  }

  async function readMessageRows(sessionId: string, clearedAt: number | null): Promise<MessageRow[]> {
    const clearCond = clearedAt != null ? 'AND created_at > ?' : '';
    const params = clearedAt != null ? [sessionId, clearedAt] : [sessionId];
    return ports.getDbClient().query<MessageRow>(
      `SELECT
        id,
        client_id AS clientId,
        role, content,
        tool_use_id AS toolUseId,
        agent_meta AS agentMeta,
        agent_kind AS agentKind,
        created_at AS createdAt,
        rewind_at AS rewindAt
      FROM messages WHERE session_id = ? ${clearCond}
      ORDER BY created_at ASC, rowid ASC`,
      params,
    );
  }

  function safeAppVersion(): string {
    try {
      return ports.appVersion();
    } catch {
      return '0.0.0';
    }
  }

  return {
    exportSessionShare,
  };
}
