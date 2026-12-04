import type { RequestTransformCtx, RequestTransform, RecoveryRule as ModelRecoveryRule } from '@cindy/model-compat';
export type { RequestTransformCtx, RequestTransform } from '@cindy/model-compat';

export interface RecoveryRule extends ModelRecoveryRule {
  /** Defaults to the legacy 400/422 recovery path. */
  statusCodes?: readonly number[];
  /** Use bounded error inspection even for legacy recovery statuses. */
  boundedErrorBody?: true;
  /** An explicitly narrower rule offered only to the next upstream response. */
  followUpRule?: Omit<RecoveryRule, 'followUpRule'>;
  strip: (body: Buffer, decodedErrorText?: string) => Buffer | null;
}
/**
 * 公开类型 —— 给 host 注入 transform 链 / logger 用。
 *
 * 设计要点:
 *   - 请求 transform 是数组,按顺序串联,任一返回 null 表示"我不动这条",继续下一个
 *     或者最终走字节透传(整条 JSON 全程不解析,延迟 0)
 *   - 响应默认字节透传；协议兼容场景可显式注入 request-scoped Transform，
 *     observer 仍只做只读 tee
 *   - logger 全可选,host 不传就静默(包本身永远不 console.log)
 */

import type { Buffer } from "node:buffer";
import type { ServerResponse } from "node:http";
import type { Transform } from "node:stream";

import type { OutboundProxyResolver } from "./outbound-proxy.js";
import type { OversizedBody } from './oversized-attachments.js';
import type { ImageRouteInfo, InlineImagePreprocessor, RequestSizeResult, WireFormat } from './request-size-control.js';
import type { RequestSizeError } from './request-size-errors.js';

/** Capture request ownership synchronously; only overflow invokes the returned recovery. */
export type OversizedRequestRecovery = (ctx: RequestTransformCtx) =>
  ((body: OversizedBody, targetBytes: number) => Promise<Buffer | null>) | null;

/**
 * A bounded, request-local compactor used only when the inbound body is over
 * the normal forwarding limit.  It must be deterministic and must not perform
 * network or filesystem I/O.  Returning null means that no safe compaction was
 * possible; the regular transform chain still gets a chance to reduce the
 * body, after which the hard limit is enforced.
 */
export interface OversizedRequestCompactor {
  (
    body: unknown,
    ctx: RequestTransformCtx,
    targetBytes: number,
  ): unknown | null | Promise<unknown | null>;
}

/** Request-size policy injected by the host. It runs before compatibility transforms. */
export interface RequestSizeController {
  enabled?: () => boolean;
  format?: (ctx: RequestTransformCtx, body: unknown) => WireFormat | null;
  route?: (ctx: RequestTransformCtx, body: unknown) => ImageRouteInfo;
  preprocessor?: InlineImagePreprocessor;
  retry?: (body: Buffer, error: RequestSizeError, ctx: RequestTransformCtx, signal: AbortSignal) => Promise<Buffer | null>;
  control: (body: Buffer, format: WireFormat, policy: {
    route: ImageRouteInfo;
    signal: AbortSignal;
    reason?: string;
    context?: RequestTransformCtx;
    singleImageMaxBytes?: number;
    triggerBytes?: number;
    targetBytes?: number;
    triggerImages?: number;
    targetImages?: number;
    allowRemoval?: boolean;
  }) => Promise<RequestSizeResult | null>;
}

/**
 * 本地 handler —— 路由决策命中 `localHandler` 时,代理**不转发上游**,由 handler 直接消费
 * 请求并把响应写回 `res`(典型:协议翻译,如 Anthropic Messages ↔ OpenAI Responses)。
 *
 * 契约:
 *   - handler 全权负责响应(writeHead / write / end;SSE 直接流式写);
 *   - 抛错(或 reject)且尚未写响应头 → 代理回 502 fail-open;已写头 → destroy socket
 *     (与 forward 的上游错误语义一致);
 *   - `parsedBody` 是路由决策阶段已解析的 JSON(复用,不二次 parse);非 JSON 请求为 undefined;
 *   - handler 内的会话态(effort 等)由 host 的 routingTransform 在决策点闭包传入,
 *     引擎不引入任何会话概念。
 */
