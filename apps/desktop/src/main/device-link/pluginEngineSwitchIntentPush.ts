export function withoutPluginEngineSwitchIntent(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  const push = payload as { patch?: unknown };
  const patch = push.patch;
  if (!patch || typeof patch !== 'object') return payload;
  const intent = (patch as { agentSwitchIntent?: unknown }).agentSwitchIntent;
  if (!isPluginEngineSwitchIntent(intent)) return payload;
  return { ...push, patch: { ...(patch as Record<string, unknown>), agentSwitchIntent: null } };
}

export function isPluginEngineSwitchIntent(intent: unknown): boolean {
  return !!intent && typeof intent === 'object'
    && (intent as { targetAgentKind?: unknown }).targetAgentKind === 'acp';
}
