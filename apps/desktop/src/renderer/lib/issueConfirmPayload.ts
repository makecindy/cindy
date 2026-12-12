import type { CindyRegion } from '@cindy/maker-shared/brand-identity';
import { normalizeIssuePublicName } from '../../shared/issuePublicName';
import {
  normalizeIssueModelId,
  parseIssueHarness,
  type IssueHarness,
} from '../../shared/issueRuntimeMetadata';

export function parseIssueEnvRegion(raw: unknown): CindyRegion | undefined {
  return raw === 'cn' || raw === 'global' || raw === 'dev' ? raw : undefined;
}

export function parseIssueEnvHarness(raw: unknown): IssueHarness | undefined {
  return parseIssueHarness(raw);
}

export function parseIssueEnvModelId(raw: unknown): string | undefined {
  return normalizeIssueModelId(raw);
}

export type IssueSubmissionIdentity =
  { kind: 'github-user'; login: string } | { kind: 'platform'; login: string };

export function parseIssueSubmissionIdentity(raw: unknown): IssueSubmissionIdentity | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (
    (obj.kind !== 'github-user' && obj.kind !== 'platform') ||
    typeof obj.login !== 'string' ||
    !obj.login.trim()
  ) {
    return null;
  }
  return { kind: obj.kind, login: obj.login.trim() };
}

export function parseOptionalGithubUserIdentity(
  raw: unknown,
): Extract<IssueSubmissionIdentity, { kind: 'github-user' }> | undefined {
  const identity = parseIssueSubmissionIdentity(raw);
  return identity?.kind === 'github-user' ? identity : undefined;
}

export function parseIssueSuggestedPublicName(raw: unknown): string | undefined {
  return normalizeIssuePublicName(raw) ?? undefined;
}