export type LocalRequestHandler = (args: {
  /** 原始请求 body 字节(transform 链之前;GET 等无 body 请求为空 Buffer)。 */
  rawBody: Buffer;
  /** 路由决策阶段解析出的 JSON body;非 JSON / 无 body 请求为 undefined。 */
  parsedBody: unknown;
  /** method / url / headers 只读快照(与 RoutingTransform 的 ctx 同源)。 */
  ctx: RequestTransformCtx;
  /** 客户端响应对象,handler 自行写回。 */
  res: ServerResponse;
}) => Promise<void>;

/**
 * 路由决策 —— per-request 决定转发到哪个上游 / 覆盖哪些 outbound header,或交给本地 handler。
 * 与 RequestTransform 职责分离:RequestTransform 改 body,RoutingTransform 只读、决定路由。
 */
export interface RoutingDecision {
  /** Trusted host-selected, versioned stream behavior (never a request header). */
  compatibilityProfiles?: readonly string[];
  /** 覆盖本次请求的上游 URL(完整 `http(s)://host[:port][/basePath]`);省略 = 用默认 `opts.upstream`。 */
  upstreamOverride?: string;
  /**
   * 覆盖本次请求追加到上游 base path 后的路径；必须是以单个 `/` 开头的同源路径。
   * 典型用于兼容端点不是标准 `/responses` / `/v1/messages` 的供应商。
   */
  pathOverride?: string;
  /** 合并进 outbound headers 的字段(覆盖语义,小写 key);典型用于换 `authorization`。 */
  headerOverride?: Record<string, string>;
  /**
   * 转发前从 outbound headers 删除的字段(大小写不敏感匹配)。在 `headerOverride` 合并**之后**应用,
   * 所以「先 override 再 delete」会净删除该 header。`headerOverride` 只能 set,无法移除一个客户端
   * 已带上的 header —— 典型用途: 子进程对所有请求都挂了某个 header(如 OAuth 专用的
   * `anthropic-beta: oauth-2025-04-20`),但路由到不认这个 header 的上游(gateway / LiteLLM)时
   * 必须把它抹掉,否则上游可能 400。省略 = 不删任何 header(向后兼容)。
   */
  headerDelete?: string[];
  /**
   * 本地 handler(见 LocalRequestHandler)。与上面四个转发字段**互斥**:设了 handler 时其余
   * 字段忽略、不发生任何上游转发。省略 = 转发语义,与本字段引入前字节级一致。
   */
  localHandler?: LocalRequestHandler;
  /**
   * Request-local dispatch-generation check. The proxy evaluates it after routing/async transforms
   * and again before a transparent retry. Returning false rejects locally, so a retry can never
   * reuse an endpoint/header decision after its owner generation changes.
   *
   * The callback is deliberately argument-free: it must close over only the host-side generation
   * state needed for validation and never receives request headers/body or an Error.
   */
  dispatchGenerationValid?: () => boolean;
  /**
   * Optional request-local forwarding observer created by a trusted routing decision.
   * It receives no request context or payload; the forwarding layer only supplies fixed terminal
   * classifications and an HTTP status after the real upstream request starts.
   */
  forwardLifecycle?: ForwardLifecycleObserver;
  /**
   * Optional body rewrite bound to this route, including opaque multipart requests.
   * Runs after the JSON transform chain (even when that chain is bypassed). A rejection
   * fails the request locally; dispatch-generation and body-size checks still apply.
   * contentType must describe the returned bytes, including any new multipart boundary.
   */
  transformRequestBody?: (
    body: Buffer,
    ctx: RequestTransformCtx,
  ) => { body: Buffer; contentType?: string } | Promise<{ body: Buffer; contentType?: string }>;
}

/**
 * 路由 transform —— 在 body transform 链跑完后、转发前调用一次。
 *
 * 入参 `body` 是**原始**请求体(transform 链改写前),这样路由判断可以基于上游看不到的
 * 原始字段(例:去前缀前的 `codex/` model id)。返回 `null` = 不 override,走默认上游 + 透传 headers。
 */
export type RoutingTransform = (
  body: unknown,
  ctx: RequestTransformCtx,
) => RoutingDecision | null | Promise<RoutingDecision | null>;

export type ForwardLifecycleFailure =
  | 'client-aborted'
  | 'request-error'
  | 'request-timeout'
  | 'response-error'
  | 'response-aborted'
  | 'response-closed'
  | 'retry-rejected'
  | 'retry-error';

/**
 * Request-local forwarding lifecycle observer.
 *
 * The proxy deliberately exposes only fixed terminal classifications and an HTTP status. Raw
 * targets, headers, bodies, response bytes, and Error objects stay inside the forwarding layer.
 */
