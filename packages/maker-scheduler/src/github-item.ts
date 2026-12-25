const REPOSITORY = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;

export interface GithubItemReference {
  repository: string;
  number: number;
  kind?: 'pr';
}

const MAX_REFERENCE_INPUT_LENGTH = 2048;

const positive = (text: string): number | null => {
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
};

const trimStartSlashes = (value: string): string => {
  let start = 0;
  while (start < value.length && value.charCodeAt(start) === 47) start += 1;
  return value.slice(start);
};

const trimEndSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
};

export function parseGithubItemReference(input: string, defaultRepository?: string): GithubItemReference | null {
  if (input.length > MAX_REFERENCE_INPUT_LENGTH) return null;
  const text = input.trim();
  if (!text) return null;
  const bare = /^#?(\d+)$/.exec(text);
  if (bare) {
    const number = positive(bare[1]!);
    const repository = defaultRepository?.trim().toLowerCase();
    return number && repository && REPOSITORY.test(repository) ? { repository, number } : null;
  }
  const short = /^([^\s#/]+\/[^\s#/]+)#(\d+)$/.exec(text);
  if (short) {
    const number = positive(short[2]!);
    return number && REPOSITORY.test(short[1]!) ? { repository: short[1]!.toLowerCase(), number } : null;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.port || url.username || url.password) return null;
  const match = /^\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)(?:\/|$)/.exec(url.pathname);
  if (!match || !REPOSITORY.test(match[1]!)) return null;
  const number = positive(match[3]!);
  if (!number) return null;
  return { repository: match[1]!.toLowerCase(), number, ...(match[2] === 'pull' ? { kind: 'pr' as const } : {}) };
}

export function githubItemUrl(item: { repository: string; number: number }, kind: 'pr' | 'issue'): string {
  return `https://github.com/${item.repository}/${kind === 'pr' ? 'pull' : 'issues'}/${item.number}`;
}

export const ISSUE_CHANGES = ['any', 'comment', 'closed', 'reopened'] as const;
export type IssueChange = (typeof ISSUE_CHANGES)[number];

const ISSUE_CHANGE_EVENTS: Record<IssueChange, readonly string[]> = {
  any: ['issues', 'issue_comment'],
  comment: ['issue_comment.created'],
  closed: ['issues.closed'],
  reopened: ['issues.reopened'],
};

export function issueChangeEvents(change: IssueChange): string[] {
  return [...ISSUE_CHANGE_EVENTS[change]];
}

export function issueChangeFromEvents(events: readonly string[] | undefined): IssueChange | null {
  const key = [...new Set(events ?? [])].sort().join(',');
  return ISSUE_CHANGES.find((change) => [...ISSUE_CHANGE_EVENTS[change]].sort().join(',') === key) ?? null;
}

export interface GitlabItemReference {
  host?: string;
  project: string;
  number: number;
  kind: 'mr' | 'issue';
}

const GITLAB_PROJECT = /^[a-z\d_.-]+(?:\/[a-z\d_.-]+)+$/i;
const GITLAB_HOST = /^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i;

export function parseGitlabItemReference(input: string, known?: { host?: string; project: string }): GitlabItemReference | null {
  if (input.length > MAX_REFERENCE_INPUT_LENGTH) return null;
  const text = input.trim();
  if (!text) return null;
  const kindOf = (sigil: string): 'mr' | 'issue' => (sigil === '!' ? 'mr' : 'issue');
  const validProject = (project: string) => GITLAB_PROJECT.test(project) && !project.split('/').some((part) => part === '.' || part === '..');
  const bare = /^([!#])(\d+)$/.exec(text);
  if (bare) {
    const number = positive(bare[2]!);
    return number && known && validProject(known.project)
      ? { ...(known.host ? { host: known.host.toLowerCase() } : {}), project: known.project.toLowerCase(), number, kind: kindOf(bare[1]!) }
      : null;
  }
  const short = /^([^\s!#]+)([!#])(\d+)$/.exec(text);
  if (short && !short[1]!.includes(':')) {
    const number = positive(short[3]!);
    return number && validProject(short[1]!)
      ? { ...(known?.host ? { host: known.host.toLowerCase() } : {}), project: short[1]!.toLowerCase(), number, kind: kindOf(short[2]!) }
      : null;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !GITLAB_HOST.test(url.hostname)) return null;
  const dashSlash = url.pathname.indexOf('/-/');
  if (dashSlash <= 1) return null;
  const project = url.pathname.slice(1, dashSlash);
  const match = /^\/-\/(merge_requests|issues|work_items)\/(\d+)(?:\/|$)/.exec(url.pathname.slice(dashSlash));
  if (!match || !validProject(project)) return null;
  const number = positive(match[2]!);
  if (!number) return null;
  return { host: url.hostname.toLowerCase(), project: project.toLowerCase(), number, kind: match[1] === 'merge_requests' ? 'mr' : 'issue' };
}

export function gitlabItemUrl(item: GitlabItemReference & { host: string }): string {
  return `https://${item.host}/${item.project}/-/${item.kind === 'mr' ? 'merge_requests' : 'issues'}/${item.number}`;
}

export const GITLAB_ISSUE_CHANGES = ['any', 'closed', 'reopened'] as const;
export type GitlabIssueChange = (typeof GITLAB_ISSUE_CHANGES)[number];

const GITLAB_ISSUE_CHANGE_EVENTS: Record<GitlabIssueChange, readonly string[]> = {
  any: ['issue'],
  closed: ['issue.close'],
  reopened: ['issue.reopen'],
};

export function gitlabIssueChangeEvents(change: GitlabIssueChange): string[] {
  return [...GITLAB_ISSUE_CHANGE_EVENTS[change]];
}

export function gitlabIssueChangeFromEvents(events: readonly string[] | undefined): GitlabIssueChange | null {
  const key = [...new Set(events ?? [])].sort().join(',');
  return GITLAB_ISSUE_CHANGES.find((change) => [...GITLAB_ISSUE_CHANGE_EVENTS[change]].sort().join(',') === key) ?? null;
}

export function isGitlabPluginId(id: string): boolean {
  return id === 'cindy-gitlab' || id.endsWith('/cindy-gitlab') || id.endsWith(':cindy-gitlab') || id.endsWith('__cindy-gitlab');
}

export function parseGitlabProjectReference(input: string): { host?: string; project: string } | null {
  if (input.length > MAX_REFERENCE_INPUT_LENGTH) return null;
  const text = trimEndSlashes(input.trim());
  if (!text) return null;
  const valid = (project: string) => GITLAB_PROJECT.test(project) && !project.split('/').some((part) => part === '.' || part === '..');
  if (!/^https?:\/\//i.test(text)) return !text.includes(':') && valid(text) ? { project: text.toLowerCase() } : null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !GITLAB_HOST.test(url.hostname)) return null;
  let rawPath = trimStartSlashes(url.pathname);
  const dashSlash = rawPath.indexOf('/-/');
  if (dashSlash >= 0) rawPath = rawPath.slice(0, dashSlash);
  else if (rawPath.endsWith('/-')) rawPath = rawPath.slice(0, -2);
  let project = trimEndSlashes(rawPath);
  if (project.toLowerCase().endsWith('.git')) project = project.slice(0, -4);
  return valid(project) ? { host: url.hostname.toLowerCase(), project: project.toLowerCase() } : null;
}

export const GITLAB_PLUGIN_ISSUE_CHANGES = ['any', 'comment', 'closed', 'reopened'] as const;
export type GitlabPluginIssueChange = (typeof GITLAB_PLUGIN_ISSUE_CHANGES)[number];

const GITLAB_PLUGIN_ISSUE_EVENTS: Record<GitlabPluginIssueChange, readonly string[]> = {
  any: ['issue.updated', 'issue.comment', 'issue.closed', 'issue.reopened'],
  comment: ['issue.comment'],
  closed: ['issue.closed'],
  reopened: ['issue.reopened'],
};

export function gitlabPluginIssueChangeEvents(change: GitlabPluginIssueChange): string[] {
  return [...GITLAB_PLUGIN_ISSUE_EVENTS[change]];
}

export function gitlabPluginIssueChangeFromEvents(events: readonly string[] | undefined): GitlabPluginIssueChange | null {
  const key = [...new Set(events ?? [])].sort().join(',');
  return GITLAB_PLUGIN_ISSUE_CHANGES.find((change) => [...GITLAB_PLUGIN_ISSUE_EVENTS[change]].sort().join(',') === key) ?? null;
}

export const GITLAB_PLUGIN_MR_CHANGES = ['any', 'merged', 'review', 'ci'] as const;
export type GitlabPluginMrChange = (typeof GITLAB_PLUGIN_MR_CHANGES)[number];

const GITLAB_PLUGIN_MR_EVENTS: Record<GitlabPluginMrChange, readonly string[]> = {
  any: [
    'merge_request.updated',
    'merge_request.comment',
    'merge_request.approved',
    'merge_request.pipeline',
    'merge_request.merged',
    'merge_request.closed',
    'merge_request.reopened',
  ],
  merged: ['merge_request.merged'],
  review: ['merge_request.comment', 'merge_request.approved'],
  ci: ['merge_request.pipeline'],
};

export function gitlabPluginMrChangeEvents(change: GitlabPluginMrChange): string[] {
  return [...GITLAB_PLUGIN_MR_EVENTS[change]];
}

export function gitlabPluginMrChangeFromEvents(events: readonly string[] | undefined): GitlabPluginMrChange | null {
  const key = [...new Set(events ?? [])].sort().join(',');
  return GITLAB_PLUGIN_MR_CHANGES.find((change) => [...GITLAB_PLUGIN_MR_EVENTS[change]].sort().join(',') === key) ?? null;
}

export interface GitlabPluginScope {
  plugin: string;
  host?: string;
  project: string;
  issue?: number;
  mr?: number;
  events: string[];
}

export function gitlabPluginSource(scope: GitlabPluginScope): { plugin: string; events?: string[]; filters: Array<{ field: string; operator: 'equals'; value: string }> } {
  const filters: Array<{ field: string; operator: 'equals'; value: string }> = [];
  if (scope.host) filters.push({ field: 'host', operator: 'equals', value: scope.host.toLowerCase() });
  filters.push({ field: 'project', operator: 'equals', value: scope.project.toLowerCase() });
  if (scope.mr !== undefined) {
    filters.push({ field: 'iid', operator: 'equals', value: String(scope.mr) });
    filters.push({ field: 'kind', operator: 'equals', value: 'mr' });
  } else if (scope.issue !== undefined) {
    filters.push({ field: 'iid', operator: 'equals', value: String(scope.issue) });
    filters.push({ field: 'kind', operator: 'equals', value: 'issue' });
  }
  return { plugin: scope.plugin, ...(scope.events.length ? { events: [...scope.events] } : {}), filters };
}

export function gitlabPluginScopeFromSource(
  sources: ReadonlyArray<{ plugin: string; events?: readonly string[]; filters?: ReadonlyArray<{ field: string; operator: string; value: string }> }>,
): GitlabPluginScope | null {
  if (sources.length !== 1 || !isGitlabPluginId(sources[0]!.plugin)) return null;
  const source = sources[0]!;
  const values: Record<string, string> = {};
  for (const filter of source.filters ?? []) {
    if (filter.operator !== 'equals' || !['host', 'project', 'iid', 'kind'].includes(filter.field) || filter.field in values) return null;
    values[filter.field] = filter.value;
  }
  const project = values.project !== undefined ? parseGitlabProjectReference(values.project) : null;
  if (!project || project.host || (values.host !== undefined && !GITLAB_HOST.test(values.host))) return null;
  const events = [...(source.events ?? [])];
  if (values.iid === undefined && values.kind === undefined) {
    return { plugin: source.plugin, ...(values.host ? { host: values.host } : {}), project: project.project, events };
  }
  const iid = values.iid !== undefined ? positive(values.iid) : null;
  if (!iid || String(iid) !== values.iid || (values.kind !== 'issue' && values.kind !== 'mr')) return null;
  return {
    plugin: source.plugin,
    ...(values.host ? { host: values.host } : {}),
    project: project.project,
    ...(values.kind === 'mr' ? { mr: iid } : { issue: iid }),
    events,
  };
}
