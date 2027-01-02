import { stageTaskImages, taskImageMessages, type TaskImageProof } from '../task-migration/taskImageCore.js';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fsp, lstatSync, unlinkSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { buffer as collectBuffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';

import JSZip from 'jszip';
import { migrationNativeContext } from './migrationNativeContext';
import { TranscriptLines, type TranscriptRewrite, writeMigratedTranscript } from './migrationTranscriptWriter';
import {
  acpHarnessKeyFromProviderId,
  acpProviderIdForHarness,
  isClaudeProjectKeyExact,
  sanitizeClaudeProjectKey,
} from '@cindy/maker-core';

import type { ShareDraftAuthorityPorts } from './shareDraftAuthorityCore.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport.js';
import type {
  SessionImportShareMessageRow,
  SessionImportShareSessionRow,
} from '../localDb/client/tx/types.js';
import { createLogger } from '../logger.js';
import type { MediaRefCompensationScope } from '../cindy-media/refCompensationJournal.js';
import { withSessionRouteLocks } from '../localDb/sessionRouteLock.js';
import { buildHandoff, type HandoffSourceMessage } from '../maker-ipc/agentHandoff.js';

import { openPayload } from './xdtshareCrypto.js';
import {
  XdtshareError,
  validateManifest,
  type XdtshareAgentKind,
  type XdtshareFidelity,
  type XdtshareManifest,
  type XdtshareOrcaWorkerManifest,
} from './xdtshareFormat.pure.js';
import { buildLooseUrl, collectMediaUrls, parseImageUrl, rewriteMediaUrls } from './mediaUrlRewrite.pure.js';
import type { MediaMapEntry } from './sessionShareExportCore.js';

import type { LedgerDb, removeSessionRefs, removeSessionRefsIfDeleted } from '../cindy-media/ledger.js';
import type { createMediaIngest, IngestRef } from '../cindy-media/ingestCore.js';
import type { ImportSharedCodexThreadParams, ImportSharedCodexThreadResult } from '../maker-host/codexLocalSessionsCore.js';
import { UNTRUSTED_REPOSITORY_HINT } from '../worktree/errorClassifier.js';
import type { createWorktree, detectCwd, removeWorktreeForSession, suggestName } from '../worktree/WorktreeManager.js';

export interface SessionShareImportPorts {
  ensureDialogueWorkspaceDir(id: string, now: number): string;
  resolveNewTaskDefaultModelRoute(kind: 'claude-code' | 'codex' | 'pi'): Promise<ImportFallbackRoute>;
  importSharedCodexThread(params: ImportSharedCodexThreadParams): Promise<ImportSharedCodexThreadResult>;
  removeSharedCodexThread(id: string, written: ImportSharedCodexThreadResult): Promise<void>;
  defaultClaudeConfigDirCandidates(): string[];
  createWorktree: typeof createWorktree;
  detectCwd: typeof detectCwd;
  removeWorktreeForSession: typeof removeWorktreeForSession;
  suggestWorktreeName: typeof suggestName;
  getCacheRoot(): string;
  getSessionDir(id: string): string;
  removeSessionImages(id: string): Promise<void>;
  resolveImageUrl(url: string): { absPath: string };
  resolveVideoUrl(url: string): { absPath: string };
  resolveModelUrl(url: string): { absPath: string };
  parseBlobUrl(url: string): { hash: string; ext: string } | null;
  mimeForExt(ext: string): string | null;
  resolveBlobHashRef(hash: string, ext: string): { absPath: string };
  ingestMedia: ReturnType<typeof createMediaIngest>['ingestMedia'];
  removeSessionMediaRefs: typeof removeSessionRefs;
  removeSessionRefsIfDeleted: typeof removeSessionRefsIfDeleted;
  recordPrRefsForImportedMessages(id: string, request?: { dbClient: DbClient; preSend(): void }): Promise<void>;
  closeSharedTaskForTask(id: string, db: DbClient, check?: () => void): Promise<unknown>;
  piSessionsRoot(): string;
  sharedMediaRoot(): string;
}

const log = createLogger('session-share-import');

const DRAFT_TTL_MS = 10 * 60 * 1000;
const MAX_TRANSCRIPT_ALLOCATION_ATTEMPTS = 8;

export const SHARE_FILE_READ_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;

interface ShareDraft {
  filePath: string;
  lockedBytes: Buffer | null;
  zip: JSZip | null;
  manifest: XdtshareManifest | null;
  encrypted: boolean;
  submission?:
    | { phase: 'in-flight' }
    | {
        phase: 'unknown';
        expiresAt: number;
        reconcile?: {
          dbClient: DbClient;
          intent: ShareChoices;
          receipt: CommitShareImportInternalResult;
          sessionIds: string[];
        };
      };
  createdAt: number;
}

export interface SharePreview {
  title: string;
  agentKind: XdtshareAgentKind;
  providerId?: string | null;
  workspaceKind: 'project' | 'dialogue';
  originalWorkingDir: string | null;
  exportedAt: string;
  appVersion: string;
  fidelity: XdtshareFidelity;
  messageCount: number;
  mediaCount: number;
  orcaWorkerCount: number;
  hasAcpWorker?: boolean;
  acpWorkerProviderIds?: Array<string | null>;
}

export type InspectResult =
  | { draftId: string; encrypted: true }
  | { draftId: string; encrypted: false; preview: SharePreview };

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function toPreview(manifest: XdtshareManifest): SharePreview {
  const acpWorkers = manifest.orca?.workers.filter((w) => w.agentKind === 'acp') ?? [];
  const hasAcpWorker = acpWorkers.length > 0;
  return {
    title: manifest.title,
    agentKind: manifest.agentKind,
    ...(manifest.agentKind === 'acp' ? { providerId: manifest.providerId ?? null } : {}),
    workspaceKind: manifest.workspaceKind,
    originalWorkingDir: manifest.originalWorkingDir,
    exportedAt: manifest.exportedAt,
    appVersion: manifest.appVersion,
    fidelity: manifest.exportFidelity,
    messageCount: manifest.counts.messages,
    mediaCount: manifest.counts.media,
    orcaWorkerCount: manifest.orca?.workers.length ?? 0,
    ...(hasAcpWorker
      ? {
          hasAcpWorker: true,
          acpWorkerProviderIds: acpWorkers.map((w) => w.providerId ?? null),
        }
      : {}),
  };
}

async function loadZipAndManifest(
  zipBytes: Buffer,
  resourceBudgetBytes?: number,
): Promise<{ zip: JSZip; manifest: XdtshareManifest }> {
  const zip = await JSZip.loadAsync(zipBytes).catch(() => {
    throw new XdtshareError('SHARE_FILE_INVALID', 'payload is not a readable zip');
  });
  if (resourceBudgetBytes !== undefined) {
    let inflated = 0;
    for (const entry of Object.values(zip.files)) {
      if (entry.dir) continue;
      const size = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
      if (!Number.isSafeInteger(size) || size! < 0) throw codedError('SHARE_FILE_INVALID', 'invalid zip size');
      inflated += size!;
      if (!Number.isSafeInteger(inflated) || inflated > resourceBudgetBytes)
        throw codedError('SHARE_FILE_INVALID', 'MIGRATION_NO_MEMORY');
    }
  }
  const manifestFile = zip.file('manifest.json');
  if (!manifestFile) throw new XdtshareError('SHARE_FILE_INVALID', 'manifest.json missing');
  let parsed: unknown;
  try {
    parsed = JSON.parse(await manifestFile.async('string'));
  } catch {
    throw new XdtshareError('SHARE_FILE_INVALID', 'manifest.json is not valid JSON');
  }
  return { zip, manifest: validateManifest(parsed) };
}

export interface ShareImportDraftPrefs {
  model?: string;
  effort?: string;
  permissionMode?: string;
  planMode?: boolean;
  fastMode?: boolean | 'ultrafast';
  providerId?: string | null;
  agentDeviceId?: string;
  handoffOnly?: true;
  agentKind?: Exclude<XdtshareAgentKind, 'acp'>;
}

export interface CommitShareImportOptions {
  draftId: string;
  workingDir?: string | null;
  draftPrefs?: ShareImportDraftPrefs | null;
  useWorktree?: boolean;
  projectsRootOverride?: string;
  sharedMediaRootOverride?: string;
  piSessionsRootOverride?: string;
  overwrite?: boolean;
}

export interface CommitShareImportRuntimeScope {
  dbClient: DbClient;
  onSubmitting?: (submission: CommitShareImportSubmission) => void;
  migration?: {
    sessionId: string;
    workingDir: string;
    worktreePath?: string;
    workers?: Array<{ sourceSessionId: string; sessionId: string; workingDir: string }>;
    agentPrefs?: Partial<Record<XdtshareAgentKind, ShareImportDraftPrefs>>;
    memberPrefs?: ReadonlyMap<string, ShareImportDraftPrefs>;
    availableAcpProviders?: ReadonlySet<string>;
    arrivalNote?: string;
    beforeCommit?: () => void;
    peerCopy?: {
      dividerId?: string;
      sourceSessionId: string;
      stageImage?: Parameters<typeof stageTaskImages>[4];
      prepare(messageId: string, provider: string, images?: Omit<TaskImageProof, 'database'>): void;
    };
    externalTranscripts?: ReadonlyMap<string, string>;
  };
  assertStillValid(): void;
  assertDelivery?(): void;
  refCompensationScope: MediaRefCompensationScope;
  requestWorktreeRecycle?: (sessionId: string) => Promise<void>;
}

export interface CommitShareImportResult {
  sessionId: string;
  fidelity: XdtshareFidelity;
  notes: string[];
  orcaWorkers: number;
}

export interface CommitShareImportInternalResult extends CommitShareImportResult {
  replacedSessions: Array<{ id: string; status: 'active' | 'archived' }>;
}

export interface CommitShareImportSubmission {
  receipt: CommitShareImportInternalResult;
  sessionIds: string[];
}

function toPublicShareImportResult(receipt: CommitShareImportResult): CommitShareImportResult {
  return {
    sessionId: receipt.sessionId,
    fidelity: receipt.fidelity,
    notes: [...receipt.notes],
    orcaWorkers: receipt.orcaWorkers,
  };
}

type ShareChoices = Pick<CommitShareImportOptions, 'workingDir' | 'draftPrefs' | 'overwrite' | 'useWorktree'>;

type ShareSubmit = (
  options: CommitShareImportOptions,
  guard: () => void,
  submitting: (
    submission: CommitShareImportSubmission,
    finalize?: (check: () => void) => Promise<void>,
  ) => void,
) => Promise<CommitShareImportResult>;

function shareChoicesFromOptions(opts: CommitShareImportOptions): ShareChoices {
  return structuredClone({
    workingDir: opts.workingDir ?? null,
    draftPrefs: opts.draftPrefs ?? null,
    overwrite: opts.overwrite === true,
    useWorktree: opts.useWorktree === true,
  });
}

interface BundleMessageRow {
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

type BundledTranscript = { sdkSessionId: string; path: string };

interface WorkerImportPlan {
  manifest: XdtshareOrcaWorkerManifest;
  prefix: string;
  newId: string;
  snapshot: Record<string, unknown>;
  messages: BundleMessageRow[];
  bundledTranscripts?: BundledTranscript[];
  workingDir?: string;
}

async function readJsonEntry(zip: JSZip, entryPath: string): Promise<Record<string, unknown>> {
  const file = zip.file(entryPath);
  if (!file) throw codedError('SHARE_FILE_INVALID', `${entryPath} missing`);
  try {
    const parsed = JSON.parse(await file.async('string')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('not object');
    return parsed as Record<string, unknown>;
  } catch {
    throw codedError('SHARE_FILE_INVALID', `${entryPath} is not valid JSON`);
  }
}

async function readMessagesJsonl(zip: JSZip, entryPath: string): Promise<BundleMessageRow[]> {
  const file = zip.file(entryPath);
  if (!file) throw codedError('SHARE_FILE_INVALID', `${entryPath} missing`);
  const text = await file.async('string');
  const rows: BundleMessageRow[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw codedError('SHARE_FILE_INVALID', 'messages.jsonl contains invalid JSON line');
    }
    const m = raw as Record<string, unknown>;
    if (
      typeof m.clientId !== 'string' ||
      typeof m.role !== 'string' ||
      typeof m.content !== 'string' ||
      typeof m.createdAt !== 'number'
    ) {
      throw codedError('SHARE_FILE_INVALID', 'messages.jsonl row missing required fields');
    }
    rows.push({
      id: typeof m.id === 'string' ? m.id : '',
      clientId: m.clientId,
      role: m.role,
      content: m.content,
      toolUseId: typeof m.toolUseId === 'string' ? m.toolUseId : null,
      agentMeta: stripImportedAuthorization(m.agentMeta),
      agentKind: typeof m.agentKind === 'string' ? m.agentKind : null,
      createdAt: m.createdAt,
      rewindAt: typeof m.rewindAt === 'number' ? m.rewindAt : null,
    });
  }
  return rows;
}

function stripImportedAuthorization(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const meta = JSON.parse(value) as unknown;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return value;
    delete (meta as Record<string, unknown>).autoReviewUserText;
    return JSON.stringify(meta);
  } catch {
    return value;
  }
}

async function readMediaMap(zip: JSZip): Promise<MediaMapEntry[]> {
  const file = zip.file('media-map.json');
  if (!file) return [];
  try {
    const parsed = JSON.parse(await file.async('string')) as { entries?: unknown };
    return Array.isArray(parsed.entries) ? (parsed.entries as MediaMapEntry[]) : [];
  } catch {
    return [];
  }
}

type RestoredMedia =
  | { kind: 'session-image'; newUrl: string; viaBlob?: boolean }
  | { kind: 'reserved' }
  | { kind: 'loose'; newUrl: string; viaBlob?: boolean }
  | { kind: 'blob' };

function isSafePathSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0') &&
    path.basename(value) === value
  );
}

