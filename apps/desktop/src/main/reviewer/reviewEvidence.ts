import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  isReviewSensitiveCredentialPath,
  isReviewSensitiveCredentialPathWithinAnyRoot,
  isReviewSensitiveCredentialPathWithinRoot,
  isReviewSensitiveCredentialRoot,
} from '@cindy/maker-core';
import { and, desc, eq, inArray, isNull, ne, notLike, or, sql } from 'drizzle-orm';

import type { DbClient } from '../localDb/client/DbClient.js';
import { visibleMessageTextForConversationSearch } from '../localDb/conversationSearch.pure.js';
import { messages } from '../localDb/schema.js';
import type { ReviewBranchDiffData, ReviewData } from '../../shared/gitReviewWire.js';
import type { TurnChangeSetDetail, TurnChangeSetSummary } from '../../shared/turnChangeSet.js';
import { readReviewRunFromAgentMeta } from '../../shared/reviewRun.js';
import type {
  ReviewArtifactLabel,
  ReviewBranchEvidence,
  ReviewContextMessage,
  ReviewWorkspaceEvidence,
} from './reviewPrompt.js';
import {
  sanitizeReviewChangeSet,
  sanitizeReviewDiffBucket,
  sanitizeReviewStatusFiles,
} from './reviewEvidenceSafety.js';
import {
  classifyReviewArtifact,
  extractReviewArtifactContent,
  type ReviewArtifactExcerpt,
  type ReviewArtifactWarning,
  type ReviewPdfTextExtractor,
} from './reviewArtifactContent.js';
import {
  assertReviewInlineAttachmentGranted,
  assertReviewExplicitPathGranted,
  type ResolvedReviewArtifactPath,
  type ReviewExplicitArtifactGrant,
} from './reviewArtifactAuthorization.js';
import {
  fingerprintReviewCappedWorkspaceFiles,
  ReviewCappedWorkspaceChangedError,
} from './reviewCappedWorkspaceFingerprint.js';
import type { readStagedIndexIdentity } from '../git-review/indexIdentityReader.js';
import type { readReviewSubmoduleIdentity } from './reviewSubmoduleIdentity.js';

interface ManagedReviewFile {
  absPath: string;
  mimeType: string;
  expectedRealPath?: string;
}

export interface ReviewEvidencePorts {
  readDb(sourceSessionId: string): DbClient['drizzle'];
  collectSessionImageUrls(content: unknown): string[];
  collectCindyMediaUrls(content: unknown): string[];
  resolveImageCacheUrl(url: string): ManagedReviewFile | Promise<ManagedReviewFile>;
  resolveCindyMediaUrl(url: string): ManagedReviewFile | Promise<ManagedReviewFile>;
  readReviewData(sessionId: string): Promise<ReviewData>;
  readReviewBranchDiff(sessionId: string, baseRef: string | null): Promise<ReviewBranchDiffData>;
  readStagedIndexIdentity: typeof readStagedIndexIdentity;
  readSubmoduleIdentity: typeof readReviewSubmoduleIdentity;
  listTurnChangeSets(sessionId: string): Promise<TurnChangeSetSummary[]>;
  getTurnChangeSets(sessionId: string, ids: string[]): Promise<TurnChangeSetDetail[]>;
  extractPdfText: ReviewPdfTextExtractor;
}

export interface ReviewAttachmentInput {
  name: string;
  path?: string;
  url?: string;
  category?: 'image' | 'pdf' | 'text' | 'office' | 'file';
  mimeType?: string;
  originalName?: string;
  base64?: string;
}

export interface ReviewAttachmentBlock {
  [key: string]: unknown;
  type: 'image' | 'file';
  path?: string;
  base64?: string;
  mimeType?: string;
  originalName?: string;
}

export interface LoadedReviewEvidence {
  context: ReviewContextMessage[];
  contextFingerprint: string;
  workspace: ReviewWorkspaceEvidence | null;
  workspaceFingerprint: string | null;
  branch: ReviewBranchEvidence | null;
  branchUnavailableReason?: string;
  changeSet: TurnChangeSetDetail | null;
  artifacts: ReviewArtifactLabel[];
  artifactExcerpts: ReviewArtifactExcerpt[];
  artifactWarnings: ReviewArtifactWarning[];
  attachmentBlocks: ReviewAttachmentBlock[];
  readRoots: string[];
  reviewReadPaths: string[];
  focusPath: string | null;
  artifactsOmitted: boolean;
}

