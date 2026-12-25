// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';

vi.mock('@/vendor/tapdb/tapdb.esm.min.js', () => ({ default: {} }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { subscribeAll: () => () => {}, getRunningSnapshot: () => new Map() },
}));

describe('TAPDB_PROJECT_BY_REGION', () => {
  it('cn 区配对国内项目与国内采集端', async () => {
    const { TAPDB_PROJECT_BY_REGION } = await import('../analytics/tapdbClient');
    expect(TAPDB_PROJECT_BY_REGION.cn).toEqual({
      appId: 'gczef0ey3e8ogpmizs',
      serverUrl: 'https://e.tapdb.com/event',
    });
  });

  it('global 区配对国际项目与国际采集端(不得再落回国内项目)', async () => {
    const { TAPDB_PROJECT_BY_REGION } = await import('../analytics/tapdbClient');
    expect(TAPDB_PROJECT_BY_REGION.global).toEqual({
      appId: 'h08anxdfrvfocfs894',
      serverUrl: 'https://e.tapdb.ap-sg.tapapis.com/event',
    });
    expect(TAPDB_PROJECT_BY_REGION.global.appId).not.toBe(TAPDB_PROJECT_BY_REGION.cn.appId);
    expect(TAPDB_PROJECT_BY_REGION.global.serverUrl).not.toBe(
      TAPDB_PROJECT_BY_REGION.cn.serverUrl,
    );
  });

  it('dev 为内部构建身份,行为语义归 cn 系,复用国内项目', async () => {
    const { TAPDB_PROJECT_BY_REGION } = await import('../analytics/tapdbClient');
    expect(TAPDB_PROJECT_BY_REGION.dev).toEqual(TAPDB_PROJECT_BY_REGION.cn);
  });
});
