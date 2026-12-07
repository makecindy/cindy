import { ANSWER_DELIVERY_PROMPT, PI_ANSWER_DELIVERY_PROMPT } from '@cindy/maker-shared/rich-answer-guide';
/**
 * Engine runtime configs (AgentRuntimeConfig) shared by Desktop and the Node Host.
 * Moved verbatim from runtime-configs.ts and pi-host.ts. The three reads that need
 * Electron on Desktop — the user-data root, where the bundled ripgrep lives and the
 * Codex binary status — arrive as ports; runtime-configs.ts binds them.
 */

import type { AgentRuntimeConfig } from '@cindy/maker-core';
import fs from 'node:fs';
import path from 'node:path';
import { codexPackagePathPrepends } from '../agent-binaries/codexPackagePathPrepends.js';

import {
  isModelDisabled,
  isProviderDisabled,
} from '@cindy/model-providers';

import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import { getActiveCatalog } from './active-catalog.js';
import { readModelDisableOverrides } from './model-disable-store.js';
import { claudeBehaviorFlagsForSpawn, claudeToolSearchMode } from './claude-behavior-flags.js';
import { isAnthropicWireModel } from './claude-gateway-config.js';
import { hasClaudeNativeLogin } from './claude-native-auth.js';
import { readUserTodoToolsOverride, readUserToolSearchOverride } from './claude-user-tool-search.js';
import claudeSystemPrompt from './claude-system-prompt.md?raw';
import codexSystemPrompt from './codex-system-prompt.md?raw';
import hostSystemPrompt from './host-system-prompt.md?raw';
import businessOwnershipPrompt from './business-ownership-prompt.md?raw';
import skillSourcePrecedencePrompt from './skill-source-precedence-prompt.md?raw';
import piSystemPrompt from './pi-system-prompt.md?raw';
import { DEFAULT_MODEL_COMPACTION_PCT } from '../../shared/modelContextLimit.js';
import type { MemorySettings } from './memory-settings-store.js';
import { readSubagentModelSettings } from './subagent-model-settings-store.js';
import { auxiliaryRouteRefId } from '../../shared/auxiliaryModelChain.js';
import { shouldKeepSubagentOverrideForParent } from './subagent-override-route.js';
import { toolchainThreadCapEnv } from './toolchain-thread-cap.js';
import { inputHandoffTaskShellEnv } from '../input-handoff/askpass/index.js';
import {
  assessModelSwitchContext,
  shouldHandoffAfterContextAssessment,
} from '../../shared/modelSwitchAssessment.js';

/** Reads that differ between the Electron app and the Node Host. */
export interface AgentRuntimeConfigPorts {
  readMemorySettings(): MemorySettings;
  /** Absolute user-data root handed to maker-core. Desktop: app.getPath('userData'). */
  userDataPath(): string;
  /** Ordered directories that may hold the bundled ripgrep for `key` (`<platform>-<arch>`). */
  ripgrepCandidates(key: string): string[];
  /** Codex executable whose package directories Windows puts on PATH. */
  codexBinaryPath(): string | undefined;
  /**
   * Subagent 选的是一条智能路由时(存为 route:<路由 id>)，路由里本机、没停用的 Claude Code 来源，路由此刻会选的排第一。
   * 不提供(Node Host 没有智能路由)时这种设置不注入覆写，Subagent 用 Claude Code 自己的默认。
   */
  subagentRouteMembers?(routeId: string): readonly { providerId: string; model: string }[];
}

// Claude / Codex 的 host system prompt：产品身份 → Skill 来源优先级 → agent 专属段。
// Skill 优先级不放 host-system-prompt.md，避免把 #1645 的 Claude/Codex 行为扩到 Pi。
function composeHostPrompt(agentSpecific: string): string {
  return [hostSystemPrompt, businessOwnershipPrompt, skillSourcePrecedencePrompt, agentSpecific]
    .map(s => s.trim())
    .filter(s => s.length > 0)
    .join('\n\n');
}

function platformKey(): string {
  return `${process.platform}-${process.arch}`;
}

