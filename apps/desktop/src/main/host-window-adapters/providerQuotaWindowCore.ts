import { randomUUID } from 'node:crypto';
import type { Provider } from '@cindy/model-providers';
import { BAILIAN_CODING_DASHBOARD, isBailianCodingUsageRoute, isDedicatedBailianCodingUsageConnection } from '../../shared/bailianCodingUsage.js';
import { BAILIAN_PERSONAL_DASHBOARD } from '../../shared/bailianPersonalUsage.js';
import { QIANFAN_PERSONAL_DASHBOARD, isQianfanPersonalUsageRoute } from '../../shared/qianfanPersonalUsage.js';
import { copilotUsageEndpoint, isCopilotUsageProvider } from '../../shared/copilotUsage.js';
import { isStepFunPlanProvider } from '../../shared/stepFunPlanUsage.js';
import {
  getProviderAccountUsageDashboardUrl, PROVIDER_ACCOUNT_USAGE_AGENTS, type ProviderAccountUsageRequest as Request,
  type ProviderAccountUsageResult as Result, type ProviderAccountUsageSnapshot as Snapshot,
} from '../../shared/providerAccountUsage.js';
import type { DataOwnerBroadcastScope } from '../device-link/broadcastTapCore.js';
import { hasBailianPersonalUsageRoute } from '../maker-host/provider-account-usageCore.js';
import {
  createProviderPartition, sameProviderOperation, sameProviderWindow,
  type PartitionPorts, type ProviderOperation, type ProviderWindow,
} from './m7ProviderPartition.js';

type Source = ReturnType<PartitionPorts['source']>;
type Services = Pick<typeof import('../maker-host/provider-account-usage.js'),
  'readProviderAccountUsage' | 'mutateBailianPersonalUsage' | 'readQianfanPersonalUsage'>;
type Active = ProviderWindow & {
  lease: object; held: boolean; holdGeneration: number; services: Services;
  readProvider(id: string): Provider | undefined;
};
type Channel = 'maker:provider:bailian-quota-changed' | 'maker:provider:qianfan-quota-changed';
export interface ProviderQuotaWindowPorts {
  current(senderId: number): Active | null;
  captureDataOwnerBroadcastScope(): DataOwnerBroadcastScope;
  isDataOwnerBroadcastScopeCurrent(owner: DataOwnerBroadcastScope): boolean;
  broadcastToAllWindows(channel: Channel, payload: { providerId?: string }, owner: DataOwnerBroadcastScope): void;
  rebuildLocalQuotaView(): void;
}

function deny(): never {
  throw new Error('Provider quota operation unavailable');
}

export function providerQuotaRoute(provider: Provider, agent: Request['agent']): Source {
  if (provider.source !== 'user' || provider.auth.method !== 'apiKey') return 'credential';
  const routes = Object.values(provider.routing);
  if ((agent ? [provider.routing[agent]] : routes).some(isQianfanPersonalUsageRoute)) return 'qianfan';
  if (isStepFunPlanProvider(provider, agent)) return 'credential';
  if (isDedicatedBailianCodingUsageConnection(routes) && (!agent || isBailianCodingUsageRoute(provider.routing[agent]))) return 'bailian';
  return hasBailianPersonalUsageRoute(provider, agent) ? 'bailian' : 'credential';
}

function cleanRequest({ providerId, agent, forceRefresh }: Request): Request {
  if (typeof providerId !== 'string' || !providerId || providerId.length > 256 ||
      (agent !== undefined && !PROVIDER_ACCOUNT_USAGE_AGENTS.includes(agent)) ||
      (forceRefresh !== undefined && typeof forceRefresh !== 'boolean')) deny();
  return Object.freeze({ providerId, ...(agent && { agent }), ...(forceRefresh !== undefined && { forceRefresh }) });
}

