import { decodeFeishuLaneUserId, type FeishuIM } from '@cindy/im';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../appSessionState.js';
import { desktopMakerLogger } from '../../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';
import { captureImAccountGeneration, ImAccountScopeClosedError, isImAccountGenerationCurrent, isImAccountScopeClosedError } from '../accountBoundary.js';
import { getImLocale } from '../shared/imText.js';
import type { FeishuText } from './uiTextCore.js';

const log = desktopMakerLogger.child('feishu-reply-usage');
const store = createOverrideSettingsFile<Record<string, true>>({
  filePath: () => ownerScopedUserDataPath('feishu-reply-usage.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: {},
  normalize: raw => Object.fromEntries(Object.entries(raw as Record<string, unknown>)
    .filter(([key, value]) => key.startsWith('[') && value === true)) as Record<string, true>,
  log,
  label: 'feishu-reply-usage',
  preserveUnreadableFile: true,
  maxBytes: 64 * 1024,
  logLoadedValue: false,
  logReadErrorDetails: false,
});

export function createFeishuReplyUsage(im: FeishuIM, text: FeishuText) {
  function groupKey(botId: string, userId: string): string | null {
    const lane = decodeFeishuLaneUserId(userId);
    if (!lane || !botId || im.getBotAppId() !== botId || isAppSessionBoundaryPending()) return null;
    const owner = im.getOwnerOpenId();
    return owner ? JSON.stringify([im.getService(), botId, owner, lane.chatId]) : null;
  }

  function enabled(key: string): boolean {
    store.invalidateIfChanged();
    return store.read()[key] === true;
  }

  return {
    help(botId: string, userId: string): string | undefined {
      return groupKey(botId, userId) ? text('replyUsage.help') : undefined;
    },
    async command(botId: string, userId: string, args: readonly string[]): Promise<string | null | undefined> {
      const key = groupKey(botId, userId);
      if (!key) return;
      const action = args[0]?.toLowerCase();
      if (args.length !== 1 || (action !== 'on' && action !== 'off')) {
        return `${text(enabled(key) ? 'replyUsage.on' : 'replyUsage.off')}\n\n${text('replyUsage.help')}`;
      }
      const generation = captureImAccountGeneration();
      const assertCurrent = () => {
        if (generation === null || !isImAccountGenerationCurrent(generation) || groupKey(botId, userId) !== key) {
          throw new ImAccountScopeClosedError();
        }
      };
      try {
        await store.commitAtomic(action === 'on' ? { set: { [key]: true } } : { clear: [key] }, { assertCurrent });
        assertCurrent();
      } catch (error) {
        if (isImAccountScopeClosedError(error)) return null;
        log.warn('Could not write the Feishu reply usage preference');
        return text('agent.sendInternalError', { error: 'REPLY_USAGE_SETTINGS_UNAVAILABLE' });
      }
      return text(action === 'on' ? 'replyUsage.on' : 'replyUsage.off');
    },
    footer(botId: string, userId: string, tokens: number): string | undefined {
      const key = groupKey(botId, userId);
      if (key && enabled(key)) return text('replyUsage.footer', { count: tokens.toLocaleString(getImLocale()) });
    },
  };
}