function ripgrepBinaryName(): string {
  return process.platform === 'win32' ? 'rg.exe' : 'rg';
}

// behaviorFlags 拆到 claude-behavior-flags.ts(零依赖,可单测)。attribution 归因块
// 按 spawn 形态决定 —— oauth-spawn 禁用 '0' 会让订阅直连的 Auto 分类器子请求被上游
// 429,auto 模式所有写操作 fail-closed(issue #758),详见该模块头注释。

/**
 * Claude Code 真正的上游 endpoint —— 既给本地 anthropic-compat-proxy 做 upstream,
 * 也给 claudeAccountUsage 等需要直连的旁路调用使用。
 *
 * 注意:Claude Code 子进程看到的 ANTHROPIC_BASE_URL 不是这个值,而是本地代理的
 * loopback URL(由 anthropic-compat-proxy-host 在 splash 阶段启动后注入到
 * desktopClaudeRuntimeConfig.endpoint)。代理在转发到这里前会按 model 名判断,
 * 把 Anthropic-only 字段(output_config / thinking / cache_control / betas)从
 * 非 Claude 模型(gpt-5.4 / kimi 等)的请求里 strip 掉,绕开上游 Azure backend
 * "Unknown parameter" 400 错误。
 */
// 惰性函数而非模块级常量:model-access 凭据同步在登录后才写入 endpoint,顶层求值会钉死空值。
// 只认 server 随凭据成对下发的租户 endpoint,同步成功前返回空串(网关不可用)——
// 保证 key 与 endpoint 永远同租户(见 model-access/effectiveEndpoint.ts)。
export function claudeUpstreamEndpoint(): string {
  return effectiveXdGatewayBaseUrl();
}

/**
 * providerId:string = 显式来源;null = 隐式默认 —— 按 spawn 已解析的凭证形态映射
 * 实际落点(gateway-key = xd / oauth-bearer = Anthropic 直连;静态猜 xd 会在 XD 未
 * 连接、走 Anthropic 订阅时判错,PR #744 review 第二十轮);undefined = 完全无路由
 * 上下文(退回「全部拷贝停用才丢弃」的保守判)。
 */
function resolveSubagentModelForRoute(
  providerId: string | null | undefined,
  credentialMode?: string,
  routeMembers?: AgentRuntimeConfigPorts['subagentRouteMembers'],
): string | undefined {
  const stored = readSubagentModelSettings().claudeCode ?? undefined;
  if (!stored) return undefined;
  const routeId = auxiliaryRouteRefId(stored);
  if (routeId === null) return resolveSavedSubagentModel(stored, providerId, credentialMode);
  // 选的是一条路由：子代理跑在主任务的来源上，只能用路由里同一个供应商的成员(按路由会选的先后)；
  // 主任务的来源说不清(没有路由上下文)时按排第一的。都用不了就不注入，用 Claude Code 自己的默认。
  const parent = providerId
    ?? (credentialMode === 'gateway-key' ? 'xd' : credentialMode === 'oauth-bearer' ? 'anthropic' : null);
  const members = routeMembers?.(routeId) ?? [];
  const usable = parent ? members.filter((member) => member.providerId === parent) : providerId === undefined ? members : [];
  for (const member of usable) {
    const model = resolveSavedSubagentModel(member.model, providerId, credentialMode);
    if (model) return model;
  }
  return undefined;
}