export interface ForwardLifecycleObserver {
  /** Numeric transport observations for each real HTTP attempt, including transparent retries. */
  onAttempt?(requestBodyBytes: number, declaredStream: boolean): ForwardAttemptObserver | undefined;
  onStart?(): void;
  onComplete?(status: number): void;
  onFailure?(failure: ForwardLifecycleFailure, status?: number): void;
}

export interface ForwardAttemptObserver {
  /** Original request body handed to transport; not proof of upstream acceptance. */
  onSent?(): void;
  onHeaders?(status: number, sse: boolean): void;
  onBodyChunk?(bytes: number): void;
  onEnd?(outcome: 'end' | 'error' | 'cancelled'): void;
}

export interface ResponseObserverCtx {
  readonly reqId: number;
  readonly method: string;
  readonly url: string;
  readonly upstreamBase: string;
  readonly status: number;
  /**
   * 客户端(agent 子进程)发来的原始请求头,**未**经路由改写。
   * 反解会话归属(thread-id 等 agent 自带 header)用这个。
   */
  readonly requestHeaders: Readonly<Record<string, string>>;
  /**
   * 实际发往上游的请求头 —— 已应用 RoutingDecision 的 headerOverride 与 headerDelete。
   *
   * 凡是要判断「这次请求究竟用了哪把凭证」的观察器必须读它:供应商 OAuth 是路由期注入的,
   * requestHeaders 里的 authorization 仍是子进程自带的那把,拿它做等值关联必然对不上。
   *
   * 省略时按 requestHeaders 理解(没有路由改写 = 发出去的就是收到的)。
   */
  readonly outboundHeaders?: Readonly<Record<string, string>>;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly requestBody: Buffer;
}

export interface ResponseObserverSink {
  onData?: (chunk: Buffer) => void;
  onEnd?: () => void;
  onError?: (err: Error) => void;
}

/**
 * 只读响应观察器。用于抽取低风险 metadata(如 provider service_tier),不得改写响应。
 * onData 和 client pipe 同时挂在 upstreamRes 上,实现必须保持轻量。
 */
export type ResponseObserver = (
  ctx: ResponseObserverCtx,
) => ResponseObserverSink | null | undefined | void;

/** 请求级响应体改写；null 保持零拷贝，Transform 仍由代理统一收口生命周期与 headers。 */
export type ResponseTransform = (ctx: ResponseObserverCtx) => Transform | null | undefined;

/**
 * 极简 logger 接口 —— 跟 maker-core/Logger 形态对齐,host 可以直接传同一个 logger 适配器进来。
 * 全可选,不传任何方法就完全静默。
 */
export interface ProxyLogger {
  debug?: (msg: string, ctx?: Record<string, unknown>) => void;
  info?: (msg: string, ctx?: Record<string, unknown>) => void;
  warn?: (msg: string, ctx?: Record<string, unknown>) => void;
  error?: (msg: string, ctx?: Record<string, unknown>) => void;
  /**
   * 可选: 返回 true 表示当前 debug 级别会被实际落盘。proxy 用它来判断"是否值得为
   * debug 日志额外做事"(典型: tee 响应流到内存做完整 body dump,会占 256KB+/请求)。
   *
   * 不实现 → proxy 视为永远 true,会无脑做这些 debug 工作; 没人订阅 logger.debug
   * 时这部分开销纯白白浪费。强烈建议 host 实现,跟自家日志级别系统挂钩。
   */
  isDebugEnabled?: () => boolean;
}

/** What the inbound admission check sees: the request line and its flattened headers. */
export interface InboundAdmissionCtx {
  method: string;
  url: string;
  /** Mutable: an admitted request may have its credential headers rewritten here. */
  headers: Record<string, string>;
}

/** A local refusal of an inbound request. */
export interface InboundRejection {
  status: 401 | 403;
  code: string;
  message: string;
}

/**
 * createAnthropicCompatProxy 入参。
 */
