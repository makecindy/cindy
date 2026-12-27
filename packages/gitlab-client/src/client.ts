import type {
  GitlabClientConfig,
  GitlabIssue,
  GitlabNote,
  GitlabMergeRequest,
  GitlabLabel,
  GitlabBranch,
  GitlabUser,
  GitlabEvent,
  GitlabCommit,
  GitlabCommitDiff,
  GitlabProject,
  GitlabPipeline,
  GitlabJob,
  GitlabTreeItem,
  GitlabTag,
  GitlabCompareResult,
  GitlabMergeRequestChanges,
  ListIssuesParams,
  CreateIssueParams,
  UpdateIssueParams,
  CreateMergeRequestParams,
  ListMergeRequestsParams,
  ListCommitsParams,
  ListEventsParams,
  SearchParams,
  ListProjectsParams,
  ListPipelinesParams,
  CompareRefsParams,
  ListTagsParams,
  MergeMergeRequestParams,
  ListGroupProjectsParams,
  GitlabMilestone,
  GitlabMember,
  GitlabProjectHook,
  GitlabProjectVariable,
  GitlabEnvironment,
  GitlabDeployment,
  GitlabPipelineSchedule,
  GitlabDiscussion,
  GitlabMergeRequestApprovals,
  GitlabProtectedBranch,
  GitlabWikiPage,
  GitlabSnippet,
  GitlabRelease,
  GitlabFileCommitResult,
  GitlabRepositoryArchiveDescriptor,
  CreateOrUpdateFileParams,
  DeleteFileParams,
  UpdateMergeRequestParams,
  CreateMergeRequestDiscussionParams,
  ListMilestonesParams,
  ListMembersParams,
  ListEnvironmentsParams,
  ListDeploymentsParams,
  ListReleasesParams,
  ForkProjectParams,
  ListGroupIssuesParams,
  ListGroupMergeRequestsParams,
  GitlabDraftNote,
  CreateDraftNoteParams,
  UpdateDraftNoteParams,
  CommitActionsParams,
  GitlabRepositoryCommit,
  CreateBranchParams,
  CreateTagParams,
  GitlabRepoTag,
  CreateProjectParams,
  GitlabIssueLink,
  CreateIssueLinkParams,
  GitlabAwardEmoji,
  GitlabProjectUpload,
} from './types.js';
import { GitlabApiError } from './types.js';
import { assertSafeBaseUrl, fetchWithSafeRedirect } from './http-safety.js';

function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x2f) end -= 1;
  return s.slice(0, end);
}

