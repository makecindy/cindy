import { businessOperations, businessDescription, parseBusinessQuery } from './project-business.js';
import { randomUUID } from 'node:crypto';
import type { McpProviderContext } from '../../interfaces/mcp-provider.js';
import type { InteractionResolver } from '../../types/events.js';
import type { AgentDeps, StartSessionOptions, TurnPermissionPolicy } from '../base-agent.js';

const githubQueries = new Set([
  'get_pull_request', 'list_pull_requests', 'list_pull_request_files', 'list_pull_request_commits',
  'list_pull_request_reviews', 'list_pull_request_review_comments', 'get_issue', 'list_issue_comments',
  'get_commit', 'list_commits', 'compare_commits', 'get_file_contents', 'get_repo', 'list_branches',
  'search_code', 'search_issues_and_prs', 'search_commits', 'search_repos',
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

const feishuQueries = new Set(['im_read_messages', 'im_search_messages']);
const memoryQueries = new Set(['memory_read', 'memory_search']);
const githubFields = 'owner repo path ref sha base head branch state sort direction page per_page limit cursor query q order pr_number pull_number issue_number number commit_sha author since until type filter recursive';
const feishuFields = 'container_id container_id_type query chat_ids from_ids sender_ids message_type chat_type start_time end_time sort_type page_size page_token user_id_type';

export function permitsProjectQuery(name: string, input: unknown, hosts: ReadonlySet<string>): boolean {
  if (name === 'ToolSearch') return true;
  const parts = /^mcp__([a-z_]+?)__([a-z_]+)$/.exec(name);
  if (!parts || !hosts.has(parts[1])) return false;
  const [, host, method] = parts;
  const params = record(input);
  if (!params) return false;
  if (host === 'cindy_group_history') return method === 'search' && queryArgs(params, 'query limit');
  if (host === 'cindy_memory') return method === 'call_tool' && keys(params, 'name args') &&
    typeof params.name === 'string' && memoryQueries.has(params.name) && queryArgs(params.args, 'filename query scope limit');
  if (host !== 'cindy') return false;
  const github = params.ghost_id === 'cindy-github' && params.namespace === null;
  const feishu = (params.ghost_id === 'feishu' && params.namespace === null) ||
    (params.ghost_id === 'xd-feishu' && params.namespace === 'xd');
  if (!github && !feishu) return false;
  if (method === 'ghost_info') return keys(params, 'ghost_id namespace');
  if (method !== 'ghost_call' || !keys(params, 'ghost_id namespace tool args')) return false;
  if (params.tool === 'list_tools') return github && queryArgs(params.args, 'query category');
  const call = record(params.args);
  if (params.tool !== 'call_tool' || !call || !keys(call, 'name args') || typeof call.name !== 'string') return false;
  return github ? githubQueries.has(call.name) && queryArgs(call.args, githubFields)
    : feishuQueries.has(call.name) && queryArgs(call.args, feishuFields);
}

const operations = [
  'group_history', ...memoryQueries, 'github_info', 'github_list_tools', ...githubQueries,
  ...feishuQueries, ...Array.from(feishuQueries, name => 'xd_' + name),
];

export const PROJECT_QUERY_TOOL = {
  name: 'cindy_project_query',
  description: 'Read only. Pass arguments_json as a JSON object encoded as text. group_history uses query and optional limit. Memory uses query or filename. GitHub uses owner, repo, pr_number or issue_number. Feishu im_read_messages uses container_id, im_search_messages uses query. Use xd_ variants only for the enabled legacy Feishu plugin. No downloads, writes or sending messages.',
  inputSchema: {
    type: 'object', required: ['operation', 'arguments_json'], additionalProperties: false,
    properties: { operation: { type: 'string', enum: operations }, arguments_json: { type: 'string' } },
  },
};

const snapshotOperations = ['snapshot_list', 'snapshot_read', 'snapshot_search'];
export const SNAPSHOT_QUERY_TOOL = {
  ...PROJECT_QUERY_TOOL,
  description: 'Inspect the pinned project commit. Pass arguments_json as a JSON object encoded as text. ' +
    'snapshot_list: optional path. snapshot_read: relative file path in path. snapshot_search: literal query, optional path. ' +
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

export async function runProjectQuery(input: unknown, options: {
  query: NonNullable<StartSessionOptions['imProjectQuery']>;
  deps: Pick<AgentDeps, 'mcpProviders' | 'getMcpToolApprovalPolicy'>;
  context: McpProviderContext;
  memoryEnabled: boolean;
  policy?: TurnPermissionPolicy | null;
  resolve?: InteractionResolver | null;
  isCurrent: () => boolean;
}): Promise<string | undefined> {
  try {
    const { query, deps, context, resolve, policy, isCurrent } = options;
    if (!query.invoke || query.requested || !isCurrent() || !context.sessionId) return;
    const request = record(input);
    let business: ReturnType<typeof parseBusinessQuery>;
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
      if (businessOperations.includes(request.operation)) business = parseBusinessQuery(request.operation, args);
    }
    const call = business ?? parseQuery(input);
    if (!call || (call.serverName === 'cindy_memory' && !options.memoryEnabled)) return;
    const { serverName, toolName, toolParams } = call;
    const fullName = 'mcp__' + serverName + '__' + toolName;
    const provider = deps.mcpProviders?.find(entry => entry.name === serverName);
    if (!provider?.toClaudeSdkConfig || (provider.capability && provider.capability.source !== 'builtin')
      || (!business && !permitsProjectQuery(fullName, toolParams, new Set([provider.name])))) return;
    let fullAccessCurrent: (() => boolean) | undefined;
    const active = () => isCurrent() && (!fullAccessCurrent || fullAccessCurrent());
    const current = () => !query.requested && active() && deps.mcpProviders?.includes(provider) === true
      && provider.isEnabled?.(scope) !== false;
    const scope: McpProviderContext = { ...context, mcpCallerKind: 'root', mcpCallerAttested: true,
      getSessionContext: () => active() ? scope : undefined };
    if (!current()) return;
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
    const text = await query.invoke(config, toolName, toolParams, current);
    if (current()) return text;
  } catch {
    return;
  }
}
