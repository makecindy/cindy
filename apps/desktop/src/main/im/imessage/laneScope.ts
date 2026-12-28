import type { BlueBubblesIM } from '@cindy/im';
import {
  evaluateCapabilityPolicy,
  resolveHostExecutionSubject,
} from '@cindy/maker-shared/execution-policy';
import { isSharedGuestTurnActive } from '../../maker-host/sharedGuestTurnRegistry.js';
import type { IMessageToolScope } from '../shared/channelToolScope';

export interface IMessageLaneScopeDeps {
  session(sessionId: string): { instanceId: string; getCurrentTurnOrigin(): { kind: string; runId?: string } | null } | undefined;
  input(sessionId: string): { ownerInput: boolean; accountScoped?: boolean; key: string; boundary: unknown };
  channelLink(sessionId: string): Promise<{ botId: string; routeKey: string | null } | null>;
  target(botId: string, routeKey: string): { im: IMessageToolScope['im'] & Pick<BlueBubblesIM, 'isGroup' | 'botContextId'>; chat: string } | null;
  boundary(): unknown;
  isSharedGuest?(sessionId: string): boolean;
}

export async function resolveIMessageLaneScope(
  context: { sessionId?: string; sessionInstanceId?: string },
  deps: IMessageLaneScopeDeps,
): Promise<IMessageToolScope | null> {
  const sessionId = context.sessionId;
  const live = sessionId ? deps.session(sessionId) : undefined;
  if (!sessionId || !live || live.instanceId !== context.sessionInstanceId) return null;
  const isSharedGuest = deps.isSharedGuest ?? isSharedGuestTurnActive;
  if (isSharedGuest(sessionId)) return null;
  const input = deps.input(sessionId);
  const origin = live.getCurrentTurnOrigin();
  const scheduled = origin?.kind === 'scheduler';
  const selfZoneAllowed = (state: { ownerInput: boolean; accountScoped?: boolean }) =>
    evaluateCapabilityPolicy(
      resolveHostExecutionSubject({
        accountScopeActive: state.ownerInput || state.accountScoped === true,
        outlet: scheduled ? 'scheduler' : 'companion',
        sessionId,
        sharedTaskGuest: isSharedGuest(sessionId),
      }),
      'imessageDirect',
    ).allowed;
  const ownerScoped = selfZoneAllowed(input);
  if (!ownerScoped && !scheduled) return null;
  const boundary = deps.boundary();
  const current = () => {
    if (isSharedGuest(sessionId)) return false;
    const now = deps.session(sessionId);
    const nowInput = deps.input(sessionId);
    const nowOrigin = now?.getCurrentTurnOrigin();
    return deps.boundary() === boundary && now?.instanceId === context.sessionInstanceId
      && nowInput.boundary === input.boundary && nowInput.key === input.key && selfZoneAllowed(nowInput) === ownerScoped
      && (nowOrigin?.kind === 'scheduler') === scheduled && (!scheduled || nowOrigin?.runId === origin?.runId);
  };
  const link = await deps.channelLink(sessionId);
  if (!link?.routeKey?.startsWith('im:imessage:') || !current()) return null;
  const target = deps.target(link.botId, link.routeKey);
  if (!target) return null;
  return {
    channel: 'imessage', im: target.im, botId: target.im.botContextId, laneUserId: target.chat,
    chatId: target.chat, chatKind: target.im.isGroup(target.chat) ? 'group' : 'direct',
    requesterIsOwner: ownerScoped && !scheduled, companion: true,
    assertCurrent: () => { if (!current()) throw new Error('IMESSAGE_LANE_TURN_CHANGED'); },
  };
}
