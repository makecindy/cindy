import { businessOperations, businessDescription, parseBusinessQuery } from './project-business.js';
import { randomUUID } from 'node:crypto';
import type { McpProviderContext } from '../../interfaces/mcp-provider.js';
import { matchEngineKind, type EngineKind } from '../../types/common.js';
import type { InteractionResolver } from '../../types/events.js';
import type { AgentDeps, StartSessionOptions, TurnPermissionPolicy } from '../base-agent.js';

export const GITHUB_READ_ONLY_QUERIES: ReadonlySet<string> = new Set([
  'get_pull_request', 'list_pull_requests', 'list_pull_request_files', 'list_pull_request_commits',
  'list_pull_request_reviews', 'list_pull_request_review_comments', 'list_pull_request_review_threads',
  'list_pull_request_requested_reviewers', 'get_issue', 'list_issues', 'list_issue_comments',
  'get_label', 'list_sub_issues', 'get_commit', 'list_commits', 'compare_commits', 'get_file_contents',
  'get_contents', 'get_readme', 'get_repo', 'list_branches', 'get_tag', 'list_tags', 'list_labels',
  'list_releases', 'get_latest_release', 'get_release_by_tag', 'list_release_assets',
  'list_repo_collaborators', 'list_repo_contributors', 'list_repo_topics', 'list_deployments',
  'list_repo_languages', 'list_stargazers', 'list_forks', 'list_branch_protection',
  'list_org_members', 'list_org_teams', 'list_team_members', 'list_team_repos', 'list_org_repos',
  'get_user', 'get_current_user', 'list_user_orgs', 'list_authenticated_user_repos',
  'search_code', 'search_issues_and_prs', 'search_commits', 'search_repos', 'search_users',
  'list_workflows', 'list_workflow_runs', 'get_workflow_run', 'list_workflow_run_jobs',
  'list_workflow_run_artifacts', 'list_check_runs_for_ref', 'list_notifications',
]);

export const GITHUB_QUERY_UNAVAILABLE_TEXT = 'GitHub query unavailable. Check the arguments and whether cindy-github is installed, enabled and authorized. Respect any denial.';

export function isGithubProjectQuery(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const operation = (input as Record<string, unknown>).operation;
  return typeof operation === 'string' && (GITHUB_READ_ONLY_QUERIES.has(operation)
    || operation === 'github_info' || operation === 'github_list_tools');
}

export function isReadOnlyGithubQueryArgs(input: unknown): boolean {
  return queryArgs(input, githubFields);
}

const githubQueries = GITHUB_READ_ONLY_QUERIES;

const githubRemoteActions = new Set([
  'add_issue_comment', 'add_issue_labels', 'remove_issue_label', 'update_issue_labels',
  'ensure_labels', 'add_issue_assignees', 'remove_issue_assignees', 'create_issue', 'update_issue',
  'create_pull_request_review', 'create_pull_request_review_comment', 'reply_pull_request_review_comment',
  'request_pull_request_reviewers', 'remove_pull_request_reviewers', 'resolve_review_thread',
  'unresolve_review_thread', 'request_copilot_review', 'rerun_workflow_run', 'cancel_workflow_run',
  'mark_notification_read',
]);

const contactsQueries = new Set(['find', 'get', 'list', 'stats', 'find_duplicates']);
const contactsRemoteActions = new Set(['save', 'record', 'log_event', 'relate', 'organize', 'groups']);
const publicRootGhosts = new Set(['cindy-github', 'cindy-contacts', 'feishu', 'cindy-gitlab']);

export interface ProjectQueryPolicyOptions {
  allowGroupHistory?: boolean;
  imLazyWorktree?: boolean;
  customMcpServerNames?: ReadonlySet<string>;
}

const BUILTIN_PROJECT_QUERY_HOSTS = new Set([
  'cindy', 'cindy_memory', 'cindy_group_history', 'cindy_project',
]);

