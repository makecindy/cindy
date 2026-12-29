import type { AgentDeps } from '@cindy/maker-core';
import { isClaudeSubscriptionProvider, type Catalog } from '@cindy/model-providers';
import { resolveRouteContextWindowBounds, resolveShareClientDefaultWindow } from '../../shared/sessionContextWindow.js';

import { readModelContextLimit, resolveModelCompactionPct } from './model-context-limit-store.js';
import {
  resolveModelDefaultContextWindow,
  resolveModelMaxOutputTokens,
  resolveModelSupportsAudioInput,
  resolveVerifiedContextWindow,
} from './catalog-to-descriptors.js';
import { readCodexContextWindowInfo } from './codex-context-window.js';
import { prepareCodexNativeRequestCatalog, supportsCodexNativeRequestTier } from './codex-custom-context-catalog.js';
import { needsOpenAiApiCodexFastDeclaration } from './codex-api-model-capabilities.js';
import { resolveRouteModelEfforts, type ModelContextProviderResolver } from './routeModelEfforts.js';

export type { ModelContextProviderResolver };

export interface EngineModelResolverPorts {
  getCatalog(): Catalog;
  resolveContextProviderId: ModelContextProviderResolver;
}

export type ClaudeModelResolvers = Required<Pick<AgentDeps,
  | 'resolveModelContextLimit'
  | 'resolveModelMaxOutputTokens'
  | 'resolveModelCompactionPct'
  | 'resolveVerifiedContextWindow'
  | 'resolveModelEfforts'
  | 'resolveClaudeSdkModelMetadata'
>>;

export function createClaudeModelResolvers(ports: EngineModelResolverPorts): ClaudeModelResolvers {
  const { getCatalog, resolveContextProviderId } = ports;
  return {
    resolveClaudeSdkModelMetadata: (providerId, modelId) => {
      const catalog = getCatalog();
      const source = resolveContextProviderId(catalog, 'claude-code', providerId, modelId);
      const provider = catalog.providers.find((provider) => provider.id === source);
      const models = provider?.models['claude-code'];
      if (!models) return null;
      const model = models.find((model) => model.id === modelId);
      if (!model) return null;
      return {
        contextWindow: Math.max(model.contextWindow, model.contextWindowMax ?? 0),
        supportsOneMillionSuffix: isClaudeSubscriptionProvider(provider)
          || models.some((candidate) => candidate.id === `${modelId}[1m]`),
      };
    },
    resolveModelContextLimit: (providerId, modelId) => {
      const catalog = getCatalog();
      const source = resolveContextProviderId(catalog, 'claude-code', providerId, modelId);
      return source ? readModelContextLimit('claude-code', source, modelId)
        ?? resolveModelDefaultContextWindow(catalog, 'claude-code', source, modelId) : null;
    },
    resolveModelMaxOutputTokens: (providerId, modelId) => {
      const catalog = getCatalog();
      const source = resolveContextProviderId(catalog, 'claude-code', providerId, modelId);
      return resolveModelMaxOutputTokens(catalog, 'claude-code', source, modelId);
    },
    resolveModelCompactionPct: (providerId, modelId) => {
      const source = resolveContextProviderId(getCatalog(), 'claude-code', providerId, modelId);
      return resolveModelCompactionPct(getCatalog(), 'claude-code', source, modelId);
    },
    resolveVerifiedContextWindow: (providerId, modelId, workingBudget) => {
      const catalog = getCatalog();
      const source = resolveContextProviderId(catalog, 'claude-code', providerId, modelId);
      return resolveVerifiedContextWindow(catalog, 'claude-code', source, modelId, workingBudget);
    },
    resolveModelEfforts: (providerId, modelId) =>
      resolveRouteModelEfforts(resolveContextProviderId, getCatalog(), 'claude-code', providerId, modelId),
  };
}

export interface CodexModelResolverPorts extends EngineModelResolverPorts {
  getCodexHome(): string;
  getCodexBinaryPath(): string;
}

