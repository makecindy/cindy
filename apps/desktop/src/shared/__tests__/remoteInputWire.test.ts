import { describe, expect, it } from 'vitest';
import { toRemoteInputCreateOpts, toRemoteInputInvokeArgs } from '../remoteInputWire';

const pluginCreateOpts = {
  agentKind: 'acp' as const,
  workingDir: '/repo',
  model: 'gemini-pro',
  providerId: 'acp-plugin:cindy-antigravity-acp:antigravity',
};
const wireCreateOpts = { ...pluginCreateOpts, agentKind: 'claude-code' };
const pluginItem = { clientId: 'c-1', text: 'hi', createOpts: pluginCreateOpts };

describe('remote input wire value for plugin engine sessions', () => {
  it('sends the pre-0.1.205 claude-code value and keeps the plugin provider', () => {
    expect(toRemoteInputCreateOpts(pluginCreateOpts)).toEqual(wireCreateOpts);
    expect(pluginCreateOpts.agentKind).toBe('acp');
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('leaves %s createOpts as the same object', agentKind => {
    const createOpts = { ...pluginCreateOpts, agentKind };
    expect(toRemoteInputCreateOpts(createOpts)).toBe(createOpts);
  });

  it.each([
    ['maker:input:enqueue', ['s-1', pluginItem, { sendAtMs: 1 }], ['s-1', { ...pluginItem, createOpts: wireCreateOpts }, { sendAtMs: 1 }]],
    ['maker:input:steer', ['s-1', pluginItem, { touchUserSend: true }], ['s-1', { ...pluginItem, createOpts: wireCreateOpts }, { touchUserSend: true }]],
    ['maker:input:update-content', ['s-1', 'c-1', pluginItem], ['s-1', 'c-1', { ...pluginItem, createOpts: wireCreateOpts }]],
    ['maker:input:compact', ['s-1', pluginCreateOpts, { userName: 'u' }], ['s-1', wireCreateOpts, { userName: 'u' }]],
    ['maker:session:prewarm', ['s-1', { ...pluginCreateOpts, purpose: 'pi-skill-dispatch' }], ['s-1', { ...wireCreateOpts, purpose: 'pi-skill-dispatch' }]],
    ['maker:send', ['s-1', { type: 'user', content: 'hi' }, pluginCreateOpts], ['s-1', { type: 'user', content: 'hi' }, wireCreateOpts]],
  ])('rewrites only the createOpts carried by %s', (channel, args, expected) => {
    const before = structuredClone(args);
    expect(toRemoteInputInvokeArgs(channel, args)).toEqual(expected);
    expect(args).toEqual(before);
  });

  it.each([
    ['maker:switch-session-agent', ['s-1', { targetAgentKind: 'acp', providerId: pluginCreateOpts.providerId }]],
    ['maker:worker:dispatch-ui-assignment', [{ agentKind: 'acp', createOpts: pluginCreateOpts }]],
    ['maker:input:enqueue', ['s-1', { ...pluginItem, createOpts: { ...pluginCreateOpts, agentKind: 'codex' } }]],
    ['maker:input:enqueue', ['s-1', null]],
    ['maker:send', ['s-1', { type: 'user', content: 'hi' }]],
  ])('passes %s arguments through unchanged', (channel, args) => {
    expect(toRemoteInputInvokeArgs(channel, args)).toBe(args);
  });
});
