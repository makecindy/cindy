/**
 * hook-control/transport.ts
 * ---------------------------------------------------------------------------
 * 单条 hook 连接的 WS 传输层: desktop 主动拨出到中心 slack-hook-server。
 *
 *   - 拨出方向: 本机不开任何监听端口(与 feishu WSClient 同一模型),
 *     鉴权用 Authorization: Bearer <登录 accessToken> 头
 *     (与 device-link 同模型; token 每次重连实时取, 刷新天然兼容)。
 *   - 协议帧: 全部经 @cindy/slack-hook-protocol —— 出帧走构造器 + serialize, 入帧
 *     一律先过 parseHookMessage, 坏帧记日志丢弃(规则 9)。
 *   - 生命周期: open -> 发 hello -> 等 welcome(此后状态才算 connected) ->
 *     心跳(定期 ping + 空闲看门狗); 断开按指数退避重连(1s -> 30s 封顶, 带向下
 *     抖动)。连接稳定满 30 秒或收到有效业务帧后，下次重连从首档开始。
 *   - ping 自动回 pong 在本层处理(纯协议行为); 其余消息透传给上层
 *     (manager 决定业务响应, 如 dispatch 的 stub ack)。
 */

import WebSocket from 'ws';
import { ConnectionRetry, connectionBackoffDelayMs } from '@cindy/im/connection-retry';

import {
  makeHello,
  makePing,
  makePong,
  parseHookMessage,
  serializeHookMessage,
  type HelloInput,
  type HookMessage,
  type WelcomePayload,
} from '@cindy/slack-hook-protocol';

/** transport 对外状态(manager 映射为 HookConnectionStatus)。 */
export type HookTransportStatus = 'connecting' | 'connected' | 'standby' | 'error' | 'stopped';

export interface HookTransportOpts {
  url: string;
  /**
   * 建连时实时取登录 accessToken(每次重连重取; null = 当前未登录)。
   */
  getAuthToken: () => Promise<string | null>;
  /**
   * WS upgrade 被 401 拒绝时强制刷新登录凭证。成功后立即用新 token 重连。
   * 需要区分明确身份拒绝的宿主在刷新暂时失败时才随既有退避重试。
   */
  refreshAuthToken: () => Promise<boolean>;
  /** 每次连接成功后发送的 hello 内容(重读配置, 别名变更即时生效)。 */
  buildHello: () => HelloInput;
  /** welcome / ping / pong 之外的消息透传(dispatch 等业务帧)。send 返回是否送出。 */
  onMessage: (msg: HookMessage, send: (m: HookMessage) => boolean) => void;
  /**
   * welcome 到达回调(onStatus('connected') 之前触发): 上层据 payload.features
   * 记 server 能力(如 slack-tools), 发对应帧前先短路老 server。
   */
  onWelcome?: (payload: WelcomePayload) => void;
  onStatus: (status: HookTransportStatus, lastError: string | null) => void;
  /** When supplied, definitive device rejection is terminal for this transport. */
  onIdentityRejected?(failure: HookIdentityRejection): void;
  /** 测试注入重连时间参数；生产缺省 1s → 30s。 */
  timing?: { backoffBaseMs?: number; backoffMaxMs?: number; standbyRetryMs?: number };
  /** 测试注入退避抖动的随机源（返回 [0,1)）；生产缺省 Math.random。 */
  random?: () => number;
  log: { info(msg: string): void; warn(msg: string): void; debug?(msg: string): void };
}

export type HookIdentityRejection = { stage: 'upgrade'; code: 401 | 403 }
  | { stage: 'hello'; code: 4001 };

export interface HookTransport {
  send(msg: HookMessage, options?: { throwOnWriteFailure?: boolean }): boolean;
  dispose(): void;
}

export interface HookTransportPorts {
  resolveOutboundAgent(url: string): Promise<WebSocket.ClientOptions['agent']>;
}