const MAX_CONTEXT_ROWS = 20;
const CONTEXT_QUERY_PAGE_SIZE = 64;
const MAX_ARTIFACTS = 24;
const MAX_ARTIFACT_EXCERPT_CHARS = 24_000;
const MAX_TOTAL_ARTIFACT_EXCERPT_CHARS = 72_000;
const MAX_EXTRACTED_PDFS = 4;

function mapReviewWorkspace(
  reviewData: ReviewData,
): ReviewWorkspaceEvidence {
  const sanitized = sanitizeReviewDiffBucket(reviewData.diffs);
  return {
    dirty: reviewData.summary.dirty,
    totalFiles: reviewData.summary.totalFiles,
    stagedFiles: reviewData.summary.stagedFiles,
    unstagedFiles: reviewData.summary.unstagedFiles,
    untrackedFiles: reviewData.summary.untrackedFiles,
    disabledReason: reviewData.summary.disabledReason,
    diffs: sanitized.value,
    sensitiveFilesOmitted: sanitized.omittedSensitiveFiles,
  };
}

export async function loadReviewBranchEvidence(
  sessionId: string,
  readBranchDiff: ReviewEvidencePorts['readReviewBranchDiff'],
): Promise<{ branch: ReviewBranchEvidence | null; unavailableReason?: string }> {
  let data: ReviewBranchDiffData;
  try {
    data = await readBranchDiff(sessionId, null);
  } catch (error) {
    return { branch: null, unavailableReason: error instanceof Error ? error.message : '读取失败' };
  }
  if (!data.baseRef || !data.mergeBaseOid) {
    return { branch: null, unavailableReason: data.warning?.code ?? '未找到基线分支' };
  }
  const chosen = data.candidates.find((candidate) => candidate.refName === data.baseRef);
  const baseIdentifiesItself =
    !chosen ||
    chosen.isDefaultBranch === true ||
    chosen.kind === 'remote-default' ||
    chosen.kind === 'upstream';
  if (!baseIdentifiesItself) {
    return { branch: null, unavailableReason: 'ambiguous-base' };
  }
  const sanitized = sanitizeReviewDiffBucket({
    staged: data.diffs,
    unstaged: [],
    capped: { staged: data.capped, unstaged: null },
  });
  const diffs = sanitized.value.staged;
  const capped = sanitized.value.capped?.staged ?? null;
  const fileCount = capped ? capped.stats.fileCount : data.diffs.length;
  if (fileCount === 0) {
    if (data.warning) return { branch: null, unavailableReason: data.warning.code };
    return { branch: null };
  }
  return {
    branch: {
      baseRef: data.baseRef,
      baseOid: data.baseOid,
      mergeBaseOid: data.mergeBaseOid,
      fileCount,
      diffs,
      capped,
      sensitiveFilesOmitted: sanitized.omittedSensitiveFiles,
      ...(data.warning ? { unavailableReason: data.warning.code } : {}),
    },
  };
}

interface ReviewWorkspaceSnapshot {
  workspace: ReviewWorkspaceEvidence;
  fingerprint: string | null;
  hasCappedDiff: boolean;
}

interface ReviewWorkspaceSnapshotDeps {
  readReviewData: ReviewEvidencePorts['readReviewData'];
  fingerprintCappedWorkspaceFiles: typeof fingerprintReviewCappedWorkspaceFiles;
  readStagedIndexIdentity: typeof readStagedIndexIdentity;
  readSubmoduleIdentity: typeof readReviewSubmoduleIdentity;
}

function workspacePathsWithoutContent(workspace: ReviewWorkspaceEvidence): string[] {
  const capped = [workspace.diffs.capped?.staged, workspace.diffs.capped?.unstaged].flatMap(
    (bucket) =>
      bucket
        ? bucket.files
            .filter((file) => !file.isSubmodule)
            .flatMap((file) => [file.path, file.oldPath].filter(Boolean) as string[])
        : [],
  );
  const contentless = [...workspace.diffs.staged, ...workspace.diffs.unstaged]
    .filter((diff) => !diff.rawPatch && !diff.isSubmodule)
    .flatMap((diff) => [diff.path, diff.oldPath].filter(Boolean) as string[]);
  return [...new Set([...capped, ...contentless])];
}

