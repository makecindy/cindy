import type {
  GithubClientConfig,
  GithubIssue,
  GithubComment,
  GithubPullRequest,
  GithubPullReview,
  GithubPullReviewComment,
  GithubLabel,
  GithubBranch,
  GithubUser,
  GithubUserFull,
  GithubOrg,
  GithubRepo,
  GithubEvent,
  GithubCommit,
  GithubCompareResult,
  GithubSearchResult,
  GithubWorkflowRun,
  GithubWorkflowJob,
  GithubWorkflow,
  GithubCheckRun,
  GithubDeployment,
  GithubRelease,
  GithubTag,
  GithubReadme,
  GithubContent,
  ListIssuesParams,
  CreateIssueParams,
  CreatePullRequestParams,
  ListPullRequestsParams,
  ListCommitsParams,
  ListEventsParams,
  SearchParams,
  ListWorkflowRunsParams,
  DispatchWorkflowParams,
  ListCheckRunsParams,
  ListDeploymentsParams,
  CreateReleaseParams,
  GithubNotificationThread,
  GithubArtifact,
  GithubTopics,
  GithubContributor,
  GithubLanguages,
  GithubHook,
  GithubBranchProtection,
  GithubTeam,
  GithubGist,
  GithubRequestedReviewers,
  GithubFileCommitResult,
  GithubFileContent,
  RequestReviewersParams,
  CreatePullReviewParams,
  CreatePullReviewCommentParams,
  UpdateIssueParams,
  UpdatePullRequestParams,
  ListNotificationsParams,
  CreateOrUpdateFileContentsParams,
  DeleteFileParams,
  ListForksParams,
  CreateForkParams,
  ListCollaboratorsParams,
  ListOrgMembersParams,
  ListGistsParams,
  GithubReaction,
  GithubReactionContent,
  AddReactionParams,
  GithubGitRef,
  GithubGitTree,
  GithubGitTreeItem,
  GithubGitCommit,
  CreateRefParams,
  CreateTreeParams,
  CreateCommitParams,
  PushFilesParams,
  PushFilesResult,
  CreateRepositoryParams,
  GithubReleaseAsset,
  AddSubIssueParams,
} from './types.js';
import { GithubApiError } from './types.js';
import { assertSafeBaseUrl, fetchWithSafeRedirect } from './http-safety.js';

const DEFAULT_BASE_URL = 'https://api.github.com';

function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x2f) end -= 1;
  return s.slice(0, end);
}

