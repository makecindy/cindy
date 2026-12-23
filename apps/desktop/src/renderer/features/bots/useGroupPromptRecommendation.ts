import { useEffect, useMemo } from 'react';
import type { BotGroupTrackedMention } from '@cindy/maker-shared/botGroupMentions';
import { stripBotGroupAttachmentLinks } from '../../../shared/botGroupChat';
import type { BotGroupMemberView, BotGroupMessageView } from '../../../shared/botGroupChat';
import type { GroupPromptRequest } from '../../../shared/groupPrompt';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getPromptRecommendationPreference, usePromptRecommendationPreference } from '@/hooks/usePromptRecommendationPreference';
import { usePromptRecommendationPrediction } from '@/hooks/usePromptRecommendationPrediction';
import { makerChatStore } from '@/lib/makerChatStore';
import { localGroupTaskIdentity } from './botGroupTaskResultRead';
import { dismissPromptRecommendation, getSessionSnapshot, observeGroupCompletion, usePromptRecommendation } from '@/lib/promptRecommendationStore';

export interface GroupReplyScope {
  groupId: string;
  rootId?: string;
  root?: BotGroupMessageView | null;
  messages: readonly BotGroupMessageView[];
}

// Only confirmed mentions may prefix a suggestion. Names alone are ambiguous.
function recipient(text: string, tracked: readonly BotGroupTrackedMention[], caret: number,
  members: readonly BotGroupMemberView[]) {
  if (!text) return undefined;
  let end = 0;
  let selected: BotGroupTrackedMention | undefined;
  for (const token of [...tracked].sort((a, b) => a.start - b.start)) {
    if (token.start < end || text.slice(end, token.start).trim() || !text.startsWith('@' + token.label, token.start)) return null;
    end = token.start + token.label.length + 1;
    if (!selected || token.start <= caret) selected = token;
  }
  if (!selected || text.slice(end).trim()) return null;
  return members.find(m => m.botId === selected.botId && !m.isSelf &&
    (!m.actorKind || m.actorKind === 'bot')) ?? null;
}

function material(scope: GroupReplyScope, target?: BotGroupMemberView) {
  const recent: BotGroupMessageView[] = [];
  for (let i = scope.messages.length - 1; i >= 0 && recent.length < 6; i--) {
    const m = scope.messages[i]!;
    if ((m.threadRootId ?? undefined) !== scope.rootId || m.kind === 'round-end') continue;
    if (!recent.length && (m.deleted || m.kind !== 'message' || m.authorKind !== 'bot' || m.runtimeFailureCode)) return;
    if (!m.deleted && m.kind === 'message' && !m.runtimeFailureCode) recent.unshift(m);
  }
  const root = scope.root && scope.root.id === scope.rootId && !scope.root.deleted ? scope.root : undefined;
  if (root && recent.length < 6 && !recent.some(m => m.id === root.id)) recent.unshift(root);
  const last = recent.at(-1);
  if (!last || last.kind !== 'message' || last.authorKind !== 'bot' || last.runtimeFailureCode) return;
  const reply = target ? recent.findLast(m => m.authorBotId === target.botId && m.authorKind === 'bot')
    ?? (root?.kind === 'message' && root.authorKind === 'bot' && root.authorBotId === target.botId ? root : undefined)
    ?? scope.messages.findLast(m => (m.threadRootId ?? undefined) === scope.rootId && m.authorBotId === target.botId
      && m.kind === 'message' && m.authorKind === 'bot' && !m.deleted && !m.runtimeFailureCode) : last;
  if (last.liveTask && last.liveTask.state !== 'idle') return;
  if (last.task && last.task.state !== 'completed') return;
  const request: GroupPromptRequest = { groupContext: [] };
  for (const m of recent) {
    const body = stripBotGroupAttachmentLinks(m.content || m.liveTask?.summary || m.liveTask?.title || '').trim();
    if (!body || m.authorKind === 'system') continue;
    const role = m.authorKind === 'bot' ? 'assistant' : 'user';
    const speaker = target && m.authorBotId === target.botId ? 'Recipient' : m.authorName.slice(0, 60);
    request.groupContext.push({ role, content: (speaker + ': ' + body).slice(0, role === 'user' ? 400 : 600) });
  }
  if (!request.groupContext.length) return;
  const contextKey = JSON.stringify({
    messages: recent.map(m => [m.id, m.revision]),
    context: request.groupContext,
  });
  if (target) {
    const name = (target.displayName || target.name).slice(0, 80);
    const previous = reply && stripBotGroupAttachmentLinks(reply.content).trim().slice(-340);
    request.groupContext = request.groupContext.slice(-5);
    request.groupContext.push({ role: 'assistant', content:
      'Next recipient: ' + name + ' (' + (target.assistant ? 'group assistant' : target.role ?? 'buddy') +
      '). Predict only the text after the mention.' + (previous ? ' Recipient last said: ' + previous : '') });
  }
  return { last, reply, request, contextKey };
}