export interface ProxyOptions {
  /**
   * 真正的 Anthropic-compatible 上游 (网关 endpoint,登录随凭据下发)。
   * 函数形态 = 每个请求现取(宿主网关 endpoint 运行期可变,如登录后由服务端下发)。
   * null / undefined / 空串 = 默认上游当前不可用;显式 upstreamOverride / localHandler
   * 仍可正常工作,只有确实回落默认上游的请求会收到 503。
   */
  upstream: string | null | undefined | (() => string | null | undefined);
  /**
   * 请求 transform 链。不传时 = [stripToolUseProviderSpecificFields, stripNonAnthropicFields]
   *（默认行为）。
   * 传空数组 [] = 显式禁用所有 transform,纯透传。
   */
  transformRequest?: RequestTransform[];
  /**
   * Optional inbound admission, checked first for every HTTP request and WebSocket
   * upgrade: before oversized-request recovery, the request guard, routing and every
   * transform. Return null to admit. A rejection is answered locally and nothing is sent
   * upstream; a throw rejects with 401. The check may rewrite credential headers in
   * `ctx.headers` before routing (the same object the proxy forwards). Not set = no check.
   */
  authorizeInbound?: (ctx: InboundAdmissionCtx) => InboundRejection | null;
  /** Host-owned, request-frozen enforcement before routing, including opaque/local-handler paths.
   * Throws fail closed. Ordinary requests return null and retain their zero-copy response path. */
  requestGuard?: (ctx: RequestTransformCtx) => {
    // Egress receives the resolved route; ingress has no upstream yet.
    transformBody: (body: Buffer, ctx?: RequestTransformCtx) => Buffer;
    response: (headers: Readonly<Record<string, number | string | string[] | undefined>>) => Transform;
  } | null;
  /** Optional message enforcement. Requires uncompressed RFC6455 negotiation. */
  webSocketTransforms?: (ctx: { url: string; headers: Readonly<Record<string, string>> }) => {
    outbound: Transform;
    inbound: Transform;
  };

