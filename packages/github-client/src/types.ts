export interface GithubClientConfig {
  baseUrl?: string;
  token: string;
  owner?: string;
  repo?: string;
  fetchImpl?: typeof fetch;
}

export interface GithubUser {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string;
  html_url: string;
}

export interface GithubUserFull extends GithubUser {
  email?: string | null;
  bio?: string | null;
  company?: string | null;
  location?: string | null;
  public_repos?: number;
  followers?: number;
  following?: number;
  created_at?: string;
  updated_at?: string;
}

export interface GithubOrg {
  id: number;
  login: string;
  description: string | null;
  avatar_url: string;
}

export interface GithubRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  html_url: string;
  description: string | null;
  fork: boolean;
  default_branch: string;
  owner: GithubUser;
  language: string | null;
  updated_at: string;
  pushed_at: string;
  stargazers_count?: number;
  open_issues_count?: number;
}

export interface GithubIssue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  labels: GithubLabel[];
  user: GithubUser;
  assignee: GithubUser | null;
  html_url: string;
  created_at: string;
  updated_at: string;
  comments?: number;
  pull_request?: { url: string; html_url: string } | null;
}

export interface GithubComment {
  id: number;
  body: string;
  user: GithubUser;
  created_at: string;
}

export interface GithubPullRequest {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  head: { ref: string; sha?: string };
  base: { ref: string; sha?: string };
  html_url: string;
  user: GithubUser;
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
}

export interface GithubLabel {
  id: number;
  name: string;
  color: string;
  description: string | null;
}

export interface GithubBranch {
  name: string;
  protected: boolean;
}

export interface GithubEvent {
  id: string;
  type: string;
  actor: { id: number; login: string; avatar_url: string };
  repo: { id: number; name: string; url: string };
  payload: Record<string, unknown>;
  public: boolean;
  created_at: string;
  org?: { id: number; login: string; avatar_url: string };
}

export interface GithubCommit {
  sha: string;
  html_url: string;
  commit: {
    author: { name: string; email: string; date: string };
    committer: { name: string; email: string; date: string };
    message: string;
    tree?: { sha: string; url: string };
  };
  author: GithubUser | null;
  committer: GithubUser | null;
  parents: Array<{ sha: string; url: string }>;
  stats?: { additions: number; deletions: number; total: number };
  files?: GithubCommitFile[];
}

export interface GithubCommitFile {
  filename: string;
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  additions: number;
  deletions: number;
  changes: number;
  blob_url: string;
  raw_url: string;
  patch?: string;
  previous_filename?: string;
}

export interface GithubCompareResult {
  status: 'diverged' | 'ahead' | 'behind' | 'identical';
  ahead_by: number;
  behind_by: number;
  total_commits: number;
  commits: GithubCommit[];
  files: GithubCommitFile[];
  html_url: string;
}

export interface GithubSearchResult<T> {
  total_count: number;
  incomplete_results: boolean;
  items: T[];
}

export interface GithubPullReview {
  id: number;
  user: GithubUser | null;
  body: string | null;
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING';
  html_url: string;
  submitted_at: string | null;
  commit_id: string | null;
}

export interface GithubPullReviewComment {
  id: number;
  path: string;
  line: number | null;
  original_line?: number | null;
  side?: 'LEFT' | 'RIGHT';
  body: string;
  user: GithubUser;
  commit_id: string;
  html_url: string;
  in_reply_to_id?: number;
  created_at: string;
  updated_at: string;
}

export interface GithubWorkflowRun {
  id: number;
  name: string | null;
  head_branch: string;
  head_sha: string;
  status: 'queued' | 'in_progress' | 'completed' | string;
  conclusion:
    | 'success'
    | 'failure'
    | 'cancelled'
    | 'skipped'
    | 'timed_out'
    | 'action_required'
    | 'neutral'
    | 'stale'
    | null;
  workflow_id: number;
  event: string;
  html_url: string;
  run_number: number;
  created_at: string;
  updated_at: string;
  actor?: GithubUser;
}

export interface GithubWorkflowJob {
  id: number;
  run_id: number;
  name: string;
  status: 'queued' | 'in_progress' | 'completed' | string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  html_url: string;
  head_sha: string;
  steps?: Array<{
    name: string;
    status: string;
    conclusion: string | null;
    number: number;
    started_at?: string;
    completed_at?: string;
  }>;
}