export type CodexModelResolvers = Required<Pick<AgentDeps,
  | 'resolveModelContextLimit'
  | 'resolveModelCompactionPct'
  | 'resolveVerifiedContextWindow'
  | 'resolveCodexContextWindowInfo'
  | 'prepareCodexNativeRequestCatalog'
  | 'supportsCodexNativeRequestTier'
  | 'resolveCodexThreadContextWindow'
  | 'resolveCodexModelSupportsAudioInput'
  | 'needsCodexFastCatalog'
>>;

export function createCodexModelResolvers(ports: CodexModelResolverPorts): CodexModelResolvers {
  const { getCatalog, resolveContextProviderId } = ports;
  return {
    resolveModelContextLimit: (providerId, modelId) => {
      const source = resolveContextProviderId(getCatalog(), 'codex', providerId, modelId);
      return source ? readModelContextLimit('codex', source, modelId) : null;
    },
    resolveModelCompactionPct: (providerId, modelId) => {
      const source = resolveContextProviderId(getCatalog(), 'codex', providerId, modelId);
      return resolveModelCompactionPct(getCatalog(), 'codex', source, modelId);
    },
    resolveVerifiedContextWindow: (providerId, modelId) =>
      resolveVerifiedContextWindow(getCatalog(), 'codex',
        resolveContextProviderId(getCatalog(), 'codex', providerId, modelId), modelId),
    resolveCodexContextWindowInfo: (modelId, config, reportedUsableWindow, codexHome) =>
      readCodexContextWindowInfo({ codexHome: codexHome ?? ports.getCodexHome(), binaryPath: ports.getCodexBinaryPath(), modelId, config, reportedUsableWindow }),
    prepareCodexNativeRequestCatalog,
    supportsCodexNativeRequestTier: route =>
      supportsCodexNativeRequestTier({ ...route, binaryPath: ports.getCodexBinaryPath() }),
    needsCodexFastCatalog: (providerId, modelId) => {
      const catalog = getCatalog();
      const source = resolveContextProviderId(catalog, 'codex', providerId, modelId);
      return needsOpenAiApiCodexFastDeclaration(catalog.providers.find(provider => provider.id === source), modelId);
    },
    resolveCodexModelSupportsAudioInput: (providerId, modelId) => {
      const catalog = getCatalog();
      const source = resolveContextProviderId(catalog, 'codex', providerId, modelId);
      return resolveModelSupportsAudioInput(catalog, 'codex', source, modelId);
    },
    resolveCodexThreadContextWindow: (providerId, modelId) => {
      const source = resolveContextProviderId(getCatalog(), 'codex', providerId, modelId);
      const override = source ? readModelContextLimit('codex', source, modelId) : null;
      return override ?? resolveModelDefaultContextWindow(
        getCatalog(), 'codex', source, modelId,
      );
    },
  };
}

export type PiModelResolvers = Required<Pick<AgentDeps, 'resolveModelContextLimit' | 'resolveModelCompactionPct'>>;

export function createPiModelResolvers(ports: EngineModelResolverPorts): PiModelResolvers {
  const { getCatalog, resolveContextProviderId } = ports;
  return {
    resolveModelContextLimit: (providerId, modelId, options) => {
      const catalog = getCatalog();
      const source = resolveContextProviderId(catalog, 'pi', providerId, modelId);
      if (!source) return null;
      const limit = readModelContextLimit('pi', source, modelId);
      if (options?.hostedGuest) {
        const bounds = resolveRouteContextWindowBounds(catalog, 'pi', source, modelId, 'share');
        if (bounds) return resolveShareClientDefaultWindow(limit, bounds.defaultWindow, bounds.maxWindow);
      }
      return limit ?? resolveModelDefaultContextWindow(catalog, 'pi', source, modelId);
    },
    resolveModelCompactionPct: (providerId, modelId) => {
      const source = resolveContextProviderId(getCatalog(), 'pi', providerId, modelId);
      return resolveModelCompactionPct(getCatalog(), 'pi', source, modelId);
    },
  };
}
