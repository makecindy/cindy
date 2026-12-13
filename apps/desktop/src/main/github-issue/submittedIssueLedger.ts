import Store from 'electron-store';

import type { SubmittedIssueRecord } from '../../shared/myIssues.js';
import { isMyIssueUrl } from '../../shared/myIssues.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';

const log = createLogger('github-issue/ledger');

interface SubmittedIssueLedgerShape {
  issues: SubmittedIssueRecord[];
}

const MAX_SUBMITTED_ISSUES = 500;

let storeInstance: Store<SubmittedIssueLedgerShape> | null = null;
let storePath: string | null = null;

function getStore(): Store<SubmittedIssueLedgerShape> {
  const currentPath = ownerScopedUserDataPath();
  if (!storeInstance || storePath !== currentPath) {
    storeInstance = new Store<SubmittedIssueLedgerShape>({
      name: 'submitted-issues',
      cwd: currentPath,
      defaults: { issues: [] },
      schema: { issues: { type: 'array' } },
      clearInvalidConfig: true,
    });
    storePath = currentPath;
  }
  return storeInstance;
}

function isValidRecord(value: unknown): value is SubmittedIssueRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as SubmittedIssueRecord;
  return (
    typeof r.number === 'number' &&
    Number.isInteger(r.number) &&
    r.number > 0 &&
    typeof r.url === 'string' &&
    isMyIssueUrl(r.url, r.number) &&
    typeof r.title === 'string' &&
    (r.type === 'bug' || r.type === 'feature') &&
    typeof r.submittedAt === 'string' &&
    Number.isFinite(Date.parse(r.submittedAt)) &&
    (r.identity === 'github-user' || r.identity === 'platform')
  );
}

export function normalizeSubmittedIssues(value: unknown): SubmittedIssueRecord[] {
  if (!Array.isArray(value)) return [];
  const valid = value.filter(isValidRecord);
  const sorted = [...valid].sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt));
  const seen = new Set<number>();
  const records: SubmittedIssueRecord[] = [];
  for (const record of sorted) {
    if (seen.has(record.number)) continue;
    seen.add(record.number);
    records.push(record);
    if (records.length >= MAX_SUBMITTED_ISSUES) break;
  }
  return records;
}

export function listSubmittedIssues(): SubmittedIssueRecord[] {
  return normalizeSubmittedIssues(getStore().get('issues', []));
}

export function recordSubmittedIssue(
  record: SubmittedIssueRecord,
  expectedScope: string,
): SubmittedIssueRecord[] {
  const currentScope = activeOwnerScopeKey();
  if (currentScope !== expectedScope) {
    log.warn('dropping submitted-issue record: active account changed since submit started', {
      issueNumber: record.number,
    });
    return listSubmittedIssues();
  }
  const next = normalizeSubmittedIssues([record, ...listSubmittedIssues()]);
  getStore().set('issues', next);
  return next;
}
