import { isDefaultDraftSessionTitle } from '@cindy/maker-shared/session-title';

import type { Session } from '@/lib/ccAgent.types';
import { cindyMakeWorktreeName, formatCindyMakeTitle } from '@/lib/cindyMakeTitle';
import {
  CINDY_MAKE_MERGE_SESSION_SOURCE,
  isCindyMakeFamilySource,
} from '../../../../shared/cindyMakeMerge';
import { formatCindyMakeMergeTitle } from '../../../../shared/cindyMakeMergeTitle';
import { SUPPORTED_LOCALES } from '../../../../shared/locale';
import { getCrossLocaleString } from '@/i18n/crossLocale';

import {
  getAutomationSessionDisplayTitle,
  isScheduledSession,
  SCHEDULE_TITLE_PREFIX,
} from './scheduledSessionGrouping';

const MAKE_MERGE_TITLE_KEYS = [
  'cindyMake.merge.taskTitle',
  'cindyMake.history.mergeTaskTitle',
  'cindyMake.history.revertTaskTitle',
] as const;

type TranslateSessionTitle = (key: string) => string;

function getLegacyMakeTitleKey(
  session: Session,
  translate?: TranslateSessionTitle,
): string | undefined {
  if (session.source !== CINDY_MAKE_MERGE_SESSION_SOURCE) return undefined;
  const worktree = cindyMakeWorktreeName(session.workingDir);
  const title = formatCindyMakeTitle(session.title, worktree);
  return MAKE_MERGE_TITLE_KEYS.find(
    (key) =>
      title === formatCindyMakeTitle(key, worktree) ||
      (translate &&
        SUPPORTED_LOCALES.some((lng) => {
          const label = getCrossLocaleString(lng, key);
          return label !== undefined && title === formatCindyMakeTitle(label, worktree);
        })),
  );
}

export function isEmptyDraftSession(session: Session): boolean {
  return session.source !== 'plugin-page' && isDefaultDraftSessionTitle(session.title) && (session._count?.messages ?? 0) === 0;
}

export function getSessionDisplayTitle(
  session: Session,
  unnamedLabel: string,
  translate?: TranslateSessionTitle,
): string {
  if (session.source === 'plugin-page') return session.title;
  if (isDefaultDraftSessionTitle(session.title)) return unnamedLabel;
  if (isCindyMakeFamilySource(session.source)) {
    const key = getLegacyMakeTitleKey(session, translate);
    const title = key
      ? formatCindyMakeMergeTitle(translate ? translate(key) : key, session.createdAt)
      : session.title;
    return formatCindyMakeTitle(title, cindyMakeWorktreeName(session.workingDir));
  }
  return getAutomationSessionDisplayTitle(session);
}

export function toStoredSessionTitle(session: Session, editedTitle: string): string {
  if (isCindyMakeFamilySource(session.source)) {
    return formatCindyMakeTitle(editedTitle, cindyMakeWorktreeName(session.workingDir));
  }
  if (!isScheduledSession(session)) return editedTitle;
  if (editedTitle.startsWith(SCHEDULE_TITLE_PREFIX)) return editedTitle;
  return `${SCHEDULE_TITLE_PREFIX}${editedTitle}`;
}

export function canHighlightSessionDisplayTitle(
  session: Session,
  translate?: TranslateSessionTitle,
): boolean {
  return (
    !isScheduledSession(session) &&
    !isDefaultDraftSessionTitle(session.title) &&
    getSessionDisplayTitle(session, '', translate) === session.title
  );
}