function fields<T extends object, K extends keyof T>(input: T, ...keys: K[]): Pick<T, K> {
  const result = {} as Pick<T, K>;
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string') {
      if (!/^[\w .%+-]{1,128}$/.test(value)) deny();
      if (['totalBalance', 'grantedBalance', 'toppedUpBalance', 'total', 'remaining', 'balance', 'used', 'limit'].includes(String(key))) {
        if (!/^-?\d+(?:\.\d+)?$/.test(value)) deny();
      } else if (!['kind', 'id', 'currency', 'level', 'planId', 'planCode', 'unit', 'state', 'plan'].includes(String(key))) deny();
    } else if (value !== null && typeof value !== 'boolean' && !Number.isFinite(value)) deny();
    result[key] = value;
  }
  return result;
}

function snapshot(s: Snapshot): Snapshot {
  if (!Number.isFinite(s.fetchedAt)) deny();
  switch (s.kind) {
    case 'bailian-personal-quota': return fields(s, 'kind', 'usedPercent', 'resetsAt', 'fetchedAt');
    case 'qianfan-personal-quota': return fields(s, 'kind', 'unit', 'total', 'used', 'expiresAt', 'fetchedAt');
    case 'bailian-coding-quota': return { ...fields(s, 'kind', 'fetchedAt', 'level'),
      windows: s.windows.map(w => fields(w, 'id', 'remaining', 'total', 'resetsAt')) };
    case 'deepseek-balance': return { ...fields(s, 'kind', 'fetchedAt', 'isAvailable'),
      balances: s.balances.map(b => fields(b, 'currency', 'totalBalance', 'grantedBalance', 'toppedUpBalance')) };
    case 'zhipu-coding-plan-quota': return { ...fields(s, 'kind', 'fetchedAt', 'noPlan', 'level'),
      fiveHour: s.fiveHour && fields(s.fiveHour, 'usedPercent', 'resetsAt'),
      weekly: s.weekly && fields(s.weekly, 'usedPercent', 'resetsAt') };
    case 'kimi-coding-quota': return { ...fields(s, 'kind', 'fetchedAt'),
      windows: s.windows.map(w => fields(w, 'id', 'usedPercent', 'resetsAt')) };
    case 'opencode-go-quota': return { ...fields(s, 'kind', 'fetchedAt'),
      windows: s.windows.map(w => fields(w, 'id', 'limited', 'usedPercent', 'resetsAt')) };
    case 'command-code-quota': return { ...fields(s, 'kind', 'fetchedAt', 'planId', 'monthlyCredits', 'monthlyCreditsGranted'),
      windows: s.windows.map(w => fields(w, 'id', 'usedPercent', 'resetsAt')) };
    case 'cloudos-quota': return fields(s, 'kind', 'fetchedAt', 'usedPercent', 'resetsAt');
    case 'stepfun-plan-quota': return { ...fields(s, 'kind', 'fetchedAt'),
      buckets: s.buckets.map(b => fields(b, 'total', 'remaining', 'usedPercent', 'resetsAt', 'expiresAt')) };
    case 'mimo-token-plan-quota': return fields(s, 'kind', 'fetchedAt', 'planCode', 'periodStartAt', 'resetsAt',
      'totalCredits', 'usedCredits', 'remainingCredits', 'usedPercent', 'autoRenew');
    case 'copilot-quota': return fields(s, 'kind', 'fetchedAt', 'plan', 'unit', 'state', 'hasQuota', 'used',
      'remaining', 'percentRemaining', 'resetsAt');
    case 'vercel-gateway-credits': return { ...fields(s, 'kind', 'fetchedAt', 'balance'),
      tokenPass: s.tokenPass && { ...fields(s.tokenPass, 'remaining', 'resetsAt'),
        window: s.tokenPass.window && fields(s.tokenPass.window, 'used', 'limit', 'resetsAt') } };
    default: return deny();
  }
}

