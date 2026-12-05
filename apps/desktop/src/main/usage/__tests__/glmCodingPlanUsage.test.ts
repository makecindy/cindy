import { beforeEach, describe, expect, it, vi } from 'vitest';

// 本机目录(供应商列表)是「本轮来源是不是智谱 GLM Coding Plan」的判据。
const catalog = vi.hoisted(() => ({
  providers: [] as Array<{ id: string; routing: Record<string, unknown>; models: Record<string, unknown[]> }>,
}));

vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: () => ({ providers: catalog.providers }),
}));

import { isGlmCodingPlanTurnRoute } from '../glmCodingPlanUsage.js';

const CODING_CN = {
  upstream: 'https://open.bigmodel.cn/api/anthropic',
  wireProtocol: 'anthropic-messages',
  authStrategy: 'api-key-header',
};
const CODING_GLOBAL = {
  upstream: 'https://api.z.ai/api/coding/paas/v4',
  wireProtocol: 'anthropic-messages',
  authStrategy: 'api-key-header',
};
const PAAS_CN = {
  upstream: 'https://open.bigmodel.cn/api/paas/v4',
  wireProtocol: 'anthropic-messages',
  authStrategy: 'api-key-header',
};
const PROXY = {
  upstream: 'https://glm-proxy.example.com/api/anthropic',
  wireProtocol: 'anthropic-messages',
  authStrategy: 'api-key-header',
};

function provider(id: string, routing: Record<string, unknown>) {
  return { id, routing, models: {} };
}

describe('isGlmCodingPlanTurnRoute', () => {
  beforeEach(() => {
    catalog.providers = [];
  });

  it('accepts the coding-plan endpoint of the runtime that actually ran', () => {
    catalog.providers = [provider('zhipu', { 'claude-code': CODING_CN })];
    expect(isGlmCodingPlanTurnRoute('zhipu', 'claude-code', 'glm-5.3')).toBe(true);
    expect(isGlmCodingPlanTurnRoute('zhipu', 'codex', 'glm-5.3')).toBe(false);
  });

  it('rejects a pay-as-you-go route of the same provider', () => {
    // 同一供应商:claude-code 走套餐端点,pi 走按量端点。失败的这一轮走哪条才算数。
    catalog.providers = [provider('zhipu', { 'claude-code': CODING_CN, pi: PAAS_CN })];
    expect(isGlmCodingPlanTurnRoute('zhipu', 'claude-code')).toBe(true);
    expect(isGlmCodingPlanTurnRoute('zhipu', 'pi')).toBe(false);
  });

  it('accepts both official origins and rejects proxies or custom domains', () => {
    catalog.providers = [
      provider('coding-cn', { pi: CODING_CN }),
      provider('coding-global', { pi: CODING_GLOBAL }),
      provider('proxy', { pi: PROXY }),
    ];
    expect(isGlmCodingPlanTurnRoute('coding-cn', 'pi')).toBe(true);
    expect(isGlmCodingPlanTurnRoute('coding-global', 'pi')).toBe(true);
    expect(isGlmCodingPlanTurnRoute('proxy', 'pi')).toBe(false);
  });

  it('is false without a provider, without the runtime route, or for a disabled route', () => {
    catalog.providers = [
      provider('zhipu', { 'claude-code': { ...CODING_CN, disabled: true } }),
    ];
    expect(isGlmCodingPlanTurnRoute(null, 'claude-code')).toBe(false);
    expect(isGlmCodingPlanTurnRoute('missing', 'claude-code')).toBe(false);
    expect(isGlmCodingPlanTurnRoute('zhipu', 'claude-code')).toBe(false);
  });
});