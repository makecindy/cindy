import { t } from '../i18n.desktop.js';
import { createGroupToolAuthorityRegistry, GroupToolDenial } from './botGroupToolAuthorizationCore.js';

export type { GroupToolAuthority, GroupToolOperation, GroupTaskCreated } from './botGroupToolAuthorizationCore.js';

export class GroupToolAuthorizationError extends GroupToolDenial {
  constructor(temporary = false) {
    super(t(temporary ? 'groupTools.verificationUnavailable' : 'groupTools.authorizationRequired'), temporary);
  }
}

export const {
  registerGroupToolAuthority,
  authorizeGroupTool,
  reportGroupTaskCreated,
  captureGroupTaskReportToken,
  readGroupToolSource,
} =
  createGroupToolAuthorityRegistry(temporary => new GroupToolAuthorizationError(temporary));