function stagedEvidencePaths(workspace: ReviewWorkspaceEvidence): string[] {
  const capped = (workspace.diffs.capped?.staged?.files ?? []).flatMap(
    (file) => [file.path, file.oldPath].filter(Boolean) as string[],
  );
  const staged = workspace.diffs.staged.flatMap(
    (diff) => [diff.path, diff.oldPath].filter(Boolean) as string[],
  );
  return [...new Set([...staged, ...capped])];
}

function submoduleEvidencePaths(
  workspace: ReviewWorkspaceEvidence,
  sanitizedStatusFiles: readonly { path: string; isSubmodule: boolean }[],
): string[] {
  const capped = [workspace.diffs.capped?.staged, workspace.diffs.capped?.unstaged].flatMap(
    (bucket) => (bucket ? bucket.files.filter((file) => file.isSubmodule).map((file) => file.path) : []),
  );
  const diffs = [...workspace.diffs.staged, ...workspace.diffs.unstaged]
    .filter((diff) => diff.isSubmodule)
    .map((diff) => diff.path);
  const status = sanitizedStatusFiles
    .filter((file) => file.isSubmodule)
    .map((file) => file.path);
  return [...new Set([...diffs, ...capped, ...status])];
}

async function buildReviewWorkspaceSnapshot(
  reviewData: ReviewData,
  deps: Pick<
    ReviewWorkspaceSnapshotDeps,
    'fingerprintCappedWorkspaceFiles' | 'readStagedIndexIdentity' | 'readSubmoduleIdentity'
  >,
): Promise<ReviewWorkspaceSnapshot> {
  const workspace = mapReviewWorkspace(reviewData);
  const contentlessPaths = workspacePathsWithoutContent(workspace);
  const cappedContentFingerprint =
    contentlessPaths.length > 0 && reviewData.scope.repoRoot
      ? await deps.fingerprintCappedWorkspaceFiles(reviewData.scope.repoRoot, contentlessPaths)
      : null;
  const stagedPaths = stagedEvidencePaths(workspace);
  const stagedIndexIdentity =
    stagedPaths.length > 0 && reviewData.scope.repoRoot
      ? await deps.readStagedIndexIdentity(reviewData.scope.repoRoot, stagedPaths)
      : null;
  const submodulePaths = submoduleEvidencePaths(
    workspace,
    sanitizeReviewStatusFiles(reviewData.status?.files ?? []),
  );
  if (submodulePaths.length > 0 && reviewData.scope.source === 'remote') {
    throw new Error(
      'Review submodule identity is not supported over SSH remote workspaces; refusing to bind local filesystem state (fail closed).',
    );
  }
  const submoduleIdentity =
    submodulePaths.length > 0 && reviewData.scope.repoRoot
      ? await deps.readSubmoduleIdentity(reviewData.scope.repoRoot, submodulePaths)
      : null;
  const hasCappedDiff = contentlessPaths.length > 0 || submoduleIdentity?.hashedContent === true;
  return {
    workspace,
    fingerprint: reviewData.scope.repoRoot
      ? createHash('sha256')
          .update(
            JSON.stringify({
              repoRoot: reviewData.scope.repoRoot,
              worktreePath: reviewData.scope.worktreePath,
              workingDir: reviewData.scope.workingDir,
              branch: reviewData.scope.branch,
              headOid: reviewData.scope.headOid,
              isDetached: reviewData.scope.isDetached,
              isUnborn: reviewData.scope.isUnborn,
              statusFiles: sanitizeReviewStatusFiles(reviewData.status?.files ?? []),
              inProgress: reviewData.status?.inProgress ?? [],
              summary: reviewData.summary,
              workspace,
              cappedContentFingerprint,
              stagedIndexIdentity,
              submoduleIdentity: submoduleIdentity?.identities ?? null,
            }),
          )
          .digest('hex')
      : null,
    hasCappedDiff,
  };
}