export interface GithubRelease {
  id: number;
  tag_name: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  created_at: string;
  published_at: string | null;
  html_url: string;
  author: GithubUser;
}

export interface GithubTag {
  name: string;
  commit: { sha: string; url: string };
  zipball_url: string;
  tarball_url: string;
  node_id?: string;
}

export interface GithubReadme {
  type: 'file';
  name: string;
  path: string;
  sha: string;
  size: number;
  html_url: string;
  download_url: string | null;
  content?: string;
  encoding?: 'base64' | 'none';
}

export interface GithubWorkflow {
  id: number;
  node_id: string;
  name: string;
  path: string;
  state: 'active' | 'deleted' | 'disabled_fork' | 'disabled_inactivity' | 'disabled_manually' | string;
  created_at: string;
  updated_at: string;
  html_url: string;
  badge_url: string;
}

export interface GithubCheckRun {
  id: number;
  head_sha: string;
  name: string;
  status: 'queued' | 'in_progress' | 'completed' | string;
  conclusion:
    | 'success'
    | 'failure'
    | 'neutral'
    | 'cancelled'
    | 'skipped'
    | 'timed_out'
    | 'action_required'
    | 'stale'
    | null;
  started_at: string | null;
  completed_at: string | null;
  html_url: string;
  details_url: string | null;
  external_id: string | null;
  app?: { id: number; slug: string; name: string } | null;
  output?: { title: string | null; summary: string | null; text?: string | null };
}

export interface GithubDeployment {
  id: number;
  sha: string;
  ref: string;
  task: string;
  environment: string;
  description: string | null;
  creator: GithubUser | null;
  created_at: string;
  updated_at: string;
  url: string;
  statuses_url: string;
  repository_url: string;
  original_environment?: string;
  production_environment?: boolean;
  transient_environment?: boolean;
}

export type GithubContent =
  | GithubFileContent
  | GithubDirContent[];

export interface GithubFileContent {
  type: 'file';
  name: string;
  path: string;
  sha: string;
  size: number;
  html_url: string;
  download_url: string | null;
  content?: string;
  encoding?: 'base64' | 'none';
}

export interface GithubDirContent {
  type: 'file' | 'dir' | 'symlink' | 'submodule';
  name: string;
  path: string;
  sha: string;
  size: number;
  html_url: string;
  download_url: string | null;
}

export interface ListIssuesParams {
  state?: 'open' | 'closed' | 'all';
  labels?: string;
  per_page?: number;
  page?: number;
  sort?: 'created' | 'updated' | 'comments';
  direction?: 'asc' | 'desc';
  since?: string;
  creator?: string;
  assignee?: string;
}

export interface ListPullRequestsParams {
  state?: 'open' | 'closed' | 'all';
  base?: string;
  head?: string;
  per_page?: number;
  page?: number;
  sort?: 'created' | 'updated' | 'popularity' | 'long-running';
  direction?: 'asc' | 'desc';
}

export interface CreateIssueParams {
  title: string;
  body?: string;
  labels?: string[];
  assignees?: string[];
}

export interface CreatePullRequestParams {
  sourceBranch: string;
  targetBranch: string;
  title: string;
  body?: string;
  draft?: boolean;
}

export interface ListCommitsParams {
  sha?: string;
  path?: string;
  author?: string;
  committer?: string;
  since?: string;
  until?: string;
  per_page?: number;
  page?: number;
}

export interface ListEventsParams {
  per_page?: number;
  page?: number;
}

export interface SearchParams {
  q: string;
  sort?: string;
  order?: 'asc' | 'desc';
  per_page?: number;
  page?: number;
}

export interface ListWorkflowRunsParams {
  branch?: string;
  event?: string;
  status?: string;
  actor?: string;
  per_page?: number;
  page?: number;
}

export interface DispatchWorkflowParams {
  ref: string;
  inputs?: Record<string, string>;
}

export interface ListCheckRunsParams {
  check_name?: string;
  status?: 'queued' | 'in_progress' | 'completed';
  filter?: 'latest' | 'all';
  per_page?: number;
  page?: number;
}