  /**
   * Optional byte-preservation gate for non-chat endpoints sharing this proxy.
   * Returning true skips every request-body transform for this request only.
   */
  bypassRequestTransforms?: (body: unknown, ctx: RequestTransformCtx) => boolean;
  /**
   * Opt selected opaque/non-JSON requests into routing without parsing their body.
   * The routing transform receives `undefined`; the original bytes remain available
   * to the forwarding path and can be preserved with `bypassRequestTransforms`.
   */
  routeOpaqueRequestBody?: (ctx: RequestTransformCtx) => boolean;
  /**
   * 可选: per-request 路由 override(按 body.model 等选上游 / 换鉴权 header)。
   * 不传 = 永远走 `upstream` + 透传 headers(字节级行为与不传时完全一致,向后兼容)。
   */
  routingTransform?: RoutingTransform;
  /**
   * 可选: 真正 dispatch 前的同步再校验。调用点:
   *   1. 请求开始、`collectRequestBody` 之前(此时 decision 为 null)—— host 在这里
   *      按 `ctx` 盖章 owner scope;pending 为真则直接 503,不再等 body / 跑路由;
   *   2. `routingTransform` 之后一次;
   *   3. 任何异步 transform / outbound 解析之后、`runLocalHandler` / `forward` 之前;
   *   4. 可恢复 400/422 透明重试递归 `forward` 之前。
   * 后续调用传入与 `routingTransform` 相同的 `ctx`,host 对照请求开始时捕获的
   * owner scope / generation —— pending 布尔值挡不住「切换在 await 里完整完成」,
   * 盖章若拖到 routingTransform,也挡不住 body 上传期间的完整切换。
   *
   * 返回非 null = 替换当前决策(典型:改成 localHandler 503,拒绝带着过期归属的凭证出站);
   * 返回 null = 保持已解析的路由,包括已经算好的 forward target。不要用它改上游。
   * 不传 = 不插入检查,与扩展前字节级一致。
   */
  revalidateBeforeDispatch?: (
    decision: RoutingDecision | null,
    ctx?: RequestTransformCtx,
  ) => RoutingDecision | null;
  /**
   * 可选响应观察器。默认关闭;开启后只能 tee 响应 chunk 做轻量 metadata 解析,
   * 不能改写响应或阻塞流式 pipe。
   */
  responseObserver?: ResponseObserver;
  /** 可选响应体 transform 工厂。默认关闭，响应字节原样透传。 */
  transformResponse?: ResponseTransform;
  /** 可选 logger,不传则静默 */
  logger?: ProxyLogger;
  /**
   * 上游 400 透明重试规则链。forward() 收到 400 时按顺序应用第一条命中的规则
   * (剥字段重发一次)。不传 / 空数组 = 不做任何透明重试(原样回 400)。
   * 典型: [createEncryptedContentRecoveryRule(...), createEmptyThinkingRecoveryRule(...)]。
   */
  recoveryRules?: RecoveryRule[];
  /** 监听 host,默认 127.0.0.1 (loopback only;不要改成 0.0.0.0) */
  host?: string;
  /**
   * 可选: 单条上游请求 body 上限(字节)。默认 32 MiB；无法恢复的超限请求回 413。
   * Codex 走 Responses API 每轮全量重发 thread 历史,长会话(贴图 base64 / 加密
   * reasoning blob)会越过默认值,desktop 侧对 codex proxy 显式调大。
   * 正常 body 整段缓冲并 JSON.parse；启用附件恢复后，超限部分先落临时文件，
   * 恢复到此上限以内才进入普通解析和转发。
   */
  maxRequestBodyBytes?: number;
  /** Disk-backed, attachment-preserving recovery, only after the normal byte limit is exceeded. */
  oversizedRequestRecovery?: OversizedRequestRecovery;
  /**
   * Optional compactor for bodies that exceed maxRequestBodyBytes.  Enabling
   * this also permits a bounded ingress window so the compactor can inspect a
   * request before the hard limit is applied.  Requests within the normal
   * limit do not enter this path.  When routing selects a local handler, the
   * same compaction result is passed to that handler before its hard-limit
   * check.
   */
  oversizedRequestCompactor?: OversizedRequestCompactor;
  /** Deterministic image/history budget controller. Disabled with the host kill switch. */
  requestSizeController?: RequestSizeController;
  /** Optional one-shot retry for upstream image/request size errors after decoded 400 text. */
  requestSizeRetry?: (body: Buffer, error: RequestSizeError, signal: AbortSignal) => Promise<Buffer | null>;
  /** Maximum bytes accepted for an oversized request before compaction. */
  oversizedRequestIngressBytes?: number;
  /**
   * 可选: 出站(上游方向)代理解析器。per-request 以最终上游 origin 现取:
   *   - `http://` 代理地址 = 经该代理转发(https 上游走 CONNECT 隧道、http 上游走绝对形式)
   *   - `socks5://`(含 socks5h / socks 别名)= 经 SOCKS5 隧道转发,两种上游都走隧道,
   *     且**上游域名交给代理端解析**(见 socks5.ts;本地 DNS 解不出上游时这是唯一出路)
   *   - 返回 null / 其它 scheme / 抛错 = 直连(fail-open)。loopback 上游不会被调用。
   * 宿主用它接系统代理(Electron resolveProxy)或代理环境变量
   * (createEnvOutboundProxyResolver)。不传 = 永远直连,与扩展前字节级一致。
   */
  resolveOutboundProxy?: OutboundProxyResolver;
  /**
   * 可选: WebSocket upgrade 的上游解析器。**不传 = 完全不接受 upgrade**
   * (Claude Code 侧的 proxy 就不传, 行为与扩展前逐字节一致)。
   *
   * 返回上游 URL → 接受 upgrade 并把两端 socket 对接到该上游;
   * 返回 **null → 回 426 Upgrade Required**, codex 据此优雅退回 HTTP transport
   * (426 是它唯一认作降级信号的状态码, 见 codex core/src/client.rs 的
   * `StatusCode::UPGRADE_REQUIRED` 分支; 其余错误一律 Err 抛出 = 用户吃报错)。
   * 而 codex 侧的降级是 **session 级**的(一个 turn 触发后同 session 后续 turn
   * 都走 HTTP), 所以一次 426 即稳定, 不会在两种传输之间抖动。
   * resolver 抛错、返回非法 URL、上游连接失败或握手超时都属于失败而非主动降级，
   * proxy 会返回对应 5xx，让客户端按自己的瞬时错误策略处理，不会把它们改写成 426。
   *
   * 因此 null 的语义不是"拒绝服务", 而是"这个会话走 HTTP 更合适" —— 宿主可以据此
   * 把需要 body 级能力(recoveryRules / responseObserver)的会话导回 HTTP 路径,
   * 而不牺牲其余会话的 WS 长连接。
   *
   * **为什么不复用 routingTransform 来定 WS 上游**: 那条路按请求体里的 model 分流,
   * 而 upgrade 请求没有 body、也未必带 session/thread header, 会 fallback 到默认
   * 上游。开了 WS 的 provider 是明确且唯一的, 上游可以直接给定, 不需要推导。
   *
   * **WS 流量上以下能力一律不生效**（默认 socket 级转发；显式 webSocketTransforms
   * 可单独装配消息边界检查，不复用 HTTP 转换链）：
   * requestTransform / routingTransform 的 body 改写、recoveryRules、
   * responseObserver、maxRequestBodyBytes。放开某个 provider 的 WS 前必须确认
   * 它不依赖这些。
   */
  resolveWebSocketUpstream?: (ctx: {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  }) => string | null;
  /** Optional host authentication immediately before opening an upstream socket.
   * Replaces outbound headers, preserving only host-approved handshake metadata.
   * The signal revokes pending and established connections with the owning runtime.
   * authorize rechecks mutable route ownership before forwarding each outbound chunk,
   * without decoding frames or changing compression negotiation.
   * Omitted by existing callers, whose forwarding remains unchanged.
   */
  prepareWebSocketRequest?: (ctx: {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  }) => Promise<{
    headers: Record<string, string>;
    signal: AbortSignal;
    authorize?: () => boolean;
    /** Observe a complete, bounded HTTP upgrade refusal without consuming its body. */
    onUpgradeFailure?: (status: number, body: string) => Promise<void>;
    /** Connection-bound message guards; requires webSocketTransforms (uncompressed negotiation). */
    transforms?: () => { outbound: Transform; inbound: Transform };
  }>;
  /**
   * 对带稳定 thread id、且此前已真实完成过上游 101 的 WebSocket 重连启用 Cindy 侧保活。
   * proxy 会先用已证明一致的协商参数接住该条客户端 socket，再以有界退避回探上游；只要
   * 客户端仍在，就不会把瞬时网络故障暴露成会触发 session 级 HTTP 降级的握手失败。
   *
   * 默认关闭。Codex OAuth 宿主按需开启；首次握手、无 thread id、协商参数变化、宿主主动
   * 返回 null 以及真实上游 HTTP 拒绝都不走这条路径。
   */
  retryProvenWebSocketUpgrades?: boolean;
  /**
   * 可选: debug 级别下是否 dump 入站请求 body(截断到 64KiB)。默认 false ——
   * dev 的日志级别默认 trace,若默认 dump,agent 高并发场景(code-review 扇出 +
   * 429 重试,2026-07-17 实测峰值 80 req/s)每请求几十 KiB 的 util.format /
   * JSON.stringify / 终端镜像全压在 main event loop 上,单日 agent 日志可达
   * 数百 MB,是整窗卡顿的确认放大器。需要诊断请求体时由宿主显式开启
   * (desktop 侧: 环境变量 XDT_PROXY_DUMP_REQUEST_BODY=1)。关闭时 inbound
   * 日志仍保留 reqId / method / upstream / url / bytes 元数据;错误响应 body
   * dump(16KiB,debug-gated)不受本开关影响,照旧保留。
   */
  debugDumpRequestBody?: boolean;
}