/**
 * 退避抖动下界：实际延迟取 [BACKOFF_JITTER_MIN_RATIO, 1.0] × 退避值。
 *
 * 上端闭合是实现事实，不是笔误：注入的 random() 契约为 [0,1)、取不到 1，但
 * computeBackoffDelayMs 末尾的 Math.round 会把逼近满值的比例舍入上去，因此实际
 * 延迟可以恰好等于退避值本身。
 *
 * 与 device-link 同口径（`packages/device-link/src/client.ts` 的 scheduleReconnect）。
 * hook-server 是所有 desktop 共连的中心服务，而退避序列本身是确定性的
 * （1s/2s/4s…30s），一旦服务重启或中间网络恢复，全端客户端会齐步撞上来。向下
 * 抖动把这批重连打散开。
 *
 * 取向下（而非双向）抖动，是为了让 backoffMaxMs 仍然是真实上限——闭区间的上端
 * 恰好是 backoffMaxMs，opts 承诺的「30s 封顶」不会被抖动抬高。
 */
const BACKOFF_JITTER_MIN_RATIO = 0.7;

/**
 * 计算第 `attempt` 次重连的退避延迟：指数增长 → maxMs 封顶 → 向下抖动。
 *
 * 抽成纯函数是为了让抖动边界能被直接断言（免 socket、免 timer）；`random` 由调用方
 * 注入，生产传 Math.random。
 */
export function computeBackoffDelayMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number,
): number {
  return connectionBackoffDelayMs(attempt, {
    baseMs,
    maxMs,
    random,
    jitterMinRatio: BACKOFF_JITTER_MIN_RATIO,
  });
}

/** 服务端 first-wins：同账号同 deviceId 的后续 hello 被此 close code 拒绝。 */
const DUPLICATE_DEVICE_CLOSE_CODE = 4000;
const DUPLICATE_DEVICE_CLOSE_REASON = 'device already connected';
/** transport 向 manager 暴露的稳定错误标识；renderer 据此本地化，不解析原始英文。 */
export const HOOK_TRANSPORT_ERROR_NOT_LOGGED_IN = 'not logged in';
/** standby 下低频探测首实例是否已退出；避免永久停驻，同时不形成重连风暴。 */
const STANDBY_RETRY_MS = 30_000;
/** 心跳发送间隔。 */
const PING_INTERVAL_MS = 25_000;
/** 空闲看门狗: 超过该时长没收到任何帧视为死链, 主动断开触发重连。 */
const IDLE_TIMEOUT_MS = 65_000;
const STABLE_CONNECTION_MS = 30_000;
// Binding and preference snapshots are part of startup and can arrive on
// every short-lived connection. Only work or its responses prove recovery.
const BUSINESS_MESSAGE_TYPES = new Set<HookMessage['type']>([
  'task.dispatch',
  'task.cancel',
  'query.request',
  'session.archive',
  'interaction.decision',
  'group.message',
  'tool.response',
  'msg.op.result',
  'turn.delivery',
  'x.media.result',
]);

