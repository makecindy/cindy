const SNAPSHOT_KIND_VALUES = [
  'turn-start',
  'before-edit',
  'after-edit',
  'manual',
  'pre-rollback',
  'rewind-blocked',
  'rollback',
  'rollback-undo',
] as const;

export type SnapshotKind = typeof SNAPSHOT_KIND_VALUES[number];

const VALID_KINDS: ReadonlySet<string> = new Set(SNAPSHOT_KIND_VALUES);

export interface SnapshotMeta {
  sessionId: string;
  kind: SnapshotKind;
  anchor?: string;
  attemptId?: string;
  rollbackId?: string;
  rollbackTarget?: string;
  reverts?: string[];
  protectRef?: string;
  branch?: string;
  baseHead?: string;
  baselineCommit?: string;
  preRollbackCommit?: string;
}

export type SnapshotTrailerSource = 'legacy-xdt' | 'cindy';

export interface ParsedSnapshot extends SnapshotMeta {
  label: string;
  source: SnapshotTrailerSource;
}

const KEY_SESSION = 'Session';
const KEY_KIND = 'Kind';
const KEY_ANCHOR = 'Anchor';
const KEY_ATTEMPT = 'Attempt';
const KEY_ROLLBACK_ID = 'RollbackId';
const KEY_ROLLBACK_TARGET = 'RollbackTarget';
const KEY_REVERTS = 'Reverts';
const KEY_PROTECT_REF = 'ProtectRef';
const KEY_BRANCH = 'Branch';
const KEY_BASE_HEAD = 'BaseHead';
const KEY_BASELINE = 'Baseline';
const KEY_PRE_ROLLBACK = 'PreRollback';

const PREFIX_BY_SOURCE: Record<SnapshotTrailerSource, string> = {
  'legacy-xdt': 'X-XDT',
  cindy: 'X-Cindy',
};

const SNAPSHOT_TRAILER_RE = /^X-(XDT|Cindy)-([A-Za-z0-9]+):\s?(.*)$/;

const GIT_TRAILER_RE = /^[A-Za-z0-9][A-Za-z0-9-]*:\s?.*$/;

const GIT_TRAILER_CONTINUATION_RE = /^[ \t].*$/;

function unfoldTrailerLines(lines: readonly string[]): string[] {
  const unfolded: string[] = [];
  for (const line of lines) {
    if (GIT_TRAILER_CONTINUATION_RE.test(line)) {
      if (unfolded.length > 0) {
        unfolded[unfolded.length - 1] = `${unfolded[unfolded.length - 1]} ${line.trim()}`;
      }
      continue;
    }
    unfolded.push(line);
  }
  return unfolded;
}

function buildTrailerBlock(prefix: string, meta: SnapshotMeta): string {
  const trailers: string[] = [
    `${prefix}-${KEY_SESSION}: ${meta.sessionId}`,
    `${prefix}-${KEY_KIND}: ${meta.kind}`,
  ];
  if (meta.anchor) {
    trailers.push(`${prefix}-${KEY_ANCHOR}: ${meta.anchor}`);
  }
  if (meta.attemptId) trailers.push(`${prefix}-${KEY_ATTEMPT}: ${meta.attemptId}`);
  if (meta.rollbackId) {
    trailers.push(`${prefix}-${KEY_ROLLBACK_ID}: ${meta.rollbackId}`);
  }
  if (meta.rollbackTarget) {
    trailers.push(`${prefix}-${KEY_ROLLBACK_TARGET}: ${meta.rollbackTarget}`);
  }
  if (meta.reverts?.length) {
    trailers.push(`${prefix}-${KEY_REVERTS}: ${meta.reverts.join(',')}`);
  }
  if (meta.protectRef) {
    trailers.push(`${prefix}-${KEY_PROTECT_REF}: ${meta.protectRef}`);
  }
  if (meta.branch) {
    trailers.push(`${prefix}-${KEY_BRANCH}: ${meta.branch}`);
  }
  if (meta.baseHead) {
    trailers.push(`${prefix}-${KEY_BASE_HEAD}: ${meta.baseHead}`);
  }
  if (meta.baselineCommit) {
    trailers.push(`${prefix}-${KEY_BASELINE}: ${meta.baselineCommit}`);
  }
  if (meta.preRollbackCommit) {
    trailers.push(`${prefix}-${KEY_PRE_ROLLBACK}: ${meta.preRollbackCommit}`);
  }
  return trailers.join('\n');
}