function resolveSavedSubagentModel(
  saved: string,
  providerId: string | null | undefined,
  credentialMode?: string,
): string | undefined {
  // Claude 订阅会话由 CLI 用本机登录直连 Anthropic,子代理请求不经 proxy 按模型路由:
  // 只有 Anthropic 一方模型能用,其它覆写(chatgpt/ / xai/ / 用户来源的裸 id)不注入。
  if (credentialMode === 'oauth-bearer' && !isAnthropicWireModel(saved)) return undefined;
  const overrides = readModelDisableOverrides();
  const offering = getActiveCatalog().providers.filter((p) =>
    (p.models['claude-code'] ?? []).some((m) => m.id === saved),
  );
  const copyDisabled = (id: string) =>
    isProviderDisabled(overrides, id) || isModelDisabled(overrides, id, saved);
  if (providerId !== undefined) {
    const implicitRouteId =
      credentialMode === 'gateway-key'
        ? 'xd'
        : credentialMode === 'oauth-bearer'
          ? 'anthropic'
          : null;
    const routeProvider = providerId
      ? offering.find((p) => p.id === providerId)
      : implicitRouteId
        ? offering.find((p) => p.id === implicitRouteId)
        : undefined;
    return shouldKeepSubagentOverrideForParent({
      saved,
      providerId,
      parentOffersSaved: !!routeProvider,
      parentCopyDisabled: routeProvider ? copyDisabled(routeProvider.id) : false,
      anyOffering: offering.length > 0,
      allOfferingsDisabled: offering.length > 0 && offering.every((p) => copyDisabled(p.id)),
    })
      ? saved
      : undefined;
  }
  if (offering.length === 0) return saved;
  const allDisabled = offering.every((p) => copyDisabled(p.id));
  return allDisabled ? undefined : saved;
}

export function composePiSystemPrompt(hostPrompt: string, agentPrompt: string): string {
  return [hostPrompt, agentPrompt]
    .map((section) => section.trim())
    .filter(Boolean)
    .join('\n\n');
}

/** What the Pi runtime config reads from its host (Desktop: pi-host.ts). */
export interface PiRuntimeConfigHost {
  readMemorySettings(): MemorySettings;
  /** Absolute path of the bundled ripgrep, resolved once when the config is built. */
  ripgrepPath: string;
  /** Absolute user-data root handed to maker-core. */
  userDataPath: string;
  /** Endpoint for local Pi sessions, read on every access. */
  endpoint(): string | undefined;
  /** Real gateway upstream for remote Pi sessions, read on every access. */
  remoteEndpoint(): string;
}

