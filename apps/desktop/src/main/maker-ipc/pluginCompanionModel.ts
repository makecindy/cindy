import type { PluginTaskRoute } from '../../shared/pluginTasks.js';

interface Profile {
  agentKind: string;
  model: string;
  providerId?: string | null;
  effort?: string | null;
  fastMode: PluginTaskRoute['fastMode'];
  agentDeviceId?: string | null;
}

export async function readCompanionModel(id: string, guard: () => void, deps: {
  localIdentity(id: string, guard: () => void): Promise<{ id: string }>;
  read(sessionId: string): Promise<Profile | null>;
  resolve(kind: 'claude-code' | 'codex' | 'pi', model: string): Promise<string | null>;
}): Promise<PluginTaskRoute> {
  guard();
  const session = await deps.localIdentity(id, guard);
  guard();
  const profile = await deps.read(session.id);
  guard();
  if (!profile?.model) throw Error('TARGET_UNAVAILABLE');
  const { agentKind, model, agentDeviceId, effort, fastMode } = profile;
  if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp')
    throw Error('TARGET_UNAVAILABLE');
  const providerId = profile.providerId?.trim() ||
    (!agentDeviceId && agentKind !== 'acp' ? await deps.resolve(agentKind, model) : null);
  guard();
  if (!providerId || (await deps.localIdentity(id, guard)).id !== session.id) throw Error('TARGET_UNAVAILABLE');
  guard();
  return {
    agentKind: agentKind === 'claude-code' ? 'cc' : agentKind,
    model, providerId, effort: effort ?? '', fastMode,
    ...(agentDeviceId ? { agentDeviceId } : {}),
  };
}