export class GithubClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly owner: string | null;
  private readonly repo: string | null;
  private readonly repoPath: string | null;
  private readonly graphqlUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: GithubClientConfig) {
    this.baseUrl = trimTrailingSlashes(config.baseUrl ?? DEFAULT_BASE_URL);
    assertSafeBaseUrl(this.baseUrl);
    this.token = config.token;
    this.owner = config.owner ?? null;
    this.repo = config.repo ?? null;
    this.repoPath =
      config.owner && config.repo
        ? `${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`
        : null;
    this.graphqlUrl = `${this.baseUrl.replace(/\/api\/v3$/, '/api')}/graphql`;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private requireRepo(): string {
    if (!this.repoPath) {
      throw new Error(
        'GithubClient: owner and repo are required for repo-scoped calls',
      );
    }
    return this.repoPath;
  }

  private qs(params: Record<string, string | number | boolean | undefined>): string {
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      usp.set(k, String(v));
    }
    const s = usp.toString();
    return s ? `?${s}` : '';
  }

  async listIssues(params: ListIssuesParams = {}): Promise<GithubIssue[]> {
    return this.get<GithubIssue[]>(`/repos/${this.requireRepo()}/issues${this.qs({ ...params })}`);
  }

  async getIssue(issueNumber: number): Promise<GithubIssue> {
    return this.get<GithubIssue>(`/repos/${this.requireRepo()}/issues/${issueNumber}`);
  }

  async createIssue(params: CreateIssueParams): Promise<GithubIssue> {
    return this.post<GithubIssue>(`/repos/${this.requireRepo()}/issues`, {
      title: params.title,
      body: params.body,
      labels: params.labels,
      assignees: params.assignees,
    });
  }

  async getIssueComments(issueNumber: number): Promise<GithubComment[]> {
    return this.get<GithubComment[]>(
      `/repos/${this.requireRepo()}/issues/${issueNumber}/comments?per_page=100`,
    );
  }

  async addIssueComment(issueNumber: number, body: string): Promise<GithubComment> {
    return this.post<GithubComment>(
      `/repos/${this.requireRepo()}/issues/${issueNumber}/comments`,
      { body },
    );
  }

  async updateIssueLabels(
    issueNumber: number,
    addLabels: string[],
    removeLabels: string[],
  ): Promise<GithubIssue> {
    const current = await this.getIssue(issueNumber);
    const currentNames = new Set(current.labels.map((l) => l.name));
    for (const name of addLabels) currentNames.add(name);
    for (const name of removeLabels) currentNames.delete(name);
    return this.patch<GithubIssue>(
      `/repos/${this.requireRepo()}/issues/${issueNumber}`,
      { labels: Array.from(currentNames) },
    );
  }

  async getPullRequest(prNumber: number): Promise<GithubPullRequest> {
    return this.get<GithubPullRequest>(`/repos/${this.requireRepo()}/pulls/${prNumber}`);
  }

  async listPullRequests(params: ListPullRequestsParams = {}): Promise<GithubPullRequest[]> {
    return this.get<GithubPullRequest[]>(
      `/repos/${this.requireRepo()}/pulls${this.qs({ ...params })}`,
    );
  }

  async createPullRequest(params: CreatePullRequestParams): Promise<GithubPullRequest> {
    return this.post<GithubPullRequest>(
      `/repos/${this.requireRepo()}/pulls`,
      {
        head: params.sourceBranch,
        base: params.targetBranch,
        title: params.title,
        body: params.body,
        draft: params.draft,
      },
    );
  }

  async listPullRequestFiles(
    prNumber: number,
    params: { per_page?: number; page?: number } = {},
  ): Promise<Array<import('./types.js').GithubCommitFile>> {
    return this.get(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/files${this.qs({
        per_page: params.per_page ?? 100,
        page: params.page,
      })}`,
    );
  }

  async listPullRequestCommits(
    prNumber: number,
    params: { per_page?: number; page?: number } = {},
  ): Promise<GithubCommit[]> {
    return this.get<GithubCommit[]>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/commits${this.qs({
        per_page: params.per_page ?? 100,
        page: params.page,
      })}`,
    );
  }

  async listPullRequestReviews(prNumber: number): Promise<GithubPullReview[]> {
    return this.get<GithubPullReview[]>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/reviews?per_page=100`,
    );
  }

  async listPullRequestReviewComments(prNumber: number): Promise<GithubPullReviewComment[]> {
    return this.get<GithubPullReviewComment[]>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/comments?per_page=100`,
    );
  }

  async mergePullRequest(
    prNumber: number,
    params: {
      commit_title?: string;
      commit_message?: string;
      sha?: string;
      merge_method?: 'merge' | 'squash' | 'rebase';
    } = {},
  ): Promise<{ sha: string; merged: boolean; message: string }> {
    return this.put(`/repos/${this.requireRepo()}/pulls/${prNumber}/merge`, params);
  }

  async listLabels(): Promise<GithubLabel[]> {
    return this.get<GithubLabel[]>(`/repos/${this.requireRepo()}/labels?per_page=100`);
  }

  async listBranches(): Promise<GithubBranch[]> {
    return this.get<GithubBranch[]>(`/repos/${this.requireRepo()}/branches?per_page=100`);
  }

  async listTags(params: { per_page?: number; page?: number } = {}): Promise<GithubTag[]> {
    return this.get<GithubTag[]>(
      `/repos/${this.requireRepo()}/tags${this.qs({ ...params })}`,
    );
  }

  async getReadme(params: { ref?: string } = {}): Promise<GithubReadme> {
    return this.get<GithubReadme>(
      `/repos/${this.requireRepo()}/readme${this.qs({ ref: params.ref })}`,
    );
  }

  async ensureLabels(names: string[]): Promise<void> {
    const existing = await this.listLabels();
    const existingNames = new Set(existing.map((l) => l.name));
    for (const name of names) {
      if (existingNames.has(name)) continue;
      try {
        await this.post(`/repos/${this.requireRepo()}/labels`, {
          name,
          color: '428BCA',
        });
      } catch (err) {
        if (err instanceof GithubApiError && err.status === 422) continue;
        throw err;
      }
    }
  }

  async getRepo(): Promise<GithubRepo> {
    return this.get<GithubRepo>(`/repos/${this.requireRepo()}`);
  }

  async getContents(path: string, ref?: string): Promise<GithubContent> {
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    return this.get<GithubContent>(
      `/repos/${this.requireRepo()}/contents/${encodedPath}${this.qs({ ref })}`,
    );
  }

  async listCommits(params: ListCommitsParams = {}): Promise<GithubCommit[]> {
    return this.get<GithubCommit[]>(
      `/repos/${this.requireRepo()}/commits${this.qs({ ...params })}`,
    );
  }

  async getCommit(sha: string): Promise<GithubCommit> {
    return this.get<GithubCommit>(`/repos/${this.requireRepo()}/commits/${sha}`);
  }

  async compareCommits(base: string, head: string): Promise<GithubCompareResult> {
    return this.get<GithubCompareResult>(
      `/repos/${this.requireRepo()}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    );
  }

  async listAuthenticatedUserEvents(
    username: string,
    params: ListEventsParams = {},
  ): Promise<GithubEvent[]> {
    return this.get<GithubEvent[]>(
      `/users/${encodeURIComponent(username)}/events${this.qs({ ...params })}`,
    );
  }

  async listAuthenticatedUserOrgEvents(
    username: string,
    org: string,
    params: ListEventsParams = {},
  ): Promise<GithubEvent[]> {
    return this.get<GithubEvent[]>(
      `/users/${encodeURIComponent(username)}/events/orgs/${encodeURIComponent(org)}${this.qs({ ...params })}`,
    );
  }

  async listUserPublicEvents(
    username: string,
    params: ListEventsParams = {},
  ): Promise<GithubEvent[]> {
    return this.get<GithubEvent[]>(
      `/users/${encodeURIComponent(username)}/events/public${this.qs({ ...params })}`,
    );
  }

  async listOrgEvents(
    org: string,
    params: ListEventsParams = {},
  ): Promise<GithubEvent[]> {
    return this.get<GithubEvent[]>(
      `/orgs/${encodeURIComponent(org)}/events${this.qs({ ...params })}`,
    );
  }

  async listRepoEvents(params: ListEventsParams = {}): Promise<GithubEvent[]> {
    return this.get<GithubEvent[]>(
      `/repos/${this.requireRepo()}/events${this.qs({ ...params })}`,
    );
  }

  async searchRepos(params: SearchParams): Promise<GithubSearchResult<GithubRepo>> {
    return this.get(`/search/repositories${this.qs({ ...params })}`);
  }

  async searchIssuesAndPRs(params: SearchParams): Promise<GithubSearchResult<GithubIssue>> {
    return this.get(`/search/issues${this.qs({ ...params })}`);
  }

  async searchCommits(params: SearchParams): Promise<GithubSearchResult<GithubCommit>> {
    return this.get(`/search/commits${this.qs({ ...params })}`);
  }

  async searchCode(params: SearchParams): Promise<
    GithubSearchResult<{
      name: string;
      path: string;
      sha: string;
      html_url: string;
      repository: GithubRepo;
    }>
  > {
    return this.get(`/search/code${this.qs({ ...params })}`);
  }

  async searchUsers(params: SearchParams): Promise<GithubSearchResult<GithubUser>> {
    return this.get(`/search/users${this.qs({ ...params })}`);
  }

  async getUser(username: string): Promise<GithubUserFull> {
    return this.get<GithubUserFull>(`/users/${encodeURIComponent(username)}`);
  }

  async listUserOrgs(username: string): Promise<GithubOrg[]> {
    return this.get<GithubOrg[]>(
      `/users/${encodeURIComponent(username)}/orgs?per_page=100`,
    );
  }

  async listAuthenticatedUserRepos(
    params: {
      visibility?: 'all' | 'public' | 'private';
      affiliation?: string;
      type?: 'all' | 'owner' | 'public' | 'private' | 'member';
      sort?: 'created' | 'updated' | 'pushed' | 'full_name';
      direction?: 'asc' | 'desc';
      per_page?: number;
      page?: number;
    } = {},
  ): Promise<GithubRepo[]> {
    return this.get<GithubRepo[]>(`/user/repos${this.qs({ ...params })}`);
  }

  async listOrgRepos(
    org: string,
    params: {
      type?: 'all' | 'public' | 'private' | 'forks' | 'sources' | 'member';
      sort?: 'created' | 'updated' | 'pushed' | 'full_name';
      direction?: 'asc' | 'desc';
      per_page?: number;
      page?: number;
    } = {},
  ): Promise<GithubRepo[]> {
    return this.get<GithubRepo[]>(
      `/orgs/${encodeURIComponent(org)}/repos${this.qs({ ...params })}`,
    );
  }

  async listWorkflows(
    params: { per_page?: number; page?: number } = {},
  ): Promise<{ total_count: number; workflows: GithubWorkflow[] }> {
    return this.get(
      `/repos/${this.requireRepo()}/actions/workflows${this.qs({ ...params })}`,
    );
  }

  async dispatchWorkflow(
    workflowIdOrFileName: number | string,
    params: DispatchWorkflowParams,
  ): Promise<void> {
    const id = encodeURIComponent(String(workflowIdOrFileName));
    await this.post<void>(
      `/repos/${this.requireRepo()}/actions/workflows/${id}/dispatches`,
      { ref: params.ref, inputs: params.inputs },
    );
  }

  async rerunWorkflowRun(runId: number): Promise<void> {
    await this.post<void>(
      `/repos/${this.requireRepo()}/actions/runs/${runId}/rerun`,
      {},
    );
  }

  async cancelWorkflowRun(runId: number): Promise<void> {
    await this.post<void>(
      `/repos/${this.requireRepo()}/actions/runs/${runId}/cancel`,
      {},
    );
  }

  async listWorkflowRuns(
    params: ListWorkflowRunsParams = {},
  ): Promise<{ total_count: number; workflow_runs: GithubWorkflowRun[] }> {
    return this.get(
      `/repos/${this.requireRepo()}/actions/runs${this.qs({ ...params })}`,
    );
  }

  async getWorkflowRun(runId: number): Promise<GithubWorkflowRun> {
    return this.get<GithubWorkflowRun>(
      `/repos/${this.requireRepo()}/actions/runs/${runId}`,
    );
  }

  async listWorkflowRunJobs(
    runId: number,
    params: { filter?: 'latest' | 'all'; per_page?: number; page?: number } = {},
  ): Promise<{ total_count: number; jobs: GithubWorkflowJob[] }> {
    return this.get(
      `/repos/${this.requireRepo()}/actions/runs/${runId}/jobs${this.qs({ ...params })}`,
    );
  }

  async listReleases(params: { per_page?: number; page?: number } = {}): Promise<GithubRelease[]> {
    return this.get<GithubRelease[]>(
      `/repos/${this.requireRepo()}/releases${this.qs({ ...params })}`,
    );
  }

  async getReleaseByTag(tag: string): Promise<GithubRelease> {
    return this.get<GithubRelease>(
      `/repos/${this.requireRepo()}/releases/tags/${encodeURIComponent(tag)}`,
    );
  }

  async createRelease(params: CreateReleaseParams): Promise<GithubRelease> {
    return this.post<GithubRelease>(`/repos/${this.requireRepo()}/releases`, {
      tag_name: params.tag_name,
      target_commitish: params.target_commitish,
      name: params.name,
      body: params.body,
      draft: params.draft,
      prerelease: params.prerelease,
      generate_release_notes: params.generate_release_notes,
    });
  }

  async listCheckRunsForRef(
    ref: string,
    params: ListCheckRunsParams = {},
  ): Promise<{ total_count: number; check_runs: GithubCheckRun[] }> {
    return this.get(
      `/repos/${this.requireRepo()}/commits/${encodeURIComponent(ref)}/check-runs${this.qs({ ...params })}`,
    );
  }

  async listDeployments(params: ListDeploymentsParams = {}): Promise<GithubDeployment[]> {
    return this.get<GithubDeployment[]>(
      `/repos/${this.requireRepo()}/deployments${this.qs({ ...params })}`,
    );
  }

  async graphql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    const res = await fetchWithSafeRedirect(this.graphqlUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'Cindy (+https://cindy.app)',
      },
      body: JSON.stringify({ query, variables }),
    }, undefined, this.fetchImpl);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GithubApiError(
        `GitHub GraphQL POST failed: ${res.status}`,
        res.status,
        text,
      );
    }
    const body = (await res.json()) as {
      data?: T;
      errors?: Array<{ message: string }>;
    };
    if (body.errors && body.errors.length > 0) {
      throw new GithubApiError(
        `GitHub GraphQL failed: ${body.errors.map((e) => e.message).join('; ')}`,
        200,
        JSON.stringify(body.errors),
      );
    }
    if (body.data === undefined) {
      throw new GithubApiError('GitHub GraphQL returned no data', 200);
    }
    return body.data;
  }

  async getCurrentUser(): Promise<GithubUser> {
    return this.get<GithubUser>('/user');
  }

  async updateIssue(issueNumber: number, params: UpdateIssueParams): Promise<GithubIssue> {
    return this.patch<GithubIssue>(
      `/repos/${this.requireRepo()}/issues/${issueNumber}`,
      {
        title: params.title,
        body: params.body,
        state: params.state,
        state_reason: params.state_reason,
        labels: params.labels,
        assignees: params.assignees,
      },
    );
  }

  async addIssueAssignees(issueNumber: number, assignees: string[]): Promise<GithubIssue> {
    return this.post<GithubIssue>(
      `/repos/${this.requireRepo()}/issues/${issueNumber}/assignees`,
      { assignees },
    );
  }

  async removeIssueAssignees(issueNumber: number, assignees: string[]): Promise<GithubIssue> {
    return this.request<GithubIssue>(
      'DELETE',
      `/repos/${this.requireRepo()}/issues/${issueNumber}/assignees`,
      { assignees },
    );
  }

  async addIssueLabels(issueNumber: number, labels: string[]): Promise<GithubLabel[]> {
    return this.post<GithubLabel[]>(
      `/repos/${this.requireRepo()}/issues/${issueNumber}/labels`,
      { labels },
    );
  }

  async removeIssueLabel(issueNumber: number, name: string): Promise<GithubLabel[]> {
    return this.request<GithubLabel[]>(
      'DELETE',
      `/repos/${this.requireRepo()}/issues/${issueNumber}/labels/${encodeURIComponent(name)}`,
    );
  }

  async updatePullRequest(
    prNumber: number,
    params: UpdatePullRequestParams,
  ): Promise<GithubPullRequest> {
    return this.patch<GithubPullRequest>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}`,
      {
        title: params.title,
        body: params.body,
        state: params.state,
        base: params.base,
      },
    );
  }

  async createPullRequestReview(
    prNumber: number,
    params: CreatePullReviewParams,
  ): Promise<GithubPullReview> {
    return this.post<GithubPullReview>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/reviews`,
      {
        event: params.event,
        body: params.body,
        commit_id: params.commit_id,
        comments: params.comments,
      },
    );
  }

  async createPullRequestReviewComment(
    prNumber: number,
    params: CreatePullReviewCommentParams,
  ): Promise<GithubPullReviewComment> {
    return this.post<GithubPullReviewComment>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/comments`,
      {
        body: params.body,
        commit_id: params.commit_id,
        path: params.path,
        line: params.line,
        side: params.side,
        start_line: params.start_line,
        start_side: params.start_side,
      },
    );
  }

  async getPullRequestReviewComment(commentId: number): Promise<GithubPullReviewComment> {
    return this.get<GithubPullReviewComment>(
      `/repos/${this.requireRepo()}/pulls/comments/${commentId}`,
    );
  }

  async replyToPullRequestReviewComment(
    prNumber: number,
    commentId: number,
    body: string,
  ): Promise<GithubPullReviewComment> {
    const comment = await this.getPullRequestReviewComment(commentId);
    const topLevelId = comment.in_reply_to_id ?? commentId;
    return this.post<GithubPullReviewComment>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/comments/${topLevelId}/replies`,
      { body },
    );
  }

  async requestPullRequestReviewers(
    prNumber: number,
    params: RequestReviewersParams,
  ): Promise<GithubPullRequest> {
    return this.post<GithubPullRequest>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/requested_reviewers`,
      { reviewers: params.reviewers, team_reviewers: params.team_reviewers },
    );
  }

  async removePullRequestReviewers(
    prNumber: number,
    params: RequestReviewersParams,
  ): Promise<GithubPullRequest> {
    return this.request<GithubPullRequest>(
      'DELETE',
      `/repos/${this.requireRepo()}/pulls/${prNumber}/requested_reviewers`,
      { reviewers: params.reviewers, team_reviewers: params.team_reviewers },
    );
  }

  async listPullRequestRequestedReviewers(prNumber: number): Promise<GithubRequestedReviewers> {
    return this.get<GithubRequestedReviewers>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/requested_reviewers`,
    );
  }

  async listNotifications(params: ListNotificationsParams = {}): Promise<GithubNotificationThread[]> {
    return this.get<GithubNotificationThread[]>(`/notifications${this.qs({ ...params })}`);
  }

  async markNotificationRead(threadId: string): Promise<void> {
    await this.patch<void>(`/notifications/threads/${encodeURIComponent(threadId)}`);
  }

  async listWorkflowRunArtifacts(
    runId: number,
    params: { per_page?: number; page?: number } = {},
  ): Promise<{ total_count: number; artifacts: GithubArtifact[] }> {
    return this.get(
      `/repos/${this.requireRepo()}/actions/runs/${runId}/artifacts${this.qs({ ...params })}`,
    );
  }

  async getArtifactDownloadUrl(artifactId: number): Promise<string | null> {
    return this.requestRedirectUrl(
      'GET',
      `/repos/${this.requireRepo()}/actions/artifacts/${artifactId}/zip`,
    );
  }

  async getWorkflowRunLogsUrl(runId: number): Promise<string | null> {
    return this.requestRedirectUrl(
      'GET',
      `/repos/${this.requireRepo()}/actions/runs/${runId}/logs`,
    );
  }

  async listRepoTopics(): Promise<GithubTopics> {
    return this.get<GithubTopics>(`/repos/${this.requireRepo()}/topics`);
  }

  async replaceRepoTopics(names: string[]): Promise<GithubTopics> {
    return this.put<GithubTopics>(`/repos/${this.requireRepo()}/topics`, { names });
  }

  async listRepoContributors(
    params: { anon?: boolean; per_page?: number; page?: number } = {},
  ): Promise<GithubContributor[]> {
    return this.get<GithubContributor[]>(
      `/repos/${this.requireRepo()}/contributors${this.qs({
        anon: params.anon,
        per_page: params.per_page,
        page: params.page,
      })}`,
    );
  }

  async listRepoLanguages(): Promise<GithubLanguages> {
    return this.get<GithubLanguages>(`/repos/${this.requireRepo()}/languages`);
  }

  async listStargazers(
    params: { per_page?: number; page?: number } = {},
  ): Promise<GithubUser[]> {
    return this.get<GithubUser[]>(
      `/repos/${this.requireRepo()}/stargazers${this.qs({ ...params })}`,
    );
  }

  async listForks(params: ListForksParams = {}): Promise<GithubRepo[]> {
    return this.get<GithubRepo[]>(
      `/repos/${this.requireRepo()}/forks${this.qs({ ...params })}`,
    );
  }

  async createFork(params: CreateForkParams = {}): Promise<GithubRepo> {
    return this.post<GithubRepo>(`/repos/${this.requireRepo()}/forks`, {
      organization: params.organization,
      name: params.name,
      default_branch_only: params.default_branch_only,
    });
  }

  async listRepoCollaborators(params: ListCollaboratorsParams = {}): Promise<GithubUser[]> {
    return this.get<GithubUser[]>(
      `/repos/${this.requireRepo()}/collaborators${this.qs({ ...params })}`,
    );
  }

  async listRepoHooks(): Promise<GithubHook[]> {
    return this.get<GithubHook[]>(`/repos/${this.requireRepo()}/hooks?per_page=100`);
  }

  async getBranchProtection(branch: string): Promise<GithubBranchProtection> {
    return this.get<GithubBranchProtection>(
      `/repos/${this.requireRepo()}/branches/${encodeURIComponent(branch)}/protection`,
    );
  }

  async createOrUpdateFileContents(
    path: string,
    params: CreateOrUpdateFileContentsParams,
  ): Promise<GithubFileCommitResult> {
    const encPath = path.split('/').map(encodeURIComponent).join('/');
    return this.put<GithubFileCommitResult>(
      `/repos/${this.requireRepo()}/contents/${encPath}`,
      {
        message: params.message,
        content: params.content,
        sha: params.sha,
        branch: params.branch,
        committer: params.committer,
        author: params.author,
      },
    );
  }

  async deleteFile(path: string, params: DeleteFileParams): Promise<GithubFileCommitResult> {
    const encPath = path.split('/').map(encodeURIComponent).join('/');
    return this.request<GithubFileCommitResult>(
      'DELETE',
      `/repos/${this.requireRepo()}/contents/${encPath}`,
      {
        message: params.message,
        sha: params.sha,
        branch: params.branch,
        committer: params.committer,
        author: params.author,
      },
    );
  }

  async listOrgMembers(org: string, params: ListOrgMembersParams = {}): Promise<GithubUser[]> {
    return this.get<GithubUser[]>(
      `/orgs/${encodeURIComponent(org)}/members${this.qs({ ...params })}`,
    );
  }

  async listOrgTeams(
    org: string,
    params: { per_page?: number; page?: number } = {},
  ): Promise<GithubTeam[]> {
    return this.get<GithubTeam[]>(
      `/orgs/${encodeURIComponent(org)}/teams${this.qs({ ...params })}`,
    );
  }

  async listTeamMembers(
    org: string,
    teamSlug: string,
    params: { per_page?: number; page?: number } = {},
  ): Promise<GithubUser[]> {
    return this.get<GithubUser[]>(
      `/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(teamSlug)}/members${this.qs({ ...params })}`,
    );
  }

  async listTeamRepos(
    org: string,
    teamSlug: string,
    params: { per_page?: number; page?: number } = {},
  ): Promise<GithubRepo[]> {
    return this.get<GithubRepo[]>(
      `/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(teamSlug)}/repos${this.qs({ ...params })}`,
    );
  }

  async listGists(params: ListGistsParams = {}): Promise<GithubGist[]> {
    return this.get<GithubGist[]>(`/gists${this.qs({ ...params })}`);
  }

  async getGist(id: string): Promise<GithubGist> {
    return this.get<GithubGist>(`/gists/${encodeURIComponent(id)}`);
  }

  async createPendingPullRequestReview(
    prNumber: number,
    params: { body?: string; commit_id?: string } = {},
  ): Promise<GithubPullReview> {
    return this.post<GithubPullReview>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/reviews`,
      {
        body: params.body,
        commit_id: params.commit_id,
      },
    );
  }

  async addPendingPullRequestReviewComment(
    reviewNodeId: string,
    params: {
      body: string;
      path: string;
      line: number;
      side?: 'LEFT' | 'RIGHT';
      startLine?: number;
      startSide?: 'LEFT' | 'RIGHT';
      subjectType?: 'LINE' | 'FILE';
    },
  ): Promise<{ threadId: string; commentId: string; databaseId: number | null }> {
    const input: Record<string, unknown> = {
      pullRequestReviewId: reviewNodeId,
      body: params.body,
      path: params.path,
      line: params.line,
    };
    if (params.side) input.side = params.side;
    if (params.startLine !== undefined) input.startLine = params.startLine;
    if (params.startSide) input.startSide = params.startSide;
    if (params.subjectType) input.subjectType = params.subjectType;
    const res = await this.graphql<{
      addPullRequestReviewThread: {
        thread: {
          id: string;
          comments: { nodes: Array<{ id: string; databaseId: number | null }> };
        };
      };
    }>(
      `mutation AddPendingReviewThread($input: AddPullRequestReviewThreadInput!) {
         addPullRequestReviewThread(input: $input) {
           thread { id comments(first: 1) { nodes { id databaseId } } }
         }
       }`,
      { input },
    );
    const t = res.addPullRequestReviewThread.thread;
    const c = t.comments.nodes[0];
    return { threadId: t.id, commentId: c?.id ?? '', databaseId: c?.databaseId ?? null };
  }

  async submitPendingPullRequestReview(
    prNumber: number,
    reviewId: number,
    params: { event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body?: string },
  ): Promise<GithubPullReview> {
    return this.post<GithubPullReview>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/reviews/${reviewId}/events`,
      { event: params.event, body: params.body },
    );
  }

  async deletePendingPullRequestReview(
    prNumber: number,
    reviewId: number,
  ): Promise<GithubPullReview> {
    return this.request<GithubPullReview>(
      'DELETE',
      `/repos/${this.requireRepo()}/pulls/${prNumber}/reviews/${reviewId}`,
    );
  }

  async dismissPullRequestReview(
    prNumber: number,
    reviewId: number,
    params: { message: string; event?: 'DISMISS' },
  ): Promise<GithubPullReview> {
    return this.put<GithubPullReview>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/reviews/${reviewId}/dismissals`,
      { message: params.message, event: params.event ?? 'DISMISS' },
    );
  }

  async resolveReviewThread(threadId: string): Promise<{ thread: { id: string; isResolved: boolean } }> {
    const query = `mutation($threadId: ID!) {
      resolveReviewThread(input: {threadId: $threadId}) {
        thread { id isResolved }
      }
    }`;
    const data = await this.graphql<{ resolveReviewThread: { thread: { id: string; isResolved: boolean } } }>(
      query,
      { threadId },
    );
    return data.resolveReviewThread;
  }

  async unresolveReviewThread(threadId: string): Promise<{ thread: { id: string; isResolved: boolean } }> {
    const query = `mutation($threadId: ID!) {
      unresolveReviewThread(input: {threadId: $threadId}) {
        thread { id isResolved }
      }
    }`;
    const data = await this.graphql<{ unresolveReviewThread: { thread: { id: string; isResolved: boolean } } }>(
      query,
      { threadId },
    );
    return data.unresolveReviewThread;
  }

  async listPullRequestReviewThreads(
    prNumber: number,
    params: { first?: number; after?: string } = {},
  ): Promise<{
    threads: Array<{
      id: string;
      isResolved: boolean;
      isOutdated: boolean;
      path: string | null;
      line: number | null;
      commentsTruncated: boolean;
      comments: Array<{
        id: number | null;
        body: string;
        author: { login: string } | null;
        createdAt: string;
      }>;
    }>;
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  }> {
    if (!this.owner || !this.repo) {
      throw new Error(
        'GithubClient: owner and repo are required for repo-scoped calls',
      );
    }
    const { first = 50, after } = params;
    const COMMENTS_PER_THREAD = 50;
    const query = `query($owner: String!, $repo: String!, $prNumber: Int!, $first: Int!, $after: String, $comments: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $prNumber) {
          reviewThreads(first: $first, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes {
              id
              isResolved
              isOutdated
              path
              line
              comments(first: $comments) {
                totalCount
                nodes {
                  databaseId
                  body
                  createdAt
                  author { login }
                }
              }
            }
          }
        }
      }
    }`;
    const data = await this.graphql<{
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: Array<{
              id: string;
              isResolved: boolean;
              isOutdated: boolean;
              path: string | null;
              line: number | null;
              comments: {
                totalCount: number;
                nodes: Array<{
                  databaseId: number | null;
                  body: string;
                  createdAt: string;
                  author: { login: string } | null;
                }>;
              };
            }>;
          };
        } | null;
      };
    }>(query, {
      owner: this.owner,
      repo: this.repo,
      prNumber,
      first,
      after: after ?? null,
      comments: COMMENTS_PER_THREAD,
    });
    const pullRequest = data.repository?.pullRequest;
    if (!pullRequest) {
      throw new GithubApiError(
        `PR #${prNumber} not found in ${this.owner}/${this.repo}`,
        404,
      );
    }
    const reviewThreads = pullRequest.reviewThreads;
    return {
      threads: reviewThreads.nodes.map((n) => ({
        id: n.id,
        isResolved: n.isResolved,
        isOutdated: n.isOutdated,
        path: n.path,
        line: n.line,
        commentsTruncated: n.comments.totalCount > n.comments.nodes.length,
        comments: n.comments.nodes.map((c) => ({
          id: c.databaseId,
          body: c.body,
          author: c.author,
          createdAt: c.createdAt,
        })),
      })),
      pageInfo: reviewThreads.pageInfo,
    };
  }

  async updatePullRequestBranch(
    prNumber: number,
    params: { expected_head_sha?: string } = {},
  ): Promise<{ message?: string; url?: string } | undefined> {
    return this.put<{ message?: string; url?: string } | undefined>(
      `/repos/${this.requireRepo()}/pulls/${prNumber}/update-branch`,
      { expected_head_sha: params.expected_head_sha },
    );
  }

  async requestCopilotReview(prNumber: number): Promise<GithubPullRequest> {
    return this.requestPullRequestReviewers(prNumber, {
      reviewers: ['copilot-pull-request-reviewer[bot]'],
    });
  }

  async getRef(ref: string): Promise<GithubGitRef> {
    const encoded = ref.split('/').map(encodeURIComponent).join('/');
    return this.get<GithubGitRef>(`/repos/${this.requireRepo()}/git/ref/${encoded}`);
  }

  async createRef(params: CreateRefParams): Promise<GithubGitRef> {
    return this.post<GithubGitRef>(
      `/repos/${this.requireRepo()}/git/refs`,
      { ref: params.ref, sha: params.sha },
    );
  }

  async createBranch(branch: string, fromSha: string): Promise<GithubGitRef> {
    return this.createRef({ ref: `refs/heads/${branch}`, sha: fromSha });
  }

  async getTree(treeSha: string, recursive: boolean = false): Promise<GithubGitTree> {
    return this.get<GithubGitTree>(
      `/repos/${this.requireRepo()}/git/trees/${encodeURIComponent(treeSha)}${this.qs({
        recursive: recursive ? 1 : undefined,
      })}`,
    );
  }

  async createTree(params: CreateTreeParams): Promise<GithubGitTree> {
    return this.post<GithubGitTree>(
      `/repos/${this.requireRepo()}/git/trees`,
      { tree: params.tree, base_tree: params.base_tree },
    );
  }

  async createCommit(params: CreateCommitParams): Promise<GithubGitCommit> {
    return this.post<GithubGitCommit>(
      `/repos/${this.requireRepo()}/git/commits`,
      {
        message: params.message,
        tree: params.tree,
        parents: params.parents,
        author: params.author,
        committer: params.committer,
      },
    );
  }

  async updateRef(
    ref: string,
    sha: string,
    force: boolean = false,
  ): Promise<GithubGitRef> {
    const encoded = ref.split('/').map(encodeURIComponent).join('/');
    return this.patch<GithubGitRef>(
      `/repos/${this.requireRepo()}/git/refs/${encoded}`,
      { sha, force },
    );
  }

  async createBlob(
    content: string,
    encoding: 'utf-8' | 'base64' = 'utf-8',
  ): Promise<{ sha: string; url: string }> {
    return this.post<{ sha: string; url: string }>(
      `/repos/${this.requireRepo()}/git/blobs`,
      { content, encoding },
    );
  }

  async pushFiles(params: PushFilesParams): Promise<PushFilesResult> {
    const { branch, message, files } = params;
    if (files.length === 0) {
      throw new Error('pushFiles: files must be non-empty');
    }
    const headRef = await this.getRef(`heads/${branch}`);
    const headSha = headRef.object.sha;
    const headCommit = await this.get<GithubGitCommit>(
      `/repos/${this.requireRepo()}/git/commits/${encodeURIComponent(headSha)}`,
    );
    const baseTreeSha = headCommit.tree.sha;

    const treeEntries: GithubGitTreeItem[] = [];
    for (const f of files) {
      const enc = f.encoding ?? 'utf-8';
      if (enc === 'base64') {
        const blob = await this.createBlob(f.content, 'base64');
        treeEntries.push({
          path: f.path,
          mode: '100644',
          type: 'blob',
          sha: blob.sha,
        });
      } else {
        treeEntries.push({
          path: f.path,
          mode: '100644',
          type: 'blob',
          content: f.content,
        });
      }
    }

    const newTree = await this.createTree({ base_tree: baseTreeSha, tree: treeEntries });
    const newCommit = await this.createCommit({
      message,
      tree: newTree.sha,
      parents: [headSha],
    });

    await this.updateRef(`heads/${branch}`, newCommit.sha, false);

    return {
      commit_sha: newCommit.sha,
      tree_sha: newTree.sha,
      ref_updated: true,
      files_pushed: files.length,
    };
  }

  async listIssueReactions(
    issueNumber: number,
    params: { content?: GithubReactionContent; per_page?: number; page?: number } = {},
  ): Promise<GithubReaction[]> {
    return this.get<GithubReaction[]>(
      `/repos/${this.requireRepo()}/issues/${issueNumber}/reactions${this.qs({ ...params })}`,
    );
  }

  async addIssueReaction(
    issueNumber: number,
    params: AddReactionParams,
  ): Promise<GithubReaction> {
    return this.post<GithubReaction>(
      `/repos/${this.requireRepo()}/issues/${issueNumber}/reactions`,
      { content: params.content },
    );
  }

  async listIssueCommentReactions(
    commentId: number,
    params: { content?: GithubReactionContent; per_page?: number; page?: number } = {},
  ): Promise<GithubReaction[]> {
    return this.get<GithubReaction[]>(
      `/repos/${this.requireRepo()}/issues/comments/${commentId}/reactions${this.qs({ ...params })}`,
    );
  }

  async addIssueCommentReaction(
    commentId: number,
    params: AddReactionParams,
  ): Promise<GithubReaction> {
    return this.post<GithubReaction>(
      `/repos/${this.requireRepo()}/issues/comments/${commentId}/reactions`,
      { content: params.content },
    );
  }

  async listPullRequestReviewCommentReactions(
    commentId: number,
    params: { content?: GithubReactionContent; per_page?: number; page?: number } = {},
  ): Promise<GithubReaction[]> {
    return this.get<GithubReaction[]>(
      `/repos/${this.requireRepo()}/pulls/comments/${commentId}/reactions${this.qs({ ...params })}`,
    );
  }

  async addPullRequestReviewCommentReaction(
    commentId: number,
    params: AddReactionParams,
  ): Promise<GithubReaction> {
    return this.post<GithubReaction>(
      `/repos/${this.requireRepo()}/pulls/comments/${commentId}/reactions`,
      { content: params.content },
    );
  }

  async createRepository(params: CreateRepositoryParams): Promise<GithubRepo> {
    const { org, ...body } = params;
    const path = org
      ? `/orgs/${encodeURIComponent(org)}/repos`
      : '/user/repos';
    return this.post<GithubRepo>(path, body);
  }

  async getLabel(name: string): Promise<GithubLabel> {
    return this.get<GithubLabel>(
      `/repos/${this.requireRepo()}/labels/${encodeURIComponent(name)}`,
    );
  }

  async getTag(tag: string): Promise<GithubGitRef> {
    return this.getRef(`tags/${tag}`);
  }

  async getLatestRelease(): Promise<GithubRelease> {
    return this.get<GithubRelease>(
      `/repos/${this.requireRepo()}/releases/latest`,
    );
  }

  async listReleaseAssets(
    releaseId: number,
    params: { per_page?: number; page?: number } = {},
  ): Promise<GithubReleaseAsset[]> {
    return this.get<GithubReleaseAsset[]>(
      `/repos/${this.requireRepo()}/releases/${releaseId}/assets${this.qs({ ...params })}`,
    );
  }

  async listSubIssues(
    issueNumber: number,
    params: { per_page?: number; page?: number } = {},
  ): Promise<GithubIssue[]> {
    return this.get<GithubIssue[]>(
      `/repos/${this.requireRepo()}/issues/${issueNumber}/sub_issues${this.qs({ ...params })}`,
    );
  }

  async addSubIssue(
    issueNumber: number,
    params: AddSubIssueParams,
  ): Promise<GithubIssue> {
    return this.post<GithubIssue>(
      `/repos/${this.requireRepo()}/issues/${issueNumber}/sub_issues`,
      { sub_issue_id: params.sub_issue_id, replace_parent: params.replace_parent },
    );
  }

  private async get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  private async post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('POST', path, body);
  }

  private async put<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PUT', path, body);
  }

  private async patch<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PATCH', path, body);
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Cindy (+https://cindy.app)',
    };
    const init: RequestInit = { method, headers };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const res = await fetchWithSafeRedirect(url, init, undefined, this.fetchImpl);

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GithubApiError(
        `GitHub ${method} ${path} failed: ${res.status}`,
        res.status,
        text,
      );
    }

    if (res.status === 204 || res.status === 205) return undefined as T;
    const contentLength = res.headers.get('content-length');
    if (contentLength === '0') return undefined as T;
    const text = await res.text();
    if (text.length === 0) return undefined as T;
    return JSON.parse(text) as T;
  }

  private async requestRedirectUrl(method: string, path: string): Promise<string | null> {
    const url = `${this.baseUrl}${path}`;
    const res = await this.fetchImpl(url, {
      method,
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'Cindy (+https://cindy.app)',
      },
    });
    if (res.status >= 300 && res.status < 400) {
      return res.headers.get('Location');
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GithubApiError(
        `GitHub ${method} ${path} failed: ${res.status}`,
        res.status,
        text,
      );
    }
    return null;
  }
}
