import type { ChannelIM } from '@cindy/im';

import { createLogger } from '../../logger';
import { listProjectsForControl } from './controlProjects';
import { enterControl } from './controlState';
import type { ImCardBuilders } from './cardBuilders';
import type { ImChannelAdapter } from './types';

export async function startThreadControlFlow(
  im: ChannelIM,
  adapter: ImChannelAdapter,
  cards: ImCardBuilders,
  args: { botContextId: string; userId: string },
): Promise<boolean> {
  const { channel } = adapter;
  const threadUi = adapter.ui.thread;
  const log = createLogger(`im:${channel}:control`);
  if (!adapter.threadScoped || !threadUi || !im.threadKeyForMessage) return false;

  const projects = await listProjectsForControl();
  let anchorMessageId: string;
  try {
    const anchorCard = threadUi.controlAnchorCard;
    const anchor = await im.sendInteractiveCard(args.userId, {
      title: anchorCard.title,
      body: anchorCard.body,
      buttons: [],
    });
    anchorMessageId = anchor.messageId;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`control flow anchor card send failed: ${msg}`);
    return false;
  }
  const scopeKey = im.threadKeyForMessage(anchorMessageId);
  const spec = cards.buildControlPickerCard({
    botAppId: args.botContextId,
    projects,
    anchorMessageId,
  });
  try {
    await im.sendInteractiveCard(args.userId, spec, { threadTs: scopeKey });
    enterControl(args.botContextId, args.userId, scopeKey);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`control flow picker(in-thread) send failed: ${msg}`);
    return false;
  }
  return true;
}
