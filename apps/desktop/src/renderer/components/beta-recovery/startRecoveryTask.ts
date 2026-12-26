import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../../shared/agentKindConversion';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { resolveDirectLocalSessionDefaults } from '@/features/cc-agent/lib/directLocalSessionDefaults';
import { makerChatStore } from '@/lib/makerChatStore';
import * as sessionService from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';
import { getDraft } from '@/state/newMakerDraft';

export async function startRecoveryTask(request: string) {
  const owner = getDataOwnerGeneration();
  if (!owner.dataOwnerId) return;
  const draft = getDraft();
  const agentKind = normalizeDbAgentKind(draft.localBuiltinVendor ?? draft.vendor);
  const defaults = resolveDirectLocalSessionDefaults(agentKind);
  const session = await sessionService.create({ ...defaults, agentKind, workspaceKind: 'dialogue' });
  if (!isDataOwnerGenerationCurrent(owner) || !session.workingDir) return;
  sessionsStore.prependCreated(session);
  makerChatStore.setSessionRuntime(session.id, {
    agentKind: dbToMakerAgentKind(agentKind),
    fastMode: defaults.fastMode,
    sessionProviderId: defaults.providerId,
  });
  const accepted = await makerChatStore.sendMessage(
    session.id,
    request,
    defaults.model,
    defaults.effort,
    defaults.permissionMode,
    session.workingDir,
  );
  if (accepted && isDataOwnerGenerationCurrent(owner)) return session.id;
}