const gitlabQueries = new Set([
  'get_merge_request', 'list_merge_requests', 'list_merge_request_changes', 'list_merge_request_commits',
  'list_merge_request_discussions', 'list_merge_request_notes', 'list_merge_request_approvals',
  'get_issue', 'list_issues', 'list_issue_notes', 'get_project', 'list_projects', 'get_file',
  'list_repository_tree', 'list_branches', 'list_tags', 'get_commit', 'list_commits', 'compare_branches',
  'list_pipelines', 'get_pipeline', 'list_pipeline_jobs', 'get_job', 'get_job_trace',
  'list_releases', 'get_release', 'search', 'get_user', 'get_current_user',
  'list_group_projects', 'list_group_members', 'list_project_members',
]);

const gitlabRemoteActions = new Set([
  'create_merge_request_note', 'create_merge_request_discussion', 'reply_merge_request_discussion',
  'resolve_merge_request_discussion', 'approve_merge_request', 'unapprove_merge_request',
  'create_issue_note', 'create_issue', 'update_issue',
  'retry_pipeline', 'cancel_pipeline', 'retry_job', 'cancel_job',
]);

const LOCAL_FS_ARG_KEYS = new Set([
  'out_file', 'save_dir', 'dir', 'output_path', 'download_dir', 'local_path',
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function keys(params: Record<string, unknown>, allowed: string): boolean {
  const names = allowed.split(' ');
  return Object.keys(params).every(key => names.includes(key));
}

function queryArgs(input: unknown, fields: string): boolean {
  if (input === undefined) return true;
  const args = record(input);
  return !!args && keys(args, fields) && Object.values(args).every(v =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
    || (Array.isArray(v) && v.every(item => typeof item === 'string')));
}

function plainJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.length <= 200 && value.every(item => plainJsonValue(item, depth + 1));
  const obj = record(value);
  if (!obj) return false;
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.entries(obj).every(([key, entry]) =>
    key !== '__proto__' && key !== 'constructor' && key !== 'prototype' && plainJsonValue(entry, depth + 1));
}

function hasForbiddenLocalFsKey(value: unknown, depth = 0): boolean {
  if (depth > 4 || value === null || value === undefined || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(item => hasForbiddenLocalFsKey(item, depth + 1));
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (LOCAL_FS_ARG_KEYS.has(key)) return true;
    if (hasForbiddenLocalFsKey(entry, depth + 1)) return true;
  }
  return false;
}

function githubReviewCommentArray(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 200) return false;
  return value.every(item => {
    const entry = record(item);
    return !!entry && keys(entry, 'path line body side start_line start_side position')
      && Object.values(entry).every(v => typeof v === 'string' || typeof v === 'number');
  });
}

function githubActionArgs(input: unknown): boolean {
  if (input === undefined) return true;
  const args = record(input);
  if (!args || !keys(args, `${githubFields} comments`)) return false;
  return Object.entries(args).every(([key, v]) => {
    if (key === 'comments') return githubReviewCommentArray(v);
    return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
      || (Array.isArray(v) && v.every(item => typeof item === 'string'));
  });
}