export class GitlabClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly projectId: string | null;
  private readonly fetchImpl: typeof fetch;

  constructor(config: GitlabClientConfig) {
    this.baseUrl = trimTrailingSlashes(config.baseUrl);
    assertSafeBaseUrl(this.baseUrl, { allowInsecureHttp: true });
    this.token = config.token;
    this.projectId = config.projectPath
      ? encodeURIComponent(config.projectPath)
      : null;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private requireProject(): string {
    if (!this.projectId) {
      throw new Error(
        'GitlabClient: projectPath is required for project-scoped calls',
      );
    }
    return this.projectId;
  }

  private qs(
    params: Record<string, string | number | boolean | ReadonlyArray<string | number> | undefined>,
  ): string {
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v)) {
        if (v.length === 0) continue;
        const arrayKey = k.endsWith('[]') ? k : `${k}[]`;
        for (const item of v) {
          if (item === undefined || item === null || item === '') continue;
          usp.append(arrayKey, String(item));
        }
        continue;
      }
      usp.set(k, String(v));
    }
    const s = usp.toString();
    return s ? `?${s}` : '';
  }

  async listIssues(params: ListIssuesParams = {}): Promise<GitlabIssue[]> {
    return this.get<GitlabIssue[]>(
      `/projects/${this.requireProject()}/issues${this.qs({ ...params })}`,
    );
  }

  async getIssue(iid: number): Promise<GitlabIssue> {
    return this.get<GitlabIssue>(`/projects/${this.requireProject()}/issues/${iid}`);
  }

  async getIssueComments(iid: number): Promise<GitlabNote[]> {
    const notes = await this.get<GitlabNote[]>(
      `/projects/${this.requireProject()}/issues/${iid}/notes?sort=asc&per_page=100`,
    );
    return notes.filter((n) => !n.system);
  }

  async addIssueComment(iid: number, body: string): Promise<GitlabNote> {
    return this.post<GitlabNote>(
      `/projects/${this.requireProject()}/issues/${iid}/notes`,
      { body },
    );
  }

  async updateIssueLabels(
    iid: number,
    addLabels: string[],
    removeLabels: string[],
  ): Promise<GitlabIssue> {
    const payload: Record<string, string> = {};
    if (addLabels.length > 0) payload.add_labels = addLabels.join(',');
    if (removeLabels.length > 0) payload.remove_labels = removeLabels.join(',');
    return this.put<GitlabIssue>(
      `/projects/${this.requireProject()}/issues/${iid}`,
      payload,
    );
  }

  async createIssue(params: CreateIssueParams): Promise<GitlabIssue> {
    return this.post<GitlabIssue>(`/projects/${this.requireProject()}/issues`, {
      title: params.title,
      description: params.description,
      labels: params.labels,
      assignee_ids: params.assignee_ids,
    });
  }

  async updateIssue(iid: number, params: UpdateIssueParams): Promise<GitlabIssue> {
    return this.put<GitlabIssue>(
      `/projects/${this.requireProject()}/issues/${iid}`,
      {
        title: params.title,
        description: params.description,
        labels: params.labels,
        add_labels: params.add_labels,
        remove_labels: params.remove_labels,
        assignee_ids: params.assignee_ids,
        state_event: params.state_event,
      },
    );
  }

  async createMergeRequest(params: CreateMergeRequestParams): Promise<GitlabMergeRequest> {
    let title = params.title;
    if (params.draft && !/^(draft|wip):/i.test(title)) {
      title = `Draft: ${title}`;
    }
    return this.post<GitlabMergeRequest>(
      `/projects/${this.requireProject()}/merge_requests`,
      {
        source_branch: params.sourceBranch,
        target_branch: params.targetBranch,
        title,
        description: params.description,
      },
    );
  }

  async listMergeRequests(params: ListMergeRequestsParams = {}): Promise<GitlabMergeRequest[]> {
    return this.get<GitlabMergeRequest[]>(
      `/projects/${this.requireProject()}/merge_requests${this.qs({ ...params })}`,
    );
  }

  async getMergeRequest(iid: number): Promise<GitlabMergeRequest> {
    return this.get<GitlabMergeRequest>(
      `/projects/${this.requireProject()}/merge_requests/${iid}`,
    );
  }

  async getMergeRequestComments(iid: number): Promise<GitlabNote[]> {
    const notes = await this.get<GitlabNote[]>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/notes?sort=asc&per_page=100`,
    );
    return notes.filter((n) => !n.system);
  }

  async addMergeRequestComment(iid: number, body: string): Promise<GitlabNote> {
    return this.post<GitlabNote>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/notes`,
      { body },
    );
  }

  async listMergeRequestCommits(
    iid: number,
    params: { per_page?: number; page?: number } = {},
  ): Promise<GitlabCommit[]> {
    return this.get<GitlabCommit[]>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/commits${this.qs({ ...params })}`,
    );
  }

  async listMergeRequestChanges(iid: number): Promise<GitlabMergeRequestChanges> {
    return this.get<GitlabMergeRequestChanges>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/changes`,
    );
  }

  async mergeMergeRequest(
    iid: number,
    params: MergeMergeRequestParams = {},
  ): Promise<GitlabMergeRequest> {
    return this.put<GitlabMergeRequest>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/merge`,
      {
        merge_commit_message: params.merge_commit_message,
        squash: params.squash,
        should_remove_source_branch: params.should_remove_source_branch,
        sha: params.sha,
      },
    );
  }

  async listMergeRequestsGlobally(
    params: ListMergeRequestsParams = {},
  ): Promise<GitlabMergeRequest[]> {
    return this.get<GitlabMergeRequest[]>(`/merge_requests${this.qs({ ...params })}`);
  }

  async listLabels(): Promise<GitlabLabel[]> {
    return this.get<GitlabLabel[]>(
      `/projects/${this.requireProject()}/labels?per_page=100`,
    );
  }

  async listBranches(): Promise<GitlabBranch[]> {
    return this.get<GitlabBranch[]>(
      `/projects/${this.requireProject()}/repository/branches?per_page=100`,
    );
  }

  async ensureLabels(names: string[]): Promise<void> {
    const existing = await this.listLabels();
    const existingNames = new Set(existing.map((l) => l.name));
    for (const name of names) {
      if (existingNames.has(name)) continue;
      try {
        await this.post(`/projects/${this.requireProject()}/labels`, {
          name,
          color: '#428BCA',
        });
      } catch (err) {
        if (err instanceof GitlabApiError && err.status === 409) continue;
        throw err;
      }
    }
  }

  async listRepositoryTree(
    params: {
      path?: string;
      ref?: string;
      recursive?: boolean;
      per_page?: number;
      page?: number;
    } = {},
  ): Promise<GitlabTreeItem[]> {
    return this.get<GitlabTreeItem[]>(
      `/projects/${this.requireProject()}/repository/tree${this.qs({ ...params })}`,
    );
  }

  async getFileRaw(path: string, ref?: string): Promise<string> {
    const encPath = encodeURIComponent(path);
    return this.requestRaw(
      'GET',
      `/projects/${this.requireProject()}/repository/files/${encPath}/raw${this.qs({ ref })}`,
    );
  }

  async listCommits(params: ListCommitsParams = {}): Promise<GitlabCommit[]> {
    return this.get<GitlabCommit[]>(
      `/projects/${this.requireProject()}/repository/commits${this.qs({ ...params })}`,
    );
  }

  async getCommit(sha: string, params: { stats?: boolean } = {}): Promise<GitlabCommit> {
    return this.get<GitlabCommit>(
      `/projects/${this.requireProject()}/repository/commits/${sha}${this.qs({ ...params })}`,
    );
  }

  async getCommitDiff(sha: string): Promise<GitlabCommitDiff[]> {
    return this.get<GitlabCommitDiff[]>(
      `/projects/${this.requireProject()}/repository/commits/${sha}/diff`,
    );
  }

  async compareRefs(params: CompareRefsParams): Promise<GitlabCompareResult> {
    return this.get<GitlabCompareResult>(
      `/projects/${this.requireProject()}/repository/compare${this.qs({
        from: params.from,
        to: params.to,
        straight: params.straight,
      })}`,
    );
  }

  async listTags(params: ListTagsParams = {}): Promise<GitlabTag[]> {
    return this.get<GitlabTag[]>(
      `/projects/${this.requireProject()}/repository/tags${this.qs({ ...params })}`,
    );
  }

  async listEvents(params: ListEventsParams = {}): Promise<GitlabEvent[]> {
    return this.get<GitlabEvent[]>(`/events${this.qs({ ...params })}`);
  }

  async listUserEvents(
    userIdOrUsername: string | number,
    params: ListEventsParams = {},
  ): Promise<GitlabEvent[]> {
    let userId: string | number = userIdOrUsername;
    if (typeof userIdOrUsername === 'string' && !/^\d+$/.test(userIdOrUsername)) {
      const user = await this.getUserByUsername(userIdOrUsername);
      if (!user) {
        throw new GitlabApiError(
          `GitLab user not found: ${userIdOrUsername}`,
          404,
          `No user with username '${userIdOrUsername}' visible to the current token.`,
        );
      }
      userId = user.id;
    }
    return this.get<GitlabEvent[]>(
      `/users/${encodeURIComponent(String(userId))}/events${this.qs({ ...params })}`,
    );
  }

  async listProjectEvents(params: ListEventsParams = {}): Promise<GitlabEvent[]> {
    return this.get<GitlabEvent[]>(
      `/projects/${this.requireProject()}/events${this.qs({ ...params })}`,
    );
  }

  async searchGlobally(params: SearchParams): Promise<unknown[]> {
    return this.get<unknown[]>(`/search${this.qs({ ...params })}`);
  }

  async searchInProject(params: SearchParams): Promise<unknown[]> {
    return this.get<unknown[]>(
      `/projects/${this.requireProject()}/search${this.qs({ ...params })}`,
    );
  }

  async listProjects(params: ListProjectsParams = {}): Promise<GitlabProject[]> {
    return this.get<GitlabProject[]>(`/projects${this.qs({ ...params })}`);
  }

  async getProject(): Promise<GitlabProject> {
    return this.get<GitlabProject>(`/projects/${this.requireProject()}`);
  }

  async listGroupProjects(
    groupIdOrPath: string | number,
    params: ListGroupProjectsParams = {},
  ): Promise<GitlabProject[]> {
    const gid = encodeURIComponent(String(groupIdOrPath));
    return this.get<GitlabProject[]>(
      `/groups/${gid}/projects${this.qs({ ...params })}`,
    );
  }

  async searchUsers(query: string, params: { per_page?: number } = {}): Promise<GitlabUser[]> {
    return this.get<GitlabUser[]>(
      `/users${this.qs({ search: query, per_page: params.per_page })}`,
    );
  }

  async getUserByUsername(username: string): Promise<GitlabUser | null> {
    const users = await this.get<GitlabUser[]>(
      `/users${this.qs({ username })}`,
    );
    return users[0] ?? null;
  }

  async listPipelines(params: ListPipelinesParams = {}): Promise<GitlabPipeline[]> {
    return this.get<GitlabPipeline[]>(
      `/projects/${this.requireProject()}/pipelines${this.qs({ ...params })}`,
    );
  }

  async getPipeline(pipelineId: number): Promise<GitlabPipeline> {
    return this.get<GitlabPipeline>(
      `/projects/${this.requireProject()}/pipelines/${pipelineId}`,
    );
  }

  async listPipelineJobs(
    pipelineId: number,
    params: { scope?: string; per_page?: number; page?: number } = {},
  ): Promise<GitlabJob[]> {
    return this.get<GitlabJob[]>(
      `/projects/${this.requireProject()}/pipelines/${pipelineId}/jobs${this.qs({ ...params })}`,
    );
  }

  async getCurrentUser(): Promise<GitlabUser> {
    return this.get<GitlabUser>('/user');
  }

  async updateMergeRequest(
    iid: number,
    params: UpdateMergeRequestParams,
  ): Promise<GitlabMergeRequest> {
    return this.put<GitlabMergeRequest>(
      `/projects/${this.requireProject()}/merge_requests/${iid}`,
      {
        title: params.title,
        description: params.description,
        state_event: params.state_event,
        labels: params.labels,
        add_labels: params.add_labels,
        remove_labels: params.remove_labels,
        assignee_ids: params.assignee_ids,
        reviewer_ids: params.reviewer_ids,
        target_branch: params.target_branch,
        milestone_id: params.milestone_id,
        remove_source_branch: params.remove_source_branch,
        squash: params.squash,
        discussion_locked: params.discussion_locked,
      },
    );
  }

  async listMergeRequestDiscussions(iid: number): Promise<GitlabDiscussion[]> {
    return this.get<GitlabDiscussion[]>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/discussions?per_page=100`,
    );
  }

  async createMergeRequestDiscussion(
    iid: number,
    params: CreateMergeRequestDiscussionParams,
  ): Promise<GitlabDiscussion> {
    return this.post<GitlabDiscussion>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/discussions`,
      {
        body: params.body,
        position: params.position,
        commit_id: params.commit_id,
        created_at: params.created_at,
      },
    );
  }

  async resolveMergeRequestDiscussion(
    iid: number,
    discussionId: string,
    resolved: boolean,
  ): Promise<GitlabDiscussion> {
    return this.put<GitlabDiscussion>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/discussions/${encodeURIComponent(discussionId)}`,
      { resolved },
    );
  }

  async listMergeRequestApprovals(iid: number): Promise<GitlabMergeRequestApprovals> {
    return this.get<GitlabMergeRequestApprovals>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/approvals`,
    );
  }

  async approveMergeRequest(iid: number, sha?: string): Promise<GitlabMergeRequestApprovals> {
    return this.post<GitlabMergeRequestApprovals>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/approve`,
      sha ? { sha } : {},
    );
  }

  async unapproveMergeRequest(iid: number): Promise<void> {
    await this.post<void>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/unapprove`,
      {},
    );
  }

  async listMergeRequestPipelines(iid: number): Promise<GitlabPipeline[]> {
    return this.get<GitlabPipeline[]>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/pipelines`,
    );
  }

  async listIssueRelatedMergeRequests(iid: number): Promise<GitlabMergeRequest[]> {
    return this.get<GitlabMergeRequest[]>(
      `/projects/${this.requireProject()}/issues/${iid}/related_merge_requests`,
    );
  }

  async listProjectMilestones(params: ListMilestonesParams = {}): Promise<GitlabMilestone[]> {
    return this.get<GitlabMilestone[]>(
      `/projects/${this.requireProject()}/milestones${this.qs({
        state: params.state,
        search: params.search,
        per_page: params.per_page,
        page: params.page,
      })}`,
    );
  }

  async listGroupMilestones(
    groupIdOrPath: string | number,
    params: ListMilestonesParams = {},
  ): Promise<GitlabMilestone[]> {
    const gid = encodeURIComponent(String(groupIdOrPath));
    return this.get<GitlabMilestone[]>(
      `/groups/${gid}/milestones${this.qs({
        state: params.state,
        search: params.search,
        per_page: params.per_page,
        page: params.page,
      })}`,
    );
  }

  async listProjectMembers(params: ListMembersParams = {}): Promise<GitlabMember[]> {
    return this.get<GitlabMember[]>(
      `/projects/${this.requireProject()}/members${this.qs({
        query: params.query,
        per_page: params.per_page,
        page: params.page,
      })}`,
    );
  }

  async listGroupMembers(
    groupIdOrPath: string | number,
    params: ListMembersParams = {},
  ): Promise<GitlabMember[]> {
    const gid = encodeURIComponent(String(groupIdOrPath));
    return this.get<GitlabMember[]>(
      `/groups/${gid}/members${this.qs({
        query: params.query,
        per_page: params.per_page,
        page: params.page,
      })}`,
    );
  }

  async listProjectHooks(): Promise<GitlabProjectHook[]> {
    return this.get<GitlabProjectHook[]>(
      `/projects/${this.requireProject()}/hooks?per_page=100`,
    );
  }

  async listProjectVariables(): Promise<GitlabProjectVariable[]> {
    return this.get<GitlabProjectVariable[]>(
      `/projects/${this.requireProject()}/variables?per_page=100`,
    );
  }

  async listProjectEnvironments(
    params: ListEnvironmentsParams = {},
  ): Promise<GitlabEnvironment[]> {
    return this.get<GitlabEnvironment[]>(
      `/projects/${this.requireProject()}/environments${this.qs({ ...params })}`,
    );
  }

  async listProjectDeployments(
    params: ListDeploymentsParams = {},
  ): Promise<GitlabDeployment[]> {
    return this.get<GitlabDeployment[]>(
      `/projects/${this.requireProject()}/deployments${this.qs({ ...params })}`,
    );
  }

  async listProjectForks(
    params: { per_page?: number; page?: number } = {},
  ): Promise<GitlabProject[]> {
    return this.get<GitlabProject[]>(
      `/projects/${this.requireProject()}/forks${this.qs({ ...params })}`,
    );
  }

  async listPipelineSchedules(): Promise<GitlabPipelineSchedule[]> {
    return this.get<GitlabPipelineSchedule[]>(
      `/projects/${this.requireProject()}/pipeline_schedules?per_page=100`,
    );
  }

  async getJobLog(jobId: number): Promise<string> {
    return this.requestRaw(
      'GET',
      `/projects/${this.requireProject()}/jobs/${jobId}/trace`,
    );
  }

  async retryJob(jobId: number): Promise<GitlabJob> {
    return this.post<GitlabJob>(
      `/projects/${this.requireProject()}/jobs/${jobId}/retry`,
      {},
    );
  }

  async cancelJob(jobId: number): Promise<GitlabJob> {
    return this.post<GitlabJob>(
      `/projects/${this.requireProject()}/jobs/${jobId}/cancel`,
      {},
    );
  }

  getRepositoryArchiveUrl(
    params: { sha?: string; format?: 'zip' | 'tar.gz' | 'tar.bz2' | 'tar' | 'tb2' | 'tbz' | 'tbz2' | 'tb' } = {},
  ): GitlabRepositoryArchiveDescriptor {
    const project = this.requireProject();
    const format = params.format ?? 'zip';
    const qs = this.qs({ sha: params.sha });
    const url = `${this.baseUrl}/api/v4/projects/${project}/repository/archive.${format}${qs}`;
    return {
      url,
      header: { 'PRIVATE-TOKEN': '***' },
      note:
        'Add the real PRIVATE-TOKEN header when downloading; the URL itself does not include the token.',
    };
  }

  async createFile(
    path: string,
    params: CreateOrUpdateFileParams,
  ): Promise<GitlabFileCommitResult> {
    const encPath = encodeURIComponent(path);
    return this.post<GitlabFileCommitResult>(
      `/projects/${this.requireProject()}/repository/files/${encPath}`,
      {
        branch: params.branch,
        content: params.content,
        commit_message: params.commit_message,
        encoding: params.encoding,
        author_email: params.author_email,
        author_name: params.author_name,
        start_branch: params.start_branch,
        last_commit_id: params.last_commit_id,
      },
    );
  }

  async updateFile(
    path: string,
    params: CreateOrUpdateFileParams,
  ): Promise<GitlabFileCommitResult> {
    const encPath = encodeURIComponent(path);
    return this.put<GitlabFileCommitResult>(
      `/projects/${this.requireProject()}/repository/files/${encPath}`,
      {
        branch: params.branch,
        content: params.content,
        commit_message: params.commit_message,
        encoding: params.encoding,
        author_email: params.author_email,
        author_name: params.author_name,
        start_branch: params.start_branch,
        last_commit_id: params.last_commit_id,
      },
    );
  }

  async deleteFile(
    path: string,
    params: DeleteFileParams,
  ): Promise<GitlabFileCommitResult> {
    const encPath = encodeURIComponent(path);
    return this.request<GitlabFileCommitResult>(
      'DELETE',
      `/projects/${this.requireProject()}/repository/files/${encPath}`,
      {
        branch: params.branch,
        commit_message: params.commit_message,
        author_email: params.author_email,
        author_name: params.author_name,
        start_branch: params.start_branch,
        last_commit_id: params.last_commit_id,
      },
    );
  }

  async listGroupIssues(
    groupIdOrPath: string | number,
    params: ListGroupIssuesParams = {},
  ): Promise<GitlabIssue[]> {
    const gid = encodeURIComponent(String(groupIdOrPath));
    return this.get<GitlabIssue[]>(`/groups/${gid}/issues${this.qs({ ...params })}`);
  }

  async listGroupMergeRequests(
    groupIdOrPath: string | number,
    params: ListGroupMergeRequestsParams = {},
  ): Promise<GitlabMergeRequest[]> {
    const gid = encodeURIComponent(String(groupIdOrPath));
    return this.get<GitlabMergeRequest[]>(
      `/groups/${gid}/merge_requests${this.qs({ ...params })}`,
    );
  }

  async listWikiPages(params: { with_content?: boolean } = {}): Promise<GitlabWikiPage[]> {
    return this.get<GitlabWikiPage[]>(
      `/projects/${this.requireProject()}/wikis${this.qs({ ...params })}`,
    );
  }

  async getWikiPage(slug: string): Promise<GitlabWikiPage> {
    return this.get<GitlabWikiPage>(
      `/projects/${this.requireProject()}/wikis/${encodeURIComponent(slug)}`,
    );
  }

  async listSnippets(): Promise<GitlabSnippet[]> {
    return this.get<GitlabSnippet[]>(
      `/projects/${this.requireProject()}/snippets?per_page=100`,
    );
  }

  async getSnippet(snippetId: number): Promise<GitlabSnippet> {
    return this.get<GitlabSnippet>(
      `/projects/${this.requireProject()}/snippets/${snippetId}`,
    );
  }

  async listReleases(params: ListReleasesParams = {}): Promise<GitlabRelease[]> {
    return this.get<GitlabRelease[]>(
      `/projects/${this.requireProject()}/releases${this.qs({ ...params })}`,
    );
  }

  async getRelease(tagName: string): Promise<GitlabRelease> {
    return this.get<GitlabRelease>(
      `/projects/${this.requireProject()}/releases/${encodeURIComponent(tagName)}`,
    );
  }

  async listProjectProtectedBranches(): Promise<GitlabProtectedBranch[]> {
    return this.get<GitlabProtectedBranch[]>(
      `/projects/${this.requireProject()}/protected_branches?per_page=100`,
    );
  }

  async forkProject(params: ForkProjectParams = {}): Promise<GitlabProject> {
    return this.post<GitlabProject>(`/projects/${this.requireProject()}/fork`, {
      namespace: params.namespace,
      namespace_id: params.namespace_id,
      namespace_path: params.namespace_path,
      name: params.name,
      path: params.path,
      description: params.description,
      visibility: params.visibility,
    });
  }

  async starProject(): Promise<GitlabProject> {
    return this.post<GitlabProject>(`/projects/${this.requireProject()}/star`, {});
  }

  async unstarProject(): Promise<GitlabProject> {
    return this.post<GitlabProject>(`/projects/${this.requireProject()}/unstar`, {});
  }

  async listDraftNotes(iid: number): Promise<GitlabDraftNote[]> {
    return this.get<GitlabDraftNote[]>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/draft_notes`,
    );
  }

  async createDraftNote(
    iid: number,
    params: CreateDraftNoteParams,
  ): Promise<GitlabDraftNote> {
    return this.post<GitlabDraftNote>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/draft_notes`,
      {
        note: params.note,
        position: params.position,
        resolve_discussion: params.resolve_discussion,
        in_reply_to_discussion_id: params.in_reply_to_discussion_id,
      },
    );
  }

  async updateDraftNote(
    iid: number,
    draftNoteId: number,
    params: UpdateDraftNoteParams,
  ): Promise<GitlabDraftNote> {
    return this.put<GitlabDraftNote>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/draft_notes/${draftNoteId}`,
      {
        note: params.note,
        position: params.position,
      },
    );
  }

  async publishDraftNote(iid: number, draftNoteId: number): Promise<void> {
    await this.put<void>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/draft_notes/${draftNoteId}/publish`,
      {},
    );
  }

  async bulkPublishDraftNotes(iid: number): Promise<void> {
    await this.post<void>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/draft_notes/bulk_publish`,
      {},
    );
  }

  async deleteDraftNote(iid: number, draftNoteId: number): Promise<void> {
    await this.request<void>(
      'DELETE',
      `/projects/${this.requireProject()}/merge_requests/${iid}/draft_notes/${draftNoteId}`,
    );
  }

  async commitMultipleFiles(
    params: CommitActionsParams,
  ): Promise<GitlabRepositoryCommit> {
    return this.post<GitlabRepositoryCommit>(
      `/projects/${this.requireProject()}/repository/commits`,
      {
        branch: params.branch,
        commit_message: params.commit_message,
        actions: params.actions,
        start_branch: params.start_branch,
        start_sha: params.start_sha,
        author_email: params.author_email,
        author_name: params.author_name,
        stats: params.stats,
      },
    );
  }

  async createBranch(params: CreateBranchParams): Promise<GitlabBranch> {
    return this.post<GitlabBranch>(
      `/projects/${this.requireProject()}/repository/branches`,
      { branch: params.branch, ref: params.ref },
    );
  }

  async deleteBranch(branch: string): Promise<void> {
    await this.request<void>(
      'DELETE',
      `/projects/${this.requireProject()}/repository/branches/${encodeURIComponent(branch)}`,
    );
  }

  async getBranch(branch: string): Promise<GitlabBranch> {
    return this.get<GitlabBranch>(
      `/projects/${this.requireProject()}/repository/branches/${encodeURIComponent(branch)}`,
    );
  }

  async createTag(params: CreateTagParams): Promise<GitlabRepoTag> {
    return this.post<GitlabRepoTag>(
      `/projects/${this.requireProject()}/repository/tags`,
      {
        tag_name: params.tag_name,
        ref: params.ref,
        message: params.message,
        release_description: params.release_description,
      },
    );
  }

  async deleteTag(tagName: string): Promise<void> {
    await this.request<void>(
      'DELETE',
      `/projects/${this.requireProject()}/repository/tags/${encodeURIComponent(tagName)}`,
    );
  }

  async getTag(tagName: string): Promise<GitlabRepoTag> {
    return this.get<GitlabRepoTag>(
      `/projects/${this.requireProject()}/repository/tags/${encodeURIComponent(tagName)}`,
    );
  }

  async getLabel(labelIdOrName: string | number): Promise<GitlabLabel> {
    const seg = encodeURIComponent(String(labelIdOrName));
    return this.get<GitlabLabel>(
      `/projects/${this.requireProject()}/labels/${seg}`,
    );
  }

  async rebaseMergeRequest(
    iid: number,
    params: { skip_ci?: boolean } = {},
  ): Promise<{ rebase_in_progress: boolean }> {
    return this.put<{ rebase_in_progress: boolean }>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/rebase`,
      params.skip_ci !== undefined ? { skip_ci: params.skip_ci } : {},
    );
  }

  async listIssueAwardEmoji(iid: number): Promise<GitlabAwardEmoji[]> {
    return this.get<GitlabAwardEmoji[]>(
      `/projects/${this.requireProject()}/issues/${iid}/award_emoji`,
    );
  }

  async addIssueAwardEmoji(iid: number, name: string): Promise<GitlabAwardEmoji> {
    return this.post<GitlabAwardEmoji>(
      `/projects/${this.requireProject()}/issues/${iid}/award_emoji`,
      { name },
    );
  }

  async removeIssueAwardEmoji(iid: number, awardId: number): Promise<void> {
    await this.request<void>(
      'DELETE',
      `/projects/${this.requireProject()}/issues/${iid}/award_emoji/${awardId}`,
    );
  }

  async listMergeRequestAwardEmoji(iid: number): Promise<GitlabAwardEmoji[]> {
    return this.get<GitlabAwardEmoji[]>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/award_emoji`,
    );
  }

  async addMergeRequestAwardEmoji(
    iid: number,
    name: string,
  ): Promise<GitlabAwardEmoji> {
    return this.post<GitlabAwardEmoji>(
      `/projects/${this.requireProject()}/merge_requests/${iid}/award_emoji`,
      { name },
    );
  }

  async removeMergeRequestAwardEmoji(
    iid: number,
    awardId: number,
  ): Promise<void> {
    await this.request<void>(
      'DELETE',
      `/projects/${this.requireProject()}/merge_requests/${iid}/award_emoji/${awardId}`,
    );
  }

  async listNoteAwardEmoji(
    noteable: 'issues' | 'merge_requests',
    iid: number,
    noteId: number,
  ): Promise<GitlabAwardEmoji[]> {
    return this.get<GitlabAwardEmoji[]>(
      `/projects/${this.requireProject()}/${noteable}/${iid}/notes/${noteId}/award_emoji`,
    );
  }

  async addNoteAwardEmoji(
    noteable: 'issues' | 'merge_requests',
    iid: number,
    noteId: number,
    name: string,
  ): Promise<GitlabAwardEmoji> {
    return this.post<GitlabAwardEmoji>(
      `/projects/${this.requireProject()}/${noteable}/${iid}/notes/${noteId}/award_emoji`,
      { name },
    );
  }

  async removeNoteAwardEmoji(
    noteable: 'issues' | 'merge_requests',
    iid: number,
    noteId: number,
    awardId: number,
  ): Promise<void> {
    await this.request<void>(
      'DELETE',
      `/projects/${this.requireProject()}/${noteable}/${iid}/notes/${noteId}/award_emoji/${awardId}`,
    );
  }

  async createProject(params: CreateProjectParams): Promise<GitlabProject> {
    return this.post<GitlabProject>('/projects', {
      name: params.name,
      path: params.path,
      namespace_id: params.namespace_id,
      description: params.description,
      visibility: params.visibility,
      initialize_with_readme: params.initialize_with_readme,
      default_branch: params.default_branch,
    });
  }

  async listIssueLinks(iid: number): Promise<GitlabIssueLink[]> {
    return this.get<GitlabIssueLink[]>(
      `/projects/${this.requireProject()}/issues/${iid}/links`,
    );
  }

  async createIssueLink(
    iid: number,
    params: CreateIssueLinkParams,
  ): Promise<GitlabIssueLink> {
    return this.post<GitlabIssueLink>(
      `/projects/${this.requireProject()}/issues/${iid}/links`,
      {
        target_project_id: params.target_project_id,
        target_issue_iid: params.target_issue_iid,
        link_type: params.link_type,
      },
    );
  }

  async deleteIssueLink(iid: number, linkId: number): Promise<GitlabIssueLink> {
    return this.request<GitlabIssueLink>(
      'DELETE',
      `/projects/${this.requireProject()}/issues/${iid}/links/${linkId}`,
    );
  }

  async uploadProjectFile(
    file: Uint8Array | ArrayBuffer | Blob,
    params: { filename: string; contentType?: string },
  ): Promise<GitlabProjectUpload> {
    const url = `${this.baseUrl}/api/v4/projects/${this.requireProject()}/uploads`;
    const form = new FormData();
    const blob =
      file instanceof Blob
        ? params.contentType
          ? new Blob([file], { type: params.contentType })
          : file
        : new Blob([file as BlobPart], {
            type: params.contentType ?? 'application/octet-stream',
          });
    form.append('file', blob, params.filename);

    const res = await fetchWithSafeRedirect(
      url,
      {
        method: 'POST',
        headers: { 'PRIVATE-TOKEN': this.token },
        body: form,
      },
      undefined,
      this.fetchImpl,
      'fetch',
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GitlabApiError(
        `GitLab POST /projects/:id/uploads failed: ${res.status}`,
        res.status,
        text,
      );
    }
    const text = await res.text();
    return JSON.parse(text) as GitlabProjectUpload;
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

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const url = `${this.baseUrl}/api/v4${path}`;
    const headers: Record<string, string> = {
      'PRIVATE-TOKEN': this.token,
    };
    const init: RequestInit = { method, headers };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const res = await fetchWithSafeRedirect(url, init, undefined, this.fetchImpl);

    if (res.status === 304) return undefined as T;

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GitlabApiError(
        `GitLab ${method} ${path} failed: ${res.status}`,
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

  private async requestRaw(method: string, path: string): Promise<string> {
    const url = `${this.baseUrl}/api/v4${path}`;
    const res = await fetchWithSafeRedirect(url, {
      method,
      headers: { 'PRIVATE-TOKEN': this.token },
    }, undefined, this.fetchImpl);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GitlabApiError(
        `GitLab ${method} ${path} failed: ${res.status}`,
        res.status,
        text,
      );
    }
    return res.text();
  }
}
