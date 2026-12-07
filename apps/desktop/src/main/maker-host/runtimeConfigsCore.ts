import { ANSWER_DELIVERY_PROMPT, PI_ANSWER_DELIVERY_PROMPT } from '@cindy/maker-shared/rich-answer-guide';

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
import { readUserToolSearchOverride } from './claude-user-tool-search.js';
import claudeSystemPrompt from './claude-system-prompt.md?raw';
import codexSystemPrompt from './codex-system-prompt.md?raw';
import hostSystemPrompt from './host-system-prompt.md?raw';
import businessOwnershipPrompt from './business-ownership-prompt.md?raw';
import skillSourcePrecedencePrompt from './skill-source-precedence-prompt.md?raw';
import piSystemPrompt from './pi-system-prompt.md?raw';
import { DEFAULT_MODEL_COMPACTION_PCT } from '../../shared/modelContextLimit.js';
import { readGlobalModelCompactionPct } from './model-context-limit-store.js';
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

export interface AgentRuntimeConfigPorts {
  readMemorySettings(): MemorySettings;
  userDataPath(): string;
  ripgrepCandidates(key: string): string[];
  codexBinaryPath(): string | undefined;
  subagentRouteMembers?(routeId: string): readonly { providerId: string; model: string }[];
}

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

export function claudeUpstreamEndpoint(): string {
  return effectiveXdGatewayBaseUrl();
}