async function readReviewWorkspaceSnapshot(
  sourceSessionId: string,
  deps: ReviewWorkspaceSnapshotDeps,
): Promise<{ workspace: ReviewWorkspaceEvidence; fingerprint: string | null } | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const reviewData = await deps.readReviewData(sourceSessionId);
    try {
      const current = await buildReviewWorkspaceSnapshot(reviewData, deps);
      if (!current.hasCappedDiff) return current;

      const confirmationData = await deps.readReviewData(sourceSessionId);
      const confirmation = await buildReviewWorkspaceSnapshot(confirmationData, deps);
      if (!confirmation.hasCappedDiff) return confirmation;
      if (confirmation.fingerprint === current.fingerprint) return confirmation;
    } catch (error) {
      if (!(error instanceof ReviewCappedWorkspaceChangedError) || attempt === 2) throw error;
    }
  }
  throw new ReviewCappedWorkspaceChangedError(
    'The capped Review workspace kept changing while its content baseline was prepared',
  );
}

async function reviewWorkspaceFingerprintIsCurrent(
  sourceSessionId: string,
  expectedFingerprint: string | null,
  deps: ReviewWorkspaceSnapshotDeps,
): Promise<boolean> {
  if (!expectedFingerprint) return true;
  const current = await readReviewWorkspaceSnapshot(sourceSessionId, deps);
  return current?.fingerprint === expectedFingerprint;
}

async function reviewBranchBaselineIsCurrent(
  sourceSessionId: string,
  branch: ReviewBranchEvidence | null,
  readBranchDiff: ReviewEvidencePorts['readReviewBranchDiff'],
): Promise<boolean> {
  if (!branch) return true;
  try {
    const current = await readBranchDiff(sourceSessionId, branch.baseRef);
    return current.baseRef === branch.baseRef && current.mergeBaseOid === branch.mergeBaseOid;
  } catch {
    return false;
  }
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function hasReviewRunMeta(raw: unknown): boolean {
  return readReviewRunFromAgentMeta(raw) !== null;
}

function isAssistantFinalAnswer(row: Pick<ReviewVisibleRow, 'agentMeta'>): boolean {
  const meta = parseJsonRecord(row.agentMeta);
  return meta?.turnCompleted === true || meta?.assistantPhase === 'final_answer';
}

type ReviewVisibleRow = {
  role: 'user' | 'assistant';
  content: string;
  agentMeta: string | null;
  createdAt: number;
  id: string;
};

async function readReviewVisibleRows(
  ports: ReviewEvidencePorts,
  sourceSessionId: string,
): Promise<ReviewVisibleRow[]> {
  const db = ports.readDb(sourceSessionId);
  const rows: ReviewVisibleRow[] = [];
  let cursor: { createdAt: number; id: string } | null = null;

  while (rows.length < MAX_CONTEXT_ROWS) {
    const page = (await db
      .select({
        role: messages.role,
        content: messages.content,
        agentMeta: messages.agentMeta,
        createdAt: messages.createdAt,
        id: messages.id,
      })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sourceSessionId),
          inArray(messages.role, ['user', 'assistant']),
          isNull(messages.rewindAt),
          ne(messages.content, ''),
          or(isNull(messages.agentMeta), notLike(messages.agentMeta, '%"reviewRun"%')),
          cursor
            ? sql`(${messages.createdAt}, ${messages.id}) < (${cursor.createdAt}, ${cursor.id})`
            : undefined,
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(CONTEXT_QUERY_PAGE_SIZE)) as ReviewVisibleRow[];
    if (page.length === 0) break;

    const last: ReviewVisibleRow = page[page.length - 1]!;
    cursor = { createdAt: last.createdAt, id: last.id };
    for (const row of page) {
      const visibleRow = row;
      if (hasReviewRunMeta(visibleRow.agentMeta)) continue;
      const hasVisibleText =
        visibleMessageTextForConversationSearch(visibleRow.role, visibleRow.content).length > 0;
      const hasHistoricalArtifact = historicalAttachmentsFromRows(ports, [visibleRow]).length > 0;
      if (visibleRow.role === 'assistant' && !isAssistantFinalAnswer(visibleRow) && !hasHistoricalArtifact) {
        continue;
      }
      if (!hasVisibleText && !hasHistoricalArtifact) continue;
      rows.push(visibleRow);
      if (rows.length === MAX_CONTEXT_ROWS) break;
    }
    if (page.length < CONTEXT_QUERY_PAGE_SIZE) break;
  }

  return rows.reverse();
}