export function createHookTransport(opts: HookTransportOpts, ports: HookTransportPorts): HookTransport {
  const { url, getAuthToken, refreshAuthToken, buildHello, onMessage, onStatus, log } = opts;
  const standbyRetryMs = opts.timing?.standbyRetryMs ?? STANDBY_RETRY_MS;
  const retry = new ConnectionRetry({
    baseMs: opts.timing?.backoffBaseMs,
    maxMs: opts.timing?.backoffMaxMs,
    jitterMinRatio: BACKOFF_JITTER_MIN_RATIO,
    random: opts.random,
  });

  let ws: WebSocket | null = null;
  let stopped = false;
  let standby = false;
  let authRefreshAttempted = false;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let lastFrameAt = 0;
  let lastError: string | null = null;
  let unexpectedHttpStatus: number | null = null;
  /**
   * 建连世代。connect() 每次调用递增,建连路径上的每个 await 之后都要比对 —— 取 token
   * 与解析出站代理各是一次异步往返,期间 401 重连 / 退避重试 / dispose 都可能再触发一次
   * connect(),不比对就会并发建出多条 socket,旧的那条没人回收(review 2026-07-27)。
   */
  let connectEpoch = 0;

  function setStatus(status: HookTransportStatus): void {
    if (stopped && status !== 'stopped') return;
    // standby 的低频探测在内部仍会经历 connecting/error，但产品状态应持续
    // 表达“另一实例持有”，直到探测真正收到 welcome 或 transport 被重建。
    if (standby && status !== 'connected' && status !== 'stopped') return;
    onStatus(status, lastError);
  }

  function clearTimers(): void {
    retry.reset();
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function scheduleRetry(delayOverrideMs?: number): void {
    if (stopped) return;
    // 显式周期（standby 低频探测）不抖动：它表达的是「多久探一次首实例是否退出」，
    // 是一个产品语义上的固定节奏，不是用来防重连风暴的退避。
    retry.schedule(connect, { fixedDelayMs: delayOverrideMs });
  }

  function send(msg: HookMessage, options?: { throwOnWriteFailure?: boolean }): boolean {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(serializeHookMessage(msg));
      return true;
    } catch (err) {
      log.warn(`send failed: ${err instanceof Error ? err.message : String(err)}`);
      // Delivery callers must distinguish a pre-write refusal from an uncertain write.
      if (options?.throwOnWriteFailure) throw err;
      return false;
    }
  }

  function startHeartbeat(): void {
    lastFrameAt = Date.now();
    pingTimer = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      // 看门狗先于 ping: 长时间静默直接判死, terminate 触发 close -> 重连
      if (Date.now() - lastFrameAt > IDLE_TIMEOUT_MS) {
        log.warn('idle timeout, terminating connection');
        ws.terminate();
        return;
      }
      send(makePing());
    }, PING_INTERVAL_MS);
  }

  function connect(): void {
    if (stopped) return;
    const epoch = ++connectEpoch;
    unexpectedHttpStatus = null;
    setStatus('connecting');
    void getAuthToken()
      .catch(() => null)
      .then((token) => {
        if (stopped || epoch !== connectEpoch) return;
        if (!token) {
          // 未登录:不发起无凭证连接(必 401),记状态按退避重试;
          // 登录事件会经 manager.sync 重建 transport 即时恢复
          lastError = HOOK_TRANSPORT_ERROR_NOT_LOGGED_IN;
          setStatus('error');
          scheduleRetry();
          return;
        }
        void openSocket(token, epoch);
      });
  }

  function identityRejected(failure: HookIdentityRejection): boolean {
    if (!opts.onIdentityRejected) return false;
    opts.onIdentityRejected(failure);
    lastError = 'Device identity rejected';
    setStatus('error');
    return true;
  }

  function handleUnauthorized(): void {
    if (authRefreshAttempted) {
      if (identityRejected({ stage: 'upgrade', code: 401 })) return;
      lastError = 'Unexpected server response: 401';
      setStatus('error');
      scheduleRetry();
      return;
    }
    authRefreshAttempted = true;
    void refreshAuthToken()
      .catch(() => false)
      .then((ok) => {
        if (stopped) return;
        if (ok) {
          lastError = null;
          connect();
          return;
        }
        // An unsuccessful refresh may be a network outage or account backoff.
        // Only a 401 after a successful refresh confirms device rejection.
        if (opts.onIdentityRejected) authRefreshAttempted = false;
        lastError = 'Unexpected server response: 401';
        setStatus('error');
        scheduleRetry();
      });
  }

  async function openSocket(token: string, epoch: number): Promise<void> {
    let socket: WebSocket;
    try {
      // `ws` 不吃系统代理;直连时 agent 为 undefined,行为与不传一致。
      const agent = await ports.resolveOutboundAgent(url);
      // 代理解析是一次异步往返,期间可能已 stop 或又发起了一次 connect —— 都不再建连。
      if (stopped || epoch !== connectEpoch) return;
      socket = new WebSocket(url, {
        headers: { Authorization: `Bearer ${token}` },
        handshakeTimeout: 15_000,
        agent,
      });
    } catch (err) {
      // URL 非法等同步失败: 记错误并按退避重试(配置修好后自然恢复)
      lastError = err instanceof Error ? err.message : String(err);
      setStatus('error');
      scheduleRetry();
      return;
    }
    ws = socket;
    let welcomedAt: number | null = null;
    let receivedBusinessMessage = false;

    socket.on('unexpected-response', (_req, response) => {
      if (stopped) return;
      unexpectedHttpStatus = response.statusCode ?? null;
      // 注册 listener 后 ws 不再自动 abort 握手，必须显式销毁半开连接。
      socket.terminate();
      if (unexpectedHttpStatus === 401) {
        log.warn('ws upgrade rejected: 401, refreshing auth token once');
        return;
      }
      lastError = `Unexpected server response: ${unexpectedHttpStatus ?? 'unknown'}`;
      log.warn(`ws upgrade rejected: ${unexpectedHttpStatus ?? 'unknown'}`);
    });

    socket.on('open', () => {
      if (stopped) return;
      unexpectedHttpStatus = null;
      // open 只代表 TCP/WS 通了; connected 状态等 welcome —— 先自报家门
      send(makeHello(buildHello()));
      startHeartbeat();
    });

    socket.on('message', (data) => {
      if (stopped) return;
      lastFrameAt = Date.now();
      const parsed = parseHookMessage(typeof data === 'string' ? data : data.toString('utf-8'));
      if (!parsed.ok) {
        // Parser diagnostics may contain fields from an invalid envelope.
        log.warn('Invalid hook frame dropped');
        return;
      }
      const msg = parsed.message;
      if (msg.type === 'ping') {
        send(makePong());
        return;
      }
      if (msg.type === 'pong') return;
      if (msg.type === 'welcome') {
        standby = false;
        welcomedAt ??= performance.now();
        authRefreshAttempted = false;
        lastError = null;
        log.info(`handshake complete with ${msg.payload.serverName}`);
        // 能力宣告先于 connected: 上层在状态回调里可能立刻发帧, 特性集必须已就位
        opts.onWelcome?.(msg.payload);
        setStatus('connected');
        return;
      }
      if (welcomedAt !== null && BUSINESS_MESSAGE_TYPES.has(msg.type)) receivedBusinessMessage = true;
      onMessage(msg, send);
    });

    socket.on('error', (err) => {
      // unexpected-response 已保留真实 HTTP status；terminate 半开握手会额外产生
      // “closed before established”，不能让它覆盖可诊断的 401/503。
      if (unexpectedHttpStatus !== null) return;
      lastError = err instanceof Error ? err.message : String(err);
      log.warn(`ws error: ${lastError}`);
    });

    socket.on('close', (code, reason) => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      ws = null;
      if (stopped) return;

      // The next retry is the only reader of this state. Check at close so
      // each socket has its own proof and needs no extra timer.
      if (welcomedAt !== null && (receivedBusinessMessage || performance.now() - welcomedAt >= STABLE_CONNECTION_MS)) {
        retry.reset();
      }

      const reasonText = reason.toString('utf-8');
      if (code === DUPLICATE_DEVICE_CLOSE_CODE && reasonText === DUPLICATE_DEVICE_CLOSE_REASON) {
        standby = true;
        lastError = null;
        log.info(
          `duplicate device connection rejected; entering standby, retrying in ${standbyRetryMs}ms`,
        );
        onStatus('standby', null);
        scheduleRetry(standbyRetryMs);
        return;
      }
      // The hook relay uses 4001 when hello.deviceId differs from
      // the authenticated device claim. Never expose the reason string.
      if (code === 4001 && identityRejected({ stage: 'hello', code: 4001 })) return;
      if (unexpectedHttpStatus === 403 && identityRejected({ stage: 'upgrade', code: 403 })) return;
      if (unexpectedHttpStatus === 401) {
        unexpectedHttpStatus = null;
        handleUnauthorized();
        return;
      }

      log.info(`ws closed (code=${code}), scheduling reconnect`);
      setStatus(lastError ? 'error' : 'connecting');
      scheduleRetry();
    });
  }

  connect();

  return {
    send,
    dispose() {
      stopped = true;
      clearTimers();
      try {
        ws?.terminate();
      } catch {
        /* already closed */
      }
      ws = null;
      onStatus('stopped', null);
    },
  };
}