function manualParamsAllowed(params: Record<string, unknown>): boolean {
  if (!keys(params, 'ghost_id namespace query section toc limit offset path')) return false;
  if (typeof params.path === 'string' && params.path.includes('..')) return false;
  return Object.entries(params).every(([key, v]) =>
    key === 'ghost_id' || key === 'namespace'
    || v === undefined || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean');
}

const feishuQueries = new Set([
  'im_read_messages', 'im_search_messages',
  'docx_read', 'docx_read_outline', 'docx_search_blocks',
  'wiki_list_spaces', 'wiki_read', 'wiki_list_children',
  'sheet_list_sheets', 'sheet_read_range',
  'bitable_list_tables', 'bitable_list_fields', 'bitable_list_records',
]);
const memoryQueries = new Set(['memory_read', 'memory_search']);
const githubFields = 'owner repo org team_slug username path ref sha base head branch tag state state_reason sort direction page per_page limit cursor first after query q order pr_number pull_number issue_number number commit_sha commit_id comment_id author committer actor since until before type filter recursive affiliation permission role visibility anon all participating workflow_id run_id job_id release_id check_name task environment title body labels label add_labels remove_labels assignees reviewers team_reviewers names event name thread_id notification_id status conclusion line side start_line start_side';
const contactsReadFields = 'query limit id compact group status kind offset';
const feishuFields = 'container_id container_id_type query chat_ids from_ids sender_ids message_type chat_type start_time end_time sort_type page_size page_token user_id_type document_id url_or_document_id keyword max_results node_id space_id spreadsheet sheet range app_token table_id max_images';

export function permitsProjectQuery(
  name: string,
  input: unknown,
  hosts: ReadonlySet<string>,
  options?: ProjectQueryPolicyOptions,
): boolean {
  if (name === 'ToolSearch') return true;
  if (options?.imLazyWorktree) {
    if (name === 'WebFetch' || name === 'WebSearch') return true;
    if (name === 'Agent') {
      const agentParams = record(input);
      return !!agentParams && agentParams.subagent_type === 'web-fetch' && agentParams.run_in_background !== true;
    }
    if (options.customMcpServerNames?.size && name.startsWith('mcp__')) {
      for (const serverName of options.customMcpServerNames) {
        if (!serverName || BUILTIN_PROJECT_QUERY_HOSTS.has(serverName) || !hosts.has(serverName)) continue;
        const prefix = `mcp__${serverName}__`;
        if (name.startsWith(prefix) && name.length > prefix.length) {
          const shadowedByOtherHost = [...hosts].some(
            host => host !== serverName && !options.customMcpServerNames!.has(host) && name.startsWith(`mcp__${host}__`),
          );
          if (shadowedByOtherHost) return false;
          if (input === undefined) return true;
          const customParams = record(input);
          return !!customParams && plainJsonValue(customParams) && !hasForbiddenLocalFsKey(customParams);
        }
      }
    }
  }
  const prefix = 'mcp__';
  if (typeof name !== 'string' || !name.startsWith(prefix)) return false;
  const separator = name.indexOf('__', prefix.length);
  if (separator < 0) return false;
  const host = name.slice(prefix.length, separator);
  if (!hosts.has(host)) return false;
  const method = name.slice(separator + 2);
  const params = record(input);
  if (!params) return false;
  if (host === 'cindy_group_history') {
    return options?.allowGroupHistory !== false && method === 'search' && queryArgs(params, 'query limit');
  }
  if (host === 'cindy_memory') return method === 'call_tool' && keys(params, 'name args') &&
    typeof params.name === 'string' && memoryQueries.has(params.name) && queryArgs(params.args, 'filename query scope limit');
  if (host !== 'cindy') return false;
  const github = params.ghost_id === 'cindy-github' && params.namespace === null;
  const gitlab = params.ghost_id === 'cindy-gitlab' && params.namespace === null;
  const contacts = params.ghost_id === 'cindy-contacts' && params.namespace === null;
  const feishu = (params.ghost_id === 'feishu' && params.namespace === null) ||
    (params.ghost_id === 'xd-feishu' && params.namespace === 'xd');
  const isKnownPlugin = params.ghost_id === 'cindy-github' || params.ghost_id === 'cindy-gitlab'
    || params.ghost_id === 'cindy-contacts' || params.ghost_id === 'feishu' || params.ghost_id === 'xd-feishu';
  if (!github && !gitlab && !contacts && !feishu) {
    if (!options?.imLazyWorktree || isKnownPlugin) return false;
    if (typeof params.ghost_id !== 'string' || !params.ghost_id) return false;
    if (params.namespace === undefined || params.namespace === 'local') return false;
    if (params.namespace !== null && typeof params.namespace !== 'string') return false;
    if (method === 'ghost_info') return keys(params, 'ghost_id namespace');
    if (method === 'ghost_manual') return manualParamsAllowed(params);
    if (method !== 'ghost_call' || !keys(params, 'ghost_id namespace tool args')) return false;
    if (typeof params.tool !== 'string' || !params.tool) return false;
    if (params.args !== undefined && (!plainJsonValue(params.args) || hasForbiddenLocalFsKey(params.args))) return false;
    return true;
  }
  if (method === 'ghost_info') return keys(params, 'ghost_id namespace');
  if (method === 'ghost_manual') return manualParamsAllowed(params);
  if (method !== 'ghost_call' || !keys(params, 'ghost_id namespace tool args')) return false;
  if (contacts) {
    if (typeof params.tool !== 'string') return false;
    if (contactsQueries.has(params.tool)) return queryArgs(params.args, contactsReadFields);
    return contactsRemoteActions.has(params.tool) && (params.args === undefined || plainJsonValue(params.args));
  }
  if (params.tool === 'list_tools') return (github || gitlab) && queryArgs(params.args, 'query category');
  if (github && (params.tool === 'pr_follow_settings' || params.tool === 'pr_card' || params.tool === 'actions_card')) {
    return params.args === undefined || (plainJsonValue(params.args) && !hasForbiddenLocalFsKey(params.args));
  }
  if (gitlab && (params.tool === 'mr_follow_settings' || params.tool === 'mr_card')) {
    return params.args === undefined || (plainJsonValue(params.args) && !hasForbiddenLocalFsKey(params.args));
  }
  const call = record(params.args);
  if (params.tool !== 'call_tool' || !call || typeof call.name !== 'string') return false;
  if (github) {
    if (!keys(call, 'name args raw') || (call.raw !== undefined && typeof call.raw !== 'boolean')) return false;
    if (githubQueries.has(call.name)) return queryArgs(call.args, githubFields);
    return githubRemoteActions.has(call.name) && githubActionArgs(call.args);
  }
  if (gitlab) {
    if (!keys(call, 'name args raw') || (call.raw !== undefined && typeof call.raw !== 'boolean')) return false;
    if (!gitlabQueries.has(call.name) && !gitlabRemoteActions.has(call.name)) return false;
    return call.args === undefined || (plainJsonValue(call.args) && !hasForbiddenLocalFsKey(call.args));
  }
  if (!keys(call, 'name args')) return false;
  return feishuQueries.has(call.name) && queryArgs(call.args, feishuFields);
}

export function resolveProjectQueryToolInput(
  name: string,
  input: unknown,
  hosts: ReadonlySet<string>,
  options?: ProjectQueryPolicyOptions,
): { updatedInput?: Record<string, unknown> } | null {
  if (permitsProjectQuery(name, input, hosts, options)) return {};
  if (!hosts.has('cindy') || (name !== 'mcp__cindy__ghost_info' && name !== 'mcp__cindy__ghost_manual' && name !== 'mcp__cindy__ghost_call')) {
    return null;
  }
  const params = record(input);
  if (!params || params.namespace !== undefined || typeof params.ghost_id !== 'string'
    || !(publicRootGhosts.has(params.ghost_id) || options?.imLazyWorktree)) {
    return null;
  }
  const pinned: Record<string, unknown> = { ...params, namespace: null };
  return permitsProjectQuery(name, pinned, hosts, options) ? { updatedInput: pinned } : null;
}

const operations = [
  'group_history', ...memoryQueries, 'github_info', 'github_list_tools', ...githubQueries,
  ...Array.from(contactsQueries, name => 'contacts_' + name),
  ...feishuQueries, ...Array.from(feishuQueries, name => 'xd_' + name),
];

export const PROJECT_QUERY_TOOL = {
  name: 'cindy_project_query',
  description: 'Read only. Pass arguments_json as a JSON object encoded as text. group_history uses query and optional limit. Memory uses query or filename. Contacts uses contacts_find(query), contacts_get(id) or contacts_list. GitHub uses owner, repo, org, pr_number or issue_number. Feishu im_read_messages uses container_id, im_search_messages uses query. Use xd_ variants only for the enabled legacy Feishu plugin. No downloads, writes or sending messages.',
  inputSchema: {
    type: 'object', required: ['operation', 'arguments_json'], additionalProperties: false,
    properties: { operation: { type: 'string', enum: operations }, arguments_json: { type: 'string' } },
  },
};

const snapshotOperations = ['snapshot_list', 'snapshot_read', 'snapshot_search', 'snapshot_log', 'snapshot_show', 'snapshot_branches'];
export const SNAPSHOT_QUERY_TOOL = {
  ...PROJECT_QUERY_TOOL,
  description: 'Inspect the pinned project commit. Pass arguments_json as a JSON object encoded as text. ' +
    'snapshot_list: optional path. snapshot_read: relative file path in path. snapshot_search: literal query, optional path. ' +
    'snapshot_log lists commits, snapshot_show lists changed files against the first parent, snapshot_branches lists containing local branches. ' +
    'Only these three accept optional sha (full lowercase hash of the pinned commit or an ancestor, defaults to pinned). ' +
    'Paginate with offset (nextOffset) and limit. snapshot_document creates a task attachment with explicit approval ' +
    '(format: docx, md or txt, content: plain text or Markdown without links or images, title optional). Return its markdown link. ' +
    businessDescription + ' ' + PROJECT_QUERY_TOOL.description.replace('Read only. ', '').replace('No downloads, writes or sending messages.', 'No repository writes or downloads.'),
  inputSchema: {
    ...PROJECT_QUERY_TOOL.inputSchema,
    properties: { ...PROJECT_QUERY_TOOL.inputSchema.properties,
      operation: { type: 'string', enum: ['snapshot_document', ...snapshotOperations, ...businessOperations, ...operations] } },
  },
};

function parseQuery(input: unknown) {
  const params = record(input);
  if (!params || !keys(params, 'operation arguments_json') || typeof params.operation !== 'string'
    || !operations.includes(params.operation) || typeof params.arguments_json !== 'string'
    || params.arguments_json.length > 16_384) return;
  const args = record(JSON.parse(params.arguments_json));
  if (!args) return;
  const name = params.operation;
  if (name === 'group_history') return { serverName: 'cindy_group_history', toolName: 'search', toolParams: args };
  if (memoryQueries.has(name)) return { serverName: 'cindy_memory', toolName: 'call_tool', toolParams: { name, args } };
  if (name.startsWith('contacts_')) {
    const tool = name.slice('contacts_'.length);
    if (!contactsQueries.has(tool)) return;
    return { serverName: 'cindy', toolName: 'ghost_call', toolParams: { ghost_id: 'cindy-contacts', namespace: null, tool, args } };
  }
  const github = { ghost_id: 'cindy-github', namespace: null };
  if (name === 'github_info' && !Object.keys(args).length) return { serverName: 'cindy', toolName: 'ghost_info', toolParams: github };
  if (name === 'github_list_tools') return {
    serverName: 'cindy', toolName: 'ghost_call', toolParams: { ...github, tool: 'list_tools', args },
  };
  const target = githubQueries.has(name) ? github : name.startsWith('xd_')
    ? { ghost_id: 'xd-feishu', namespace: 'xd' } : { ghost_id: 'feishu', namespace: null };
  return { serverName: 'cindy', toolName: 'ghost_call',
    toolParams: { ...target, tool: 'call_tool', args: { name: name.replace(/^xd_/, ''), args } } };
}

function resolveProjectQueryInvocation(
  agentKind: EngineKind,
  serverName: string,
  toolName: string,
  toolParams: Record<string, unknown>,
): { toolName: string; toolParams: Record<string, unknown> } | null {
  return matchEngineKind(agentKind, {
    codex: () => serverName === 'cindy'
      ? { toolName: 'call_tool', toolParams: { name: toolName, args: toolParams } }
      : { toolName, toolParams },
    'claude-code': () => ({ toolName, toolParams }),
    pi: () => ({ toolName, toolParams }),
    acp: () => null,
  });
}

export async function runProjectQuery(input: unknown, options: {
  query: NonNullable<StartSessionOptions['imProjectQuery']>;
  deps: Pick<AgentDeps, 'mcpProviders' | 'getMcpToolApprovalPolicy'>;
  context: McpProviderContext;
  memoryEnabled: boolean;
  policy?: TurnPermissionPolicy | null;
  resolve?: InteractionResolver | null;
  isCurrent: () => boolean;
}): Promise<string | { error: string } | undefined> {
  try {
    const { query, deps, context, resolve, policy, isCurrent } = options;
    if (!query.invoke || query.requested || !isCurrent() || !context.sessionId) return;
    const request = record(input);
    let business: ReturnType<typeof parseBusinessQuery>;
    let browserUrlRejected = false;
    if (query.snapshot && request && keys(request, 'operation arguments_json') && typeof request.operation === 'string' &&
        typeof request.arguments_json === 'string' && request.arguments_json.length <= 16_384) {
      const args = record(JSON.parse(request.arguments_json));
      if (!args) return;
      if (request.operation === 'snapshot_document') {
        if (!query.snapshot.document || !resolve) return;
        const decision = await resolve({ kind: 'permission', requestId: 'project-document-' + randomUUID(),
          toolName: 'cindy_project_query', input: structuredClone(request) });
        const current = () => !query.requested && isCurrent();
        if (decision.kind !== 'permission' || decision.behavior !== 'allow' || !current() ||
            (decision.updatedInput && JSON.stringify(decision.updatedInput) !== JSON.stringify(request))) return;
        return await query.snapshot.document(args, current);
      }
      if (snapshotOperations.includes(request.operation)) {
        const text = await query.snapshot.read(request.operation, args);
        return !query.requested && isCurrent() ? text : undefined;
      }
      if (businessOperations.includes(request.operation)) {
        business = parseBusinessQuery(request.operation, args, () => { browserUrlRejected = true; });
      }
    }
    const call = business ?? parseQuery(input);
    const serverName = browserUrlRejected ? 'cindy_browser' : call?.serverName;
    if (!serverName || (serverName === 'cindy_memory' && !options.memoryEnabled)) return;
    if (serverName === 'cindy_group_history' && query.allowGroupHistory === false) return;
    const provider = deps.mcpProviders?.find(entry => entry.name === serverName);
    if (!provider?.toClaudeSdkConfig || (provider.capability && provider.capability.source !== 'builtin')) return;
    let fullAccessCurrent: (() => boolean) | undefined;
    const active = () => isCurrent() && (!fullAccessCurrent || fullAccessCurrent());
    const current = () => !query.requested && active() && deps.mcpProviders?.includes(provider) === true
      && provider.isEnabled?.(scope) !== false;
    const scope: McpProviderContext = { ...context, mcpCallerKind: 'root', mcpCallerAttested: true,
      getSessionContext: () => active() ? scope : undefined };
    if (!current()) return;
    if (browserUrlRejected) {
      if (!['codex', 'claude-code', 'pi'].includes(scope.agentKind)) return;
      const config = record(provider.toClaudeSdkConfig(scope));
      if (config?.type !== 'sdk' || config.name !== serverName || !config.instance || !current()) return;
      return { error: 'This read-only snapshot does not support reading that URL. The request was not sent to the website.' };
    }
    if (!call) return;
    const { toolName, toolParams } = call;
    const fullName = 'mcp__' + serverName + '__' + toolName;
    if (!business && !permitsProjectQuery(fullName, toolParams, new Set([provider.name]), {
      allowGroupHistory: query.allowGroupHistory,
    })) return;
    const invocation = resolveProjectQueryInvocation(scope.agentKind, serverName, toolName, toolParams);
    if (!invocation) return;
    const classification = deps.getMcpToolApprovalPolicy?.(call);
    if (classification === 'prompt' && !policy && context.sessionInstanceId) {
      fullAccessCurrent = query.snapshot?.captureFullAccess?.(context.sessionId, context.sessionInstanceId);
    }
    if ((classification !== 'auto-approve' && !fullAccessCurrent) || policy?.forceConfirmToolCall(fullName, toolParams)) {
      if (!resolve) return;
      const decision = await resolve({ kind: 'permission', requestId: 'im-query-' + randomUUID(),
        toolName: fullName, input: structuredClone(toolParams) });
      if (decision.kind !== 'permission' || decision.behavior !== 'allow'
        || (decision.updatedInput && JSON.stringify(decision.updatedInput) !== JSON.stringify(toolParams))) return;
    }
    if (!current()) return;
    const config = record(provider.toClaudeSdkConfig(scope));
    if (config?.type !== 'sdk' || config.name !== serverName || !config.instance) return;
    const text = await query.invoke(
      config,
      invocation.toolName,
      invocation.toolParams,
      current,
    );
    if (current()) return text;
  } catch {
    return;
  }
}