function fingerprintReviewContextRows(
  ports: ReviewEvidencePorts,
  rows: readonly ReviewVisibleRow[],
): string {
  const visibleMessages = rows.flatMap((row) => {
    const text = visibleMessageTextForConversationSearch(row.role, row.content);
    return text
      ? [
          {
            id: row.id,
            createdAt: row.createdAt,
            role: row.role,
            text,
          },
        ]
      : [];
  });
  const historicalArtifacts = historicalAttachmentsFromRows(ports, rows).map((attachment) => ({
    name: attachment.name,
    path: attachment.path,
    url: attachment.url,
    category: attachment.category,
    mimeType: attachment.mimeType,
    originalName: attachment.originalName,
  }));
  return createHash('sha256')
    .update(JSON.stringify({ visibleMessages, historicalArtifacts }))
    .digest('hex');
}

function persistedFileRefs(content: unknown): Array<{ path: string; name?: string }> {
  const record = parseJsonRecord(content);
  if (!record || !Array.isArray(record.files)) return [];
  const refs: Array<{ path: string; name?: string }> = [];
  for (const item of record.files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const ref = item as Record<string, unknown>;
    if (typeof ref.path !== 'string' || !ref.path) continue;
    refs.push({
      path: ref.path,
      ...(typeof ref.name === 'string' && ref.name ? { name: ref.name } : {}),
    });
  }
  return refs;
}

