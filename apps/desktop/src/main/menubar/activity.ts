import { isDefaultDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { isMakerEngineKind } from '../../shared/agentKindConversion.js';
import type { AgentIslandSessionSnapshot } from '../../shared/agentIsland.js';
import { sliceByCodePoints } from '../../shared/codePointSlice.js';
import type { MenubarActivity } from '../../shared/menubarQuota.js';
import { MENUBAR_CINDY_LOGO, MENUBAR_HARNESS_LOGOS } from './logos.js';
import type { MenubarTranslate } from './snapshot.js';

export function buildMenubarActivities(
  sessions: readonly AgentIslandSessionSnapshot[],
  privacy: boolean,
  t: MenubarTranslate,
  groupChatLabel = t('ui.untitledTask'),
): MenubarActivity[] {
  return sessions.map((session): MenubarActivity => {
    const companion = session.companion;
    const privateGroupChat = privacy && !!session.groupChat;
    const harness = isMakerEngineKind(session.agentKind) ? session.agentKind : 'claude-code';
    const status = t(
      `ui.activity${
        {
          running: 'Running',
          'needs-interaction': 'Waiting',
          completed: 'Completed',
          error: 'Error',
        }[session.phase]
      }`,
    );
    return {
      sessionId: session.sessionId,
      title: privateGroupChat
        ? groupChatLabel
        : privacy
        ? t(companion ? 'ui.privateCompanion' : 'tasks.private', {
            harness: t(`harness.${harness}`),
          })
        : companion
          ? [companion.groupName, companion.name].filter(Boolean).join(' · ')
          : isDefaultDraftSessionTitle(session.title) || !session.title.trim()
            ? t('ui.untitledTask')
            : session.title,
      logoSvg: privateGroupChat ? MENUBAR_CINDY_LOGO : MENUBAR_HARNESS_LOGOS[harness],
      companion: !!companion,
      attention: session.attention,
      phase: session.phase,
      preview: privacy
        ? status
        : sliceByCodePoints(
            (session.messagePreview?.text || session.compactDetail || session.detail || status)
              .replace(/\s+/g, ' '),
            240,
          ),
      status,
      startedAtMs: session.phase === 'running' ? session.startedAt : null,
      lastActivityAtMs: session.lastActivityAt,
    };
  });
}
