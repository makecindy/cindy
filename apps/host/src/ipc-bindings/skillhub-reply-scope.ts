import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import type { HostReplyScopeClaim } from '../assembly/context.js';
import { captureReplyIdentity } from '../assembly/reply-scope.js';

export const SKILLHUB_WRITE_REPLY_SCOPE = {
  family: 'skillhub',
  replyChannels: ['skillhub:delete-published', 'skillhub:set-published-visibility', 'skillhub:set-published-visibility:v2'],
  replyScope: ctx => ctx.canPublishSkillhub()
    ? captureReplyIdentity(activeOwnerScopeKey, ctx.canPublishSkillhub) : () => false,
} satisfies HostReplyScopeClaim;