/**
 * createAnthropicCompatProxy 返回。
 */
export interface ProxyHandle {
  /** Claude Code 子进程应该用的 ANTHROPIC_BASE_URL,例: http://127.0.0.1:54321 */
  readonly url: string;
  /**
   * 强制断开指定 thread 当前已建立或正在握手的 WS 隧道，返回断开的隧道数。
   *
   * 用于宿主把已命中 HTTP-only recovery 的 Codex thread 从预热连接池中逐出；
   * 否则下一次请求会复用旧 WS，无法通过新的 upgrade 响应触发 transport fallback。
   */
  disconnectWebSocketsForThread?(threadId: string): number;
  /**
   * 断开指定 thread 的 WS，并清除它曾成功完成上游 101 的证明。
   * 用于 session 关闭或切换到 HTTP-only provider；后续即使同 id 出现迟到重连，也必须先
   * 重新走一次真实上游握手，不能继承旧路由的 Cindy 侧保活资格。
   */
  forgetWebSocketStateForThread?(threadId: string): number;
  /**
   * 指定 thread 是否仍持有一次成功上游 101 的握手证明（`retryProvenWebSocketUpgrades`）。
   *
   * 证明在 Codex 自己关掉连接后仍保留，直到 `forgetWebSocketStateForThread` 或协商
   * 变化把它撤销。宿主据此判断「该 thread 走的是 thread 级 WS、只是此刻没有活连接」：
   * 这种 thread 的下一次 upgrade 必然带同一 thread 头，拒绝它就能确定地把 transport
   * 导回 HTTP；而从未握手过的 thread 只可能挂在匿名/预热连接上，拒绝无从下手。
   */
  hasProvenWebSocketForThread?(threadId: string): boolean;
  /** 优雅关闭 —— close listener + 等待 in-flight 请求结束(2s 超时强关) */
  dispose(): Promise<void>;
}
