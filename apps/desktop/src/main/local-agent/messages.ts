import { t } from '../i18n.desktop.js';
import { localAgentMessageWith } from './messagesCore.js';

export function localAgentMessage(code: string): string {
  return localAgentMessageWith(t, code);
}
