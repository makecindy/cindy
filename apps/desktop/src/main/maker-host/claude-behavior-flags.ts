/**
 * Claude Code 子进程行为开关(per-spawn 求值)。
 *
 * CLAUDE_CODE_ATTRIBUTION_HEADER 不是无条件 '0',按本次 spawn 的凭证形态决定
 * (issue #758):
 *
 * - `gateway-key` spawn(显式选 XD source、SSH remote 恒为此形态,或未连订阅的
 *   fallback):请求全部携带网关 key,compat proxy 恒 passthrough 到网关,不存在
 *   订阅直连路径。禁用归因块(CC 会把 `x-anthropic-billing-header: ...` 作为
 *   system 数组第一个 text block 注入 body)能提升网关按完整 body 缓存的命中率
 *   → 保持 '0'(与 remote-ssh/claude-env.ts 一致)。**此分支不读钥匙串**。
 *
 * - oauth-bearer(显式 Claude 订阅)或未显式指定来源,且连了 Claude 订阅:CLI 可能用
 *   本机登录直连 api.anthropic.com,Anthropic 一方 API 会对**无归因**的 Auto 权限分类器
 *   子请求回 429 —— 分类器 100% 失败,auto 模式所有写操作 fail-closed,用户无法
 *   自救。保持 CLI 默认(带归因);代价只是隐式会话中走网关的请求丢缓存归一化
 *   (慢一点,功能无损)。
 * - provider-oauth 恒经 compat proxy,而 proxy 不再直连 Anthropic;未连订阅时也不存在
 *   直连路径 —— 都回到 '0'。
 *
 * oauth 判据是「Cindy 已连接本机 Claude Code 登录」(hasClaudeNativeLogin,内存缓存),经
 * `oauthConnected` 回调惰性注入 —— 只在非 gateway-key 分支才求值。本模块保持零依赖,
 * 便于单测。
 */

const STATIC_CLAUDE_BEHAVIOR_FLAGS: Readonly<Record<string, string>> = {
  CLAUDE_CODE_SKIP_FAST_MODE_NETWORK_ERRORS: '1',
};

/**
 * ToolSearch 依赖上游接受 deferred tools / tool_reference。仅对已知支持该协议的
 * XD 网关与 Anthropic 原生路由开启；其它显式来源默认关闭，避免兼容供应商返回 400。
 *
 * 开启时用 'true' 而不是 'auto'：'auto' 在新会话首个请求按 MCP 工具占上下文窗口的比例
 * 判定，1M 窗口下必然低于阈值，首轮会把全部工具 schema 内联（约 70k token），第二轮才
 * 改为按需加载，工具集一变又让首轮写入的缓存前缀作废。'true' 下 CLI 仍会对不支持
 * tool_reference 的模型自动关闭，端点拒绝时也会去掉 deferred tools 重发。
 */
export function claudeToolSearchMode(
  providerId: string | null | undefined,
  credentialMode?: string,
  nativeAuth?: string,
  supportsDeferredTools?: boolean,
): 'true' | 'false' {
  const provider = providerId?.trim() || null;
  if (provider) return provider === 'xd' || provider === 'anthropic' || nativeAuth === 'claude' || supportsDeferredTools === true ? 'true' : 'false';
  return credentialMode === 'provider-oauth' ? 'false' : 'true';
}

export interface ClaudeSpawnFlagsContext {
  /** 本次 spawn 的凭证形态(maker-core AgentCredentialMode;undefined = adapter fallback)。 */
  credentialMode?: string;
  /** 本次 spawn 的会话来源。null/undefined = 隐式默认路由。 */
  providerId?: string | null;
  nativeAuth?: string;
  supportsDeferredTools?: boolean;
  /** 是否连了 Claude.ai 订阅。惰性回调:gateway-key 分支不调用、不产生钥匙串读。 */
  oauthConnected: () => boolean;
  /**
   * 用户显式配置的 ENABLE_TOOL_SEARCH(宿主环境或 settings.json env,issue #7524)。
   * 有值时压过按来源推导的默认值;未提供 / 返回 undefined 时保持 fail-closed 默认。
   * 惰性回调,远端 spawn 不传(远端机器的用户配置不归本机读取)。
   */
  userToolSearch?: () => string | undefined;
  /**
   * 用户显式配置的 CLAUDE_CODE_ENABLE_TODO_TOOLS(宿主环境或 settings.json env)。
   * 有值时压过默认 `'1'`,让用户可通过本地配置关闭计划工具自动开启;未提供 / 返回
   * undefined 时保持 `'1'`(#11024、#9871、#14082)。远端 spawn 不传。
   */
  userTodoTools?: () => string | undefined;
}

export function claudeBehaviorFlagsForSpawn(ctx: ClaudeSpawnFlagsContext): Record<string, string> {
  // 只有可能由 CLI 用本机登录直连 Anthropic 的 spawn 才保留归因:显式 Claude 订阅
  // (oauth-bearer),或未指定来源且连了订阅。provider-oauth 恒经 proxy(proxy 也不再直连
  // Anthropic),与未连订阅时一样禁归因。
  const keepAttribution =
    (ctx.credentialMode === 'oauth-bearer' || ctx.credentialMode === undefined) && ctx.oauthConnected();
  // 保留归因也要**显式**写 '1',不能只是不设置:local spawn 继承宿主 process.env
  // (env-builder cleanProcessEnv),用户 shell 若 export 过 CLAUDE_CODE_ATTRIBUTION_HEADER=0,
  // 缺席的 key 压不住继承值,#758 会原样复现。CLI 判定(cli.js c5):仅
  // '0'/'false'/'no'/'off' 视为禁用,'1' = 保留归因,与未设置同义。
  return {
    ...STATIC_CLAUDE_BEHAVIOR_FLAGS,
    // 计划工具(TaskCreate/TaskUpdate/TaskList/TaskGet)默认显式 opt-in 为 '1'(#11024、
    // #9871、#14082),让网关模型和新 Claude 模型也能驱动计划面板;但若用户在宿主环境或
    // ~/.claude/settings.json 显式配置了 CLAUDE_CODE_ENABLE_TODO_TOOLS,尊重用户选择。
    CLAUDE_CODE_ENABLE_TODO_TOOLS: ctx.userTodoTools?.() ?? '1',
    // 用户显式配置优先:否则 Cindy 的 'false' 默认会静默覆盖 settings.json 里的选择(#7524)。
    // 默认值仍是 #2929 的 fail-closed 防线,只有用户明确写了才放开。
    ENABLE_TOOL_SEARCH:
      ctx.userToolSearch?.() ?? claudeToolSearchMode(ctx.providerId, ctx.credentialMode, ctx.nativeAuth, ctx.supportsDeferredTools),
    CLAUDE_CODE_ATTRIBUTION_HEADER: keepAttribution ? '1' : '0',
  };
}
