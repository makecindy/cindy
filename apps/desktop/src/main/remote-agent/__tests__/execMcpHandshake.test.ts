import { describe, expect, it } from 'vitest';

import {
  createMcpHandshakeTracker,
  skippedStartupMcpServerCount,
  startupMcpFailureFields,
  unreadyStartupMcpServers,
  type McpServerHandshake,
} from '../execMcpHandshake.js';

const ready: McpServerHandshake = {
  attempted: 1, failed: 0, unanswered: 0, initialized: true, toolsListAttempted: true, toolsListed: true,
};

const absent: McpServerHandshake = {
  attempted: 0, failed: 0, unanswered: 0, initialized: false, toolsListAttempted: false, toolsListed: false,
};

function stalled(overrides: Partial<McpServerHandshake> = {}): McpServerHandshake {
  return { ...ready, unanswered: 1, failed: 1, toolsListed: false, ...overrides };
}

function errored(overrides: Partial<McpServerHandshake> = {}): McpServerHandshake {
  return { ...ready, failed: 1, toolsListed: false, ...overrides };
}

describe('unreadyStartupMcpServers', () => {
  it('必需服务与其它服务都就绪时不拦任务', () => {
    expect(unreadyStartupMcpServers({ cindy_exec: ready, cindy: ready, cindy_helper: ready })).toEqual([]);
  });

  it('必需服务缺失时排在最前', () => {
    expect(unreadyStartupMcpServers({ cindy: ready })).toEqual(['cindy_exec']);
  });

  it('必需服务没初始化时排在最前，后面跟未答复的可选服务', () => {
    const snapshot = {
      cindy_exec: { ...ready, initialized: false },
      cindy: stalled(),
      cindy_helper: ready,
    };
    expect(unreadyStartupMcpServers(snapshot)).toEqual(['cindy_exec', 'cindy']);
  });

  it('可选服务没等到答复时算未就绪', () => {
    expect(unreadyStartupMcpServers({ cindy_exec: ready, cindy: stalled() })).toEqual(['cindy']);
  });

  it('可选服务先没等到答复、之后成功列出工具时不拦任务', () => {
    expect(unreadyStartupMcpServers({
      cindy_exec: ready,
      cindy: stalled({ toolsListed: true }),
    })).toEqual([]);
  });

  it('可选服务很快答复了错误（没有等待超时）时不拦任务', () => {
    expect(unreadyStartupMcpServers({
      cindy_exec: ready,
      broken: errored(),
    })).toEqual([]);
  });

  it('未就绪的可选服务按名字排序，结果稳定', () => {
    expect(unreadyStartupMcpServers({
      cindy_exec: ready,
      zeta: stalled(),
      alpha: stalled(),
      middle: ready,
    })).toEqual(['alpha', 'zeta']);
  });

  it('本机应用可把自己的 MCP 指定为必需服务', () => {
    expect(unreadyStartupMcpServers({ 'local-app': absent, cindy_exec: ready }, 'local-app'))
      .toEqual(['local-app']);
  });

  it('未做的可选服务不算未就绪', () => {
    expect(unreadyStartupMcpServers({ cindy_exec: ready, optional_unused: absent })).toEqual([]);
  });
});

describe('startupMcpFailureFields', () => {
  it('reports only fixed categories for a private application failing to list tools', () => {
    const server = 'private-application-name';
    const tracker = createMcpHandshakeTracker();
    tracker.begin({ server, hasInitialize: true, hasToolsList: false })?.('ok');
    tracker.begin({ server, hasInitialize: false, hasToolsList: true })?.('rpc-error');
    const snapshot = tracker.finish();
    expect(startupMcpFailureFields(snapshot, unreadyStartupMcpServers(snapshot, server), server)).toEqual({
      serverRole: 'application', handshakeMethod: 'tools/list', handshakeOutcome: 'rpc-error',
      attemptedServers: 1, unreadyServers: 1,
    });
  });

  it('does not attribute a batch error to one of its requests', () => {
    const tracker = createMcpHandshakeTracker();
    tracker.begin({ server: 'cindy_exec', hasInitialize: true, hasToolsList: true })?.('failed');
    const snapshot = tracker.finish();
    expect(startupMcpFailureFields(snapshot, unreadyStartupMcpServers(snapshot))).toEqual({
      serverRole: 'executor', handshakeMethod: 'batch', handshakeOutcome: 'failed',
      execReady: false, attemptedServers: 1, unreadyServers: 1,
    });
  });

  it('keeps an unanswered optional request distinct from a later server rejection', () => {
    const server = 'private-optional-name';
    const tracker = createMcpHandshakeTracker();
    tracker.begin({ server, hasInitialize: true, hasToolsList: false });
    tracker.begin({ server, hasInitialize: false, hasToolsList: true })?.('rpc-error');
    const snapshot = { ...tracker.finish(), cindy_exec: ready };
    expect(startupMcpFailureFields(snapshot, unreadyStartupMcpServers(snapshot))).toEqual({
      serverRole: 'optional', handshakeMethod: 'initialize', handshakeOutcome: 'unanswered',
      execReady: true, attemptedServers: 2, unreadyServers: 1,
    });
  });
});

describe('skippedStartupMcpServerCount', () => {
  it('只统计答复了错误被跳过的可选服务', () => {
    const snapshot = {
      cindy_exec: ready,
      broken: errored(),
      also_broken: errored({ toolsListed: false, initialized: false }),
      stuck: stalled(),
      fine: ready,
    };
    expect(skippedStartupMcpServerCount(snapshot)).toBe(2);
  });

  it('必需服务自身出错不计入被跳过的可选服务', () => {
    expect(skippedStartupMcpServerCount({ cindy_exec: errored() })).toBe(0);
  });
});
