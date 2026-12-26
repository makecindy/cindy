import type { AgentMeta, Message, MessageRole } from '@/lib/ccAgent.types';
import { ApiError } from '@/lib/httpClient';
import { invalidateLocalSessionReadFlight } from '@/lib/localSessionReadFlight';
import { extractIpcError } from '@/utils/ipcError';
import type { RegionalMoney } from '../../shared/regionalMoney';
import type { NavIndexPageOptions, NavIndexPageResult } from '../../shared/messageNavIndex';
import type { RecentOutputsPage, RecentOutputsPageOptions } from '../../shared/recentOutputs';

function wrap<T>(p: Promise<T>): Promise<T> {
  return p.catch((err: unknown) => {
    const ipcError = extractIpcError(err);
    if (ipcError) {
      throw new ApiError(ipcError.code, 0, ipcError.message);
    }
    if (err instanceof Error) {
      throw new ApiError('UNKNOWN', 0, err.message);
    }
    throw new ApiError('UNKNOWN', 0, String(err));
  });
}

export async function list(
  sessionId: string,
  opts?: { limit?: number; before?: string; beforeTs?: number },
): Promise<Message[]> {
  return wrap(window.electronAPI.localDb.messages.list(sessionId, opts));
}

export async function navIndex(
  sessionId: string,
  opts?: NavIndexPageOptions,
): Promise<NavIndexPageResult> {
  return wrap(window.electronAPI.localDb.messages.navIndex(sessionId, opts));
}

export async function recentOutputs(opts?: RecentOutputsPageOptions): Promise<RecentOutputsPage> {
  return wrap(window.electronAPI.localDb.messages.recentOutputs(opts));
}

export async function estimatedSessionValue(
  sessionId: string,
  options?: { includeBreakdown?: boolean; clientId?: string },
): Promise<{
  costBreakdown?: import('@cindy/maker-shared/usage-cost-details').UsageCostRow[];
  recordedTaskTokens?: number;
  totalValueMoney?: RegionalMoney | null;
  totalValueUsd?: number;
  entries: Array<{
    clientId: string;
    money?: RegionalMoney;
    costUsd?: number;
    turnUsageDetails?: unknown;
  }>;
}> {
  return wrap(options ? window.electronAPI.localDb.messages.estimatedSessionValue(sessionId, options)
    : window.electronAPI.localDb.messages.estimatedSessionValue(sessionId));
}

export async function around(
  sessionId: string,
  messageId: string,
  opts?: { radius?: number },
): Promise<Message[]> {
  return wrap(window.electronAPI.localDb.messages.around(sessionId, messageId, opts));
}

export async function aroundClientId(
  sessionId: string,
  clientId: string,
  opts?: { radius?: number },
): Promise<Message[]> {
  return wrap(window.electronAPI.localDb.messages.aroundClientId(sessionId, clientId, opts));
}

export async function create(
  sessionId: string,
  body: {
    clientId: string;
    role: MessageRole;
    content: unknown;
    toolUseId?: string;
    createdAt?: string;
    agentMeta?: AgentMeta | null;
  },
): Promise<Message> {
  invalidateLocalSessionReadFlight(sessionId);
  try {
    return await wrap(window.electronAPI.localDb.messages.create(sessionId, body));
  } finally {
    invalidateLocalSessionReadFlight(sessionId);
  }
}

export async function updateContent(
  sessionId: string,
  clientId: string,
  content: unknown,
): Promise<Message> {
  invalidateLocalSessionReadFlight(sessionId);
  try {
    return await wrap(
      window.electronAPI.localDb.messages.updateContent(
        sessionId,
        clientId,
        content,
      ),
    );
  } finally {
    invalidateLocalSessionReadFlight(sessionId);
  }
}

export async function dismissError(
  sessionId: string,
  clientId: string,
): Promise<Message> {
  invalidateLocalSessionReadFlight(sessionId);
  try {
    return await wrap(window.electronAPI.localDb.messages.dismissError(sessionId, clientId));
  } finally {
    invalidateLocalSessionReadFlight(sessionId);
  }
}