function project(raw: Result, source: Source, provider: Provider): Result {
  if (raw.status === 'unsupported') return { status: 'unsupported' };
  const result: Result = raw.status === 'ready' && typeof raw.stale === 'boolean'
    ? { status: 'ready', stale: raw.stale, snapshot: snapshot(raw.snapshot) }
    : raw.status === 'unavailable' ? { status: 'unavailable', error: raw.error } : deny();
  if (raw.error !== undefined) {
    if (!['bailian-confirmation-required', 'official-cli-missing', 'no-credentials', 'updating', 'auth',
      'rate-limited', 'network', 'server', 'invalid-response', 'throttled', 'unknown'].includes(raw.error)) deny();
    result.error = raw.error;
  }
  if (Number.isFinite(raw.retryAt)) result.retryAt = raw.retryAt;
  if (raw.status === 'ready' && result.status === 'ready' && raw.agent && PROVIDER_ACCOUNT_USAGE_AGENTS.includes(raw.agent)) result.agent = raw.agent;
  const kind = raw.status === 'ready' ? raw.snapshot.kind : raw.usageKind;
  if (kind) {
    if (typeof kind !== 'string' || !/^(?:(?:qianfan-personal|bailian-personal|bailian-coding|zhipu-coding-plan|kimi-coding|opencode-go|command-code|stepfun-plan|cloudos|mimo-token-plan|copilot)-quota|deepseek-balance|vercel-gateway-credits)$/.test(kind)) deny();
    if ((kind.startsWith('bailian-') ? 'bailian' : kind === 'qianfan-personal-quota' ? 'qianfan' : 'credential') !== source) deny();
    if (result.status === 'unavailable') result.usageKind = kind;
  }
  const url = raw.dashboardUrl;
  if (source === 'qianfan') result.dashboardUrl = QIANFAN_PERSONAL_DASHBOARD;
  else if (url && source === 'bailian' && [BAILIAN_PERSONAL_DASHBOARD, BAILIAN_CODING_DASHBOARD].includes(url)) result.dashboardUrl = url;
  else if (url && source === 'credential') {
    const endpoints = Object.values(provider.routing).flatMap(r => r?.upstream && !r.disabled ? [r.upstream] : []);
    if (isCopilotUsageProvider(provider) && provider.auth.oauth) endpoints.push(copilotUsageEndpoint(provider.auth.oauth));
    if (endpoints.some(endpoint => getProviderAccountUsageDashboardUrl(endpoint) === url)) result.dashboardUrl = url;
  }
  return result;
}