export function buildCommitMessage(label: string, meta: SnapshotMeta): string {
  return `${label}\n\n${buildTrailerBlock(PREFIX_BY_SOURCE['legacy-xdt'], meta)}`;
}

export function buildCindyCommitMessage(label: string, meta: SnapshotMeta): string {
  return `${label}\n\n${buildTrailerBlock(PREFIX_BY_SOURCE.cindy, meta)}`;
}

interface CollectedTrailerFields {
  sessionId?: string;
  kind?: string;
  anchor?: string;
  attemptId?: string;
  rollbackId?: string;
  rollbackTarget?: string;
  reverts?: string[];
  protectRef?: string;
  branch?: string;
  baseHead?: string;
  baselineCommit?: string;
  preRollbackCommit?: string;
}

function assignTrailerField(fields: CollectedTrailerFields, key: string, value: string): void {
  if (key === KEY_SESSION) fields.sessionId = value;
  else if (key === KEY_KIND) fields.kind = value;
  else if (key === KEY_ANCHOR) fields.anchor = value;
  else if (key === KEY_ATTEMPT) fields.attemptId = value;
  else if (key === KEY_ROLLBACK_ID) fields.rollbackId = value;
  else if (key === KEY_ROLLBACK_TARGET) fields.rollbackTarget = value;
  else if (key === KEY_REVERTS) {
    fields.reverts = value.split(',').map((s) => s.trim()).filter(Boolean);
  } else if (key === KEY_PROTECT_REF) fields.protectRef = value;
  else if (key === KEY_BRANCH) fields.branch = value;
  else if (key === KEY_BASE_HEAD) fields.baseHead = value;
  else if (key === KEY_BASELINE) fields.baselineCommit = value;
  else if (key === KEY_PRE_ROLLBACK) fields.preRollbackCommit = value;
}

function toParsedSnapshot(
  fields: CollectedTrailerFields,
  label: string,
  source: SnapshotTrailerSource,
): ParsedSnapshot | null {
  const { sessionId, kind } = fields;
  if (!sessionId || !kind || !VALID_KINDS.has(kind)) return null;
  return {
    label,
    source,
    sessionId,
    kind: kind as SnapshotKind,
    ...(fields.anchor ? { anchor: fields.anchor } : {}),
    ...(fields.attemptId ? { attemptId: fields.attemptId } : {}),
    ...(fields.rollbackId ? { rollbackId: fields.rollbackId } : {}),
    ...(fields.rollbackTarget ? { rollbackTarget: fields.rollbackTarget } : {}),
    ...(fields.reverts?.length ? { reverts: fields.reverts } : {}),
    ...(fields.protectRef ? { protectRef: fields.protectRef } : {}),
    ...(fields.branch ? { branch: fields.branch } : {}),
    ...(fields.baseHead ? { baseHead: fields.baseHead } : {}),
    ...(fields.baselineCommit ? { baselineCommit: fields.baselineCommit } : {}),
    ...(fields.preRollbackCommit ? { preRollbackCommit: fields.preRollbackCommit } : {}),
  };
}

export function parseSnapshotCommit(rawMessage: string): ParsedSnapshot | null {
  const lines = rawMessage.replace(/\s+$/, '').split('\n');

  let i = lines.length - 1;
  const trailerLines: string[] = [];
  while (i >= 0 && (GIT_TRAILER_RE.test(lines[i]) || GIT_TRAILER_CONTINUATION_RE.test(lines[i]))) {
    trailerLines.unshift(lines[i]);
    i -= 1;
  }
  if (trailerLines.length === 0) return null;

  const cindyFields: CollectedTrailerFields = {};
  const legacyFields: CollectedTrailerFields = {};
  for (const line of unfoldTrailerLines(trailerLines)) {
    const match = SNAPSHOT_TRAILER_RE.exec(line);
    if (!match) continue;
    const [, prefixTag, key, rawValue] = match;
    const fields = prefixTag === 'Cindy' ? cindyFields : legacyFields;
    assignTrailerField(fields, key, rawValue.trim());
  }

  const label = lines.slice(0, i + 1).join('\n').replace(/\n+$/, '');

  return (
    toParsedSnapshot(cindyFields, label, 'cindy') ??
    toParsedSnapshot(legacyFields, label, 'legacy-xdt')
  );
}
