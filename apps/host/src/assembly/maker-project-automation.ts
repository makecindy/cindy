import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { projectAutomationConsentToCamel } from '../../../desktop/src/main/localDb/mapper.js';
import { projectAutomationConsents } from '../../../desktop/src/main/localDb/schema.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export const makerProjectAutomationAssembly = {
  family: 'maker-project-automation',
  resultFields: {
    'maker:project-automation:list-consents': {
      'result[]': { workingDir: 'required', consentedAt: 'required', configHash: 'required' },
    },
  },
  bind: () => ({
    async 'maker:project-automation:list-consents'(_args, request) {
      request.signal.throwIfAborted();
      const db = getCurrentDbClientSnapshot();
      if (!db || db.userId !== request.owner.dataOwnerId) {
        throwIpcError('PRECONDITION_FAILED', 'The Host account database is not ready');
      }
      const isCurrent = captureReplyIdentity(getCurrentDbClientSnapshot);
      request.registerReplyCheck?.(isCurrent);
      const rows = await db.client.drizzle.select().from(projectAutomationConsents);
      request.signal.throwIfAborted();
      return rows.map(projectAutomationConsentToCamel);
    },
  }),
  replyChannels: ['maker:project-automation:list-consents'],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
} satisfies HostFamilyAssembly;
