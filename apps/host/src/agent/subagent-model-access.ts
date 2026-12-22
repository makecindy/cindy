import { createClaudeSubagentModelAccess, type ClaudeSubagentModelAccessPorts } from '../../../desktop/src/main/maker-host/subagentModelAccessCore.js';

type ProviderViews = Awaited<ReturnType<ReturnType<ClaudeSubagentModelAccessPorts['getDesktopProviderService']>['listProviders']>>;

export function createHostClaudeSubagentModelAccess(options: {
  readGatewayKey: () => string | null | undefined;
  listProviderViews: () => Promise<ProviderViews>;
}) {
  const access = createClaudeSubagentModelAccess({
    readClaudeApiKey: () => options.readGatewayKey(),
    getDesktopProviderService: () => ({ listProviders: () => options.listProviderViews() }),
  });
  return access.resolveDesktopClaudeSubagentModelAccess;
}
