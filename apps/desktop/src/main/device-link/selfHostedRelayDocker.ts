/**
 * 经 HTTPS 一次性认领接口初始化用户以 Docker 启动的自建中转容器。
 *
 * 只上传公开材料(中转 ID、凭证哈希、所有者公钥、设备证书与 Agent-Net bootstrap),
 * 所有者私钥和明文凭证始终只保留在这台电脑的系统安全存储中。
 */
import type { Bootstrap } from '@cindy/agent-net-relay';
import type { RelayDeployErrorCode } from '../../shared/selfHostedRelay.js';

export const DOCKER_SETUP_PATH = '/api/device-link/relay/docker-setup';

export class DockerRelayClaimError extends Error {
  constructor(
    readonly code: RelayDeployErrorCode,
    readonly detail?: string,
  ) {
    super(code);
    this.name = 'DockerRelayClaimError';
  }
}

export interface DockerRelayInitArgs {
  name: string;
  relayId: string;
  ownerUserId: string;
  ownerDeviceId: string;
  ownerDeviceName: string;
  ownerCredentialHash: string;
  ownerPublicKey: string;
  ownerCert: unknown;
}

export interface ClaimDockerRelayParams {
  baseUrl: string;
  setupToken: string;
  init: DockerRelayInitArgs;
  agentNetBootstrap: Bootstrap;
  auth?: {
    issuer: string;
    region: 'cn' | 'global';
    peerIssuer?: string;
    peerRegion?: 'cn' | 'global';
  };
  verifyAgentNet: (baseUrl: string) => Promise<void>;
  /** 重试未完成的 Docker 认领时设为 true:容器可能已关闭 /docker-setup,先核对 /relay/info 是否已是本机身份。 */
  tryVerifyExisting?: boolean;
  /** 仅测试注入;默认使用全局 fetch。 */
  fetchImpl?: typeof fetch;
  /** 仅测试注入;验证重试间隔(毫秒),默认 1500ms。 */
  retryDelayMs?: number;
}

export interface ClaimDockerRelayResult {
  relayVersion: string;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isAllowedTarget(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

async function probeRelayInfo(
  fetchFn: typeof fetch,
  baseUrl: string,
  init: DockerRelayInitArgs,
): Promise<{ matched: true; relayVersion: string } | { matched: false; error: string }> {
  try {
    const infoRes = await fetchFn(`${baseUrl}/api/device-link/relay/info`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!infoRes.ok) {
      return { matched: false, error: `unexpected response (${infoRes.status})` };
    }
    const info = (await infoRes.json()) as { relayId?: string; relayVersion?: string; ownerPublicKey?: string };
    if (info.relayId === init.relayId && (!info.ownerPublicKey || info.ownerPublicKey === init.ownerPublicKey)) {
      return { matched: true, relayVersion: typeof info.relayVersion === 'string' ? info.relayVersion : '' };
    }
    return { matched: false, error: 'relay identity mismatch' };
  } catch (error) {
    const detail = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : 'failed';
    return { matched: false, error: detail };
  }
}

async function waitForRelayInfo(
  fetchFn: typeof fetch,
  baseUrl: string,
  init: DockerRelayInitArgs,
  delayMs: number,
  attempts: number,
): Promise<{ matched: true; relayVersion: string } | { matched: false; error: string }> {
  let lastError = 'failed';
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0 && delayMs > 0) await defaultSleep(delayMs);
    const probe = await probeRelayInfo(fetchFn, baseUrl, init);
    if (probe.matched) return probe;
    lastError = probe.error;
  }
  return { matched: false, error: lastError };
}

async function verifyAgentNetReady(
  verifyAgentNet: (baseUrl: string) => Promise<void>,
  baseUrl: string,
  delayMs: number,
): Promise<void> {
  let lastAgentNetError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0 && delayMs > 0) await defaultSleep(delayMs);
    try {
      await verifyAgentNet(baseUrl);
      lastAgentNetError = null;
      break;
    } catch (error) {
      lastAgentNetError = error;
    }
  }
  if (lastAgentNetError) {
    throw new DockerRelayClaimError('AGENT_NET_VERIFY_FAILED');
  }
}

/**
 * 向处于等待认领态的 Docker 容器提交公开初始化材料,随后验证 `/api/device-link/relay/info`
 * 与 `/api/agent-net/directory` 均已就绪。
 */
export async function claimDockerRelay(params: ClaimDockerRelayParams): Promise<ClaimDockerRelayResult> {
  const baseUrl = params.baseUrl.replace(/\/+$/, '');
  if (!isAllowedTarget(baseUrl)) {
    throw new DockerRelayClaimError('DEPLOY_FAILED', 'HTTPS address is required');
  }
  const fetchFn = params.fetchImpl ?? fetch;
  const delayMs = params.retryDelayMs ?? 1_500;

  // 重试未完成的认领:容器可能已写入本机身份并关闭 /docker-setup,先核对 /relay/info 以免被 404 误拦。
  if (params.tryVerifyExisting) {
    const existing = await probeRelayInfo(fetchFn, baseUrl, params.init);
    if (existing.matched) {
      await verifyAgentNetReady(params.verifyAgentNet, baseUrl, delayMs);
      return { relayVersion: existing.relayVersion };
    }
  }

  let response: Response;
  try {
    response = await fetchFn(`${baseUrl}${DOCKER_SETUP_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${params.setupToken}`,
      },
      body: JSON.stringify({
        init: params.init,
        agentNetBootstrap: params.agentNetBootstrap,
        publicUrl: baseUrl,
        ...(params.auth ? { auth: params.auth } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const detail = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : 'unreachable';
    throw new DockerRelayClaimError('NOT_REACHABLE', detail.slice(0, 300));
  }

  let body: { event?: string; relayId?: string; error?: { code?: string; message?: string } } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    body = {};
  }

  if (!response.ok) {
    const code = body.error?.code;
    if (response.status === 401 || code === 'SETUP_TOKEN_INVALID') {
      throw new DockerRelayClaimError('SETUP_TOKEN_INVALID');
    }
    if (response.status === 429 || code === 'RATE_LIMITED') {
      throw new DockerRelayClaimError('RATE_LIMITED');
    }
    if (response.status === 409 || response.status === 404 || code === 'ALREADY_INITIALIZED') {
      if (params.tryVerifyExisting) {
        const recovered = await waitForRelayInfo(fetchFn, baseUrl, params.init, delayMs, 3);
        if (recovered.matched) {
          await verifyAgentNetReady(params.verifyAgentNet, baseUrl, delayMs);
          return { relayVersion: recovered.relayVersion };
        }
      }
      throw new DockerRelayClaimError(
        'ALREADY_INITIALIZED',
        response.status === 404 ? 'setup endpoint not active' : undefined,
      );
    }
    throw new DockerRelayClaimError('DEPLOY_FAILED', body.error?.message?.slice(0, 300) ?? `HTTP ${response.status}`);
  }

  if (body.relayId && body.relayId !== params.init.relayId) {
    throw new DockerRelayClaimError('RELAY_MISMATCH');
  }

  // 容器在返回 200 后关闭认领端口并拉起 relay.mjs 与 agent-net.mjs;短时间轮询直到就绪。
  const info = await waitForRelayInfo(fetchFn, baseUrl, params.init, delayMs, 8);
  if (!info.matched) {
    throw new DockerRelayClaimError('NOT_REACHABLE', info.error.slice(0, 300));
  }

  await verifyAgentNetReady(params.verifyAgentNet, baseUrl, delayMs);
  return { relayVersion: info.relayVersion };
}
