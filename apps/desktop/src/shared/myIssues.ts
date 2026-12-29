export const MY_ISSUES_REPOSITORY = { owner: 'makecindy', repo: 'cindy' } as const;

export function myIssueUrl(issueNumber: number): string {
  const { owner, repo } = MY_ISSUES_REPOSITORY;
  return `https://github.com/${owner}/${repo}/issues/${issueNumber}`;
}

export function isMyIssueUrl(url: string, issueNumber: number): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.host !== 'github.com') return false;
  const { owner, repo } = MY_ISSUES_REPOSITORY;
  return parsed.pathname.replace(/\/+$/, '') === `/${owner}/${repo}/issues/${issueNumber}`;
}

export type IssueReceipt =
  | { status: 'created'; number: number; identity: SubmittedIssueRecord['identity'] }
  | { status: 'cancelled' | 'expired' | 'failed' | 'unknown' };

export type MyIssueSource = 'github-account' | 'cindy-tool';

export type MyIssueState = 'open' | 'closed' | 'unknown';

export interface MyIssueItem {
  number: number;
  url: string;
  title: string;
  type: 'bug' | 'feature' | null;
  state: MyIssueState;
  createdAt: string;
  updatedAt: string | null;
  commentCount: number | null;
  sources: MyIssueSource[];
}

export type MyIssuesDegradedReason = 'platform-unavailable' | 'not-signed-in' | 'fetch-failed';

export type GithubEnhancementSource = 'ghost' | 'gh-cli';

export interface MyIssuesResult {
  items: MyIssueItem[];
  githubEnhancement: { login: string; source: GithubEnhancementSource } | null;
  githubEnhancementFailed: boolean;
  degraded: MyIssuesDegradedReason | null;
  truncated: boolean;
}

export interface MyIssuesSnapshot {
  items: MyIssueItem[];
  githubEnhancement: { login: string; source: GithubEnhancementSource } | null;
  cachedAt: string;
}

export type MyIssuesErrorCode = 'stale-account-scope' | 'unexpected';

export interface SubmittedIssueRecord {
  number: number;
  url: string;
  title: string;
  type: 'bug' | 'feature';
  submittedAt: string;
  identity: 'github-user' | 'platform';
  githubLogin?: string;
  publicName?: string;
}
