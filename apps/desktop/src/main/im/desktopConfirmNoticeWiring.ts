import { eq } from 'drizzle-orm';

import { createLogger } from '../logger.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { isSessionNotificationsMutedSync } from '../localDb/sessionFlagRegistry.js';
import { bindingStore } from './binding.js';
import { feishuIm } from './host.js';
import {
  createDesktopConfirmNotifier,
  resolveFeishuNoticeTarget,
} from './desktopConfirmNotice.js';

const log = createLogger('im-desktop-confirm-notice');

export function createFeishuDesktopConfirmNotifier(
  buildText?: (what: string) => string,
): (sessionId: string, what: string) => Promise<boolean> {
  return createDesktopConfirmNotifier({
    isSuppressed: (sessionId) => isSessionNotificationsMutedSync(sessionId),
    async getFeishuOpenId(sessionId) {
      return resolveFeishuNoticeTarget(
        {
          findBinding: (id) => bindingStore.findByTarget(id),
          getSessionOpenId: async (id) => {
            const db = getDbClient().drizzle;
            const [row] = await db
              .select({ openId: sessions.feishuOpenId })
              .from(sessions)
              .where(eq(sessions.id, id))
              .limit(1);
            const openId = row?.openId?.trim();
            return openId ? openId : null;
          },
        },
        sessionId,
      );
    },
    async sendFeishuText(openId, markdown) {
      return feishuIm.sendMarkdownText(openId, markdown);
    },
    logWarn: (m) => log.warn(m),
  }, buildText);
}
