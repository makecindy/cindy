import type { CindySlotDeps } from '../../../desktop/src/main/cindy-brain/cindySlot.js';
import {
  createCindyProxySearchService,
  type CindyProxySearchOutcome,
} from '../../../desktop/src/main/mcp-integrations/cindyProxySearch.js';
import { createAuxiliaryUsageRecorder } from '../../../desktop/src/main/usage/auxiliaryUsage.js';
import type { AuxiliaryAttribution, AuxiliaryUsageRecorder } from '../../../desktop/src/shared/auxiliaryUsage.js';
import type { GatewayMediaLease } from '../agent/wave4/modelServicesCore.js';
import type { HostPluginOneshotRequestScope } from './pluginOneshotTextCore.js';

export type HostPluginGatewayLease = Pick<GatewayMediaLease, 'endpoint' | 'credential' | 'reportRejected'>;

export interface HostPluginPipeCallClaims {
  claim(ghostId: string, callId: string, callerTool: string, binding: string, requestKey: string): boolean;
  settle(ghostId: string, callId: string, callerTool: string, binding: string, requestKey: string, allowRetry: boolean): boolean;
}

export const HOST_CINDY_SEARCH_KINDS: ReadonlySet<string> = new Set(['search_web']);

export interface HostPluginCindySearchPorts {
  gateway(): HostPluginGatewayLease | null;
  fetch: typeof fetch;
  modelAccess: { ready(): boolean; transient(): boolean };
  inflightLimit(ghostId: string): number | null;
  claims: HostPluginPipeCallClaims;
  captureWriter(): () => void;
  usageRecorder?(attribution: AuxiliaryAttribution): AuxiliaryUsageRecorder;
  timeoutMs?: number;
  livenessPollMs?: number;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

export interface HostPluginCindySearchRequest extends HostPluginOneshotRequestScope {
  call: AbortSignal | null;
}

export interface HostPluginCindySearchScope {
  owner(): string | null;
  capture(): HostPluginCindySearchRequest;
}

export interface HostPluginCindySearch {
  deps: Required<Pick<CindySlotDeps, 'searchWeb' | 'claimPipeCall' | 'settlePipeCallClaim'>>;
  shared: Required<Pick<CindySlotDeps, 'getInflightLimit' | 'isModelAccessReady' | 'isModelAccessTransientlyUnavailable'>>;
}

type Stop = 'account' | 'held' | 'page' | 'runtime' | 'cancelled';

const LIVENESS_POLL_MS = 100;
const NOT_READY_MESSAGE = 'Cindy AI 搜索尚未就绪，请重新登录或在插件设置中改用自己的搜索渠道';
const STOP_MESSAGES: Record<Stop, string> = {
  account: '搜索期间账号已切换，本次结果已丢弃',
  held: '搜索期间本机资料曾交给桌面端处理，本次结果已丢弃',
  page: '插件页面已不可用，本次结果已丢弃',
  runtime: '插件运行已暂停或停止，本次搜索结果已丢弃',
  cancelled: '原工具调用已取消，本次搜索结果已丢弃',
};
const UNRECORDED: ReadonlySet<Stop> = new Set(['account', 'held']);

function abortError(): DOMException {
  return new DOMException('The search was stopped before it reached the gateway', 'AbortError');
}

function discarded(stop: Stop, requestStarted: boolean): CindyProxySearchOutcome {
  return { ok: false, errorCode: 'UPSTREAM_UNAVAILABLE', message: STOP_MESSAGES[stop], requestStarted };
}

export function createHostPluginCindySearch(
  ports: HostPluginCindySearchPorts,
  scope: HostPluginCindySearchScope,
): HostPluginCindySearch {
  const pollMs = ports.livenessPollMs ?? LIVENESS_POLL_MS;
  const createRecorder = ports.usageRecorder ?? createAuxiliaryUsageRecorder;

  const searchWeb: HostPluginCindySearch['deps']['searchWeb'] = async ({ query, limit }) => {
    const ownerKey = scope.owner();
    if (ownerKey === null) return discarded('account', false);
    let writer: () => void;
    try {
      writer = ports.captureWriter();
    } catch {
      return discarded('held', false);
    }
    const request = scope.capture();
    const call = request.call;
    const stopped = (): Stop | null => {
      let refusal: ReturnType<HostPluginOneshotRequestScope['refused']>;
      let owner: string | null;
      try {
        refusal = request.refused();
        owner = scope.owner();
      } catch {
        return 'page';
      }
      if (owner !== ownerKey || refusal === 'account') return 'account';
      try {
        writer();
      } catch {
        return 'held';
      }
      if (refusal) return 'page';
      if (request.signal?.aborted) return 'runtime';
      return !call || call.aborted ? 'cancelled' : null;
    };
    const mayRecord = () => {
      const stop = stopped();
      if (stop && UNRECORDED.has(stop)) return false;
      try {
        writer();
        return true;
      } catch {
        return false;
      }
    };

    const early = stopped();
    if (early || !call) return discarded(early ?? 'cancelled', false);
    const lease = ports.gateway();
    if (!lease?.endpoint || !lease.credential) {
      return { ok: false, errorCode: 'NOT_CONFIGURED', message: NOT_READY_MESSAGE, requestStarted: false };
    }

    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, call, ...(request.signal ? [request.signal] : [])]);
    const watch = setInterval(() => { if (stopped()) lifetime.abort(); }, pollMs);
    let dispatched = false;
    const service = createCindyProxySearchService({
      getBaseUrl: () => lease.endpoint,
      getApiKey: () => lease.credential,
      fetchImpl: async (input, init) => {
        if (signal.aborted || stopped()) throw abortError();
        dispatched = true;
        return ports.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
      },
      onKeyRejected: usedKey => lease.reportRejected(usedKey),
      withUsage: async (attribution, run) => {
        const record = createRecorder(attribution);
        const gated: AuxiliaryUsageRecorder = Object.assign(
          async (...args: Parameters<AuxiliaryUsageRecorder>) => {
            if (!mayRecord()) {
              ports.log?.info('plugin search usage receipt dropped: the account changed or the Host lost write access');
              return;
            }
            await record(...args);
          },
          { close: () => record.close() },
        );
        try {
          return await run(gated);
        } finally {
          record.close();
        }
      },
      ...(ports.timeoutMs !== undefined ? { timeoutMs: ports.timeoutMs } : {}),
      ...(ports.log ? { log: ports.log } : {}),
    });

    let outcome: CindyProxySearchOutcome;
    try {
      outcome = await service.search({ query, limit });
    } finally {
      clearInterval(watch);
    }
    const late = stopped();
    return late ? discarded(late, dispatched) : outcome;
  };

  return {
    deps: {
      searchWeb,
      claimPipeCall: (ghostId, callId, callerTool, binding, requestKey) =>
        ports.claims.claim(ghostId, callId, callerTool, binding, requestKey),
      settlePipeCallClaim: (ghostId, callId, callerTool, binding, requestKey, allowRetry) =>
        ports.claims.settle(ghostId, callId, callerTool, binding, requestKey, allowRetry),
    },
    shared: {
      getInflightLimit: ghostId => ports.inflightLimit(ghostId),
      isModelAccessReady: () => ports.modelAccess.ready(),
      isModelAccessTransientlyUnavailable: () => ports.modelAccess.transient(),
    },
  };
}
