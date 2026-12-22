import type {
  AgentCredentialMode,
  ClaudeSubagentModelAccessResult,
} from '@cindy/maker-core';

import {
  getActiveCatalog,
  getXdGatewayModelAccessSnapshot,
} from './active-catalog.js';
import { classifyClaudeSubagentModelAccess } from './subagent-model-access-policy.js';

export interface ClaudeSubagentModelAccessPorts {
  readClaudeApiKey: () => string | null | undefined;
  getDesktopProviderService: () => { listProviders(options: { allowSideEffects: false; catalog: ReturnType<typeof getActiveCatalog> }): Promise<Parameters<typeof classifyClaudeSubagentModelAccess>[0]['providers']> };
}

export function createClaudeSubagentModelAccess(ports: ClaudeSubagentModelAccessPorts) {
const { readClaudeApiKey, getDesktopProviderService } = ports;


async function resolveDesktopClaudeSubagentModelAccess(context: {
  providerId?: string | null;
  parentModel: string;
  credentialMode?: AgentCredentialMode;
  model: string;
}): Promise<ClaudeSubagentModelAccessResult> {
  try {
    const providers = await getDesktopProviderService().listProviders({
      allowSideEffects: false,
      catalog: getActiveCatalog(),
    });
    return classifyClaudeSubagentModelAccess({
      providerId: context.providerId,
      credentialMode: context.credentialMode,
      model: context.model,
      gatewayKeyAvailable: Boolean(readClaudeApiKey()),
      xdSnapshot: getXdGatewayModelAccessSnapshot(),
      providers,
    });
  } catch {
    return { status: 'unknown' };
  }
}

return { resolveDesktopClaudeSubagentModelAccess };
}
