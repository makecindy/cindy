import type { AgentKind } from '@cindy/model-providers';
import {
  readKimiCodingAccountUsage, readOpenCodeGoAccountUsage, readProviderAccountUsage, readZhipuCodingPlanAccountUsage,
} from '../maker-host/provider-account-usage.js';

export function providerPlanUsageReaders(forceRefresh: (id: string) => boolean) {
  const request = (providerId: string, agent?: AgentKind) => ({ providerId, agent, forceRefresh: forceRefresh(providerId) });
  const readPlanUsage = (id: string, agent?: AgentKind) => readProviderAccountUsage(request(id, agent));
  return {
    readPlanUsage,
    readKimi: (id: string, agent: AgentKind) => readKimiCodingAccountUsage(request(id, agent)),
    readOpenCodeGo: (id: string, agent: AgentKind) => readOpenCodeGoAccountUsage(request(id, agent)),
    readZhipu: (id: string, agent: AgentKind) => readZhipuCodingPlanAccountUsage(request(id, agent)),
    readQianfanPersonal: readPlanUsage,
    readBailianPersonal: readPlanUsage,
    readBailianCoding: readPlanUsage,
  };
}