export interface ListDeploymentsParams {
  sha?: string;
  ref?: string;
  task?: string;
  environment?: string;
  per_page?: number;
  page?: number;
}

export interface CreateReleaseParams {
  tag_name: string;
  target_commitish?: string;
  name?: string;
  body?: string;
  draft?: boolean;
  prerelease?: boolean;
  generate_release_notes?: boolean;
}

export interface GithubNotificationThread {
  id: string;
  unread: boolean;
  reason: string;
  updated_at: string;
  last_read_at: string | null;
  url: string;
  subject: {
    title: string;
    url: string;
    latest_comment_url: string | null;
    type: string;
  };
  repository: GithubRepo;
}

export interface GithubArtifact {
  id: number;
  node_id: string;
  name: string;
  size_in_bytes: number;
  url: string;
  archive_download_url: string;
  expired: boolean;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  workflow_run?: {
    id: number;
    repository_id: number;
    head_repository_id: number;
    head_branch: string;
    head_sha: string;
  };
}

export interface GithubTopics {
  names: string[];
}

export interface GithubContributor {
  id: number;
  login?: string;
  type?: string;
  contributions: number;
  avatar_url?: string;
  html_url?: string;
}

export type GithubLanguages = Record<string, number>;

export interface GithubHook {
  id: number;
  name: string;
  active: boolean;
  events: string[];
  config: {
    url?: string;
    content_type?: string;
    secret?: string;
    insecure_ssl?: string;
  };
  updated_at: string;
  created_at: string;
  url: string;
  test_url: string;
  ping_url: string;
  deliveries_url?: string;
}

export interface GithubBranchProtection {
  url: string;
  required_status_checks?: {
    strict: boolean;
    contexts: string[];
  } | null;
  enforce_admins?: { enabled: boolean } | null;
  required_pull_request_reviews?: {
    dismiss_stale_reviews?: boolean;
    require_code_owner_reviews?: boolean;
    required_approving_review_count?: number;
  } | null;
  restrictions?: unknown | null;
  allow_force_pushes?: { enabled: boolean };
  allow_deletions?: { enabled: boolean };
  required_conversation_resolution?: { enabled: boolean };
}

export interface GithubTeam {
  id: number;
  node_id: string;
  slug: string;
  name: string;
  description: string | null;
  privacy: string;
  permission: string;
  url: string;
  html_url: string;
  parent?: { id: number; slug: string; name: string } | null;
}

export interface GithubGist {
  id: string;
  description: string | null;
  public: boolean;
  html_url: string;
  created_at: string;
  updated_at: string;
  owner: GithubUser | null;
  files: Record<
    string,
    {
      filename: string;
      type: string;
      language: string | null;
      raw_url: string;
      size: number;
      content?: string;
      truncated?: boolean;
    }
  >;
  comments: number;
}

export interface GithubRequestedReviewers {
  users: GithubUser[];
  teams: GithubTeam[];
}

export interface RequestReviewersParams {
  reviewers?: string[];
  team_reviewers?: string[];
}

export interface CreatePullReviewParams {
  event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  body?: string;
  commit_id?: string;
  comments?: Array<{
    path: string;
    position?: number;
    line?: number;
    side?: 'LEFT' | 'RIGHT';
    body: string;
  }>;
}

export interface CreatePullReviewCommentParams {
  body: string;
  commit_id: string;
  path: string;
  line: number;
  side?: 'LEFT' | 'RIGHT';
  start_line?: number;
  start_side?: 'LEFT' | 'RIGHT';
}

export interface UpdateIssueParams {
  title?: string;
  body?: string;
  state?: 'open' | 'closed';
  state_reason?: 'completed' | 'not_planned' | 'reopened' | null;
  labels?: string[];
  assignees?: string[];
}

export interface UpdatePullRequestParams {
  title?: string;
  body?: string;
  state?: 'open' | 'closed';
  base?: string;
}

export interface ListNotificationsParams {
  all?: boolean;
  participating?: boolean;
  since?: string;
  before?: string;
  per_page?: number;
  page?: number;
}

export interface CreateOrUpdateFileContentsParams {
  message: string;
  content: string;
  sha?: string;
  branch?: string;
  committer?: { name: string; email: string };
  author?: { name: string; email: string };
}

