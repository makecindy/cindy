import { createModelRequestIdentity, MODEL_REQUEST_SOURCE } from '@cindy/maker-core/tool-lifecycle';
import { expect, it, vi } from 'vitest';
import { captureModelResponse } from '../../maker-host/model-request-usage.js';
import { createGhostSessionTap } from '../index.js';

const { publish } = vi.hoisted(() => ({ publish: vi.fn() }));

vi.mock('../runtimePluginHost.desktop.js', () => ({
  createDesktopRuntimePluginHost: () => ({
    isGhostEligibleSession: async (agentKind: string) => ({ outcome: 'eligible', agentKind }),
    getGhostSubscriptionGateway: () => ({ publish }),
  }),
}));

it.each(['codex', 'claude-code'] as const)('attributes %s requests while the PR fallback observes the same turn', async agent => {
  const tap = createGhostSessionTap(agent);
  const scope = { threadId: 'main', turnId: 'turn' };
  const identity = createModelRequestIdentity();
  const source = agent === 'codex' ? { agent, ...scope } : { agent, messageId: 'msg' };
  const response = agent === 'codex'
    ? { type: 'response.completed', response: { id: 'id', usage: { input_tokens: 17, output_tokens: 3, input_tokens_details: { cached_tokens: 7 } } } }
    : { type: 'message', id: 'msg' };
  const counts = { inputTokens: 10, outputTokens: 3, cacheReadTokens: 7 };
  const rows = [{ ...counts, [MODEL_REQUEST_SOURCE]: source }];
  const data = agent === 'codex'
    ? { usage: { ...counts, segments: rows } }
    : { usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 7 }, usageSegments: rows };
  try {
    tap.handleEvent({ type: 'status', source: agent, data: { isRunning: true } });
    await Promise.resolve();
    captureModelResponse(agent, identity, agent === 'codex' ? scope : undefined)!(response);
    tap.handleEvent({ type: 'done', source: agent, data });
    expect(publish).toHaveBeenCalledWith('turn', 'did-turn-end', expect.objectContaining({
      sessionId: agent, usage: { ...counts, requests: [{ ...counts, ...identity }] },
    }));
    expect(captureModelResponse(agent, identity)).toBeUndefined();
  } finally {
    tap.dispose();
  }
});