function historicalAttachmentsFromRows(
  ports: ReviewEvidencePorts,
  rows: readonly ReviewVisibleRow[],
): ReviewAttachmentInput[] {
  const attachments: ReviewAttachmentInput[] = [];
  for (const row of rows) {
    for (const url of ports.collectSessionImageUrls(row.content)) {
      attachments.push({ name: path.basename(url) || 'image', url, category: 'image' });
    }
    for (const url of ports.collectCindyMediaUrls(row.content)) {
      attachments.push({ name: path.basename(url) || 'attachment', url });
    }
    for (const ref of persistedFileRefs(row.content)) {
      attachments.push({
        name: ref.name || path.basename(ref.path) || 'attachment',
        path: ref.path,
      });
    }
  }
  return attachments;
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

export class SensitiveReviewPathError extends Error {}

async function resolveReviewArtifactPath(
  ports: ReviewEvidencePorts,
  rawPath: string,
  workingDir: string,
): Promise<(ResolvedReviewArtifactPath & { mimeType?: string }) | null> {
  try {
    let candidate: { absPath: string; mimeType?: string; managed: boolean; expectedRealPath?: string };
    if (rawPath.startsWith('xdt-image://')) {
      const resolved = await ports.resolveImageCacheUrl(rawPath);
      candidate = { ...resolved, managed: true };
    } else if (rawPath.startsWith('cindy-media://')) {
      const resolved = await ports.resolveCindyMediaUrl(rawPath);
      candidate = { ...resolved, managed: true };
    } else {
      if (rawPath.startsWith('clipboard://')) return null;
      candidate = {
        absPath: path.isAbsolute(rawPath)
          ? path.normalize(rawPath)
          : path.resolve(workingDir, rawPath),
        managed: false,
      };
    }
    const realPath = await fs.realpath(candidate.absPath);
    if (candidate.expectedRealPath && path.relative(candidate.expectedRealPath, realPath) !== '') return null;
    let validCanonicalWorkingDir: string | null = null;
    let allowedRawRoots: string[] = [];
    if (!candidate.managed && workingDir && !isReviewSensitiveCredentialRoot(workingDir)) {
      const resolvedWorkingDir = path.resolve(workingDir);
      const canonicalWorkingDir = await fs.realpath(resolvedWorkingDir).catch(() => null);
      const workingDirStat = canonicalWorkingDir
        ? await fs.stat(canonicalWorkingDir, { bigint: true }).catch(() => null)
        : null;
      if (
        canonicalWorkingDir &&
        workingDirStat?.isDirectory() &&
        !isReviewSensitiveCredentialRoot(canonicalWorkingDir)
      ) {
        validCanonicalWorkingDir = canonicalWorkingDir;
        allowedRawRoots = [resolvedWorkingDir, canonicalWorkingDir];
      }
    }
    if (
      candidate.managed
        ? isReviewSensitiveCredentialPath(rawPath) ||
          isReviewSensitiveCredentialPath(candidate.absPath) ||
          isReviewSensitiveCredentialPath(realPath)
        : isReviewSensitiveCredentialPathWithinAnyRoot(rawPath, allowedRawRoots) ||
          isReviewSensitiveCredentialPathWithinAnyRoot(candidate.absPath, allowedRawRoots) ||
          isReviewSensitiveCredentialPathWithinRoot(realPath, validCanonicalWorkingDir)
    ) {
      throw new SensitiveReviewPathError('Review refused a credential or key path');
    }
    await fs.stat(realPath);
    return {
      absPath: realPath,
      managed: candidate.managed,
      ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
    };
  } catch (error) {
    if (error instanceof SensitiveReviewPathError) throw error;
    return null;
  }
}

async function loadReviewEvidence(
  ports: ReviewEvidencePorts,
  snapshotDeps: ReviewWorkspaceSnapshotDeps,
  input: {
    sourceSessionId: string;
    workingDir: string;
    focus?: string;
    attachments: ReviewAttachmentInput[];
    explicitArtifactGrant: ReviewExplicitArtifactGrant;
  },
): Promise<LoadedReviewEvidence> {
  const visibleRows = await readReviewVisibleRows(ports, input.sourceSessionId);
  const context: ReviewContextMessage[] = visibleRows
    .map((row) => ({
      role: row.role as 'user' | 'assistant',
      text: visibleMessageTextForConversationSearch(row.role, row.content),
    }))
    .filter((message) => message.text.length > 0);

  const summaries = await ports.listTurnChangeSets(input.sourceSessionId);
  const latestSummary =
    summaries.length > 0 ? [...summaries].sort((a, b) => b.completedAt - a.completedAt)[0] : null;
  const rawChangeSet = latestSummary
    ? ((await ports.getTurnChangeSets(input.sourceSessionId, [latestSummary.id]))[0] ?? null)
    : null;
  const changeSet = sanitizeReviewChangeSet(rawChangeSet).value;
  const workspaceSnapshot = await readReviewWorkspaceSnapshot(input.sourceSessionId, snapshotDeps);
  const workspace = workspaceSnapshot?.workspace ?? null;
  const branchEvidence =
    workspace && !workspace.disabledReason
      ? await loadReviewBranchEvidence(input.sourceSessionId, ports.readReviewBranchDiff)
      : { branch: null };

  const artifacts: ReviewArtifactLabel[] = [];
  const artifactExcerpts: ReviewArtifactExcerpt[] = [];
  const artifactWarnings: ReviewArtifactWarning[] = [];
  const attachmentBlocks: ReviewAttachmentBlock[] = [];
  const readRoots = new Set<string>();
  const reviewReadPaths = new Set<string>();
  const seen = new Set<string>();
  let focusPath: string | null = null;
  let artifactsOmitted = false;
  let artifactExcerptChars = 0;
  let extractedPdfCount = 0;

  const addExtractedContent = async (params: {
    label: string;
    category?: ReviewAttachmentInput['category'];
    mimeType?: string;
    filePath?: string;
    inlineBase64?: string;
  }): Promise<void> => {
    const artifactKind = classifyReviewArtifact(params);
    if (artifactKind === 'pdf') {
      if (extractedPdfCount >= MAX_EXTRACTED_PDFS) {
        artifactWarnings.push({
          label: params.label,
          message: `本轮最多本地解析 ${MAX_EXTRACTED_PDFS} 份 PDF；此文件只保留给当前 reviewer harness 尝试读取。`,
        });
        return;
      }
      extractedPdfCount += 1;
    }
    const remaining = Math.max(0, MAX_TOTAL_ARTIFACT_EXCERPT_CHARS - artifactExcerptChars);
    const result = await extractReviewArtifactContent({
      ...params,
      maxChars: Math.min(MAX_ARTIFACT_EXCERPT_CHARS, remaining),
    }, ports.extractPdfText);
    if (result.excerpt) {
      artifactExcerpts.push(result.excerpt);
      artifactExcerptChars += result.excerpt.content.length;
    }
    artifactWarnings.push(...result.warnings);
  };

  const addResolvedPath = async (params: {
    rawPath: string;
    label?: string;
    category?: ReviewAttachmentInput['category'];
    mimeType?: string;
    fromFocus?: boolean;
    explicit?: boolean;
  }): Promise<boolean> => {
    if (artifacts.length >= MAX_ARTIFACTS) {
      artifactsOmitted = true;
      return false;
    }
    const resolved = await resolveReviewArtifactPath(ports, params.rawPath, input.workingDir);
    if (!resolved) return false;
    const evidencePath = params.explicit
      ? assertReviewExplicitPathGranted(resolved.absPath, input.explicitArtifactGrant)
      : resolved.absPath;
    if (seen.has(resolved.absPath)) return true;
    seen.add(resolved.absPath);
    const stat = await fs.stat(evidencePath).catch(() => null);
    if (!stat) return false;
    if (stat.isDirectory()) {
      readRoots.add(evidencePath);
      reviewReadPaths.add(evidencePath);
      artifacts.push({ kind: 'directory', label: params.label || path.basename(resolved.absPath) });
      if (params.fromFocus) focusPath = resolved.absPath;
      return true;
    }
    if (!stat.isFile()) return false;
    const mimeType = params.mimeType || resolved.mimeType;
    const isImage =
      classifyReviewArtifact({
        label: params.label || path.basename(resolved.absPath),
        category: params.category,
        mimeType,
        filePath: evidencePath,
      }) === 'image';
    readRoots.add(path.dirname(evidencePath));
    reviewReadPaths.add(evidencePath);
    attachmentBlocks.push({
      type: isImage ? 'image' : 'file',
      path: evidencePath,
      ...(mimeType ? { mimeType } : {}),
      originalName: params.label || path.basename(resolved.absPath),
    });
    artifacts.push({
      kind: isImage ? 'image' : 'file',
      label: params.label || path.basename(resolved.absPath),
    });
    if (!isImage) {
      await addExtractedContent({
        label: params.label || path.basename(resolved.absPath),
        category: params.category,
        mimeType,
        filePath: evidencePath,
      });
    }
    if (params.fromFocus) focusPath = resolved.absPath;
    return true;
  };

  const focusCandidate = input.focus ? stripMatchingQuotes(input.focus) : '';
  if (focusCandidate && !focusCandidate.includes('\n')) {
    await addResolvedPath({ rawPath: focusCandidate, fromFocus: true, explicit: true });
  }

  for (const attachment of input.attachments) {
    if (artifacts.length >= MAX_ARTIFACTS) {
      artifactsOmitted = true;
      break;
    }
    const attachmentLabel = attachment.originalName || attachment.name;
    if (attachmentLabel && isReviewSensitiveCredentialPath(attachmentLabel)) {
      throw new SensitiveReviewPathError('Review refused a credential or key attachment');
    }
    let resolvedAttachment = false;
    for (const rawPath of new Set([attachment.url, attachment.path].filter(Boolean) as string[])) {
      resolvedAttachment = await addResolvedPath({
        rawPath,
        label: attachment.originalName || attachment.name,
        category: attachment.category,
        mimeType: attachment.mimeType,
        explicit: true,
      });
      if (resolvedAttachment) break;
    }
    if (resolvedAttachment) continue;
    if (attachment.base64) {
      const inlineGrantKey = assertReviewInlineAttachmentGranted(
        attachment,
        input.explicitArtifactGrant,
      );
      if (seen.has(`base64:${inlineGrantKey}`)) continue;
      seen.add(`base64:${inlineGrantKey}`);
      const isImage = attachment.category === 'image';
      attachmentBlocks.push({
        type: isImage ? 'image' : 'file',
        base64: attachment.base64,
        mimeType: attachment.mimeType,
        originalName: attachment.originalName || attachment.name,
      });
      artifacts.push({
        kind: isImage ? 'image' : 'file',
        label: attachment.originalName || attachment.name,
      });
      if (!isImage) {
        const estimatedBytes = Math.floor((attachment.base64.length * 3) / 4);
        if (estimatedBytes > 20 * 1024 * 1024) {
          artifactWarnings.push({
            label: attachmentLabel,
            message: '内嵌成果超过 20 MB，本地 reviewer 未解析正文。',
          });
        } else {
          await addExtractedContent({
            label: attachmentLabel,
            category: attachment.category,
            mimeType: attachment.mimeType,
            inlineBase64: attachment.base64,
          });
        }
      }
    }
  }

  for (const attachment of historicalAttachmentsFromRows(ports, visibleRows)) {
    if (artifacts.length >= MAX_ARTIFACTS) {
      artifactsOmitted = true;
      break;
    }
    const rawPath = attachment.url || attachment.path;
    if (!rawPath) continue;
    await addResolvedPath({
      rawPath,
      label: attachment.originalName || attachment.name,
      category: attachment.category,
      mimeType: attachment.mimeType,
      explicit: true,
    });
  }

  return {
    context,
    contextFingerprint: fingerprintReviewContextRows(ports, visibleRows),
    workspace,
    workspaceFingerprint: workspaceSnapshot?.fingerprint ?? null,
    branch: branchEvidence.branch,
    ...(branchEvidence.unavailableReason
      ? { branchUnavailableReason: branchEvidence.unavailableReason }
      : {}),
    changeSet,
    artifacts,
    artifactExcerpts,
    artifactWarnings,
    attachmentBlocks,
    readRoots: [...readRoots],
    reviewReadPaths: [...reviewReadPaths],
    focusPath,
    artifactsOmitted,
  };
}

export function createReviewEvidence(ports: ReviewEvidencePorts) {
  const snapshotDeps = (
    overrides: Partial<ReviewWorkspaceSnapshotDeps> = {},
  ): ReviewWorkspaceSnapshotDeps => ({
    readReviewData: (sessionId) => ports.readReviewData(sessionId),
    fingerprintCappedWorkspaceFiles: fingerprintReviewCappedWorkspaceFiles,
    readStagedIndexIdentity: (repoRoot, paths, limits) =>
      ports.readStagedIndexIdentity(repoRoot, paths, limits),
    readSubmoduleIdentity: (repoRoot, paths, limits) =>
      ports.readSubmoduleIdentity(repoRoot, paths, limits),
    ...overrides,
  });
  const readBranchDiff: ReviewEvidencePorts['readReviewBranchDiff'] = (sessionId, baseRef) =>
    ports.readReviewBranchDiff(sessionId, baseRef);
  return {
    loadReviewEvidence: (input: Parameters<typeof loadReviewEvidence>[2]) =>
      loadReviewEvidence(ports, snapshotDeps(), input),
    listReviewHistoricalAttachments: async (sourceSessionId: string) =>
      historicalAttachmentsFromRows(ports, await readReviewVisibleRows(ports, sourceSessionId)),
    readReviewContextFingerprint: async (sourceSessionId: string) =>
      fingerprintReviewContextRows(ports, await readReviewVisibleRows(ports, sourceSessionId)),
    readReviewWorkspaceSnapshot: (
      sourceSessionId: string,
      overrides?: Partial<ReviewWorkspaceSnapshotDeps>,
    ) => readReviewWorkspaceSnapshot(sourceSessionId, snapshotDeps(overrides)),
    reviewWorkspaceFingerprintIsCurrent: (
      sourceSessionId: string,
      expectedFingerprint: string | null,
      overrides?: Partial<ReviewWorkspaceSnapshotDeps>,
    ) => reviewWorkspaceFingerprintIsCurrent(sourceSessionId, expectedFingerprint, snapshotDeps(overrides)),
    reviewBranchBaselineIsCurrent: (
      sourceSessionId: string,
      branch: ReviewBranchEvidence | null,
      read: ReviewEvidencePorts['readReviewBranchDiff'] = readBranchDiff,
    ) => reviewBranchBaselineIsCurrent(sourceSessionId, branch, read),
    loadReviewBranchEvidence: (sourceSessionId: string) =>
      loadReviewBranchEvidence(sourceSessionId, readBranchDiff),
    resolveReviewArtifactPath: (rawPath: string, workingDir: string) =>
      resolveReviewArtifactPath(ports, rawPath, workingDir),
  };
}

export type ReviewEvidence = ReturnType<typeof createReviewEvidence>;
