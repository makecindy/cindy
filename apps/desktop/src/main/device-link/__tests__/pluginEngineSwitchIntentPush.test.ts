import { describe, expect, it } from 'vitest';

import { withoutPluginEngineSwitchIntent } from '../pluginEngineSwitchIntentPush';

describe('pending plugin-engine switch pushed to a controller that does not know it', () => {
  it('reads as no pending switch and keeps the rest of the patch', () => {
    const push = {
      sessionId: 's1',
      patch: {
        agentSwitchIntent: { targetAgentKind: 'acp', model: 'deepseek-v4', providerId: 'acp-plugin:_ns__local__dsh-acp:dsh' },
        title: 'Login page',
      },
    };
    expect(withoutPluginEngineSwitchIntent(push)).toEqual({
      sessionId: 's1',
      patch: { agentSwitchIntent: null, title: 'Login page' },
    });
    expect(push.patch.agentSwitchIntent).not.toBeNull();
  });

  it('leaves built-in switches and unrelated patches unchanged', () => {
    const builtin = { sessionId: 's1', patch: { agentSwitchIntent: { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null } } };
    expect(withoutPluginEngineSwitchIntent(builtin)).toBe(builtin);
    const cleared = { sessionId: 's1', patch: { agentSwitchIntent: null } };
    expect(withoutPluginEngineSwitchIntent(cleared)).toBe(cleared);
    const other = { sessionId: 's1', patch: { agentKind: 'acp', model: 'deepseek-v4' } };
    expect(withoutPluginEngineSwitchIntent(other)).toBe(other);
  });
});