function rewritePiAgentMetaForImport(
  agentMeta: string | null,
  transcriptTargets: ReadonlyMap<string, string>,
): string | null {
  if (!agentMeta) return agentMeta;
  try {
    const parsed = JSON.parse(agentMeta) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const meta = parsed as Record<string, unknown>;
    if (typeof meta.sdkSessionId !== 'string') return agentMeta;
    const target = transcriptTargets.get(meta.sdkSessionId);
    if (target) meta.sdkSessionId = target;
    else delete meta.sdkSessionId;
    return JSON.stringify(meta);
  } catch {
    return null;
  }
}

async function writeIfMissing(
  target: string,
  buffer: Buffer | { source: () => Readable; rewrite: TranscriptRewrite },
  journal: Array<() => Promise<void>>,
  assertStillValid: () => void,
): Promise<boolean> {
  assertStillValid();
  await fsp.mkdir(path.dirname(target), { recursive: true });
  assertStillValid();
  try {
    const file = await fsp.open(target, 'wx');
    try {
      const created = await file.stat({ bigint: true });
      const matches = () => {
        const now = lstatSync(target, { bigint: true, throwIfNoEntry: false });
        return created.ino !== 0n && now?.ino === created.ino && now.dev === created.dev;
      };
      journal.push(async () => {
        if (matches()) unlinkSync(target);
      });
      assertStillValid();
      if (!matches()) throw codedError('PRECONDITION_FAILED', 'Import file changed');
      if (Buffer.isBuffer(buffer)) await file.writeFile(buffer);
      else await pipeline(buffer.source(), new TranscriptLines(buffer.rewrite), file.createWriteStream());
    } finally { await file.close(); }
    assertStillValid();
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    assertStillValid();
    return false;
  }
}

const EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);

const PERMISSION_MODES = new Set([
  'ask',
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypassPermissions',
]);

type ImportFallbackRoute = { model: string; providerId: string } | null;

function isAcpProviderId(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('acp-plugin:');
}

function canonicalAcpProviderId(value: unknown): string | null {
  const key = typeof value === 'string' ? acpHarnessKeyFromProviderId(value) : null;
  return key ? acpProviderIdForHarness(key) : null;
}

function resolveCanonicalAcpProviderId(
  snapshot: Record<string, unknown>,
  manifestProviderId: string | null | undefined,
): string | null {
  const raw =
    typeof snapshot.providerId === 'string' && snapshot.providerId.length > 0
      ? snapshot.providerId
      : typeof manifestProviderId === 'string' && manifestProviderId.length > 0
        ? manifestProviderId
        : null;
  return canonicalAcpProviderId(raw);
}