function resolveSubagentModelForRoute(
  providerId: string | null | undefined,
  credentialMode?: string,
  routeMembers?: AgentRuntimeConfigPorts['subagentRouteMembers'],
): string | undefined {
  const stored = readSubagentModelSettings().claudeCode ?? undefined;
  if (!stored) return undefined;
  const routeId = auxiliaryRouteRefId(stored);
  if (routeId === null) return resolveSavedSubagentModel(stored, providerId, credentialMode);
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

export interface PiRuntimeConfigHost {
  readMemorySettings(): MemorySettings;
  ripgrepPath: string;
  userDataPath: string;
  endpoint(): string | undefined;
  remoteEndpoint(): string;
}

/**
 * 全局自动压缩比例(#12517)。模型级覆盖由引擎侧的 resolveModelCompactionPct
 * (engineModelResolvers / codexSpawnConfigCore,链:模型 > 全局 > 内置 90)解析;
 * 这里只供 runtimeConfig 里没有模型上下文的读取 —— Pi settings.json 的顶层
 * reserveTokens 与 Claude 的 runtimeConfig 兜底。getter 每次判断时现读,
 * 改设置不需要重启;切小窗口的换模型预检仍固定走 90,不跟日常压缩比例。
 */
function globalCompactionPct(): number {
  return readGlobalModelCompactionPct() ?? DEFAULT_MODEL_COMPACTION_PCT;
}

export function buildPiRuntimeConfig(host: PiRuntimeConfigHost): AgentRuntimeConfig {
  const ripgrepPath = host.ripgrepPath;
  const config: AgentRuntimeConfig = {
    behaviorFlags: (ctx) => ctx.spawnMode === 'remote' ? {} : toolchainThreadCapEnv(),
    taskShellEnv: inputHandoffTaskShellEnv,
    systemPrompt: composePiSystemPrompt(`${hostSystemPrompt.trim()}\n\n${businessOwnershipPrompt.trim()}`, piSystemPrompt),
    answerDeliveryPrompt: PI_ANSWER_DELIVERY_PROMPT,
    managedExecutablePaths: { ripgrep: ripgrepPath },
    userDataPath: host.userDataPath,
  };
  Object.defineProperty(config, 'piAutoCompactThresholdPct', {
    get: () => globalCompactionPct(),
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(config, 'endpoint', {
    get: () => host.endpoint(),
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(config, 'remoteEndpoint', {
    get: () => host.remoteEndpoint(),
    enumerable: true,
    configurable: false,
  });
  Object.defineProperties(config, {
    makerMemoryEnabled: {
      get: () => host.readMemorySettings().maker,
      enumerable: true,
    },
  });
  return config;
}

export function createAgentRuntimeConfigs(ports: AgentRuntimeConfigPorts) {
  let cachedBundledRipgrepDir: string | undefined;

  function bundledRipgrepDir(): string {
    if (cachedBundledRipgrepDir) return cachedBundledRipgrepDir;
    const key = platformKey();
    const file = ripgrepBinaryName();
    const candidates = ports.ripgrepCandidates(key);

    for (const dir of candidates) {
      const bin = path.join(dir, file);
      if (!fs.existsSync(bin)) continue;
      if (process.platform !== 'win32') {
        try { fs.chmodSync(bin, 0o755); } catch { }
      }
      cachedBundledRipgrepDir = dir;
      return dir;
    }

    throw new Error(
      `Bundled ripgrep not found for ${key}. Run "pnpm install:ripgrep" before starting desktop dev or packaging.`,
    );
  }

  function getRipgrepBinaryPath(): string {
    return path.join(bundledRipgrepDir(), ripgrepBinaryName());
  }

  function ensureBundledRipgrepReady(): void {
    bundledRipgrepDir();
  }

  function buildClaudeRuntimeConfig(endpointFn: () => string, resolveLocalEndpoint?: () => Promise<string>): AgentRuntimeConfig {
    const config: AgentRuntimeConfig = {
      ...(resolveLocalEndpoint ? { resolveLocalEndpoint } : {}),
      behaviorFlags: (ctx) => {
        const provider = getActiveCatalog().providers.find(entry => entry.id === ctx.sessionProviderId);
        const flags = claudeBehaviorFlagsForSpawn({
          credentialMode: ctx.credentialMode,
          providerId: ctx.sessionProviderId,
          nativeAuth: provider?.auth.native,
          supportsDeferredTools: provider?.routing['claude-code']?.supportsDeferredTools,
          oauthConnected: () => provider?.auth.native === 'claude'
            ? false : hasClaudeNativeLogin(),
        });
        return ctx.spawnMode === 'remote' ? flags : { ...flags, ...toolchainThreadCapEnv() };
      },
      taskShellEnv: inputHandoffTaskShellEnv,
      resolveClaudeToolSearch: async ctx => {
        const override = ctx.spawnMode === 'remote' ? undefined : await readUserToolSearchOverride();
        const provider = getActiveCatalog().providers.find(entry => entry.id === ctx.sessionProviderId);
        return override ?? claudeToolSearchMode(ctx.sessionProviderId, ctx.credentialMode,
          provider?.auth.native, provider?.routing['claude-code']?.supportsDeferredTools);
      },
      systemPrompt: composeHostPrompt(claudeSystemPrompt),
      answerDeliveryPrompt: ANSWER_DELIVERY_PROMPT,
      userDataPath: ports.userDataPath(),
      get memoryEnabled() {
        return ports.readMemorySettings().claudeCode;
      },
      get makerMemoryEnabled() {
        return ports.readMemorySettings().maker;
      },
    };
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
      get: () => globalCompactionPct(),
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
      get: () => resolveSubagentModelForRoute(undefined, undefined, ports.subagentRouteMembers),
      enumerable: true,
      configurable: false,
    });
    config.subagentModelForRoute = (providerId, credentialMode) =>
      resolveSubagentModelForRoute(providerId, credentialMode, ports.subagentRouteMembers);
    return config;
  }

  function buildCodexRuntimeConfig(): AgentRuntimeConfig {
    return {
      behaviorFlags: (ctx) => (ctx.spawnMode === 'remote' ? {} : toolchainThreadCapEnv()),
      taskShellEnv: inputHandoffTaskShellEnv,
      systemPrompt: composeHostPrompt(codexSystemPrompt),
      answerDeliveryPrompt: ANSWER_DELIVERY_PROMPT,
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