export function useGroupPromptRecommendation(scope: GroupReplyScope | undefined, available: boolean,
  text: string, tracked: readonly BotGroupTrackedMention[], caret: number, members: readonly BotGroupMemberView[]) {
  const { enabled } = usePromptRecommendationPreference();
  const target = recipient(text, tracked, caret, members);
  const { groupId, rootId, root, messages } = scope ?? {};
  const candidate = useMemo(() => enabled && groupId && messages
    ? material({ groupId, rootId, root, messages }, target ?? undefined) : undefined,
    [groupId, rootId, root, messages, target, enabled]);
  const canPredict = available && enabled && target !== null && !!candidate;
  const revision = candidate?.last.sequence ?? 0;
  const key = candidate && scope ? JSON.stringify(['group', getDataOwnerGeneration(), scope.groupId, scope.rootId,
    target?.botId, candidate.last.id, revision, candidate.last.revision, candidate.last.liveTask?.state, candidate.last.task?.state,
    scope.root?.revision, candidate.reply?.id, candidate.reply?.revision, candidate.contextKey]) : undefined;
  const recommendation = usePromptRecommendation(key);
  useEffect(() => {
    if (key) return observeGroupCompletion(key, revision);
  }, [key, revision]);
  usePromptRecommendationPrediction({
    sessionId: key, recommendation, canPredict,
    predict: async (_, current) => {
      if (!candidate || !current() || !getPromptRecommendationPreference()) return null;
      const { reply, request } = candidate;
      // A newer speaker changes the conversation. In that case the recipient's
      // earlier answer is context, not a reusable completion for the new turn.
      const ref = reply === candidate.last ? reply?.process : undefined;
      let completedTask: GroupPromptRequest['completedTask'];
      const taskIdentity = scope && reply && ref
        ? localGroupTaskIdentity(scope.groupId, members, scope.messages, reply)
        : null;
      if (taskIdentity && ref && reply) {
        const source = makerChatStore.getLastGroupTaskReply(ref.sessionId);
        const task = getSessionSnapshot(ref.sessionId);
        if (task && (task.phase === 'predicting' || task.phase === 'ready') &&
          source?.clientId === ref.clientId && source.content === reply.content) {
          completedTask = { id: ref.sessionId, revision: task.revision };
        }
      }
      const { prompt } = await window.electronAPI.maker.predictGroupPrompt(completedTask ? { ...request, completedTask } : request);
      return current() ? prompt : null;
    },
  });
  const prompt = canPredict && recommendation?.phase === 'ready' ? recommendation.prompt : null;
  return { prompt, consume() {
    if (!key || !prompt || getSessionSnapshot(key) !== recommendation || !getPromptRecommendationPreference()) return false;
    dismissPromptRecommendation(key, revision);
    return true;
  } };
}