function parseStoredMessageContent(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function appendSharedHandoffMarker(
  dbMessages: SessionImportShareMessageRow[],
  opts: {
    agentKind: XdtshareAgentKind;
    sessionId: string;
    model: string;
    providerId: string | null;
    clearedAt: number | null;
    now: number;
  },
): SessionImportShareMessageRow[] {
  const visibleRows = dbMessages.filter(
    (m) =>
      m.rewindAt === null &&
      m.role !== 'error' &&
      m.role !== 'context_rebuild' &&
      m.role !== 'agent_switch' &&
      (opts.clearedAt === null || m.createdAt > opts.clearedAt),
  );
  if (visibleRows.length === 0) return dbMessages;
  const handoffMessages: HandoffSourceMessage[] = visibleRows.map((m) => ({
    clientId: m.clientId,
    role: m.role,
    content: parseStoredMessageContent(m.content),
    createdAt: m.createdAt,
    toolUseId: m.toolUseId,
    agentMeta: m.agentMeta,
  }));
  const kind = opts.agentKind === 'cc' ? 'claude-code' : opts.agentKind;
  const label = kind === 'acp' ? 'plugin' : kind;
  const { handoff, handoffCoverage } = buildHandoff(handoffMessages, {
    fromAgentKind: kind,
    fromLabel: label,
    toLabel: label,
    sessionId: opts.sessionId,
    reason: 'native-session-recovery',
    targetContextWindow: null,
  });
  if (!handoff) return dbMessages;
  const lastUser = [...visibleRows].reverse().find((m) => m.role === 'user');
  const maxCreatedAt = dbMessages.reduce((max, m) => Math.max(max, m.createdAt), 0);
  const markerCreatedAt = Math.max(opts.now, maxCreatedAt + 1, (opts.clearedAt ?? 0) + 1);
  return [
    ...dbMessages,
    {
      id: randomUUID(),
      clientId: `context-rebuild:${randomUUID()}`,
      role: 'context_rebuild',
      content: JSON.stringify({
        handoff,
        handoffCoverage,
        consumed: false,
        reason: 'native-session-recovery',
        sourceUserClientId: lastUser?.clientId ?? null,
        sourceAgentKind: opts.agentKind,
        sourceModel: opts.model || null,
        sourceProviderId: opts.providerId,
      }),
      toolUseId: null,
      agentMeta: null,
      agentKind: opts.agentKind,
      createdAt: markerCreatedAt,
      rewindAt: markerCreatedAt,
    },
  ];
}

function pendingHandoff(
  boundary: SessionImportShareMessageRow,
  after: readonly SessionImportShareMessageRow[],
): { handoff: string } | null {
  let marker: { handoff?: unknown; consumed?: unknown } | null;
  try {
    marker = JSON.parse(boundary.content) as typeof marker;
  } catch {
    return null;
  }
  if (!marker || typeof marker.handoff !== 'string' || !marker.handoff || marker.consumed === true) return null;
  const delivered =
    marker.consumed !== false &&
    boundary.role === 'agent_switch' &&
    after.some((m) => m.role === 'user' && m.rewindAt === null);
  return delivered ? null : { ...marker, handoff: marker.handoff };
}

function withArrivalNote(
  dbMessages: SessionImportShareMessageRow[],
  note: string,
  opts: { agentKind: XdtshareAgentKind; clearedAt: number | null; now: number },
): SessionImportShareMessageRow[] {
  const at = dbMessages.findLastIndex(
    (m) =>
      (m.role === 'context_rebuild' || (m.role === 'agent_switch' && m.rewindAt === null)) &&
      (opts.clearedAt === null || m.createdAt > opts.clearedAt),
  );
  const pending = at < 0 ? null : pendingHandoff(dbMessages[at], dbMessages.slice(at + 1));
  if (pending)
    return dbMessages.with(at, {
      ...dbMessages[at],
      content: JSON.stringify({ ...pending, handoff: `${note}\n\n${pending.handoff}` }),
    });
  const createdAt = Math.max(
    opts.now,
    dbMessages.reduce((max, m) => Math.max(max, m.createdAt), 0) + 1,
    (opts.clearedAt ?? 0) + 1,
  );
  return [
    ...dbMessages,
    {
      id: randomUUID(),
      clientId: `task-move-note:${randomUUID()}`,
      role: 'context_rebuild',
      content: JSON.stringify({ handoff: note, consumed: false, reason: 'task-move' }),
      toolUseId: null,
      agentMeta: null,
      agentKind: opts.agentKind,
      createdAt,
      rewindAt: createdAt,
    },
  ];
}

function buildSessionRow(params: {
  newId: string;
  agentKind: XdtshareAgentKind;
  manifestProviderId?: string | null;
  migrated?: boolean;
  title: string;
  workspaceKind: string;
  orcaRole: 'lead' | 'worker' | null;
  snapshot: Record<string, unknown>;
  draftPrefs: ShareImportDraftPrefs | null;
  applyDraftPrefs: boolean;
  fallbackRoute: ImportFallbackRoute;
  permissionModeOverride?: string;
  status?: 'active' | 'archived';
  workingDir: string;
  worktreePath: string | null;
  activeSdkSessionId: string | null;
  shareOriginId?: string;
  now: number;
}): SessionImportShareSessionRow {
  const {
    newId,
    title,
    workspaceKind,
    orcaRole,
    snapshot,
    workingDir,
    worktreePath,
    activeSdkSessionId,
    now,
  } = params;
  const draftPrefs = params.applyDraftPrefs ? params.draftPrefs : null;
  const agentKind =
    (params.migrated && draftPrefs?.handoffOnly ? draftPrefs.agentKind : undefined) ?? params.agentKind;
  const str = (v: unknown, fallback: string): string => (typeof v === 'string' && v ? v : fallback);
  const num = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  const isAcp = agentKind === 'acp';
  const isAcpDraft = isAcp && isAcpProviderId(draftPrefs?.providerId);
  const rawSnapshotProviderId =
    typeof snapshot.providerId === 'string' && snapshot.providerId.length > 0
      ? snapshot.providerId
      : typeof params.manifestProviderId === 'string' && params.manifestProviderId.length > 0
        ? params.manifestProviderId
        : null;
  const snapshotProviderId =
    isAcp && params.migrated
      ? (canonicalAcpProviderId(rawSnapshotProviderId) ?? rawSnapshotProviderId)
      : rawSnapshotProviderId;
  const effort = isAcp
    ? isAcpDraft
      ? str(draftPrefs?.effort, str(snapshot.effort, 'high'))
      : str(snapshot.effort, 'high')
    : str(draftPrefs?.effort, 'high');
  const permissionMode =
    params.permissionModeOverride ??
    (isAcp
      ? PERMISSION_MODES.has(draftPrefs?.permissionMode ?? '')
        ? draftPrefs!.permissionMode!
        : 'ask'
      : str(draftPrefs?.permissionMode, 'auto'));
  const model = isAcp
    ? isAcpDraft
      ? str(draftPrefs?.model, str(snapshot.model, ''))
      : str(snapshot.model, '')
    : str(draftPrefs?.model, params.fallbackRoute?.model ?? '');
  const providerId = isAcp
    ? isAcpDraft
      ? draftPrefs!.providerId!
      : snapshotProviderId
    : typeof draftPrefs?.providerId === 'string' && draftPrefs.providerId.length > 0
      ? draftPrefs.providerId
      : typeof draftPrefs?.model === 'string' && draftPrefs.model
        ? null
        : (params.fallbackRoute?.providerId ?? null);
  return {
    id: newId,
    title,
    workingDir,
    workspaceKind,
    worktreePath,
    model,
    effort: EFFORTS.has(effort) ? effort : 'high',
    permissionMode: PERMISSION_MODES.has(permissionMode) ? permissionMode : isAcp ? 'ask' : 'auto',
    providerId,
    ...(params.migrated && draftPrefs?.agentDeviceId ? { agentDeviceId: draftPrefs.agentDeviceId } : {}),
    status: params.status ?? 'active',
    sdkSessionId: isAcp ? null : activeSdkSessionId,
    shareOriginId: params.shareOriginId,
    totalTokenUsage: num(snapshot.totalTokenUsage, 0),
    totalCostUsd: num(snapshot.totalCostUsd, 0),
    contextTokens: num(snapshot.contextTokens, 0),
    contextWindow: num(snapshot.contextWindow, 0),
    fastMode: isAcp
      ? false
      : (draftPrefs?.fastMode === 'ultrafast' ? 'ultrafast' : draftPrefs?.fastMode === true),
    planModeEnabled: isAcp ? false : draftPrefs?.planMode === true,
    agentKind,
    orcaRole,
    source: 'shared',
    extraDirs: '[]',
    codexHistoryHasProductPrompt: agentKind === 'codex' ? false : null,
    clearedAt:
      typeof snapshot.clearedAt === 'number' && Number.isFinite(snapshot.clearedAt)
        ? snapshot.clearedAt
        : null,
    userSendAt: num(snapshot.userSendAt, now),
    createdAt: num(snapshot.createdAt, now),
    updatedAt: now,
  };
}

function requiresCodexHistoryAncestor(rollout: Buffer): boolean {
  const end = rollout.indexOf(0x0a);
  try {
    const meta = JSON.parse(rollout.toString('utf8', 0, end === -1 ? rollout.length : end));
    return meta?.type === 'session_meta' && meta.payload?.history_mode === 'paginated' && meta.payload.history_base != null;
  } catch {
    return false;
  }
}

function resolveFinalFidelity(params: {
  exportFidelity: XdtshareFidelity;
  bundledCount: number;
  transcriptsWritten: number;
}): XdtshareFidelity {
  const { exportFidelity, bundledCount, transcriptsWritten } = params;
  if (bundledCount === 0 || transcriptsWritten === 0) return 'db-only';
  if (transcriptsWritten < bundledCount) return 'partial';
  return exportFidelity;
}

export function createSessionShareImporter(ports: SessionShareImportPorts) {
  const drafts = new Map<string, ShareDraft>();

  function sweepExpiredDrafts(): void {
    const now = Date.now();
    for (const [id, draft] of drafts) {
      if (draft.submission?.phase === 'in-flight') continue;
      const expired = draft.submission
        ? draft.submission.expiresAt <= now
        : now - draft.createdAt > DRAFT_TTL_MS;
      if (expired) drafts.delete(id);
    }
  }

  async function inspectShareFile(filePath: string, hostResources?: { resourceBudgetBytes: number }): Promise<InspectResult> {
    const stat = await fsp.stat(filePath, { bigint: true }).catch(() => null);
    if (!stat?.isFile()) throw codedError('SHARE_FILE_INVALID', 'file not found');
    const readLimit = hostResources?.resourceBudgetBytes ?? SHARE_FILE_READ_LIMIT_BYTES;
    if (!Number.isSafeInteger(readLimit) || readLimit < 0 || stat.size > readLimit) {
      throw codedError('SHARE_FILE_INVALID', hostResources ? 'MIGRATION_NO_MEMORY' : 'file too large');
    }
    const fileBytes = await fsp.readFile(filePath);
    return inspectShareBytes(fileBytes, filePath, hostResources);
  }

  async function inspectShareBytes(fileBytes: Buffer, filePath: string, hostResources?: { resourceBudgetBytes: number }): Promise<InspectResult> {
    sweepExpiredDrafts();
    const readLimit = hostResources?.resourceBudgetBytes ?? SHARE_FILE_READ_LIMIT_BYTES;
    if (!Number.isSafeInteger(readLimit) || readLimit < 0 || fileBytes.byteLength > readLimit)
      throw codedError('SHARE_FILE_INVALID', hostResources ? 'MIGRATION_NO_MEMORY' : 'file too large');
    const draftId = randomUUID();

    let opened: ReturnType<typeof openPayload> | null = null;
    try {
      opened = openPayload(fileBytes);
    } catch (err) {
      if (err instanceof XdtshareError && err.code === 'SHARE_PASSWORD_REQUIRED') {
        drafts.set(draftId, {
          filePath,
          lockedBytes: fileBytes,
          zip: null,
          manifest: null,
          encrypted: true,
          createdAt: Date.now(),
        });
        return { draftId, encrypted: true };
      }
      throw err;
    }

    const { zip, manifest } = await loadZipAndManifest(opened.zipBytes, hostResources?.resourceBudgetBytes);
    drafts.set(draftId, {
      filePath,
      lockedBytes: null,
      zip,
      manifest,
      encrypted: false,
      createdAt: Date.now(),
    });
    return { draftId, encrypted: false, preview: toPreview(manifest) };
  }

  async function prepareShareDraftUnlock(draftId: string, password: string, check: () => void) {
    check();
    sweepExpiredDrafts();
    const draft = drafts.get(draftId);
    if (!draft) throw codedError('NOT_FOUND', 'draft expired or not found');
    if (draft.submission) throw codedError('PRECONDITION_FAILED', 'Share draft busy');
    if (!draft.encrypted || !draft.lockedBytes) {
      if (draft.manifest) {
        const preview = toPreview(draft.manifest);
        return () => { check(); return preview; };
      }
      throw codedError('SHARE_FILE_INVALID', 'draft is in an invalid state');
    }
    const { zipBytes } = openPayload(draft.lockedBytes, password);
    const { zip, manifest } = await loadZipAndManifest(zipBytes);
    return () => {
      check();
      if (drafts.get(draftId) !== draft || draft.submission || Date.now() - draft.createdAt > DRAFT_TTL_MS)
        throw codedError('NOT_FOUND', 'draft expired or not found');
      draft.lockedBytes = null;
      draft.zip = zip;
      draft.manifest = manifest;
      draft.createdAt = Date.now();
      return toPreview(manifest);
    };
  }

  async function unlockShareDraft(draftId: string, password: string): Promise<SharePreview> {
    const apply = await prepareShareDraftUnlock(draftId, password, () => {});
    return apply();
  }

  function cancelShareDraft(draftId: string): void {
    drafts.delete(draftId);
  }

  async function closeReplacedSharedTasks(
    replacedSessions: ReadonlyArray<{ id: string }>,
    dbClient: DbClient,
    check?: () => void,
  ): Promise<void> {
    if (replacedSessions.length === 0) return;
    for (const replaced of replacedSessions) {
      check?.();
      try { await ports.closeSharedTaskForTask(replaced.id, dbClient, check); }
      catch { log.warn('shared task runtime cleanup pending after committed import'); }
    }
  }

  async function finalizeCommittedShareImport(
    submission: CommitShareImportSubmission,
    dbClient: DbClient,
    assertStillValid: () => void,
    guardedPrRefs: boolean,
  ): Promise<void> {
    await closeReplacedSharedTasks(
      submission.receipt.replacedSessions,
      dbClient,
      guardedPrRefs ? assertStillValid : undefined,
    );
    assertStillValid();
    for (const sessionId of submission.sessionIds) {
      assertStillValid();
      await ports.recordPrRefsForImportedMessages(
        sessionId,
        guardedPrRefs ? { dbClient, preSend: assertStillValid } : undefined,
      );
      assertStillValid();
    }
  }

  function createShareImportExecutors(
    db: DbClient,
    submit: ShareSubmit,
    assertDbCurrent?: () => void,
  ):
    ShareDraftAuthorityPorts<ShareChoices, SharePreview, CommitShareImportResult> {
    const pending = new Map<
      string,
      {
        submission: CommitShareImportSubmission;
        finalize?: (check: () => void) => Promise<void>;
        expires: number;
      }
    >();
    return {
      prepareUnlock: prepareShareDraftUnlock,
      cancel: cancelShareDraft,
      async commit(id, options, beforeEffect) {
        for (const [key, item] of pending) if (item.expires <= Date.now()) pending.delete(key);
        if (pending.has(id)) throw codedError('SHARE_IMPORT_FAILED', 'Original import awaiting confirmation');
        const draft = drafts.get(id);
        if (!draft) return { outcome: 'not-applied', error: codedError('NOT_FOUND', 'Original draft expired') };
        try {
          const receipt = await submit({ ...options, draftId: id }, beforeEffect, (value, finalize) => {
            beforeEffect();
            pending.set(id, { submission: structuredClone(value), finalize, expires: Infinity });
          });
          drafts.delete(id);
          pending.delete(id);
          return { outcome: 'committed', receipt };
        } catch (error) {
          if (draft.submission) {
            const expires = Date.now() + DRAFT_TTL_MS;
            if (draft.submission.phase === 'in-flight') {
              draft.submission = { phase: 'unknown', expiresAt: expires };
            }
            const attempt = pending.get(id);
            if (attempt) attempt.expires = expires;
            throw error;
          }
          pending.delete(id);
          return { outcome: 'not-applied', error };
        }
      },
      async observeCommitted(id, _options, check, checkWrite = check) {
        const verifyRead = () => {
          check();
          assertDbCurrent?.();
        };
        const verifyWrite = () => {
          checkWrite();
          assertDbCurrent?.();
        };
        verifyRead();
        const attempt = pending.get(id);
        if (!attempt || attempt.expires <= Date.now()) return null;
        const row = await db.queryOne<{ id: string }>('SELECT id FROM sessions WHERE id = ?', [
          attempt.submission.receipt.sessionId,
        ]);
        verifyRead();
        if (row?.id !== attempt.submission.receipt.sessionId) return null;
        verifyWrite();
        await finalizeCommittedShareImport(attempt.submission, db, verifyWrite, true);
        if (attempt.finalize) {
          await attempt.finalize(verifyWrite);
        }
        verifyWrite();
        drafts.delete(id);
        pending.delete(id);
        return toPublicShareImportResult(attempt.submission.receipt);
      },
    };
  }

  async function cleanupReplacedSessionMediaRefs(
    sessions: ReadonlyArray<{ id: string }>,
    db: LedgerDb,
    guard?: () => void,
  ): Promise<void> {
    for (const session of sessions) {
      guard?.();
      try {
        const removed = await ports.removeSessionRefsIfDeleted(session.id, db);
        if (removed > 0) {
          log.info('replaced session media refs removed', {
            sessionId: session.id,
            count: removed,
          });
        }
      } catch (err) {
        log.warn('replaced session media ref cleanup failed', {
          sessionId: session.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  async function commitShareImport(
    opts: CommitShareImportOptions,
    runtimeScope: CommitShareImportRuntimeScope,
  ): Promise<CommitShareImportInternalResult> {
    const dbClient = runtimeScope.dbClient;
    const mediaDb = dbClient.drizzle;
    const directories = new Map<string, BigIntStats>();
    const rememberDirectory = (dir: string) => {
      if (!runtimeScope.assertDelivery || directories.has(dir)) return;
      const initial = lstatSync(dir, { bigint: true });
      if (!initial.isDirectory() || !initial.ino) throw codedError('PRECONDITION_FAILED', 'Invalid import directory');
      directories.set(dir, initial);
    };
    const assertStillValid = () => {
      runtimeScope.assertStillValid();
      for (const [dir, initial] of directories) {
        const now = lstatSync(dir, { bigint: true });
        if (now.dev !== initial.dev || now.ino !== initial.ino || !now.isDirectory())
          throw codedError('PRECONDITION_FAILED', 'Import directory changed');
      }
    };
    const afterCommit = async (run: (check: () => void) => Promise<void>) => {
      if (!runtimeScope.assertDelivery) return run(assertStillValid);
      runtimeScope.assertDelivery();
      const refused = new Error('Import follow-up write no longer authorized');
      const check = () => {
        try { assertStillValid(); }
        catch { throw refused; }
      };
      try {
        check();
        await run(check);
      } catch (error) {
        if (error !== refused) throw error;
      }
      runtimeScope.assertDelivery();
    };
    const guarded = async <T>(task: () => Promise<T>): Promise<T> => {
      assertStillValid();
      const result = await task();
      assertStillValid();
      return result;
    };
    assertStillValid();
    sweepExpiredDrafts();
    const draft = drafts.get(opts.draftId);
    if (!draft) throw codedError('NOT_FOUND', 'draft expired or not found');
    if (draft.submission) {
      const reconcile =
        !runtimeScope.onSubmitting && draft.submission.phase === 'unknown'
          ? draft.submission.reconcile
          : undefined;
      if (!reconcile || reconcile.dbClient !== dbClient) {
        throw codedError('SHARE_IMPORT_FAILED', 'Original import awaiting confirmation');
      }
      if (!isDeepStrictEqual(reconcile.intent, shareChoicesFromOptions(opts))) {
        throw codedError('PRECONDITION_FAILED', 'Import intent changed');
      }
      const row = await guarded(() =>
        dbClient.queryOne<{ id: string }>('SELECT id FROM sessions WHERE id = ? LIMIT 1', [
          reconcile.receipt.sessionId,
        ]),
      );
      if (row?.id !== reconcile.receipt.sessionId) {
        throw codedError('PRECONDITION_FAILED', 'Import outcome unknown');
      }
      await afterCommit(check => finalizeCommittedShareImport(reconcile, dbClient, check, !!runtimeScope.assertDelivery));
      if (drafts.get(opts.draftId) === draft) drafts.delete(opts.draftId);
      return structuredClone(reconcile.receipt);
    }
    if (!draft.zip || !draft.manifest) {
      throw codedError('SHARE_PASSWORD_REQUIRED', 'draft is still locked');
    }
    const { zip, manifest } = draft;

    const selected = runtimeScope.migration?.workingDir ?? (typeof opts.workingDir === 'string' ? opts.workingDir.trim() : '');
    if (selected && (manifest.workspaceKind === 'project' || runtimeScope.migration)) rememberDirectory(selected);
    for (const worker of runtimeScope.migration?.workers ?? []) rememberDirectory(worker.workingDir);
    const sessionSnapshot = await guarded(() => readJsonEntry(zip, 'session.json'));
    const messages = await guarded(() => readMessagesJsonl(zip, 'messages.jsonl'));
    if (messages.length === 0) throw codedError('SHARE_FILE_INVALID', 'bundle has no messages');
    const mediaMap = await guarded(() => readMediaMap(zip));
    const peerCopy = runtimeScope.migration?.peerCopy;
    if (peerCopy && (sessionSnapshot.migrationSourceId !== peerCopy.sourceSessionId ||
        manifest.orca || manifest.agentKind !== 'acp' || manifest.exportFidelity !== 'db-only' ||
        manifest.transcripts.length || manifest.activeSdkSessionId || manifest.sdkSessionIds.length))
      throw codedError('SHARE_IMPORT_FAILED', 'MIGRATION_INCOMPLETE_CONTEXT');

    const workerPlans: WorkerImportPlan[] = [];
    if (manifest.orca) {
      for (const workerManifest of manifest.orca.workers) {
        const prefix = `orca/workers/${workerManifest.index}/`;
        workerPlans.push({
          manifest: workerManifest,
          prefix,
          newId: randomUUID(),
          snapshot: await guarded(() => readJsonEntry(zip, `${prefix}session.json`)),
          messages: await guarded(() => readMessagesJsonl(zip, `${prefix}messages.jsonl`)),
        });
      }
    }

    const leadHandoffOnly = !!runtimeScope.migration && opts.draftPrefs?.handoffOnly === true;
    const workerHandoffOnly = (plan: WorkerImportPlan) =>
      runtimeScope.migration?.memberPrefs?.get(plan.newId)?.handoffOnly === true;
    if (runtimeScope.migration) {
      const availableAcpProviders = runtimeScope.migration.availableAcpProviders;
      if (manifest.agentKind === 'acp' && !leadHandoffOnly) {
        const requiredProvider = resolveCanonicalAcpProviderId(sessionSnapshot, manifest.providerId);
        if (!requiredProvider || !availableAcpProviders?.has(requiredProvider)) {
          throw codedError('SHARE_IMPORT_FAILED', 'MIGRATION_TARGET_MODEL_UNAVAILABLE');
        }
      }
      const workers = runtimeScope.migration.workers ?? [];
      if (workers.length !== workerPlans.length || (runtimeScope.migration.workers !== undefined) !== !!manifest.orca)
        throw codedError('SHARE_IMPORT_FAILED', 'MIGRATION_TEAM_CHANGED');
      const matched = new Set<string>();
      for (const plan of workerPlans) {
        const member = workers.find(
          (worker) => worker.sourceSessionId === plan.snapshot.migrationSourceId,
        );
        if (!member || matched.has(member.sessionId))
          throw codedError('SHARE_IMPORT_FAILED', 'MIGRATION_TEAM_CHANGED');
        matched.add(member.sessionId);
        plan.newId = member.sessionId;
        plan.workingDir = member.workingDir;
        if (!workerHandoffOnly(plan)) {
          if (!runtimeScope.migration.memberPrefs?.has(plan.newId) &&
              !runtimeScope.migration.agentPrefs?.[plan.manifest.agentKind])
            throw codedError('SHARE_IMPORT_FAILED', 'MIGRATION_TARGET_MODEL_UNAVAILABLE');
          if (plan.manifest.agentKind === 'acp') {
            const requiredProvider = resolveCanonicalAcpProviderId(plan.snapshot, plan.manifest.providerId);
            if (!requiredProvider || !availableAcpProviders?.has(requiredProvider))
              throw codedError('SHARE_IMPORT_FAILED', 'MIGRATION_TARGET_MODEL_UNAVAILABLE');
          }
        }
        if (!(await guarded(() => fsp.stat(member.workingDir, { bigint: true }))).isDirectory())
          throw codedError('SHARE_IMPORT_FAILED', 'MIGRATION_WORKSPACE_CHANGED');
      }
    }

    const now = Date.now();
    const newId = runtimeScope.migration?.sessionId ?? randomUUID();
    let workingDir: string;
    if (manifest.workspaceKind === 'project' || runtimeScope.migration) {
      const dir = runtimeScope.migration?.workingDir ?? (typeof opts.workingDir === 'string' ? opts.workingDir.trim() : '');
      if (!dir) throw codedError('INVALID_PARAMS', 'workingDir is required for project sessions');
      const stat = await guarded(() => fsp.stat(dir, { bigint: true }).catch(() => null));
      if (!stat?.isDirectory()) {
        throw codedError('PRECONDITION_FAILED', 'workingDir does not exist or is not a directory');
      }
      workingDir = dir;
    } else {
      assertStillValid();
      workingDir = ports.ensureDialogueWorkspaceDir(newId, now);
      assertStillValid();
    }

    const portableActiveSdkSessionId = leadHandoffOnly ? null : manifest.activeSdkSessionId;
    if (portableActiveSdkSessionId && !isSafePathSegment(portableActiveSdkSessionId)) {
      throw new XdtshareError(
        'SHARE_FILE_INVALID',
        `unsafe activeSdkSessionId: ${portableActiveSdkSessionId}`,
      );
    }
    const filterBundled = (
      transcripts: XdtshareManifest['transcripts'],
      label: string,
    ): BundledTranscript[] => {
      const bundled = transcripts.filter((t): t is BundledTranscript => t.path !== null);
      for (const t of bundled) {
        if (!isSafePathSegment(t.sdkSessionId)) {
          throw new XdtshareError(
            'SHARE_FILE_INVALID',
            `unsafe sdkSessionId in ${label}: ${t.sdkSessionId}`,
          );
        }
      }
      return bundled;
    };
    const originalBundledTranscripts = filterBundled(manifest.transcripts, 'transcripts');
    const members = [manifest, ...workerPlans.map((plan) => plan.manifest)];
    const scopeId = runtimeScope.migration?.sessionId ?? `share-import:${runtimeScope.refCompensationScope.ownerStorageKey}`;
    const nativeIds = members.filter((member) => member.agentKind !== 'acp').flatMap((member) => [
      ...member.transcripts.map((t) => t.sdkSessionId),
      ...(member.activeSdkSessionId ? [member.activeSdkSessionId] : []),
    ]);
    const originContext = migrationNativeContext(scopeId, nativeIds);
    const replacementIds = new Map<string, string>();
    if (opts.overwrite && !runtimeScope.migration) {
      for (const member of members) {
        if (member.agentKind === 'acp') continue;
        const restored = member.agentKind === 'codex' ? [] : member.transcripts.map((t) => t.sdkSessionId);
        for (const original of [member.activeSdkSessionId, ...restored]) {
          if (original && !replacementIds.has(original)) replacementIds.set(original, randomUUID());
        }
      }
    }
    let nativeContext = replacementIds.size
      ? migrationNativeContext(scopeId, nativeIds, replacementIds)
      : originContext;
    const rebuildNativeContext = (): void => {
      nativeContext = replacementIds.size
        ? migrationNativeContext(scopeId, nativeIds, replacementIds)
        : originContext;
    };
    const allocateReplacementId = (originalId: string): string => {
      const nextId = randomUUID();
      replacementIds.set(originalId, nextId);
      rebuildNativeContext();
      return nextId;
    };
    const bundledTranscripts = leadHandoffOnly ? [] : originalBundledTranscripts;
    for (const plan of workerPlans) {
      if (plan.manifest.activeSdkSessionId && !isSafePathSegment(plan.manifest.activeSdkSessionId)) {
        throw new XdtshareError(
          'SHARE_FILE_INVALID',
          `unsafe worker activeSdkSessionId: ${plan.manifest.activeSdkSessionId}`,
        );
      }
      plan.bundledTranscripts = filterBundled(
        plan.manifest.transcripts,
        `orca.workers[${plan.manifest.index}].transcripts`,
      );
    }
    const externalTranscripts: ReadonlyMap<string, string> =
      runtimeScope.migration?.externalTranscripts ?? new Map();
    const referencedTranscriptPaths = new Set(
      [originalBundledTranscripts, ...workerPlans.map((plan) => plan.bundledTranscripts ?? [])]
        .flat()
        .map((transcript) => transcript.path),
    );
    for (const plan of workerPlans) if (workerHandoffOnly(plan)) plan.bundledTranscripts = [];
    for (const transcriptPath of externalTranscripts.keys()) {
      if (!referencedTranscriptPaths.has(transcriptPath))
        throw new XdtshareError('SHARE_FILE_INVALID', 'MIGRATION_INVALID_MANIFEST');
    }
    const transcriptSource = (zipPath: string): (() => Readable) | null => {
      const file = externalTranscripts.get(zipPath);
      if (file) return () => createReadStream(file);
      const entry = zip.file(zipPath);
      return entry ? () => entry.nodeStream('nodebuffer') as unknown as Readable : null;
    };
    const piSessionsRoot = path.resolve(
      opts.piSessionsRootOverride ??
        ports.piSessionsRoot(),
    );
    const piTranscriptTargets = new Map<string, string>();
    const registerPiTargets = (bundled: BundledTranscript[]): void => {
      for (const transcript of bundled) {
        if (transcriptSource(transcript.path)) {
          piTranscriptTargets.set(
            transcript.sdkSessionId,
            runtimeScope.migration
              ? path.join(piSessionsRoot, runtimeScope.migration.sessionId, transcript.sdkSessionId)
              : path.join(piSessionsRoot, `${nativeContext.id(transcript.sdkSessionId)}.jsonl`),
          );
        }
      }
    };
    if (manifest.agentKind === 'pi') registerPiTargets(bundledTranscripts);
    for (const plan of workerPlans) {
      if (plan.manifest.agentKind === 'pi') registerPiTargets(plan.bundledTranscripts ?? []);
    }
    const resolveActiveSdkSessionId = (
      agentKind: XdtshareAgentKind,
      portableId: string | null,
    ): string | null =>
      agentKind === 'acp'
        ? null
        : agentKind === 'pi'
          ? portableId
            ? (piTranscriptTargets.get(portableId) ?? null)
            : null
          : portableId ? nativeContext.id(portableId) : null;
    const shareOriginId = (kind: XdtshareAgentKind, id: string | null) =>
      !runtimeScope.migration && id && kind !== 'acp' ? `${kind}:${id}` : undefined;
    const conflictExisting: Array<{ id: string; status: 'active' | 'archived' }> = [];
    for (const { agentKind, activeSdkSessionId: original } of members) {
      const activeId = resolveActiveSdkSessionId(agentKind, original);
      if (!activeId || !original) continue;
      const originId = originContext.id(original);
      const resumeId = runtimeScope.migration ? activeId
        : agentKind === 'pi' ? path.join(piSessionsRoot, `${originId}.jsonl`) : originId;
      const legacyId = runtimeScope.migration ? resumeId
        : agentKind === 'pi' ? path.join(piSessionsRoot, original) : original;
      const existing = await guarded(() =>
        dbClient.queryOne<{
          id: string;
          status: 'active' | 'archived';
        }>(
          `SELECT id, status FROM sessions
           WHERE status != 'deleted' AND (
             (agent_kind = ? AND sdk_session_id IN (?, ?))
             OR id = (SELECT session_id FROM session_imports WHERE source = 'shared' AND source_session_id = ?)
           )
           ORDER BY sdk_session_id IS ? ASC LIMIT 1`,
          [agentKind, resumeId, legacyId, shareOriginId(agentKind, originId) ?? null, legacyId],
        ),
      );
      if (existing) {
        if (!opts.overwrite) {
          throw codedError(
            'SHARE_CONFLICT',
            `session with same resume id already imported: ${existing.id}`,
          );
        }
        if (!conflictExisting.some((c) => c.id === existing.id)) conflictExisting.push(existing);
      }
    }

    for (const existing of [...conflictExisting]) {
      const graphRows = await guarded(() =>
        dbClient.query<{
          id: string;
          status: 'active' | 'archived';
        }>(
          `WITH related_leads AS (
           SELECT lead_session_id AS id FROM orca_teams WHERE lead_session_id = ?
           UNION
           SELECT t.lead_session_id AS id
           FROM orca_workers w
           JOIN orca_teams t ON t.id = w.team_id
           WHERE w.session_id = ?
         ), related_sessions AS (
           SELECT id FROM related_leads
           UNION
           SELECT w.session_id AS id
           FROM related_leads l
           JOIN orca_teams t ON t.lead_session_id = l.id
           JOIN orca_workers w ON w.team_id = t.id
         )
         SELECT s.id, s.status
         FROM related_sessions r
         JOIN sessions s ON s.id = r.id
           WHERE s.status != 'deleted'`,
          [existing.id, existing.id],
        ),
      );
      for (const row of graphRows) {
        if (!conflictExisting.some((candidate) => candidate.id === row.id)) {
          conflictExisting.push(row);
        }
      }
    }

    if (runtimeScope.requestWorktreeRecycle) {
      for (const existing of conflictExisting) {
        await guarded(() => runtimeScope.requestWorktreeRecycle!(existing.id));
      }
    }

    const projectsRoot =
      opts.projectsRootOverride ?? path.join(ports.defaultClaudeConfigDirCandidates()[0], 'projects');

    let worktreePath: string | null = runtimeScope.migration?.worktreePath ?? null;
    const journal: Array<() => Promise<void>> = [];
    const notes: string[] = [];
    const rememberTranscript = (target: string) => {
      const created = lstatSync(target, { bigint: true });
      journal.push(async () => {
        const current = lstatSync(target, { bigint: true, throwIfNoEntry: false });
        if (created.ino && created.ino === current?.ino && created.dev === current.dev) unlinkSync(target);
      });
    };
    const rollback = async (): Promise<void> => {
      for (const undo of journal.reverse()) {
        await undo().catch((err) => {
          log.warn('share import rollback step failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    };
    const finalTxState: {
      outcome: 'not-started' | 'in-flight' | 'committed';
    } = { outcome: 'not-started' };
    let pendingReconcile: {
      dbClient: DbClient;
      intent: ShareChoices;
      receipt: CommitShareImportInternalResult;
      sessionIds: string[];
    } | null = null;

    try {

      if (opts.useWorktree && manifest.workspaceKind === 'project') {
        const detect = await guarded(() => ports.detectCwd(workingDir).catch(() => null));
        if (detect?.dubiousOwnership) {
          throw codedError('SHARE_WORKTREE_FAILED', UNTRUSTED_REPOSITORY_HINT);
        }
        if (!detect?.isGitRepo || !detect.repoRoot) {
          throw codedError(
            'SHARE_WORKTREE_NOT_GIT',
            'selected workingDir is not inside a git repository',
          );
        }
        const baseRepo = detect.repoRoot;
        let wtName = (await guarded(() => ports.suggestWorktreeName(baseRepo).catch(() => ''))).trim();
        assertStillValid();
        const resp = await ports.createWorktree({
          sessionId: newId,
          baseRepo,
          name: wtName,
          sourceBranch: detect.currentBranch || 'main',
        });
        if (!resp.ok) {
          throw codedError('SHARE_WORKTREE_FAILED', resp.error.message ?? resp.error.kind);
        }
        workingDir = resp.meta.path;
        worktreePath = resp.meta.path;
        journal.push(async () => {
          await ports.removeWorktreeForSession(newId);
        });
        assertStillValid();
        log.info('share import created worktree', { newId, baseRepo, worktreePath });
      }

      let transcriptsPlaceable = true;

      const urlMap = new Map<string, string>();
      let sessionImagesWritten = false;
      let blobRefsWritten = false;
      const sharedMediaRoot =
        opts.sharedMediaRootOverride ??
        ports.sharedMediaRoot();
      const taskImages = peerCopy ? await stageTaskImages(messages, mediaMap, manifest.counts.media,
        file => guarded(async () => {
          const entry = zip.file(file);
          if (!entry) throw codedError('SHARE_IMPORT_FAILED', 'MIGRATION_INCOMPLETE_CONTEXT');
          return entry.async('nodebuffer');
        }), peerCopy.stageImage) : [];
      const mediaOwners = [{ id: newId, messages }, ...workerPlans.map((plan) => ({ id: plan.newId, messages: plan.messages }))]
        .map(({ id, messages: rows }) => ({ id, urls: new Set(rows.flatMap((row) => collectMediaUrls(row.content).map(({ url }) => url))) }));
      for (const entry of peerCopy ? [] : mediaMap) {
        if (!entry.zipPath) continue;
        const file = zip.file(entry.zipPath);
        if (!file) continue;
        const buffer = Buffer.from(await guarded(() => file.async('nodebuffer')));
        const restored = await restoreMediaEntry({
          entry,
          buffer,
          newSessionId: newId,
          refs: mediaOwners.filter(({ urls }) => urls.has(entry.url)).map(({ id }) => (
            { refKind: 'import', refId: id, originSessionId: id, originKind: 'user' })),
          sharedMediaRoot,
          journal,
          db: mediaDb,
          assertStillValid,
          refCompensationScope: runtimeScope.refCompensationScope,
        });
        assertStillValid();
        if (!restored) continue;
        if (restored.kind === 'session-image') {
          if (restored.viaBlob) blobRefsWritten = true;
          else sessionImagesWritten = true;
          urlMap.set(entry.url, restored.newUrl);
        } else if (restored.kind === 'loose') {
          if (restored.viaBlob) blobRefsWritten = true;
          urlMap.set(entry.url, restored.newUrl);
        } else if (restored.kind === 'blob') {
          blobRefsWritten = true;
        }
      }
      if (sessionImagesWritten) {
        journal.push(async () => {
          await ports.removeSessionImages(newId).catch(() => undefined);
        });
      }
      if (blobRefsWritten) {
        journal.push(async () => {
          for (const { id } of mediaOwners) await ports.removeSessionMediaRefs(id, mediaDb).catch(() => undefined);
        });
      }

      const restorePlans: Array<{
        agentKind: XdtshareAgentKind;
        prefix: string;
        title: string;
        bundled: BundledTranscript[];
        portableActiveSdkSessionId: string | null;
        workingDir: string;
      }> = [
        {
          agentKind: manifest.agentKind,
          prefix: '',
          title: manifest.title,
          bundled: bundledTranscripts,
          portableActiveSdkSessionId,
          workingDir,
        },
        ...workerPlans.map((plan) => ({
          agentKind: plan.manifest.agentKind,
          prefix: plan.prefix,
          title: plan.manifest.title,
          bundled: plan.bundledTranscripts ?? [],
          portableActiveSdkSessionId: workerHandoffOnly(plan) ? null : plan.manifest.activeSdkSessionId,
          workingDir: plan.workingDir ?? workingDir,
        })),
      ];

      const pathExists = (filePath: string): Promise<boolean> =>
        fsp.lstat(filePath, { bigint: true }).then(
          () => true,
          (err: unknown) => {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
            throw err;
          },
        );
      if (!runtimeScope.migration) {
        let contextDirty = false;
        for (const restore of restorePlans) {
          if (restore.agentKind === 'cc' && restore.bundled.length && isClaudeProjectKeyExact(restore.workingDir)) {
            const claudeTargetDir = path.join(projectsRoot, sanitizeClaudeProjectKey(restore.workingDir));
            for (const t of restore.bundled) {
              if (replacementIds.has(t.sdkSessionId) || !transcriptSource(t.path)) continue;
              const candidate = path.join(claudeTargetDir, `${nativeContext.id(t.sdkSessionId)}.jsonl`);
              if (await guarded(() => pathExists(candidate))) {
                replacementIds.set(t.sdkSessionId, randomUUID());
                contextDirty = true;
              }
            }
          } else if (restore.agentKind === 'pi') {
            for (const transcript of restore.bundled) {
              if (replacementIds.has(transcript.sdkSessionId)) continue;
              const target = piTranscriptTargets.get(transcript.sdkSessionId);
              if (!target || !transcriptSource(transcript.path)) continue;
              if (await guarded(() => pathExists(target))) {
                const nextId = randomUUID();
                replacementIds.set(transcript.sdkSessionId, nextId);
                piTranscriptTargets.set(transcript.sdkSessionId, path.join(piSessionsRoot, `${nextId}.jsonl`));
                contextDirty = true;
              }
            }
          }
        }
        if (contextDirty) rebuildNativeContext();
      }

      const restoredContexts = new Set<string>();
      let transcriptsWritten = 0;
      {
        const claudeTargetsWritten = new Set<string>();
        for (const restore of restorePlans) {
          if (restore.agentKind !== 'cc' || !restore.bundled.length) continue;
          if (!isClaudeProjectKeyExact(restore.workingDir)) {
            transcriptsPlaceable = false;
            continue;
          }
          const claudeTargetDir = path.join(
            projectsRoot,
            sanitizeClaudeProjectKey(restore.workingDir),
          );
          await guarded(() => fsp.mkdir(claudeTargetDir, { recursive: true }).then(() => undefined));
          for (const t of restore.bundled) {
            const source = transcriptSource(t.path);
            if (!source) continue;
            const writeKey = `${claudeTargetDir}\0${t.sdkSessionId}`;
            if (claudeTargetsWritten.has(writeKey)) {
              if (t.sdkSessionId === restore.portableActiveSdkSessionId) restoredContexts.add(restore.prefix);
              continue;
            }
            if (runtimeScope.migration) {
              const target = path.join(claudeTargetDir, `${nativeContext.id(t.sdkSessionId)}.jsonl`);
              const rewrite = { context: nativeContext, agent: 'cc' as const };
              await writeMigratedTranscript(source(), target, rewrite, assertStillValid);
              rememberTranscript(target);
              assertStillValid();
            } else {
              let written = false;
              for (let attempt = 0; attempt < MAX_TRANSCRIPT_ALLOCATION_ATTEMPTS; attempt++) {
                const target = path.join(claudeTargetDir, `${nativeContext.id(t.sdkSessionId)}.jsonl`);
                const rewrite = { context: nativeContext, agent: 'cc' as const };
                if (await writeIfMissing(target, { source, rewrite }, journal, assertStillValid)) {
                  written = true;
                  break;
                }
                allocateReplacementId(t.sdkSessionId);
              }
              if (!written) {
                throw codedError('SHARE_IMPORT_FAILED', 'failed to allocate unique Claude transcript path');
              }
            }
            claudeTargetsWritten.add(writeKey);
            if (t.sdkSessionId === restore.portableActiveSdkSessionId) restoredContexts.add(restore.prefix);
            transcriptsWritten += 1;
          }
        }
      }

      const piTargetsWritten = new Set<string>();
      for (const restore of restorePlans) {
        if (restore.agentKind !== 'pi') continue;
        for (const transcript of restore.bundled) {
          const source = transcriptSource(transcript.path);
          if (!piTranscriptTargets.has(transcript.sdkSessionId) || !source || piTargetsWritten.has(transcript.sdkSessionId)) continue;
          if (runtimeScope.migration) {
            const target = piTranscriptTargets.get(transcript.sdkSessionId)!;
            await writeMigratedTranscript(source(), target, null, assertStillValid);
            rememberTranscript(target);
            assertStillValid();
          } else {
            let written = false;
            for (let attempt = 0; attempt < MAX_TRANSCRIPT_ALLOCATION_ATTEMPTS; attempt++) {
              const target = piTranscriptTargets.get(transcript.sdkSessionId)!;
              const created = await writeIfMissing(target, {
                source,
                rewrite: { agent: 'pi', sessionId: nativeContext.id(transcript.sdkSessionId), cwd: restore.workingDir },
              }, journal, assertStillValid);
              if (created) {
                written = true;
                break;
              }
              const nextId = allocateReplacementId(transcript.sdkSessionId);
              piTranscriptTargets.set(transcript.sdkSessionId, path.join(piSessionsRoot, `${nextId}.jsonl`));
            }
            if (!written) {
              throw codedError('SHARE_IMPORT_FAILED', 'failed to allocate unique Pi transcript path');
            }
          }
          piTargetsWritten.add(transcript.sdkSessionId);
          transcriptsWritten += 1;
        }
      }

      for (const restore of restorePlans) {
        if (restore.agentKind !== 'codex' || !restore.portableActiveSdkSessionId) continue;
        const originalThreadId = restore.portableActiveSdkSessionId;
        const stateEntry = zip.file(`${restore.prefix}codex-state/thread.json`);
        const stateRows = stateEntry
          ? (JSON.parse(await guarded(() => stateEntry.async('string'))) as {
              threads: Array<Record<string, unknown>>;
              threadDynamicTools: Array<Record<string, unknown>>;
              threadSpawnEdges: Array<Record<string, unknown>>;
            })
          : { threads: [], threadDynamicTools: [], threadSpawnEdges: [] };
        const rolloutRef = restore.bundled.find((entry) => entry.sdkSessionId === originalThreadId);
        const rolloutSource = rolloutRef ? transcriptSource(rolloutRef.path) : null;
        if (!runtimeScope.migration && (!rolloutSource || rolloutRef?.path.endsWith('.zst'))) continue;
        const rolloutStamp = rolloutRef &&
          /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-/.exec(path.posix.basename(rolloutRef.path))?.[1];
        let written: ImportSharedCodexThreadResult | null = null;
        let threadId = nativeContext.id(originalThreadId);
        const maxAttempts = runtimeScope.migration ? 1 : MAX_TRANSCRIPT_ALLOCATION_ATTEMPTS;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          threadId = nativeContext.id(originalThreadId);
          const writeRollout =
            runtimeScope.migration && rolloutSource
              ? (target: string) =>
                  writeMigratedTranscript(
                    rolloutSource(),
                    target,
                    { context: nativeContext, agent: 'codex' },
                    assertStillValid,
                  )
              : undefined;
          const rolloutBuffer = !runtimeScope.migration && rolloutSource
            ? await guarded(() => pipeline(rolloutSource(), new TranscriptLines({ context: nativeContext, agent: 'codex' }), collectBuffer))
            : null;
          assertStillValid();
          if (rolloutBuffer && requiresCodexHistoryAncestor(rolloutBuffer)) {
            written = null;
            break;
          }
          const scopedRows = nativeContext.stateRows(stateRows);
          if (!runtimeScope.migration) {
            scopedRows.threads = scopedRows.threads.filter((row) => row.id === threadId);
            scopedRows.threadDynamicTools = scopedRows.threadDynamicTools.filter((row) => row.thread_id === threadId);
            scopedRows.threadSpawnEdges = scopedRows.threadSpawnEdges.filter((row) => row.parent_thread_id === threadId);
          }
          try {
            written = await ports.importSharedCodexThread({
              threadId,
              migration: Boolean(runtimeScope.migration),
              stateRows: scopedRows,
              rolloutBuffer,
              ...(writeRollout ? { writeRollout } : {}),
              rolloutFilename: runtimeScope.migration && rolloutRef
                ? path.posix.basename(rolloutRef.path).replace(
                    /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}(?=\.jsonl$)/i,
                    (nativeId) => nativeContext.id(nativeId),
                  )
                : `rollout-${rolloutStamp ?? '1970-01-01T00-00-00'}-${threadId}.jsonl`,
              newCwd: restore.workingDir,
              title: restore.title,
              updatedAt: now,
            });
            break;
          } catch (err) {
            if (runtimeScope.migration || (err as NodeJS.ErrnoException).code !== 'CODEX_THREAD_EXISTS') {
              throw err;
            }
            if (attempt + 1 >= maxAttempts) {
              throw codedError('SHARE_IMPORT_FAILED', 'failed to allocate unique Codex thread id');
            }
            allocateReplacementId(originalThreadId);
          }
        }
        if (!written) continue;
        const committedThreadId = threadId;
        const committedWritten = written;
        journal.push(async () => {
          await ports.removeSharedCodexThread(committedThreadId, committedWritten);
        });
        assertStillValid();
        if (written.rolloutPath) {
          restoredContexts.add(restore.prefix);
          transcriptsWritten += 1;
        }
        if (
          !written.statePresent &&
          stateRows.threads.length > 0 &&
          !notes.includes('codexStateSkipped')
        ) {
          notes.push('codexStateSkipped');
        }
      }

      const rewriteRules = urlMap.size > 0 ? { urlMap } : {};
      const toDbMessages = (
        rows: BundleMessageRow[],
        agentKind: XdtshareAgentKind,
      ): SessionImportShareMessageRow[] =>
        rows.map((m) => ({
          id: randomUUID(),
          clientId: m.clientId,
          role: m.role,
          content: rewriteMediaUrls(m.role === 'agent_switch'
            ? nativeContext.metadata(m.content) ?? m.content : m.content, rewriteRules),
          toolUseId: m.toolUseId,
          agentMeta:
            agentKind === 'pi'
              ? rewritePiAgentMetaForImport(m.agentMeta, piTranscriptTargets)
              : agentKind === 'acp'
                ? m.agentMeta
                : nativeContext.metadata(m.agentMeta),
          agentKind: m.agentKind,
          createdAt: m.createdAt,
          rewindAt: m.rewindAt,
        }));
      const restoredIdentity = (member: (typeof members)[number], prefix: string, id: string | null) => {
        const { agentKind: kind, activeSdkSessionId: original } = member;
        const restored = runtimeScope.migration || kind === 'pi' || restoredContexts.has(prefix);
        const origin = id && original && replacementIds.has(original)
          ? originContext.id(original) : restored ? null : id;
        return {
          activeSdkSessionId: restored ? id : null,
          shareOriginId: shareOriginId(kind, origin),
        };
      };
      const rawLeadDbMessages = toDbMessages(messages, manifest.agentKind);
      const draftPrefs = opts.draftPrefs ?? null;
      const hasDraftModel = (prefs: ShareImportDraftPrefs | null | undefined, apply: boolean) =>
        apply && typeof prefs?.model === 'string' && prefs.model.length > 0;
      const fallbackRoutes = await resolveImportFallbackRoutes([
        ...(manifest.agentKind === 'acp' || hasDraftModel(draftPrefs, true) ? [] : [manifest.agentKind]),
        ...workerPlans
          .filter((plan) =>
            plan.manifest.agentKind !== 'acp' &&
            !hasDraftModel(
              runtimeScope.migration?.memberPrefs?.get(plan.newId) ??
                runtimeScope.migration?.agentPrefs?.[plan.manifest.agentKind] ??
                draftPrefs,
              !!runtimeScope.migration || plan.manifest.agentKind === manifest.agentKind,
            ),
          )
          .map((plan) => plan.manifest.agentKind),
      ]);
      const leadSessionRow = buildSessionRow({
        newId,
        agentKind: manifest.agentKind,
        manifestProviderId: manifest.providerId ?? null,
        migrated: !!runtimeScope.migration,
        title: manifest.title || 'Shared session',
        workspaceKind: manifest.workspaceKind,
        orcaRole: manifest.orca ? ('lead' as const) : null,
        snapshot: sessionSnapshot,
        draftPrefs,
        applyDraftPrefs: true,
        fallbackRoute: fallbackRoutes.get(manifest.agentKind) ?? null,
        workingDir,
        worktreePath,
        ...restoredIdentity(manifest, '', resolveActiveSdkSessionId(manifest.agentKind, portableActiveSdkSessionId)),
        now,
      });
      const restoredMessages =
        manifest.agentKind === 'acp' || leadHandoffOnly || (manifest.activeSdkSessionId && !leadSessionRow.sdkSessionId)
          ? appendSharedHandoffMarker(rawLeadDbMessages, {
              agentKind: manifest.agentKind,
              sessionId: newId,
              model: leadSessionRow.model,
              providerId: leadSessionRow.providerId,
              clearedAt: leadSessionRow.clearedAt,
              now,
            })
          : rawLeadDbMessages;
      const arrivalNote = runtimeScope.migration?.arrivalNote;
      const dbMessages = arrivalNote
        ? withArrivalNote(restoredMessages, arrivalNote, {
            agentKind: manifest.agentKind,
            clearedAt: leadSessionRow.clearedAt,
            now,
          })
        : restoredMessages;
      const teamId = randomUUID();
      let focusedSeen = false;
      const orcaTxArgs = manifest.orca
        ? {
            team: {
              id: teamId,
              leadSessionId: newId,
              status: manifest.orca.teamStatus,
              completedAt: manifest.orca.teamStatus === 'active' ? null : now,
              createdAt: now,
              updatedAt: now,
            },
            workers: workerPlans.map((plan) => {
              const focused = plan.manifest.focused && !focusedSeen;
              if (focused) focusedSeen = true;
              const workerSessionRow = buildSessionRow({
                newId: plan.newId,
                agentKind: plan.manifest.agentKind,
                manifestProviderId: plan.manifest.providerId ?? null,
                migrated: !!runtimeScope.migration,
                title:
                  (typeof plan.snapshot.title === 'string' && plan.snapshot.title) ||
                  plan.manifest.title ||
                  'Worker',
                workspaceKind:
                  runtimeScope.migration && typeof plan.snapshot.workspaceKind === 'string'
                    ? plan.snapshot.workspaceKind
                    : manifest.workspaceKind,
                orcaRole: 'worker' as const,
                snapshot: plan.snapshot,
                draftPrefs:
                  runtimeScope.migration?.memberPrefs?.get(plan.newId) ??
                  runtimeScope.migration?.agentPrefs?.[plan.manifest.agentKind] ??
                  draftPrefs,
                applyDraftPrefs:
                  !!runtimeScope.migration || plan.manifest.agentKind === manifest.agentKind,
                fallbackRoute: fallbackRoutes.get(plan.manifest.agentKind) ?? null,
                permissionModeOverride: runtimeScope.migration
                  ? (runtimeScope.migration.memberPrefs?.get(plan.newId)?.permissionMode ??
                    (plan.manifest.agentKind === 'cc' ? 'default' : 'ask'))
                  : 'auto',
                status:
                  runtimeScope.migration && plan.snapshot.status === 'archived'
                    ? 'archived'
                    : 'active',
                workingDir: plan.workingDir ?? workingDir,
                worktreePath,
                ...restoredIdentity(
                  plan.manifest,
                  plan.prefix,
                  resolveActiveSdkSessionId(
                    plan.manifest.agentKind,
                    workerHandoffOnly(plan) ? null : plan.manifest.activeSdkSessionId,
                  ),
                ),
                now,
              });
              const rawWorkerMessages = toDbMessages(plan.messages, plan.manifest.agentKind);
              const workerMessages =
                plan.manifest.agentKind === 'acp' || workerHandoffOnly(plan) ||
                (plan.manifest.activeSdkSessionId && !workerSessionRow.sdkSessionId)
                  ? appendSharedHandoffMarker(rawWorkerMessages, {
                      agentKind: plan.manifest.agentKind,
                      sessionId: plan.newId,
                      model: workerSessionRow.model,
                      providerId: workerSessionRow.providerId,
                      clearedAt: workerSessionRow.clearedAt,
                      now,
                    })
                  : rawWorkerMessages;
              return {
                record: {
                  id: randomUUID(),
                  teamId,
                  sessionId: plan.newId,
                  status: plan.manifest.status === 'running' ? 'idle' : plan.manifest.status,
                  label: plan.manifest.label,
                  role: plan.manifest.role,
                  focused,
                  createdAt: now,
                  updatedAt: now,
                },
                session: workerSessionRow,
                messages: workerMessages,
              };
            }),
          }
        : undefined;
      const withoutTranscript = [
        { member: manifest, handoffOnly: leadHandoffOnly },
        ...workerPlans.map((plan) => ({ member: plan.manifest, handoffOnly: workerHandoffOnly(plan) })),
      ].filter(({ member, handoffOnly }) =>
        member.agentKind === 'acp' ||
        (handoffOnly && !member.transcripts.length && !member.activeSdkSessionId));
      const expectedMigrationFidelity: XdtshareFidelity = !withoutTranscript.length
        ? 'full'
        : withoutTranscript.length < members.length
          ? 'partial'
          : 'db-only';
      const hasMissingBuiltinTranscript = members.some(
        (member) =>
          member.agentKind !== 'acp' &&
          member.transcripts.some((transcript) => transcript.path === null),
      );
      const bundledKeys = new Set(
        restorePlans.flatMap((restore) =>
          restore.bundled.map((transcript) => `${restore.agentKind}:${transcript.sdkSessionId}`),
        ),
      );
      const fidelity = resolveFinalFidelity({
        exportFidelity: manifest.exportFidelity,
        bundledCount: bundledKeys.size,
        transcriptsWritten,
      });
      if (!transcriptsPlaceable) notes.push('workdirKeyInexact');
      await withSessionRouteLocks(
        conflictExisting.map((session) => session.id),
        async () => {
          assertStillValid();
          if (
            runtimeScope.migration &&
            (manifest.exportFidelity !== expectedMigrationFidelity ||
              hasMissingBuiltinTranscript ||
              !transcriptsPlaceable ||
              notes.includes('codexStateSkipped') ||
              transcriptsWritten <
                new Set(
                  restorePlans.flatMap((restore) =>
                    restore.bundled.map((transcript) => `${restore.agentKind}:${transcript.sdkSessionId}`),
                  ),
                ).size)
          ) {
            throw codedError('SHARE_IMPORT_FAILED', 'MIGRATION_INCOMPLETE_CONTEXT');
          }
          if (peerCopy) {
            if (conflictExisting.length || !leadSessionRow.providerId || !dbMessages[0]?.id)
              throw codedError('SHARE_IMPORT_FAILED', 'MIGRATION_INCOMPLETE_CONTEXT');
            if (peerCopy.dividerId) {
              const clientId = `task-move:${newId}:in`;
              if (dbMessages.some((row) => row.clientId === clientId))
                throw codedError('SHARE_IMPORT_FAILED', 'MIGRATION_ID_CONFLICT');
              dbMessages.push({
                id: peerCopy.dividerId,
                clientId,
                role: 'assistant',
                content: JSON.stringify(''),
                agentMeta: JSON.stringify({ taskMove: { direction: 'in', from: '', to: '' } }),
                toolUseId: null,
                agentKind: 'acp',
                createdAt: dbMessages.reduce((max, row) => Math.max(max, row.createdAt + 1), Date.now()),
                rewindAt: null,
              });
            }
            peerCopy.prepare(dbMessages[0].id, leadSessionRow.providerId, taskImages.length
              ? { refs: taskImages, messages: taskImageMessages(rawLeadDbMessages, taskImages) } : undefined);
          }
          runtimeScope.migration?.beforeCommit?.();
          const input = {
            session: leadSessionRow,
            messages: dbMessages,
            ...(taskImages.length && { taskImages }),
            ...(conflictExisting.length > 0 ? { replaceSessions: conflictExisting } : {}),
            ...(orcaTxArgs ? { orca: orcaTxArgs } : {}),
          };
          if (drafts.get(opts.draftId) !== draft || draft.submission) throw codedError('SHARE_IMPORT_FAILED', 'Original draft retired');
          const pendingReceipt: CommitShareImportInternalResult = {
            sessionId: newId,
            fidelity,
            notes: [...notes],
            orcaWorkers: workerPlans.length,
            replacedSessions: conflictExisting,
          };
          const submissionPayload: CommitShareImportSubmission = {
            receipt: structuredClone(pendingReceipt),
            sessionIds: [newId, ...workerPlans.map((plan) => plan.newId)],
          };
          if (runtimeScope.onSubmitting) {
            runtimeScope.onSubmitting(submissionPayload);
          } else {
            pendingReconcile = {
              dbClient,
              intent: shareChoicesFromOptions(opts),
              receipt: submissionPayload.receipt,
              sessionIds: submissionPayload.sessionIds,
            };
          }
          if (runtimeScope.assertDelivery) assertStillValid();
          draft.submission = { phase: 'in-flight' };
          finalTxState.outcome = 'in-flight';
          await dbClient.tx('session.importShare', input, undefined, assertStillValid);
          finalTxState.outcome = 'committed';
          if (!runtimeScope.onSubmitting) drafts.delete(opts.draftId);
          await afterCommit(async check => {
            await closeReplacedSharedTasks(
              conflictExisting,
              dbClient,
              runtimeScope.onSubmitting || runtimeScope.assertDelivery ? check : undefined,
            );
            if (!runtimeScope.assertDelivery) check();
          });
        },
      );

      for (const sessionId of [newId, ...workerPlans.map((plan) => plan.newId)]) {
        await afterCommit(async check => {
          check();
          await ports.recordPrRefsForImportedMessages(
            sessionId,
            runtimeScope.onSubmitting || runtimeScope.assertDelivery ? { dbClient, preSend: check } : undefined,
          );
          if (!runtimeScope.assertDelivery) check();
        });
      }

      runtimeScope.assertDelivery?.();
      log.info('session share imported', {
        newId,
        agentKind: manifest.agentKind,
        fidelity,
        messages: dbMessages.length,
        orcaWorkers: workerPlans.length,
        transcriptsWritten,
        notes,
      });
      return {
        sessionId: newId,
        fidelity,
        notes,
        orcaWorkers: workerPlans.length,
        replacedSessions: conflictExisting,
      };
    } catch (err) {
      const preserveStagedArtifacts =
        finalTxState.outcome === 'in-flight' && isDbTransportOutcomeUnknown(err);
      if (preserveStagedArtifacts) {
        draft.submission = {
          phase: 'unknown',
          expiresAt: Date.now() + DRAFT_TTL_MS,
          ...(pendingReconcile ? { reconcile: pendingReconcile } : {}),
        };
        log.warn('share import final transaction outcome is unknown; preserving staged artifacts', {
          sessionId: newId,
          error: err instanceof Error ? err.message : String(err),
        });
      } else if (finalTxState.outcome !== 'committed') {
        await rollback();
        if (finalTxState.outcome === 'in-flight') delete draft.submission;
      }
      const code = (err as { code?: unknown }).code;
      if (typeof code === 'string' && code !== 'ALREADY_EXISTS') throw err;
      throw codedError('SHARE_IMPORT_FAILED', err instanceof Error ? err.message : String(err));
    }
  }

  async function restoreMediaEntry(params: {
    entry: MediaMapEntry;
    buffer: Buffer;
    newSessionId: string;
    refs: IngestRef[];
    sharedMediaRoot: string;
    journal: Array<() => Promise<void>>;
    db: LedgerDb;
    assertStillValid: () => void;
    refCompensationScope: MediaRefCompensationScope;
  }): Promise<RestoredMedia | null> {
    const { entry, buffer, newSessionId, sharedMediaRoot, journal } = params;
    const ingestLegacyMedia = async (
      ext: string,
    ): Promise<{ url: string; absPath: string } | null> => {
      const mimeType = ports.mimeForExt(ext.toLowerCase());
      if (!mimeType) return null;
      try {
        params.assertStillValid();
        const written = await ports.ingestMedia(
          {
            buffer,
            mimeType,
            refs: params.refs,
            assertStillValid: params.assertStillValid,
            refCompensationScope: params.refCompensationScope,
          },
          params.db,
        );
        return { url: written.url, absPath: ports.resolveBlobHashRef(written.hash, written.ext).absPath };
      } catch (err) {
        params.assertStillValid();
        log.warn('import media ingest failed, falling back to legacy dir', {
          url: entry.url,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
    };
    try {
      if (entry.kind === 'image') {
        const { absPath } = ports.resolveImageUrl(entry.url);
        const cacheRoot = path.resolve(ports.getCacheRoot());
        const parsed = parseImageUrl(entry.url);
        if (absPath.startsWith(cacheRoot + path.sep) && parsed) {
          if (!isSafePathSegment(parsed.filename)) return null;
          const ingested = await ingestLegacyMedia(path.extname(parsed.filename));
          if (ingested) {
            return { kind: 'session-image', newUrl: ingested.url, viaBlob: true };
          }
          const targetDir = ports.getSessionDir(newSessionId);
          const target = path.join(targetDir, parsed.filename);
          await writeIfMissing(target, buffer, journal, params.assertStillValid);
          return {
            kind: 'session-image',
            newUrl: `xdt-image://${newSessionId}/${encodeURIComponent(parsed.filename)}`,
          };
        }
        await writeIfMissing(absPath, buffer, journal, params.assertStillValid);
        return { kind: 'reserved' };
      }
      if (entry.kind === 'video') {
        const { absPath } = ports.resolveVideoUrl(entry.url);
        await writeIfMissing(absPath, buffer, journal, params.assertStillValid);
        return { kind: 'reserved' };
      }
      if (entry.kind === 'blob') {
        const parsed = ports.parseBlobUrl(entry.url);
        if (!parsed) return null;
        const mimeType = ports.mimeForExt(parsed.ext);
        if (!mimeType) return null;
        const actualHash = createHash('sha256').update(buffer).digest('hex');
        if (actualHash !== parsed.hash) {
          log.warn('imported blob hash mismatch, treating as missing', {
            url: entry.url,
            actualHash,
          });
          return null;
        }
        params.assertStillValid();
        await ports.ingestMedia(
          {
            buffer,
            mimeType,
            refs: params.refs,
            assertStillValid: params.assertStillValid,
            refCompensationScope: params.refCompensationScope,
          },
          params.db,
        );
        return { kind: 'blob' };
      }
      if (entry.kind === 'model') {
        const { absPath } = ports.resolveModelUrl(entry.url);
        await writeIfMissing(absPath, buffer, journal, params.assertStillValid);
        return { kind: 'reserved' };
      }
      const filename = path.posix.basename(entry.zipPath ?? '');
      if (!isSafePathSegment(filename)) return null;
      const scheme = entry.scheme === 'xdt-audio' ? 'xdt-audio' : 'xdt-file';
      const ingested = await ingestLegacyMedia(path.extname(filename));
      if (ingested) {
        return { kind: 'loose', newUrl: buildLooseUrl(scheme, ingested.absPath), viaBlob: true };
      }
      const targetDir = path.join(sharedMediaRoot, newSessionId);
      const target = path.join(targetDir, filename);
      await writeIfMissing(target, buffer, journal, params.assertStillValid);
      return { kind: 'loose', newUrl: buildLooseUrl(scheme, target) };
    } catch (err) {
      params.assertStillValid();
      log.warn('restore media entry failed', {
        url: entry.url,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  async function resolveImportFallbackRoutes(
    agentKinds: Iterable<XdtshareAgentKind>,
  ): Promise<Map<XdtshareAgentKind, ImportFallbackRoute>> {
    const routes = new Map<XdtshareAgentKind, ImportFallbackRoute>();
    for (const kind of new Set(agentKinds)) {
      if (kind === 'acp') continue;
      routes.set(
        kind,
        await ports.resolveNewTaskDefaultModelRoute(kind === 'cc' ? 'claude-code' : kind).catch(() => null),
      );
    }
    return routes;
  }

  return {
    inspectShareFile,
    inspectShareBytes,
    prepareShareDraftUnlock,
    unlockShareDraft,
    cancelShareDraft,
    createShareImportExecutors,
    cleanupReplacedSessionMediaRefs,
    commitShareImport,
  };
}