export function createProviderQuotaWindowCore(ports: ProviderQuotaWindowPorts) {
  type Ticket = { scope: ProviderOperation; id: string; alias: string; original: string };
  const tickets = new WeakMap<object, Ticket>();
  function resolve(target: ProviderWindow, request: Request) {
    const active = ports.current(target.senderId);
    if (!active || !target.owner || !target.document || !target.partition || !sameProviderWindow(target, active)) deny();
    const provider = active.readProvider(request.providerId);
    if (!provider || provider.id !== request.providerId) deny();
    return { active, provider, source: providerQuotaRoute(provider, request.agent) };
  }
  type Action = 'connect' | 'confirm' | 'disconnect';
  async function execute(scope: ProviderOperation, input: Request, expected?: Source, action?: Action, confirmation?: string): Promise<Result> {
    try {
      const request = cleanRequest(input);
      const { providerId } = request;
      if (scope.caller !== 'window' || scope.signal.aborted || scope.document !== scope.target.document) deny();
      scope.assertCurrent();
      const target = Object.freeze({ ...scope.target });
      const owner = ports.captureDataOwnerBroadcastScope();
      const { source, provider, active: { services } } = resolve(target, request);
      if (expected && (expected !== source || !action)) deny();
      function check(before: boolean) {
        scope.signal.throwIfAborted();
        if (before) scope.assertCurrent();
        else scope.assertDelivery();
        const current = resolve(target, request);
        const { active } = current;
        if (scope.document !== target.document || !scope.admission || active.lease !== scope.admission ||
            (before && (active.held || active.holdGeneration !== scope.holdGeneration)) ||
            current.source !== source || active.services !== services || !sameProviderWindow(scope.target, target) ||
            owner.ownerStamp?.dataOwnerId !== target.owner || owner.ownerStamp.ownerGeneration !== target.ownerGeneration ||
            !ports.isDataOwnerBroadcastScopeCurrent(owner)) deny();
      }
      check(true);
      await Promise.resolve();
      check(true);
      const partition = target.partition;
      let changed = false;
      let raw: Result;
      if (!action) {
        raw = await services.readProviderAccountUsage(request, undefined, true);
      } else if (source === 'qianfan') {
        if (action !== 'connect' && action !== 'disconnect') deny();
        raw = await services.readQianfanPersonalUsage(request, action);
        changed = true;
      } else {
        const ticket = tickets.get(partition);
        if (action === 'confirm') {
          if (!ticket || ticket.alias !== confirmation || ticket.id !== providerId || !sameProviderOperation(ticket.scope, scope)) deny();
        } else if (confirmation !== undefined || (action !== 'connect' && action !== 'disconnect')) deny();
        tickets.delete(partition);
        raw = await services.mutateBailianPersonalUsage(providerId, action, action === 'confirm' ? ticket?.original : undefined,
          () => { check(false); changed = true; });
      }
      check(false);
      const result = project(raw, source, provider);
      const binding = raw.bailianCodingBinding;
      if (binding && result.status !== 'unsupported') {
        if (source !== 'bailian') deny();
        if (binding.state === 'pending') {
          let ticket = tickets.get(partition);
          if (action === 'connect') {
            check(true);
            if (typeof binding.confirmationId !== 'string' || !binding.confirmationId) deny();
            ticket = { scope, id: providerId, alias: randomUUID(), original: binding.confirmationId };
            tickets.set(partition, ticket);
          }
          if (!ticket || ticket.id !== providerId || binding.confirmationId !== ticket.original ||
              !sameProviderOperation(ticket.scope, scope)) return { status: 'unsupported' };
          result.bailianCodingBinding = { state: 'pending', confirmationId: ticket.alias };
        } else if (binding.state === 'confirmed' || binding.state === 'disconnect-required') {
          result.bailianCodingBinding = { state: binding.state };
        } else deny();
      }
      const success = result.status === 'ready' ? !result.error : result.status === 'unavailable' &&
        ((action === 'disconnect' && result.error === 'no-credentials') ||
          (action === 'connect' && binding?.state === 'pending' && result.error === 'bailian-confirmation-required'));
      if (changed && success) {
        check(false);
        if (source === 'bailian') ports.broadcastToAllWindows('maker:provider:bailian-quota-changed', { providerId }, owner);
        else ports.broadcastToAllWindows('maker:provider:qianfan-quota-changed', {}, owner);
        check(false);
        ports.rebuildLocalQuotaView();
      }
      check(false);
      return result;
    } catch { return deny(); }
  }
  const quota: PartitionPorts = {
    source(target, request) {
      try { return resolve(target, cleanRequest(request)).source; } catch { return deny(); }
    },
    read: (scope, request) => execute(scope, request),
    bailian: (scope, providerId, action, confirmation) => execute(scope, { providerId }, 'bailian', action, confirmation),
    qianfan: (scope, providerId, action) => execute(scope, { providerId }, 'qianfan', action),
  };
  const partition = createProviderPartition(quota);
  return {
    quota, usage: partition.usage,
    async connection(scope: ProviderOperation, provider: 'bailian' | 'qianfan', input: Parameters<typeof partition.connection>[2]) {
      if ((provider !== 'bailian' && provider !== 'qianfan') || (input.action === 'confirm'
        ? provider !== 'bailian' || !input.confirmationId : input.confirmationId !== undefined)) deny();
      return partition.connection(scope, provider, input);
    },
  };
}