export interface DeleteFileParams {
  message: string;
  sha: string;
  branch?: string;
  committer?: { name: string; email: string };
  author?: { name: string; email: string };
}

export interface GithubFileCommitResult {
  content: GithubFileContent | null;
  commit: {
    sha: string;
    html_url: string;
    message: string;
    author?: { name: string; email: string; date: string };
    committer?: { name: string; email: string; date: string };
  };
}

export interface ListForksParams {
  sort?: 'newest' | 'oldest' | 'stargazers' | 'watchers';
  per_page?: number;
  page?: number;
}

export interface CreateForkParams {
  organization?: string;
  name?: string;
  default_branch_only?: boolean;
}

export interface ListCollaboratorsParams {
  affiliation?: 'outside' | 'direct' | 'all';
  permission?: 'pull' | 'triage' | 'push' | 'maintain' | 'admin';
  per_page?: number;
  page?: number;
}

export interface ListOrgMembersParams {
  filter?: '2fa_disabled' | 'all';
  role?: 'all' | 'admin' | 'member';
  per_page?: number;
  page?: number;
}

export interface ListGistsParams {
  since?: string;
  per_page?: number;
  page?: number;
}

export type GithubReactionContent =
  | '+1'
  | '-1'
  | 'laugh'
  | 'confused'
  | 'heart'
  | 'hooray'
  | 'rocket'
  | 'eyes';

export interface GithubReaction {
  id: number;
  node_id: string;
  user: GithubUser | null;
  content: GithubReactionContent;
  created_at: string;
}

export interface AddReactionParams {
  content: GithubReactionContent;
}

export interface GithubGitRef {
  ref: string;
  node_id: string;
  url: string;
  object: {
    type: 'commit' | 'tag' | string;
    sha: string;
    url: string;
  };
}

export interface GithubGitTreeItem {
  path: string;
  mode: '100644' | '100755' | '040000' | '160000' | '120000' | string;
  type: 'blob' | 'tree' | 'commit';
  sha?: string;
  size?: number;
  url?: string;
  content?: string;
}

export interface GithubGitTree {
  sha: string;
  url: string;
  tree: GithubGitTreeItem[];
  truncated: boolean;
}

export interface GithubGitCommit {
  sha: string;
  node_id: string;
  url: string;
  html_url: string;
  message: string;
  author: { name: string; email: string; date: string };
  committer: { name: string; email: string; date: string };
  tree: { sha: string; url: string };
  parents: Array<{ sha: string; url: string; html_url?: string }>;
}

export interface CreateRefParams {
  ref: string;
  sha: string;
}

export interface CreateBranchParams {
  branch: string;
  sha: string;
}

export interface CreateTreeParams {
  tree: GithubGitTreeItem[];
  base_tree?: string;
}

export interface CreateCommitParams {
  message: string;
  tree: string;
  parents: string[];
  author?: { name: string; email: string; date?: string };
  committer?: { name: string; email: string; date?: string };
}

export interface PushFilesFile {
  path: string;
  content: string;
  encoding?: 'utf-8' | 'base64';
}

export interface PushFilesParams {
  branch: string;
  message: string;
  files: PushFilesFile[];
}

export interface PushFilesResult {
  commit_sha: string;
  tree_sha: string;
  ref_updated: boolean;
  files_pushed: number;
}

export interface CreateRepositoryParams {
  name: string;
  description?: string;
  private?: boolean;
  auto_init?: boolean;
  org?: string;
  homepage?: string;
  has_issues?: boolean;
  has_projects?: boolean;
  has_wiki?: boolean;
  gitignore_template?: string;
  license_template?: string;
}

export interface GithubReleaseAsset {
  id: number;
  node_id: string;
  name: string;
  label: string | null;
  content_type: string;
  state: 'uploaded' | 'open' | string;
  size: number;
  download_count: number;
  created_at: string;
  updated_at: string;
  browser_download_url: string;
  uploader: GithubUser | null;
}

export interface AddSubIssueParams {
  sub_issue_id: number;
  replace_parent?: boolean;
}

export class GithubApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: string,
  ) {
    super(message);
    this.name = 'GithubApiError';
  }
}
