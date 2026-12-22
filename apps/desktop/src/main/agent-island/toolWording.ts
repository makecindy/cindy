import type { ToolRowWording } from '@cindy/maker-shared/message-presentation';
import { formatCollabTargetsSummary } from '@cindy/maker-shared/tool-use-descriptor';

import { t } from '../i18n.desktop.js';
import {
  COLLAB_ROW_COUNT_VERB_KEY,
  COLLAB_ROW_VERB_KEY,
  FILE_CHANGE_FILES_I18N_KEY,
  INTENT_ROW_VERB_KEY,
  TOOL_ROW_VERB_I18N_KEY,
  UPDATED_VERB_I18N_KEY,
} from '../../shared/agentActionVerbKeys.js';

export function createLocalizedToolRowWording(): ToolRowWording {
  return {
    toolCallLabel: () => t('agentIsland.native.callingTool'),
    verb: (key) => t(TOOL_ROW_VERB_I18N_KEY[key]),
    intentVerb: (action) => t(INTENT_ROW_VERB_KEY[action]),
    updateFilesLabel: (count) =>
      `${t(UPDATED_VERB_I18N_KEY)} ${t(FILE_CHANGE_FILES_I18N_KEY).replace('{{count}}', String(count))}`,
    collabLabel: (descriptor) => {
      if (descriptor.action === 'other') {
        return `${t(TOOL_ROW_VERB_I18N_KEY.use)} ${descriptor.toolLabel}`.trim();
      }
      const targets = formatCollabTargetsSummary(descriptor.targets, descriptor.targetCount);
      if (targets) {
        return `${t(COLLAB_ROW_VERB_KEY[descriptor.action])} ${targets}`.trim();
      }
      if (descriptor.targetCount && descriptor.targetCount > 0) {
        const baseKey = COLLAB_ROW_COUNT_VERB_KEY[descriptor.action];
        const countKey = descriptor.targetCount === 1 ? `${baseKey}_one` : `${baseKey}_other`;
        const localized = t(countKey).replace('{{count}}', String(descriptor.targetCount));
        if (localized && localized !== countKey) return localized;
      }
      return t(COLLAB_ROW_VERB_KEY[descriptor.action]);
    },
  };
}