export function buildPiRuntimeConfig(host: PiRuntimeConfigHost): AgentRuntimeConfig {
  const ripgrepPath = host.ripgrepPath;
  const config: AgentRuntimeConfig = {
    behaviorFlags: (ctx) => ctx.spawnMode === 'remote' ? {} : toolchainThreadCapEnv(),
    // 代输入: sudo / ssh / git password prompts of this task go to the owner.
    taskShellEnv: inputHandoffTaskShellEnv,
    // 保留 host 共用身份段,再追加 Pi 专属行为段；maker-core 会整体追加到 Pi 原生 prompt。
    systemPrompt: composePiSystemPrompt(`${hostSystemPrompt.trim()}\n\n${businessOwnershipPrompt.trim()}`, piSystemPrompt),
    answerDeliveryPrompt: PI_ANSWER_DELIVERY_PROMPT,
    // Pi 的 grep 以及 Cindy 覆盖的 find 都固定复用随 Desktop 校验、打包的 rg。
    // 下发绝对路径而非 PATH，避免 Windows 从不受信工作目录优先命中同名 rg.exe。
    managedExecutablePaths: { ripgrep: ripgrepPath },
    userDataPath: host.userDataPath,
  };
  Object.defineProperty(config, 'piAutoCompactThresholdPct', {
    get: () => DEFAULT_MODEL_COMPACTION_PCT,
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(config, 'endpoint', {
    get: () => host.endpoint(),
    enumerable: true,
    configurable: false,
  });
  // 远端会话专用:真上游网关端点(非本地 loopback compat proxy)。远端机器够不到
  // 本机 127.0.0.1,必须直连网关 —— 与 CC 的 buildDesktopClaudeRuntimeConfig 对齐。
  // 缺省会 fallback 到 endpoint(loopback),远端不可用 —— 但 writeModelsJson 的
  // remote 分支显式读它,缺失时写 127.0.0.1:0 是 bug(见 R1/R2 审核);这里保证
  // 恒有真上游。
  Object.defineProperty(config, 'remoteEndpoint', {
    get: () => host.remoteEndpoint(),
    enumerable: true,
    configurable: false,
  });
  Object.defineProperties(config, {
    memoryEnabled: {
      get: () => host.readMemorySettings().pi,
      enumerable: true,
    },
    makerMemoryEnabled: {
      get: () => host.readMemorySettings().maker,
      enumerable: true,
    },
  });
  return config;
}

/** One set of engine runtime configs bound to the host reads in `ports`. */
export function createAgentRuntimeConfigs(ports: AgentRuntimeConfigPorts) {
  // 探测结果 memoize:pathPrepends getter 每次 codex spawn 都会读、getRipgrepBinaryPath
  // 被 file-browser / pi-host 每次搜索调用,不能每次都重打 fs 探测 + chmod。
  // 只缓存成功结果 —— 探测失败的 throw 不缓存,下次调用重新探测(dev 期补装 rg 后
  // 不必纠结缓存住了失败态)。
  let cachedBundledRipgrepDir: string | undefined;

  // 不在模块顶层调用(issue #1956):本函数在 dev/测试分支依赖 app.getAppPath(),
  // 顶层求值会让任何 import 链摸到本模块的纯 node / vitest 环境在收集阶段就炸。
  // 调用点:desktopCodexRuntimeConfig.pathPrepends 的 lazy getter、
  // getRipgrepBinaryPath(),以及启动期 fail-fast 的 ensureBundledRipgrepReady()。
  function bundledRipgrepDir(): string {
    if (cachedBundledRipgrepDir) return cachedBundledRipgrepDir;
    const key = platformKey();
    const file = ripgrepBinaryName();
    const candidates = ports.ripgrepCandidates(key);

    for (const dir of candidates) {
      const bin = path.join(dir, file);
      if (!fs.existsSync(bin)) continue;
      if (process.platform !== 'win32') {
        try { fs.chmodSync(bin, 0o755); } catch { /* ignore */ }
      }
      cachedBundledRipgrepDir = dir;
      return dir;
    }

    throw new Error(
      `Bundled ripgrep not found for ${key}. Run "pnpm install:ripgrep" before starting desktop dev or packaging.`,
    );
  }

  /**
   * Public accessor for the bundled ripgrep executable's full path. Used by
   * file-browser/search 等需要 spawn rg 子进程的模块。Throws if rg 未找到 ——
   * 与 bundledRipgrepDir() 同样的找不到时炸开行为(不容许静默退化)。
   */
  function getRipgrepBinaryPath(): string {
    return path.join(bundledRipgrepDir(), ripgrepBinaryName());
  }

  /**
   * 启动期 fail-fast 预热(issue #1956):import 本模块不再探测 ripgrep(见
   * desktopCodexRuntimeConfig.pathPrepends 的 lazy getter),缺 rg 的显式失败由
   * 两个启动期调用点承担 —— bootstrap 的 splash check-environment(Phase 2.5,
   * 缺失时 splash 进失败态可重试,与 claude/codex binary 缺失同一体验)和
   * getMaker() 首次构造(防御性断言,与那里的 claude/codex 检查同层)。
   * dev 忘跑 "pnpm install:ripgrep" 会在 splash 即失败;生产打包缺资源同样
   * 在启动期暴露,语义不变。
   */
  function ensureBundledRipgrepReady(): void {
    bundledRipgrepDir();
  }

  /**
   * Claude 运行时配置工厂 ——
   *
   * 对应迁移自 vendor/claude/authAdapter.ts:66-78 的 ANTHROPIC_BASE_URL +
   * CLAUDE_CODE_SKIP_FAST_MODE_NETWORK_ERRORS, 并额外注入 maker 侧自动压缩阈值。
   *
   * @param endpointFn Live snapshot for auxiliary reads, including their upstream fallback.
   * @param resolveLocalEndpoint Local launch gate: waits for proxy startup and rejects
   *   instead of freezing the snapshot fallback. Desktop and Node Host supply it;
   *   native CLI subscription auth and remote sessions retain their own endpoints.
   */
  function buildClaudeRuntimeConfig(endpointFn: () => string, resolveLocalEndpoint?: () => Promise<string>): AgentRuntimeConfig {
    // 用 plain object + Object.defineProperty 装 getter, 而不是 class 实例。
    // 这样 AgentRuntimeConfig 接口(endpoint?: string)在结构类型上仍然成立 ——
    // 每次访问 runtimeConfig.endpoint 都会执行 endpointFn, 拿到当时最新的兼容模式状态。
    const config: AgentRuntimeConfig = {
      ...(resolveLocalEndpoint ? { resolveLocalEndpoint } : {}),
      // behaviorFlags 用函数形态:env-builder 在每次 spawn 时传入凭证形态与来源。
      // gateway-key spawn 保持禁归因且不读钥匙串;Tool Search 仅对 XD/Anthropic 开启。
      // 会话中途连/断订阅只影响新 spawn —— 与 cc 子进程凭证冻结语义一致。
      behaviorFlags: (ctx) => {
        const provider = getActiveCatalog().providers.find(entry => entry.id === ctx.sessionProviderId);
        const flags = claudeBehaviorFlagsForSpawn({
          credentialMode: ctx.credentialMode,
          providerId: ctx.sessionProviderId,
          nativeAuth: provider?.auth.native,
          supportsDeferredTools: provider?.routing['claude-code']?.supportsDeferredTools,
          // 独立 Claude 账号已停用,只有本机 Claude Code 登录算「连了订阅」。
          oauthConnected: () => provider?.auth.native === 'claude'
            ? false : hasClaudeNativeLogin(),
          // 用户显式配置的 CLAUDE_CODE_ENABLE_TODO_TOOLS 压过默认 '1';只对本机 spawn 读,
          // 多账号订阅按本次子进程实际使用的 CLAUDE_CONFIG_DIR 读取。
          userTodoTools: ctx.spawnMode === 'remote'
            ? undefined
            : () => readUserTodoToolsOverride(process.env, undefined, ctx.claudeConfigDir),
        });
        // 工具链限核 env(agent 资源占用治理):只对本机 spawn 注入 —— 值按本机
        // 核数算,远端机器的资源不归本设置管。设置关闭时为空对象,零影响。
        return ctx.spawnMode === 'remote' ? flags : { ...flags, ...toolchainThreadCapEnv() };
      },
      // 代输入: sudo / ssh / git password prompts of this task go to the owner.
      taskShellEnv: inputHandoffTaskShellEnv,
      resolveClaudeToolSearch: async ctx => {
        const override = ctx.spawnMode === 'remote'
          ? undefined
          : await readUserToolSearchOverride(process.env, undefined, ctx.claudeConfigDir);
        const provider = getActiveCatalog().providers.find(entry => entry.id === ctx.sessionProviderId);
        return override ?? claudeToolSearchMode(ctx.sessionProviderId, ctx.credentialMode,
          provider?.auth.native, provider?.routing['claude-code']?.supportsDeferredTools);
      },
      // 产品身份 + Skill 来源优先级 + Claude 专属段，按顺序拼接后给 maker-core append。
      systemPrompt: composeHostPrompt(claudeSystemPrompt),
      answerDeliveryPrompt: ANSWER_DELIVERY_PROMPT,
      // Maker Memory 需要的 user-data 绝对路径 (maker-core 没 Electron 依赖, 必须 host 注入)。
      userDataPath: ports.userDataPath(),
      get memoryEnabled() {
        return ports.readMemorySettings().claudeCode;
      },
      // main-side session starts can omit per-session makerMemoryEnabled. Keep the fallback live
      // so settings changed after app startup apply without requiring a restart.
      get makerMemoryEnabled() {
        return ports.readMemorySettings().maker;
      },
    };
    // 远端 cc-mgr 会话恒用真上游网关 —— 本地 endpoint 是 loopback proxy(远端够不到)。
    // 用 getter 而非构建期快照:model-access 凭据同步可能在 maker 构建后才把
    // endpoint 换成下发值,远端 spawn 期读 getter 才能拿到与 key 配套的上游。
    Object.defineProperty(config, 'remoteEndpoint', {
      get: () => claudeUpstreamEndpoint(),
      enumerable: true,
      configurable: false,
    });
    Object.defineProperty(config, 'endpoint', {
      get: endpointFn,
      enumerable: true,
      configurable: false,
    });
    Object.defineProperty(config, 'autoCompactThresholdPct', {
      get: () => DEFAULT_MODEL_COMPACTION_PCT,
      enumerable: true,
      configurable: false,
    });
    Object.defineProperty(config, 'shouldHandoffAfterContextAssessment', {
      value: (contextTokens: number, contextWindow: number) =>
        shouldHandoffAfterContextAssessment(
          assessModelSwitchContext({
            contextTokens,
            targetContextWindow: contextWindow,
            autoCompactThresholdPct: DEFAULT_MODEL_COMPACTION_PCT,
          }),
        ),
      enumerable: true,
      configurable: false,
    });
    Object.defineProperty(config, 'subagentModel', {
      // 无路由上下文的兜底口径(subagentModelForRoute 缺席的消费方用):目录里该模型
      // 的所有拷贝都被停用才丢弃覆写。
      get: () => resolveSubagentModelForRoute(undefined, undefined, ports.subagentRouteMembers),
      enumerable: true,
      configurable: false,
    });
    // 停用轴(PR #744 review 第十六、十九轮):保存的 subagent 覆写
    // (CLAUDE_CODE_SUBAGENT_MODEL)是每次 Agent 工具调用的新付费请求路由,而子代理
    // 跑在**父会话来源**上 —— 判定必须按该来源的那份拷贝:父会话钉 XD、XD 拷贝被停用
    // 时,Anthropic 家有启用拷贝也不能豁免。env-builder 每次 spawn 传入会话来源。
    // 同步热路径,只用同步源(active catalog + override store)。
    config.subagentModelForRoute = (providerId, credentialMode) =>
      resolveSubagentModelForRoute(providerId, credentialMode, ports.subagentRouteMembers);
    return config;
  }

  /**
   * Codex 运行时配置：当前没有 proxy URL 覆盖。
   * systemPrompt 已接通 —— codex agent 在 thread/start 时跟 engine append 拼成
   * developerInstructions 注入 codex 子进程 (见 codex/index.ts)。
   */
  function buildCodexRuntimeConfig(): AgentRuntimeConfig {
    return {
      // 工具链限核 env(agent 资源占用治理)。注意:远端 codex spawn 也会执行
      // buildCodexEnv(其产物随后被远端 transport 整体丢弃,见 codex/index.ts:1917
      // 附近注释),所以这里仍按 spawnMode 分流让代码自证,不依赖"远端不走本函数"
      // 这种会过期的假设(对抗式预审发现)。
      behaviorFlags: (ctx) => (ctx.spawnMode === 'remote' ? {} : toolchainThreadCapEnv()),
      // 代输入: sudo / ssh / git password prompts of this task go to the owner.
      taskShellEnv: inputHandoffTaskShellEnv,
      // 产品身份 + Skill 来源优先级 + Codex 专属段。
      systemPrompt: composeHostPrompt(codexSystemPrompt),
      answerDeliveryPrompt: ANSWER_DELIVERY_PROMPT,
      // lazy getter(与 endpoint/memoryEnabled 同一惯用法,issue #1956):import 期
      // 不探测 bundled ripgrep,纯 node / vitest 环境 import 本模块不再炸;真正的
      // fail-fast 由 maker-host 启动期的 ensureBundledRipgrepReady() 承担,此处 getter
      // 在 env-builder 每次 codex spawn 时求值(结果已 memoize)。
      get pathPrepends() {
        return [
          bundledRipgrepDir(),
          ...(process.platform === 'win32'
            ? codexPackagePathPrepends(ports.codexBinaryPath(), process.platform)
            : []),
        ];
      },
      userDataPath: ports.userDataPath(),
      get memoryEnabled() {
        return ports.readMemorySettings().codex;
      },
      // Keep this fallback live for main-side session starts that do not pass CreateOpts.makerMemoryEnabled.
      get makerMemoryEnabled() {
        return ports.readMemorySettings().maker;
      },
    };
  }

  return {
    getRipgrepBinaryPath,
    ensureBundledRipgrepReady,
    buildClaudeRuntimeConfig,
    buildCodexRuntimeConfig,
  };
}
