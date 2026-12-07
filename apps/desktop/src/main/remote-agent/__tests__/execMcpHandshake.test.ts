/**
 * 启动期 MCP 握手「哪些服务算未就绪」的判定（#15525）。
 *
 * 语义边界：
 *  - 必需服务（默认 `cindy_exec`）只看「是否成功初始化」，缺失或没初始化一律算未就绪，且排在最前；
 *  - 其它服务只拦「引擎没等到答复」——`unanswered > 0` 且之后没有成功的 `tools/list` 兜底；
 *  - 很快答复了错误（JSON-RPC 错误 / 4xx / 坏正文）的可选服务，引擎会跳过它，不该拖垮整个任务；
 *  - 诊断用的 `skippedStartupMcpServerCount` 统计「答复了错误被跳过」的可选服务，不含必需服务与卡住的。
 */
import { describe, expect, it } from 'vitest';

import {
  skippedStartupMcpServerCount,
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
