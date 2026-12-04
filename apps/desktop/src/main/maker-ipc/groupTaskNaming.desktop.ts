import { t } from '../i18n.desktop.js';
import { formatGroupTaskName } from './groupTaskNaming.js';

export function groupTaskName(room: string, participant: string, subject?: string) {
  return formatGroupTaskName(room, participant, t('bots.groupChat.mask.catchup.main'), subject);
}
